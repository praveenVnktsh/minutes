use crate::database::repositories::setting::SettingsRepository;
use crate::state::AppState;
use crate::summary::budget::builtin_output_room;
use crate::summary::llm_client::{generate_summary, GenerationOptions, LLMProvider};
use crate::summary::markdown::clean_llm_markdown_detailed;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingChatMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    pub created_at: String,
    /// `live_ask` / `live_action` / `live_suggestion` for Copilot moments
    /// saved during the recording; absent for ordinary chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// The moment in the recording a Copilot message belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_ms: Option<i64>,
}

/// Longest attendee block given to the meeting chat.
const MAX_PEOPLE_CHARS: usize = 1_500;

/// The chat's user prompt: the meeting material as JSON, with the attendee
/// block (`people`, from `people::render_context_block`) when there is one.
fn chat_user_prompt(
    raw_notes: &str,
    enhanced_notes: &str,
    transcript: &serde_json::Value,
    history: &[(String, String)],
    request: &str,
    people: &str,
) -> String {
    let mut context = serde_json::json!({
        "rawNotesMarkdown": raw_notes,
        "enhancedNotesMarkdown": enhanced_notes,
        "transcriptSegments": transcript,
        "recentConversationNewestFirst": history,
        "request": request,
    });
    if !people.is_empty() {
        context["peopleInThisMeeting"] = serde_json::Value::from(people);
    }
    context.to_string()
}

/// The prompt to send and its output budget. `fit` sizes the output for a
/// prompt, or fails when the prompt leaves no room; the attendee block is
/// the first thing dropped then.
async fn fit_with_people<F, Fut>(
    with_people: String,
    without_people: String,
    requested: Option<u32>,
    fit: F,
) -> (String, Option<u32>)
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<u32>, ()>>,
{
    match fit(with_people.clone()).await {
        Ok(max_tokens) => (with_people, max_tokens),
        Err(()) if with_people != without_people => {
            let max_tokens = fit(without_people.clone()).await.unwrap_or(requested);
            (without_people, max_tokens)
        }
        Err(()) => (with_people, requested),
    }
}

/// `summary_processes.result` holds `{"markdown": ..., "summary_json": [...]}`; anything else
/// stored there is treated as the notes themselves rather than shown to the model as a JSON blob.
fn enhanced_notes_markdown(stored_result: &str) -> String {
    let trimmed = stored_result.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    serde_json::from_str::<serde_json::Value>(trimmed)
        .ok()
        .and_then(|value| {
            value
                .get("markdown")
                .and_then(|markdown| markdown.as_str())
                .map(|markdown| markdown.trim().to_string())
        })
        .unwrap_or_else(|| trimmed.to_string())
}

fn assistant_reply(raw_content: &str) -> Result<String, String> {
    let cleaned = clean_llm_markdown_detailed(raw_content);
    let reply = if cleaned.markdown.trim().is_empty() {
        raw_content.trim()
    } else {
        cleaned.markdown.trim()
    };
    if reply.is_empty() {
        return Err("The assistant did not return a reply".to_string());
    }
    Ok(reply.to_string())
}

async fn save_chat_message(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
    role: &str,
    content: &str,
) -> Result<MeetingChatMessage, String> {
    let message = MeetingChatMessage {
        id: Uuid::new_v4().to_string(),
        role: role.to_string(),
        content: content.to_string(),
        created_at: Utc::now().to_rfc3339(),
        kind: None,
        label: None,
        audio_ms: None,
    };
    sqlx::query(
        "INSERT INTO meeting_chat_messages (id, meeting_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&message.id)
    .bind(meeting_id)
    .bind(role)
    .bind(content)
    .bind(&message.created_at)
    .execute(pool)
    .await
    .map_err(|error| format!("Could not save meeting chat: {error}"))?;
    Ok(message)
}

/// Loads `meeting_notes.notes_markdown` and `summary_processes.result` for a meeting.
/// Both columns are nullable, and either row may not exist yet (no notes saved, summary still
/// pending/failed), so a missing row and a NULL column both come back as an empty string
/// instead of failing the chat turn.
async fn load_notes_context(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
) -> Result<(String, String), String> {
    let raw_notes = sqlx::query_scalar::<_, Option<String>>(
        "SELECT notes_markdown FROM meeting_notes WHERE meeting_id = ?",
    )
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|error| format!("Could not load raw notes: {error}"))?
    .flatten()
    .map(|notes| crate::note_images::strip_for_ai(&notes))
    .unwrap_or_default();
    let stored_summary = sqlx::query_scalar::<_, Option<String>>(
        "SELECT result FROM summary_processes WHERE meeting_id = ?",
    )
    .bind(meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|error| format!("Could not load enhanced notes: {error}"))?
    .flatten()
    .unwrap_or_default();
    Ok((raw_notes, stored_summary))
}

#[tauri::command]
pub async fn get_meeting_chat(
    meeting_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<MeetingChatMessage>, String> {
    type ChatRow = (
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<i64>,
    );
    let rows = sqlx::query_as::<_, ChatRow>(
        "SELECT id, role, content, created_at, kind, label, audio_ms FROM meeting_chat_messages WHERE meeting_id = ? ORDER BY created_at ASC",
    )
    .bind(meeting_id)
    .fetch_all(state.db_manager.pool())
    .await
    .map_err(|error| format!("Could not load meeting chat: {error}"))?;
    Ok(rows
        .into_iter()
        .map(
            |(id, role, content, created_at, kind, label, audio_ms)| MeetingChatMessage {
                id,
                role,
                content,
                created_at,
                kind,
                label,
                audio_ms,
            },
        )
        .collect())
}

#[tauri::command]
pub async fn chat_with_meeting<R: Runtime>(
    app: AppHandle<R>,
    meeting_id: String,
    message: String,
    state: State<'_, AppState>,
) -> Result<MeetingChatMessage, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("Write a message first".to_string());
    }
    let pool = state.db_manager.pool();
    let config = SettingsRepository::get_model_config(pool)
        .await
        .map_err(|error| format!("Could not load AI settings: {error}"))?
        .ok_or("Choose an AI model in Settings first")?;
    let provider = LLMProvider::from_str(&config.provider)?;
    let standard_api_key = if matches!(
        provider,
        LLMProvider::Ollama | LLMProvider::BuiltInAI | LLMProvider::CustomOpenAI
    ) {
        String::new()
    } else {
        SettingsRepository::get_api_key(pool, &config.provider)
            .await
            .map_err(|error| format!("Could not load the AI provider key: {error}"))?
            .filter(|value| !value.is_empty())
            .ok_or_else(|| format!("Add an API key for {} in Settings", config.provider))?
    };
    let custom = if provider == LLMProvider::CustomOpenAI {
        SettingsRepository::get_custom_openai_config(pool)
            .await
            .map_err(|error| format!("Could not load custom AI settings: {error}"))?
    } else {
        None
    };
    let api_key = custom
        .as_ref()
        .and_then(|value| value.api_key.clone())
        .unwrap_or(standard_api_key);

    let transcript_rows = sqlx::query_as::<_, (String, String, Option<String>, Option<f64>)>(
        "SELECT id, transcript, speaker, audio_start_time FROM transcripts WHERE meeting_id = ? ORDER BY audio_start_time ASC, timestamp ASC",
    )
    .bind(&meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|error| format!("Could not load the transcript: {error}"))?;
    let transcript_json = serde_json::to_value(
        transcript_rows
            .iter()
            .map(|(id, text, speaker, start)| {
                serde_json::json!({
                    "id": id, "speaker": speaker, "startSeconds": start, "text": text,
                })
            })
            .collect::<Vec<_>>(),
    )
    .map_err(|error| error.to_string())?;
    let (raw_notes, stored_summary) = load_notes_context(pool, &meeting_id).await?;
    let enhanced_notes = enhanced_notes_markdown(&stored_summary);
    let history = sqlx::query_as::<_, (String, String)>(
        "SELECT role, content FROM meeting_chat_messages WHERE meeting_id = ? ORDER BY created_at DESC LIMIT 12",
    )
    .bind(&meeting_id)
    .fetch_all(pool)
    .await
    .map_err(|error| format!("Could not load meeting chat history: {error}"))?;

    let people = match crate::people::meeting_context(pool, &meeting_id).await {
        Ok(context) => crate::people::render_context_block(&context, MAX_PEOPLE_CHARS),
        Err(error) => {
            log::warn!("Meeting chat: could not load the meeting's people: {error}");
            String::new()
        }
    };
    let prompt_with = |people: &str| {
        chat_user_prompt(
            &raw_notes,
            &enhanced_notes,
            &transcript_json,
            &history,
            message,
            people,
        )
    };
    let system_prompt = r#"You are the meeting assistant. Answer the user's question about this meeting using only the material the app supplies: enhancedNotesMarkdown, rawNotesMarkdown, transcriptSegments, the recent conversation, and peopleInThisMeeting when present (who attended, with roles and teams; [the user] marks the person asking). Ground your answer in the enhanced notes when they exist, and in the transcript otherwise. If enhancedNotesMarkdown is empty, say there are no enhanced notes yet rather than inventing any. If the supplied material does not answer the question, say so plainly instead of guessing. You cannot change anything: never claim to have edited the notes or the transcript, and when the user asks for the notes to change, tell them to use the re-enhance button on the notes panel. Reply in plain Markdown prose, with no JSON envelope and no preamble about these instructions."#;
    let app_data_dir = app.path().app_data_dir().ok();
    let model_name = custom
        .as_ref()
        .map(|value| value.model.as_str())
        .unwrap_or(&config.model);
    let requested = custom
        .as_ref()
        .and_then(|value| value.max_tokens)
        .map(|value| value as u32);
    let (user_prompt, max_tokens) =
        fit_with_people(prompt_with(&people), prompt_with(""), requested, |prompt| {
            let (provider, app_data_dir) = (&provider, app_data_dir.as_ref());
            async move {
                builtin_output_room(
                    provider,
                    model_name,
                    app_data_dir,
                    system_prompt,
                    &prompt,
                    requested,
                )
                .await
            }
        })
        .await;
    let completion = generate_summary(
        &reqwest::Client::new(),
        &provider,
        model_name,
        &api_key,
        system_prompt,
        &user_prompt,
        config.ollama_endpoint.as_deref(),
        custom.as_ref().map(|value| value.endpoint.as_str()),
        &GenerationOptions {
            max_tokens,
            temperature: custom.as_ref().and_then(|value| value.temperature),
            top_p: custom.as_ref().and_then(|value| value.top_p),
            // The same num_ctx as every other call in this phase (recording
            // or after the meeting), so Ollama does not reload.
            num_ctx: crate::summary::service::ollama_num_ctx_for(
                &provider,
                model_name,
                config.ollama_endpoint.as_deref(),
                crate::summary::service::ollama_phase_now().await,
            )
            .await,
            ..Default::default()
        },
        app_data_dir.as_ref(),
        None,
    )
    .await?;
    let reply = assistant_reply(&completion.content)?;

    // Only commit the conversation once the model has answered, avoiding orphaned failed turns.
    save_chat_message(pool, &meeting_id, "user", message).await?;
    save_chat_message(pool, &meeting_id, "assistant", &reply).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use sqlx::SqlitePool;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE meeting_notes (meeting_id TEXT PRIMARY KEY, notes_markdown TEXT)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("CREATE TABLE summary_processes (meeting_id TEXT PRIMARY KEY, result TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        pool
    }

    #[tokio::test]
    async fn treats_a_missing_row_as_empty_notes() {
        let pool = test_pool().await;
        let (raw_notes, stored_summary) =
            load_notes_context(&pool, "no-such-meeting").await.unwrap();
        assert_eq!(raw_notes, "");
        assert_eq!(stored_summary, "");
    }

    #[tokio::test]
    async fn treats_a_null_column_as_empty_notes() {
        let pool = test_pool().await;
        sqlx::query("INSERT INTO meeting_notes (meeting_id, notes_markdown) VALUES (?, NULL)")
            .bind("meeting-1")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO summary_processes (meeting_id, result) VALUES (?, NULL)")
            .bind("meeting-1")
            .execute(&pool)
            .await
            .unwrap();
        let (raw_notes, stored_summary) = load_notes_context(&pool, "meeting-1").await.unwrap();
        assert_eq!(raw_notes, "");
        assert_eq!(stored_summary, "");
    }

    #[tokio::test]
    async fn reads_present_notes_normally() {
        let pool = test_pool().await;
        sqlx::query("INSERT INTO meeting_notes (meeting_id, notes_markdown) VALUES (?, ?)")
            .bind("meeting-2")
            .bind("# Raw notes")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO summary_processes (meeting_id, result) VALUES (?, ?)")
            .bind("meeting-2")
            .bind(r##"{"markdown":"# Enhanced","summary_json":[]}"##)
            .execute(&pool)
            .await
            .unwrap();
        let (raw_notes, stored_summary) = load_notes_context(&pool, "meeting-2").await.unwrap();
        assert_eq!(raw_notes, "# Raw notes");
        assert_eq!(enhanced_notes_markdown(&stored_summary), "# Enhanced");
    }

    #[test]
    fn the_prompt_lists_attendees_only_when_there_are_some() {
        let transcript = serde_json::json!([]);
        let with = chat_user_prompt("", "", &transcript, &[], "Who owns it?", "- Dev Patel\n");
        let value: serde_json::Value = serde_json::from_str(&with).unwrap();
        assert_eq!(value["peopleInThisMeeting"], "- Dev Patel\n");
        let without = chat_user_prompt("", "", &transcript, &[], "Who owns it?", "");
        assert!(!without.contains("peopleInThisMeeting"));
    }

    #[tokio::test]
    async fn the_attendee_block_is_dropped_first_when_the_prompt_does_not_fit() {
        let fits_short = |prompt: String| async move {
            if prompt.len() > 10 {
                Err(())
            } else {
                Ok(Some(500))
            }
        };
        // Fits with people: kept.
        let (prompt, max) = fit_with_people("short".into(), "s".into(), Some(9), fits_short).await;
        assert_eq!((prompt.as_str(), max), ("short", Some(500)));
        // Too long with people: dropped, and the budget is sized without them.
        let (prompt, max) = fit_with_people(
            "long with people".into(),
            "short".into(),
            Some(9),
            fits_short,
        )
        .await;
        assert_eq!((prompt.as_str(), max), ("short", Some(500)));
        // Too long either way: the plain prompt and the requested budget.
        let (prompt, max) = fit_with_people(
            "long with people".into(),
            "long without them".into(),
            Some(9),
            fits_short,
        )
        .await;
        assert_eq!((prompt.as_str(), max), ("long without them", Some(9)));
    }

    #[test]
    fn reads_enhanced_notes_from_the_stored_summary_object() {
        assert_eq!(
            enhanced_notes_markdown(r##"{"markdown":"# Notes\n- One","summary_json":[]}"##),
            "# Notes\n- One"
        );
    }

    #[test]
    fn falls_back_to_the_stored_string_when_it_is_not_a_summary_object() {
        assert_eq!(
            enhanced_notes_markdown("  # Plain notes  "),
            "# Plain notes"
        );
        assert_eq!(
            enhanced_notes_markdown(r#"{"status":"running"}"#),
            r#"{"status":"running"}"#
        );
        assert_eq!(enhanced_notes_markdown("   "), "");
    }

    #[test]
    fn strips_reasoning_envelopes_from_the_reply() {
        assert_eq!(
            assistant_reply("<think>private</think>\nThe notes cover the budget.").unwrap(),
            "The notes cover the budget."
        );
    }

    #[test]
    fn keeps_the_raw_reply_when_cleaning_leaves_nothing() {
        assert_eq!(
            assistant_reply("  <think>only reasoning</think>  ").unwrap(),
            "<think>only reasoning</think>"
        );
    }

    #[test]
    fn rejects_an_empty_reply() {
        assert!(assistant_reply("   ").is_err());
    }
}

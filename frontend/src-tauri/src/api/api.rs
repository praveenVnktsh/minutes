use log::{debug as log_debug, error as log_error, info as log_info, warn as log_warn};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime};

use crate::{
    database::{
        models::{MeetingModel, Setting},
        repositories::{
            meeting::MeetingsRepository,
            setting::{ApiKeyUpdate, SettingsRepository},
            transcript::TranscriptsRepository,
        },
    },
    state::AppState,
    summary::CustomOpenAIConfig,
};

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    pub data: Option<T>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Meeting {
    pub id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub debug: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SearchRequest {
    pub query: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TranscriptSearchResult {
    pub id: String,
    pub title: String,
    #[serde(rename = "matchContext")]
    pub match_context: String,
    pub timestamp: String,
}

/// One transcript row of a meeting that matches an in-meeting search, in
/// transcript order (the order the transcript panel pages rows in).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeetingTranscriptMatch {
    pub id: String,
    pub audio_start_time: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ModelConfig {
    pub provider: String,
    pub model: String,
    #[serde(rename = "whisperModel")]
    pub whisper_model: String,
    #[serde(rename = "apiKey")]
    pub api_key: Option<String>,
    #[serde(rename = "ollamaEndpoint")]
    pub ollama_endpoint: Option<String>,
    #[serde(
        rename = "customOpenAIEndpoint",
        skip_serializing_if = "Option::is_none"
    )]
    pub custom_openai_endpoint: Option<String>,
    #[serde(rename = "customOpenAIModel", skip_serializing_if = "Option::is_none")]
    pub custom_openai_model: Option<String>,
    #[serde(rename = "customOpenAIApiKey", skip_serializing_if = "Option::is_none")]
    pub custom_openai_api_key: Option<String>,
    #[serde(rename = "maxTokens", skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(rename = "topP", skip_serializing_if = "Option::is_none")]
    pub top_p: Option<f32>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SaveModelConfigRequest {
    pub provider: String,
    pub model: String,
    #[serde(rename = "whisperModel")]
    pub whisper_model: String,
    #[serde(rename = "apiKey")]
    pub api_key: Option<String>,
    #[serde(rename = "ollamaEndpoint")]
    pub ollama_endpoint: Option<String>,
}

fn model_config_from_setting(setting: Setting) -> ModelConfig {
    let custom = setting.get_custom_openai_config();
    let api_key = match setting.provider.as_str() {
        "openai" => setting.openai_api_key,
        "claude" => setting.anthropic_api_key,
        "ollama" => setting.ollama_api_key,
        "groq" => setting.groq_api_key,
        "openrouter" => setting.open_router_api_key,
        _ => None,
    };

    ModelConfig {
        provider: setting.provider,
        model: setting.model,
        whisper_model: setting.whisper_model,
        api_key,
        ollama_endpoint: setting.ollama_endpoint,
        custom_openai_endpoint: custom.as_ref().map(|value| value.endpoint.clone()),
        custom_openai_model: custom.as_ref().map(|value| value.model.clone()),
        custom_openai_api_key: custom.as_ref().and_then(|value| value.api_key.clone()),
        max_tokens: custom.as_ref().and_then(|value| value.max_tokens),
        temperature: custom.as_ref().and_then(|value| value.temperature),
        top_p: custom.as_ref().and_then(|value| value.top_p),
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GetApiKeyRequest {
    pub provider: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TranscriptConfig {
    pub provider: String,
    pub model: String,
    #[serde(rename = "apiKey")]
    pub api_key: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SaveTranscriptConfigRequest {
    pub provider: String,
    pub model: String,
    #[serde(rename = "apiKey")]
    pub api_key: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DeleteMeetingRequest {
    pub meeting_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MeetingDetails {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub transcripts: Vec<MeetingTranscript>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MeetingTranscript {
    pub id: String,
    pub text: String,
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker_id: Option<String>,
    // Recording-relative timestamps for audio-transcript synchronization
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_start_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_end_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
}

/// Meeting metadata without transcripts (for pagination)
#[derive(Debug, Serialize, Deserialize)]
pub struct MeetingMetadata {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_path: Option<String>,
}

/// Paginated transcripts response with total count
#[derive(Debug, Serialize, Deserialize)]
pub struct PaginatedTranscriptsResponse {
    pub transcripts: Vec<MeetingTranscript>,
    pub total_count: i64,
    pub has_more: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SaveMeetingTitleRequest {
    pub meeting_id: String,
    pub title: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SaveMeetingSummaryRequest {
    pub meeting_id: String,
    pub summary: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SaveTranscriptRequest {
    pub meeting_title: String,
    pub transcripts: Vec<TranscriptSegment>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TranscriptSegment {
    pub id: String,
    pub text: String,
    pub timestamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    // NEW: Recording-relative timestamps for playback synchronization
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_start_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_end_time: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
}

// API Commands for Tauri

#[tauri::command]
pub async fn api_get_meetings<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    auth_token: Option<String>,
) -> Result<Vec<Meeting>, String> {
    log_info!(
        "api_get_meetings called with auth_token(native) : {}",
        auth_token.is_some()
    );
    let pool = state.db_manager.pool();
    let meetings: Result<Vec<MeetingModel>, sqlx::Error> =
        MeetingsRepository::get_meetings(pool).await;

    match meetings {
        Ok(meeting_models) => {
            log_info!("Successfully got {} meetings", meeting_models.len());

            let result: Vec<Meeting> = meeting_models
                .into_iter()
                .map(|m| Meeting {
                    id: m.id,
                    title: m.title,
                    created_at: Some(m.created_at.0.to_rfc3339()),
                    pinned: m.pinned,
                    archived: m.archived,
                    debug: m.is_debug,
                })
                .collect();
            Ok(result)
        }
        Err(e) => {
            log_error!("Error getting meetings: {}", e);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn api_set_meeting_pinned<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    pinned: bool,
) -> Result<bool, String> {
    MeetingsRepository::set_meeting_pinned(state.db_manager.pool(), &meeting_id, pinned)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_set_meeting_archived<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    archived: bool,
) -> Result<bool, String> {
    MeetingsRepository::set_meeting_archived(state.db_manager.pool(), &meeting_id, archived)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_set_meeting_debug<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    debug: bool,
) -> Result<bool, String> {
    MeetingsRepository::set_meeting_debug(state.db_manager.pool(), &meeting_id, debug)
        .await
        .map_err(|e| e.to_string())
}

/// A file name safe to join onto a directory: anything but ASCII letters,
/// digits, `-`, `_`, `.` and spaces becomes `_`, so no separator or `..` path
/// can escape the directory. An empty or all-dot result falls back to
/// `meeting-export.md`.
pub fn sanitize_export_file_name(file_name: &str) -> String {
    let sanitized: String = file_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let sanitized = sanitized.trim();
    if sanitized.trim_matches('.').is_empty() {
        "meeting-export.md".to_string()
    } else {
        sanitized.to_string()
    }
}

/// Write a text export (e.g. Markdown) to the user's Downloads folder.
///
/// Returns the absolute path that was written. The filename is sanitized so the
/// frontend can pass a human-readable title without worrying about separators.
#[tauri::command]
pub async fn save_text_export<R: Runtime>(
    app: AppHandle<R>,
    file_name: String,
    contents: String,
) -> Result<String, String> {
    use tauri::Manager;

    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|e| format!("Could not resolve a save directory: {}", e))?;

    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let path = dir.join(sanitize_export_file_name(&file_name));
    std::fs::write(&path, contents).map_err(|e| e.to_string())?;

    log_info!("Saved text export to {}", path.display());
    Ok(path.to_string_lossy().to_string())
}

/// What deleting a meeting did beyond its database rows.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscardMeetingResult {
    /// The recording folder that could not be removed. The meeting's rows are
    /// gone either way; the folder is left on disk for the user to remove.
    pub folder_not_removed: Option<String>,
    /// Why the folder could not be removed.
    pub folder_error: Option<String>,
}

pub const DELETE_BLOCKED_RECORDING: &str =
    "This meeting is still recording. Stop the recording before deleting it.";
pub const DELETE_BLOCKED_TRANSCRIBING: &str =
    "Wait for transcription to finish before deleting this meeting.";
pub const DELETE_BLOCKED_SPEAKERS: &str =
    "Wait for speaker identification to finish before deleting this meeting.";
pub const DELETE_BLOCKED_SUMMARY: &str =
    "Wait for the AI notes to finish before deleting this meeting.";

/// Why a meeting cannot be deleted right now: something in this process is
/// still writing to it (a recording, a transcription or final pass, speaker
/// identification, or an AI notes job).
pub(crate) fn meeting_delete_blocker(meeting_id: &str) -> Option<&'static str> {
    use crate::meeting_activity::{meeting_busy, MeetingBusy};
    match meeting_busy(meeting_id) {
        Some(MeetingBusy::Recording) => return Some(DELETE_BLOCKED_RECORDING),
        Some(MeetingBusy::Transcribing) => return Some(DELETE_BLOCKED_TRANSCRIBING),
        None => {}
    }
    if crate::audio::diarization::is_running(meeting_id) {
        return Some(DELETE_BLOCKED_SPEAKERS);
    }
    if crate::summary::SummaryService::is_generating(meeting_id) {
        return Some(DELETE_BLOCKED_SUMMARY);
    }
    None
}

/// Removes a meeting's recording folder. One that is already gone counts as
/// removed.
fn remove_meeting_folder(folder: &std::path::Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(folder) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

/// Deletes a meeting's rows (in one transaction) and then its recording folder.
/// Refused while the meeting is busy. A folder that cannot be removed does not
/// undo the delete: it is reported in the result.
pub(crate) async fn discard_meeting(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
) -> Result<DiscardMeetingResult, String> {
    if meeting_id.trim().is_empty() {
        return Err("Meeting ID cannot be empty".to_string());
    }
    if let Some(reason) = meeting_delete_blocker(meeting_id) {
        log_info!("Refused to delete meeting {}: {}", meeting_id, reason);
        return Err(reason.to_string());
    }

    let folder: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("SELECT folder_path FROM meetings WHERE id = ?")
            .bind(meeting_id)
            .fetch_optional(pool)
            .await
            .map_err(|e| e.to_string())?
            .flatten()
            .filter(|folder| !folder.trim().is_empty());

    let notes_json: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("SELECT notes_json FROM meeting_notes WHERE meeting_id = ?")
            .bind(meeting_id)
            .fetch_optional(pool)
            .await
            .ok()
            .flatten()
            .flatten();

    MeetingsRepository::delete_meeting(pool, meeting_id)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(notes_json) = notes_json {
        crate::note_images::forget_meeting_images(pool, &notes_json).await;
    }

    let mut result = DiscardMeetingResult::default();
    if let Some(folder) = folder {
        if let Err(error) = remove_meeting_folder(std::path::Path::new(&folder)) {
            log_warn!(
                "Deleted meeting {} but could not remove its folder {}: {}",
                meeting_id,
                folder,
                error
            );
            result.folder_not_removed = Some(folder);
            result.folder_error = Some(error.to_string());
        }
    }
    Ok(result)
}

/// Permanently delete a meeting and its recording folder: the library's and
/// meeting page's Delete action, and the short-recording auto-discard.
#[tauri::command]
pub async fn api_discard_meeting<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<DiscardMeetingResult, String> {
    discard_meeting(state.db_manager.pool(), &meeting_id).await
}

/// Resolve the playable audio file for a meeting (inside its recording folder).
#[tauri::command]
pub async fn api_get_meeting_audio_path<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<Option<String>, String> {
    let folder: Option<String> =
        sqlx::query_scalar::<_, Option<String>>("SELECT folder_path FROM meetings WHERE id = ?")
            .bind(&meeting_id)
            .fetch_optional(state.db_manager.pool())
            .await
            .map_err(|e| e.to_string())?
            .flatten();

    let Some(folder) = folder else {
        return Ok(None);
    };

    match crate::audio::retranscription::find_audio_file(std::path::Path::new(&folder)) {
        Ok(path) => Ok(Some(path.to_string_lossy().to_string())),
        Err(_) => Ok(None),
    }
}

#[tauri::command]
pub async fn api_search_transcripts<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    query: String,
    auth_token: Option<String>,
) -> Result<Vec<TranscriptSearchResult>, String> {
    log_info!(
        "api_search_transcripts called with query: '{}', auth_token: {}",
        query,
        auth_token.is_some()
    );

    let pool = state.db_manager.pool();

    match TranscriptsRepository::search_transcripts(pool, &query).await {
        Ok(results) => {
            log_info!(
                "Search completed successfully with {} results.",
                results.len()
            );
            Ok(results)
        }
        Err(e) => {
            log_error!("Error searching transcripts for query '{}': {}", query, e);
            Err(format!("Failed to search transcripts: {}", e))
        }
    }
}

/// Searches one meeting's whole transcript (not only the rows the panel has
/// loaded) and returns the matching rows' ids and start times, in order.
#[tauri::command]
pub async fn api_search_meeting_transcript<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    query: String,
) -> Result<Vec<MeetingTranscriptMatch>, String> {
    let pool = state.db_manager.pool();
    TranscriptsRepository::search_meeting_transcript(pool, &meeting_id, &query)
        .await
        .map_err(|e| {
            log_error!(
                "Error searching the transcript of meeting {}: {}",
                meeting_id,
                e
            );
            format!("Failed to search the transcript: {}", e)
        })
}

#[tauri::command]
pub async fn api_get_model_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    _auth_token: Option<String>,
) -> Result<Option<ModelConfig>, String> {
    log_info!("api_get_model_config called (native)");
    let pool = state.db_manager.pool();

    match SettingsRepository::get_model_config(pool).await {
        Ok(Some(config)) => {
            log_info!(
                "✅ Found model config in database: provider={}, model={}, whisperModel={}, ollamaEndpoint={:?}",
                config.provider,
                config.model,
                config.whisper_model,
                config.ollama_endpoint
            );
            Ok(Some(model_config_from_setting(config)))
        }
        Ok(None) => {
            log_warn!("⚠️ No model config found in database - database may be empty or settings table not initialized");
            Ok(None)
        }
        Err(e) => {
            log_error!("❌ Failed to get model config from database: {}", e);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn api_save_model_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    provider: String,
    model: String,
    whisper_model: String,
    api_key: Option<String>,
    ollama_endpoint: Option<String>,
    api_key_action: Option<String>,
    custom_openai_config: Option<CustomOpenAIConfig>,
    _auth_token: Option<String>,
) -> Result<ModelConfig, String> {
    log_info!(
        "💾 api_save_model_config called (native): provider='{}', model='{}', whisperModel='{}', ollamaEndpoint={:?}",
        provider,
        model,
        whisper_model,
        ollama_endpoint
    );
    let pool = state.db_manager.pool();

    let api_key_update = match api_key_action.as_deref() {
        None => api_key
            .filter(|key| !key.is_empty())
            .map(ApiKeyUpdate::Set)
            .unwrap_or(ApiKeyUpdate::Preserve),
        Some("preserve") => ApiKeyUpdate::Preserve,
        Some("set") => ApiKeyUpdate::Set(
            api_key
                .filter(|key| !key.trim().is_empty())
                .ok_or_else(|| "API key is required when apiKeyAction is set".to_string())?,
        ),
        Some("clear") => ApiKeyUpdate::Clear,
        Some(action) => return Err(format!("Invalid apiKeyAction: {}", action)),
    };
    let api_key_update = if provider == "custom-openai" {
        ApiKeyUpdate::Preserve
    } else {
        api_key_update
    };

    let custom_openai_config = custom_openai_config
        .map(normalize_custom_openai_config)
        .transpose()?;
    if provider != "custom-openai" && custom_openai_config.is_some() {
        return Err("customOpenAIConfig is only valid for the custom-openai provider".to_string());
    }
    let committed_model = custom_openai_config
        .as_ref()
        .map(|config| config.model.as_str())
        .unwrap_or(&model);

    let committed = SettingsRepository::save_model_config_transaction(
        pool,
        &provider,
        committed_model,
        &whisper_model,
        ollama_endpoint.as_deref(),
        api_key_update,
        custom_openai_config.as_ref(),
    )
    .await
    .map_err(|error| {
        log_error!(
            "❌ Failed to save model configuration transaction: {}",
            error
        );
        error.to_string()
    })?;

    // Restart the built-in AI helpers so a switched model or provider takes
    // effect. Graceful and in the background; the live notes helper waits for
    // a live recording to stop.
    if let Err(e) =
        crate::summary::summary_engine::client::restart_sidecars_for_settings_change().await
    {
        log_warn!("Failed to initiate graceful sidecar shutdown: {}", e);
    }

    log_info!("✅ Successfully saved model configuration to database");
    Ok(model_config_from_setting(committed))
}

fn normalize_custom_openai_config(
    mut config: CustomOpenAIConfig,
) -> Result<CustomOpenAIConfig, String> {
    config.endpoint = config.endpoint.trim().to_string();
    config.model = config.model.trim().to_string();
    config.api_key = config.api_key.and_then(|key| {
        let key = key.trim().to_string();
        (!key.is_empty()).then_some(key)
    });

    if config.endpoint.is_empty() {
        return Err("Endpoint URL is required".to_string());
    }
    if !config.endpoint.starts_with("http://") && !config.endpoint.starts_with("https://") {
        return Err("Endpoint must start with http:// or https://".to_string());
    }
    if config.model.is_empty() {
        return Err("Model name is required".to_string());
    }
    if config.max_tokens.is_some_and(|tokens| tokens < 1) {
        return Err("Max tokens must be at least 1".to_string());
    }
    if config
        .temperature
        .is_some_and(|temperature| !temperature.is_finite() || !(0.0..=2.0).contains(&temperature))
    {
        return Err("Temperature must be between 0.0 and 2.0".to_string());
    }
    if config
        .top_p
        .is_some_and(|top_p| !top_p.is_finite() || !(0.0..=1.0).contains(&top_p))
    {
        return Err("Top P must be between 0.0 and 1.0".to_string());
    }

    Ok(config)
}

#[tauri::command]
pub async fn api_get_api_key<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    provider: String,
    _auth_token: Option<String>,
) -> Result<String, String> {
    log_info!(
        "api_get_api_key called (native) for provider '{}'",
        provider
    );
    match SettingsRepository::get_api_key(state.db_manager.pool(), &provider).await {
        Ok(key) => {
            log_info!(
                "Successfully retrieved API key for provider '{}'.",
                provider
            );
            Ok(key.unwrap_or_default())
        }
        Err(e) => {
            log_error!("Failed to get API key for provider '{}': {}", provider, e);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn api_get_transcript_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    _auth_token: Option<String>,
) -> Result<Option<TranscriptConfig>, String> {
    log_info!("api_get_transcript_config called (native)");
    let pool = state.db_manager.pool();

    match SettingsRepository::get_transcript_config(pool).await {
        Ok(Some(config)) => {
            log_info!(
                "Found transcript config: provider={}, model={}",
                config.provider,
                config.model
            );
            match SettingsRepository::get_transcript_api_key(pool, &config.provider).await {
                Ok(api_key) => {
                    log_info!("Successfully retrieved transcript config and API key.");
                    Ok(Some(TranscriptConfig {
                        provider: config.provider,
                        model: config.model,
                        api_key,
                    }))
                }
                Err(e) => {
                    log_error!(
                        "Failed to get transcript API key for provider {}: {}",
                        config.provider,
                        e
                    );
                    Err(e.to_string())
                }
            }
        }
        Ok(None) => {
            log_info!("No transcript config found, returning default.");
            Ok(Some(TranscriptConfig {
                provider: "parakeet".to_string(),
                model: crate::audio::common::FINAL_MODEL.to_string(),
                api_key: None,
            }))
        }
        Err(e) => {
            log_error!("Failed to get transcript config: {}", e);
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn api_save_transcript_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    provider: String,
    model: String,
    api_key: Option<String>,
    _auth_token: Option<String>,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_save_transcript_config called (native) for provider '{}'",
        provider
    );
    let pool = state.db_manager.pool();

    if let Err(e) = SettingsRepository::save_transcript_config(pool, &provider, &model).await {
        log_error!("Failed to save transcript config: {}", e);
        return Err(e.to_string());
    }

    if let Some(key) = api_key {
        if !key.is_empty() {
            log_info!("API key provided, saving for transcript provider...");
            if let Err(e) = SettingsRepository::save_transcript_api_key(pool, &provider, &key).await
            {
                log_error!("Failed to save transcript API key: {}", e);
                return Err(e.to_string());
            }
        }
    }

    log_info!("Successfully saved transcript configuration.");
    Ok(
        serde_json::json!({ "status": "success", "message": "Transcript configuration saved successfully" }),
    )
}

#[tauri::command]
pub async fn api_get_transcript_api_key<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    provider: String,
    _auth_token: Option<String>,
) -> Result<String, String> {
    log_info!(
        "api_get_transcript_api_key called (native) for provider '{}'",
        provider
    );
    match SettingsRepository::get_transcript_api_key(state.db_manager.pool(), &provider).await {
        Ok(key) => {
            log_info!(
                "Successfully retrieved transcript API key for provider '{}'.",
                provider
            );
            Ok(key.unwrap_or_default())
        }
        Err(e) => {
            log_error!(
                "Failed to get transcript API key for provider '{}': {}",
                provider,
                e
            );
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn api_delete_api_key<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    provider: String,
    _auth_token: Option<String>,
) -> Result<(), String> {
    log_info!(
        "log_api_delete_api_key called (native) for provider '{}'",
        provider
    );
    match SettingsRepository::delete_api_key(state.db_manager.pool(), &provider).await {
        Ok(_) => {
            log_info!("Successfully deleted API key for provider '{}'.", provider);
            Ok(())
        }
        Err(e) => {
            log_error!(
                "Failed to delete API key for provider '{}': {}",
                provider,
                e
            );
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn api_get_meeting<R: Runtime>(
    _app: AppHandle<R>,
    meeting_id: String,
    state: tauri::State<'_, AppState>,
    auth_token: Option<String>,
) -> Result<MeetingDetails, String> {
    log_info!(
        "api_get_meeting called(native) for meeting_id: {}, auth_token: {}",
        meeting_id,
        auth_token.is_some()
    );

    let pool = state.db_manager.pool();

    match MeetingsRepository::get_meeting(pool, &meeting_id).await {
        Ok(Some(meeting)) => {
            log_info!("Successfully retrieved meeting {}", meeting_id);
            Ok(meeting)
        }
        // The repository reports a missing row as RowNotFound, not Ok(None).
        // Both mean the meeting is gone, and callers such as transcript
        // recovery rely on this message to tell a deletion from a read failure.
        Ok(None) | Err(sqlx::Error::RowNotFound) => {
            log_warn!("Meeting not found: {}", meeting_id);
            Err(format!("Meeting not found: {}", meeting_id))
        }
        Err(e) => {
            log_error!("Error retrieving meeting {}: {}", meeting_id, e);
            Err(format!("Failed to retrieve meeting: {}", e))
        }
    }
}

/// Get meeting metadata without transcripts (for pagination)
#[tauri::command]
pub async fn api_get_meeting_metadata<R: Runtime>(
    _app: AppHandle<R>,
    meeting_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<MeetingMetadata, String> {
    log_info!(
        "api_get_meeting_metadata called for meeting_id: {}",
        meeting_id
    );

    let pool = state.db_manager.pool();

    match MeetingsRepository::get_meeting_metadata(pool, &meeting_id).await {
        Ok(Some(meeting)) => {
            log_info!("Successfully retrieved meeting metadata {}", meeting_id);
            Ok(MeetingMetadata {
                id: meeting.id,
                title: meeting.title,
                created_at: meeting.created_at.0.to_rfc3339(),
                updated_at: meeting.updated_at.0.to_rfc3339(),
                folder_path: meeting.folder_path,
            })
        }
        Ok(None) => {
            log_warn!("Meeting not found: {}", meeting_id);
            Err(format!("Meeting not found: {}", meeting_id))
        }
        Err(e) => {
            log_error!("Error retrieving meeting metadata {}: {}", meeting_id, e);
            Err(format!("Failed to retrieve meeting metadata: {}", e))
        }
    }
}

/// Get paginated transcripts for a meeting
#[tauri::command]
pub async fn api_get_meeting_transcripts<R: Runtime>(
    _app: AppHandle<R>,
    meeting_id: String,
    limit: i64,
    offset: i64,
    state: tauri::State<'_, AppState>,
) -> Result<PaginatedTranscriptsResponse, String> {
    log_info!(
        "api_get_meeting_transcripts called for meeting_id: {}, limit: {}, offset: {}",
        meeting_id,
        limit,
        offset
    );

    let pool = state.db_manager.pool();

    match MeetingsRepository::get_meeting_transcripts_paginated(pool, &meeting_id, limit, offset)
        .await
    {
        Ok((transcripts, total_count)) => {
            log_info!(
                "Successfully retrieved {} transcripts for meeting {} (total: {})",
                transcripts.len(),
                meeting_id,
                total_count
            );

            let resolved = crate::audio::speaker_corrections::resolve_transcript_speakers(
                pool,
                &meeting_id,
                &transcripts,
            )
            .await
            .map_err(|error| format!("Failed to resolve speaker corrections: {error}"))?;

            // Convert Transcript to MeetingTranscript
            let meeting_transcripts = transcripts
                .into_iter()
                .map(|t| {
                    let speaker = resolved.get(&t.id);
                    MeetingTranscript {
                        id: t.id,
                        text: t.transcript,
                        timestamp: t.timestamp,
                        speaker: speaker
                            .map(|value| value.display_name.clone())
                            .or(t.speaker),
                        speaker_id: speaker.map(|value| value.speaker_id.clone()),
                        audio_start_time: t.audio_start_time,
                        audio_end_time: t.audio_end_time,
                        duration: t.duration,
                    }
                })
                .collect::<Vec<_>>();

            let has_more = (offset + meeting_transcripts.len() as i64) < total_count;

            Ok(PaginatedTranscriptsResponse {
                transcripts: meeting_transcripts,
                total_count,
                has_more,
            })
        }
        Err(e) => {
            log_error!(
                "Error retrieving transcripts for meeting {}: {}",
                meeting_id,
                e
            );
            Err(format!("Failed to retrieve transcripts: {}", e))
        }
    }
}

#[tauri::command]
pub async fn api_save_meeting_title<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
    title: String,
    auth_token: Option<String>,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_save_meeting_title called for meeting_id: {}, auth_token: {}",
        meeting_id,
        auth_token.is_some()
    );
    let pool = state.db_manager.pool();
    match MeetingsRepository::update_meeting_title(pool, &meeting_id, &title).await {
        Ok(true) => {
            log_info!("Successfully saved meeting title");
            Ok(serde_json::json!({"message": "Meeting title saved successfully"}))
        }
        Ok(false) => {
            log_error!("No meeting found with id {}", meeting_id);
            Err(format!("No meeting found with id {}", meeting_id))
        }
        Err(e) => {
            log_error!("Failed to update meeting {}", e);
            Err(format!("Failed to update meeting: {}", e))
        }
    }
}

/// Creates an empty meeting so a recording session can attach to it from the start.
#[tauri::command]
pub async fn api_create_meeting<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_title: String,
    folder_path: Option<String>,
    debug: Option<bool>,
) -> Result<serde_json::Value, String> {
    let is_debug = debug.unwrap_or(false);
    log_info!(
        "api_create_meeting called for meeting: {}, folder_path: {:?}, debug: {}",
        meeting_title,
        folder_path,
        is_debug
    );
    let pool = state.db_manager.pool();
    match MeetingsRepository::create_meeting(pool, &meeting_title, folder_path, is_debug).await {
        Ok(meeting_id) => Ok(serde_json::json!({
            "status": "success",
            "meeting_id": meeting_id
        })),
        Err(e) => {
            log_error!("Failed to create meeting '{}': {}", meeting_title, e);
            Err(format!("Failed to create meeting: {}", e))
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn api_save_transcript<R: Runtime>(
    app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_title: String,
    transcripts: Vec<serde_json::Value>,
    folder_path: Option<String>,
    meeting_id: Option<String>,
    webhook_on_complete: Option<bool>,
    auth_token: Option<String>,
    append: Option<bool>,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_save_transcript called for meeting: {}, transcripts: {}, folder_path: {:?}, meeting_id: {:?}, auth_token: {}, append: {}",
        meeting_title,
        transcripts.len(),
        folder_path,
        meeting_id,
        auth_token.is_some(),
        append.unwrap_or(false)
    );

    // Log first transcript for debugging
    if let Some(first) = transcripts.first() {
        log_debug!(
            "First transcript data: {}",
            serde_json::to_string_pretty(first).unwrap_or_default()
        );
    }

    // Convert serde_json::Value to TranscriptSegment
    let transcripts_to_save: Vec<TranscriptSegment> = transcripts
        .into_iter()
        .map(serde_json::from_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| {
            log_error!("Failed to parse transcript segments: {}", e);
            format!(
                "Invalid transcript data format: {}. Please check the data structure.",
                e
            )
        })?;

    // Log parsed segments count and first segment details
    if let Some(first_seg) = transcripts_to_save.first() {
        log_debug!("First parsed segment: text='{}', audio_start_time={:?}, audio_end_time={:?}, duration={:?}",
                   first_seg.text.chars().take(50).collect::<String>(),
                   first_seg.audio_start_time,
                   first_seg.audio_end_time,
                   first_seg.duration);
    }

    let pool = state.db_manager.pool();

    // Now, call the repository with the correctly typed data.
    match TranscriptsRepository::save_transcript(
        pool,
        &meeting_title,
        &transcripts_to_save,
        folder_path,
        meeting_id.as_deref(),
        append.unwrap_or(false),
    )
    .await
    {
        Ok(meeting_id) => {
            log_info!(
                "Successfully saved transcript and created meeting with id: {}",
                meeting_id
            );
            if webhook_on_complete.unwrap_or(false) {
                if let Err(error) =
                    crate::webhooks::enqueue_transcription_complete(&app, &meeting_id).await
                {
                    log_warn!("Failed to enqueue transcription webhook: {}", error);
                }
            }

            Ok(serde_json::json!({
                "status": "success",
                "message": "Transcript saved successfully",
                "meeting_id": meeting_id
            }))
        }
        Err(e) => {
            log_error!(
                "Error saving transcript for meeting '{}': {}",
                meeting_title,
                e
            );
            Err(format!("Failed to save transcript: {}", e))
        }
    }
}

/// Opens the meeting's recording folder in the system file explorer
#[tauri::command]
pub async fn open_meeting_folder<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    meeting_id: String,
) -> Result<(), String> {
    log_info!("open_meeting_folder called for meeting_id: {}", meeting_id);

    let pool = state.db_manager.pool();

    // Get meeting with folder_path
    let meeting: Option<MeetingModel> = sqlx::query_as(
        "SELECT id, title, created_at, updated_at, folder_path FROM meetings WHERE id = ?",
    )
    .bind(&meeting_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| format!("Database error: {}", e))?;

    match meeting {
        Some(m) => {
            if let Some(folder_path) = m.folder_path {
                log_info!("Opening meeting folder: {}", folder_path);

                // Verify folder exists
                let path = std::path::Path::new(&folder_path);
                if !path.exists() {
                    log_warn!("Folder path does not exist: {}", folder_path);
                    return Err(format!("Recording folder not found: {}", folder_path));
                }

                std::process::Command::new("open")
                    .arg(&folder_path)
                    .spawn()
                    .map_err(|e| format!("Failed to open folder: {}", e))?;

                log_info!("Successfully opened folder: {}", folder_path);
                Ok(())
            } else {
                log_warn!("Meeting {} has no folder_path set", meeting_id);
                Err("Recording folder path not available for this meeting".to_string())
            }
        }
        None => {
            log_warn!("Meeting not found: {}", meeting_id);
            Err("Meeting not found".to_string())
        }
    }
}

/// Schemes `open_external_url` is willing to hand to the user's browser.
///
/// Anything else — a local path, a `file:` handler, a shell string — is
/// refused, so a crafted argument cannot ask the OS to run something. Quotes
/// and control characters are rejected too.
fn is_browser_url_allowed(url: &str) -> bool {
    if url.trim() != url || url.is_empty() {
        return false;
    }

    if url.chars().any(|c| c.is_control() || c == '"') {
        return false;
    }

    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// Where the feedback preflight asks whether a repository accepts issues.
const GITHUB_API_BASE: &str = "https://api.github.com";

/// How long that preflight waits before giving up.
const FEEDBACK_PREFLIGHT_TIMEOUT_SECS: u64 = 4;

/// Repository slugs the preflight is willing to ask GitHub about.
///
/// The slug is interpolated into a URL path, so it is held to exactly
/// `owner/name` in GitHub's own character set. Anything else — an empty
/// segment, a `..`, a slash too many, a query string — is refused rather than
/// sent, so a caller cannot steer the request at another endpoint.
fn is_feedback_repo_allowed(repo: &str) -> bool {
    let mut segments = repo.split('/');
    let (Some(owner), Some(name), None) = (segments.next(), segments.next(), segments.next())
    else {
        return false;
    };

    [owner, name].iter().all(|segment| {
        !segment.is_empty()
            && *segment != "."
            && *segment != ".."
            && segment
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    })
}

/// Reads `has_issues` for one repository from a GitHub-shaped API.
///
/// Split from the command so tests can point `base` at a local server. Every
/// failure is an error rather than a `false`: the caller decides what an
/// unknown answer means, and for the feedback dialog it means "open".
async fn repo_has_issues(base: &str, repo: &str) -> Result<bool, String> {
    if !is_feedback_repo_allowed(repo) {
        return Err(format!("Refusing to query unsupported repository: {repo}"));
    }

    // GitHub answers 403 to a request without a User-Agent.
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(
            FEEDBACK_PREFLIGHT_TIMEOUT_SECS,
        ))
        .user_agent(concat!(
            "Minutes/",
            env!("CARGO_PKG_VERSION"),
            " (feedback)"
        ))
        .build()
        .map_err(|error| format!("Failed to create HTTP client: {error}"))?;

    let response = client
        .get(format!("{base}/repos/{repo}"))
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|error| format!("Could not reach GitHub: {error}"))?;

    if !response.status().is_success() {
        return Err(format!("GitHub returned HTTP {}", response.status()));
    }

    let repository: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("Could not read GitHub's answer: {error}"))?;

    repository
        .get("has_issues")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| "GitHub did not report has_issues".to_string())
}

/// Tells the feedback dialog whether the project still accepts issues, so it
/// can offer the clipboard instead of opening a new-issue form that 404s.
///
/// This lives in Rust rather than the webview because the window's
/// `connect-src` policy allows no third-party host: the same request from the
/// renderer is blocked in a packaged build, and the dialog would open the 404
/// it is trying to avoid.
#[tauri::command]
pub async fn feedback_issues_are_open(repo: String) -> Result<bool, String> {
    repo_has_issues(GITHUB_API_BASE, &repo).await
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    use std::process::Command;

    if !is_browser_url_allowed(&url) {
        return Err(format!("Refusing to open unsupported URL: {}", url));
    }

    match Command::new("open").arg(&url).output() {
        Ok(_) => Ok(()),
        Err(e) => Err(format!("Failed to open URL: {}", e)),
    }
}

// ===== CUSTOM OPENAI API COMMANDS =====

/// Saves the custom OpenAI configuration
/// This configuration is stored as JSON and includes endpoint, apiKey, model, and optional parameters
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn api_save_custom_openai_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
    endpoint: String,
    api_key: Option<String>,
    model: String,
    max_tokens: Option<i32>,
    temperature: Option<f32>,
    top_p: Option<f32>,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_save_custom_openai_config called: endpoint='{}', model='{}'",
        endpoint,
        model
    );

    // Validate required fields
    if endpoint.trim().is_empty() {
        return Err("Endpoint URL is required".to_string());
    }
    if model.trim().is_empty() {
        return Err("Model name is required".to_string());
    }

    // Validate endpoint URL format
    if !endpoint.starts_with("http://") && !endpoint.starts_with("https://") {
        return Err("Endpoint must start with http:// or https://".to_string());
    }

    // Validate optional numeric parameters
    if let Some(temp) = temperature {
        if !(0.0..=2.0).contains(&temp) {
            return Err("Temperature must be between 0.0 and 2.0".to_string());
        }
    }
    if let Some(top) = top_p {
        if !(0.0..=1.0).contains(&top) {
            return Err("Top P must be between 0.0 and 1.0".to_string());
        }
    }
    if let Some(tokens) = max_tokens {
        if tokens < 1 {
            return Err("Max tokens must be at least 1".to_string());
        }
    }

    let config = CustomOpenAIConfig {
        endpoint: endpoint.trim().to_string(),
        api_key: api_key.filter(|k| !k.trim().is_empty()),
        model: model.trim().to_string(),
        max_tokens,
        temperature,
        top_p,
    };

    let pool = state.db_manager.pool();

    match SettingsRepository::save_custom_openai_config(pool, &config).await {
        Ok(()) => {
            log_info!(
                "✅ Successfully saved custom OpenAI config for endpoint: {}",
                config.endpoint
            );
            Ok(serde_json::json!({
                "status": "success",
                "message": "Custom OpenAI configuration saved successfully"
            }))
        }
        Err(e) => {
            log_error!("❌ Failed to save custom OpenAI config: {}", e);
            Err(format!("Failed to save custom OpenAI configuration: {}", e))
        }
    }
}

/// Gets the custom OpenAI configuration
#[tauri::command]
pub async fn api_get_custom_openai_config<R: Runtime>(
    _app: AppHandle<R>,
    state: tauri::State<'_, AppState>,
) -> Result<Option<CustomOpenAIConfig>, String> {
    log_info!("api_get_custom_openai_config called");

    let pool = state.db_manager.pool();

    match SettingsRepository::get_custom_openai_config(pool).await {
        Ok(config) => {
            if let Some(ref c) = config {
                log_info!(
                    "✅ Found custom OpenAI config: endpoint='{}', model='{}'",
                    c.endpoint,
                    c.model
                );
            } else {
                log_info!("No custom OpenAI config found");
            }
            Ok(config)
        }
        Err(e) => {
            log_error!("❌ Failed to get custom OpenAI config: {}", e);
            Err(format!("Failed to get custom OpenAI configuration: {}", e))
        }
    }
}

/// Tests the connection to a custom OpenAI-compatible endpoint
/// Makes a minimal request to verify the endpoint is reachable and responds correctly
#[tauri::command]
pub async fn api_test_custom_openai_connection<R: Runtime>(
    _app: AppHandle<R>,
    endpoint: String,
    api_key: Option<String>,
    model: String,
) -> Result<serde_json::Value, String> {
    log_info!(
        "api_test_custom_openai_connection called: endpoint='{}', model='{}'",
        endpoint,
        model
    );

    // Validate endpoint URL format
    if !endpoint.starts_with("http://") && !endpoint.starts_with("https://") {
        return Err("Endpoint must start with http:// or https://".to_string());
    }

    // Build the URL - append /chat/completions to the base endpoint
    let url = format!("{}/chat/completions", endpoint.trim_end_matches('/'));

    // Create a minimal test request
    let test_request = serde_json::json!({
        "model": model,
        "messages": [
            {
                "role": "user",
                "content": "Hi"
            }
        ],
        "max_tokens": 5
    });

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let mut request = client
        .post(&url)
        .header("Content-Type", "application/json")
        .json(&test_request);

    // Add authorization if API key provided
    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        request = request.header("Authorization", format!("Bearer {}", key));
    }

    match request.send().await {
        Ok(response) => {
            let status = response.status();
            let response_text = response.text().await.unwrap_or_default();

            if status.is_success() {
                // Parse response as JSON to verify it's a valid OpenAI-compatible response
                match serde_json::from_str::<serde_json::Value>(&response_text) {
                    Ok(json) => {
                        // Verify the response has the expected OpenAI structure
                        if let Some(choices) = json.get("choices") {
                            if let Some(choices_array) = choices.as_array() {
                                if !choices_array.is_empty() {
                                    // Verify the first choice has the required message structure
                                    if let Some(first_choice) = choices_array.first() {
                                        // Check if message.content field exists (can be empty string)
                                        let has_message_structure = first_choice
                                            .get("message")
                                            .and_then(|m| {
                                                m.get("content")
                                                    .or_else(|| m.get("reasoning_content"))
                                            })
                                            .is_some();

                                        if has_message_structure {
                                            log_info!("✅ Custom OpenAI connection test successful - response validated");
                                            return Ok(serde_json::json!({
                                                "status": "success",
                                                "message": "Connection successful and response validated",
                                                "http_status": status.as_u16()
                                            }));
                                        }
                                    }
                                }
                            }
                        }

                        // Response was 200 but doesn't match OpenAI format
                        log_warn!(
                            "⚠️ Endpoint returned 200 but response doesn't match OpenAI format: {}",
                            response_text
                        );
                        Err("Endpoint is reachable but doesn't appear to be OpenAI-compatible. Response is missing 'choices' array or 'message.content' / 'message.reasoning_content' field.".to_string())
                    }
                    Err(e) => {
                        log_warn!(
                            "⚠️ Endpoint returned 200 but response is not valid JSON: {}",
                            e
                        );
                        Err(format!(
                            "Endpoint is reachable but returned invalid JSON: {}. Response: {}",
                            e, response_text
                        ))
                    }
                }
            } else {
                log_warn!(
                    "⚠️ Custom OpenAI connection test failed with status {}: {}",
                    status,
                    response_text
                );
                Err(format!(
                    "Connection failed with status {}: {}",
                    status, response_text
                ))
            }
        }
        Err(e) => {
            log_error!("❌ Custom OpenAI connection test failed: {}", e);
            if e.is_timeout() {
                Err("Connection timed out. Please check the endpoint URL.".to_string())
            } else if e.is_connect() {
                Err("Could not connect to endpoint. Please verify the URL is correct and the server is running.".to_string())
            } else {
                Err(format!("Connection failed: {}", e))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        is_browser_url_allowed, is_feedback_repo_allowed, model_config_from_setting,
        repo_has_issues,
    };
    use crate::database::models::Setting;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Serves one canned response on a loopback port and hands back its base
    /// URL plus the request it received.
    async fn github_stub(
        status: &'static str,
        body: &'static str,
    ) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            loop {
                let bytes_read = socket.read(&mut buffer).await.unwrap();
                if bytes_read == 0 || request.ends_with(b"\r\n\r\n") {
                    break;
                }
                request.extend_from_slice(&buffer[..bytes_read]);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
            }

            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.flush().await.unwrap();
            String::from_utf8_lossy(&request).to_string()
        });

        (format!("http://{address}"), server)
    }

    #[test]
    fn model_config_uses_one_setting_snapshot_and_tolerates_invalid_custom_json() {
        let config = model_config_from_setting(Setting {
            id: "1".to_string(),
            provider: "openai".to_string(),
            model: "gpt-4.1".to_string(),
            whisper_model: "large-v3".to_string(),
            groq_api_key: None,
            openai_api_key: Some("same-snapshot-key".to_string()),
            anthropic_api_key: None,
            ollama_api_key: None,
            open_router_api_key: None,
            ollama_endpoint: None,
            custom_openai_config: Some("not-json".to_string()),
        });

        assert_eq!(config.model, "gpt-4.1");
        assert_eq!(config.api_key.as_deref(), Some("same-snapshot-key"));
        assert_eq!(config.custom_openai_endpoint, None);
    }

    #[test]
    fn allows_http_and_https_urls() {
        assert!(is_browser_url_allowed(
            "https://github.com/praveenvnktsh/minutes/issues/new?title=a&body=b"
        ));
        assert!(is_browser_url_allowed("http://localhost:3118"));
    }

    #[tokio::test]
    async fn reports_a_closed_issue_tracker() {
        let (base, server) = github_stub("200 OK", r#"{"has_issues": false}"#).await;

        assert_eq!(
            repo_has_issues(&base, "praveenvnktsh/minutes").await,
            Ok(false)
        );

        let request = server.await.unwrap();
        assert!(request.starts_with("GET /repos/praveenvnktsh/minutes "));
        // GitHub answers 403 without one.
        assert!(request
            .to_ascii_lowercase()
            .contains("user-agent: minutes/"));
    }

    #[tokio::test]
    async fn reports_an_open_issue_tracker() {
        let (base, server) = github_stub("200 OK", r#"{"has_issues": true}"#).await;

        assert_eq!(
            repo_has_issues(&base, "praveenvnktsh/minutes").await,
            Ok(true)
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn errors_rather_than_guessing_when_github_will_not_say() {
        let (rate_limited, server) =
            github_stub("403 Forbidden", r#"{"message": "rate limit"}"#).await;
        assert!(repo_has_issues(&rate_limited, "praveenvnktsh/minutes")
            .await
            .is_err());
        server.await.unwrap();

        let (malformed, server) = github_stub("200 OK", "not json").await;
        assert!(repo_has_issues(&malformed, "praveenvnktsh/minutes")
            .await
            .is_err());
        server.await.unwrap();

        let (silent, server) = github_stub("200 OK", r#"{"name": "minutes"}"#).await;
        assert!(repo_has_issues(&silent, "praveenvnktsh/minutes")
            .await
            .is_err());
        server.await.unwrap();
    }

    #[tokio::test]
    async fn refuses_a_repository_slug_it_cannot_put_in_a_path() {
        // Never reaches the network: an unusable slug is refused outright.
        assert!(repo_has_issues("http://127.0.0.1:1", "../../search")
            .await
            .is_err());
    }

    #[test]
    fn allows_only_owner_slash_name_slugs() {
        assert!(is_feedback_repo_allowed("praveenvnktsh/minutes"));
        assert!(is_feedback_repo_allowed("some-owner/some_repo.js"));

        assert!(!is_feedback_repo_allowed("praveenvnktsh"));
        assert!(!is_feedback_repo_allowed("praveenvnktsh/minutes/issues"));
        assert!(!is_feedback_repo_allowed("../../search"));
        assert!(!is_feedback_repo_allowed("owner/.."));
        assert!(!is_feedback_repo_allowed("owner/"));
        assert!(!is_feedback_repo_allowed(""));
        assert!(!is_feedback_repo_allowed("owner/name?query=1"));
        assert!(!is_feedback_repo_allowed("owner/na me"));
    }

    #[test]
    fn refuses_other_schemes_and_shell_characters() {
        assert!(!is_browser_url_allowed("file:///etc/passwd"));
        assert!(!is_browser_url_allowed("javascript:alert(1)"));
        assert!(!is_browser_url_allowed("https://example.com/\" --flag"));
        assert!(!is_browser_url_allowed(
            "https://example.com/\nhttps://evil"
        ));
        assert!(!is_browser_url_allowed("  https://example.com"));
        assert!(!is_browser_url_allowed(""));
    }
}

#[cfg(test)]
mod discard_meeting_tests {
    use super::*;
    use crate::database::repositories::meeting::MEETING_TABLES;
    use sqlx::SqlitePool;

    async fn migrated_pool() -> SqlitePool {
        // One connection: each in-memory connection is its own database.
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        pool
    }

    async fn meeting(pool: &SqlitePool, folder: Option<String>) -> String {
        MeetingsRepository::create_meeting(pool, "Board prep", folder, false)
            .await
            .unwrap()
    }

    /// One row in every meeting-keyed table.
    async fn fill(pool: &SqlitePool, id: &str) {
        let now = "2026-11-25T10:00:00Z";
        let statements = [
            "INSERT INTO transcripts (id, meeting_id, transcript, timestamp) VALUES (?1 || '-t', ?1, 'Hello', ?2)",
            "INSERT INTO transcript_revisions (id, meeting_id, transcript_id, previous_text, revised_text, instruction, created_at) VALUES (?1 || '-r', ?1, ?1 || '-t', 'Hello', 'Hi', 'shorter', ?2)",
            "INSERT INTO speaker_identities (meeting_id, speaker_id, display_name, updated_at) VALUES (?1, 'S1', 'Ana', ?2)",
            "INSERT INTO speaker_segment_overrides (id, meeting_id, transcript_id, speaker_id, updated_at) VALUES (?1 || '-o', ?1, ?1 || '-t', 'S1', ?2)",
            "INSERT INTO transcript_chunks (meeting_id, transcript_text, model, model_name, created_at) VALUES (?1, 'Hello', 'ollama', 'gemma', ?2)",
            "INSERT INTO summary_processes (meeting_id, status, created_at, updated_at, result) VALUES (?1, 'completed', ?2, ?2, '{\"model\":{\"provider\":\"ollama\",\"model\":\"gemma\"}}')",
            "INSERT INTO meeting_notes (meeting_id, notes_markdown, created_at, updated_at) VALUES (?1, 'my notes', ?2, ?2)",
            "INSERT INTO meeting_timeline_entries (id, meeting_id, start_ms, end_ms, kind, text, provider, model, created_at) VALUES (?1 || '-e', ?1, 0, 1000, 'point', 'A point', 'ollama', 'gemma', ?2)",
            "INSERT INTO meeting_enhanced_sections (meeting_id, start_ms, end_ms, title, body, provider, model, created_at) VALUES (?1, 0, 1000, 'Intro', '- hi', 'ollama', 'gemma', ?2)",
            "INSERT INTO meeting_chat_messages (id, meeting_id, role, content, created_at) VALUES (?1 || '-c', ?1, 'user', 'What next?', ?2)",
            "INSERT INTO diarization_runs (id, meeting_id, engine, segmentation_model, embedding_model, result_json, created_at) VALUES (?1 || '-d', ?1, 'pyannote', 'seg', 'emb', '{}', ?2)",
            "INSERT INTO diarization_state (meeting_id, status, updated_at) VALUES (?1, 'complete', ?2)",
            "INSERT INTO pending_final_passes (meeting_id, meeting_folder_path, queued_at) VALUES (?1, '/nonexistent/x', ?2)",
            "INSERT INTO webhook_deliveries (event_id, event_type, meeting_id, payload, next_attempt_at, created_at) VALUES (?1 || '-w', 'meeting.completed', ?1, '{}', ?2, ?2)",
            "INSERT INTO people (id, name, created_at, updated_at) VALUES (?1 || '-p', 'Dev', ?2, ?2)",
            "INSERT INTO meeting_attendees (meeting_id, person_id, source, created_at) VALUES (?1, ?1 || '-p', 'manual', ?2)",
        ];
        for statement in statements {
            sqlx::query(statement)
                .bind(id)
                .bind(now)
                .execute(pool)
                .await
                .unwrap_or_else(|error| panic!("{statement}: {error}"));
        }
    }

    async fn rows(pool: &SqlitePool, table: &str, id: &str) -> i64 {
        sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM {table} WHERE meeting_id = ?"
        ))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    async fn meeting_exists(pool: &SqlitePool, id: &str) -> bool {
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM meetings WHERE id = ?")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap()
            > 0
    }

    #[tokio::test]
    async fn every_meeting_keyed_table_is_listed_for_delete() {
        let pool = migrated_pool().await;
        let tables: Vec<String> = sqlx::query_scalar(
            "SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c \
             WHERE m.type = 'table' AND c.name = 'meeting_id' AND m.name NOT LIKE '_sqlx%'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(!tables.is_empty());
        for table in &tables {
            assert!(
                MEETING_TABLES.contains(&table.as_str()),
                "{table} holds meeting data but deleting a meeting leaves it behind"
            );
        }
    }

    #[tokio::test]
    async fn deleting_a_meeting_clears_every_meeting_keyed_table() {
        let pool = migrated_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("Board prep");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("audio.mp4"), b"audio").unwrap();
        std::fs::write(folder.join("metadata.json"), b"{}").unwrap();

        let deleted = meeting(&pool, Some(folder.to_string_lossy().to_string())).await;
        let kept = meeting(&pool, None).await;
        fill(&pool, &deleted).await;
        fill(&pool, &kept).await;
        for table in MEETING_TABLES {
            assert_eq!(
                rows(&pool, table, &deleted).await,
                1,
                "{table} was not filled"
            );
        }

        let result = discard_meeting(&pool, &deleted).await.unwrap();

        assert_eq!(result, DiscardMeetingResult::default());
        assert!(!meeting_exists(&pool, &deleted).await);
        for table in MEETING_TABLES {
            assert_eq!(rows(&pool, table, &deleted).await, 0, "{table} kept rows");
            assert_eq!(
                rows(&pool, table, &kept).await,
                1,
                "{table} lost another meeting's rows"
            );
        }
        assert!(meeting_exists(&pool, &kept).await);
        assert!(!folder.exists(), "the recording folder is gone");
    }

    #[tokio::test]
    async fn a_folder_that_cannot_be_removed_is_reported_after_the_rows_go() {
        let pool = migrated_pool().await;
        let dir = tempfile::tempdir().unwrap();
        // A file where the folder should be: remove_dir_all refuses it.
        let folder = dir.path().join("not-a-folder");
        std::fs::write(&folder, b"x").unwrap();
        let folder = folder.to_string_lossy().to_string();
        let id = meeting(&pool, Some(folder.clone())).await;
        fill(&pool, &id).await;

        let result = discard_meeting(&pool, &id).await.unwrap();

        assert_eq!(result.folder_not_removed.as_deref(), Some(folder.as_str()));
        assert!(result.folder_error.is_some());
        assert!(!meeting_exists(&pool, &id).await);
        assert_eq!(rows(&pool, "transcripts", &id).await, 0);
    }

    #[tokio::test]
    async fn a_folder_already_gone_counts_as_removed() {
        let pool = migrated_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("never-made").to_string_lossy().to_string();
        let id = meeting(&pool, Some(folder)).await;

        let result = discard_meeting(&pool, &id).await.unwrap();

        assert_eq!(result, DiscardMeetingResult::default());
        assert!(!meeting_exists(&pool, &id).await);
    }

    #[tokio::test]
    async fn a_meeting_writing_its_ai_notes_is_not_deleted() {
        let pool = migrated_pool().await;
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("Busy");
        std::fs::create_dir_all(&folder).unwrap();
        let id = meeting(&pool, Some(folder.to_string_lossy().to_string())).await;
        fill(&pool, &id).await;
        let started_at = chrono::Utc::now();
        let _token = crate::summary::SummaryService::register_cancellation_token(&id, started_at);

        let error = discard_meeting(&pool, &id).await.unwrap_err();

        crate::summary::SummaryService::cancel_summary(&id, started_at);
        assert_eq!(error, DELETE_BLOCKED_SUMMARY);
        assert!(meeting_exists(&pool, &id).await);
        assert_eq!(rows(&pool, "transcripts", &id).await, 1);
        assert!(folder.exists());
    }

    /// The busy check runs before the delete, not under one lock with it, so
    /// a job can start (or be past the check) and write after the delete
    /// commits (docs/formal/delete-vs-jobs.tla). What keeps that from leaving
    /// orphaned rows, or a waiting final pass that is retried for good, is
    /// the foreign keys every meeting-keyed table has, enforced by the app's
    /// own pool (sqlx turns them on). This pins that on the real pool.
    #[tokio::test]
    async fn a_job_writing_after_the_delete_fails_instead_of_orphaning_rows() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("meeting_minutes.sqlite");
        let manager = crate::database::manager::DatabaseManager::new(
            &db.to_string_lossy(),
            &dir.path().join("none.db").to_string_lossy(),
        )
        .await
        .unwrap();
        let pool = manager.pool();
        let id = meeting(pool, None).await;
        discard_meeting(pool, &id).await.unwrap();

        // A final pass that read the meeting before the delete now queues it.
        let queued = crate::audio::final_pass::mark_queued(pool, &id, "/gone", None, false).await;
        // A final pass that transcribed it now saves its transcript.
        let saved = sqlx::query(
            "INSERT INTO transcripts (id, meeting_id, transcript, timestamp) VALUES ('t', ?, 'hi', 'now')",
        )
        .bind(&id)
        .execute(pool)
        .await;

        assert!(queued.unwrap_err().to_string().contains("FOREIGN KEY"));
        assert!(saved.unwrap_err().to_string().contains("FOREIGN KEY"));
        for table in MEETING_TABLES {
            assert_eq!(rows(pool, table, &id).await, 0, "{table}");
        }
    }
}

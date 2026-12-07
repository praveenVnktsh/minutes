//! Pictures pasted, dropped or inserted into meeting notes.
//!
//! Each image is a file in `<app data>/note-images/`, named by a hash of its
//! bytes, and the notes refer to it as `minutes-img://localhost/<name>`
//! (served by [`serve`]). Notes taken during a recording exist before the
//! meeting row does, so images are not filed per meeting; instead an image
//! is removed when the last meeting that references it is deleted, and a
//! startup sweep removes week-old images no notes refer to (pasted, then
//! deleted from the notes).

use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};
use tauri::http::{header, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime};

pub const SCHEME: &str = "minutes-img";
const URL_PREFIX: &str = "minutes-img://localhost/";
const DIR_NAME: &str = "note-images";
pub const MAX_BYTES: usize = 25 * 1024 * 1024;
/// How old an unreferenced image must be before the startup sweep removes it.
/// Notes of a recording not yet attached to a meeting live in its folder, so
/// a recent image may be in use without the database knowing.
const SWEEP_GRACE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

static IMAGE_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init<R: Runtime>(app: &AppHandle<R>) {
    match app.path().app_data_dir() {
        Ok(dir) => {
            let _ = IMAGE_DIR.set(dir.join(DIR_NAME));
        }
        Err(error) => log::warn!("note images: no app data directory: {error}"),
    }
}

fn image_dir() -> Result<&'static Path, String> {
    IMAGE_DIR
        .get()
        .map(PathBuf::as_path)
        .ok_or_else(|| "The image folder is not available".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl Kind {
    fn sniff(bytes: &[u8]) -> Option<Kind> {
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some(Kind::Png)
        } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            Some(Kind::Jpeg)
        } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            Some(Kind::Gif)
        } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            Some(Kind::Webp)
        } else {
            None
        }
    }

    fn ext(self) -> &'static str {
        match self {
            Kind::Png => "png",
            Kind::Jpeg => "jpg",
            Kind::Gif => "gif",
            Kind::Webp => "webp",
        }
    }

    fn from_ext(ext: &str) -> Option<Kind> {
        match ext {
            "png" => Some(Kind::Png),
            "jpg" => Some(Kind::Jpeg),
            "gif" => Some(Kind::Gif),
            "webp" => Some(Kind::Webp),
            _ => None,
        }
    }

    fn mime(self) -> &'static str {
        match self {
            Kind::Png => "image/png",
            Kind::Jpeg => "image/jpeg",
            Kind::Gif => "image/gif",
            Kind::Webp => "image/webp",
        }
    }
}

/// `<32 hex>.<ext>`: the only names this module writes or serves.
fn parse_name(name: &str) -> Option<Kind> {
    let (stem, ext) = name.split_once('.')?;
    if stem.len() != 32 || !stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    Kind::from_ext(ext)
}

/// Saves image bytes and returns the URL the notes use.
pub fn store(dir: &Path, bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("The image is empty".into());
    }
    if bytes.len() > MAX_BYTES {
        return Err(format!(
            "Images can be at most {} MB",
            MAX_BYTES / (1024 * 1024)
        ));
    }
    let kind = Kind::sniff(bytes)
        .ok_or_else(|| "Only PNG, JPEG, GIF and WebP images can be added".to_string())?;
    let hash = hex::encode(Sha256::digest(bytes));
    let name = format!("{}.{}", &hash[..32], kind.ext());
    let path = dir.join(&name);
    if !path.exists() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the image folder: {e}"))?;
        let tmp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
        std::fs::write(&tmp, bytes).map_err(|e| format!("Could not save the image: {e}"))?;
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Could not save the image: {e}")
        })?;
    }
    Ok(format!("{URL_PREFIX}{name}"))
}

/// Image file names referenced by `text` (notes JSON or markdown).
pub fn referenced_names(text: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut rest = text;
    while let Some(at) = rest.find(URL_PREFIX) {
        rest = &rest[at + URL_PREFIX.len()..];
        let end = rest
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
            .unwrap_or(rest.len());
        let name = &rest[..end];
        if parse_name(name).is_some() {
            names.insert(name.to_string());
        }
    }
    names
}

/// Notes markdown for an AI prompt: pictures (`![..](minutes-img://..)`)
/// removed, since the models only read text.
pub fn strip_for_ai(markdown: &str) -> String {
    static IMAGE: OnceLock<regex::Regex> = OnceLock::new();
    let image = IMAGE.get_or_init(|| {
        regex::Regex::new(r"!\[[^\]]*\]\(minutes-img://[^)\s]*\)[ \t]*\n?").expect("valid regex")
    });
    image.replace_all(markdown, "").into_owned()
}

/// Removes the image files in `dir` that are not in `keep` (and, when
/// `candidates` is given, are among them) and were last modified before
/// `older_than`. Returns how many were removed.
fn remove_unreferenced(
    dir: &Path,
    keep: &HashSet<String>,
    candidates: Option<&HashSet<String>>,
    older_than: SystemTime,
) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if parse_name(&name).is_none() || keep.contains(&name) {
            continue;
        }
        if candidates.is_some_and(|c| !c.contains(&name)) {
            continue;
        }
        let old_enough = entry
            .metadata()
            .and_then(|m| m.modified())
            .map(|modified| modified <= older_than)
            .unwrap_or(false);
        if old_enough && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

async fn names_in_all_notes(pool: &sqlx::SqlitePool) -> Result<HashSet<String>, sqlx::Error> {
    let rows: Vec<String> =
        sqlx::query_scalar("SELECT notes_json FROM meeting_notes WHERE notes_json LIKE '%minutes-img://%'")
            .fetch_all(pool)
            .await?;
    Ok(rows.iter().flat_map(|json| referenced_names(json)).collect())
}

/// After a meeting is deleted: removes the images its notes used that no
/// other meeting's notes use. `notes_json` is the deleted meeting's notes.
pub async fn forget_meeting_images(pool: &sqlx::SqlitePool, notes_json: &str) {
    let candidates = referenced_names(notes_json);
    if candidates.is_empty() {
        return;
    }
    let Ok(dir) = image_dir() else { return };
    match names_in_all_notes(pool).await {
        Ok(keep) => {
            let removed = remove_unreferenced(dir, &keep, Some(&candidates), SystemTime::now());
            log::info!("note images: removed {removed} image(s) of a deleted meeting");
        }
        Err(error) => log::warn!("note images: could not read notes to clean up images: {error}"),
    }
}

/// Removes week-old images that no meeting's notes refer to.
pub async fn sweep(pool: &sqlx::SqlitePool) {
    let Ok(dir) = image_dir() else { return };
    if !dir.exists() {
        return;
    }
    match names_in_all_notes(pool).await {
        Ok(keep) => {
            let cutoff = SystemTime::now()
                .checked_sub(SWEEP_GRACE)
                .unwrap_or(SystemTime::UNIX_EPOCH);
            let removed = remove_unreferenced(dir, &keep, None, cutoff);
            if removed > 0 {
                log::info!("note images: removed {removed} unused image(s)");
            }
        }
        Err(error) => log::warn!("note images: sweep skipped: {error}"),
    }
}

/// Saves an image pasted or picked in the editor. The body is the raw bytes.
#[tauri::command]
pub async fn save_note_image(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the image bytes".into());
    };
    let bytes = bytes.clone();
    let dir = image_dir()?.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || store(&dir, &bytes))
        .await
        .map_err(|e| format!("Image save task failed: {e}"))?
}

/// Saves an image file dropped on the window.
#[tauri::command]
pub async fn save_note_image_from_path(path: String) -> Result<String, String> {
    let dir = image_dir()?.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let size = std::fs::metadata(&path)
            .map_err(|e| format!("Could not read the image: {e}"))?
            .len();
        if size > MAX_BYTES as u64 {
            return Err(format!(
                "Images can be at most {} MB",
                MAX_BYTES / (1024 * 1024)
            ));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("Could not read the image: {e}"))?;
        store(&dir, &bytes)
    })
    .await
    .map_err(|e| format!("Image save task failed: {e}"))?
}

/// Serves `minutes-img://localhost/<name>`.
pub fn serve(dir: Option<&Path>, path: &str) -> Response<Vec<u8>> {
    let name = path.trim_start_matches('/');
    let found = dir.and_then(|dir| {
        let kind = parse_name(name)?;
        let bytes = std::fs::read(dir.join(name)).ok()?;
        Some((kind, bytes))
    });
    match found {
        Some((kind, bytes)) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, kind.mime())
            .header(header::CACHE_CONTROL, "max-age=31536000, immutable")
            .body(bytes)
            .unwrap_or_else(|_| not_found()),
        None => not_found(),
    }
}

fn not_found() -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = StatusCode::NOT_FOUND;
    response
}

pub fn serve_request(request: &tauri::http::Request<Vec<u8>>) -> Response<Vec<u8>> {
    serve(IMAGE_DIR.get().map(PathBuf::as_path), request.uri().path())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest-of-a-png";

    #[test]
    fn stores_by_content_and_serves_it_back() {
        let dir = tempfile::tempdir().unwrap();
        let url = store(dir.path(), PNG).unwrap();
        assert!(url.starts_with(URL_PREFIX) && url.ends_with(".png"), "{url}");
        assert_eq!(store(dir.path(), PNG).unwrap(), url, "same bytes, same file");
        let name = url.trim_start_matches(URL_PREFIX);
        let response = serve(Some(dir.path()), &format!("/{name}"));
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(response.body(), PNG);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temp files left");
    }

    #[test]
    fn rejects_what_is_not_an_image_or_too_big() {
        let dir = tempfile::tempdir().unwrap();
        assert!(store(dir.path(), b"").is_err());
        assert!(store(dir.path(), b"<svg onload=alert(1)>").is_err());
        assert!(store(dir.path(), b"#!/bin/sh").is_err());
        let mut big = PNG.to_vec();
        big.resize(MAX_BYTES + 1, 0);
        assert!(store(dir.path(), &big).is_err());
        assert!(store(dir.path(), b"GIF89a....").unwrap().ends_with(".gif"));
        assert!(store(dir.path(), &[0xFF, 0xD8, 0xFF, 0xE0]).unwrap().ends_with(".jpg"));
        assert!(store(dir.path(), b"RIFF\0\0\0\0WEBPVP8 ").unwrap().ends_with(".webp"));
    }

    #[test]
    fn serves_only_its_own_names() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("secret.txt"), "x").unwrap();
        for path in [
            "/secret.txt",
            "/../secret.txt",
            "/%2e%2e/secret.txt",
            "/0123456789abcdef0123456789abcdef.svg",
            "/0123456789abcdef0123456789abcdef.png/../../secret.txt",
            "/0123456789abcdef0123456789abcdef.png",
        ] {
            assert_eq!(serve(Some(dir.path()), path).status(), StatusCode::NOT_FOUND, "{path}");
        }
        assert_eq!(serve(None, "/x.png").status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn finds_references_in_notes() {
        let a = "0123456789abcdef0123456789abcdef.png";
        let b = "fedcba9876543210fedcba9876543210.jpg";
        let json = format!(
            r#"[{{"type":"image","props":{{"url":"{URL_PREFIX}{a}"}}}},"![]({URL_PREFIX}{b})","{URL_PREFIX}nope.png"]"#
        );
        let names = referenced_names(&json);
        assert_eq!(names, HashSet::from([a.to_string(), b.to_string()]));
    }

    #[test]
    fn removes_only_unreferenced_candidates_old_enough() {
        let dir = tempfile::tempdir().unwrap();
        let used = store(dir.path(), PNG).unwrap().trim_start_matches(URL_PREFIX).to_string();
        let gone = store(dir.path(), b"GIF89a.").unwrap().trim_start_matches(URL_PREFIX).to_string();
        let other = store(dir.path(), b"GIF87a.").unwrap().trim_start_matches(URL_PREFIX).to_string();
        let keep = HashSet::from([used.clone()]);

        // Too new for the sweep.
        let week_ago = SystemTime::now() - SWEEP_GRACE;
        assert_eq!(remove_unreferenced(dir.path(), &keep, None, week_ago), 0);

        // A deleted meeting's images: only its own, unused elsewhere.
        let candidates = HashSet::from([used.clone(), gone.clone()]);
        assert_eq!(
            remove_unreferenced(dir.path(), &keep, Some(&candidates), SystemTime::now()),
            1
        );
        assert!(dir.path().join(&used).exists());
        assert!(!dir.path().join(&gone).exists());
        assert!(dir.path().join(&other).exists());
    }

    #[test]
    fn ai_prompts_get_notes_without_pictures() {
        let md = format!("- Pricing\n![](minutes-img://localhost/0123456789abcdef0123456789abcdef.png)\n- Launch ![chart](https://x.y/a.png)");
        assert_eq!(strip_for_ai(&md), "- Pricing\n- Launch ![chart](https://x.y/a.png)");
    }

    #[tokio::test]
    async fn notes_in_the_database_keep_their_images() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let meeting = crate::database::repositories::meeting::MeetingsRepository::create_meeting(
            &pool, "Pics", None, false,
        )
        .await
        .unwrap();
        let name = "0123456789abcdef0123456789abcdef.png";
        sqlx::query(
            "INSERT INTO meeting_notes (meeting_id, notes_markdown, notes_json, created_at, updated_at)
             VALUES (?, '', ?, '', '')",
        )
        .bind(&meeting)
        .bind(format!(r#"{{"url":"{URL_PREFIX}{name}"}}"#))
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(names_in_all_notes(&pool).await.unwrap(), HashSet::from([name.to_string()]));
    }
}

// ============================================================================
// FFmpeg Binary Bundling
// ============================================================================
// Download and bundle FFmpeg binaries at build-time to eliminate runtime download delays

/// Download and bundle FFmpeg binary for current target platform
/// Checks cache first, downloads only if missing or corrupted
pub fn ensure_ffmpeg_binary() {
    let target = std::env::var("TARGET")
        .or_else(|_| std::env::var("HOST"))
        .expect("Neither TARGET nor HOST environment variable set");

    println!(
        "cargo:warning=🎬 Checking FFmpeg binary for target: {}",
        target
    );

    let binary_name = format!("ffmpeg-{}", target);

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")
        .expect("CARGO_MANIFEST_DIR environment variable not set");
    let binaries_dir = std::path::PathBuf::from(&manifest_dir).join("binaries");
    let binary_path = binaries_dir.join(&binary_name);

    // Cache check: Skip download if binary exists and works
    if binary_path.exists() {
        println!(
            "cargo:warning=🔍 Found cached FFmpeg binary: {}",
            binary_name
        );
        if verify_ffmpeg_binary(&binary_path) {
            println!(
                "cargo:warning=✅ FFmpeg binary already cached and verified: {}",
                binary_name
            );
            return;
        } else {
            println!("cargo:warning=⚠️  Cached FFmpeg binary appears corrupted, re-downloading...");
            let _ = std::fs::remove_file(&binary_path);
        }
    }

    println!(
        "cargo:warning=📥 FFmpeg binary not found, downloading for {}",
        target
    );

    // Create binaries directory if it doesn't exist
    if !binaries_dir.exists() {
        std::fs::create_dir_all(&binaries_dir).expect("Failed to create binaries directory");
    }

    // Download and extract
    match download_and_extract_ffmpeg(&target, &binary_path) {
        Ok(()) => {
            println!(
                "cargo:warning=✅ FFmpeg binary downloaded successfully: {}",
                binary_name
            );

            // Verify downloaded binary works
            if !verify_ffmpeg_binary(&binary_path) {
                panic!("⚠️  Downloaded FFmpeg binary verification failed!");
            }
        }
        Err(e) => {
            panic!("⚠️  Failed to download FFmpeg: {}", e);
        }
    }
}

/// Download FFmpeg from platform-specific URL and extract to target location
fn download_and_extract_ffmpeg(
    target: &str,
    output_path: &std::path::PathBuf,
) -> Result<(), String> {
    use std::io::Write;

    println!(
        "cargo:warning=🌐 Fetching FFmpeg download URL for {}",
        target
    );

    // Get platform-specific download URL and the archive's pinned checksum
    let (url, expected_sha256) = get_ffmpeg_url_for_target(target)?;

    println!("cargo:warning=⬇️  Downloading from: {}", url);

    // Download with timeout (using reqwest from build-dependencies)
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(600)) // 10 min timeout for large downloads
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let response = client
        .get(url)
        .send()
        .map_err(|e| format!("Failed to download: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("HTTP error: {}", response.status()));
    }

    let total_size = response.content_length().unwrap_or(0);
    println!(
        "cargo:warning=📦 Download size: {:.1} MB",
        total_size as f64 / 1_048_576.0
    );

    let content = response
        .bytes()
        .map_err(|e| format!("Failed to read response: {}", e))?;

    // Check the archive against its pinned checksum before anything is
    // extracted or run: a release asset can be replaced after the fact, and
    // build.rs runs the binary (`ffmpeg -version`) and bundles it into the app.
    verify_sha256(&content, expected_sha256, url)?;

    // Write the archive into this build's own OUT_DIR rather than the shared
    // system temp directory, so no other process can swap it before extraction.
    let work_dir = build_work_dir()?;
    let archive_filename = url.split('/').next_back().unwrap_or("ffmpeg-archive");
    let archive_path = work_dir.join(format!("ffmpeg-build-{}-{}", target, archive_filename));

    {
        let mut file = std::fs::File::create(&archive_path)
            .map_err(|e| format!("Failed to create temp file: {}", e))?;

        file.write_all(&content)
            .map_err(|e| format!("Failed to write archive: {}", e))?;
    }

    println!("cargo:warning=📦 Downloaded to: {:?}", archive_path);
    println!("cargo:warning=📂 Extracting FFmpeg binary...");

    // Extract binary (platform-specific)
    extract_ffmpeg_from_archive(&archive_path, target, output_path)?;

    // Cleanup archive
    let _ = std::fs::remove_file(&archive_path);

    println!("cargo:warning=✨ Extraction complete");

    Ok(())
}

/// Archive the build downloads for Apple Silicon.
const FFMPEG_ARM64_URL: &str =
    "https://github.com/Zackriya-Solutions/ffmpeg-binaries/releases/download/0.0.1/ffmpeg80arm.zip";

/// SHA-256 of [`FFMPEG_ARM64_URL`]. It matches the digest GitHub records for
/// the release asset (`gh api repos/Zackriya-Solutions/ffmpeg-binaries/releases/tags/0.0.1`),
/// uploaded 2026-02-08 and not replaced since. To move to another FFmpeg build,
/// change the URL and this hash together.
const FFMPEG_ARM64_SHA256: &str =
    "0d4efcaf6a098430a708e0af694a84792938921fa126162787ae98c6151d7a95";

/// Get the FFmpeg download URL and its pinned SHA-256 for a target triple.
/// Minutes ships for Apple Silicon only.
fn get_ffmpeg_url_for_target(target: &str) -> Result<(&'static str, &'static str), String> {
    if target == "aarch64-apple-darwin" {
        Ok((FFMPEG_ARM64_URL, FFMPEG_ARM64_SHA256))
    } else {
        Err(format!("Unsupported target platform: {}", target))
    }
}

/// Fail unless `content` hashes to `expected` (lowercase hex SHA-256).
fn verify_sha256(content: &[u8], expected: &str, url: &str) -> Result<(), String> {
    use sha2::{Digest, Sha256};

    let actual = hex_lower(&Sha256::digest(content));
    if actual != expected {
        return Err(format!(
            "Checksum mismatch for {url}: expected sha256 {expected}, got {actual}. \
             The file at that URL is not the one this build pins, so it was not \
             extracted or run. To build with your own FFmpeg instead, copy it to \
             frontend/src-tauri/binaries/ffmpeg-<target triple>."
        ));
    }
    println!("cargo:warning=🔒 FFmpeg archive checksum verified (sha256 {actual})");
    Ok(())
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A scratch directory inside this build's OUT_DIR.
fn build_work_dir() -> Result<std::path::PathBuf, String> {
    let out_dir = std::env::var("OUT_DIR").map_err(|e| format!("OUT_DIR not set: {}", e))?;
    let dir = std::path::PathBuf::from(out_dir).join("ffmpeg-download");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Failed to create {:?}: {}", dir, e))?;
    Ok(dir)
}

/// Extract FFmpeg binary from the downloaded ZIP archive
fn extract_ffmpeg_from_archive(
    archive_path: &std::path::Path,
    target: &str,
    output_path: &std::path::PathBuf,
) -> Result<(), String> {
    let extract_dir = build_work_dir()?.join(format!("ffmpeg-extract-{}", target));

    // Clean old extraction directory
    let _ = std::fs::remove_dir_all(&extract_dir);
    std::fs::create_dir_all(&extract_dir)
        .map_err(|e| format!("Failed to create extract dir: {}", e))?;

    extract_zip(archive_path, &extract_dir)?;

    let ffmpeg_binary = find_ffmpeg_in_extracted_dir(&extract_dir)?;

    println!("cargo:warning=📋 Found FFmpeg at: {:?}", ffmpeg_binary);

    // Copy to target location
    std::fs::copy(&ffmpeg_binary, output_path)
        .map_err(|e| format!("Failed to copy binary to binaries/: {}", e))?;

    // Set executable permissions
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(output_path)
            .map_err(|e| format!("Failed to get metadata: {}", e))?
            .permissions();
        perms.set_mode(0o755); // rwxr-xr-x
        std::fs::set_permissions(output_path, perms)
            .map_err(|e| format!("Failed to set executable permissions: {}", e))?;
        println!("cargo:warning=🔐 Set executable permissions");
    }

    // Cleanup extraction directory
    let _ = std::fs::remove_dir_all(&extract_dir);

    Ok(())
}

/// Extract ZIP archive
fn extract_zip(
    archive_path: &std::path::Path,
    extract_dir: &std::path::Path,
) -> Result<(), String> {
    let file =
        std::fs::File::open(archive_path).map_err(|e| format!("Failed to open ZIP: {}", e))?;

    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Failed to read ZIP archive: {}", e))?;

    for i in 0..archive.len() {
        let mut file = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read ZIP entry {}: {}", i, e))?;

        // Use enclosed_name() to prevent Zip Slip path traversal attacks
        let outpath = match file.enclosed_name() {
            Some(name) => extract_dir.join(name),
            None => {
                // Skip entries with path traversal sequences (e.g., "../")
                println!(
                    "cargo:warning=⚠️  Skipping suspicious ZIP entry: {}",
                    file.name()
                );
                continue;
            }
        };

        if file.is_dir() {
            // Directory
            std::fs::create_dir_all(&outpath)
                .map_err(|e| format!("Failed to create directory: {}", e))?;
        } else {
            // File
            if let Some(parent) = outpath.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create parent directory: {}", e))?;
            }

            let mut outfile = std::fs::File::create(&outpath)
                .map_err(|e| format!("Failed to create output file: {}", e))?;

            std::io::copy(&mut file, &mut outfile)
                .map_err(|e| format!("Failed to extract file: {}", e))?;
        }

        // Set Unix permissions if available
        {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = file.unix_mode() {
                // Keep only the rwx bits: setuid, setgid and sticky bits from an
                // archive must never reach the filesystem (RUSTSEC-2026-0367).
                std::fs::set_permissions(&outpath, std::fs::Permissions::from_mode(mode & 0o777))
                    .ok();
            }
        }
    }

    Ok(())
}

/// Find FFmpeg binary in extracted directory (handles nested structures)
fn find_ffmpeg_in_extracted_dir(
    extract_dir: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let executable_name = "ffmpeg";

    // Search patterns (in priority order)
    let search_patterns = [
        extract_dir.join(executable_name),             // Flat: ffmpeg
        extract_dir.join("bin").join(executable_name), // Nested: bin/ffmpeg
    ];

    // Try direct paths first
    for pattern in &search_patterns {
        if pattern.exists() && pattern.is_file() {
            return Ok(pattern.clone());
        }
    }

    // Recursive search for nested directories (e.g., ffmpeg-8.0/bin/ffmpeg)
    for entry in
        std::fs::read_dir(extract_dir).map_err(|e| format!("Failed to read extract dir: {}", e))?
    {
        let entry = entry.map_err(|e| format!("Failed to read entry: {}", e))?;
        let path = entry.path();

        if path.is_dir() {
            // Check bin/ subdirectory
            let bin_path = path.join("bin").join(executable_name);
            if bin_path.exists() && bin_path.is_file() {
                return Ok(bin_path);
            }

            // Check root of subdirectory
            let root_path = path.join(executable_name);
            if root_path.exists() && root_path.is_file() {
                return Ok(root_path);
            }
        }
    }

    Err(format!(
        "FFmpeg binary '{}' not found in extracted archive",
        executable_name
    ))
}

/// Verify FFmpeg binary is functional (runs -version successfully)
fn verify_ffmpeg_binary(path: &std::path::PathBuf) -> bool {
    match std::process::Command::new(path).arg("-version").output() {
        Ok(output) => {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Some(version_line) = stdout.lines().next() {
                    println!(
                        "cargo:warning=✅ FFmpeg verification passed: {}",
                        version_line
                    );
                }
                true
            } else {
                false
            }
        }
        Err(_) => false,
    }
}

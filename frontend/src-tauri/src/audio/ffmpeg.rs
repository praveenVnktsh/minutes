//! Finds the ffmpeg binary the app runs.
//!
//! The app bundles its own ffmpeg (build.rs downloads it at a pinned checksum
//! and Tauri ships it as an externalBin). This module only looks for an
//! existing binary. It never downloads one at runtime and never edits shell
//! startup files: an unverified download would run unreviewed code, and
//! rewriting ~/.zshrc or ~/.bashrc is not the app's business. It also does not
//! look in the current working directory, where anyone able to drop a file
//! named `ffmpeg` could get it run.
use log::{debug, error};
use once_cell::sync::Lazy;
use std::path::PathBuf;
use which::which;

const EXECUTABLE_NAME: &str = "ffmpeg";

static FFMPEG_PATH: Lazy<Option<PathBuf>> = Lazy::new(find_ffmpeg_path_internal);

pub fn find_ffmpeg_path() -> Option<PathBuf> {
    FFMPEG_PATH.as_ref().map(|p| p.clone())
}

fn find_ffmpeg_path_internal() -> Option<PathBuf> {
    debug!("Starting search for ffmpeg executable");

    // ============================================================
    // PRIORITY 1: Bundled Binary (Production)
    // ============================================================
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_folder) = exe_path.parent() {
            let bundled = exe_folder.join(EXECUTABLE_NAME);
            if bundled.exists() && bundled.is_file() {
                debug!("Found bundled ffmpeg: {:?}", bundled);
                return Some(bundled);
            }
        }
    }

    // ============================================================
    // PRIORITY 2: Fallback to Existing Logic
    // ============================================================

    // Check if `ffmpeg` is in the PATH environment variable
    if let Ok(path) = which(EXECUTABLE_NAME) {
        debug!("Found ffmpeg in PATH: {:?}", path);
        return Some(path);
    }
    debug!("ffmpeg not found in PATH");

    // Check in $HOME/.local/bin on macOS
    {
        if let Ok(home) = std::env::var("HOME") {
            let local_bin = PathBuf::from(home).join(".local").join("bin");
            debug!("Checking $HOME/.local/bin: {:?}", local_bin);
            let ffmpeg_in_local_bin = local_bin.join(EXECUTABLE_NAME);
            if ffmpeg_in_local_bin.exists() {
                debug!(
                    "Found ffmpeg in $HOME/.local/bin: {:?}",
                    ffmpeg_in_local_bin
                );
                return Some(ffmpeg_in_local_bin);
            }
            debug!("ffmpeg not found in $HOME/.local/bin");
        }
    }

    // Check in the same folder as the executable
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_folder) = exe_path.parent() {
            debug!("Executable folder: {:?}", exe_folder);

            // Platform-specific checks
            let resources_folder = exe_folder.join("../Resources");
            debug!("Resources folder: {:?}", resources_folder);
            let ffmpeg_in_resources = resources_folder.join(EXECUTABLE_NAME);
            if ffmpeg_in_resources.exists() {
                debug!(
                    "Found ffmpeg in Resources folder: {:?}",
                    ffmpeg_in_resources
                );
                return Some(ffmpeg_in_resources);
            }
            debug!("ffmpeg not found in Resources folder");
        }
    }

    error!(
        "ffmpeg not found: it should be bundled with the app. Reinstall Minutes, \
         or install ffmpeg yourself (for example `brew install ffmpeg`)."
    );
    None
}

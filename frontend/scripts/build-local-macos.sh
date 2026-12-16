#!/usr/bin/env bash

set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This local build helper is only for macOS."
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$FRONTEND_DIR/.." && pwd)"
TARGET_TRIPLE="$(rustc -vV | awk '/^host:/ { print $2 }')"
SIDECAR_DIR="$FRONTEND_DIR/src-tauri/binaries"

echo "Building llama-helper with Metal support..."
cargo build --manifest-path "$REPO_DIR/Cargo.toml" --release -p llama-helper --features metal

mkdir -p "$SIDECAR_DIR"
cp "$REPO_DIR/target/release/llama-helper" "$SIDECAR_DIR/llama-helper-$TARGET_TRIPLE"

echo "Building speech-helper (FluidAudio: Core ML transcription, VAD, diarization)..."
bash "$REPO_DIR/speech-helper/build.sh" release

# A build from source turns the in-app updater off. Left on, it would offer
# to replace this build with the prebuilt release from the updater endpoint
# in tauri.conf.json, which is not the code you just built.
# MINUTES_KEEP_UPDATER=1 keeps it.
config='{"build":{"beforeBuildCommand":"bun run build"},"bundle":{"createUpdaterArtifacts":false}'
if [[ "${MINUTES_KEEP_UPDATER:-0}" == "1" ]]; then
  echo "Keeping the in-app updater (MINUTES_KEEP_UPDATER=1)."
  config+='}'
else
  echo "Turning the in-app updater off for this build (set MINUTES_KEEP_UPDATER=1 to keep it)."
  config+=',"plugins":{"updater":{"endpoints":[]}}}'
fi

echo "Building the local Minutes app..."
cd "$FRONTEND_DIR"
bunx tauri build \
  --bundles app \
  --no-sign \
  --config "$config"

echo "Local app: $REPO_DIR/target/release/bundle/macos/minutes.app"

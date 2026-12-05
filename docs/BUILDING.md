# Building Minutes from Source

Minutes is Mac-only: it builds and runs on Apple Silicon Macs with macOS 13 or later; transcription (the `speech-helper` sidecar) needs macOS 15 or later. Windows and Linux are not supported, and the Rust crate refuses to compile for any other target.

## 1. Install Dependencies

```bash
# Install Homebrew (if not already installed)
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# Install required tools
brew install cmake node
npm install -g pnpm@9.15.9

# Rust toolchain
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

Install Xcode 16 or later (the Swift 6 toolchain FluidAudio needs) and select it with `xcode-select`. The PR Check script also needs [Bun](https://bun.sh) on `PATH`.

## 2. Install Frontend Dependencies

```bash
cd frontend
pnpm install --frozen-lockfile
```

Frozen installation keeps the lockfile and installed dependency set aligned. When intentionally changing dependencies, update and commit `pnpm-lock.yaml`.

## 3. Build and Run

```bash
# Development mode (with hot reload)
pnpm tauri:dev

# Production build
pnpm tauri:build

# Local Apple Silicon app bundle (builds both sidecars), unsigned, no updater artifacts
pnpm tauri:build:local:mac    # runs scripts/build-local-macos.sh
```

The local build turns the in-app updater off. Otherwise the app would offer to replace your build with the prebuilt release from the updater endpoint in `tauri.conf.json`. Set `MINUTES_KEEP_UPDATER=1` to keep it.

### What the build downloads

- **FFmpeg.** `frontend/src-tauri/build.rs` downloads a prebuilt FFmpeg archive, checks its SHA-256 against the hash pinned in `build/ffmpeg.rs`, and stops the build if they differ. Nothing is extracted or run before that check. To use your own FFmpeg instead, copy it to `frontend/src-tauri/binaries/ffmpeg-aarch64-apple-darwin` before building; the build uses a binary that is already there. To move to another FFmpeg build, change the URL and the hash together.
- **Rust, npm and Swift dependencies**, from the versions pinned in `Cargo.lock`, `frontend/pnpm-lock.yaml` and `speech-helper/Package.resolved`.

The app itself downloads speech and summary models from Hugging Face when you first use them, each pinned to a commit and checked against its SHA-256. At runtime it never downloads FFmpeg: it uses the bundled copy, or one on your `PATH`.

Speech recognition, VAD and diarization run in the `speech-helper` Swift sidecar (FluidAudio, Core ML), built by `speech-helper/build.sh [release|debug]`. The llama-helper sidecar is built with `--features metal`. See [GPU_ACCELERATION.md](GPU_ACCELERATION.md).

## Build Output Location

This is a Cargo workspace rooted at the repository, so build output lands in `target/` at the repository root, not under `frontend/src-tauri/`. The local build helper prints the bundle path when it finishes:

```
target/release/bundle/macos/minutes.app
```

## Verification

Run the same sequence PR Check runs, from the repository root:

```bash
bash scripts/pr-check.sh
```

To audit dependencies (needs `brew install cargo-deny`):

```bash
bash scripts/audit-deps.sh           # fails if a crate comes from a source deny.toml does not allow
bash scripts/audit-deps.sh --strict  # also fails on known advisories
```

# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately, not in a public issue. Use **Report a vulnerability** on the repository's **Security** tab (GitHub private vulnerability reporting), with:

- what is affected (the app, a sidecar, the build, the install script or the updater) and the version or commit,
- how to reproduce it,
- what an attacker gains.

Please give the maintainers a reasonable time to ship a fix before disclosing it publicly.

## Supported versions

Only the latest release and `main` receive security fixes.

## What Minutes downloads and runs

Minutes is meant to keep meetings on your Mac, so it tries to keep what it fetches small and checked:

| What | When | How it is checked |
|---|---|---|
| FFmpeg | at build time, in `frontend/src-tauri/build.rs` | SHA-256 pinned in `build/ffmpeg.rs`; the build stops on a mismatch before extracting or running anything |
| Speech models | at runtime, from Hugging Face | pinned commit per repo, SHA-256 per file |
| Summary models (GGUF) | at runtime, from Hugging Face | pinned commit and SHA-256 per file |
| Rust crates | at build time | `Cargo.lock`; `deny.toml` allows only crates.io and the git repositories it lists |
| npm packages | at build time | `frontend/pnpm-lock.yaml` |
| Swift packages | at build time | `speech-helper/Package.resolved` |
| App updates | at runtime, only when you accept one | signed with the maintainer's updater key (minisign), checked by the Tauri updater; turned off in builds from `scripts/build-local-macos.sh` |

Meeting audio, transcripts and summaries leave your Mac only when you choose a cloud model provider or set up a webhook or integration.

Run `bash scripts/audit-deps.sh` to check dependency sources and known advisories.

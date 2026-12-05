# Contributing to Minutes

Minutes is a Mac-only app (Apple Silicon, macOS 13+; transcription needs macOS 15+). Changes that add Windows or Linux support are out of scope.

Issues and pull requests are welcome at [github.com/praveenvnktsh/minutes](https://github.com/praveenvnktsh/minutes).

## Feedback from the App

The desktop app's "Send feedback" dialog opens a prefilled GitHub issue on [github.com/praveenvnktsh/minutes/issues/new](https://github.com/praveenvnktsh/minutes/issues/new). Issues must stay enabled on the repository (Settings → General → Features → Issues, or `gh repo edit --enable-issues`). If Issues are ever disabled, the dialog copies the report to the clipboard and tells the user instead of opening a broken page.

## Workflow

1. Create a focused branch from `main`.
2. Make the change and add tests where practical.
3. Run `cargo fmt --all`. The repo uses rustfmt's defaults, so there is no `rustfmt.toml` and format-on-save in your editor produces the same result. PR Check does not enforce this yet, so it is on you.
4. Run the relevant frontend and Rust checks.
5. Open a pull request describing behavior, verification, and user-visible impact.

```bash
git clone https://github.com/YOUR_USERNAME/minutes.git
cd minutes
git switch -c feature/short-description
```

Run this once per clone so `git blame` skips the wholesale rustfmt reformatting and keeps naming the person who actually wrote a line:

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

GitHub applies the same file automatically when it renders blame on the web.

A change that adds a git dependency or another registry must also add it to `allow-git` in `deny.toml`; `bash scripts/audit-deps.sh` fails until it does. See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

Keep unrelated changes separate and never commit API keys, signing keys, recordings, transcripts, model binaries, or other private data.

## Verification

Pull requests must pass **PR Check** before they merge. GitHub Actions is currently disabled on this repository, so PR Check runs locally: the maintainer runs it before merging, and releases are built and signed locally from `main`. Run it yourself before opening a pull request.

To run exactly what PR Check runs, from the repository root:

```bash
bash scripts/pr-check.sh
```

It typechecks, lints, tests and builds the frontend, then stages the `llama-helper` sidecar, tests and stages the Swift `speech-helper` sidecar (Xcode 16+), and runs the Rust tests. The order matters: the Rust app embeds the built frontend at compile time, and the Tauri build refuses to compile until the sidecar exists. foreman's `board.toml` uses the same script as its test command, so a change that passes it locally passes the gate.

It needs an Apple Silicon Mac, plus `pnpm`, `bun` and a Rust toolchain on `PATH`. Minutes is Mac-only (macOS 13+, transcription 15+). The workflow in `.github/workflows/pr-check.yml` runs the same script on a `macos-latest` runner if Actions is turned back on. See [docs/BUILDING.md](docs/BUILDING.md) for setup.

## License

By contributing, you agree that your contribution will be licensed under the repository's MIT License.

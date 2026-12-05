#!/usr/bin/env bash
# Audit where dependencies come from and whether they have known advisories.
#
#   scripts/audit-deps.sh           # fail on a disallowed source; report advisories
#   scripts/audit-deps.sh --strict  # also fail on advisories
#
# Rust: cargo-deny (`brew install cargo-deny`), configured by deny.toml.
#   - sources: every crate must come from crates.io or a git repo deny.toml
#     allows. Always enforced.
#   - advisories: RustSec database.
# Frontend: `pnpm audit` on production dependencies.
#
# Advisories are reported rather than enforced by default: they appear
# against an unchanged lockfile whenever a new advisory is published, so they
# need a lockfile update, not a blocked pull request.
set -uo pipefail

strict=0
[[ "${1:-}" == "--strict" ]] && strict=1

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

step() { printf '\n==> %s\n' "$*"; }
status=0

if ! command -v cargo-deny >/dev/null 2>&1; then
  echo "cargo-deny is not installed: brew install cargo-deny" >&2
  exit 2
fi

step "Rust dependency sources (cargo deny check sources)"
if ! cargo deny check sources; then
  echo "A dependency comes from a source deny.toml does not allow." >&2
  status=1
fi

step "Rust advisories (cargo deny check advisories)"
if ! cargo deny check advisories; then
  echo "Known advisories affect Rust dependencies (see above)." >&2
  [[ $strict == 1 ]] && status=1
fi

step "Frontend advisories (pnpm audit --prod)"
if ! (cd frontend && pnpm audit --prod); then
  echo "Known advisories affect frontend dependencies (see above)." >&2
  [[ $strict == 1 ]] && status=1
fi

exit $status

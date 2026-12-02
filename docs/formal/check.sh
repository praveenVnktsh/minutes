#!/usr/bin/env bash
# Model-check the specs in this folder with TLC.
#
#   TLA2TOOLS=/path/to/tla2tools.jar bash docs/formal/check.sh [notes|delete]
#
# TLC wants a file named after its module, so each spec is copied into a
# temporary folder as NotesPersistence.tla / DeleteVsJobs.tla first.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
jar="${TLA2TOOLS:?set TLA2TOOLS to the path of tla2tools.jar}"
java="${JAVA:-java}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

run() {
  local spec=$1 module=$2
  cp "$here/$spec.tla" "$work/$module.tla"
  cp "$here/$spec.cfg" "$work/$module.cfg"
  echo "==> $spec"
  (cd "$work" && "$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
    -noGenerateSpecTE -cleanup -config "$module.cfg" "$module.tla")
}

case "${1:-all}" in
  notes) run notes-persistence NotesPersistence ;;
  delete) run delete-vs-jobs DeleteVsJobs ;;
  all) run notes-persistence NotesPersistence; run delete-vs-jobs DeleteVsJobs ;;
  *) echo "usage: $0 [notes|delete]" >&2; exit 2 ;;
esac

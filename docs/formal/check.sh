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
  local spec=$1 module=$2 config=${3:-$1}
  cp "$here/$spec.tla" "$work/$module.tla"
  cp "$here/$config.cfg" "$work/$module.cfg"
  echo "==> $config"
  (cd "$work" && "$java" -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -deadlock \
    -noGenerateSpecTE -cleanup -config "$module.cfg" "$module.tla")
}

lifecycle() {
  run recording-lifecycle RecordingLifecycle recording-lifecycle
  run recording-lifecycle RecordingLifecycle recording-lifecycle-hang
  run recording-lifecycle RecordingLifecycle recording-lifecycle-liveness
}

case "${1:-all}" in
  notes) run notes-persistence NotesPersistence ;;
  delete) run delete-vs-jobs DeleteVsJobs ;;
  navigation) run notes-navigation NotesNavigation ;;
  lifecycle) lifecycle ;;
  all)
    run notes-persistence NotesPersistence; run delete-vs-jobs DeleteVsJobs
    run notes-navigation NotesNavigation; lifecycle ;;
  *) echo "usage: $0 [notes|delete|navigation|lifecycle]" >&2; exit 2 ;;
esac

# Formal models

TLA+ models of concurrency protocols in Minutes, checked with TLC.

| Spec | Models |
| --- | --- |
| [recording-lifecycle.tla](recording-lifecycle.tla) | The recording lifecycle: `RecordingControllerContext.tsx` (the lifecycle lock, start, `persistStartedSession`, stop, finalize with its sessionStorage checkpoints, Return, every `reportError` retry, the request handler, the snapshot effect, the stop-complete listener) against the native side (`meeting_activity.rs` activity store, the start and stop commands in `lib.rs` / `recording_commands.rs`, the pending request in `meeting_prompt.rs`), with reloads, quits, tray and meeting-prompt starts. See [below](#recording-lifecycle-results). |
| [notes-navigation.tla](notes-navigation.tla) | Navigation waiting on the global `flushNotes()` while a notes document that is no longer on screen can never be saved. |
| [notes-persistence.tla](notes-persistence.tla) | `frontend/src/services/notePersistenceService.ts` (revisions, debounced saves, serialized writes, scoped and global flushes, loads racing drafts, crash drafts restored and pruned, `forgetNotes`) plus the live-session to meeting handoff in `RecordingControllerContext.tsx` finalize (flush, load, `attach_live_notes`, keep-newer, reload), crash recovery, the Delete dialog and the short-meeting auto-discard. |
| [delete-vs-jobs.tla](delete-vs-jobs.tla) | `discard_meeting` in `src-tauri/src/api/api.rs` (busy check, delete transaction, `remove_dir_all`) against the transcription queue (final pass, re-transcription, import), the waiting-pass watchers, diarization, the AI notes job and calendar attendee linking. |

## Running them

You need Java and `tla2tools.jar` ([releases](https://github.com/tlaplus/tlaplus/releases)); nothing is installed globally.

```bash
curl -sSLo /tmp/tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
TLA2TOOLS=/tmp/tla2tools.jar bash docs/formal/check.sh          # both specs
TLA2TOOLS=/tmp/tla2tools.jar bash docs/formal/check.sh notes    # one of them
TLA2TOOLS=/tmp/tla2tools.jar bash docs/formal/check.sh lifecycle   # safety, hang, liveness (about 10 min)
```

`JAVA=/opt/homebrew/opt/openjdk/bin/java` picks a JDK that isn't on `PATH`. TLC needs a file named after its module, so the script copies each spec into a temporary folder as `NotesPersistence.tla` / `DeleteVsJobs.tla`. The `.cfg` files next to the specs hold the bounds and the properties. Both specs pass as committed, in a few seconds. To see a counterexample, edit the `.cfg`: set a `Fix*` constant to `FALSE` (notes), or add `NoJobOnDeletedMeeting` or set `FK = FALSE` (delete).

Bounds: two documents (the live notes L and the meeting's notes M), 3 user edits, 5 revisions per entry, at most one crash; two jobs of any kind (all 25 pairs) against one delete.

## Notes persistence: results

"Current" is the code before the fixes (all `Fix*` = `FALSE`). "Fixed" is with them.

| Property | Current | Fixed |
| --- | --- | --- |
| `NoEditLost`: every edit is in memory, on disk or in a crash draft | holds outside the attach window (see below) | holds |
| `HandoffKeepsEdits`: after finalize, the meeting's notes hold the live notes and what was typed into the meeting | **violated** (bugs 1 and 2) | holds |
| `DiscardOnlyEmpty`: finalize only discards a meeting the user wrote nothing in | **violated** (bug 1) | holds |
| `NoRegression`: an older write never replaces newer content on disk | holds | holds |
| `SavedMeansOnDisk`: 'saved' only when disk holds the document | holds (M exempt between attach and reload) | holds |
| `LoadKeepsDraft`: a load never replaces a newer local draft | holds outside the attach window | holds |
| `DeletedNotRecreated`: no unsaved entry or draft for a deleted meeting | **violated** (bug 3) | holds |
| `FlushSettles`: every navigation flush resolves or rejects | holds | holds |
| `NavEventuallySucceeds`: no navigation flush is blocked for good by another document | **violated** (bug 3) | holds |

Bugs found (each fixed in its own commit, with a test):

1. **Crash draft never written after a crash.** A live note reaches the crash draft at once but the folder only after the 200 ms debounce. After a crash nothing re-creates the live entry, so the rehydrated finalize's `flushNotes({ sessionId })` and transcript recovery (no flush at all) write nothing, and `attach_live_notes` copies the older file. A short meeting whose only note was in the draft is even auto-discarded. Fix: a scoped flush restores the named document's draft first; recovery flushes before attaching.
2. **Live notes dropped when the meeting's notes were edited while it finished.** After Stop the page shows the meeting's still-empty notes while finalize runs. A line typed there is newer than the live notes, so finalize saved the meeting's document back over the attached live notes. Fix: keep the meeting's document alone only if it already holds the live notes; otherwise keep both (`notesKeptAtHandoff`).
3. **Notes typed into a deleted meeting block navigation.** The short-meeting auto-discard deleted the meeting without `forgetNotes` and leaves its editor open; a save there fails on the foreign key and every global `flushNotes()` then fails (the #143 shape). Fix: `forgetNotes` makes later saves to that document no-ops; the auto-discard forgets the notes (`discardMeeting`).

Residual windows (`AttachWindowRaces = TRUE`): `attach_live_notes` overwrites the meeting's notes behind the service's back, and finalize only reconciles afterwards. A crash in the moment between attach and that reconcile, an editor load landing in it, or a keystroke in the one IPC round trip between attach and finalize's reload, can still lose the lines typed into the meeting after Stop (the live notes stay in `live-notes.json`). Closing these needs the merge to happen inside `attach_live_notes`, or the editor to be read-only until the handoff ends.

## Delete vs background jobs: results

| Property | FK on (production) | FK off |
| --- | --- | --- |
| `NoOrphanRows`: no rows for a meeting once its delete commits | holds | violated |
| `FolderGoneOrReported`: a folder left by `remove_dir_all` is always reported, never re-created | holds | holds |
| `NoJobOnDeletedMeeting`: no job still works on a deleted meeting | **violated** | violated |
| `JobsEnd`, `QueueReleased`: every job ends, the queue is never wedged | holds | holds |
| `WaitingPassDropped`: a deleted meeting's waiting final pass never comes back | holds | violated |

The race flagged in #135 is real: the busy check runs before the delete transaction, so a job registering in between, a final pass that upserted `pending_final_passes` but has not reached `enqueue()` yet, or calendar linking (never visible to the check) keeps running on the deleted meeting. `AtomicCheck = TRUE` (the check under one lock with the delete) does not close it, because a final pass is invisible to the check until it is enqueued. It is harmless because every meeting-keyed table has `FOREIGN KEY ... ON DELETE CASCADE` and the app's pool enforces foreign keys (sqlx's default): the job's writes fail, it ends with an error (a final pass keeps the live transcript, diarization records a failure), no row is orphaned, no waiting pass is retried, and no job creates the meeting folder. `a_job_writing_after_the_delete_fails_instead_of_orphaning_rows` (api.rs) pins that enforcement on the real pool; no other change was needed.

## Recording lifecycle: results

Every await is a step that succeeds, throws, or (for the cosmetic ones: bind, notes flushes, catalog and activity refresh, the native notification) never settles; failures and hangs draw on finite budgets, so every retry eventually succeeds. The user can start, stop, Return, Retry, Dismiss, stop or start from the tray or the meeting prompt (a start there reloads the page), reload and quit; sessionStorage survives a reload, not a quit. Fairness: native and frontend steps happen when enabled; the user eventually stops a live recording and eventually clicks an offered Retry.

Three configurations, all `Fix*` on: `recording-lifecycle.cfg` (safety: 2 sessions, 1 failure, 1 tray start; 72M states, about 5 min), `recording-lifecycle-hang.cfg` (liveness with one hang; 350k states), `recording-lifecycle-liveness.cfg` (liveness with no failure and one tray start). Turn a `Fix*` constant off to see its bug.

| Property | Before | After |
| --- | --- | --- |
| `OneRowPerSession`: at most one meeting row per session | **violated** (bug 2) | holds |
| `OneNativeRecording`: never two native recordings | holds | holds |
| `StoppedIsRecoverable`: a stopped recording is saved, discarded, or its folder is on disk | holds | holds |
| `LockHasOwner`: the lock is never held by a finished operation | holds | holds |
| `NoFinalizeWhileRecording`: never finalize a session the recorder still holds | **violated** (bug 3) | holds |
| `NoResurrection`: a finalized meeting's recovery draft is marked, so recovery never offers it again | **violated** (bug 6) | holds |
| `CompletedMeansSaved` | holds | holds |
| `ClaimSettles`: a claimed request is always acknowledged (else every start fails) | **violated** (bug 1) | holds |
| `LockAlwaysReleased`, `CanAlwaysStop` with one hanging cosmetic step | **violated** (bug 4) | holds |
| `EveryRecordingResolves`: every recording (and every start that failed after it began) ends saved, discarded, or failed with a retry that can succeed | **violated** (bugs 7 and 8) | holds |

Bugs (each fixed in its own commit, with a failing test first):

1. A claimed tray or meeting-prompt request that hit the early return (a recording already starting, live or stopping) or joined a running start was never acknowledged; the native side then refused every start with "Recording request is already claimed" until restart.
2. Concurrent `persistStartedSession` calls (two Returns, Retry and Return, Stop during Return, a stale Retry after the meeting was saved) each created a meeting row.
3. After a reload during a start, Stop while still starting finalized the session (the native stop said "already stopped"); the recording then went live and its transcript was never saved.
4. The start held the lock across bind, notes flush, catalog and activity refresh; stop and finalize across notes flushes and the catalog refresh. One that never settled left Stop disabled or "Finishing meeting" forever.
5. A failed activity refresh after a successful start reported "Recording could not start" (from the sweep; the model's rehydrate failure branch). Also from the sweep: a failed duration read before the native stop aborted the stop.
6. A meeting finalized after a newer session started (tray stop, then tray start) never marked its recovery draft; recovery offered it again after a restart.
7. A tray stop that landed while another operation held the lock was never finalized: the refusal was swallowed and nothing re-ran the snapshot effect.

8. A recording whose native start or stop ended with an error has no completed transcript history (`completed_snapshot_after_success` publishes only on success), so its finalization failed at the transcript read on every retry. Now (`FixLiveFallback`) it is saved from the live transcript in IndexedDB; the final pass replaces that when the audio exists, and with no transcript and no audio the meeting is kept only for its notes. The model marks such sessions `natErr`; `Doomed(s)` is a retry that can never succeed, which `EveryRecordingResolves` no longer accepts as resolved. A finalization that failed on this page is no longer rerun every time the lock frees (`mem = "failed"`), which looped on a lasting failure.

Not a bug:

1. A sweep item: `set_live_transcription_enabled` failing before the native start fails the start closed, acknowledges the request and offers New meeting again.

## Notes navigation: results

`notes-navigation.tla`: two documents, one may become unsavable for good, and some navigations do not wait for the flush. Before the fix, `OnlyThePageBlocks` fails in four steps: type in A, A's folder goes, a navigation that does not wait leaves A, and now every navigation from B fails on A's save. Fixed: the unscoped flush still writes every unsaved document but only one on screen (subscribed to) can fail it; `OnlyThePageBlocks` and `CanAlwaysLeave` hold.

## What the models leave out

- Documents are sets of edits; there is no real text merging, so `notesKeptAtHandoff` is checked as a union. Its block, Markdown and AI-line handling is covered by unit tests, not by TLC.
- A disk write is atomic (the Rust side writes a temp file and renames it; the DB upsert is one statement). Writes to an existing meeting always eventually succeed; transient disk errors, and a full localStorage (a draft that cannot be written, by design since #143), are not modelled.
- One live session and one meeting; one crash; a single `loadNotes` slot per document (a newer load supersedes an older one, as `loadRequest` does).
- Rehydrated finalize and transcript recovery are modelled as the same flush-then-attach shape.
- Delete: one meeting, two jobs, coarse job steps (pre-registration write, registration, row writes, folder write, end). Job internals (models, cancellation, pause), the frontend's own delete gating and its event handling for deleted meetings are out of scope.
- Recording lifecycle: recovery ids are exact (in the app a record can pick up a stale `indexeddb_current_meeting_id` before `recording-started` arrives; the code never marks the current session's id from an older one). An IPC cut off by a reload is lost rather than landing later (a `createMeeting` that lands after a reload leaves an orphan row). React effects fire when their inputs change (activity snapshot, recording, the lock being released), not on every render. Pause/resume, resuming a saved meeting, imports and the final pass are left out; post-processing is one step. Sessions, reloads, quits and tray starts are bounded; two sessions with reloads and quits together is too big to finish, so reloads and quits are checked with one session.
- Notes navigation: two documents and their saved/unsaved state only; the notes-persistence spec covers revisions and drafts.

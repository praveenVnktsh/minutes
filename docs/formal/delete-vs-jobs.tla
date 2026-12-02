---------------------------- MODULE DeleteVsJobs ----------------------------
(***************************************************************************)
(* Model of meeting delete (api.rs discard_meeting: meeting_delete_blocker *)
(* check, SELECT folder, delete transaction, remove_dir_all) against the   *)
(* background jobs that write to a meeting:                                *)
(*   "pass"     final pass / re-transcription / import, in the             *)
(*              transcription queue: queue_final_pass upserts              *)
(*              pending_final_passes ("pre"), enqueue() registers the      *)
(*              activity ("reg", busy), the worker runs it: transcript     *)
(*              transaction ("row"), transcripts.json ("file").            *)
(*   "waiting"  the power / models watcher: lists waiting passes, then     *)
(*              queue_final_pass for each (same steps as "pass").          *)
(*   "diarize"  the diarization resume: RunningSlot ("reg"), then          *)
(*              diarization_state and the speakers transaction, files.     *)
(*   "summary"  AI notes: cancellation token ("reg"), then rows.           *)
(*   "calendar" attendee linking spawned on bind: never visible to the     *)
(*              busy check once the recording ended; meeting_attendees.    *)
(* Every meeting-keyed table has FOREIGN KEY ... ON DELETE CASCADE and the *)
(* production pool enforces foreign keys (sqlx's default), so a row        *)
(* written for a gone meeting fails. FK = FALSE models a pool without      *)
(* enforcement. AtomicCheck models a busy check under one lock with the    *)
(* delete.                                                                 *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Jobs, FK, AtomicCheck

Kinds == {"pass", "waiting", "diarize", "summary", "calendar"}

Steps(k) ==
    CASE k = "pass"     -> <<"pre", "reg", "row", "file", "end">>
      [] k = "waiting"  -> <<"pre", "reg", "row", "file", "end">>
      [] k = "diarize"  -> <<"reg", "row", "row", "file", "end">>
      [] k = "summary"  -> <<"reg", "row", "end">>
      [] k = "calendar" -> <<"row", "end">>

VARIABLES
    meeting,    \* the meetings row exists
    rows,       \* meeting-keyed rows for it (any table, pending_final_passes included)
    folder,     \* the recording folder exists
    kind,       \* [j -> its kind], chosen at Init
    jpc,        \* [j -> index into Steps(kind[j]); Len + 1 = finished]
    busy,       \* jobs visible to meeting_delete_blocker
    failed,     \* jobs whose write failed (they end with an error)
    dpc,        \* delete: "idle" "checked" "committed" "removing" "done" "left" "refused"
    dirty,      \* a file appeared in the folder while remove_dir_all ran
    queue       \* the transcription queue's active task (one at a time), or "none"

vars == <<meeting, rows, folder, kind, jpc, busy, failed, dpc, dirty, queue>>

Queued(j) == kind[j] \in {"pass", "waiting"}
Step(j) == IF jpc[j] <= Len(Steps(kind[j])) THEN Steps(kind[j])[jpc[j]] ELSE "done"
Started(j) == jpc[j] > 1 /\ Step(j) # "done"

Init ==
    /\ meeting = TRUE /\ rows = 1 /\ folder = TRUE
    /\ kind \in [Jobs -> Kinds]
    /\ jpc = [j \in Jobs |-> 1]
    /\ busy = {} /\ failed = {}
    /\ dpc = "idle" /\ dirty = FALSE
    /\ queue = "none"

Advance(j) == jpc' = [jpc EXCEPT ![j] = @ + 1]
Finish(j)  == jpc' = [jpc EXCEPT ![j] = Len(Steps(kind[j])) + 1]

\* A row write: lands, or fails on the foreign key when the meeting is gone
\* (the job then ends with an error, releasing what it holds).
WriteRow(j) ==
    /\ Step(j) \in {"pre", "row"}
    /\ (Step(j) = "row" /\ Queued(j)) => queue = j
    /\ IF meeting \/ ~FK
       THEN /\ rows' = rows + 1 /\ Advance(j)
            /\ UNCHANGED <<failed, busy, queue>>
       ELSE /\ failed' = failed \cup {j}
            /\ Finish(j)
            /\ busy' = busy \ {j}
            /\ queue' = IF queue = j THEN "none" ELSE queue
            /\ UNCHANGED rows
    /\ UNCHANGED <<meeting, folder, kind, dpc, dirty>>

\* Becoming visible to the busy check (register_task, RunningSlot, token).
Register(j) ==
    /\ Step(j) = "reg"
    /\ busy' = busy \cup {j}
    /\ Advance(j)
    /\ UNCHANGED <<meeting, rows, folder, kind, failed, dpc, dirty, queue>>

\* The queue worker picks the next task.
Activate(j) ==
    /\ Queued(j) /\ Step(j) = "row" /\ queue = "none"
    /\ queue' = j
    /\ UNCHANGED <<meeting, rows, folder, kind, jpc, busy, failed, dpc, dirty>>

\* transcripts.json / diarization.json: temp file and rename inside the
\* folder; fails when the folder is gone. Never creates the folder.
WriteFile(j) ==
    /\ Step(j) = "file"
    /\ Queued(j) => queue = j
    /\ dirty' = (dirty \/ (folder /\ dpc = "removing"))
    /\ Advance(j)
    /\ UNCHANGED <<meeting, rows, folder, kind, busy, failed, dpc, queue>>

End(j) ==
    /\ Step(j) = "end"
    /\ busy' = busy \ {j}
    /\ queue' = IF queue = j THEN "none" ELSE queue
    /\ Advance(j)
    /\ UNCHANGED <<meeting, rows, folder, kind, failed, dpc, dirty>>

\* meeting_delete_blocker: refused while a job is visible.
Check ==
    /\ dpc = "idle"
    /\ dpc' = IF busy = {} THEN "checked" ELSE "refused"
    /\ UNCHANGED <<meeting, rows, folder, kind, jpc, busy, failed, dirty, queue>>

\* The delete transaction: every meeting-keyed table, then the meeting.
Commit ==
    /\ dpc = "checked"
    /\ IF AtomicCheck /\ busy # {}
       THEN dpc' = "refused" /\ UNCHANGED <<meeting, rows>>
       ELSE dpc' = "committed" /\ meeting' = FALSE /\ rows' = 0
    /\ UNCHANGED <<folder, kind, jpc, busy, failed, dirty, queue>>

RemoveStart ==
    /\ dpc = "committed"
    /\ dpc' = "removing"
    /\ UNCHANGED <<meeting, rows, folder, kind, jpc, busy, failed, dirty, queue>>

\* remove_dir_all: a file created while it runs makes the last rmdir fail
\* (ENOTEMPTY); the folder is then reported in DiscardMeetingResult.
RemoveEnd ==
    /\ dpc = "removing"
    /\ IF dirty THEN dpc' = "left" /\ UNCHANGED folder
       ELSE dpc' = "done" /\ folder' = FALSE
    /\ UNCHANGED <<meeting, rows, kind, jpc, busy, failed, dirty, queue>>

JobStep(j) == WriteRow(j) \/ Register(j) \/ Activate(j) \/ WriteFile(j) \/ End(j)

Next ==
    \/ \E j \in Jobs : JobStep(j)
    \/ Check \/ Commit \/ RemoveStart \/ RemoveEnd

Spec == Init /\ [][Next]_vars
        /\ WF_vars(Check \/ Commit \/ RemoveStart \/ RemoveEnd)
        /\ \A j \in Jobs : WF_vars(JobStep(j))

-----------------------------------------------------------------------------
\* D1. Once the delete committed, no rows exist for the meeting.
NoOrphanRows == ~meeting => rows = 0

\* D2. A delete that reports success leaves no folder; a folder left behind
\* is reported (dpc = "left"); no job re-creates it.
FolderGoneOrReported == dpc = "done" => ~folder

\* D3. No job is still working on the meeting when its delete commits (the
\* race the busy check was meant to prevent).
NoJobOnDeletedMeeting == ~meeting => \A j \in Jobs : ~Started(j) \/ kind[j] = "calendar"

\* D4. Every job ends (with or without an error); the queue is released.
JobsEnd == <>[](\A j \in Jobs : Step(j) = "done")
QueueReleased == <>[](queue = "none")

\* D5. A deleted meeting's pending (waiting) final pass is dropped: its row
\* never comes back.
WaitingPassDropped == [](~meeting => [](rows = 0))
=============================================================================

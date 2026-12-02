--------------------------- MODULE NotesPersistence ---------------------------
(***************************************************************************)
(* Model of frontend/src/services/notePersistenceService.ts and the        *)
(* live-session -> meeting notes handoff (RecordingControllerContext       *)
(* finalize: flush, load, attach_live_notes, keep-newer, reload), crash    *)
(* recovery, and meeting delete (forgetNotes, short-meeting auto-discard). *)
(*                                                                         *)
(* Two documents: L, the live session's notes (live-notes.json in the      *)
(* recording folder) and M, the meeting's notes (meeting_notes row).       *)
(* A document's content is the set of user edits it holds; edits are       *)
(* numbered in the order they were made, so the newest edit in a document  *)
(* stands for its updatedAt.                                               *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS
    MaxEdits,        \* user edits in a behaviour
    MaxRev,          \* revisions per entry (bounds saveNotes)
    FixFlushDrafts,  \* fix 1: a scoped flush restores the target's crash draft first
    FixHandoff,      \* fix 2: a newer meeting document that lacks the live notes is merged, not kept alone
    FixForget,       \* fix 3: forgotten (deleted) meetings ignore later saves
    AttachWindowRaces, \* allow a crash, or another load of M, between attach_live_notes and the compare
    NONE             \* model value: no document / no draft / no write

Docs == {"L", "M"}

Max(S) == IF S = {} THEN 0 ELSE CHOOSE x \in S : \A y \in S : y <= x

VARIABLES
    E,          \* in-memory entries: [d -> record]
    disk,       \* [d -> content set, or NONE when nothing is stored]
    draft,      \* [d -> [rev, ack, content] or NONE]   (localStorage)
    edits,      \* edits made so far
    userEdits,  \* [d -> set of edits the user typed into d]
    pc,         \* finalize / recovery program counter
    attached,   \* what attach_live_notes copied (content or NONE)
    deleted,    \* M's meeting row is gone (writes to M fail: FK)
    forgotten,  \* forgetNotes ran for M
    editorM,    \* the meeting notes editor for M is mounted (user can type)
    crashed,    \* a crash happened (at most one)
    nav,        \* a global flushNotes() for navigation
    navDocs,    \* the entries that flush awaits
    load,       \* [d -> NONE or [revAt, pending, read, val]] (one pending load per document)
    regressed,  \* an older service write replaced newer content on disk
    autoDiscarded \* "no", or finalize discarded M as short and "empty" / "withNotes"

vars == <<E, disk, draft, edits, userEdits, pc, attached, deleted, forgotten,
          editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

Absent == [present |-> FALSE, rev |-> 0, ack |-> 0, content |-> {}, hasDoc |-> FALSE,
           timer |-> FALSE, want |-> FALSE, inflight |-> NONE, state |-> "saved"]

\* entry(target): an absent entry is created, restoring its crash draft.
Restored(d) ==
    IF E[d].present THEN E[d]
    ELSE IF draft[d] = NONE THEN [Absent EXCEPT !.present = TRUE]
    ELSE [Absent EXCEPT !.present = TRUE, !.rev = draft[d].rev,
                        !.ack = IF draft[d].ack < draft[d].rev THEN draft[d].ack ELSE draft[d].rev,
                        !.content = draft[d].content, !.hasDoc = TRUE,
                        !.state = IF draft[d].rev > draft[d].ack THEN "unsaved" ELSE "saved"]

\* persistDraft: kept while a revision is not on disk, removed once it is.
DraftOf(e) == IF e.rev > e.ack THEN [rev |-> e.rev, ack |-> e.ack, content |-> e.content] ELSE NONE

\* A save to disk succeeds unless the meeting row is gone (FK) or the
\* recording folder was removed with it.
CanWrite(d) == ~deleted

Drained(d) == ~E[d].present \/ (E[d].rev <= E[d].ack /\ E[d].inflight = NONE)
Failed(d)  == E[d].present /\ E[d].state = "error" /\ E[d].inflight = NONE /\ ~E[d].want

-----------------------------------------------------------------------------
Init ==
    /\ E = [d \in Docs |-> Absent]
    /\ disk = [d \in Docs |-> NONE]
    /\ draft = [d \in Docs |-> NONE]
    /\ edits = 0
    /\ userEdits = [d \in Docs |-> {}]
    /\ pc = "recording"
    /\ attached = NONE
    /\ deleted = FALSE
    /\ forgotten = FALSE
    /\ editorM = FALSE
    /\ crashed = FALSE
    /\ nav = "idle"
    /\ navDocs = {}
    /\ load = [d \in Docs |-> NONE]
    /\ regressed = FALSE
    /\ autoDiscarded = "no"

\* saveNotes(target, document)
SaveNotes(d, newContent, base) ==
    LET e == [base EXCEPT !.content = newContent, !.hasDoc = TRUE, !.rev = base.rev + 1,
                          !.state = IF base.inflight # NONE THEN "saving" ELSE "unsaved",
                          !.timer = TRUE]
    IN /\ E' = [E EXCEPT ![d] = e]
       /\ draft' = [draft EXCEPT ![d] = DraftOf(e)]

UserEdit(d) ==
    /\ edits < MaxEdits
    /\ IF d = "L" THEN pc = "recording"
       ELSE /\ editorM
            /\ ~(FixForget /\ forgotten)   \* fix 3: saveNotes ignores a forgotten meeting
            \* Typing into the stale pre-attach document while finalize goes
            \* from attach to its reload (one IPC round trip; residual window).
            /\ (AttachWindowRaces \/ pc \notin {"compare", "reload", "reload_wait"})
    /\ LET base == Restored(d) IN
       /\ base.rev < MaxRev
       \* The editor only edits a loaded document; once mounted it keeps
       \* calling saveNotes with the document it shows, even after the entry
       \* was forgotten.
       /\ (d = "M" => base.hasDoc \/ forgotten)
       /\ SaveNotes(d, base.content \cup {edits + 1}, base)
    /\ edits' = edits + 1
    /\ userEdits' = [userEdits EXCEPT ![d] = @ \cup {edits + 1}]
    /\ UNCHANGED <<disk, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

TimerFires(d) ==
    /\ E[d].present /\ E[d].timer
    /\ E' = [E EXCEPT ![d].timer = FALSE, ![d].want = TRUE]
    /\ UNCHANGED <<disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* drainWrites / startWrite
StartWrite(d) ==
    /\ E[d].present /\ E[d].want /\ E[d].inflight = NONE
    /\ IF E[d].rev > E[d].ack /\ E[d].hasDoc
       THEN E' = [E EXCEPT ![d].inflight = [rev |-> E[d].rev, content |-> E[d].content],
                           ![d].state = "saving", ![d].timer = FALSE]
       ELSE E' = [E EXCEPT ![d].want = FALSE]
    /\ UNCHANGED <<disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* The save reaches disk and is acknowledged (one step: the Rust side
\* writes atomically, a crash in between is the same as before or after).
WriteSucceeds(d) ==
    /\ E[d].present /\ E[d].inflight # NONE /\ CanWrite(d)
    /\ LET w == E[d].inflight
           newAck == IF w.rev > E[d].ack THEN w.rev ELSE E[d].ack
           e == [E[d] EXCEPT !.ack = newAck, !.inflight = NONE,
                             !.state = IF E[d].rev = newAck THEN "saved" ELSE "unsaved"]
       IN /\ disk' = [disk EXCEPT ![d] = w.content]
          /\ regressed' = (regressed \/ (disk[d] # NONE /\ Max(w.content) < Max(disk[d])))
          /\ E' = [E EXCEPT ![d] = e]
          /\ draft' = [draft EXCEPT ![d] = DraftOf(e)]
    /\ UNCHANGED <<edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, autoDiscarded>>

WriteFails(d) ==
    /\ E[d].present /\ E[d].inflight # NONE /\ ~CanWrite(d)
    /\ E' = [E EXCEPT ![d].inflight = NONE, ![d].state = "error", ![d].want = FALSE]
    /\ UNCHANGED <<disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* flushEntry: cancel the timer and drain. A scoped flush only sees entries
\* in memory, unless fix 1 restores the target's draft first.
RequestFlush(d) ==
    IF E[d].present \/ (FixFlushDrafts /\ draft[d] # NONE)
    THEN LET b == Restored(d) IN [E EXCEPT ![d] = [b EXCEPT !.timer = FALSE, !.want = TRUE]]
    ELSE E

\* loadNotes(target): snapshot, read the disk, apply.
LoadRec(b) == [revAt |-> b.rev, read |-> FALSE, val |-> NONE,
               pending |-> (b.rev > b.ack \/ b.inflight # NONE \/ b.timer)]

\* A newer load supersedes an older one (loadRequest), so one slot per document.
LoadStart(d) ==
    /\ E' = [E EXCEPT ![d] = Restored(d)]
    /\ load' = [load EXCEPT ![d] = LoadRec(Restored(d))]

LoadRead(d) ==
    /\ load[d] # NONE /\ ~load[d].read
    /\ load' = [load EXCEPT ![d].read = TRUE, ![d].val = disk[d]]
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, regressed, autoDiscarded>>

LoadApply(d) ==
    LET l == load[d]
        newer == l.pending \/ E[d].rev # l.revAt \/ E[d].rev > E[d].ack
    IN IF newer THEN E' = E
       ELSE IF l.val = NONE
            THEN E' = [E EXCEPT ![d].content = {}, ![d].hasDoc = (d = "M")]  \* createEmpty in the editor
            ELSE E' = [E EXCEPT ![d].content = l.val, ![d].hasDoc = TRUE,
                                ![d].rev = IF E[d].rev < 1 THEN 1 ELSE E[d].rev,
                                ![d].ack = IF E[d].rev < 1 THEN 1 ELSE E[d].rev,
                                ![d].state = "saved"]

LoadFinish(d) ==
    /\ load[d] # NONE /\ load[d].read
    \* An editor load landing between attach and compare replaces the entry
    \* object finalize compares (residual window, see README).
    /\ (AttachWindowRaces \/ ~(d = "M" /\ pc = "compare"))
    /\ LoadApply(d)
    /\ draft' = [draft EXCEPT ![d] = IF E'[d].rev <= E'[d].ack THEN NONE ELSE draft[d]]
    /\ load' = [load EXCEPT ![d] = NONE]
    /\ UNCHANGED <<disk, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, nav, navDocs, regressed, autoDiscarded>>

-----------------------------------------------------------------------------
(* Recording, stop and finalize *)

\* Native stop: the live pad unmounts (flushing L) and the meeting page
\* switches to the meeting notes editor, which loads M.
Stop ==
    /\ pc = "recording"
    /\ pc' = "flushL"
    /\ editorM' = TRUE
    /\ E' = [RequestFlush("L") EXCEPT !["M"] = Restored("M")]
    /\ load' = [load EXCEPT !["M"] = LoadRec(Restored("M"))]
    /\ UNCHANGED <<disk, draft, edits, userEdits, attached, deleted, forgotten, crashed, nav, navDocs, regressed, autoDiscarded>>

\* flushNotes({sessionId}) / flushNotes({meetingId}): request, then await.
FlushStep(d, here, next) ==
    /\ pc = here
    /\ E' = RequestFlush(d)
    /\ pc' = here \o "_wait"
    /\ UNCHANGED <<disk, draft, edits, userEdits, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

FlushWait(d, here, next) ==
    /\ pc = here \o "_wait"
    /\ \/ /\ Drained(d) /\ pc' = next
       \/ /\ Failed(d) /\ pc' = here     \* finalize throws; retried later
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

FinalizeLoad(here, next) ==
    /\ pc = here
    /\ LoadStart("M")
    /\ pc' = here \o "_wait"
    /\ UNCHANGED <<disk, draft, edits, userEdits, attached, deleted, forgotten, editorM, crashed, nav, navDocs, regressed, autoDiscarded>>

FinalizeLoadWait(here, next) ==
    /\ pc = here \o "_wait" /\ load["M"] = NONE
    /\ pc' = next
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* attach_live_notes: copies the live document on disk into the meeting.
Attach ==
    /\ pc = "attach"
    /\ attached' = disk["L"]
    /\ disk' = IF disk["L"] = NONE THEN disk ELSE [disk EXCEPT !["M"] = disk["L"]]
    /\ pc' = "compare"
    /\ UNCHANGED <<E, draft, edits, userEdits, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* Keep the meeting's document when its updatedAt is newer than the live one
\* (the entry object loadNotes returned: its current document). Fix 2 keeps
\* both when that document does not already hold the live notes.
Kept == IF FixHandoff /\ ~(attached \subseteq E["M"].content)
        THEN E["M"].content \cup attached ELSE E["M"].content
Compare ==
    /\ pc = "compare"
    /\ IF E["M"].hasDoc /\ attached # NONE /\ Max(E["M"].content) > Max(attached) /\ E["M"].rev < MaxRev
       THEN /\ SaveNotes("M", Kept, E["M"])
            /\ pc' = "flushM2"
       ELSE /\ pc' = "reload"
            /\ UNCHANGED <<E, draft, autoDiscarded>>
    /\ UNCHANGED <<disk, edits, userEdits, attached, deleted, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* A short meeting with no notes and no transcript is discarded at the end
\* of finalize (api_discard_meeting, without forgetNotes); otherwise done.
Finish ==
    /\ pc = "finish"
    /\ \/ /\ pc' = "done" /\ UNCHANGED <<deleted, forgotten, autoDiscarded>>
       \/ /\ E["M"].content = {}          \* what finalize sees: no notes
          /\ deleted' = TRUE /\ pc' = "deleted"
          /\ forgotten' = FixForget
          /\ autoDiscarded' = IF userEdits["L"] \cup userEdits["M"] = {} THEN "empty" ELSE "withNotes"
    /\ disk' = IF pc' = "deleted" THEN [d \in Docs |-> NONE] ELSE disk   \* rows and folder go
    /\ UNCHANGED <<E, draft, edits, userEdits, attached, editorM, crashed, nav, navDocs, load, regressed>>

\* The Delete dialog: api_discard_meeting, then forgetNotes, then the page
\* leaves (router.replace). The user can still type in between.
DeleteDialog ==
    /\ pc = "done" /\ ~deleted
    /\ deleted' = TRUE
    /\ pc' = "deleted"
    /\ disk' = [d \in Docs |-> NONE]
    /\ UNCHANGED <<E, draft, edits, userEdits, attached, forgotten, editorM, crashed, nav, navDocs, load, regressed, autoDiscarded>>

Forget ==
    /\ deleted /\ ~forgotten /\ pc = "deleted"
    /\ forgotten' = TRUE
    /\ E' = [E EXCEPT !["M"] = Absent]
    /\ draft' = [draft EXCEPT !["M"] = NONE]
    /\ load' = [load EXCEPT !["M"] = NONE]
    /\ UNCHANGED <<disk, edits, userEdits, pc, attached, deleted, editorM, crashed, nav, navDocs, regressed, autoDiscarded>>

LeavePage ==
    /\ editorM /\ deleted /\ forgotten
    /\ editorM' = FALSE
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, pc, attached, deleted, forgotten, crashed, nav, navDocs, load, regressed, autoDiscarded>>

\* The app crashes: memory is gone, localStorage and disk stay. On restart
\* the persisted session's finalize runs again from the top (the recovery
\* path is the same shape: flush the session's notes, then attach).
Crash ==
    /\ ~crashed /\ pc \notin {"done", "deleted"}
    \* attach_live_notes overwrites M before finalize merges; a crash in
    \* between is a known residual window (see README).
    /\ (AttachWindowRaces \/ pc # "compare")
    /\ crashed' = TRUE
    /\ E' = [d \in Docs |-> Absent]
    /\ load' = [d \in Docs |-> NONE]
    /\ nav' = "idle" /\ navDocs' = {}
    /\ pc' = "flushL"
    /\ editorM' = FALSE
    /\ UNCHANGED <<disk, draft, edits, userEdits, attached, deleted, forgotten, regressed, autoDiscarded>>

\* After a restart the meeting page may be opened again.
ReopenEditor ==
    /\ crashed /\ ~editorM /\ ~deleted
    /\ editorM' = TRUE
    /\ LoadStart("M")
    /\ UNCHANGED <<disk, draft, edits, userEdits, pc, attached, deleted, forgotten, crashed, nav, navDocs, regressed, autoDiscarded>>

\* Navigation: await flushNotes() over every entry in memory.
NavStart ==
    /\ nav = "idle"
    /\ nav' = "pending"
    /\ navDocs' = {d \in Docs : E[d].present}
    /\ E' = [d \in Docs |-> IF E[d].present
                            THEN [E[d] EXCEPT !.timer = FALSE, !.want = TRUE] ELSE E[d]]
    /\ UNCHANGED <<disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, load, regressed, autoDiscarded>>

NavSettle ==
    /\ nav = "pending"
    /\ \A d \in navDocs : Drained(d) \/ Failed(d)
    /\ nav' = IF \A d \in navDocs : Drained(d) THEN "ok" ELSE "failed"
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, navDocs, load, regressed, autoDiscarded>>

NavAgain ==
    /\ nav \in {"ok", "failed"}
    /\ nav' = "idle" /\ navDocs' = {}
    /\ UNCHANGED <<E, disk, draft, edits, userEdits, pc, attached, deleted, forgotten, editorM, crashed, load, regressed, autoDiscarded>>

Finalize ==
    \/ FlushStep("L", "flushL", "flushM") \/ FlushWait("L", "flushL", "flushM")
    \/ FlushStep("M", "flushM", "load") \/ FlushWait("M", "flushM", "load")
    \/ FinalizeLoad("load", "attach") \/ FinalizeLoadWait("load", "attach")
    \/ Attach \/ Compare
    \/ FlushStep("M", "flushM2", "reload") \/ FlushWait("M", "flushM2", "reload")
    \/ FinalizeLoad("reload", "finish") \/ FinalizeLoadWait("reload", "finish")
    \/ Finish

Next ==
    \/ \E d \in Docs : UserEdit(d) \/ TimerFires(d) \/ StartWrite(d) \/ WriteSucceeds(d)
                       \/ WriteFails(d) \/ LoadRead(d) \/ LoadFinish(d)
    \/ Stop \/ Finalize \/ DeleteDialog \/ Forget \/ LeavePage \/ Crash \/ ReopenEditor
    \/ NavStart \/ NavSettle \/ NavAgain

\* Fairness: the system's own steps happen; the user may stop typing.
Fairness ==
    /\ \A d \in Docs : WF_vars(TimerFires(d)) /\ WF_vars(StartWrite(d))
                       /\ WF_vars(WriteSucceeds(d)) /\ WF_vars(WriteFails(d))
                       /\ WF_vars(LoadRead(d)) /\ WF_vars(LoadFinish(d))
    /\ WF_vars(Stop) /\ WF_vars(Finalize) /\ WF_vars(Forget) /\ WF_vars(LeavePage)
    /\ WF_vars(NavStart) /\ WF_vars(NavSettle) /\ WF_vars(NavAgain)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Properties *)

TypeOK == pc \in {"recording", "flushL", "flushL_wait", "flushM", "flushM_wait", "load", "load_wait",
                  "attach", "compare", "flushM2", "flushM2_wait", "reload", "reload_wait",
                  "finish", "done", "deleted"}

Durable(d) == (IF disk[d] = NONE THEN {} ELSE disk[d])
              \cup (IF draft[d] = NONE THEN {} ELSE draft[d].content)
              \cup (IF E[d].present THEN E[d].content ELSE {})

\* S1. The user's latest edit is never lost: it is in memory, on disk or in
\* a crash draft of the document it was typed into.
NoEditLost == ~deleted => \A d \in Docs : \A e \in userEdits[d] : e \in Durable(d)

\* S1''. Finalize only discards a meeting the user wrote nothing in.
DiscardOnlyEmpty == autoDiscarded # "withNotes"

\* S1'. After the handoff the meeting's notes hold everything the user
\* typed, live notes included (unless the meeting was deleted).
HandoffKeepsEdits ==
    pc = "done" /\ ~deleted /\ load["M"] = NONE =>
        (userEdits["L"] \cup userEdits["M"]) \subseteq Durable("M")

\* S2. An older service write never replaces newer content on disk.
NoRegression == ~regressed

\* S3. 'saved' only when disk holds the entry's document. attach_live_notes
\* writes M behind the service's back, so M is exempt from the attach until
\* finalize reloads it (the window HandoffKeepsEdits covers).
AttachWindow == pc \in {"compare", "flushM2", "flushM2_wait", "reload", "reload_wait"}
SavedMeansOnDisk ==
    \A d \in Docs : (E[d].present /\ E[d].hasDoc /\ E[d].state = "saved" /\ E[d].inflight = NONE
                     /\ ~deleted /\ ~(d = "M" /\ AttachWindow))
                    => disk[d] = E[d].content \/ (disk[d] = NONE /\ E[d].content = {})

\* S4. A load never replaces a newer local draft: whenever an entry has an
\* unsaved revision, its document still holds every edit typed into it.
LoadKeepsDraft ==
    ~deleted => \A d \in Docs : E[d].present /\ E[d].rev > E[d].ack =>
                    userEdits[d] \subseteq E[d].content \cup (IF disk[d] = NONE THEN {} ELSE disk[d])

\* S5. A deleted meeting's notes are never re-created (no unsaved entry or
\* crash draft left behind for it).
DeletedNotRecreated ==
    deleted /\ (forgotten \/ autoDiscarded # "no") =>
        draft["M"] = NONE /\ ~(E["M"].present /\ E["M"].rev > E["M"].ack)

\* L1. Every navigation flush settles.
FlushSettles == (nav = "pending") ~> (nav # "pending")
\* L2. No navigation flush is blocked for good by another document.
NavEventuallySucceeds == (nav = "pending") ~> (nav = "ok")
=============================================================================

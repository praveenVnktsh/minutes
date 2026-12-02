------------------------------ MODULE RecordingLifecycle ------------------------------
(***************************************************************************)
(* The recording lifecycle of Minutes, abstracted for model checking.      *)
(*                                                                         *)
(* Frontend: frontend/src/contexts/RecordingControllerContext.tsx          *)
(*   runLifecycle (the synchronous lock), startRecording / performStart,   *)
(*   persistStartedSession, stopRecording / performStop, finalizeRecording *)
(*   (with its sessionStorage checkpoints), returnToRecording, the         *)
(*   reportError retry actions, the recording-start request handler, the   *)
(*   snapshot effect and the recording-stop-complete listener.             *)
(* Native: meeting_activity.rs (activity store, bind, finish),             *)
(*   audio/recording_commands.rs + lib.rs (start/stop commands),           *)
(*   meeting_prompt.rs (pending request: claim / begin / acknowledge).     *)
(*                                                                         *)
(* Every await is a step that can succeed, fail (throw) or, for steps in   *)
(* the non-essential set, never resolve (hang). Failures and hangs draw on *)
(* finite budgets, so "a retry eventually succeeds" holds in every         *)
(* behaviour. The user can start, stop, return, retry, dismiss, start from *)
(* the tray or meeting prompt (which reloads the page), reload and quit.   *)
(* sessionStorage (`ss`) survives a reload but not a quit, as in WKWebView.*)
(*                                                                         *)
(* The Fix* constants switch the fixes on, so the same spec shows each bug *)
(* (fix off) and its absence (fix on).                                     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Sess,             \* native session ids, e.g. {1, 2}
  MaxFail,          \* how many awaited steps may throw, in total
  MaxHang,          \* how many non-essential steps may never resolve
  MaxReload,        \* plain page reloads
  MaxRestart,       \* app quits and relaunches
  MaxTray,          \* tray / meeting-prompt start requests (each reloads the page)
  FixRequestAck,    \* a start request that does not reach the native start is acknowledged
  FixSingleFlight,  \* concurrent persistStartedSession calls for a session share one call
  FixStartLock,     \* the lock is not held across cosmetic awaits (the native notification part landed in #145)
  FixStopStarting,  \* a stop never finalizes a session the native recorder still holds
  FixRetryAfterLock, \* a finalization refused while the lock was busy is retried once it frees
  FixLiveFallback,  \* an errored session (no native history) is saved from its live transcript
  FixMarkOwn        \* a finalization marks its own recovery entry even when a newer session is current

NoSess == 0
PCallers == {"s", "u1", "u2"}   \* persistStartedSession callers: the start op, two user calls (Return/Retry)

VARIABLES
  \* ---- native (Rust) ----
  natSt,      \* "idle" | "starting" | "live" | "stopping"   (activity recording + IS_RECORDING)
  natSid,     \* session of the native recorder
  nsPc,       \* native start command: "idle" | "begin" | "live" | "notify" | "ret_ok" | "ret_err"
  nsReq,      \* the native start holds the pending request
  nsCaller,   \* "page" | "orphan" (the page that awaited it was reloaded)
  nsSid,
  nstPc,      \* native stop command: "idle" | "tail" | "ret_ok" | "ret_err"
  nstCaller,  \* "page" | "tray" | "orphan"
  terminal,   \* sessions whose activity is ready/failed
  bound,      \* sessions whose activity is bound to a meeting
  req,        \* pending recording request: "none" | "pending" | "claimed" | "starting"
  nextSid,
  \* ---- persistent: database, disk, IndexedDB ----
  rows,       \* meeting rows ever created per session
  saved,      \* sessions whose transcript was saved into a row
  discarded,  \* sessions discarded as too short
  folder,     \* sessions whose meeting folder is on disk
  recov,      \* IndexedDB recovery entry: "none" | "unsaved" | "marked"
  short,      \* the session turned out too short and empty (decided by the recording)
  natErr,     \* sessions whose native start or stop ended in an error (no transcript history)
  \* ---- sessionStorage (survives reload, not quit) ----
  ss,         \* [present, meeting (meetingId known), p (finalization checkpoint 0..5), marked]
  \* ---- page memory (lost on reload) ----
  lock, lockSid,
  sp, spReq, spDone,    \* start op
  pp, ppSid,            \* persistStartedSession calls
  tp, tpSid,            \* stop op
  fz, fzSid, fzOwner, fzRes,  \* finalizeRecording
  mem,        \* finalizationsRef: "none" | "idle" | "running" | "failed" (on this page) | "done"
  retryK, retryS,       \* retryActionRef
  hp,         \* request handler: "idle" | "claim"
  latest,     \* latestSessionIdRef
  snapDirty,  \* the activity snapshot changed; the snapshot effect will run
  stopEvt,    \* recording-stop-complete waiting for the listener
  hung,       \* processes stuck on a step that never resolves
  \* ---- budgets and history ----
  fails, hangs, reloads, restarts, trays,
  everLive

nativeVars == <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, req, nextSid>>
dbVars == <<rows, saved, discarded, folder, recov, short, natErr>>
pageVars == <<lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes,
              mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung>>
ctrVars == <<fails, hangs, reloads, restarts, trays, everLive>>
vars == <<nativeVars, dbVars, ss, pageVars, ctrVars>>

NoRec == [present |-> FALSE, meeting |-> FALSE, p |-> 0, marked |-> FALSE]
NewRec == [present |-> TRUE, meeting |-> FALSE, p |-> 0, marked |-> FALSE]
Max(S) == CHOOSE x \in S : \A y \in S : y <= x

\* Outcomes of an awaited step.
CanFail == fails < MaxFail
CanHang == hangs < MaxHang
Fail == fails' = fails + 1
Hang(proc) == /\ hangs' = hangs + 1
              /\ hung' = hung \cup {proc}

RecActive == natSt \in {"starting", "live", "stopping"}   \* the `recording` activity exists
UiRecording == natSt \in {"starting", "live"}               \* recordingState.isRecording
CmdPending == sp # "idle" \/ tp # "idle" \/ fz # "idle"     \* `command` disables the buttons
CurSid == IF RecActive THEN natSid ELSE latest

Init ==
  /\ natSt = "idle" /\ natSid = NoSess
  /\ nsPc = "idle" /\ nsReq = FALSE /\ nsCaller = "page" /\ nsSid = NoSess
  /\ nstPc = "idle" /\ nstCaller = "page"
  /\ terminal = {} /\ bound = {} /\ req = "none" /\ nextSid = 1
  /\ rows = [s \in Sess |-> 0] /\ saved = {} /\ discarded = {} /\ folder = {}
  /\ recov = [s \in Sess |-> "none"] /\ short = [s \in Sess |-> FALSE]
  /\ natErr = {}
  /\ ss = [s \in Sess |-> NoRec]
  /\ lock = "none" /\ lockSid = NoSess
  /\ sp = "idle" /\ spReq = FALSE /\ spDone = {}
  /\ pp = [c \in PCallers |-> "idle"] /\ ppSid = [c \in PCallers |-> NoSess]
  /\ tp = "idle" /\ tpSid = NoSess
  /\ fz = "idle" /\ fzSid = NoSess /\ fzOwner = "lock" /\ fzRes = "none"
  /\ mem = [s \in Sess |-> "none"]
  /\ retryK = "none" /\ retryS = NoSess
  /\ hp = "fresh" /\ latest = NoSess /\ snapDirty = FALSE /\ stopEvt = FALSE /\ hung = {}
  /\ fails = 0 /\ hangs = 0 /\ reloads = 0 /\ restarts = 0 /\ trays = 0
  /\ everLive = {}

-----------------------------------------------------------------------------
(* startRecording: the guard in front of runLifecycle('start').             *)
(* Refusals are LifecycleBusyError; reportError replaces the retry action.  *)
(* A refused request is acknowledged as not accepted by the handler.        *)
StartRecording(withReq, reqIfOk) ==
  LET unfinished == {s \in Sess : mem[s] \in {"idle", "running", "failed"}}
      running == \E s \in Sess : mem[s] = "running"
      refuse == /\ retryK' = "none" /\ retryS' = NoSess
                /\ req' = IF withReq THEN "none" ELSE req
                /\ UNCHANGED <<lock, lockSid, sp, spReq, spDone>>
  IN
  \/ /\ running
     /\ refuse
  \/ /\ ~running
     /\ lock \notin {"none", "start"}
     /\ refuse
  \/ /\ ~running
     /\ lock = "start"
     /\ IF FixRequestAck /\ withReq
          THEN refuse   \* a request never silently joins another start
          ELSE /\ req' = reqIfOk
               /\ UNCHANGED <<lock, lockSid, sp, spReq, spDone, retryK, retryS>>
  \/ /\ ~running
     /\ lock = "none"
     /\ lock' = "start" /\ lockSid' = NoSess
     /\ sp' = IF unfinished # {} THEN "retryfin" ELSE "early"
     /\ spReq' = withReq /\ spDone' = {}
     /\ req' = reqIfOk
     /\ UNCHANGED <<retryK, retryS>>

\* User: "New meeting" (disabled while recording, saving or a command runs).
UStart ==
  /\ natSt = "idle" /\ ~CmdPending
  /\ nextSid <= Max(Sess)   \* model bound: no clicks once every session id is used
  /\ StartRecording(FALSE, req)
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, nextSid>>
  /\ UNCHANGED <<dbVars, ss, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* Request handler: claim a pending request, then startRecording({requestId}).
\* hp = "fresh": the page has just loaded and re-reads the pending request.
HClaim ==
  /\ hp \in {"fresh", "idle"} /\ req = "pending"
  /\ hp' = "claim"
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, latest, snapDirty, stopEvt, hung, ctrVars>>

HStart ==
  /\ hp = "claim"
  /\ hp' = "idle"
  /\ IF req = "pending"
       THEN StartRecording(TRUE, "claimed")
       ELSE /\ retryK' = "none" /\ retryS' = NoSess   \* claim failed: "Recording request failed"
            /\ UNCHANGED <<req, lock, lockSid, sp, spReq, spDone>>
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, nextSid>>
  /\ UNCHANGED <<dbVars, ss, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, latest, snapDirty, stopEvt, hung, ctrVars>>

\* On load, getPendingRecordingRequest returns a request this controller claimed
\* before the reload: the handler starts it again.
HResume ==
  /\ hp = "fresh" /\ req = "claimed"
  /\ hp' = "idle"
  /\ StartRecording(TRUE, "claimed")
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, nextSid>>
  /\ UNCHANGED <<dbVars, ss, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, latest, snapDirty, stopEvt, hung, ctrVars>>

-----------------------------------------------------------------------------
(* performStart *)
SpStep(next) == sp' = next

\* Pre-start retry of earlier unfinished finalizations, one at a time, once each.
SpRetryFin ==
  /\ sp = "retryfin" /\ "sp" \notin hung
  /\ LET todo == {s \in Sess : mem[s] \in {"idle", "failed"} /\ s \notin spDone} IN
     IF todo = {} THEN /\ sp' = "early" /\ UNCHANGED <<fz, fzSid, fzOwner, fzRes, mem, spDone, ss>>
     ELSE \E s \in todo :
       IF ~ss[s].present
         THEN /\ mem' = [mem EXCEPT ![s] = "none"] /\ spDone' = spDone \cup {s}
              /\ UNCHANGED <<sp, fz, fzSid, fzOwner, fzRes, ss>>
         ELSE /\ fz = "idle"
              /\ fz' = "flush" /\ fzSid' = s /\ fzOwner' = "start" /\ fzRes' = "none"
              /\ mem' = [mem EXCEPT ![s] = "running"] /\ spDone' = spDone \cup {s}
              /\ sp' = "retrywait"
              /\ UNCHANGED ss
  /\ UNCHANGED <<nativeVars, dbVars, lock, lockSid, spReq, pp, ppSid, tp, tpSid, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

SpRetryWait ==
  /\ sp = "retrywait" /\ fzOwner = "start" /\ fz = "idle" /\ fzRes # "none"
  /\ sp' = "retryfin" /\ fzRes' = "none"
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* `if (recording && active) { navigate; return; }`
SpEarly ==
  /\ sp = "early" /\ "sp" \notin hung
  /\ IF RecActive
       THEN /\ sp' = "done"
            /\ req' = IF FixRequestAck /\ spReq THEN "none" ELSE req
       ELSE /\ sp' = "pre" /\ UNCHANGED req
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* set_live_transcription_enabled + model readiness, then the native start.
SpPre ==
  /\ sp = "pre" /\ "sp" \notin hung
  /\ \/ /\ nsPc = "idle"     \* a native start still running from a reloaded page holds the engine lock
        /\ sp' = "native" /\ nsPc' = "begin" /\ nsReq' = spReq /\ nsCaller' = "page"
        /\ UNCHANGED <<req, retryK, retryS, fails>>
     \/ /\ CanFail /\ Fail
        /\ sp' = "done"
        /\ req' = IF spReq THEN "none" ELSE req          \* rejectRequest
        /\ retryK' = "none" /\ retryS' = NoSess
        /\ UNCHANGED <<nsPc, nsReq, nsCaller>>
  /\ UNCHANGED <<natSt, natSid, nsSid, nstPc, nstCaller, terminal, bound, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, hung, hangs, reloads, restarts, trays, everLive>>

\* The native start returned to this page.
SpNative ==
  /\ sp = "native" /\ nsCaller = "page" /\ nsPc \in {"ret_ok", "ret_err"}
  /\ nsPc' = "idle"
  /\ IF nsPc = "ret_ok"
       THEN /\ ss' = [ss EXCEPT ![nsSid] = IF ss[nsSid].present THEN @ ELSE NewRec]
            /\ latest' = nsSid
            /\ sp' = "persist"
            /\ pp' = [pp EXCEPT !["s"] = "folder"] /\ ppSid' = [ppSid EXCEPT !["s"] = nsSid]
            /\ hung' = hung \ {"pps"}   \* an earlier call that hung is a separate, abandoned promise
            /\ UNCHANGED <<retryK, retryS>>
       ELSE /\ sp' = "done" /\ retryK' = "none" /\ retryS' = NoSess
            /\ UNCHANGED <<ss, latest, pp, ppSid, hung>>
  /\ UNCHANGED <<natSt, natSid, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, lock, lockSid, spReq, spDone, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, snapDirty, stopEvt, ctrVars>>

\* persistStartedSession has returned (its own failure shows a retry, never throws).
SpPersistDone ==
  \* With FixStartLock the start awaits only the meeting row; bind, notes
  \* flush, navigation and the catalog refresh carry on without the lock.
  /\ sp = "persist"
  /\ IF FixStartLock THEN pp["s"] \notin {"folder", "create"} ELSE pp["s"] = "idle"
  /\ sp' = IF FixStartLock THEN "done" ELSE "rehydrate"
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* `await rehydrate()` inside the try: a failure reports "Recording could not start".
SpRehydrate ==
  /\ sp = "rehydrate" /\ "sp" \notin hung
  /\ \/ /\ sp' = "done" /\ UNCHANGED <<retryK, retryS, fails, hangs, hung>>
     \/ /\ CanFail /\ Fail /\ sp' = "done" /\ retryK' = "none" /\ retryS' = NoSess
        /\ UNCHANGED <<hangs, hung>>
     \/ /\ CanHang /\ Hang("sp") /\ UNCHANGED <<sp, retryK, retryS, fails>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, reloads, restarts, trays, everLive>>

SpDone ==
  /\ sp = "done"
  /\ sp' = "idle" /\ spReq' = FALSE /\ spDone' = {}
  /\ lock' = "none" /\ lockSid' = NoSess
  /\ snapDirty' = (snapDirty \/ FixRetryAfterLock)
  /\ UNCHANGED <<nativeVars, dbVars, ss, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

-----------------------------------------------------------------------------
(* Native start command: lib.rs start_recording_command +                   *)
(* recording_commands::start_recording_with_devices_and_meeting.            *)
NsBegin ==
  /\ nsPc = "begin" /\ "ns" \notin hung
  /\ LET \* begin_recording_request / claim_legacy_recording_request
         reqOk == IF nsReq THEN req \in {"pending", "claimed"} ELSE req \in {"none", "pending"}
         holds == nsReq \/ req = "pending"
     IN
     IF ~reqOk
       THEN /\ nsPc' = "ret_err" /\ UNCHANGED <<req, nsReq, natSt, natSid, nsSid, nextSid, short, snapDirty>>
     ELSE IF natSt # "idle" \/ nextSid > Max(Sess)
       \* "Recording already in progress" / "still stopping" (or past the model's bound)
       THEN /\ nsPc' = "ret_err" /\ nsReq' = FALSE
            /\ req' = IF holds THEN "none" ELSE req
            /\ UNCHANGED <<natSt, natSid, nsSid, nextSid, short, snapDirty>>
     ELSE /\ nsPc' = "live" /\ nsReq' = holds /\ req' = IF holds THEN "starting" ELSE req
          /\ natSt' = "starting" /\ natSid' = nextSid /\ nsSid' = nextSid /\ nextSid' = nextSid + 1
          /\ \E b \in BOOLEAN : short' = [short EXCEPT ![nextSid] = b]
          /\ snapDirty' = TRUE
  /\ UNCHANGED <<nsCaller, nstPc, nstCaller, terminal, bound, rows, saved, discarded, folder, recov, ss, natErr>>
  /\ UNCHANGED <<lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

NsLive ==
  /\ nsPc = "live" /\ "ns" \notin hung
  /\ \/ /\ natSt' = "live" /\ nsPc' = "notify"
        /\ everLive' = everLive \cup {nsSid}
        /\ folder' = folder \cup {nsSid}
        /\ recov' = [recov EXCEPT ![nsSid] = "unsaved"]
        /\ req' = IF nsReq THEN "none" ELSE req          \* acknowledge(accepted = true)
        /\ UNCHANGED <<terminal, natSid, fails, natErr>>
     \/ /\ CanFail /\ Fail                                  \* capture failed to start
        /\ natSt' = "idle" /\ natSid' = NoSess /\ nsPc' = "ret_err"
        /\ terminal' = terminal \cup {nsSid}
        /\ natErr' = natErr \cup {nsSid}
        /\ req' = IF nsReq THEN "none" ELSE req
        /\ UNCHANGED <<everLive, folder, recov>>
  /\ nsReq' = FALSE /\ snapDirty' = TRUE
  /\ UNCHANGED <<nsCaller, nsSid, nstPc, nstCaller, bound, nextSid, rows, saved, discarded, short, ss>>
  /\ UNCHANGED <<lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, hangs, reloads, restarts, trays>>

\* show_recording_started_notification is awaited before the command returns.
NsNotify ==
  /\ nsPc = "notify" /\ "ns" \notin hung
  /\ \/ /\ nsPc' = "ret_ok" /\ UNCHANGED <<hangs, hung>>
     \/ /\ ~FixStartLock    \* #145 detached it (lib.rs `detach`)
        /\ CanHang /\ Hang("ns") /\ UNCHANGED nsPc
  /\ UNCHANGED <<natSt, natSid, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, fails, reloads, restarts, trays, everLive>>

\* Nobody awaits an orphaned start any more.
NsOrphanDone ==
  /\ nsCaller = "orphan" /\ nsPc \in {"ret_ok", "ret_err"}
  /\ nsPc' = "idle" /\ nsCaller' = "page"
  /\ UNCHANGED <<natSt, natSid, nsReq, nsSid, nstPc, nstCaller, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, pageVars, ctrVars>>

-----------------------------------------------------------------------------
(* Native stop: the stop tail always finishes the activity (ready or failed) *)
NstTail ==
  /\ nstPc = "tail"
  /\ natSt' = "idle" /\ natSid' = NoSess
  /\ terminal' = terminal \cup {natSid}
  /\ \/ /\ nstPc' = "ret_ok" /\ UNCHANGED <<fails, natErr>>
     \/ /\ CanFail /\ Fail /\ nstPc' = "ret_err"   \* the stop errored: no history is published
        /\ natErr' = natErr \cup {natSid}
  /\ snapDirty' = TRUE
  /\ UNCHANGED <<nsPc, nsReq, nsCaller, nsSid, nstCaller, bound, req, nextSid>>
  /\ UNCHANGED <<rows, saved, discarded, folder, recov, short, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, hangs, reloads, restarts, trays, everLive>>

\* The tray emits recording-stop-complete after a successful stop.
NstTrayDone ==
  /\ nstCaller \in {"tray", "orphan"} /\ nstPc \in {"ret_ok", "ret_err"}
  /\ nstPc' = "idle" /\ nstCaller' = "page"
  /\ stopEvt' = (nstCaller = "tray" /\ nstPc = "ret_ok")
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, hung, ctrVars>>

UTrayStop ==
  /\ natSt = "live" /\ nstPc = "idle"
  /\ natSt' = "stopping" /\ nstPc' = "tail" /\ nstCaller' = "tray"
  /\ snapDirty' = TRUE
  /\ UNCHANGED <<natSid, nsPc, nsReq, nsCaller, nsSid, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

-----------------------------------------------------------------------------
(* persistStartedSession(session) *)
PpEnabled(c) == pp[c] # "idle" /\ ("pp" \o c) \notin hung

\* recordingFolderPath, then `if (!session.meetingId) createMeeting`. The retry
\* closure holds the session object it was given, which the recording effect
\* replaces and finalization deletes: without FixSingleFlight a finished
\* session looks like one without a meeting.
PpFolder(c) ==
  /\ pp[c] = "folder" /\ PpEnabled(c)
  /\ pp' = [pp EXCEPT ![c] =
              IF FixSingleFlight /\ ~ss[ppSid[c]].present THEN "idle"
              ELSE IF ss[ppSid[c]].meeting THEN "bind" ELSE "create"]
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

PpCreate(c) ==
  /\ pp[c] = "create" /\ PpEnabled(c)
  /\ LET s == ppSid[c] IN
     \/ /\ rows' = [rows EXCEPT ![s] = @ + 1]
        /\ ss' = [ss EXCEPT ![s].meeting = TRUE]
        /\ pp' = [pp EXCEPT ![c] = "bind"]
        /\ UNCHANGED <<retryK, retryS, fails>>
     \/ /\ CanFail /\ Fail
        /\ retryK' = "persist" /\ retryS' = s
        /\ pp' = [pp EXCEPT ![c] = "idle"]
        /\ UNCHANGED <<rows, ss>>
  /\ UNCHANGED <<nativeVars, saved, discarded, folder, recov, short, natErr, lock, lockSid, sp, spReq, spDone, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, hung, hangs, reloads, restarts, trays, everLive>>

\* bindActiveRecordingMeeting: logged on failure, but awaited.
PpBind(c) ==
  /\ pp[c] = "bind" /\ PpEnabled(c)
  /\ LET s == ppSid[c] IN
     \/ /\ bound' = IF RecActive /\ natSid = s THEN bound \cup {s} ELSE bound
        /\ pp' = [pp EXCEPT ![c] = "post"]
        /\ UNCHANGED <<fails, hangs, hung>>
     \/ /\ CanFail /\ Fail /\ pp' = [pp EXCEPT ![c] = "post"] /\ UNCHANGED <<bound, hangs, hung>>
     \/ /\ CanHang /\ Hang(("pp" \o c)) /\ UNCHANGED <<pp, bound, fails>>
  /\ snapDirty' = TRUE
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstPc, nstCaller, terminal, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, reloads, restarts, trays, everLive>>

\* flushNotes() before router.push, then refetchMeetings(): both logged, both awaited.
PpPost(c) ==
  /\ pp[c] = "post" /\ PpEnabled(c)
  /\ \/ /\ pp' = [pp EXCEPT ![c] = "idle"] /\ UNCHANGED <<fails, hangs, hung>>
     \/ /\ CanFail /\ Fail /\ pp' = [pp EXCEPT ![c] = "idle"] /\ UNCHANGED <<hangs, hung>>
     \/ /\ CanHang /\ Hang(("pp" \o c)) /\ UNCHANGED <<pp, fails>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, reloads, restarts, trays, everLive>>

\* Start a persistStartedSession call from the user (Return or Retry).
SpawnPersist(s) ==
  IF FixSingleFlight /\ \E c \in PCallers : pp[c] # "idle" /\ ppSid[c] = s
    THEN UNCHANGED <<pp, ppSid>>                     \* joins the call in flight
    ELSE \E c \in {"u1", "u2"} :
           /\ pp[c] = "idle" /\ ("pp" \o c) \notin hung
           /\ pp' = [pp EXCEPT ![c] = "folder"] /\ ppSid' = [ppSid EXCEPT ![c] = s]

-----------------------------------------------------------------------------
(* User: Return (returnToRecording). Buttons are disabled while a command runs. *)
UReturn ==
  /\ UiRecording /\ ~CmdPending
  /\ LET s == CurSid IN
     /\ s # NoSess /\ ss[s].present
     /\ ~(s \in bound \/ ss[s].meeting)             \* otherwise it only navigates
     /\ SpawnPersist(s)
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* runLifecycle('stop', sessionId, performStop)
StopRecording(s) ==
  \/ /\ lock = "none"
     /\ lock' = "stop" /\ lockSid' = s /\ tp' = "prep" /\ tpSid' = s
  \/ /\ lock # "none"                                 \* joined or LifecycleBusyError
     /\ UNCHANGED <<lock, lockSid, tp, tpSid>>

UStop ==
  /\ UiRecording /\ ~CmdPending
  /\ StopRecording(CurSid)
  /\ UNCHANGED <<nativeVars, dbVars, ss, sp, spReq, spDone, pp, ppSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* runLifecycle('finalize', s, finalizeRecording(s)) from a retry, the snapshot
\* effect or the stop-complete listener. A refusal is swallowed.
RunFinalize(s) ==
  IF lock = "none" /\ fz = "idle" /\ mem[s] \in {"none", "idle", "failed"} /\ ss[s].present
    THEN /\ lock' = "finalize" /\ lockSid' = s
         /\ fz' = "flush" /\ fzSid' = s /\ fzOwner' = "lock" /\ fzRes' = "none"
         /\ mem' = [mem EXCEPT ![s] = "running"]
    ELSE UNCHANGED <<lock, lockSid, fz, fzSid, fzOwner, fzRes, mem>>

URetry ==
  /\ retryK # "none"
  /\ retryK' = "none" /\ retryS' = NoSess
  /\ CASE retryK = "persist" ->
            /\ \/ SpawnPersist(retryS)
               \/ /\ (\A c \in {"u1", "u2"} : pp[c] # "idle")
                  /\ UNCHANGED <<pp, ppSid>>
            /\ UNCHANGED <<lock, lockSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem>>
       [] retryK = "fin" ->
            /\ RunFinalize(retryS)
            /\ UNCHANGED <<pp, ppSid, tp, tpSid>>
       [] retryK = "stop" ->
            /\ StopRecording(retryS)
            /\ UNCHANGED <<pp, ppSid, fz, fzSid, fzOwner, fzRes, mem>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, sp, spReq, spDone, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

UDismiss ==
  /\ retryK # "none"
  /\ retryK' = "none" /\ retryS' = NoSess
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

-----------------------------------------------------------------------------
(* performStop *)
TpPrep ==
  \* recordingFolderPath, getRecordingState, flushNotes x2, appDataDir
  /\ tp = "prep" /\ "tp" \notin hung
  /\ \/ /\ tp' = "native" /\ UNCHANGED <<fails, hangs, hung>>
     \/ /\ CanFail /\ Fail /\ tp' = "err" /\ UNCHANGED <<hangs, hung>>
     \/ /\ CanHang /\ ~FixStartLock /\ Hang("tp") /\ UNCHANGED <<tp, fails>>
     \/ /\ CanHang /\ FixStartLock   \* the notes flush gives up after a bounded wait and throws
        /\ hangs' = hangs + 1 /\ tp' = "err" /\ UNCHANGED <<fails, hung>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, reloads, restarts, trays, everLive>>

\* lib.rs stop_recording: Ok when IS_RECORDING is false; Err while already stopping.
TpNative ==
  /\ tp = "native" /\ "tp" \notin hung
  /\ \/ /\ natSt = "live" /\ nstPc = "idle"
        /\ natSt' = "stopping" /\ nstPc' = "tail" /\ nstCaller' = "page" /\ snapDirty' = TRUE
        /\ tp' = "nwait"
     \/ /\ natSt \in {"idle", "starting"}
        \* Ok ("already stopped": IS_RECORDING is still false while starting).
        \* With FixStopStarting the controller sees the activity still holds
        \* the session and treats the stop as not done.
        /\ tp' = IF FixStopStarting /\ RecActive /\ natSid = tpSid THEN "err" ELSE "fin"
        /\ UNCHANGED <<natSt, nstPc, nstCaller, snapDirty>>
     \/ /\ natSt = "stopping"
        /\ tp' = "err" /\ UNCHANGED <<natSt, nstPc, nstCaller, snapDirty>>
  /\ UNCHANGED <<natSid, nsPc, nsReq, nsCaller, nsSid, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

TpNativeWait ==
  /\ tp = "nwait" /\ nstCaller = "page" /\ nstPc \in {"ret_ok", "ret_err"}
  /\ nstPc' = "idle"
  /\ tp' = IF nstPc = "ret_ok" THEN "fin" ELSE "err"
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsCaller, nsSid, nstCaller, terminal, bound, req, nextSid>>
  /\ UNCHANGED <<dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* `await finalizeRecording(sessionId)` (also from the error path once the native stopped).
TpFin ==
  /\ tp \in {"fin", "errfin"} /\ "tp" \notin hung
  /\ LET s == tpSid IN
     IF ~ss[s].present \/ mem[s] = "done"
       THEN /\ tp' = IF mem[s] = "done" THEN "done" ELSE "done"
            /\ UNCHANGED <<fz, fzSid, fzOwner, fzRes, mem>>
     ELSE IF mem[s] = "running" THEN UNCHANGED <<tp, fz, fzSid, fzOwner, fzRes, mem>> \* awaits that promise
     ELSE /\ fz = "idle"
          /\ fz' = "flush" /\ fzSid' = s /\ fzOwner' = "stop" /\ fzRes' = "none"
          /\ mem' = [mem EXCEPT ![s] = "running"]
          /\ tp' = "finwait"
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

TpFinWait ==
  /\ tp = "finwait" /\ fzOwner = "stop" /\ fz = "idle" /\ fzRes # "none"
  /\ tp' = "done" /\ fzRes' = "none"
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, fz, fzSid, fzOwner, mem, retryK, retryS, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

\* The catch before the native stop completed: getRecordingState decides.
TpErr ==
  /\ tp = "err" /\ "tp" \notin hung
  \* is_recording is IS_RECORDING && capturing: true only while live. With
  \* FixStopStarting the check is "the activity still holds this session".
  /\ IF IF FixStopStarting THEN RecActive /\ natSid = tpSid ELSE natSt = "live" /\ natSid = tpSid
       THEN /\ retryK' = "stop" /\ retryS' = tpSid /\ tp' = "done"   \* "Recording is still active"
       ELSE /\ tp' = "errfin" /\ UNCHANGED <<retryK, retryS>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, lock, lockSid, sp, spReq, spDone, pp, ppSid, tpSid, fz, fzSid, fzOwner, fzRes, mem, hp, latest, snapDirty, stopEvt, hung, ctrVars>>

TpDone ==
  /\ tp = "done"
  /\ tp' = "idle" /\ tpSid' = NoSess
  /\ lock' = "none" /\ lockSid' = NoSess
  /\ snapDirty' = (snapDirty \/ FixRetryAfterLock)
  /\ UNCHANGED <<nativeVars, dbVars, ss, sp, spReq, spDone, pp, ppSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

-----------------------------------------------------------------------------
(* finalizeRecording(sessionId). Checkpoint p: 1 started, 2 saved, 3 notes  *)
(* attached, 4 discarded or post-processing started, 5 catalog refreshed.  *)
FzOk(next) == fz' = next
FzThrow ==   \* a deterministic throw (no failure budget)
  /\ fz' = "idle" /\ fzRes' = "fail"
  /\ mem' = [mem EXCEPT ![fzSid] = "failed"]
  /\ retryK' = "fin" /\ retryS' = fzSid
  /\ lock' = IF fzOwner = "lock" THEN "none" ELSE lock
  /\ lockSid' = IF fzOwner = "lock" THEN NoSess ELSE lockSid
FzFail ==
  /\ CanFail /\ Fail
  /\ fz' = "idle" /\ fzRes' = "fail"
  /\ mem' = [mem EXCEPT ![fzSid] = "failed"]
  /\ retryK' = "fin" /\ retryS' = fzSid
  /\ lock' = IF fzOwner = "lock" THEN "none" ELSE lock
  /\ lockSid' = IF fzOwner = "lock" THEN NoSess ELSE lockSid

\* With FixRetryAfterLock, releasing the lock re-runs the snapshot effect, so a
\* finalization it refused while the lock was busy is attempted again.
LockFreed == FixRetryAfterLock /\ lock # "none" /\ lock' = "none"

FzCommon ==
  /\ UNCHANGED <<sp, spReq, spDone, pp, ppSid, tp, tpSid, fzSid, fzOwner, hp, latest, stopEvt, reloads, restarts, trays, everLive>>
  /\ snapDirty' = (snapDirty \/ LockFreed)

FzFlush ==
  /\ fz = "flush" /\ "fz" \notin hung
  /\ \/ /\ FzOk("save") /\ ss' = [ss EXCEPT ![fzSid].p = IF @ = 0 THEN 1 ELSE @]
        /\ UNCHANGED <<fzRes, mem, retryK, retryS, lock, lockSid, fails, hangs, hung>>
     \/ /\ FzFail /\ UNCHANGED <<ss, hangs, hung>>
     \/ /\ CanHang /\ ~FixStartLock /\ Hang("fz") /\ UNCHANGED <<fz, ss, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     \/ /\ CanHang /\ FixStartLock /\ hangs' = hangs + 1   \* bounded wait: throws, retry offered
        /\ FzThrow /\ UNCHANGED <<ss, fails, hung>>
  /\ UNCHANGED <<nativeVars, dbVars>> /\ FzCommon

\* storageService.saveMeeting(title, transcripts, folder, ..., session.meetingId)
\* With FixSingleFlight it first awaits a meeting creation in flight for the session.
CreatingMeeting(s) == \E c \in PCallers : pp[c] \in {"folder", "create"} /\ ppSid[c] = s
FzSave ==
  /\ fz = "save" /\ "fz" \notin hung
  /\ ~(FixSingleFlight /\ CreatingMeeting(fzSid))
  /\ LET s == fzSid IN
     IF ss[s].p >= 2 THEN /\ FzOk("attach") /\ UNCHANGED <<ss, rows, saved, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     \* readCompletedTranscripts: an errored start or stop never published its
     \* history, so without FixLiveFallback this throws on every attempt. With
     \* it, the live transcript (IndexedDB) is saved instead.
     ELSE IF s \in natErr /\ ~FixLiveFallback
       THEN /\ FzThrow /\ UNCHANGED <<ss, rows, saved, fails>>
     ELSE \/ /\ FzOk("attach")
             /\ rows' = IF ss[s].meeting THEN rows ELSE [rows EXCEPT ![s] = @ + 1]
             /\ saved' = saved \cup {s}
             /\ ss' = [ss EXCEPT ![s].p = 2, ![s].meeting = TRUE]
             /\ UNCHANGED <<fzRes, mem, retryK, retryS, lock, lockSid, fails>>
          \/ /\ FzFail /\ UNCHANGED <<ss, rows, saved>>
  /\ UNCHANGED <<nativeVars, discarded, folder, recov, short, natErr, hangs, hung>> /\ FzCommon

FzAttach ==
  /\ fz = "attach" /\ "fz" \notin hung
  /\ LET s == fzSid IN
     IF ss[s].p >= 3 THEN /\ FzOk("act") /\ UNCHANGED <<ss, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     ELSE \/ /\ FzOk("act") /\ ss' = [ss EXCEPT ![s].p = 3]
             /\ UNCHANGED <<fzRes, mem, retryK, retryS, lock, lockSid, fails>>
          \/ /\ FzFail /\ UNCHANGED ss
  /\ UNCHANGED <<nativeVars, dbVars, hangs, hung>> /\ FzCommon

\* loadNotes + the short-meeting decision, then discard or post-processing.
FzAct ==
  /\ fz = "act" /\ "fz" \notin hung
  /\ LET s == fzSid IN
     IF ss[s].p >= 4 THEN /\ FzOk("mark") /\ UNCHANGED <<ss, discarded, folder, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     ELSE \/ /\ FzOk("mark") /\ ss' = [ss EXCEPT ![s].p = 4]
             /\ discarded' = IF short[s] THEN discarded \cup {s} ELSE discarded
             /\ folder' = IF short[s] THEN folder \ {s} ELSE folder
             /\ UNCHANGED <<fzRes, mem, retryK, retryS, lock, lockSid, fails>>
          \/ /\ FzFail /\ UNCHANGED <<ss, discarded, folder>>
  /\ UNCHANGED <<nativeVars, rows, saved, recov, short, natErr, hangs, hung>> /\ FzCommon

\* markMeetingSavedStrict, only when this session owns the current one. With
\* FixMarkOwn a finalization that knows its own recovery entry marks it
\* whichever session is current (the model treats recovery ids as exact).
FzMark ==
  /\ fz = "mark" /\ "fz" \notin hung
  /\ LET s == fzSid
         owns == latest = s \/ (FixMarkOwn /\ recov[s] # "none")
     IN
     IF ~owns \/ ss[s].marked
       THEN /\ FzOk("refetch") /\ UNCHANGED <<ss, recov, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     \* A live-transcript save whose session never had a draft (its start
     \* failed) has nothing to mark.
     ELSE IF recov[s] = "none" /\ FixLiveFallback /\ s \in natErr
       THEN /\ FzOk("refetch") /\ UNCHANGED <<ss, recov, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
     ELSE IF recov[s] = "none"   \* "The recovery draft identity is unavailable."
       THEN /\ FzThrow /\ UNCHANGED <<ss, recov, fails>>
     ELSE \/ /\ FzOk("refetch") /\ ss' = [ss EXCEPT ![s].marked = TRUE]
             /\ recov' = [recov EXCEPT ![s] = "marked"]
             /\ UNCHANGED <<fzRes, mem, retryK, retryS, lock, lockSid, fails>>
          \/ /\ FzFail /\ UNCHANGED <<ss, recov>>
  /\ UNCHANGED <<nativeVars, rows, saved, discarded, folder, short, natErr, hangs, hung>> /\ FzCommon

\* `await refetchMeetings()` (throws into the catch), then completion.
FzRefetch ==
  /\ fz = "refetch" /\ "fz" \notin hung
  /\ LET s == fzSid
         complete == /\ fz' = "idle" /\ fzRes' = "ok"
                     /\ mem' = [mem EXCEPT ![s] = "done"]
                     /\ ss' = [ss EXCEPT ![s] = NoRec]
                     /\ lock' = IF fzOwner = "lock" THEN "none" ELSE lock
                     /\ lockSid' = IF fzOwner = "lock" THEN NoSess ELSE lockSid
     IN
     IF ss[s].p >= 5 THEN /\ complete /\ UNCHANGED <<retryK, retryS, fails, hangs, hung>>
     ELSE \/ /\ complete /\ UNCHANGED <<retryK, retryS, fails, hangs, hung>>
          \/ /\ FzFail /\ UNCHANGED <<ss, hangs, hung>>
          \/ /\ CanHang /\ ~FixStartLock /\ Hang("fz") /\ UNCHANGED <<fz, ss, fzRes, mem, retryK, retryS, lock, lockSid, fails>>
          \/ /\ CanHang /\ FixStartLock /\ hangs' = hangs + 1   \* bounded wait: throws, retry offered
             /\ FzThrow /\ UNCHANGED <<ss, fails, hung>>
  /\ UNCHANGED <<nativeVars, dbVars>> /\ FzCommon

-----------------------------------------------------------------------------
(* Effects and listeners *)

\* useEffect([recording]): the activity's session gets a record.
RecordingEffect ==
  /\ RecActive /\ natSid # NoSess
  /\ ~ss[natSid].present /\ mem[natSid] # "done"
  /\ ss' = [ss EXCEPT ![natSid] = NewRec]
  /\ latest' = natSid
  /\ UNCHANGED <<nativeVars, dbVars, lock, lockSid, sp, spReq, spDone, pp, ppSid, tp, tpSid, fz, fzSid, fzOwner, fzRes, mem, retryK, retryS, hp, snapDirty, stopEvt, hung, ctrVars>>

\* useEffect([snapshot.activities, recording]): finalize terminal recordings we hold.
SnapshotEffect ==
  /\ snapDirty
  /\ snapDirty' = FALSE
  \* A session whose finalization failed on this page ("failed") is left to
  \* its retry: rerunning it whenever the lock frees would loop.
  /\ LET cands == {s \in Sess : s \in terminal /\ ss[s].present /\ mem[s] \in {"none", "idle"}
                                 /\ (~RecActive \/ natSid = s)}
     IN IF cands = {} THEN UNCHANGED <<lock, lockSid, fz, fzSid, fzOwner, fzRes, mem>>
        ELSE \E s \in cands : RunFinalize(s)
  /\ UNCHANGED <<nativeVars, dbVars, ss, sp, spReq, spDone, pp, ppSid, tp, tpSid, retryK, retryS, hp, latest, stopEvt, hung, ctrVars>>

\* listen('recording-stop-complete'): finalize the latest session if terminal.
StopCompleteListener ==
  /\ stopEvt
  /\ stopEvt' = FALSE
  /\ IF latest # NoSess /\ latest \in terminal THEN RunFinalize(latest)
     ELSE UNCHANGED <<lock, lockSid, fz, fzSid, fzOwner, fzRes, mem>>
  /\ UNCHANGED <<nativeVars, dbVars, ss, sp, spReq, spDone, pp, ppSid, tp, tpSid, retryK, retryS, hp, latest, snapDirty, hung, ctrVars>>

-----------------------------------------------------------------------------
(* Reloads, tray starts, quits *)

PageReset ==
  /\ lock' = "none" /\ lockSid' = NoSess
  /\ sp' = "idle" /\ spReq' = FALSE /\ spDone' = {}
  /\ pp' = [c \in PCallers |-> "idle"] /\ ppSid' = [c \in PCallers |-> NoSess]
  /\ tp' = "idle" /\ tpSid' = NoSess
  /\ fz' = "idle" /\ fzSid' = NoSess /\ fzOwner' = "lock" /\ fzRes' = "none"
  /\ retryK' = "none" /\ retryS' = NoSess
  /\ hp' = "fresh"
  /\ snapDirty' = TRUE /\ stopEvt' = FALSE
  /\ hung' = hung \cap {"ns"}

\* Memory rebuilt from sessionStorage.
Restored(ssNew) ==
  /\ mem' = [s \in Sess |-> IF ssNew[s].present /\ ssNew[s].p >= 1 THEN "idle" ELSE "none"]
  /\ latest' = LET present == {s \in Sess : ssNew[s].present} IN
               IF present = {} THEN NoSess ELSE Max(present)

Reload ==
  /\ nsCaller' = IF nsPc # "idle" THEN "orphan" ELSE nsCaller
  /\ nstCaller' = IF nstPc # "idle" /\ nstCaller = "page" THEN "orphan" ELSE nstCaller
  /\ PageReset
  /\ Restored(ss)
  /\ UNCHANGED <<natSt, natSid, nsPc, nsReq, nsSid, nstPc, terminal, bound, nextSid, dbVars, ss>>

UReload ==
  /\ reloads < MaxReload
  /\ reloads' = reloads + 1
  /\ Reload
  /\ UNCHANGED <<req, fails, hangs, restarts, trays, everLive>>

\* Tray "Start" (when is_recording() is false) and the meeting prompt's Record:
\* request_recording, then window.location.assign('/').
UTrayStart ==
  /\ natSt # "live" /\ trays < MaxTray
  /\ trays' = trays + 1
  /\ req' = IF req = "none" THEN "pending" ELSE req
  /\ Reload
  /\ UNCHANGED <<fails, hangs, reloads, restarts, everLive>>

\* Quit and relaunch: native state and sessionStorage are gone; disk, DB and IndexedDB stay.
URestart ==
  /\ restarts < MaxRestart
  /\ restarts' = restarts + 1
  /\ natSt' = "idle" /\ natSid' = NoSess
  /\ nsPc' = "idle" /\ nsReq' = FALSE /\ nsCaller' = "page" /\ nsSid' = NoSess
  /\ nstPc' = "idle" /\ nstCaller' = "page"
  /\ terminal' = {} /\ bound' = {} /\ req' = "none"
  /\ ss' = [s \in Sess |-> NoRec]
  /\ PageReset
  /\ mem' = [s \in Sess |-> "none"] /\ latest' = NoSess
  /\ UNCHANGED <<nextSid, dbVars, fails, hangs, reloads, trays, everLive>>

-----------------------------------------------------------------------------
Internal ==
  \/ HClaim \/ HStart \/ HResume
  \/ SpRetryFin \/ SpRetryWait \/ SpEarly \/ SpPre \/ SpNative \/ SpPersistDone \/ SpRehydrate \/ SpDone
  \/ NsBegin \/ NsLive \/ NsNotify \/ NsOrphanDone
  \/ NstTail \/ NstTrayDone
  \/ \E c \in PCallers : PpFolder(c) \/ PpCreate(c) \/ PpBind(c) \/ PpPost(c)
  \/ TpPrep \/ TpNative \/ TpNativeWait \/ TpFin \/ TpFinWait \/ TpErr \/ TpDone
  \/ FzFlush \/ FzSave \/ FzAttach \/ FzAct \/ FzMark \/ FzRefetch
  \/ RecordingEffect \/ SnapshotEffect \/ StopCompleteListener

User ==
  \/ UStart \/ UStop \/ UReturn \/ URetry \/ UDismiss
  \/ UTrayStop \/ UTrayStart \/ UReload \/ URestart

Next == Internal \/ User

\* Fairness: every internal step (native and frontend) eventually happens when
\* it stays enabled; the user eventually stops a live recording and eventually
\* clicks Retry when one is offered.
Fairness ==
  /\ WF_vars(HClaim) /\ WF_vars(HStart) /\ WF_vars(HResume)
  /\ WF_vars(SpRetryFin) /\ WF_vars(SpRetryWait) /\ WF_vars(SpEarly) /\ WF_vars(SpPre)
  /\ WF_vars(SpNative) /\ WF_vars(SpPersistDone) /\ WF_vars(SpRehydrate) /\ WF_vars(SpDone)
  /\ WF_vars(NsBegin) /\ WF_vars(NsLive) /\ WF_vars(NsNotify) /\ WF_vars(NsOrphanDone)
  /\ WF_vars(NstTail) /\ WF_vars(NstTrayDone)
  /\ \A c \in PCallers : WF_vars(PpFolder(c)) /\ WF_vars(PpCreate(c)) /\ WF_vars(PpBind(c)) /\ WF_vars(PpPost(c))
  /\ WF_vars(TpPrep) /\ WF_vars(TpNative) /\ WF_vars(TpNativeWait) /\ WF_vars(TpFin)
  /\ WF_vars(TpFinWait) /\ WF_vars(TpErr) /\ WF_vars(TpDone)
  /\ WF_vars(FzFlush) /\ WF_vars(FzSave) /\ WF_vars(FzAttach) /\ WF_vars(FzAct)
  /\ WF_vars(FzMark) /\ WF_vars(FzRefetch)
  /\ WF_vars(RecordingEffect) /\ WF_vars(SnapshotEffect) /\ WF_vars(StopCompleteListener)
  /\ SF_vars(UStop) /\ SF_vars(URetry)

Spec == Init /\ [][Next]_vars /\ Fairness

-----------------------------------------------------------------------------
(* Safety *)
TypeOK ==
  /\ natSt \in {"idle", "starting", "live", "stopping"}
  /\ req \in {"none", "pending", "claimed", "starting"}
  /\ lock \in {"none", "start", "stop", "finalize"}

\* At most one meeting row per session.
OneRowPerSession == \A s \in Sess : rows[s] <= 1

\* Never two native recordings: a native start only begins from idle.
OneNativeRecording == (nsPc = "live") => natSt = "starting"

\* A stopped recording's transcript is saved, or its folder is still on disk.
StoppedIsRecoverable ==
  \A s \in everLive : (natSt \in {"live", "stopping"} /\ natSid = s) \/ s \in saved \/ s \in discarded \/ s \in folder

\* The lock is never held by an operation that has finished.
LockHasOwner ==
  /\ lock = "start" => sp # "idle"
  /\ lock = "stop" => tp # "idle"
  /\ lock = "finalize" => fz # "idle" /\ fzOwner = "lock"

\* A discarded (or saved) meeting never comes back: once its finalization has
\* completed, its recovery entry is marked saved, so recovery never offers it.
NoResurrection == \A s \in Sess : (mem[s] = "done" /\ s \in everLive) => recov[s] = "marked"

\* A session is never finalized while the native recorder still holds it
\* (its later audio and transcript would never be saved).
NoFinalizeWhileRecording == \A s \in Sess : mem[s] = "done" => ~(RecActive /\ natSid = s)

\* A completed finalization means the meeting was saved or discarded.
CompletedMeansSaved == \A s \in Sess : mem[s] = "done" => s \in saved

(* Liveness *)
\* A retry that can never succeed: an errored session's transcript read (or,
\* for a failed start, its recovery draft) fails on every attempt.
Doomed(s) == ~FixLiveFallback /\ s \in natErr /\ (ss[s].p < 2 \/ recov[s] = "none")

Resolved(s) ==
  \/ mem[s] = "done"
  \/ (s \in saved /\ ~ss[s].present)   \* completed (its record is removed), also after a reload
  \/ s \in discarded
  \/ (ss[s].present /\ mem[s] \in {"idle", "failed"} /\ ~Doomed(s))  \* failed, with a retry that can succeed
  \/ (~ss[s].present /\ recov[s] = "unsaved" /\ s \in folder)  \* after a quit: offered by recovery
  \/ (~ss[s].present /\ s \notin everLive)  \* a failed start this page never held: nothing to finalize

\* Every recording that went live, or whose start failed after it began, is
\* eventually saved, discarded, or failed with a retry that can succeed.
EveryRecordingResolves == \A s \in Sess : (s \in everLive \/ s \in natErr) ~> Resolved(s)

\* The lock is always released again: the UI is never locked forever.
LockAlwaysReleased == []<>(lock = "none")

\* A claimed request is always settled, so starts are never refused forever
\* ("Recording request is already claimed").
ClaimSettles == [](req \in {"claimed", "starting"} => <>(req \in {"none", "pending"}))

\* A live recording can always be stopped.
CanAlwaysStop == [](natSt = "live" => <>(natSt # "live"))
=============================================================================

------------------------------ MODULE NotesNavigation ------------------------------
(***************************************************************************)
(* Navigation waits on the global notes flush                              *)
(* (frontend/src/services/notePersistenceService.ts, flushNotes() with no  *)
(* scope, called by useNavigation and the sidebar). Every notes document   *)
(* opened this session stays an entry; a save can fail for good (its       *)
(* folder was removed with a discarded meeting). Some navigations do not   *)
(* wait for the flush (the start opening its meeting, finalization), so a  *)
(* document can be left unsaved without its page on screen.                *)
(*                                                                         *)
(* Property: the user can always leave a page, unless that page's own      *)
(* notes cannot be saved.                                                  *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
  Docs,          \* notes documents, e.g. {"a", "b"}
  MaxBreak,      \* how many documents may become unsavable for good
  FixNavFlush    \* only a document on screen can make the global flush fail

VARIABLES
  state,         \* [Docs -> {"saved", "unsaved"}]
  broken,        \* documents whose save always fails
  page,          \* the document on screen
  breaks

vars == <<state, broken, page, breaks>>

Init ==
  /\ state = [d \in Docs |-> "saved"]
  /\ broken = {}
  /\ page \in Docs
  /\ breaks = 0

\* Documents whose flush fails, and those that make the global flush fail.
Failing == {d \in Docs : state[d] = "unsaved" /\ d \in broken}
Blocking == IF FixNavFlush THEN Failing \cap {page} ELSE Failing

Edit ==
  /\ state' = [state EXCEPT ![page] = "unsaved"]
  /\ UNCHANGED <<broken, page, breaks>>

Break ==
  /\ breaks < MaxBreak
  /\ \E d \in Docs \ broken : broken' = broken \cup {d}
  /\ breaks' = breaks + 1
  /\ UNCHANGED <<state, page>>

\* The debounced autosave of a document that can be saved.
Autosave(d) ==
  /\ state[d] = "unsaved" /\ d \notin broken
  /\ state' = [state EXCEPT ![d] = "saved"]
  /\ UNCHANGED <<broken, page, breaks>>

\* Navigation: flush everything; leave only if nothing blocks.
Navigate(to) ==
  /\ to # page
  /\ Blocking = {}
  /\ state' = [d \in Docs |-> IF d \in broken THEN state[d] ELSE "saved"]
  /\ page' = to
  /\ UNCHANGED <<broken, breaks>>

\* A navigation that logs a failed flush and goes anyway.
NavigateUnflushed(to) ==
  /\ to # page
  /\ page' = to
  /\ UNCHANGED <<state, broken, breaks>>

Next ==
  \/ Edit \/ Break
  \/ \E d \in Docs : Autosave(d) \/ Navigate(d) \/ NavigateUnflushed(d)

Spec == Init /\ [][Next]_vars /\ \A d \in Docs : WF_vars(Autosave(d))

\* Only the page being left can block leaving it.
OnlyThePageBlocks == Blocking \subseteq {page}

\* The user can always eventually leave, unless the page's own notes are unsavable.
CanAlwaysLeave ==
  [](<>(Blocking = {} \/ (state[page] = "unsaved" /\ page \in broken)))
=============================================================================

--------------------------- MODULE Placements ---------------------------
EXTENDS Integers
Editors == {"Mira", "Jon"}
Placements == {"p1", "p2", "p3"}
Designs == {"d1", "d2"}
None == "none"

\* Models a 0..N board with decoupled board membership, placement IDs,
\* design IDs, per-placement CAS versions, and personal viewports.
VARIABLES active, online, board, designOf, version, seen, removed, viewport, history
vars == <<active, online, board, designOf, version, seen, removed, viewport, history>>

MaxVersion(p) == IF p = "p1" THEN 2 ELSE 1

Init ==
  /\ active = Editors /\ online = Editors
  \* Safe empty state (0 designs).
  /\ board = {}
  /\ designOf = [p \in Placements |-> None]
  /\ version = [p \in Placements |-> 0]
  /\ seen = [e \in Editors |-> version]
  /\ removed = {}
  /\ viewport = [e \in Editors |-> "overview"]
  /\ history = {}

Poll(e) ==
  /\ e \in active
  /\ online' = online \cup {e}
  /\ seen' = [seen EXCEPT ![e] = version]
  /\ UNCHANGED <<active, board, designOf, version, removed, viewport, history>>

\* Add a placement or duplicate reference (two placements may share a designId).
\* Canonical slot allocation avoids permutation blowup while preserving all
\* 0 -> 1 -> 2 -> 3 interleavings. Never alters existing placement versions.
AddOrDuplicate(e, p, d) ==
  /\ e \in active \cap online
  /\ p \notin board
  /\ (p = "p1" /\ board = {} /\ d = "d1")
     \/ (p = "p2" /\ board = {"p1"})
     \/ (p = "p3" /\ board = {"p1", "p2"} /\ d = "d1")
  /\ board' = board \cup {p}
  /\ designOf' = [designOf EXCEPT ![p] = d]
  /\ UNCHANGED <<active, online, version, seen, removed, viewport, history>>

\* Forking creates a placement pointing to a distinct designId without moving
\* or rewriting the source placement or any peer placement.
Fork(e, src, dst) ==
  /\ e \in active \cap online
  /\ src \in board \ removed
  /\ dst = "p3" /\ board = {"p1", "p2"}
  /\ LET fresh == IF designOf[src] = "d1" THEN "d2" ELSE "d1" IN
       /\ fresh # designOf[src]
       /\ board' = board \cup {dst}
       /\ designOf' = [designOf EXCEPT ![dst] = fresh]
  /\ UNCHANGED <<active, online, version, seen, removed, viewport, history>>

\* Per-placement CAS move or unlink under [boardId, placementId].
Commit(e, p, unlink) ==
  /\ e \in active \cap online
  /\ p \in board /\ p \notin removed /\ version[p] < MaxVersion(p)
  /\ seen[e][p] = version[p]
  /\ history' = history \cup {<<p, seen[e][p], e \in active, p \in removed, p \in board>>}
  /\ version' = [version EXCEPT ![p] = @ + 1]
  /\ removed' = IF unlink THEN removed \cup {p} ELSE removed
  \* The response may be lost. The caller only observes versions through Poll.
  /\ UNCHANGED <<active, online, board, designOf, seen, viewport>>

\* Personal viewport navigation never mutates shared layout or peer viewports.
Focus(e, target) ==
  /\ e \in active
  /\ target \in (board \ removed) \cup {"overview"}
  /\ target \in {"overview", "p1", "p3"}
  /\ viewport' = [viewport EXCEPT ![e] = target]
  /\ UNCHANGED <<active, online, board, designOf, version, seen, removed, history>>

Next == \E e \in Editors :
  \/ Poll(e)
  \/ /\ online' = online \ {e}
     /\ UNCHANGED <<active, board, designOf, seen, version, removed, viewport, history>>
  \/ /\ active' = active \ {e}
     /\ UNCHANGED <<online, board, designOf, seen, version, removed, viewport, history>>
  \/ \E p \in Placements, d \in Designs : AddOrDuplicate(e, p, d)
  \/ \E src \in Placements : Fork(e, src, "p3")
  \/ \E p \in Placements, unlink \in BOOLEAN : Commit(e, p, unlink)
  \/ \E target \in {"overview", "p1", "p3"} : Focus(e, target)

Safe ==
  /\ history =
       UNION { {<<p, n, TRUE, FALSE, TRUE>> : n \in 0..(version[p]-1)} : p \in board }
  /\ \A p \in Placements \ board : version[p] = 0 /\ p \notin removed /\ designOf[p] = None
  /\ \A p \in board : designOf[p] \in Designs
  /\ \A e \in Editors : viewport[e] \in board \cup {"overview"}
=============================================================================

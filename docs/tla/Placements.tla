--------------------------- MODULE Placements ---------------------------
EXTENDS Integers
Editors == {"Mira", "Jon"}
Placements == {"p1", "p2", "p3"}
Designs == {"d1", "d2"}
None == "none"
MaxGeneration == 2

\* Models a 0..N board with decoupled board membership, placement IDs,
\* design IDs, per-placement CAS versions, monotonic writer generations across
\* restore/rewind, and personal viewports.
VARIABLES active, online, board, designOf, version, seen, generation, seenGen, removed, viewport, history
vars == <<active, online, board, designOf, version, seen, generation, seenGen, removed, viewport, history>>

MaxVersion(p) == IF p = "p1" THEN 2 ELSE 1

Init ==
  /\ active = Editors /\ online = Editors
  \* Safe empty state (0 designs).
  /\ board = {}
  /\ designOf = [p \in Placements |-> None]
  /\ version = [p \in Placements |-> 0]
  /\ seen = [e \in Editors |-> version]
  /\ generation = 1
  /\ seenGen = [e \in Editors |-> 1]
  /\ removed = {}
  /\ viewport = [e \in Editors |-> "overview"]
  /\ history = {}

\* Polling reauthorizes and resyncs both placement versions and writer generation.
Poll(e) ==
  /\ e \in active
  /\ online' = online \cup {e}
  /\ seen' = [seen EXCEPT ![e] = version]
  /\ seenGen' = [seenGen EXCEPT ![e] = generation]
  /\ UNCHANGED <<active, board, designOf, version, generation, removed, viewport, history>>

\* Add a placement or duplicate reference (two placements may share a designId).
\* Requires active writer generation; never alters existing placement versions.
AddOrDuplicate(e, p, d) ==
  /\ e \in active \cap online
  /\ seenGen[e] = generation
  /\ p \notin board
  /\ (p = "p1" /\ board = {} /\ d = "d1")
     \/ (p = "p2" /\ board = {"p1"})
     \/ (p = "p3" /\ board = {"p1", "p2"} /\ d = "d1")
  /\ board' = board \cup {p}
  /\ designOf' = [designOf EXCEPT ![p] = d]
  /\ UNCHANGED <<active, online, version, seen, generation, seenGen, removed, viewport, history>>

\* Forking creates a placement pointing to a distinct designId without moving
\* or rewriting the source placement or any peer placement.
Fork(e, src, dst) ==
  /\ e \in active \cap online
  /\ seenGen[e] = generation
  /\ src \in board \ removed
  /\ dst = "p3" /\ board = {"p1", "p2"}
  /\ LET fresh == IF designOf[src] = "d1" THEN "d2" ELSE "d1" IN
       /\ fresh # designOf[src]
       /\ board' = board \cup {dst}
       /\ designOf' = [designOf EXCEPT ![dst] = fresh]
  /\ UNCHANGED <<active, online, version, seen, generation, seenGen, removed, viewport, history>>

\* Per-placement CAS move or unlink under [boardId, placementId].
\* Requires matching writer generation even if a rewound version matches seen[e][p].
Commit(e, p, unlink) ==
  /\ e \in active \cap online
  /\ seenGen[e] = generation
  /\ p \in board /\ p \notin removed /\ version[p] < MaxVersion(p)
  /\ seen[e][p] = version[p]
  /\ history' = history \cup {<<p, seen[e][p], seenGen[e] = generation, e \in active, p \in removed, p \in board>>}
  /\ version' = [version EXCEPT ![p] = @ + 1]
  /\ removed' = IF unlink THEN removed \cup {p} ELSE removed
  \* The response may be lost. The caller only observes versions through Poll.
  /\ UNCHANGED <<active, online, board, designOf, seen, generation, seenGen, viewport>>

\* Restore / rewind rolls p1 back from v2 (Save B) to v1 (Save A) and strictly
\* increments writer generation, retiring the prior generation without mutating
\* viewports or resurrecting removed placements.
Restore ==
  /\ generation < MaxGeneration
  /\ "p1" \in board /\ "p1" \notin removed /\ version["p1"] = 2
  /\ generation' = generation + 1
  /\ version' = [version EXCEPT !["p1"] = 1]
  /\ UNCHANGED <<active, online, board, designOf, seen, seenGen, removed, viewport, history>>

\* Personal viewport navigation never mutates shared layout or peer viewports.
Focus(e, target) ==
  /\ e \in active
  /\ target \in (board \ removed) \cup {"overview"}
  /\ target \in {"overview", "p1", "p3"}
  /\ viewport' = [viewport EXCEPT ![e] = target]
  /\ UNCHANGED <<active, online, board, designOf, version, seen, generation, seenGen, removed, history>>

Next ==
  \/ Restore
  \/ \E e \in Editors :
       \/ Poll(e)
       \/ /\ online' = online \ {e}
          /\ UNCHANGED <<active, board, designOf, seen, version, generation, seenGen, removed, viewport, history>>
       \/ /\ active' = active \ {e}
          /\ UNCHANGED <<online, board, designOf, seen, version, generation, seenGen, removed, viewport, history>>
       \/ \E p \in Placements, d \in Designs : AddOrDuplicate(e, p, d)
       \/ \E src \in Placements : Fork(e, src, "p3")
       \/ \E p \in Placements, unlink \in BOOLEAN : Commit(e, p, unlink)
       \/ \E target \in {"overview", "p1", "p3"} : Focus(e, target)

Safe ==
  /\ generation \in 1..MaxGeneration
  /\ \A e \in Editors : seenGen[e] \in 1..generation
  /\ \A h \in history :
       /\ h[1] \in board
       /\ h[2] \in 0..(MaxVersion(h[1]) - 1)
       /\ h[3] = TRUE
       /\ h[4] = TRUE
       /\ h[5] = FALSE
       /\ h[6] = TRUE
  /\ \A p \in board : \A n \in 0..(version[p] - 1) :
       <<p, n, TRUE, TRUE, FALSE, TRUE>> \in history
  /\ \A p \in Placements \ board : version[p] = 0 /\ p \notin removed /\ designOf[p] = None
  /\ \A p \in board : designOf[p] \in Designs
  /\ \A e \in Editors : viewport[e] \in board \cup {"overview"}
=============================================================================

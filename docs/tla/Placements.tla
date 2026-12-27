--------------------------- MODULE Placements ---------------------------
EXTENDS Integers
Editors == {"Mira", "Jon"}
Cards == {"a", "b"}
VARIABLES active, online, version, seen, removed, history
vars == <<active, online, version, seen, removed, history>>
Init ==
  /\ active = Editors /\ online = Editors
  /\ version = [c \in Cards |-> 0]
  /\ seen = [e \in Editors |-> version]
  /\ removed = {}
  /\ history = {}

Poll(e) ==
  /\ e \in active
  /\ online' = online \cup {e}
  /\ seen' = [seen EXCEPT ![e] = version]
  /\ UNCHANGED <<active, version, removed, history>>

Commit(e,c,unlink) ==
  /\ e \in active \cap online
  /\ c \notin removed /\ version[c] < 2
  /\ seen[e][c] = version[c]
  /\ history' = history \cup {<<c, seen[e][c], e \in active, c \in removed>>}
  /\ version' = [version EXCEPT ![c] = @ + 1]
  /\ removed' = IF unlink THEN removed \cup {c} ELSE removed
  \* The response may be lost. The caller only observes versions through Poll.
  /\ UNCHANGED <<active, online, seen>>

Next == \E e \in Editors :
  \/ Poll(e)
  \/ /\ online' = online \ {e}
     /\ UNCHANGED <<active, seen, version, removed, history>>
  \/ /\ active' = active \ {e}
     /\ UNCHANGED <<online, seen, version, removed, history>>
  \/ \E c \in Cards, unlink \in BOOLEAN : Commit(e,c,unlink)

Safe == history =
  UNION { {<<c, n, TRUE, FALSE>> : n \in 0..(version[c]-1)} : c \in Cards }
=============================================================================

---------------------------- MODULE Project ------------------------------
EXTENDS Naturals
Editors == {"Mira", "Jon"}
Renders == {"Ridge", "Dawn"}
None == "none"
VARIABLES linked, active, pending, stored, confirmed, visible
vars == <<linked, active, pending, stored, confirmed, visible>>
Empty == [e \in Editors |-> None]

Init ==
  /\ linked = FALSE /\ active = Editors
  /\ pending = Empty /\ stored = None /\ confirmed = {} /\ visible = Empty

\* Workspace can finish linking an ordinary Design before Canvas commits.
Link(e, r) ==
  /\ e \in active /\ stored \in {None, r}
  /\ linked' = TRUE /\ pending' = [pending EXCEPT ![e] = r]
  /\ UNCHANGED <<active, stored, confirmed, visible>>

\* Both editors may have linked. Only one immutable record can be inserted.
Insert(e) ==
  /\ e \in active /\ linked /\ pending[e] # None /\ stored = None
  /\ stored' = pending[e]
  /\ UNCHANGED <<linked, active, pending, confirmed, visible>>

Confirm(e) ==
  /\ e \in active /\ linked /\ pending[e] # None /\ pending[e] = stored
  /\ confirmed' = confirmed \cup {pending[e]}
  /\ pending' = [pending EXCEPT ![e] = None]
  /\ UNCHANGED <<linked, active, stored, visible>>

\* Each read includes a new link and membership check. Placements have
\* independent versions in Placements.tla. Process restart loses all RAM.
Open(e) ==
  /\ e \in active /\ linked /\ stored # None
  /\ visible' = [visible EXCEPT ![e] = stored]
  /\ UNCHANGED <<linked, active, pending, stored, confirmed>>

Next ==
  \/ /\ pending' = Empty /\ visible' = Empty
     /\ UNCHANGED <<linked, active, stored, confirmed>>
  \/ /\ linked' = FALSE /\ visible' = Empty
     /\ UNCHANGED <<active, pending, stored, confirmed>>
  \/ \E e \in Editors :
       \/ \E r \in Renders : Link(e, r)
       \/ Insert(e) \/ Confirm(e) \/ Open(e)
       \/ /\ active' = active \ {e} /\ visible' = [visible EXCEPT ![e] = None]
          /\ UNCHANGED <<linked, pending, stored, confirmed>>

Safe ==
  /\ confirmed \subseteq {stored} \cap Renders
  /\ \A e \in Editors : visible[e] # None =>
       (linked /\ e \in active /\ visible[e] = stored /\ stored \in Renders)
=============================================================================

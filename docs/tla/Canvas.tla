---- MODULE Canvas ----
EXTENDS Integers, FiniteSets
Editors == {"phone", "laptop"}
VARIABLES version, reviewed, allowed, saves, live
vars == <<version, reviewed, allowed, saves, live>>
Init == /\ version = 0
        /\ reviewed = [e \in Editors |-> -1]
        /\ allowed = Editors
        /\ saves = {}
        /\ live = "original"
Review(e) == /\ e \in allowed
             /\ reviewed' = [reviewed EXCEPT ![e] = version]
             /\ UNCHANGED <<version, allowed, saves, live>>
Revoke(e) == /\ allowed' = allowed \ {e}
             /\ UNCHANGED <<version, reviewed, saves, live>>
Save(e) == /\ e \in allowed
           /\ reviewed[e] = version
           /\ version < 3
           /\ saves' = saves \cup {<<e, reviewed[e], version, e \in allowed>>}
           /\ version' = version + 1
           /\ reviewed' = [reviewed EXCEPT ![e] = -1]
           /\ UNCHANGED <<allowed, live>>
Next == \E e \in Editors : Review(e) \/ Revoke(e) \/ Save(e)
SafeDraft == /\ live = "original"
             /\ Cardinality(saves) = version
             /\ \A s \in saves : s[2] = s[3] /\ s[4]
====

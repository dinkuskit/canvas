---- MODULE Canvas ----
EXTENDS Integers, FiniteSets
CONSTANT MaxSaves
Editors == {"phone", "laptop"}
VARIABLES version, native, reviewed, flight, allowed, saves, receipts, live
vars == <<version, native, reviewed, flight, allowed, saves, receipts, live>>
Empty == [id |-> 0, base |-> -1, pointer |-> FALSE]
Init == /\ version = 0 /\ native = FALSE
        /\ reviewed = [e \in Editors |-> Empty]
        /\ flight = [e \in Editors |-> Empty]
        /\ allowed = Editors
        /\ saves = {} /\ receipts = {}
        /\ live = "original"
Review(e) == /\ e \in allowed
             /\ reviewed[e].id < MaxSaves
             /\ reviewed' = [reviewed EXCEPT ![e] =
                  [id |-> reviewed[e].id + 1, base |-> version, pointer |-> native]]
             /\ UNCHANGED <<version, native, flight, allowed, saves, receipts, live>>
Revoke(e) == /\ allowed' = allowed \ {e}
             /\ UNCHANGED <<version, native, reviewed, flight, saves, receipts, live>>
\* A native pointer change even with no version bump.
NativeEdit == /\ native' = TRUE
              /\ UNCHANGED <<version, reviewed, flight, allowed, saves, receipts, live>>
Begin(e) == /\ e \in allowed /\ reviewed[e].base = version
            /\ flight' = [flight EXCEPT ![e] = reviewed[e]]
            /\ UNCHANGED <<version, native, reviewed, allowed, saves, receipts, live>>
\* A disconnect before commit or a missed guard leaves no partial write.
Abort(e) == /\ flight' = [flight EXCEPT ![e] = Empty]
            /\ UNCHANGED <<version, native, reviewed, allowed, saves, receipts, live>>
\* Commit is independent of delivery of the response. Retain the request
\* in flight so the model may replay it after a lost response.
Save(e) == /\ e \in allowed /\ flight[e] = reviewed[e]
           /\ flight[e].base = version /\ flight[e].pointer = native
           /\ version < MaxSaves
           /\ saves' = saves \cup {<<e, flight[e], version, native, e \in allowed>>}
           /\ receipts' = receipts \cup {<<e, flight[e].id, version + 1>>}
           /\ version' = version + 1
           /\ reviewed' = [reviewed EXCEPT ![e].base = -1]
           /\ UNCHANGED <<native, flight, allowed, live>>
Next == NativeEdit \/ (\E e \in Editors : Review(e) \/ Revoke(e) \/ Begin(e) \/ Abort(e) \/ Save(e))
SafeDraft == /\ live = "original"
             /\ Cardinality(saves) = version
             /\ Cardinality({<<s[1], s[2].id>> : s \in saves}) = version
             /\ receipts = {<<s[1], s[2].id, s[3] + 1>> : s \in saves}
             /\ \A s \in saves : s[2].base = s[3] /\ s[2].pointer = s[4] /\ s[5]
====

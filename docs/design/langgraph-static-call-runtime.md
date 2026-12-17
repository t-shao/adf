# Native LangGraph static Call in ADF runtime

This opt-in slice extends real Driver-supported `wf.ir/v1` from flat exec/gate
to nested static Call. It stays under the existing owner LangGraph flag. New
Call runs use a distinct first initialization event; the normal default and
historical legacy runs are unchanged. Existing LangGraph-stamped Call runs
continue from their own recorded engine when new-run admission is off.

LangGraph selects the static entry for each graph and each edge from the
committed ordered outcomes. When one completed child can unwind two Calls, its
native route witness vector contains the selected child and ancestor edges in
exact order, keyed to each recorded frame plus activation. The pure ADF
transaction validates witness identity, edge source/outcome, and that it
consumes all witnesses. It retains actual frozen child bindings, Call output
maps, gates, event journal, durable receipt and execution outbox. No second
state machine starts the tasks and no separate checkpoint store was added.
The native planner does not evaluate processes or inspect artifact bytes.
Aggregation limits for this slice: up to 16 graphs and 128 nodes per graph;
nested historical Fork is still refused. Default/production rollout unchanged.

The runtime test pauses at a real nested Gate, then reopens the owner without
the new-run flag. One normal approval returns a real pinned BlobStore text
artifact through two differently named Call maps and binds its exact digest
to the final ordinary stock router attempt. Both legacy and native paths chose
the same route and wrote one approval. Tampered/wrong-frame routes cannot run.
The test does not qualify any external process, NPU, or arbitrary deployment.

Bounded Loop is still fail-closed in this migrated engine. The independent
prototype under separate verification does not execute the actual Loop driver.
The missing semantic cut is at existing Transaction.advanceFromTarget, evalPair,
recordCandidate and finishIteration: one real proposed result may complete a
child graph and unwind a Call, then expose the exact candidate/report pair; ADF
must verify eval digest, candidate digest, producer attribution, actual hard
gate and finite score, keep the incumbent on a tie, and supply a typed sealed
fact with iteration budget, stop outcomes and threshold. LangGraph must own
the decision between continue (and next body entry) and ending (and the enclosing
edge). ADF then validates that native control witness, commits the incumbent,
artifact map, child closure and a possibly selected outer activation in the
same transaction, with no fallback to legacy advance. A pure oracle and fixed
fixture verify the target behavior independently but do not bridge that
transaction boundary. A future branch should qualify scored Loop including
continue, explicit early stop, threshold, tie, hard fail, no-valid, cancellation,
restart and stale score, before it is enabled. No broader compatibility claim.

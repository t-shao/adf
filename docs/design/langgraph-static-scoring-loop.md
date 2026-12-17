# Bounded best-evaluated Loop on the opt-in Driver

Actual `wf.ir/v1` Driver slice. This supports one root best-evaluated Loop, no
Call in the Loop bundle, max budget 16, and a flat body running stock
builtin:router and empty-input human gates without artifact writes. The scope is
intentional; nested Loop, carry, seeded incumbent, incumbent injections,
abort/retry, changed evaluation artifacts, and historical Fork remain rejected.
Neither new runtime admission nor any external service changes by default.

ADF binds a CAS candidate and matching immutable evaluation report provided as
frozen Run input. Both require externally supplied provenance (no current
Attempt producer); the existing compiler verifies actual report bytes and
existing Kernel verifies evaluator report contract, spec identity, candidate
pointer, and attribution when applicable. The report is a supplied fixture,
not benchmark output claimed to be measured by an evaluator in this experiment.
Within this slice the body never mutates the score pair; this verifies strict
tie retention but does not claim dynamically generated candidate improvement.

ADF's shared pure score projection computes hard-gate eligibility, finite
objective, strict improvement, and next incumbent. The LangGraph loop selects
threshold / explicit early stop / exhausted / continue from these facts. The
ADF transaction consumes the native control witness bound to loop, frame,
iteration, the candidate/report digests and resulting incumbent index, and
validates it against authoritative binding/score/termination invariants. It
commits the outcome and downstream edge together. If the action or evidence
changes, the Kernel rejects rather than deriving a legacy routing substitute.
Legacy uses its existing behavior and the now-shared pure score projection.

Real Driver coverage: gated budget exhaustion with tie, minimizing threshold,
explicit early stop, high metric with hard failure, missing metric, invalid
spec and missing/wrong witness. All five valid cases compare stop/outcome and
score/report/selection lineage against the legacy Driver. Owner reopened
with new-run LangGraph admission disabled between rounds; the chosen backend
and protected distinct first-event marker persist. The actual existing router
binds original candidate/report digests on the winning path. No policy bypass,
device, network, or external executor used.

Production generalization requires a verified typed projected graph output
for mutable evaluator results and nested Call, real candidate attribution to an
executed attempt, and control witnesses for abort/retry/carry and fork. This
is not production default cutover or full scored Loop migration.

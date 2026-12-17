# Embedded two-router child-run bridge

Cloud implementation checkpoint. This does not change the default runtime,
expose a new RPC/CLI command, migrate existing runs, or claim same-run parallel
execution. Owner code opts into both `langGraphOrchestration` and
`parallelRouterBridge` on a disposable Dir and uses the embedded
`DriverService.advanceParallelRouterGroup` method. No alternative registry,
external runner, artifacts, write-scopes or user commands are permitted.
The supervised service's standard startup/recovery remains unchanged.
An owner repeats an explicit `advance` call to drive one bounded transition.

Native LangGraph owns the all-of frontier and join as pure planning. The bridge
admits one eligible child per call under the existing single writer, so the two
child executions are currently serialized. Normal Driver mutate/compile/start/
report/receipt and its existing kernel route run both actual stock builtin
routers in separate child Runs. The parent is a tagged ordinary flat Run parked
at an owner-reserved gate; there is no direct invocation of Plugin.execute.
Only a durable native join witness can approve the reserved gate.

The deterministic reserved IDs and RPC keys are rejected from generic Driver
mutations. A stamped parent commits the canonical digest of topology and
parameters before an immutable cohort is opened. Child attempts go through the
ordinary ADF outbox. Its SQL claim checks the bridge stamp, a live stamped
parent, a registered cohort, and the absence of committed cancellation. The
stock synchronous, pure builtin runs under the owner's serial mutation boundary.
A child response uses canonical terminal Run event lineage at the group receipt.
An injected fault between child completion and group receipt leaves the child
native ledger and command receipt in place; the same deterministic command
reattaches without a second attempt. A cancellation commits a cohort fence
before canceling any existing live child and its parent; an absent sibling
cannot be admitted afterward. The prior flat binary fails first-event replay
for bridge Runs. Stamp addition does not mutate old Run events.

The child command and parent cohort fact are **not** one atomic SQL transaction.
Explicit idempotent reconciliation bridges their gap. The derived graph frontier
must match the stored effect intent before dispatch or join. No model/device,
OS isolation qualification, distributed runner, arbitrary topology, true
concurrent child dispatch, or public production evolution was tested. No
automatic dispatch is implied by opening an owner; for an interrupted bridge
call, recover ordinary ADF intents and invoke the same bridge request again.
Global rollout remains gated on a simpler stable service contract or dedicated
child frames, first-class execution scope and cancel semantics for non-builtin
runners, and operational default cutover tests.

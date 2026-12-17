# Automatic recovery for the embedded two-router bridge

An embedded owner can opt in with `langGraphOrchestration`,
`parallelRouterBridge`, and `parallelRouterAutomatic`. All default off.
No public RPC, CLI flag, normal service default change or physical parallel
execution is claimed. Existing manual one-step method remains available.

`DriverService.runParallelRouterGroup(requestId, bundle, parameters)` drives
the native graph frontier to a bounded stop using ordinary ADF child runs.
Two separate engine-stamped child IDs each execute a real stock builtin router.
Both children and their attempt/receipt lifecycles use existing ADF code. The
current owner serializes the two builtin executions; LangGraph supplies the
eligible branch set and AND condition. There is no concurrent worker handle in
the stock synchronous builtin path. Adding workers safely would first require
separating serial claim/commit from execution and retaining the parent claim
fence; a simultaneous graph plan is not evidence of simultaneous execution.

The automatically recoverable group's initialization stores an immutable
descriptor (topology, request ID and router parameters, up to 32 KiB) in the
existing parent event ledger. It contains the same input values as the child
baselines and is restricted to the embedded, trusted synthetic router use
case. On restart the explicit automatic owner first repairs normal ADF
outbox actions, then reattaches only its recorded nonterminal auto groups.
It verifies the descriptor matches the owner-reserved parent identity, normal
receipt digest and topology, and never fabricates output receipts. A fresh
owner without the automatic option does not progress the group.

An injected write failure after the first child finishes but before its parent
fact causes a lost parent report. After normal owner recovery the same child
receipt/history is reused, the other child runs, and there is exactly one
parent decision. The natural clock/async serial lane is not a process isolation
test. Prior exact built binaries' first-event downgrade fence and independent
held child cancellation check are included as evidence for the unchanged bridge.

A prepared join is not a committed parent decision. Both child results may be
held while the parent gate is still open. A cancel at that point supersedes
the plan under the parent Run head/status fence. This test starts, completes
two children, cancels before the gate decision, reopens, and sees no approval.
If the parent decision is committed first, the terminal completed status
remains. After cancellation, prior planned-intent rows are historical evidence,
not future dispatch rights.

Still excluded: same-run child frames, external, model or device execution,
physical parallelism, automatic retries of unknown external effects, live data
migration, default changes, private repo writes or deployment.

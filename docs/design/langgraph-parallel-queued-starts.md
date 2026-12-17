# Overlapping durable child heads, before execution

In the default-off embedded two-router bridge, call
`advanceParallelRouterGroup('stage', requestId, bundle, parameters)`.
LangGraph selects the eligible two-member frontier. ADF admits the two ordinary
stamped child Runs, validates and compiles each through its existing Driver
and commits each ordinary start intent with its queued execution row. The
Driver stops at the start boundary; neither router has been claimed. Both
child execution heads coexist. This does not claim physically concurrent
execution. The existing automatic parent mode still has its independently
verified recovery contract.

Use normal embedded `advance` to consume a selected child's queued work and
record its receipt, or standard fresh owner `recover()` to repair and execute
previously accepted starts. Because Stage commits actual ready starts,
recovery may run them; Stage is not a persistent human approval hold.
The gate stays closed to progression until two real child receipts exist. A
manual staged parent still requires its own advance calls to consume receipts
and decide the gate. No public RPC or CLI operation is added.

The test records two independent queued execution IDs and two pending ordinary
starts before work, then restarts and records exactly two succeeded execution
rows and one parent decision. Another staged pair is cancelled before claim;
their real SQLite execution rows remain stopped with stop-fence=1 after restart
and no parent decision. The previous durable downgrade and parent cancellation
fences are unchanged. No OS isolation is disabled; the only accepted executor
still is the stock synchronous read-only builtin router.

Future worker overlap would require a trusted awaitable executor with explicit
handles, a claim-before-effect protocol guarded by the parent cancellation
fence, normal outbox/receipt reconciliation, and a safe completion queue outside
the serialized writer. These are not implied by holding two queued heads.

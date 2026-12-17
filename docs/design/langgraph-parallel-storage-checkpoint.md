# LangGraph: parallel storage checkpoint (not dispatchable)

This is an incremental private implementation checkpoint after the flat v1 pilot.
The runtime SQLite store now has an internal, explicitly non-dispatching API for
one static two-member AND group. It does not change the Driver, available workflow
IR, CLI/RPC surface, current engine defaults or legacy admission.

The native JS StateGraph uses fan-out to two branch planners and an array-edge
all-of join. Each planner reads current branch facts. The barrier returns the
single join intent only for two successful outputs, ordered by slot, not arrival.
The state reducer concatenates all available planned intents. No node executes a
tool, plugin or benchmark. The external result facts in tests are synthetic.

The ADF owner lock and SQLite write transaction persist the immutable manifest,
fact/receipt and uniquely keyed effects. One SQL transaction covers each cohort
transition; the main ADF Run event head remains a separately checked precondition,
not part of a joined Run transition. The stable branch effect ID is a content hash
of the frozen cohort, slot and attempt. Reopening a group does not mutate it. The
join intent is unique even after duplicate receipt or simultaneous writes. A
fault immediately before join insertion rolls back the last branch fact as well.
The tagged Run first-event downgrade fence from v1 is unchanged. The staging API
requires a running tagged Run and the exact ADF ledger head and bundle digest.

Missing production cut: the existing Driver assumes a single current activation
per frame and accepts result/compile lineage via that activation. It has no public
parallel dispatch claim, attempt correlation, transactional join-to-next-activation
or cancellation of already-started sibling work. The effect table is evidence
of planning only, not the ordinary claimable ADF outbox. Before actual enablement,
bind group admission, starts/results/cancel and barrier progression to ordinary
ADF Run transitions under the same transaction and prove worker restart around a
real trusted builtin execution. No LangGraph persistence/checkpointer is used.

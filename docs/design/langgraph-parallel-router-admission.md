# Structured two-router group: guarded admission checkpoint

The live Driver now recognizes the proposed internal version
`wf.ir/parallel-router-v1` before either normal v1 engine. It must never be
advertised by RPC initialize while dispatch remains disabled. The static shape
is exactly a version, group ID, all-success policy, two ordered children
(`left`, `right`) and canonical bundle digest. Each child is a normal graph
with exactly one automatic `builtin:router` v1, no write scope, no artifact
inputs or outputs, and one empty terminal exit. Configuration validity uses ADF's
actual existing compiler registry and router validation. Both equivalent plans
can use the same graph but their future child frame identities must differ.

The OFF path rejects the version immediately. On opt-in flat ownership, malformed
inputs reject and even a valid bundle returns `parallel_router_dispatch_unavailable`
before any Run, event, queue effect, execution or cohort record is written.
There is no flat fallback or direct plugin invocation. Old IR validators reject
the new version. The previous flat engine still runs the existing builtin via
ordinary ADF compile/start/report.

Remaining production cut: a separate kernel initializer must create a structured
parent and two dedicated child frames, mark a versioned first event, and create
both real compile intents atomically. The current kernel won't accept an IR
version other than wf.ir/v1, supports one activation per frame and couples child
frame exit to parent completion through Call/Loop only. Simply treating this as
a regular Call would route after the first child. Map each child attempt/report
to its persisted slot, commit child exit without routing the parent, then require
the native all-of edge witness in the one ordinary transaction creating the
successor activation. Cancel must use the existing child-frame traversal and
ordinary outbox stop fences; stale results must not feed the barrier. The current
storage checkpoint provides durable frozen-cohort planning evidence but it is not
an executable queue or dynamic scheduler. No parallel execution/restart claim
is made by this admission checkpoint.

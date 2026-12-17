# Flat historical A/B branch execution under native LangGraph

Default remains unchanged. This adds ordinary debug `fork` requests for an
original, already migrated flat source at a resumable quiet checkpoint. The
forked Run keeps native LangGraph ownership even when the owner restarts with
new-run admission OFF. Static Call, scored Loop, embedded child-run branches,
Fork-of-Fork, draft preview, production fork mode and terminal cuts are still
outside this scope. The source remains available and is not changed.

The Driver reads the original current journal but folds only the exact
checkpoint prefix. Native LangGraph replays committed node outcomes against the
draft graph and produces the same historical successor edge and node. A host
witness seals source/checkpoint/event sequence, exact source and draft bundle
digests, and selected edge/target. ADF validates the witness against quiet
checkpoint invariants, full frozen prefix semantic digests, restored bindings
and lineage. The existing restore transaction materializes that selected
successor without asking the legacy scheduler to choose another edge. The new
first event protects forked histories from older binaries.

Real two-fork test: baseline exact; proposal changes only future router config;
pre-checkpoint config drift is refused without creating a Run. Both share the
same real pinned BlobStore input, do not create a prefix attempt, and reuse
their durable idempotent fork receipt. Both finish after an owner restart with
admission OFF. Baseline and proposal intentionally take different terminal
routes. The original event stream remains byte-for-byte unchanged. Missing
host witness, tampered draft digest and tampered successor all fail closed.

The tested pair launches and records actual alternative executions; it is
not an accepted ControlledExperimentSpec or EvalGate benchmark. That contract
requires a comparable fresh or explicitly inherited scored Loop, verified
candidate/evaluator Attempt provenance, pinned EvalSpec/manifest, and policy
and execution-envelope attribution. The bounded scoring Loop checkpoint still
uses CAS-provided external frozen reports with no evaluator Attempt, while this
historical fork scope is flat. No proprietary workspace or remote state, default,
publication or evaluator controls are altered.

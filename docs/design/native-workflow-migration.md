# Native workflow migration

New graphs use LangGraph to define, compile, advance, and checkpoint topology.
ADF continues to admit the individual steps, compile the existing plugin
envelopes, validate artifact lineage, and enforce host policy. A graph never
authorizes arbitrary code, chooses an isolation backend, or claims a device.
Ordinary runs do not require an experiment definition.

## Candidate graphs and execution boundary

- `bug-triage` preserves reproduction, diagnosis, a single diagnosis review,
  terminal rejection, and the bounded fix/verify loop with the prior candidate
  carried into the next iteration.
- `compiler-opt` binds each report to the same candidate attempt, envelope and
  evaluator definition. Hard-gate failure cannot replace the incumbent, and
  ties retain it. A run with no valid candidate emits no winner.
- Existing template functions expose the worker contracts without translating
  topology. The new per-step compiler uses the existing stock compiler and
  exact host-node permission; both routes use the same output validation.
  Existing debug/host process security checks are unchanged.
- Current test executors stand in for production Codex, managed evaluator and
  remote queues. The two native graphs are not registered as usable production
  workflows or replacements for any old endpoints yet.

## Admission and recovery before cutover

Use a separate, versioned native namespace over the existing NDJSON transport.
An owner registry resolves a pinned built-in graph; clients must not supply
module paths, commands, or a raw checkpointer configuration. First implement
`native.submit`, `native.status` and `native.decide`; advertise the capability
only while an owner has the feature and correct state store. Native approval and
artifacts need their own status shape; do not reinterpret native state as
legacy Kernel events in CLI, Python or the Inspector.

One owner advances a run. Persist a submission before dispatch; commit an
approval receipt against the exact approval generation and input binding
before giving it to LangGraph. On recovery distinguish receipt-only, pending
resume already persisted, and gate already checkpointed. Reuse the existing
receipt, do not resume an old checkpoint, and fail closed when the records do
not reconcile. The task runner, not the graph, owns external launch, stop
proof, and the recovery of a task matching its original key and payload.

System acceptance still needs the real host policy and supervisor, candidate
isolation, live dispatch receipt reconciliation, and the CLI/RPC approval,
cancel and recovery flows. A controller must also preserve the legacy repair
abort and retry semantics before switching those workflows. The SQL fixture
uses the official SQLite saver and deliberately kills subprocesses; it is
evidence for graph recovery, not production worker or UI qualification.

Do not delete old data or point a new graph at old checkpoints. Stop admitting
legacy runs only after equivalent entry points exist. Retire the old owner
only after active runs and unknown external effects have been handled. Historical
inspection must be genuinely read-only; booting the old Driver is not read-only.

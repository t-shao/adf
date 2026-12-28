# Workflow traces (opt-in)

ADF's local CLI can export timing traces for workflow template `run`, `resume`, and
`decide`. Set `ADF_OTEL_ENDPOINT` to a full OTLP/HTTP traces URL. For example, start
Jaeger with its receiver and UI bound to loopback, then run your existing template:

```sh
ADF_OTEL_ENDPOINT=http://127.0.0.1:4318/v1/traces \
  node examples/registered-workflow/host.mjs run --config preset.yaml \
  --data-dir ./private-run --policy owner-policy.json
```

Find the `adf` service in the Jaeger UI. The compiler-optimization and bug-triage
graphs contribute node spans. The managed shell/Codex supervisor contributes
executor spans and identifies new work versus existing receipts. The real compiler
Prompt GEPA entry also accepts the same endpoint after its normal isolation
preflight; the experiment, workflow nodes, and EvalGate appear in one trace.
A separate CLI invocation starts a separate trace. The root spans for
`run`, `decide`, and `resume` share the `adf.run.correlation_id` attribute.
Read the random ID from `trace-id` in the private run directory to
find its traces. It is not the user-provided run ID and is never used as
an execution, approval, or recovery input. If a trace is not sampled,
ADF does not create the file. Status reads do not create it either.

A pause (`waiting_approval`), user rejection (`approval_rejected`), and candidate
rejection (`validation_rejected` or `hard_gate_failed`) are not infrastructure
errors. The executor marks known launch/result failures as `execution_failed`
and ambiguous receipts as `reconciliation_required` in `adf.failure.kind`.
Use the ADF verifier report for the actual failed assertion, not the trace.

For the GEPA compiler benchmark, `adf.approval` measures a fresh interactive
agent launch decision. The stage is `agent-launch`. The attributes
`adf.runner.id` and `adf.runner.version` identify the admitted runner.
The measurement excludes queue time and decisions reused from receipts.
`adf.reflection` records the outcome of a GEPA call; a timeout has
`adf.failure.kind=timeout`. Within the same run, `adf.development.attempt`
identifies the durable development ledger slot used by generation, evaluation,
and reflection. These spans do not record the approval text, prompts, replies,
source, or the independently held-out evidence.

For [project memory](../design/workflow-memory.md), `adf.memory` spans cover
`observe`, `correct`, `retract`, `retain`, `confirm`, `reconcile`, `freeze`,
`retrieve`, `select` and `recall`. Selection includes retrieval mode and aggregate counts, including
invalid or unverified provider hits. Recall records bytes on success or a
bounded refusal reason. An SDK observer can keep a private run log independently
of tracing. Consult that log and the tool audit for run-level usage.

The trusted [RSI host](../design/workflow-rsi.md) emits `adf.rsi` spans for
assessment, proposal, review, publication, rollback and release resolution.
Review reports only the decision. Spans omit project names, topics, queries,
source and report IDs, asset text, scores and owner decisions. The host journal
and verified reports govern publication even when there are no spans.

Without `ADF_OTEL_ENDPOINT`, the CLI does not initialize or contact a backend,
even if a standard OTLP endpoint is already set in the environment. An unavailable
backend does not alter task or evaluation results. The CLI does not export Prompt
texts, source, stdout/stderr, approval contents, raw exceptions, or artifact IDs.
Use a trusted receiver. The local CLI disables trace export if the process
also sets generic or trace-specific OTLP headers or TLS certificate/key
settings. This prevents forwarding credentials intended for another
collector. The workflow still runs. For authenticated export, use a trusted
local collector or configure the OTLP provider in an embedding process.
Tracing does not authorize data export.

The dedicated CLI, `serveWorkbench` process and local launchers disable the
ambient LangChain and LangSmith tracing flags and LangChain verbose output.
These automatic callbacks can otherwise receive graph inputs and state.
Start the workbench in its own process, since the settings are process-wide.
The same protection is the embedding application's responsibility for graphs
run directly through the SDK, including any custom callbacks. Only point an
explicit exporter at a destination approved for those signals.

The ticket benchmark's separate process, Web, stdio, model transcripts,
and system logs/metrics are outside this first slice. Templates, checkpoints,
receipts, and evaluation reports are unchanged. They remain the source for
recovery and review; telemetry may be dropped, sampled, or disabled.

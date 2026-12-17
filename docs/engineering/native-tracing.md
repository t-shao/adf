# Native workflow traces (opt-in)

ADF's local CLI can export timing traces for native template `run`, `resume`, and
`decide`. Set `ADF_OTEL_ENDPOINT` to a full OTLP/HTTP traces URL. For example, start
Jaeger with its receiver and UI bound to loopback, then run your existing template:

```sh
ADF_OTEL_ENDPOINT=http://127.0.0.1:4318/v1/traces \
  node packages/cli/dist/bin.js run --config adf.yaml \
  --data-dir ./private-run --policy owner-policy.json
```

Find the `adf` service in the Jaeger UI. The compiler-optimization and bug-triage
graphs contribute node spans. The managed shell/Codex supervisor contributes
executor spans and identifies new work versus existing receipts. The compiler
Prompt A/B helper can emit an EvalGate span when run under an OTel provider.
A template approval pause is not a task error. A separate CLI invocation starts
a separate trace, not a continuation of the prior trace.

Without `ADF_OTEL_ENDPOINT`, the CLI does not initialize or contact a backend,
even if a standard OTLP endpoint is already set in the environment. An unavailable
backend does not alter task or evaluation results. The CLI does not export Prompt
texts, source, stdout/stderr, approval contents, raw exceptions, or artifact IDs.
Use a trusted receiver; this is not a mechanism for approving data export.

The ticket benchmark's separate process, Web, stdio, model transcripts,
and system logs/metrics are outside this first slice. Templates, checkpoints,
receipts, and evaluation reports are unchanged. They remain the source for
recovery and review; telemetry may be dropped, sampled, or disabled.

# Native LangGraph JS workflow starter

This example defines, compiles, and runs the ticket import as a native LangGraph
workflow. It is the starting point for new JavaScript workflows; there is no
ADF YAML or IR translation in this path. It uses ADF's
published BlobStore and evaluateEvalGate interfaces, and the repository's
original importer/verifier bytes. Its npm dependencies and state directory are independent of the workspace
templates. Use the [local approval example](../../../docs/design/quickstart.md)
for Workflow Host and Inspector.

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm -r build
cd benchmarks/workflow-ticket-import/langgraph
npm ci
# If the pinned SQLite driver has no matching native binding, build it with
# matching Node headers or provision a supported matching prebuild.
npm rebuild better-sqlite3
export LANGSMITH_TRACING=false LANGCHAIN_TRACING_V2=false
# Ordinary run; fixed inputs, independent correctness check and a stored receipt.
node run.mjs run "$(mktemp -d)/state"

# Optional experiment; compare the same test set under the old and proposed skills.
node run.mjs all "$(mktemp -d)/state"
```

Tested with Node 24.24.0, LangGraph 1.8.1, official SQLite checkpointer 1.1.1,
and better-sqlite3 12.11.1. The cloud image needed a matching Node header
directory for `ADF_NODE_INCLUDE_DIR` during ADF build plus a scoped native
driver rebuild. Neither LangSmith nor a server process is required.

In the optional `all` experiment, process 1 writes source checkpoints and prepare receipts. A fresh
process 2 rejects changes to the frozen prefix or evaluation spec without
adding checkpoints, creates authorized downstream-policy forks, executes each
branch, and verifies that preparation does not run again. A third process
independently reloads the terminal graph checkpoints and the ADF CAS receipts,
then recomputes both verdicts without executing any workflow node. The
independent fixture negative control runs the unchanged verifier with a
candidate that delivers a forbidden record.

The diagnostic output is `report.json` under the chosen state directory.
Expected experiment outcomes: with legacy support 2→3 (accept), absent
legacy 2→2 (reject), forbidden import (hard reject). No graph topology
changes are allowed through this pilot's downstream policy fork boundary.

## ADF CLI entry

From the repository root after the setup above:

```sh
state="$(mktemp -d)/state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state"
node packages/cli/dist/bin.js run ticket-import --data-dir "$state" --resume
node benchmarks/workflow-ticket-import/langgraph/test-cli.mjs
```

The default run delivers A and B, quarantines two records and passes the hard
gate. Check `report.json` for the metrics and report receipt.

The only named CLI workflow here is `ticket-import`. It does not load
arbitrary JavaScript or convert YAML. A resume uses the same private state
directory and the same parallel setting; it reuses the persisted LangGraph
checkpoint and import receipt. `--resume` rejects non-workflow state without
opening it as a LangGraph workflow. Template YAML and stdio use the workflow host.
Legacy runs and their Inspector are available only in the [pinned archive](../../../docs/engineering/legacy-archive.md).

## Boundaries

This pilot runs only trusted repository fixture Python by exact script bytes
in per-invocation scratch. It is not a way to execute generated candidates,
and it does not select or waive ADF's production OS isolation. Its wrapper
binds script/source, resolved Python path/version, fixture inputs, expected
outputs, metric and receipts; it is not a complete production toolchain,
environment or compatibility manifest. The historical general workflow compare
coordinator and live agent adapters were not migrated. The two SQLite stores
are not a transaction across external operations; the local ticket scripts
create only isolated, deterministic artifacts. Use a stable external
idempotency key for real submissions, as verified in the separate build
receipt experiment; the example does not introduce a queue, provider, or
production endpoint. Do not treat a fixture pass as an authorization for
deployment, migration, publication or automatic promotion.

## Optional parallel validation

Run the same commands above, then:

```sh
node test-parallel.mjs
node run.mjs all "/tmp/adf-ticket-parallel-$(date +%s)" --parallel-validation
```

This opt-in mode binds the parallel validation plan bytes into the frozen
manifest. An independent full-batch verifier and the nonempty required,
recoverable, and quarantine cohorts run through the same trusted Python
oracle. LangGraph Send starts cohorts; a keyed reducer verifies complete,
nonduplicate results, and the static all-of edge releases one report only
after the full check and cohort collection. The original full-batch metrics
remain authoritative; every cohort can veto them on correctness. Evidence
records the observed overlap and completion order. On the pinned cloud run
the four arms observed peak outstanding Python calls 4, 4, 3 and 3. This
does not claim a latency improvement.

The deterministic barrier controls use an instrumented verifier stub to
hold a cohort, return false, throw, and prove empty/missing handling. The
separate three-process run uses the actual ADF verifier and gate. Nested
evaluation emits no receipt until the combined result. Partial in-flight
subgraph resumption, production sandboxing, external requests, and large
dynamic cohorts were not exercised. Without the flag the serial pilot
continues to work; original ADF's defaults are untouched.

### Concurrency limit

On the pinned LangGraph JS 1.8.1 release, native `Send` with
`maxConcurrency: 1` can skip work (upstream issue
[#2656](https://github.com/langchain-ai/langgraphjs/issues/2656)). The fixture
rejects this combination before dispatch and refuses to publish an incomplete
result. A one-slot hardware queue must enforce its own slot count. Do not
increase resource capacity to work around the restriction.

## Independent task supervisor recovery

The SQLite task adapter holds durable acceptance independently of the
LangGraph checkpointer. Run `node test-recovery.mjs` after the same build and
npm setup. It runs the actual fixed repository ticket importer in a child,
kills the owner immediately after the task receipt commits, and proves the
candidate checkpoint had not committed. The fresh owner recovers by stable
task key, validates the binding, and does not rerun the importer. Missing or
mismatched receipts and running/uncertain outcomes fail closed. An uncertain
task requires external reconciliation; this pilot does not promise exactly-once
external effects or invent a general scheduler/worker/production sandbox.
The fixed repository Python verifier runs actual independent cohort processes
via LangGraph Send and joins at one barrier. ADF's existing EvalGate determines
paired outcomes. No wf.ir flow, cloud services, or deployment required.

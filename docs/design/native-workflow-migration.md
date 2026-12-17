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

## Stock shell bridge

An internal native worker now compiles an exact owner-approved shell node and
reuses the stock plugin and process-group supervisor. The dispatch reservation
and its envelope identity are stored with the task receipt. A stopped, verified
process result can be collected after owner loss; a missing or ambiguous
result is not grounds to relaunch. The completed process and result receipt
commit together. This path deliberately refuses Git, Codex, evaluator and
shared-write-scope nodes.

The deterministic bug-triage acceptance runs six real shell attempts. It stops
the owner after the first fix process completed but before its result receipt.
A fresh owner collects that same process result, preserves its launch token,
passes the rejected candidate to the next iteration, and verifies the fix.
This is not an exposed production CLI or proof of agent/evaluator OS isolation.
The compiler-opt qualification additionally routes a real fixed-score C++
candidate through the existing shell-evaluator and managed candidate runner.
Only the qualified Linux job can establish isolation; a host without it must
return an infrastructure failure and commit no evaluator result. Same-run
producer receipts must hold the exact candidate artifact and frozen envelope.
This does not enable Codex, Git or a general native RPC entry.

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

## Local owner CLI

Use the existing template YAML as inputs, not as a graph: the two built-in
LangGraph factories are selected by the template name. The new entry supports
file-only, exact-policy-authorized shell commands and the managed evaluator. It
rejects Codex, AGY, credential-bearing policies and arbitrary graph modules.
Use a fresh private directory for each native run:

```sh
adf run --config template.yaml --data-dir state --policy owner-policy.json
adf status --data-dir state --policy owner-policy.json
adf decide --data-dir state --policy owner-policy.json --approval ID --outcome approve
adf resume --data-dir state --policy owner-policy.json
```

The directory pins the run ID, source descriptor, steps and policy; changed
policy and stale interrupt IDs are rejected. Approval records are durable before
graph resume. Existing run, Python and Web paths have not changed. This is a
local owner CLI, not a multi-user approvals service, and does not expose native
runs through the legacy Inspector or remote RPC.

### Owner-scoped stdio

The optional `adf serve-stdio` entry and the local CLI call the same
typed owner implementation. The daemon owner registers profile names with
local config and policy; RPC receives no path or solver/module arguments.
The existing stdlib-only Python transport can reuse the pinned receipt after
a lost reply. This entry is not registered on the legacy Driver or Web service.
A task whose response was not durably recorded may require reconciliation;
the request is not repeated automatically. See the clients README for the
capability check and supported named methods.

### Embedded Codex adapter qualification

The embedded worker can opt in to the stock `codex@1` adapter with the
existing host policy, explicitly allowed executable, debug credential
configuration and a real Agent OS sandbox. The Linux test uses a local
offline fixture and synthetic credential contents; it verifies output,
host path isolation, cleanup and receipt reuse. It does not contact a
model or prove a live account. A local owner can opt in at the native CLI
with `--codex-executable /absolute/path/to/codex`. The workflow must name
that exact executable, and the standard host policy must admit each node
by digest and configure only the Codex debug credential. Supply the same
flag for status, decisions and recovery. The owner manifest pins the policy
and executable bytes. Use the real executable path rather than a symlink.

Each Codex step pauses before dispatch. `adf status` shows the step,
model, permissions, prompt, input ports and the compiled envelope digest. Dispatch
compiles again and verifies the same digest before creating a process. Review it, then use
`adf decide --approval ID --outcome approve|reject`. Approving a
diagnosis does not approve a later fix. A rejected execution ends the run
without dispatch, and a stale decision cannot advance a different step.
The trusted stock supervisor and OS isolation remain mandatory. The local Inspector accepts the same
`--codex-executable` flag; add `--allow-decisions` for browser approval.
The browser sees the step, model, permissions, input names, prompt and
memories, not policy or credential paths. For native stdio, an owner profile
can set `codexExecutable`. Client requests cannot supply an executable.
All three surfaces use the same run-bound approval and supervisor.
The managed evaluator still requires a same-run committed generator output
with exact provenance.

### Native Inspector

`adf web --data-dir DIR --policy FILE` serves the current run on loopback
with an owner session token. It shows the workflow, current status and published
outputs without exposing internal run IDs or raw graph state. The download
endpoint serves only a digest already published by this run. It is read-only by default. Run with `--allow-decisions` to let the local
owner download the current diagnosis and approve or reject that exact pending
review. Decisions require the owner token and the exact loopback origin. An
expired or already-used approval cannot change the run; refresh status after
a missing reply. This option cannot start, cancel, or resume a run outside
the pending decision. CLI status and the Inspector show up to 20 recent
task execution receipts. They report committed process outcomes, not
evaluation results, and do not replace the legacy event cursor. The
existing legacy Inspector is unchanged. Native status reads the latest committed
checkpoint and receipts without taking the execution writer lock. An unconfirmed
receipt does not prove that its process is still running.

### Native cancellation

The owner can run `adf cancel` or start the local Inspector with
`--allow-cancel`. The owner first fences the run and its pending processes
in the durable receipt store. The supervisor stops only a verified process
group. The run becomes cancelled only after proof that no process can still
write; otherwise the owner can repeat cancel to recheck the existing stop.
Resume and approval are blocked after the fence. Neither stopping a process
nor cancelling a run reverses an effect already committed elsewhere.

Current stdio transport dispatches requests serially; do not use the
blocked request stream for an in-flight stop. The same run can be cancelled
with the owner CLI or local Inspector. AGY is out of scope for v1.

### Native compiler Prompt pair

The internal native pair uses one durable post-prepare checkpoint. Both
arms inherit that baseline, each in its own thread. Read-back verifies the
exact source checkpoint, both committed candidates and their evaluator
envelopes before applying the existing EvalGate verdict. Failed hard gates
are not scored as comparable. Restarting reads the result without running
the candidate again. This is not a public fork API: the pair expects an
owner-built plan and a trusted execution adapter.

The SQLite fixture covers accept, reject, hard failure and mismatched
evaluators. The named GEPA benchmark uses a separate native development cohort and
this native holdout pair. The real entry requires an interactive owner to
approve each Codex envelope, uses the stock OS-isolated worker and retains
the same budget ledger and frozen workloads. The offline matrix forbids
connecting to the old Driver. A separate stock smoke test runs real
isolated C++ compilation and evaluation with a local Codex fixture.
Neither test exercises a live GEPA model account.

### Default entry and archival tools

The shipped CLI dispatches directly to the native owner and does not import
the legacy Driver or Inspector. The default CLI build excludes the old executable, Driver entry and legacy
Web assets. Archived compatibility tests and historical benchmarks require
`pnpm build:archive` and call `packages/cli/dist-archive/legacy-bin.js` explicitly; it is not
a package executable or a fallback for the normal CLI. Generic IR preview,
fork and compare are archival commands; the named GEPA benchmark uses native
checkpoint and evaluation evidence. No old state conversion is needed.

### Default cutover checklist

Do not route legacy checkpoints into a native graph. A new run has one
scheduler; any legacy run still in use must finish on its original scheduler
or be explicitly archived. Verify these surfaces before changing defaults:

| Surface | Native path now | Required before retiring the legacy path |
| --- | --- | --- |
| CLI and template entry | `adf native` for owner-admitted `bug-triage` and `compiler-opt`; separate ticket-import pilot | Inventory in-use profiles and callers. Validate their inputs, outputs, approval behavior and recovery on the native path, or explicitly retire unused commands and profiles. |
| RPC and Inspector | Owner-local native stdio; loopback Inspector with opt-in pending diagnosis review | Account for clients that use the legacy RPC, multi-run inspection, event cursors, preview/compare, manual submit/retry, cancel, and recheck-recovery. Do not claim parity from a similarly named operation. |
| Agent and repository effects | Offline stock Codex adapter passed Linux isolation; native owner CLI, local Inspector and stdio profile support explicit Codex opt-in | Codex is required in v1; AGY is explicitly deferred and does not block retirement. |
| Recovery | Local stock supervisor recovery and committed receipt replay validated | For each in-use external executor, prove that a dropped receipt does not dispatch again and that an unresolved outcome stays blocked. Verify cancel behavior if the executor is expected to support it. |
| Experiments | Scored native template and constrained fork pilots | Check which callers use generic preview, fork, compare or RSI publication; migrate their evidence contracts before removing those entry points. |

Before cutover, record which production clients, profiles and in-flight
checkpoints actually exist. Source inspection and isolated CI cannot establish
that inventory. Smoke-test the candidate installation on the target host, with
rollback to the former entry for new runs and no history conversion or deletion.

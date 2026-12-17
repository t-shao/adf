# Runtime migration: LangGraph flat route backend v1

Status: opt-in runtime implementation. The default, workflow IR and isolation
policy are unchanged. This is not migration of the entire Kernel.

## Enabling and reversing admission

Start the existing stdio owner using:

    node packages/runtime/dist/stdio-entry.js --data-dir /absolute/experimental-data-directory --langgraph-orchestration

The active owner applies the switch only to new runs. An attaching client cannot
change the owner's option. Its first event is RunInitializedLangGraphV1 and the
baseline records langgraph-v1. The event and first intent are committed together.
Runs without a backend field keep legacy Kernel routing, including existing
persisted histories and legacy debug forks. Restarting the new binary without
the flag creates legacy runs again, yet continues existing LangGraph runs with
their recorded backend. Do not open a directory containing LangGraph histories
with an older ADF writer. The pristine 5eabfee7 reader rejects the new first event
with Missing initialization before it can dispatch or rewrite a LangGraph run.
Use an experimental data directory; independent older readers and writers
beyond the exact tested release were not qualified.

LangSmith tracing flags may not enable implicit telemetry for this graph. The
graph receives node IDs, outcomes and targets, not commands, artifacts or credentials.

## Routing and persistence boundary

LangGraph StateGraph is built from the root entry and edges. It replays only
committed completion outcomes and the proposed completion to select the edge.
It runs no plugins or external commands. The Kernel validates the chosen edge
against the current activation and legal outcome, then records evidence and
enters the validated target. It refuses a missing or mismatched route in tagged
runs. No LangGraph checkpointer, second queue, socket service or separately
durable state is introduced. ADF's existing SQLite event, outbox, CAS pin and
receipt transaction is still authoritative. Existing input lineage, trust,
security, envelope, attempt and gate semantics are not re-implemented.

## Implemented scope and remaining migration

The first cut supports at most 128 flat exec/gate nodes, sequential routing,
exclusive branches and reconvergence of exclusive paths. It rejects call/loop
admission to the new backend, and historical fork/draft preview of tagged runs.
Legacy call/loop/fork remain available. Parallel fan-out, join, dynamic Send,
nested frames, bounded candidate loops, best/no-valid selection and controlled
historical forks are not migrated. The prior parallel prototype verifies
LangGraph API semantics, not this production entry's coverage.

A frame-terminal report can complete a parent loop/call and route its parent in
one Kernel transition today. A single externally selected edge cannot express
this. The next cut needs a staged continuation plan with domain checks for frame
closing, loop budget and incumbent evidence. Parallel admission then needs an
explicit IR/fact contract for multiple activation IDs per frame, join membership,
idempotency and cancellation. Do not add a second scheduler or dual durable
store to emulate those semantics.

## Reproduction

Build the repository with locked dependencies and matching Node headers, then:

    pnpm --filter @adf/runtime exec vitest run tests/langgraph-orchestration.test.ts

The DriverService tests exercise the RPC boundary with the original in-process
router, including process-kill/outbox recovery. No Agent, Candidate, Jenkins or
NPU workload runs here. This does not replace pnpm isolation and the system suite
on a qualified host.

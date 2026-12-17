# Embedded stock-router awaiting overlap

This checkpoint adds a distinct default-off embedded option,
`parallelRouterOverlap`, and `runOverlappingParallelRouterGroup`.
It changes no regular RPC, CLI, service defaults, persisted engine stamp, or
external execution. Only the already-approved stock, effect-free builtin
router is admitted; no custom registry can enable the bridge.

LangGraph determines the two eligible branches and AND join. Existing Driver
transactions admit and compile both independent stamped child Runs. A
serialized owner transaction claims each ordinary pending start. Each actual
router invocation awaits outside the serialized writer. Report commit returns
to the same writer and revalidates parent/child state and the ordinary execution
token. Parent cancel can acquire the writer while reports are held, and the
cancelled child's stale success does not advance the gate. Normal Driver
startup reconciles claimed stock-router starts after a killed process.
Live overlapping groups and same-owner recovery are mutually excluded.

The fixture runs both real stock router adapters then holds their reports in
the test to prove overlapping in-flight lifecycles, release one before the
other, and cancel while both are in flight. The child process kill occurs
after the second actual SQL claim and before either executor launch. On fresh
owner recovery each child has one logical attempt and one parent decision is
eventually accepted. A pure in-process executor may be repeated after a crash
between its underlying invocation and receipt; this is not an exactly-once
external-effects guarantee. The current receipt digest identifies event history
including timestamps, not canonical artifact-equivalent results across runs.

Actual concurrent CPU compute, arbitrary asynchronous plugins, non-builtin
effects, OS isolation changes, device actions, and default cutover are outside
scope. A stock synchronous router executes on one Node event loop. This proves
the writer boundary and overlapping report lifecycles, not physical parallelism.

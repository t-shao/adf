# Stage 3A · Benchmark A — compiler optimization

Build first with `pnpm build`. Run from the repository root on a macOS host with
`${ADF_TEST_CXX:-clang++}`, `${ADF_PYTHON:-python3}`, Node, and the runtime's native candidate
runner. The host uses the public `adf serve-stdio` entrypoint and an owner-only
policy file; it does not access Driver internals.

## Offline smoke (no model)

```sh
node benchmarks/stage3a-benchmark-a-real/run_real_benchmark_a.mjs --run-mock
```

Three rounds use a local fake Codex executable to return the original source.
The compiler, 16 numerical equivalence cases, and performance measurements
are real; the generator is not. Output is labeled `mode: mock`,
`modelInvoked: false`. Timing ratios are not assertions about model quality.

## Explicit real Codex acceptance

Use a trusted installed Codex CLI and dedicated credentials. The executable
path may be set via `ADF_CODEX_EXECUTABLE` (otherwise the executable on PATH
is resolved), and optionally `ADF_CODEX_MODEL`. Set `CODEX_HOME` to a directory
containing the dedicated `auth.json`, or supply `OPENAI_API_KEY` through the
host environment. Do not put credentials on the command line.

```sh
node benchmarks/stage3a-benchmark-a-real/run_real_benchmark_a.mjs \
  --run-real-codex --out benchmarks/stage3a-benchmark-a-real/evidence.redacted.json
```

The workflow freezes the baseline source, verifier, harness, reference output,
compiler flags and toolchain identity in CAS. An explicit preview/submit drives
each of three bounded rounds. Codex operates in the Runtime debug isolation
boundary and receives the original source and previous candidate. The independent
evaluator compiles both sources with `clang++ -O2 -std=c++17`, independently
checks all 16 cases, and measures five wall-clock samples per successful binary
with the same 512×512 workload. The objective is the ratio of median baseline
milliseconds to median candidate milliseconds. No performance score is issued
when the hard gate fails. A strict improvement in that ratio replaces the
incumbent; ties and failed candidates do not.

Evidence is written only after completion and assertions. It contains mode,
model invocation status, digest/lineage references, round measurements,
incumbent progression and stop reason, not credentials, raw model output,
host paths or raw diagnostic logs. Real mode defaults to
`./evidence.redacted.json` if no output path is supplied. A run can fail (for
example, unavailable credentials, sandbox, model, or no valid candidate);
it must not be represented as successful real evidence. No real model is
called by the automated tests.

## Deterministic acceptance

`--run-fixed` is the separate fixed-trajectory fixture, documented in
[the fixed benchmark](../stage3a-benchmark-a/README.md). Its objective scores
are fixture values rather than timings.


### Linux/macOS host prerequisites

Build the repository first (`pnpm build`). Set `ADF_TEST_CXX` (or `CXX`) and
`ADF_PYTHON` for non-default tools. Candidate evaluation requires a real
Seatbelt (macOS) or Bubblewrap + Landlock (Linux) backend; confirm with `pnpm isolation --require candidate`.
Debug Agent runs additionally require an available real Agent isolation backend.
No model service is invoked without explicit real-mode selection.

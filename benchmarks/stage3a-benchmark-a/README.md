# Stage 3A · Benchmark A — fixed public-entrypoint acceptance

Run `pnpm build`, then `pnpm --filter @adf/cli exec vitest run tests/benchmark-a.test.ts`.
The acceptance test launches a separate host process which starts the real
stdio Driver with an owner policy. Four C++ candidates pass through the same
bounded optimization workflow as the real-agent benchmark. C1–C3 preserve
the frozen numerical kernel and are independently compiled and verified;
their scores are explicitly fixed at 1.10, 0.95 and 1.35. C4 contains invalid
C++ and must produce actual compiler diagnostics and no objective score.

The first host and Driver exit. The test removes workspaces and staging,
then starts a separate recovery host and Driver with only dataDir and runId.
The recovery host retrieves the winner, report and frozen verifier inputs
through CAS, recompiles and checks all 16 cases. Finally the HTTP Studio
API and actual incumbent history logic are checked against the persisted run.
No model is invoked in this acceptance.


### Linux/macOS host prerequisites

Build the repository first (`pnpm build`). Set `ADF_TEST_CXX` (or `CXX`) and
`ADF_PYTHON` for non-default tools. Candidate evaluation requires a real
Seatbelt (macOS) or Bubblewrap + Landlock (Linux) backend; confirm with `pnpm isolation --require candidate`.
Debug Agent runs additionally require an available real Agent isolation backend.
No model service is invoked without explicit real-mode selection.

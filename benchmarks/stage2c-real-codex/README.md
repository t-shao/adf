# Stage 2C real Codex acceptance (host-only)

This script is **not** part of `pnpm test`. It makes a real network/model call, so
invoke it explicitly on the macOS host after building. Use a dedicated debug
Codex home containing `auth.json`; do not use production credentials. Only this
explicit authentication file is copied into the isolated attempt. The runtime
refuses execution if OS isolation or explicit credentials are unavailable.

```sh
PATH="/opt/homebrew/bin:$PATH" pnpm build
CODEX_HOME=/path/to/dedicated/debug-codex-home \
  PATH="/opt/homebrew/bin:$PATH" node benchmarks/stage2c-real-codex/verify_real_codex.mjs --run-real-codex --out /path/to/evidence.json
```

The sealed Codex envelope includes Stage 2A's `kernel.cpp` as a prompt asset
and requests raw optimized C++ in the final message. macOS does not support
nesting `sandbox-exec`, so this path does not require shell tools or file edits
from Codex. The independent evaluator materializes the output as
`build/candidate.cpp` and compiles it with
`${ADF_TEST_CXX:-clang++}` and the unchanged `verify_harness.cpp`, then checks all 16
exact numerical-equivalence cases. The script prints redacted JSON evidence
including the complete frozen envelope and digest, observed CLI version, full candidate
reference, evaluation report, trajectory, execution summary and complete ordered
redacted event payloads. Set `ADF_CODEX_EXECUTABLE` to an explicit host executable
path if Codex is not on PATH. The optional `--out <path>` saves the same redacted
JSON for acceptance evidence.
A hard gate failure or incomplete run exits nonzero.


### Linux/macOS host prerequisites

Build the repository first (`pnpm build`). Set `ADF_TEST_CXX` (or `CXX`) and
`ADF_PYTHON` for non-default tools. Candidate evaluation requires a real
Seatbelt (macOS) or Bubblewrap + Landlock (Linux) backend; confirm with `pnpm isolation --require candidate`.
Debug Agent runs additionally require an available real Agent isolation backend.
No model service is invoked without explicit real-mode selection.

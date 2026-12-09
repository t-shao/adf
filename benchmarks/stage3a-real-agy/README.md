# Stage 3A — AGY isolated closure

The explicit host acceptance runs a single `agy@1` generation through
`DriverService`, followed by an independent `shell-evaluator@1` using the
frozen compiler-host harness, `${ADF_TEST_CXX:-clang++} -O2 -std=c++17`, and **16
exact numerical equivalence cases**. The evaluator compiles and executes through
the runtime's candidate sandbox; agent output is never treated as evaluation.

From the repository root on macOS:

```bash
PATH="/opt/homebrew/bin:$PATH" pnpm build
node benchmarks/stage3a-real-agy/verify_real_agy.mjs
node benchmarks/stage3a-real-agy/verify_real_agy.mjs --run-mock
```

The default is an offline **dry preview** (fake version probe, frozen manifest
and envelope only); `--run-mock` additionally submits the fake candidate inside the Debug Seatbelt boundary and
runs the independent verifier. Neither mode calls a model. The mock requires
the same host process supervision and candidate sandbox as other runtime tests.

For the real closure, explicitly provide dedicated AGY credentials (not your
Codex home or the general user home). The adapter stages only `auth.json`,
`oauth_creds.json`, `.gemini/oauth_creds.json`, or
`.gemini/antigravity-cli/{auth,oauth_creds}.json` from a dedicated, canonical
`AGY_HOME` directory; no user settings, plugins, cache or symlinks are copied.
Alternatively supply `GOOGLE_API_KEY` / `GEMINI_API_KEY` if supported by the
installed CLI. Authentication must work with that isolated credential setup;
no fallback to the ambient home is permitted. The optional `ADF_AGY_MODEL`
selects a model explicitly.

```bash
AGY_HOME=/absolute/canonical/private/agy-credentials \
  node benchmarks/stage3a-real-agy/verify_real_agy.mjs \
  --run-real-agy --out benchmarks/stage3a-real-agy/evidence.redacted.json
```

The real invocation uses `${ADF_AGY_EXECUTABLE:-agy}` in Debug mode with
macOS Seatbelt, explicit allowlisting, an isolated home, and a matching
`expectedEnvelopeDigest` after preview. It requires working CLI auth/network and
OS process/sandbox facilities on the host. It fails closed if isolation cannot be established.
The output file contains a narrow allowlist of digests, artifact lineage, version,
status and evaluation evidence, never raw prompts, credentials, stdout, or
host paths. Exit 0 in real mode requires a completed run and all 16 cases passing.
A dry or mock result is not real-agent evidence; do not use it to claim the real
acceptance has passed.


### Linux/macOS host prerequisites

Build the repository first (`pnpm build`). Set `ADF_TEST_CXX` (or `CXX`) and
`ADF_PYTHON` for non-default tools. Candidate evaluation requires a real
Seatbelt (macOS) or Bubblewrap + Landlock (Linux) backend; confirm with `pnpm isolation --require candidate`.
Debug Agent runs additionally require an available real Agent isolation backend.
No model service is invoked without explicit real-mode selection.

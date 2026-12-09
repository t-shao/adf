# Stage 2A Real Compiler Host Boundary Benchmark

Validates the Stage 2A cross-language host boundary with a real Python thin client (`stdlib` only) driving a real `clang++` LLVM IR optimization and detached cross-process verification pipeline over resident stdio JSON-RPC 2.0.

## What It Measures & Verifies

1. **Cold start** (`≤ 500 ms` budget): spawning a fresh `@adf/runtime` stdio Driver until first successful `initialize` response.
2. **Real LLVM IR optimization**: compiles `kernel.cpp` with `${ADF_TEST_CXX:-clang++}` (`-O0 -Xclang -disable-O0-optnone -S -emit-llvm`), optimizes with `-O2 -S -emit-llvm`, and asserts observable IR transformation (`optimizedDigest !== baselineDigest` and `alloca` elimination).
3. **Resident workflow round-trip**: runs an explicit `builtin:router@1` workflow (`run` → `preview(mode:'activation')` → `submit(expectedEnvelopeDigest)` → `inspect`).
4. **Warm resident transport + CAS latency** (`p95 ≤ 15 ms` budget):
   - `miss`: ≥ 100 first-write unique IR payloads (full staging write → `blob.put` → `blob.get` → read & SHA-256 verify).
   - `hit`: ≥ 100 identical-digest cache-hit round-trips reported separately.
   - `clang++` baseline emit, optimization, recompile, and numerical verification times reported separately.
5. **Detached cross-process restart recovery**: terminates the original Python host and Driver, launches `verify_detached.py` with only `<dataDir>` and `optimized_digest`, retrieves the frozen IR via public `blob.get`, compiles with `verify_harness.cpp`, and asserts all 16 exact numerical equivalence cases pass.

## How to Run

```bash
PATH="/opt/homebrew/bin:$PATH" pnpm build
${ADF_PYTHON:-python3} benchmarks/stage2a-compiler-host/host_benchmark.py
```


### Linux/macOS host prerequisites

Build the repository first (`pnpm build`). Set `ADF_TEST_CXX` (or `CXX`) and
`ADF_PYTHON` for non-default tools. Candidate evaluation requires a real
Seatbelt (macOS) or Bubblewrap + Landlock (Linux) backend; confirm with `pnpm isolation --require candidate`.
Debug Agent runs additionally require an available real Agent isolation backend.
No model service is invoked without explicit real-mode selection.

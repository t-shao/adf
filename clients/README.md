# Local ADF thin clients

These synchronous clients speak the existing `adf.rpc/v1` protocol. They do not
implement scheduling, grant execution permissions, or add RPC methods. The
caller supplies an executable and argument list (not a shell command), including
the Driver's data directory and any host-owned policy options.

| Language | Library | Example |
| --- | --- | --- |
| Python 3 | `python/adf_client.py` (stdlib only) | `python/example.py` |
| C++17 (macOS/Linux) | `cpp/adf_client.hpp`, `adf_client.cpp`, `json.hpp`, `json.cpp` (POSIX + CommonCrypto / libcrypto) | `cpp/example.cpp` |
| Rust (macOS/Linux) | `rust/src/lib.rs` (std + CommonCrypto / libcrypto, zero external crates) | `rust/examples/inspect.rs` |

All expose `open`, `call`, `blob_put_bytes`, `blob_put_file`,
`blob_get_bytes`, `blob_get_file`, `read_events`, `resolve_spill` and
`close` using language-appropriate types. Calls return parsed JSON and preserve
the complete structured RPC error rather than flattening it into a string.
The clients are serial, one in-flight request per connection, and do not
automatically retry mutations. Reconnect and resend the original parameters with
the original `idempotencyKey` when a reply is lost.

Blob APIs select inline transport where it fits, otherwise use the negotiated
Driver data directory's `staging/` directory, without deleting the caller's
original file. Downloads are verified before being delivered or written to the
requested destination. These are memory-based convenience APIs, not streaming
large-file APIs; C++ and Rust use one-shot platform SHA-256 (same 32-bit maximum input
length on both platforms). The client and local Driver need access to the same staging directory.
Treat a malformed or truncated response as a broken connection and reconnect.

`read_events` returns a complete decoded page; there is no hidden mutable
event cursor. Persist `nextCursor` only after the application has consumed the
page successfully. Both top-level spills and event placeholders are verified
and resolved before returning it.

## Build and run the shared conformance matrix

From the repository root on macOS or a capable Linux host (Linux requires a C++17
compiler and OpenSSL development headers / libcrypto; Rust requires a stable
Cargo toolchain with lockfile v4 support):

```sh
pnpm build
pnpm isolation --require candidate
python3 clients/python/test_conformance.py
make -C clients/cpp all test
cargo test --offline --manifest-path clients/rust/Cargo.toml
```

`CXX`, `ADF_PYTHON` and `ADF_NODE` select owner-installed tools. On a
restricted Linux host, run the explicitly partial portable profile:

```sh
ADF_TEST_PROFILE=portable python3 clients/python/test_conformance.py
ADF_TEST_PROFILE=portable make -C clients/cpp all test
cargo test --offline --manifest-path clients/rust/Cargo.toml -- --skip c4_control_flow
```

C4 requires the actual Driver's Candidate isolation (Seatbelt on macOS,
rootless Bubblewrap + Landlock ABI >= 3 on Linux). The full suite now preflights this capability;
unsupported is not a C4 pass. The matrix also requires permission to bind a
private Unix socket and run local process supervision. It uses isolated
temporary data directories, no model providers, and deterministic builtin/shell fixtures.

Each language executes the same four cases, C1–C4, via a native test adapter
driven by `conformance/matrix.py`. All production RPC, encoding, staging,
verification, error handling and cursor handling run inside the client being
tested. The shared Python controller contains only assertions, deterministic
workflow fixtures and adapter dispatch. It does not implement the clients.
The protocol's eight portable NDJSON vectors are covered across C1 and C4
(the staging fixture path is relocated to the real temporary data directory).

The test-only `stdio_fault.py` relay forwards to a real `adf serve-stdio`.
It drops successful run/fork replies after reading them, mutates selected
responses to exercise client rejection, and wraps a real events page in a
CAS spill. The current server's events page planner budgets the final page in
advance, so it does not naturally emit a whole-page spill; the relay stores the
real page using actual `blob.put` and delivers the permitted spill shape to
test compatibility. Real whole-response inspect spills and native per-event
spills are tested without the relay. No simulated Driver replaces the actual
public entry point.

## Examples

```sh
python3 clients/python/example.py node packages/cli/dist/bin.js serve-stdio --data-dir /tmp/adf-python-example
clients/cpp/build/example node packages/cli/dist/bin.js serve-stdio --data-dir /tmp/adf-cpp-example
cargo run --manifest-path clients/rust/Cargo.toml --example inspect -- node packages/cli/dist/bin.js serve-stdio --data-dir /tmp/adf-rust-example
```

This delivers the Section 2.2 client interoperability gate, not the final V1
contract freeze (which requires the remaining Stage 3 acceptance gates).

# ADF Python thin client

[`python/adf_client.py`](python/adf_client.py) is a synchronous Python 3 client
for `adf.rpc/v1` and uses only the standard library. The caller supplies the
Driver executable and its argument list, including the data directory and any
host-owned policy options.

The C++17 and Rust thin clients were removed from `main`. Their implementations
remain in Git history.

## API behavior

The client exposes `open`, `call`, `blob_put_bytes`, `blob_put_file`,
`blob_get_bytes`, `blob_get_file`, `read_events`, `resolve_spill`, and `close`.
Calls return parsed JSON and preserve structured RPC errors. The client allows
one in-flight request per connection. If a mutation reply is lost, reconnect and
resend the original parameters with the original `idempotencyKey`. Reconnect
after a malformed or truncated response.

Blob uploads use inline transport where it fits and otherwise use the Driver
data directory's `staging/` directory. The client and Driver need access to that
same directory. The blob APIs work in memory and verify downloads before
returning bytes or writing the destination file.

`read_events` returns a decoded page after verifying and resolving whole-page
and per-event spills. Persist the returned `nextCursor` after the application
has consumed the page successfully.

## Example

From the repository root:

```sh
pnpm build
pnpm build:archive
python3 clients/python/example.py node packages/cli/dist-archive/legacy-bin.js serve-stdio --data-dir /tmp/adf-python-example
```

## Conformance suite

Run the full C1–C4 matrix from the repository root on a capable macOS or Linux
host after building the native package plus the archive (`pnpm build && pnpm build:archive`):

```sh
python3 clients/python/test_conformance.py
```

C4 exercises control flow and requires real Candidate isolation: Seatbelt on
macOS or rootless Bubblewrap with Landlock ABI ≥ 3 on Linux. The suite checks
this capability before running C4. The portable profile runs C1–C3 (handshake
and framing, CAS and spill recovery, and idempotent retries after lost replies):

```sh
ADF_TEST_PROFILE=portable python3 clients/python/test_conformance.py
```

[`conformance/matrix.py`](conformance/matrix.py) drives the Python client against
the archived Driver entry. It uses temporary data directories and
deterministic workflows without model providers. The test-only
[`conformance/stdio_fault.py`](conformance/stdio_fault.py) relay drops committed
run and fork replies, mutates selected responses, and delivers a real events
page as a CAS spill to exercise client recovery.

### Local native owner (default)

The same Python standard-library client can use a private native stdio
owner. Start `adf serve-stdio --registry profiles.json --data-dir DIR`. The owner supplies the profile map, with
`{"triage":{"config":"triage.yaml","policy":"owner-policy.json"}}` for
example. Clients send only profile names and operation data, never config
paths, shell commands, uploaded graph modules or policy. Verify
`initialize.capabilities.nativeWorkflow == "adf.native/v1"` before calling
these methods:

- `native.submit`: `profile`, `idempotencyKey`.
- `native.status` / `native.resume`: `runId`.
- `native.decide`: `runId`, `approval`, `outcome`, `idempotencyKey`.
- `native.artifact`: `runId`, `digest`; bounded inline data for a published output.

This is a single-owner local subprocess, not a remote or multi-user service.
The existing legacy matrix and client are unchanged. The native conformance
case drops a committed submit and approval reply, reconnects with the old
keys, and verifies one run, four supervised attempts and the artifact digest.
Native event cursors and the legacy Inspector are not supported here.

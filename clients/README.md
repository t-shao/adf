# ADF Python thin client

The standard-library client runs against the native ADF owner. Historical
Driver protocol tests (C1–C4) run from the [pinned archive](../docs/engineering/legacy-archive.md).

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
The native conformance
case drops a committed submit and approval reply, reconnects with the old
keys, and verifies one run, four supervised attempts and the artifact digest.
Native event cursors and the legacy Inspector are not supported here.

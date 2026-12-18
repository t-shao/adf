# ADF Python thin client

The standard-library client runs against the ADF Workflow Host. Historical
Driver protocol tests (C1–C4) run from the [pinned archive](../docs/engineering/legacy-archive.md).

### Local workflow host (default)

Start `adf serve-stdio --registry profiles.json --data-dir DIR`. The owner supplies the profile map, with
`{"triage":{"config":"triage.yaml","policy":"owner-policy.json"}}` for
example. Clients send only profile names and operation data, never config
paths, shell commands, uploaded graph modules or policy. The handshake uses `adf.rpc/v1` framing, client information and an optional
frame limit. It does not negotiate an IR version. The Python client checks
`initialize.capabilities.workflow == "adf.workflow/v1"` before calling these methods:

- `workflow.submit`: `profile`, `idempotencyKey`.
- `workflow.status` / `workflow.resume`: `runId`.
- `workflow.decide`: `runId`, `approval`, `outcome`, `idempotencyKey`.
- `workflow.artifact`: `runId`, `digest`; bounded inline data for a published output.

For agent tasks the host adds `"runners":{"codex":{"executable":"/absolute/path/to/codex"}}`
to the profile. Check `approval.value.kind == "agent_execution"` and inspect
`approval.value.runner` (ID and version) together with the requested task before deciding.

This is a single-owner local subprocess, not a remote or multi-user service.
The conformance test drops a committed submit and approval reply, reconnects with the old
keys, and verifies one run, four supervised attempts and the artifact digest.
Event cursors and the legacy Inspector are not supported here.

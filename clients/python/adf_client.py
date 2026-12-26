"""Synchronous, standard-library-only client for adf.rpc/v1."""
import base64
from dataclasses import dataclass
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path

DEFAULT_FRAME = 4 * 1024 * 1024


class RpcError(Exception):
    def __init__(self, error):
        self.code = error["code"]
        self.message = error["message"]
        self.data = error["data"]
        super().__init__(self.message)


def encode_frame(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":"),
                       allow_nan=False) + "\n").encode("utf-8")


def verify_blob(content, digest, byte_length):
    if len(content) != byte_length or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError("CAS integrity verification failed")


@dataclass(frozen=True)
class View:
    """Declarative result view. Field paths are data and never executable."""
    title: str
    group_by: tuple = ()
    compare_by: str = None
    columns: tuple = ("outcome", "score", "usage.rounds", "updated")
    filters: dict = None
    sort: dict = None
    chart: dict = None
    best_per_task: bool = None

    def as_dict(self):
        view = {"version": "adf.view/v1", "title": self.title,
                "groupBy": list(self.group_by), "columns": list(self.columns)}
        for key, value in (("compareBy", self.compare_by), ("filters", self.filters),
                           ("sort", self.sort), ("chart", self.chart),
                           ("bestPerTask", self.best_per_task)):
            if value is not None:
                view[key] = value
        return view


class Client:
    """One connection, one in-flight call; not thread-safe."""

    @classmethod
    def open(cls, driver_command, client_info, max_frame_bytes=DEFAULT_FRAME):
        client = cls(driver_command)
        try:
            client.initialize(client_info, max_frame_bytes)
            return client
        except BaseException:
            client.close()
            raise

    connect = open

    @classmethod
    def local(cls, *, workspace, registry=None, executable="adf",
              max_frame_bytes=DEFAULT_FRAME, allow_cancel=False):
        """Connect to an owner registry in a dedicated child process."""
        command = list(executable) if isinstance(executable, (tuple, list)) else [executable]
        registry = Path(registry) if registry is not None else Path(workspace).parent / "registry.json"
        command.extend(["serve-stdio", "--registry", str(registry), "--data-dir", str(workspace)])
        if allow_cancel:
            command.append("--allow-cancel")
        return cls.open(command, {"name": "adf-python", "version": "1", "language": "python"},
                        max_frame_bytes)

    def _require(self, feature, version):
        if (self.initialized or {}).get("capabilities", {}).get(feature) != version:
            raise ValueError(f"Driver does not support {version}")

    def run(self, *, profile, idempotency_key, inputs=None, metadata=None, budget=None):
        """Run one registered workflow until completion or a necessary intervention."""
        request = {"profile": profile, "idempotencyKey": idempotency_key}
        for key, value in (("inputs", inputs), ("metadata", metadata), ("budget", budget)):
            if value is not None:
                self._require("tasks", "adf.task/v1")
                request[key] = value
        return self.call("workflow.submit", request)

    def save_view(self, view):
        self._require("views", "adf.view/v1")
        return self.call("workflow.save_view", {"view": view.as_dict()})

    def views(self):
        self._require("views", "adf.view/v1")
        return self.call("workflow.views", {})["views"]

    def query(self, view=None, *, offset=0, limit=100):
        self._require("views", "adf.view/v1")
        params = {"offset": offset, "limit": limit}
        if view is not None:
            params["view"] = view.as_dict() if isinstance(view, View) else view
        return self.call("workflow.query", params)

    def analyze(self, view, *, pair=None):
        """Compare first attempts in a saved view or View. Pair is [baseline, proposed]."""
        self._require("analysis", "adf.analysis/v1")
        params = {"view": view.as_dict() if isinstance(view, View) else view}
        if pair is not None:
            params["pair"] = pair
        return self.call("workflow.analyze", params)

    def locate(self, idempotency_key):
        return self.call("workflow.locate", {"idempotencyKey": idempotency_key})

    def status(self, run_id):
        return self.call("workflow.status", {"runId": run_id})

    def cancel(self, run_id):
        self._require("cancellation", "adf.cancellation/v1")
        return self.call("workflow.cancel", {"runId": run_id})

    def resume(self, run_id):
        return self.call("workflow.resume", {"runId": run_id})

    def suggest(self, run_id, text, *, idempotency_key, role=None):
        self._require("guidance", "adf.guidance/v1")
        params = {"runId": run_id, "idempotencyKey": idempotency_key, "text": text}
        if role is not None:
            params["role"] = role
        return self.call("workflow.suggest", params)

    def decide(self, run_id, *, approval, outcome, idempotency_key):
        return self.call("workflow.decide", {"runId": run_id, "approval": approval,
                                            "outcome": outcome, "idempotencyKey": idempotency_key})

    def fork(self, run_id, *, round, mode, idempotency_key, budget=None, guidance=None):
        """Start an independent exploration from a verified historical point."""
        self._require("exploration", "adf.exploration/v1")
        request = {"runId": run_id, "round": round, "mode": mode,
                   "idempotencyKey": idempotency_key}
        if budget is not None:
            request["budget"] = budget
        if guidance is not None:
            request["guidance"] = guidance
        return self.call("workflow.fork", request)

    def rounds(self, run_id):
        self._require("rounds", "adf.rounds/v1")
        return self.call("workflow.rounds", {"runId": run_id})

    def artifact(self, run_id, digest):
        result = self.call("workflow.artifact", {"runId": run_id, "digest": digest})
        content = base64.b64decode(result["contentBase64"], validate=True)
        verify_blob(content, digest, result["byteLength"])
        return content

    def __init__(self, driver_command):
        self.process = subprocess.Popen(driver_command, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE)
        self.sequence = 0
        self.max_frame_bytes = DEFAULT_FRAME
        self.initialized = None

    def initialize(self, client_info, max_frame_bytes=DEFAULT_FRAME):
        result = self.call("initialize", {
            "protocolVersion": "adf.rpc/v1",
            "clientInfo": client_info, "maxFrameBytes": max_frame_bytes,
        })
        if (result["protocolVersion"] != "adf.rpc/v1"
                or result.get("capabilities", {}).get("workflow") != "adf.workflow/v1"
                or not 512 <= result["maxFrameBytes"] <= min(max_frame_bytes, DEFAULT_FRAME)):
            raise ValueError("Incompatible initialization response")
        self.max_frame_bytes = result["maxFrameBytes"]
        self.initialized = result
        self.staging = Path(result["dataDir"]) / "staging"
        return result

    def send(self, data):
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def receive(self):
        line = self.process.stdout.readline(self.max_frame_bytes + 1)
        if not line or len(line) > self.max_frame_bytes or not line.endswith(b"\n"):
            raise ValueError("Missing, truncated or oversized response frame")
        return json.loads(line.decode("utf-8"))

    def call_raw(self, method, params):
        self.sequence += 1
        frame = encode_frame({"jsonrpc": "2.0", "id": self.sequence,
                              "method": method, "params": params})
        if len(frame) > self.max_frame_bytes:
            raise ValueError("frame_too_large")
        self.send(frame)
        result = self.receive()
        if result["jsonrpc"] != "2.0" or result["id"] != self.sequence:
            raise ValueError("Unexpected RPC response")
        if ("error" in result) == ("result" in result):
            raise ValueError("Invalid RPC response envelope")
        if "error" in result:
            raise RpcError(result["error"])
        return result["result"]

    def call(self, method, params=None):
        return self.resolve_spill(self.call_raw(method, {} if params is None else params))

    def blob_put_bytes(self, content, expected_digest=None, *, staged=False):
        digest = hashlib.sha256(content).hexdigest()
        if expected_digest is not None and expected_digest != digest:
            raise ValueError("Unexpected input digest")
        params = {"contentBase64": base64.b64encode(content).decode(),
                  "expectedDigest": digest}
        request = {"jsonrpc": "2.0", "id": self.sequence + 1,
                   "method": "blob.put", "params": params}
        if staged or len(content) > 1024 * 1024 or len(encode_frame(request)) > self.max_frame_bytes:
            with tempfile.NamedTemporaryFile(dir=self.staging) as temporary:
                temporary.write(content)
                temporary.flush()
                result = self.call_raw("blob.put", {"sourcePath": temporary.name,
                                                    "expectedDigest": digest})
        else:
            result = self.call_raw("blob.put", params)
        if result["digest"] != digest or result["byteLength"] != len(content):
            raise ValueError("Unexpected blob.put result")
        return result

    def blob_put_file(self, path, expected_digest=None):
        return self.blob_put_bytes(Path(path).read_bytes(), expected_digest, staged=True)

    def blob_get_bytes(self, digest, inline_base64=True):
        result = self.call_raw("blob.get", {"digest": digest, "inlineBase64": inline_base64})
        if "stagedPath" in result:
            path = Path(result["stagedPath"])
            if path.parent != self.staging or path.is_symlink():
                raise ValueError("Invalid staging path")
            try:
                content = path.read_bytes()
            finally:
                path.unlink()
        else:
            content = base64.b64decode(result["contentBase64"], validate=True)
        if result["digest"] != digest:
            raise ValueError("Unexpected blob.get digest")
        verify_blob(content, digest, result["byteLength"])
        return content

    def blob_get_file(self, digest, path):
        Path(path).write_bytes(self.blob_get_bytes(digest, False))

    def resolve_spill(self, result):
        if isinstance(result, dict) and result.get("oversized") is True:
            content = self.blob_get_bytes(result["blobDigest"], False)
            verify_blob(content, result["blobDigest"], result["byteLength"])
            resolved = json.loads(content.decode("utf-8"))
            for key in ("eventSeq", "kind"):
                if key in result and resolved[key] != result[key]:
                    raise ValueError("Spill event identity mismatch")
            return resolved
        return result

    def read_events(self, run_id, after_event_seq, **options):
        page = self.call("events", {"runId": run_id, "afterEventSeq": after_event_seq, **options})
        events = [self.resolve_spill(event) for event in page["events"]]
        cursor = after_event_seq
        for event in events:
            cursor += 1
            if event["eventSeq"] != cursor or event.get("runId", run_id) != run_id:
                raise ValueError("Event stream discontinuity")
        if page["nextCursor"] != cursor:
            raise ValueError("Invalid nextCursor")
        return {**page, "events": events}

    def close(self):
        if not self.process.stdin.closed:
            self.process.stdin.close()
        self.process.stdout.close()
        self.process.wait()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

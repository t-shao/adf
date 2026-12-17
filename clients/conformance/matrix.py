"""One C1–C4 matrix. All RPC and CAS operations go through the selected native client."""
import argparse
import base64
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from fixture import (MANIFEST, VERIFIER, canonical, controlled_workflow, experiment,
                     policy, run_params, sha256, simple_workflow)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
VECTORS = {item["name"]: item for item in json.loads(
    (ROOT / "packages/protocol/fixtures/ndjson-vectors.json").read_text())["vectors"]}


def b64(content):
    return base64.b64encode(content).decode()


def frame(value):
    return canonical(value).encode() + b"\n"


def request(method, params, rpc_id=91):
    return {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params}


class Host:
    def __init__(self, adapter, language, directory):
        self.process = subprocess.Popen(adapter, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.language = language
        self.directory = directory
        self.info = {"name": "conformance", "version": "1", "language": language}
        self.data = directory / "data"
        self.policy = directory / "policy.json"
        self.policy.write_text(canonical(policy(controlled_workflow(10), controlled_workflow(13))))

    def operation(self, op, **params):
        self.process.stdin.write(frame({"op": op, **params}))
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f"{self.language} adapter exited")
        return json.loads(line)

    def result(self, op, **params):
        response = self.operation(op, **params)
        if "result" not in response:
            raise AssertionError(f"{op}: {response}")
        return response["result"]

    def command(self, fault=None):
        driver = [os.environ.get("ADF_NODE", "node"), str(ROOT / "packages/cli/dist-archive/legacy-bin.js"),
                  "serve-stdio", "--data-dir", str(self.data), "--policy", str(self.policy)]
        return [sys.executable, str(HERE / "stdio_fault.py"), fault, *driver] if fault else driver

    def open(self, limit=4 * 1024 * 1024, fault=None):
        return self.result("open", command=self.command(fault), info=self.info, maxFrameBytes=limit)

    def wire(self, *chunks, reads=1):
        return self.result("wire", chunks=[b64(chunk) for chunk in chunks], reads=reads)

    def call(self, method, **params):
        return self.result("call", method=method, params=params)

    def raw(self, method, **params):
        return self.result("raw", method=method, params=params)

    def error(self, method, **params):
        return self.operation("call", method=method, params=params)["error"]

    def put(self, content, staged=False):
        result = self.result("put", bytes=b64(content), staged=staged)
        assert result == {"digest": sha256(content), "byteLength": len(content)}, result
        return result["digest"]

    def get(self, digest, inline=True):
        return base64.b64decode(self.result("get", digest=digest, inline=inline))

    def events(self, run_id, cursor=0, **options):
        return self.result("events", runId=run_id, cursor=cursor, options=options)

    def close(self):
        self.result("close")

    def destroy(self):
        self.process.stdin.close()
        status = self.process.wait(timeout=30)
        self.process.stdout.close()
        if status:
            raise RuntimeError(f"Adapter exited {status}")


class Matrix(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="adf-client-")
        self.addCleanup(self.directory.cleanup)
        self.host = Host(ARGS.adapter, ARGS.language, Path(self.directory.name).resolve())
        self.addCleanup(self.host.destroy)

    def assert_error(self, response, code, data_code=None):
        self.assertEqual(response["code"], code)
        self.assertIsInstance(response["message"], str)
        if data_code:
            self.assertEqual(response["data"]["code"], data_code)

    def test_C1(self):
        host = self.host
        bad_version = host.operation("open", command=host.command("bad-version"), info=host.info,
                                     maxFrameBytes=1024)
        self.assertIn("localError", bad_version)
        host.result("spawn", command=host.command())
        for name in ("not_initialized", "incompatible_version"):
            vector = VECTORS[name]
            response, = host.wire(frame(vector["request"]))
            self.assert_error(response["error"], vector["errorCode"])
        initialized = host.result("initialize", info=host.info, maxFrameBytes=1024)
        self.assertEqual(initialized["protocolVersion"], "adf.rpc/v1")
        self.assertEqual(initialized["maxFrameBytes"], 1024)
        self.assertEqual(set(initialized), set(VECTORS["initialize"]["resultFields"]))
        # The exact byte limit includes newline, and the character is split mid-codepoint.
        valid = frame(request("inspect", {"padding": "你好🌍"}))
        valid = valid[:-1] + b" " * (1024 - len(valid)) + b"\n"
        split = valid.index("你".encode()) + 1
        replies = host.wire(valid[:split], valid[split:] + frame(request("inspect", {}, 92)), reads=2)
        self.assertEqual([item["id"] for item in replies], [91, 92])
        self.assertEqual([item["result"] for item in replies], [{"runs": []}, {"runs": []}])
        content = b"must-not-be-published"
        oversized = frame(request("blob.put", {"contentBase64": b64(content), "padding": "界" * 400}))
        self.assertGreater(len(oversized), 1024)
        self.assertLess(len(oversized.decode()), 1024)
        local = host.operation("call", method="inspect", params={"padding": "界" * 400})
        self.assertIn("frame_too_large", local["localError"])
        replies = host.wire(oversized[:600], oversized[600:] + frame(request("inspect", {}, 93)), reads=2)
        self.assert_error(replies[0]["error"], -32600, "frame_too_large")
        self.assertEqual(replies[1]["result"], {"runs": []})
        self.assert_error(host.error("blob.get", digest=sha256(content)), -32030, "blob_not_found")
        vector = VECTORS["oversized_frame"]
        oversized = (vector["repeatByte"] * vector["repeatCount"] + vector["terminator"]).encode()
        replies = host.wire(oversized, frame(request("inspect", {}, 94)), reads=2)
        self.assert_error(replies[0]["error"], vector["errorCode"], vector["dataCode"])
        self.assertEqual(replies[1]["id"], 94)
        vector = VECTORS["notification_mutation"]
        response, = host.wire(frame(vector["request"]))
        self.assert_error(response["error"], vector["errorCode"])
        vector = VECTORS["blob_staging"]
        source = host.data / "staging" / "input.ll"
        source.write_bytes(b"abc")
        try:
            actual = host.raw("blob.put", sourcePath=str(source))
            self.assertEqual(actual, vector["result"])
        finally:
            source.unlink()
        vector = VECTORS["event_cursor_spill"]
        payload = vector["spillPayload"]
        content = (payload["prefix"] + payload["repeatByte"] * payload["repeatCount"] + payload["suffix"]).encode()
        spill = vector["result"]["events"][0]
        host.result("verify", bytes=b64(content), digest=spill["blobDigest"], length=spill["byteLength"])
        self.assertEqual(host.put(content), spill["blobDigest"])
        self.assertEqual(host.result("resolve", value=spill), json.loads(content))
        host.close()
        host.open(1024, fault="boundary-response")
        self.assertEqual(host.call("inspect"), {"runs": []})
        host.close()
        for fault in ("oversized-response", "invalid-utf8"):
            host.open(1024, fault=fault)
            self.assertIn("localError", host.operation("call", method="inspect", params={}))
            host.close()

    def test_C2(self):
        host = self.host
        host.open()
        small = b"\0abc\xff" + "你好🌍".encode()
        small_digest = host.put(small)
        self.assertEqual(host.get(small_digest), small)
        self.assertIn("contentBase64", host.raw("blob.get", digest=small_digest, inlineBase64=True))
        large = bytes(range(256)) * 5000
        source = host.directory / "source.bin"
        destination = host.directory / "destination.bin"
        source.write_bytes(large)
        result = host.result("putFile", path=str(source))
        self.assertEqual(result, {"digest": sha256(large), "byteLength": len(large)})
        host.result("getFile", digest=result["digest"], path=str(destination))
        self.assertEqual(destination.read_bytes(), large)
        self.assertEqual(host.get(result["digest"]), large)
        self.assertEqual(list((host.data / "staging").iterdir()), [])
        params = run_params("events", simple_workflow(), sample="你好" * 2000)
        host.call("run", **params)
        host.close()
        host.open(1024)
        raw = host.raw("inspect", runId="events")
        self.assertTrue(raw["oversized"])
        self.assertEqual(host.call("inspect", runId="events")["run"]["runId"], "events")
        raw_page = host.raw("events", runId="events", afterEventSeq=0, maxBytes=1024)
        spill = raw_page["events"][0]
        self.assertTrue(spill["oversized"])
        first = host.events("events", maxBytes=1024)
        self.assertEqual(first["events"][0]["baseline"]["parameters"]["sample"], params["parameters"]["sample"])
        invalid = {**spill, "byteLength": spill["byteLength"] + 1}
        self.assertIn("localError", host.operation("resolve", value=invalid))
        wrong_digest = {**spill, "blobDigest": small_digest}
        self.assertIn("localError", host.operation("resolve", value=wrong_digest))
        self.assertEqual(list((host.data / "staging").iterdir()), [])
        cursor = first["nextCursor"]
        received = list(first["events"])
        host.close()
        host.open(1024)
        while True:
            page = host.events("events", cursor, maxBytes=1024)
            received.extend(page["events"])
            cursor = page["nextCursor"]
            if not page["hasMore"]:
                break
        self.assertEqual([event["eventSeq"] for event in received], list(range(1, cursor + 1)))
        self.assertEqual(cursor, page["headEventSeq"])
        host.close()
        # Current eventsPage budgets before responding, so native whole-page spill
        # cannot occur. Force the permitted wire shape through a real-CAS relay.
        host.open(fault="page")
        wrapped = host.events("events", 0)
        self.assertEqual(wrapped["events"], received)
        self.assertEqual(wrapped["nextCursor"], cursor)
        self.assertEqual(list((host.data / "staging").iterdir()), [])
        host.close()
        host.open(1024, fault="page")
        nested = host.events("events", 0, maxBytes=1024)
        self.assertEqual(nested, first)
        self.assertEqual(list((host.data / "staging").iterdir()), [])
        host.close()
        host.open(fault="corrupt-staged")
        corrupted = host.operation("get", digest=small_digest, inline=False)
        self.assertIn("integrity", corrupted["localError"])
        self.assertEqual(list((host.data / "staging").iterdir()), [])
        host.close()

    def prepare_controlled(self):
        host = self.host
        for content in (VERIFIER, b"[]", MANIFEST):
            host.put(content)
        baseline = controlled_workflow(10)
        host.call("run", **run_params("source", baseline))
        state = host.call("inspect", runId="source")
        checkpoint = next(item for item in state["checkpoints"].values()
                          if item["completedNodeId"] == "pre")
        spec = host.put(canonical(experiment(checkpoint)).encode())
        return checkpoint, spec

    def fork_params(self, name, checkpoint, spec, score):
        return {"newRunId": name, "sourceRunId": "source",
                "checkpointId": checkpoint["checkpointId"], "draftBundle": controlled_workflow(score),
                "experimentSpecDigest": spec, "idempotencyKey": name}

    def test_C3(self):
        host = self.host
        host.open(fault="drop-run")
        params = run_params("lost-run", simple_workflow())
        self.assertIn("localError", host.operation("call", method="run", params=params))
        host.close()
        host.open()
        before = host.call("inspect", runId="lost-run")
        retry = host.call("run", **params)
        self.assertEqual(retry["runId"], "lost-run")
        self.assertEqual(host.call("inspect", runId="lost-run"), before)
        self.assert_error(host.error("run", **{**params, "parameters": {"changed": True}}),
                          -32010, "idempotency_conflict")
        checkpoint, spec = self.prepare_controlled()
        fork_params = self.fork_params("lost-fork", checkpoint, spec, 10)
        host.close()
        host.open(fault="drop-fork")
        self.assertIn("localError", host.operation("call", method="fork", params=fork_params))
        host.close()
        host.open()
        before = host.call("inspect", runId="lost-fork")
        retry = host.call("fork", **fork_params)
        self.assertEqual(retry["runId"], "lost-fork")
        self.assertEqual(host.call("inspect", runId="lost-fork"), before)
        self.assert_error(host.error("fork", **{**fork_params, "newRunId": "different"}),
                          -32010, "idempotency_conflict")
        self.assertEqual(sorted(item["runId"] for item in host.call("inspect")["runs"]),
                         ["lost-fork", "lost-run", "source"])
        host.close()

    def submit(self, run_id, key):
        host = self.host
        state = host.call("inspect", runId=run_id)
        activation = next(item["activationId"] for item in state["waitingReasons"]
                          if item["code"] == "awaiting_submit")
        preview = host.call("preview", mode="activation", runId=run_id, targetActivationId=activation)
        self.assertEqual(preview["status"], "compiled")
        host.call("submit", runId=run_id, actorId="host", idempotencyKey=key,
                  targetActivationId=activation, expectedEnvelopeDigest=preview["envelopeDigest"])
        for _ in range(200):
            state = host.call("inspect", runId=run_id)
            if state["run"]["status"] == "completed" or any(
                    item["code"] == "awaiting_submit" and item["activationId"] != activation
                    for item in state["waitingReasons"]):
                return state
            if state["run"]["status"] == "failed":
                self.fail(str(state))
            time.sleep(0.05)
        self.fail(f"{run_id} did not reach a stable state")

    def test_C4(self):
        if os.environ.get("ADF_TEST_PROFILE") == "portable":
            self.skipTest("Portable profile: C4 requires a real candidate isolation backend")
        probe = subprocess.run(
            [os.environ.get("ADF_NODE", "node"), str(ROOT / "scripts/check-isolation.mjs"),
             "--require", "candidate"],
            capture_output=True, text=True,
        )
        self.assertEqual(probe.returncode, 0, probe.stdout + probe.stderr)
        host = self.host
        host.open()
        host.call("run", **run_params("run", simple_workflow()))
        self.assertGreater(len(host.events("run")["events"]), 0)
        state = self.submit("run", "existing-key")
        self.assertEqual(state["run"]["status"], "completed")
        vector = VECTORS["idempotency_conflict"]
        response, = host.wire(frame(vector["request"]))
        self.assert_error(response["error"], vector["errorCode"], "idempotency_conflict")
        checkpoint, spec = self.prepare_controlled()
        rejected = host.error("fork", **{**self.fork_params("bad-prefix", checkpoint, spec, 10),
                                       "draftBundle": simple_workflow()})
        self.assert_error(rejected, -32020, "fork_rejected")
        self.assertIsInstance(rejected["data"]["diagnostics"], list)
        for name, score in (("baseline", 10), ("proposed", 13)):
            host.call("fork", **self.fork_params(name, checkpoint, spec, score))
            self.submit(name, name + "-1")
            state = self.submit(name, name + "-2")
            self.assertEqual(state["run"]["status"], "completed")
        comparison = host.call("compare", experimentSpecDigest=spec, baselineRunId="baseline",
                               proposedRunId="proposed")
        self.assertTrue(comparison["comparable"], comparison)
        self.assertEqual(comparison["reasons"], [])
        self.assertEqual(comparison["verdict"]["decision"], "accept")
        current = self.submit("source", "source-1")
        iterations = current["trajectory"]["loops"][0]["iterations"]
        old_frame = iterations[0]["frameInstanceId"]
        current_frame = iterations[1]["frameInstanceId"]
        error = host.error("abort_iteration", runId="source", actorId="host",
                           idempotencyKey="stale", expectedIterationFrameId=old_frame)
        self.assert_error(error, -32012, "stale_conflict")
        self.assertEqual(error["data"]["kernelCode"], "stale_iteration")
        self.assertEqual(host.call("inspect", runId="source"), current)
        host.call("abort_iteration", runId="source", actorId="host",
                  idempotencyKey="abort", expectedIterationFrameId=current_frame)
        state = host.call("inspect", runId="source")
        self.assertEqual(state["run"]["status"], "completed")
        final_iterations = state["trajectory"]["loops"][0]["iterations"]
        self.assertEqual([item["status"] for item in final_iterations], ["completed", "aborted"])
        self.assertEqual(final_iterations[0], iterations[0])
        # Abort a non-final round too: the next iteration must open and the Run stay active.
        host.call("run", **run_params("abort-next", controlled_workflow(10, 3)))
        active = host.call("inspect", runId="abort-next")
        frame_id = active["trajectory"]["loops"][0]["iterations"][0]["frameInstanceId"]
        host.call("abort_iteration", runId="abort-next", actorId="host",
                  idempotencyKey="abort-next-1", expectedIterationFrameId=frame_id)
        active = host.call("inspect", runId="abort-next")
        self.assertEqual(active["run"]["status"], "running")
        self.assertEqual([item["status"] for item in active["trajectory"]["loops"][0]["iterations"]],
                         ["aborted", "running"])
        host.call("cancel", runId="abort-next", actorId="host", idempotencyKey="cancel-loop")
        self.assertEqual(host.call("inspect", runId="abort-next")["run"]["status"], "cancelled")
        host.call("run", **run_params("cancel", simple_workflow()))
        host.call("cancel", runId="cancel", actorId="host", idempotencyKey="cancel-command")
        self.assertEqual(host.call("inspect", runId="cancel")["run"]["status"], "cancelled")
        host.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--adapter", nargs="+", required=True)
    parser.add_argument("--adapter-mode", action="store_true")
    parser.add_argument("--language", required=True)
    parser.add_argument("--case", choices=("C1", "C2", "C3", "C4"))
    ARGS = parser.parse_args()
    if ARGS.adapter_mode:
        ARGS.adapter.append("--adapter")
    suite = (unittest.TestSuite([Matrix(f"test_{ARGS.case}")]) if ARGS.case else
             unittest.defaultTestLoader.loadTestsFromTestCase(Matrix))
    print(f"Running shared matrix for {ARGS.language}", flush=True)
    raise SystemExit(not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful())

"""Reproduce the Stage 2A real compiler boundary and its latency gates."""
import hashlib
import json
import math
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from rpc_client import CLANG, HERE, Driver, timed_command

SAMPLES = 100


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical_digest(value):
    return digest(json.dumps(value, sort_keys=True, separators=(",", ":")).encode())


def workflow():
    router = {
        "kind": "exec", "runner": {"id": "builtin:router", "version": 1},
        "config": {"source": {"kind": "parameter", "path": ["optimized"]},
                   "rules": [{"op": "eq", "value": True, "outcome": "pass"}],
                   "defaultOutcome": "reject"},
        "inputs": {"ir": {"kind": "file", "required": True}},
        "outputs": {}, "outcomes": ["pass", "reject"], "activationMode": "explicit",
    }
    graph = {"id": "compiler-host", "version": 1, "inputs": {"ir": {"kind": "file"}},
             "outcomes": {outcome: {"outputs": {"ir": {"kind": "file"}}}
                          for outcome in ["pass", "reject"]},
             "entryNodeId": "route", "nodes": {"route": router},
             "edges": [{"id": outcome, "from": "route", "outcome": outcome,
                        "to": {"kind": "graph_outcome", "outcome": outcome}}
                       for outcome in ["pass", "reject"]]}
    graph_digest = canonical_digest(graph)
    bundle = {"irVersion": "wf.ir/v1", "entry": graph_digest, "graphs": {graph_digest: graph}}
    return dict(bundle, bundleDigest=canonical_digest(bundle))


def put_get(driver, data, sequence, assert_miss=False):
    staging = Path(driver.initialized["dataDir"]) / "staging"
    source = staging / "host-input.ll"
    expected = digest(data)
    cas = staging.parent / "blobs" / "sha256" / expected[:2] / expected
    if assert_miss:
        assert not cas.exists(), f"First write {sequence} unexpectedly already exists"
    started = time.perf_counter()
    source.write_bytes(data)
    stored = driver.call("blob.put", sourcePath=str(source), expectedDigest=expected)
    assert stored == {"digest": expected, "byteLength": len(data)}
    exported = driver.call("blob.get", digest=expected)
    recovered = Path(exported["stagedPath"]).read_bytes()
    assert digest(recovered) == expected and recovered == data
    # Cleanup occurs outside the measured workload, before detached recovery.
    return (time.perf_counter() - started) * 1000


def exercise_workflow(driver, optimized):
    expected = digest(optimized)
    artifact = {"id": "optimized-ir", "version": 1, "digest": expected, "kind": "file",
                "producerAttemptId": None, "parents": []}
    run = driver.call("run", idempotencyKey="run", runId="compiler", bundle=workflow(),
                      runMode="production", parameters={"optimized": True},
                      entryArtifacts={"ir": artifact})
    activation = run["waitingReasons"][0]["activationId"]
    preview = driver.call("preview", mode="activation", runId="compiler",
                          targetActivationId=activation)
    assert preview["status"] == "compiled", preview
    submitted = driver.call("submit", idempotencyKey="submit", actorId="python",
                            runId="compiler", targetActivationId=activation,
                            expectedEnvelopeDigest=preview["envelopeDigest"])
    assert submitted["status"] == "completed", submitted
    inspected = driver.call("inspect", runId="compiler")
    assert inspected["trajectory"]["completedOutcome"] == "pass"
    assert inspected["outputs"]["ir"] == artifact
    assert inspected["trajectory"]["attempts"][0]["envelopeDigest"] == preview["envelopeDigest"]
    put_get(driver, optimized, "workflow-export")


def percentiles(samples):
    ordered = sorted(samples)
    return {"samples": len(samples), "p50_ms": statistics.median(ordered),
            "p95_ms": ordered[math.ceil(len(ordered) * 0.95) - 1]}


def measure(data_dir):
    with tempfile.TemporaryDirectory() as directory:
        baseline = Path(directory) / "baseline.ll"
        optimized = Path(directory) / "optimized.ll"
        baseline_args = [CLANG, "-O0", "-Xclang", "-disable-O0-optnone", "-S", "-emit-llvm",
                         str(HERE / "kernel.cpp"), "-o", str(baseline)]
        optimization_args = [CLANG, "-O2", "-S", "-emit-llvm", str(baseline), "-o", str(optimized)]
        baseline_ms, _ = timed_command(baseline_args)
        optimization_ms, _ = timed_command(optimization_args)
        baseline_data = baseline.read_bytes()
        optimized_data = optimized.read_bytes()
        assert digest(baseline_data) != digest(optimized_data)
        assert baseline_data.count(b"alloca") > optimized_data.count(b"alloca")
        _, version = timed_command([CLANG, "--version"])
        with Driver(data_dir) as driver:
            cold_ms = driver.cold_ms
            assert cold_ms <= 500
            put_get(driver, optimized_data, "original", assert_miss=True)
            exercise_workflow(driver, optimized_data)
            misses = []
            hits = []
            for index in range(SAMPLES):
                variant = f"; benchmark sample {index:04d}\n".encode() + optimized_data
                misses.append(put_get(driver, variant, index, assert_miss=True))
            for index in range(SAMPLES):
                hits.append(put_get(driver, optimized_data, f"hit-{index}"))
            miss_stats = percentiles(misses)
            hit_stats = percentiles(hits)
            for staged_file in (Path(driver.initialized["dataDir"]) / "staging").iterdir():
                staged_file.unlink()
        return {
            "cold_ms": cold_ms, "clang_version": version,
            "baseline_args": baseline_args, "optimization_args": optimization_args,
            "baseline_ms": baseline_ms, "optimization_ms": optimization_ms,
            "baseline_digest": digest(baseline_data), "optimized_digest": digest(optimized_data),
            "baseline_bytes": len(baseline_data), "optimized_bytes": len(optimized_data),
            "baseline_lines": len(baseline_data.splitlines()), "optimized_lines": len(optimized_data.splitlines()),
            "baseline_alloca": baseline_data.count(b"alloca"), "optimized_alloca": optimized_data.count(b"alloca"),
            "miss_ir_bytes": len(variant), "hit_ir_bytes": len(optimized_data),
            "miss": miss_stats, "hit": hit_stats,
        }


def main():
    # The original host is a separate process and exits before detached recovery starts.
    with tempfile.TemporaryDirectory(prefix="adf-stage2a-") as directory:
        worker = subprocess.run([sys.executable, __file__, "--worker", directory],
                                check=True, capture_output=True, text=True)
        report = json.loads(worker.stdout)
        detached = subprocess.run([sys.executable, str(HERE / "verify_detached.py"),
                                   directory, report["optimized_digest"]],
                                  check=True, capture_output=True, text=True)
        report.update(json.loads(detached.stdout))
        print(json.dumps(report, indent=2))
        assert report["miss"]["p95_ms"] <= 15, "First-write p95 exceeds 15 ms"
        assert report["hit"]["p95_ms"] <= 15, "Cache-hit p95 exceeds 15 ms"


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--worker":
        print(json.dumps(measure(Path(sys.argv[2]))))
    else:
        main()

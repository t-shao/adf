"""Independent verifier; fixed scores are fixtures, never measured speedups."""
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time

candidate, tests, expected, result = map(Path, sys.argv[1:5])
flags = sys.argv[5:]
runner = os.environ["ADF_CANDIDATE_RUNNER"]
test_set = json.loads(tests.read_text())
harness = Path("harness.cpp").resolve()
harness.write_text(test_set["harness"])
baseline = Path("baseline.cpp").resolve()
baseline.write_text(test_set["baseline"])
reference = expected.read_text().strip()


def execute(*args):
    completed = subprocess.run([runner, *map(str, args)], capture_output=True, text=True)
    if completed.returncode in (71, 125, 126, 127):
        raise RuntimeError("Candidate isolation unavailable")
    return completed


def compile_source(source, name):
    binary = Path(name).resolve()
    compiled = execute(test_set["compiler"], *flags, source, harness, "-o", binary)
    return binary, compiled


def failure(category, diagnostics):
    path = Path("diagnostics.txt").resolve()
    path.write_text(diagnostics)
    return {"hardGatePassed": False, "metrics": {}, "failureCategory": category,
            "summary": category, "diagnosticsRelativePath": "build/diagnostics.txt"}


def measure(binary):
    started = time.perf_counter()
    completed = execute(binary, "benchmark")
    elapsed_ms = (time.perf_counter() - started) * 1000
    return elapsed_ms, completed


def performance_metrics(baseline_binary, candidate_binary):
    baseline_samples = []
    candidate_samples = []
    for _ in range(5):
        baseline_ms, baseline_result = measure(baseline_binary)
        if baseline_result.returncode:
            raise RuntimeError("Frozen baseline performance workload failed")
        candidate_ms, candidate_result = measure(candidate_binary)
        if candidate_result.returncode or candidate_result.stdout != baseline_result.stdout:
            return None
        baseline_samples.append(baseline_ms)
        candidate_samples.append(candidate_ms)
    baseline_ms = statistics.median(baseline_samples)
    candidate_ms = statistics.median(candidate_samples)
    return {"baselineMs": baseline_ms, "candidateMs": candidate_ms,
            "speedup": baseline_ms / candidate_ms}


def evaluate():
    # Establish that the known frozen baseline builds and runs within the real
    # candidate boundary before interpreting a generated candidate's exit as a
    # compile or correctness failure. A broken host toolchain is infrastructure.
    baseline_binary, compiled = compile_source(baseline, "baseline")
    if compiled.returncode:
        raise RuntimeError("Frozen baseline compilation failed: " + compiled.stderr[:2048])
    verified = execute(baseline_binary)
    if verified.returncode or verified.stdout.strip() != reference:
        raise RuntimeError("Frozen baseline correctness failed")
    binary, compiled = compile_source(candidate, "candidate")
    if compiled.returncode:
        return failure("candidate_compile_error", compiled.stderr)
    verified = execute(binary)
    if verified.returncode or verified.stdout.strip() != reference:
        return failure("correctness_failed", verified.stdout + verified.stderr)
    if test_set["mode"] == "fixed":
        marker = candidate.read_text().splitlines()[0]
        metrics = {"speedup": test_set["scores"][marker]}
    else:
        metrics = performance_metrics(baseline_binary, binary)
        if metrics is None:
            return failure("correctness_failed", "Performance workload checksum mismatch or execution failure")
    metrics["equivalence_cases"] = 16
    return {"hardGatePassed": True, "metrics": metrics}


result.write_text(json.dumps(evaluate()))

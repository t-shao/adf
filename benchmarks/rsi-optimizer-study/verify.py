"""Trusted verifier for the native example. Only run via ADF's standard evaluator."""
import hashlib
import json
import os
from pathlib import Path
import re
import statistics
import subprocess
import sys
import time

SAME_SHAPE = ("boxfilter", "conv1d")
PAIRS = 7
PATTERNS = ("zeros", "255", "sparse", "mixed")
PROBE_AREA = 64


def execute(folder, *args, diagnostic=False):
    # Grant only the current side's subdirectory. Even the two binaries cannot share files.
    env = dict(os.environ, ADF_CANDIDATE_BUILD_DIR=str(folder))
    try:
        proc = subprocess.run([env["ADF_CANDIDATE_RUNNER"], *map(str, args)], cwd=folder, env=env,
                              capture_output=True, timeout=2 if diagnostic else 25)
    except subprocess.TimeoutExpired as timeout:
        if folder.name == "control" and not diagnostic:
            raise RuntimeError("Frozen baseline timed out") from timeout
        raise
    if proc.returncode in (71, 125, 126, 127):
        raise RuntimeError("Candidate isolation unavailable")
    return proc


def build(name, source, tests, case, flags):
    folder = Path(os.environ["ADF_CANDIDATE_BUILD_DIR"]) / name
    folder.mkdir(mode=0o700)
    (folder / ".tmp").mkdir(mode=0o700)
    (folder / "kernel.cpp").write_bytes(source)
    (folder / "harness.cpp").write_text(tests["harness"])
    family = case["family"]
    macros = {"ROWS": case["rows"], "WIDTH": case["width"], "PARAMETER": case["size"],
              "REPEATS": case["repeats"], "IS_PRODUCT": int(family == "matmul"),
              "IS_SAME_SHAPE": int(family in SAME_SHAPE),
              "IS_HISTOGRAM": int(family == "histogram")}
    defines = [f"-D{key}={value}" for key, value in macros.items()]
    compiled = execute(folder, tests["compiler"], *flags, *defines, "kernel.cpp",
                       "harness.cpp", "-o", "bench")
    return folder, compiled


def features(folder, tests, flags):
    # Mark only compiler-observed features. A static instruction does not prove causality.
    assembly = execute(folder, tests["compiler"], *flags, "-S", "kernel.cpp", "-o", "-")
    if assembly.returncode:
        return {}
    instructions = assembly.stdout.decode(errors="replace").lower()
    patterns = {
        "vector-arithmetic": r"^\s*(?:add|mul|mla|sub|umlal2?|uaddw2?|udot)(?:\.\d+[bhsd])?\s+v\d+",
        "widening-multiply": r"^\s*(?:umull2?|umlal2?|udot)(?:\.\d+[bhsd])?\s+v\d+",
        "vector-permute": r"^\s*(?:zip[12]|uzp[12]|ext|tbl)(?:\.\d+[bhsd])?\s+v\d+",
    }
    result = {key: bool(re.search(pattern, instructions, re.M)) for key, pattern in patterns.items()}
    # Look for a local array with room for several banks, without relying on its name or comments.
    ast = execute(folder, tests["compiler"], *flags, "-fsyntax-only", "-Xclang", "-ast-dump",
                  "-Xclang", "-ast-dump-filter", "-Xclang", "kernel", "kernel.cpp")
    if not ast.returncode:
        result["counter-arrays"] = bool(re.search(
            rb"VarDecl[^\n]*'(?:uint32_t|unsigned int)\[(?:[2-9]|[1-9][0-9]+)\]\[\d+\]'",
            ast.stdout))
    return {"adf.strategy." + key: 1 for key, hit in result.items() if hit}


def timed(folder):
    start = time.perf_counter_ns()
    result = execute(folder, folder / "bench", "measure")
    elapsed = (time.perf_counter_ns() - start) / 1_000_000
    return result, elapsed


def checks(case):
    shapes = [(1, 1), (1, 7), (2, 3), (3, 17), (5, 32), (13, 65), (16, 128),
              (29, 257), (47, 511), (case["rows"], case["width"])]
    return [(rows, width, pattern) for rows, width in shapes for pattern in range(len(PATTERNS))]


def check(folder, samples, diagnostic=False):
    args = [f"{rows},{width},{pattern}" for rows, width, pattern in samples]
    return execute(folder, folder / "bench", *args, diagnostic=diagnostic)


def smallest_difference(case, samples, expected, actual):
    """Only fixed-width numeric outputs can supply a trustworthy coordinate."""
    if expected.returncode or actual.returncode or len(expected.stdout) != len(actual.stdout):
        return None
    start = 0
    best = None
    for rows, width, pattern in samples:
        columns = width if case["family"] in SAME_SHAPE else case["size"]
        end = start + 4 * rows * columns
        if end > len(expected.stdout):
            return None
        if expected.stdout[start:end] != actual.stdout[start:end]:
            left = memoryview(expected.stdout)[start:end].cast("I")
            right = memoryview(actual.stdout)[start:end].cast("I")
            pos = next(i for i, value in enumerate(left) if right[i] != value)
            diff = (rows * width, pattern, rows, width, divmod(pos, columns), left[pos], right[pos])
            if best is None or diff < best:
                best = diff
        start = end
    return best if start == len(expected.stdout) else None


def counterexample(case, original, proposed, difference):
    # Probe a bounded grid in one isolated batch. Confirm the chosen witness on its own.
    if not difference:
        return None
    limit = min(PROBE_AREA, difference[0])
    probes = [(rows, width, pattern) for rows in range(1, limit + 1)
              for width in range(1, limit // rows + 1) for pattern in range(len(PATTERNS))]

    def replay(samples):
        return smallest_difference(case, samples, check(original, samples, diagnostic=True),
                                   check(proposed, samples, diagnostic=True))

    try:
        smaller = replay(probes)
        if smaller:
            difference = min(smaller, difference)
        _, pattern, rows, width, (row, col), expected, observed = difference
        if replay([(rows, width, pattern)]) != difference:
            return None
    except subprocess.TimeoutExpired:
        return None
    return (f"{case['family']} size={case['size']} rows={rows} width={width} "
            f"pattern={PATTERNS[pattern]} output[{row},{col}] expected={expected} observed={observed}")


def execution_failure(result):
    # The harness reserves 1 for an explicit check failure. Signals can arrive
    # directly from subprocess or as 128 + signal from the candidate runner.
    if result.returncode not in (0, 1):
        report, detail = reject("other", f"execution_aborted: 候选执行异常退出，返回码 {result.returncode}")
        report["summary"] = "execution_aborted"
        return report, detail
    return None


def compare(tests, case, reference, candidate, flags):
    original, compiled = build("control", reference, tests, case, flags)
    if compiled.returncode:
        raise RuntimeError("Frozen baseline failed to compile: " + compiled.stderr[:600].decode(errors="replace"))
    suite = checks(case)
    expected = check(original, suite)
    warmup, _ = timed(original)
    if expected.returncode or not expected.stdout or warmup.returncode or not warmup.stdout.strip().isdigit():
        raise RuntimeError("Baseline integrity check failed")
    proposed, compiled = build("proposal", candidate, tests, case, flags)
    if compiled.returncode:
        return reject("candidate_compile_error", compiled.stderr[:2048].decode(errors="replace"))
    checked = check(proposed, suite)
    if failure := execution_failure(checked):
        return failure
    if checked.returncode or checked.stdout != expected.stdout:
        failure = smallest_difference(case, suite, expected, checked)
        example = counterexample(case, original, proposed, failure)
        return reject("correctness_failed", "逐项结果、输入保护或输出边界检查未通过", example)
    trial, _ = timed(proposed)
    if failure := execution_failure(trial):
        return failure
    if trial.returncode or trial.stdout != warmup.stdout:
        return reject("correctness_failed", "预热校验失败")
    samples = {original: [], proposed: []}
    for index in range(PAIRS):
        sides = [original, proposed] if index % 2 == 0 else [proposed, original]
        for folder in sides:
            result, elapsed = timed(folder)
            if result.returncode or result.stdout != warmup.stdout:
                if folder == original:
                    raise RuntimeError("Baseline workload changed")
                if failure := execution_failure(result):
                    return failure
                return reject("correctness_failed", f"第 {index+1} 对计时结果与原版不一致")
            samples[folder].append(elapsed)
    baseline = statistics.median(samples[original])
    optimized = statistics.median(samples[proposed])
    metrics = {"baselineMs": baseline, "candidateMs": optimized, "speedup": baseline / optimized,
               "saved": 100 * (1 - optimized / baseline), "checks": len(suite)}
    metrics.update(features(proposed, tests, flags))
    details = [f"{len(suite)}/{len(suite)} 组逐项一致，输入和输出边界未变。", tests["version"],
               " ".join(flags), f'计时形状 {case["rows"]} × {case["width"]}，每次 {case["repeats"]} 遍。',
               "各预热一次，此后交替先后顺序。耗时含沙箱进程启动和校验。", "",
               "配对    原版 (ms)    候选 (ms)    加速比"]
    for index, (before, after) in enumerate(zip(samples[original], samples[proposed]), 1):
        details.append(f"{index:>3} {before:>12.3f} {after:>12.3f} {before/after:>10.3f}×")
    details.append(f"\n原版和候选各取中位数，实测加速比 {baseline/optimized:.3f}×。")
    return {"hardGatePassed": True, "metrics": metrics, "summary": "逐项验证通过"}, "\n".join(details)


def reject(reason, details, example=None):
    summary = "Counterexample: " + example if example else reason
    return {"hardGatePassed": False, "failureCategory": reason, "metrics": {},
            "summary": summary}, summary + "\n" + details if example else details


def main():
    candidate, tests_file, pinned, output = map(Path, sys.argv[1:5])
    tests = json.loads(tests_file.read_text())
    source = Path("task/source")
    reference = (source if source.exists() else pinned).read_bytes()
    case = tests["cases"][hashlib.sha256(reference).hexdigest()]
    with open(tests["compiler"], "rb") as tool:
        if hashlib.file_digest(tool, "sha256").hexdigest() != tests["compilerDigest"]:
            raise RuntimeError("Compiler changed after authorization")
    try:
        report, detail = compare(tests, case, reference, candidate.read_bytes(), sys.argv[5:])
    except subprocess.TimeoutExpired:
        report, detail = reject("timeout", "单次编译或执行超过 25 秒")
    # These are the pinned benchmark dimensions, including on unsuccessful attempts.
    parameter = {"histogram": "bins", "matmul": "columns", "boxfilter": "window", "conv1d": "taps"}[case["family"]]
    report["metrics"].update({"rows": case["rows"], "width": case["width"], parameter: case["size"]})
    output.with_name("measurement.txt").write_text(detail)
    report["diagnosticsRelativePath"] = "handoff/measurement.txt"
    output.write_text(json.dumps(report))


if __name__ == "__main__":
    main()

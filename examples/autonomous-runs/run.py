"""Run two independent ADF processes, with a shared owner registry and results directory."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile

from fixtures import describe, register_follower, register_learning, register_repair, write

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(REPO / "clients/python"))
import adf_client as adf

CLI = [shutil.which("node") or "node", str(REPO / "packages/cli/dist/bin.js")]
TASKS = [
    ("offset", "x 0 + 3 4 + + 1 *", 3),
    ("scale", "x 1 * 2 4 * *", 2),
]


def configure(root, compare=False):
    """Only the owner constructs grants, from this fixed example and before any client starts."""
    registry = root / "registry.json"
    policy = root / "policy.json"
    python = str(Path(sys.executable).resolve())
    write(root / "opt.json", {
        "template": "compiler-opt", "budget": {"maxIterations": 4},
        "generator": {"runner": "shell-exec", "strategy": True, "command": {
            "executable": python, "args": ["-I", "-c", (HERE / "optimize.py").read_text()],
        }},
        "evalSpec": {
            "metric": "instructions", "direction": "minimize", "aggregation": "exact",
            "verifierExecutable": python, "toolchainVersion": "u8-stack/v1",
            "compilerArgs": [], "verifier": {"text": (HERE / "verify.py").read_text()},
            "testSet": {"text": "256"}, "referenceOutput": {"text": "task/source"},
        },
    })
    write(registry, {"bytecode": {
        "config": "opt.json", "policy": "policy.json", "title": "8 位指令优化",
        "task": {
            "evidence": True, "explore": ["artifact", "state"],
            "inputs": {"source": {"kind": "text", "entry": True, "roles": ["evaluate"]}},
            "metrics": {
                "instructions": {"label": "指令数", "unit": "条", "direction": "minimize",
                                 "baseline": "baseline"},
                "baseline": {"label": "原始指令", "unit": "条"},
                "reduction": {"label": "指令减少", "direction": "maximize", "unit": "%"},
            },
        },
    }})
    profiles = json.loads(registry.read_text())
    if compare:
        baseline = json.loads((root / "opt.json").read_text())
        baseline["generator"]["command"]["args"].append("--identity-only")
        write(root / "identity.json", baseline)
        profiles["identity"] = dict(profiles["bytecode"], config="identity.json")
        write(registry, profiles)
    write(policy, {"trustedExecution": []})
    grants = []
    for name in profiles:
        description = describe(CLI, registry, name)
        for grant in description["trustedExecution"]:
            if grant not in grants:
                grants.append(grant)
    write(policy, {"trustedExecution": grants})
    return registry


def run(root, task, wave="v1"):
    name, source, rounds = task
    workspace = root / "state"
    with adf.Client.local(workspace=workspace, executable=CLI) as client:
        profile = "bytecode" if wave == "v1" else "identity"
        result = client.run(profile=profile, inputs={"source": source},
                            metadata={"suite": "u8", "wave": wave, "case_id": name},
                            budget={"rounds": rounds}, idempotency_key=f"u8.{wave}.{name}")
        status = result["status"]
        if "consumed" not in status:
            raise RuntimeError(f"{name} did not deliver a verified artifact: {status['status']}")
        history = client.rounds(result["runId"])
        if history["partial"] or len(history["rounds"]) != rounds:
            raise RuntimeError(f"{name} has incomplete evidence")
        selected = next(row for row in reversed(history["rounds"]) if row["selected"])
        if selected["candidate"] != status["consumed"]["digest"]:
            raise RuntimeError(f"{name} delivery differs from the selected candidate")
        if client.artifact(result["runId"], selected["baseline"]).decode() != source:
            raise RuntimeError(f"{name} baseline mismatch")
        if b"256/256" not in client.artifact(result["runId"], selected["attachment"]):
            raise RuntimeError(f"{name} missing verifier detail")
        output = client.artifact(result["runId"], status["consumed"]["digest"]).decode().strip()
        return {"case": name, "runId": result["runId"], "result": output,
                "metrics": status["winner"]["evaluation"]["metrics"], "status": status["status"]}


def explore(root, run_id):
    """Compare two new one-round budgets from the same historical point."""
    children = []
    with adf.Client.local(workspace=root / "state", executable=CLI) as client:
        before = client.status(run_id)
        start = client.rounds(run_id)["rounds"][0]
        for mode in ("artifact", "state"):
            args = dict(round=1, mode=mode, budget={"rounds": 1},
                        idempotency_key=f"u8.offset.round1.{mode}")
            child = client.fork(run_id, **args)
            if child != client.fork(run_id, **args):
                raise RuntimeError("Replay changed an existing exploration")
            history = client.rounds(child["runId"])
            row, = history["rounds"]
            expected = start["candidate"] if mode == "artifact" else start["baseline"]
            if history["partial"] or row["baseline"] != expected:
                raise RuntimeError("Incorrect branch input")
            children.append({"runId": child["runId"], "mode": mode,
                             "start": client.artifact(child["runId"], expected).decode().strip(),
                             "metrics": row["metrics"]})
        if client.status(run_id) != before:
            raise RuntimeError("The original run changed")
    return children


def repair(root):
    with adf.Client.local(workspace=root / "state", executable=CLI) as client:
        result = client.run(profile="repair", inputs={"pattern": r"[A-z]\w*"},
                            metadata={"component": "lexer", "issue": "ID-42"},
                            budget={"rounds": 2}, idempotency_key="lexer.ID-42")
        approval = result["status"]["approval"]
        diagnosis = client.artifact(result["runId"], approval["diagnosis"]["digest"])
        view = client.save_view(adf.View(
            title="解析器修复", group_by=["metadata.component", "metadata.issue"],
            columns=["outcome", "usage.rounds", "strategy"], filters={"profile": "repair"}))
        return {"runId": result["runId"], "diagnosis": diagnosis.decode(), "view": view["id"]}


def learn(root, registry):
    observations = []
    with adf.Client.local(workspace=root / "state", executable=CLI) as client:
        for name, source in [("add", "x 0 + 3 +"), ("multiply", "x 1 * 5 *")]:
            result = client.run(profile="learn", inputs={"source": source},
                                metadata={"pass": "peephole", "program": name},
                                idempotency_key="learning." + name)
            status = result["status"]
            if status["delivery"]["metrics"]["adf.strategy.identity"] != 1:
                raise ValueError("Expected a verifier-confirmed strategy")
            observations.append({"runId": result["runId"], "memory": status["memory"]})
        client.save_view(adf.View(
            title="验证依据", group_by=["metadata.pass", "metadata.program"],
            filters={"profile": "learn"},
            columns=["outcome", "metrics.baseline", "metrics.instructions", "strategy"]))
    # Validation uses separate node grants. Only authorize these fixed local fixtures.
    owner = json.loads((root / "learn-owner.json").read_text())
    policy = root / "validation.json"
    write(policy, dict(owner, trustedExecution=[]))
    grants = subprocess.check_output([CLI[0], str(HERE / "validation.mjs"),
                                      "--describe", "--registry", str(registry)])
    grants = json.loads(grants)
    write(policy, dict(owner, **grants))
    register_follower(CLI, registry, owner, grants["trustedExecution"])
    return observations


def workbench(root, repair, improve):
    command = [CLI[0], str(HERE / "validation.mjs")] if improve else CLI + ["web"]
    command.extend(["--registry", str(root / "registry.json"), "--data-dir", str(root / "state"),
                    "--allow-views", "--allow-explore"])
    if repair:
        command.extend(["--allow-decisions", "--allow-guidance"])
    if repair or improve:
        command.append("--allow-memory")
    if improve:
        command.extend(["--allow-feedback", "--allow-rsi", "--allow-validate", "--allow-publish"])
    return command


def demo_ready(root):
    """Guard against reopening a partial example or accidental selection of another workspace."""
    registry = root / "registry.json"
    marker = root / "demo.sha256"
    return (root.is_dir() and root.stat().st_uid == os.getuid() and not root.stat().st_mode & 0o077
            and marker.is_file() and not marker.is_symlink()
            and registry.is_file() and not registry.is_symlink()
            and (root / "state" / "stdio-receipts.sqlite").is_file()
            and marker.read_text() == hashlib.sha256(registry.read_bytes()).hexdigest())


def open_demo(root, browser):
    entry = [sys.executable, str(HERE / "run.py"), "--demo", "--directory", str(root)]
    print("按 Ctrl+C 关闭工作台。下次打开时运行 " + shlex.join(entry), file=sys.stderr)
    print("在工作台确认发布后，可在另一终端试用新版本。", file=sys.stderr)
    print(shlex.join([sys.executable, str(HERE / "follow.py"), str(root)]), file=sys.stderr, flush=True)
    command = workbench(root, repair=True, improve=True)
    if browser:
        command.append("--open")
    os.execvp(command[0], command)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, help="private directory for example data")
    parser.add_argument("--demo", action="store_true",
                        help="start the complete interactive example or reopen it in --directory")
    parser.add_argument("--open", action="store_true", help="open --demo in your browser")
    parser.add_argument("--explore", action="store_true",
                        help="also compare artifact and state branches after the first round")
    parser.add_argument("--compare", action="store_true",
                        help="also run both tasks without constant folding at the same budgets")
    parser.add_argument("--repair", action="store_true",
                        help="start a tokenizer repair and stop for your diagnosis review")
    parser.add_argument("--improve", action="store_true",
                        help="collect two development records and register a local validation plan")
    args = parser.parse_args()
    if args.open and not args.demo:
        parser.error("--open requires --demo")
    if args.demo:
        args.compare = args.explore = args.repair = args.improve = True
    if args.directory:
        root = args.directory.resolve()
        if root.exists():
            if args.demo and demo_ready(root):
                return open_demo(root, args.open)
            parser.error("请选择新目录或用 --demo 重新打开由本示例完整生成的私有目录。")
        root.mkdir(mode=0o700)
    else:
        root = Path(tempfile.mkdtemp(prefix="adf-example-")).resolve()
    if args.demo:
        print("正在准备本机示例并验证两个版本的编译结果…", file=sys.stderr)
    registry = configure(root, args.compare)
    if args.improve:
        register_learning(CLI, registry)
    if args.repair:
        register_repair(CLI, registry)
    with ThreadPoolExecutor(max_workers=2) as pool:
        baseline = list(pool.map(lambda task: run(root, task, "v0"), TASKS)) if args.compare else []
        results = list(pool.map(lambda task: run(root, task), TASKS))
    if args.demo:
        print("已验证两个任务。正在从同一轮分别按产物和状态继续探索…", file=sys.stderr)
    children = explore(root, results[0]["runId"]) if args.explore else []
    view = adf.View(title="指令优化", best_per_task=True, group_by=["metadata.suite", "metadata.case_id"],
                    filters={"metadata.suite": "u8"}, compare_by="metadata.wave", columns=["outcome", "metrics.baseline",
                    "metrics.instructions", "metrics.reduction", "usage.rounds"],
                    sort={"field": "metrics.reduction", "direction": "desc"},
                    chart={"metric": "metrics.reduction", "type": "bar"})
    with adf.Client.local(workspace=root / "state", executable=CLI) as client:
        saved = client.save_view(view)
        report = client.query(saved["id"])
        if args.compare:
            best = {row["id"] for row in report["rows"] if "best" in row}
            if best != {result["runId"] for result in results}:
                raise RuntimeError("The comparable tasks should highlight both v1 winners")
        analysis = client.analyze(saved["id"])
        if args.compare and client.analyze(view, pair=["v0", "v1"]) != analysis:
            raise RuntimeError("Inconsistent analysis")
        if client.query(view) != report:
            raise RuntimeError("Inconsistent view")
    if args.demo:
        print("正在复现解析器问题并准备独立验证所需的开发记录…", file=sys.stderr)
    extra = {}
    if args.repair:
        extra["repair"] = repair(root)
    if args.improve:
        extra["development"] = learn(root, registry)
        extra["follow"] = shlex.join([sys.executable, str(HERE / "follow.py"), str(root)])
    if args.compare and args.explore and args.repair and args.improve:
        (root / "demo.sha256").write_text(hashlib.sha256(registry.read_bytes()).hexdigest())
    if args.demo:
        return open_demo(root, args.open)
    web = workbench(root, args.repair, args.improve)
    print(json.dumps({**extra, "directory": str(root), "results": results, "summary": report["summary"],
                      "explorations": children, "baseline": baseline, "analysis": analysis,
                      "web": shlex.join(web)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

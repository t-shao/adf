"""Owner setup for the optional local examples. No login, model or network access."""
import json
from pathlib import Path
import shlex
import subprocess
import sys

HERE = Path(__file__).resolve().parent
PYTHON = str(Path(sys.executable).resolve())


def write(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def describe(cli, registry, name, *extra):
    return json.loads(subprocess.check_output(
        cli + ["describe", "--registry", str(registry), "--profile", name, *extra]))


def fixture(root, name, code):
    """Run a fixed script through the Codex adapter, under the standard OS isolation checks."""
    directory = root / name
    directory.mkdir(mode=0o700)
    executable = directory / "codex"
    command = shlex.join([PYTHON, "-I", "-c", code, "simulate"])
    executable.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi\n'
        f'exec {command} "$@"\n')
    executable.chmod(0o700)
    return str(executable)


def register(cli, registry, name, title, config, task, executable, topic, strategies=None, sources=None):
    root = registry.parent
    policy = root / f"{name}-owner.json"
    write(root / f"{name}.json", config)
    profiles = json.loads(registry.read_text())
    profiles[name] = {
        "config": f"{name}.json", "policy": policy.name, "title": title, "task": task,
        "description": "离线示例使用确定性脚本，无需模型或登录。",
        "runners": {"codex": {"executable": executable}},
    }
    write(registry, profiles)
    owner = {
        "trustedExecution": [],
        "debugCredentials": {"codex": {"OPENAI_API_KEY": "synthetic-noncredential"}},
        "memory": {"project": name, "topics": [topic], "directory": str(root / name / "memory")},
    }
    if strategies:
        owner["memory"]["strategyMetrics"] = strategies
    if sources:
        owner["memory"]["sources"] = sources
    write(policy, owner)
    owner["trustedExecution"] = describe(cli, registry, name)["trustedExecution"]
    write(policy, owner)
    task["authorization"] = describe(cli, registry, name)["revision"]
    write(registry, profiles)


def register_repair(cli, registry):
    code = (HERE / "repair.py").read_text()
    executable = fixture(registry.parent, "repair", code)
    agent = {"runner": "codex", "executable": executable, "memory": {"topics": ["lexer"]}}
    ports = ["reproduction", "regression"]
    config = {
        "template": "bug-triage", "revision": "v1", "budget": {"maxIterations": 2},
        "parameters": {
        "reproduce": {"executable": PYTHON, "args": ["-I", "-c", code, "reproduce"]},
        "diagnose": dict(agent, prompt="根据复现样例解释标识符解析错误。"),
        "fix": dict(agent, prompt="按诊断修正标识符规则，保留合法输入。", strategy=True,
                    memory={"topics": ["lexer"], "sources": ports}),
        "verify": {"executable": PYTHON, "regression": True,
                   "args": ["-I", "-c", code, "verify", "{{output.regression}}"]},
        },
    }
    task = {
        "inputs": {"pattern": {"kind": "text", "entry": True}},
        "autonomous": ["diagnose", "fix"], "guidance": ["fix", "diagnose"],
        "evidence": True, "explore": ["artifact"],
    }
    register(cli, registry, "repair", "标识符解析修复", config, task, executable, "lexer",
             sources=[{"workflow": "bug-triage", "role": "fix", "ports": ports,
                       "includeCounterexample": True}])


def register_learning(cli, registry):
    root = registry.parent
    executable = fixture(root, "learn", (HERE / "optimize.py").read_text())
    config = json.loads((root / "opt.json").read_text())
    config["budget"]["maxIterations"] = 1
    ports = ["strategy", "candidate", "report"]
    config["parameters"]["generator"] = {
        "runner": "codex", "executable": executable, "strategy": True,
        "prompt": "只检查程序开头，删除一组不改变栈顶值的加零或乘一操作。",
        "memory": {"topics": ["peephole"], "sources": ports},
    }
    config["parameters"]["evalSpec"]["referenceOutput"] = {"text": "measure-identity"}
    task = json.loads(registry.read_text())["bytecode"]["task"]
    task.pop("explore")
    task["autonomous"] = ["generate"]
    task["metrics"]["adf.strategy.identity"] = {"label": "恒等运算消除"}
    register(cli, registry, "learn", "恒等运算消除", config, task, executable,
             "peephole", strategies=["identity"],
             sources=[{"workflow": "compiler-opt", "role": "generate", "ports": ports,
                       "includeCounterexample": True, "includeEvaluation": True}])
    for name, source in [("expand", "x 7 + 0 +"), ("preserve", "x 1 * 6 +")]:
        config["input"] = {"text": source}
        config["parameters"]["evalSpec"]["referenceOutput"] = {"text": source}
        write(root / f"{name}.json", config)


def register_follower(cli, registry, owner, validation_nodes):
    """Pin the allowed tools and both exact generator nodes before publishing anything."""
    root = registry.parent
    profiles = json.loads(registry.read_text())
    config = json.loads((root / "learn.json").read_text())
    config["parameters"]["generator"]["release"] = "stable"
    write(root / "stable.json", config)
    grants = list(owner["trustedExecution"])
    for node in validation_nodes:
        if node["runner"]["id"] == "codex" and node not in grants:
            grants.append(node)
    write(root / "stable-owner.json", dict(owner, trustedExecution=grants))
    original = profiles["learn"]
    task = dict(original["task"])
    task.pop("authorization")
    profiles["stable"] = dict(original, config="stable.json", policy="stable-owner.json",
                              title="跟随稳定版", task=task)
    write(registry, profiles)
    task["authorization"] = describe(cli, registry, "stable", "--scope")["revision"]
    write(registry, profiles)

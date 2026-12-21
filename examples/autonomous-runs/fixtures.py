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


def describe(cli, registry, name):
    return json.loads(subprocess.check_output(
        cli + ["describe", "--registry", str(registry), "--profile", name]))


def fixture(root, name, code):
    """Run a fixed script through the Codex adapter, under the standard OS isolation checks."""
    directory = root / name
    directory.mkdir(mode=0o700)
    executable = directory / "codex"
    command = shlex.join([PYTHON, "-I", "-c", code, "simulate"])
    executable.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi\n'
        f"exec {command}\n")
    executable.chmod(0o700)
    return str(executable)


def register(cli, registry, name, title, config, task, executable, topic):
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
    write(policy, owner)
    owner["trustedExecution"] = describe(cli, registry, name)["trustedExecution"]
    write(policy, owner)
    task["authorization"] = describe(cli, registry, name)["revision"]
    write(registry, profiles)


def register_repair(cli, registry):
    code = (HERE / "repair.py").read_text()
    executable = fixture(registry.parent, "repair", code)
    agent = {"runner": "codex", "executable": executable, "memory": {"topics": ["lexer"]}}
    config = {
        "template": "bug-triage", "budget": {"maxIterations": 2},
        "reproduce": {"executable": PYTHON, "args": ["-I", "-c", code, "reproduce"]},
        "diagnose": dict(agent, prompt="根据复现样例解释标识符解析错误。"),
        "fix": dict(agent, prompt="按诊断修正标识符规则，保留合法输入。", strategy=True),
        "verify": {"executable": PYTHON, "args": ["-I", "-c", code, "verify"]},
    }
    task = {
        "inputs": {"pattern": {"kind": "text", "entry": True}},
        "autonomous": ["diagnose", "fix"], "guidance": ["fix", "diagnose"],
        "evidence": True, "explore": ["artifact"],
    }
    register(cli, registry, "repair", "标识符解析修复", config, task, executable, "lexer")

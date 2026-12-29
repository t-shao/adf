"""Run the owner-approved native suite via the public Python client."""
import argparse
import json
import os
from pathlib import Path
import sys

from configure import CLI, HERE, REPO, configure, prepare_validation
from workloads import INTERACTIVE, PAIRS, SEEDS, TITLES

sys.path.insert(0, str(REPO / "clients/python"))
import adf_client as adf

MODES = {"seed": "积累经验", "plain": "A · 无记忆", "memory": "B · Hindsight", "guided": "手动探索"}
GROUPS = ["metadata.family", "metadata.case"]
COLUMNS = ["outcome", "metrics.baselineMs", "metrics.candidateMs", "metrics.speedup", "metrics.saved"]


def register_views(client):
    options = dict(group_by=GROUPS, columns=COLUMNS,
                   chart={"metric": "metrics.speedup", "type": "bar"},
                   sort={"field": "metrics.speedup", "direction": "desc"})
    client.save_view(adf.View(title="01 · 内核优化", best_per_task=True,
                              compare_by="metadata.mode", **options))
    client.save_view(adf.View(title="02 · 记忆对照", filters={"metadata.stage": "对照"},
                              compare_by="metadata.mode", **options))
    client.save_view(adf.View(title="03 · 开发经验", filters={"metadata.stage": "积累经验"},
                              **options))


def submit(client, case, mode):
    profile = case.family
    if mode == "plain":
        profile = "plain-" + profile
    if mode == "guided":
        profile = "guided"
    stage = "对照" if mode in ("plain", "memory") else MODES[mode]
    metadata = {"family": TITLES[case.family], "case": case.name, "mode": MODES[mode], "stage": stage}
    key = f"native.{case.key}.{mode}"
    print("▶", key, flush=True)
    result = client.run(profile=profile, inputs={"source": case.source}, metadata=metadata,
                        budget={"rounds": 2}, idempotency_key=key)
    status = result["status"]
    run = result["runId"]
    data = {"run": run, "status": status["status"], "delivery": status.get("delivery"),
            "memory": status.get("memory", {}).get("roles", {}).get("generate"),
            "activity": status.get("memoryActivity", {}).get("roles", {}).get("generate")}
    if mode == "memory" and (data["memory"] or {}).get("retrieval") != "provider":
        print("注意：本次没有使用 Hindsight 检索，请核对服务与保留记录。", file=sys.stderr)
    if mode != "guided":
        history = client.rounds(run)
        if history["partial"] or len(history["rounds"]) != 2:
            raise RuntimeError("Incomplete round evidence for " + key)
        data["rounds"] = [row["verdict"] for row in history["rounds"]]
        for row in history["rounds"]:
            if row["baseline"] != case.digest:
                raise RuntimeError("Unexpected starting point")
            if row["verdict"] == "passed":
                report = client.artifact(run, row["attachment"])
                if b"40/40" not in report:
                    raise RuntimeError("Missing equivalence results")
        if status["delivery"]["state"] == "delivered":
            selected = next(item for item in reversed(history["rounds"]) if item["selected"])
            if selected["candidate"] != status["delivery"]["artifact"]:
                raise RuntimeError("Delivery differs from the verifier-selected candidate")
            client.artifact(run, selected["candidate"])
    print(json.dumps(data, ensure_ascii=False), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["init", "seed", "compare", "guided", "prepare", "web"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--model", default="gpt-6.3-astra")
    parser.add_argument("--open", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    root = args.directory.resolve()
    if args.action != "prepare" and not os.environ.get("HINDSIGHT_API_KEY", "").strip():
        parser.error("Set HINDSIGHT_API_KEY for the dedicated local Hindsight instance")
    if args.action == "init":
        configure(root, args.model)
    if not root.is_dir() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        parser.error("Select an owner-only workspace")
    if args.action == "prepare":
        return prepare_validation(root)
    if args.action == "web":
        options = ["--registry", str(root / "registry.json"), "--data-dir", str(root / "state"),
                   "--allow-views", "--allow-decisions", "--allow-explore", "--allow-guidance",
                   "--allow-memory", "--allow-feedback", "--allow-rsi"]
        if args.open:
            options.append("--open")
        if (root / "validation.json").is_file():
            command = [CLI[0], str(HERE / "validation.mjs"), *options,
                       "--allow-validate", "--allow-publish"]
        else:
            command = CLI + ["web", *options]
        os.execv(command[0], command)
    with adf.Client.local(workspace=root / "state", executable=CLI) as client:
        if args.action == "init":
            register_views(client)
        elif args.action == "seed":
            for case in SEEDS:
                submit(client, case, "seed")
        elif args.action == "compare":
            # Alternate which variant goes first. Run sequentially to avoid competing timers.
            for index, case in enumerate(PAIRS):
                variants = ["plain", "memory"] if index % 2 == 0 else ["memory", "plain"]
                for mode in variants:
                    submit(client, case, mode)
        else:
            submit(client, INTERACTIVE, "guided")


if __name__ == "__main__":
    main()

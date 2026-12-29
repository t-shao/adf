"""After manual publication, try one new input on each stable revision."""
import json
from pathlib import Path
import subprocess
import sys

from fixtures import describe
from run import CLI, adf


def follow(directory):
    try:
        version = describe(CLI, directory / "registry.json", "stable")["releases"]["generate"]
    except subprocess.CalledProcessError:
        raise SystemExit("请先在改进页完成人工发布，或检查当前稳定版本和授权。") from None
    with adf.Client.local(workspace=directory / "state", executable=CLI) as client:
        run = client.run(profile="stable", inputs={"source": "x 9 * 0 +"},
                         metadata={"pass": "peephole", "program": "follow"},
                         idempotency_key="follow." + version)
        status = run["status"]
        applied = status["releases"]["generate"]
        return {"runId": run["runId"], "release": applied, "delivery": status["delivery"],
                "result": client.artifact(run["runId"], status["delivery"]["artifact"]).decode().strip()}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 follow.py DIRECTORY")
    print(json.dumps(follow(Path(sys.argv[1]).resolve()), indent=2))

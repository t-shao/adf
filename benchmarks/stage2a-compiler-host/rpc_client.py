"""Standard-library, synchronous NDJSON client for the real Driver."""
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
def host_tool(configured):
    path = shutil.which(configured)
    if path is None:
        raise RuntimeError(f"Host tool unavailable: {configured}")
    return str(Path(path).resolve())


NODE = host_tool(os.environ.get("ADF_NODE", "node"))
CLANG = host_tool(os.environ.get("ADF_TEST_CXX", os.environ.get("CXX", "clang++")))


class Driver:
    def __init__(self, data_dir):
        started = time.perf_counter()
        self.process = subprocess.Popen(
            [NODE, str(ROOT / "packages/runtime/dist/stdio-entry.js"),
             "--data-dir", str(data_dir)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        )
        self.sequence = 0
        try:
            self.initialized = self.call(
                "initialize", protocolVersion="adf.rpc/v1",
                irVersions=["wf.ir/v1"],
                clientInfo={"name": "py-compiler-host", "version": "0.1", "language": "python"},
            )
            self.cold_ms = (time.perf_counter() - started) * 1000
        except BaseException:
            self.close()
            raise

    def call(self, method, **params):
        self.sequence += 1
        request = {"jsonrpc": "2.0", "id": self.sequence, "method": method, "params": params}
        self.process.stdin.write(json.dumps(request).encode() + b"\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f"Driver exited during {method}")
        response = json.loads(line)
        assert response["jsonrpc"] == "2.0" and response["id"] == self.sequence, response
        if "error" in response:
            raise RuntimeError(f"{method}: {response['error']}")
        return response["result"]

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
        self.process.wait(timeout=10)
        self.process.stdin.close()
        self.process.stdout.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def timed_command(args):
    started = time.perf_counter()
    result = subprocess.run(args, check=True, capture_output=True, text=True)
    return (time.perf_counter() - started) * 1000, result.stdout.strip()

"""Recover optimized IR from CAS, without original host or source IR path."""
import hashlib
import json
import sys
import tempfile
from pathlib import Path

from rpc_client import CLANG, HERE, Driver, timed_command


def verify(data_dir, digest):
    with Driver(data_dir) as driver, tempfile.TemporaryDirectory() as directory:
        exported = driver.call("blob.get", digest=digest)
        staged = Path(exported["stagedPath"])
        try:
            assert hashlib.sha256(staged.read_bytes()).hexdigest() == digest
            binary = Path(directory) / "verify"
            recompile_ms, _ = timed_command([
                CLANG, "-O2", "-x", "ir", str(staged),
                "-x", "c++", str(HERE / "verify_harness.cpp"), "-o", str(binary),
            ])
            verify_ms, output = timed_command([str(binary)])
            assert output == "16 exact numerical equivalence cases passed", output
            assert driver.cold_ms <= 500
            return {"detached_cold_ms": driver.cold_ms, "recompile_ms": recompile_ms,
                    "verification_ms": verify_ms, "verification": output}
        finally:
            staged.unlink()


if __name__ == "__main__":
    print(json.dumps(verify(Path(sys.argv[1]), sys.argv[2])))

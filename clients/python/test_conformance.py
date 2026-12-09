"""Native Python adapter for the shared behavioral matrix."""
import base64
import json
import sys
from pathlib import Path

from adf_client import Client, RpcError, verify_blob


def adapter():
    client = None
    for line in sys.stdin:
        command = json.loads(line)
        operation = command["op"]
        try:
            if operation == "open":
                client = Client.open(command["command"], command["info"], command["maxFrameBytes"])
                result = client.initialized
            elif operation == "spawn":
                client = Client(command["command"])
                result = None
            elif operation == "close":
                client.close()
                client = None
                result = None
            elif operation == "initialize":
                result = client.initialize(command["info"], command["maxFrameBytes"])
            elif operation in ("call", "raw"):
                function = client.call if operation == "call" else client.call_raw
                result = function(command["method"], command["params"])
            elif operation == "wire":
                for chunk in command["chunks"]:
                    client.send(base64.b64decode(chunk))
                result = [client.receive() for _ in range(command["reads"])]
            elif operation == "put":
                result = client.blob_put_bytes(base64.b64decode(command["bytes"]),
                                               staged=command.get("staged", False))
            elif operation == "putFile":
                result = client.blob_put_file(command["path"])
            elif operation == "get":
                content = client.blob_get_bytes(command["digest"], command["inline"])
                result = base64.b64encode(content).decode()
            elif operation == "getFile":
                client.blob_get_file(command["digest"], command["path"])
                result = None
            elif operation == "resolve":
                result = client.resolve_spill(command["value"])
            elif operation == "events":
                result = client.read_events(command["runId"], command["cursor"], **command["options"])
            elif operation == "verify":
                verify_blob(base64.b64decode(command["bytes"]), command["digest"], command["length"])
                result = None
            else:
                raise ValueError(f"Unknown adapter operation: {operation}")
            print(json.dumps({"result": result}), flush=True)
        except RpcError as error:
            print(json.dumps({"error": {"code": error.code, "message": error.message,
                                        "data": error.data}}), flush=True)
        except Exception as error:
            print(json.dumps({"localError": str(error)}), flush=True)
    if client is not None:
        client.close()


if __name__ == "__main__":
    if "--adapter" in sys.argv:
        adapter()
    else:
        import subprocess
        raise SystemExit(subprocess.call([
            sys.executable, str(Path(__file__).resolve().parents[1] / "conformance" / "matrix.py"),
            "--language", "python", "--adapter", sys.executable, str(Path(__file__).resolve()),
            "--adapter-mode",
        ]))

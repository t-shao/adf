"""Test-only transparent stdio relay with one deliberate fault per connection.

Never substitutes a fake driver: every request is handled by the real driver.
The page wrapper covers an allowed client input that the current server's
events budget planner avoids emitting natively.
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

mode, *command = sys.argv[1:]
process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
staging = None
fired = False


def exchange(frame):
    process.stdin.write(frame)
    process.stdin.flush()
    reply = process.stdout.readline()
    if not reply:
        raise RuntimeError("Driver exited before replying")
    return json.loads(reply)


def encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


try:
    for frame in sys.stdin.buffer:
        request = json.loads(frame)
        response = exchange(frame)
        method = request.get("method")
        if method == "initialize" and "result" in response:
            staging = Path(response["result"]["dataDir"]) / "staging"
            if mode == "bad-version":
                response["result"]["protocolVersion"] = "adf.rpc/v2"
        if not fired and "result" in response:
            if mode == "drop-" + method:
                # Reading the real success proves commit; its reply never reaches the client.
                break
            if mode == "page" and method == "events":
                payload = encode(response["result"])[:-1]
                with tempfile.NamedTemporaryFile(dir=staging) as file:
                    file.write(payload)
                    file.flush()
                    stored = exchange(encode({"jsonrpc": "2.0", "id": "relay",
                                              "method": "blob.put", "params": {"sourcePath": file.name}}))
                response["result"] = {"oversized": True, "blobDigest": stored["result"]["digest"],
                                      "byteLength": stored["result"]["byteLength"]}
                fired = True
        if mode in ("boundary-response", "oversized-response") and method == "inspect":
            # Padding is legal JSON whitespace. The only difference is the newline-inclusive size.
            encoded = encode(response)
            limit = 1024 if mode == "boundary-response" else 1025
            encoded = encoded[:-1] + b" " * (limit - len(encoded)) + b"\n"
        elif mode == "invalid-utf8" and method == "inspect":
            encoded = encode(response).replace(b'"runs"', b'"run\xffs"')
        else:
            if mode == "corrupt-staged" and method == "blob.get" and "result" in response:
                path = Path(response["result"]["stagedPath"])
                content = path.read_bytes()
                path.write_bytes(bytes([content[0] ^ 1]) + content[1:])
            encoded = encode(response)
        sys.stdout.buffer.write(encoded)
        sys.stdout.buffer.flush()
finally:
    process.stdin.close()
    process.wait()
    process.stdout.close()

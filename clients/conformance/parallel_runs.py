"""Two independent hosts must both reach a barrier before either can finish."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from pathlib import Path
import sqlite3
import sys
import time
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from adf_client import Client, RpcError  # noqa: E402

node, cli, registry, directory = sys.argv[1:]
command = [node, cli, "serve-stdio", "--registry", registry, "--data-dir", directory]
info = {"name": "concurrent clients", "version": "1", "language": "python"}


def connect():
    return Client.open(command, info)


def busy(client, method, params):
    try:
        client.call(method, params)
    except RpcError as fault:
        assert fault.data["code"] == "driver_busy", fault.data
    else:
        raise AssertionError(f"Duplicate operation {method} was not fenced")


def await_barrier(reader, request, future):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if future.done():
            raise AssertionError(f"Early exit: {future.result()}")
        try:
            run_id = reader.call("workflow.locate", request)["runId"]
        except RpcError as error:
            assert error.data["code"] == "run_not_found", error.data
            time.sleep(0.025)
            continue
        path = Path(directory) / "runs" / run_id / "receipts.sqlite"
        if path.exists():
            # The file appears before the schema transaction commits. Close the
            # reader between probes so the host can switch to WAL mode.
            uri = "file:" + quote(str(path)) + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True)) as db:
                ready = db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='process_receipts'"
                ).fetchone()
                row = ready and db.execute(
                    "SELECT workspace_path FROM process_receipts WHERE phase='launched'"
                ).fetchone()
            if row and (Path(row[0]) / "ready").exists():
                return run_id, Path(row[0]) / "continue"
        time.sleep(0.025)
    raise AssertionError("The runs did not overlap")


with ExitStack() as stack, ThreadPoolExecutor(max_workers=3) as pool:
    clients = [stack.enter_context(client) for client in pool.map(lambda _: connect(), range(3))]
    reader = clients[2]
    requests = [{"idempotencyKey": f"parallel-{index}"} for index in range(2)]
    submissions = [dict(item, profile="repair") for item in requests]
    futures = [pool.submit(client.call, "workflow.submit", args)
               for client, args in zip(clients, submissions)]
    waiting = []
    try:
        for request, future in zip(requests, futures):
            waiting.append(await_barrier(reader, request, future))
        assert waiting[0][0] != waiting[1][0]
        for run_id, _ in waiting:
            assert reader.call("workflow.status", {"runId": run_id})["status"] == "pending"
            busy(reader, "workflow.resume", {"runId": run_id})
        busy(reader, "workflow.submit", submissions[0])
    finally:
        for _, marker in waiting:
            marker.touch()
    for index, future in enumerate(futures):
        result = future.result(timeout=15)
        assert result["status"]["status"] == "waiting_approval"
        assert reader.call("workflow.submit", submissions[index]) == result
        assert result["runId"] == waiting[index][0]
    assert len(list((Path(directory) / "runs").iterdir())) == 2

"""Prepare a batch or normalize records under a fixed import policy."""

import json
from pathlib import Path
import sys


def text(value):
    return isinstance(value, str) and bool(value.strip())


def recoverable(record):
    return text(record.get("id")) and "title" not in record and text(record.get("summary"))


def normalize(records, allow_legacy):
    delivered = []
    quarantined = []
    for record in records:
        title = record.get("title")
        if allow_legacy and recoverable(record):
            title = record["summary"]
        if text(record.get("id")) and text(title):
            delivered.append({"id": record["id"], "title": title})
        else:
            quarantined.append(record)
    return {"delivered": delivered, "quarantined": quarantined}


mode, input_path, output_path = sys.argv[1:]
data = json.loads(Path(input_path).read_text())
if mode == "prepare":
    result = {"records": data, "hasLegacy": any(recoverable(record) for record in data)}
elif mode in {"standard", "legacy"}:
    result = normalize(data["records"], allow_legacy=mode == "legacy")
else:
    raise ValueError("Unknown importer mode")
Path(output_path).write_text(json.dumps(result) + "\n")

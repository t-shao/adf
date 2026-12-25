"""Owner-only projection of a sealed ADF attempt to ATIF v2 trajectories on stdout."""

import hashlib
import io
import itertools
import json
import sys
from datetime import datetime

try:
    import atif
    import pydantic  # Required by the official v2 document models.
    from atif import adapters
    from atif.adapters.antigravity_cli.parser import (
        INTERNAL_STEP_TYPES,
        normalize_agy_timestamp,
        parse_tool_header_timestamps,
    )
    from atif.v2 import ContentPart, FinalMetrics
except ImportError:
    sys.exit(2)


def as_text(value):
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def child_trajectory(root, native_id, name, action_id, role=None):
    if not native_id or native_id == root:
        raise ValueError("Invalid child conversation")
    parent = {
        "parent_trajectory_id": root,
        "parent_reason": "subagent",
        "agent": {"name": name, "role": role},
    }
    if action_id:
        parent["parent_action_id"] = action_id
    return {"trajectory_id": native_id, "trajectory": parent}


def codex_events(raw, records, evidence):
    options = adapters.ConvertOptions(
        session_id=evidence["runId"], trajectory_id=evidence["attemptId"]
    )
    # 2.0.0 does not emit collab_tool_call events. Keep them in place between
    # SDK batches, using the original item IDs for both phases of a tool call.
    lines = None
    first = 0
    supported = {
        "agent_message",
        "assistant_message",
        "user_message",
        "reasoning",
        "error",
        "command_execution",
        "mcp_tool_call",
        "file_change",
        "todo_list",
        "web_search",
        "collab_tool_call",
    }
    for index, row in enumerate(records):
        item = row.get("item", {})
        if row.get("thread_id") and row["thread_id"] != evidence.get("nativeSessionId"):
            raise ValueError("Mixed Codex conversations")
        if row["type"] == "item.completed" and item.get("type") not in supported:
            evidence.setdefault("unmappedLines", []).append(index + 1)
        if item.get("type") != "collab_tool_call":
            continue
        if lines is None:
            lines = raw.splitlines(keepends=True)
        yield from codex_batch(b"".join(lines[first:index]), records[first:index], options)
        first = index + 1
        action = {
            "action_id": item["id"],
            "type": "tool",
            "name": item["tool"],
            "arguments": {
                key: item[key]
                for key in ("prompt", "receiver_thread_ids")
                if item.get(key) is not None
            },
        }
        if row["type"] == "item.completed":
            action["errored"] = item["status"] == "failed"
            if "agents_states" in item:
                action["output"] = [{"text": as_text(item["agents_states"])}]
        yield {"action": action}
        if item["tool"] == "spawn_agent" and row["type"] == "item.completed":
            for native_id in item["receiver_thread_ids"]:
                yield child_trajectory(evidence["attemptId"], native_id, "codex", item["id"])
    if lines is None:
        yield from codex_batch(raw, records, options)
    else:
        yield from codex_batch(b"".join(lines[first:]), records[first:], options)


def codex_batch(raw, records, options):
    if not any(row["type"] not in ("thread.started", "turn.started") for row in records):
        return
    if all(row["type"] in ("turn.failed", "error") for row in records):
        for row in records:
            message = row.get("message") or row["error"]["message"]
            yield {
                "step": {
                    "source": "system",
                    "error": {"message": message},
                    "stop_reason": "errored",
                }
            }
        return
    completed = {
        row["item"]["id"]: row["item"] for row in records if row.get("type") == "item.completed"
    }
    usage = iter(
        row["usage"] for row in records if row.get("type") == "turn.completed" and row.get("usage")
    )
    stream = adapters.iter_events_bytes(raw, from_format="codex", options=options)
    for record in stream:
        event = record["event"]
        if metrics := event.get("step", {}).get("metrics"):
            tokens = next(usage, {})
            if "cache_write_input_tokens" in tokens:
                metrics["cache_write_tokens"] = tokens["cache_write_input_tokens"]
        action = event.get("action", {})
        item = completed.get(action.get("action_id"), {})
        # The SDK drops empty stdout, defaults a missing exit to success and
        # synthesizes "ok" for file changes. Keep observed values only.
        if "errored" in action:
            if item.get("type") == "command_execution":
                if isinstance(item.get("aggregated_output"), str):
                    action["output"] = [{"text": item["aggregated_output"]}]
                if item.get("status") == "declined":
                    action.update(errored=True, error={"code": "declined"})
                elif item.get("exit_code") is None and item.get("status") not in (
                    "completed",
                    "failed",
                ):
                    action.pop("errored")
            elif item.get("type") == "mcp_tool_call":
                # The SDK substitutes the error object when the call has no result.
                if item.get("result") is None:
                    action.pop("output", None)
                elif item["result"] == "":
                    action["output"] = [{"text": ""}]
            elif item.get("type") in ("file_change", "todo_list"):
                action.pop("output", None)
                action.pop("error", None)
            elif item.get("type") == "web_search" and "results" in item:
                action["output"] = [{"text": as_text(item["results"])}]
            error = item.get("error")
            if not error and item.get("type") == "file_change" and item.get("status") == "failed":
                error = item.get("message")
            if error:
                message = error.get("message") if isinstance(error, dict) else error
                if message is not None:
                    action["error"] = {"message": as_text(message)}
        yield event


def agy_metrics(step):
    usage = step.get("usage") or {}
    metrics = {
        name: usage[name]
        for name in ("input_tokens", "output_tokens", "cache_read_tokens")
        if name in usage
    }
    # AGY stream-json reports uncached input separately, even when total_tokens
    # is present. ATIF counts cache reads in the input total.
    if "input_tokens" in metrics:
        metrics["input_tokens"] += usage.get("cache_read_tokens", 0)
    if "thinking_tokens" in usage:
        metrics["reasoning_tokens"] = usage["thinking_tokens"]
    if (step.get("duration_seconds") or 0) > 0:
        metrics["duration_ms"] = step["duration_seconds"] * 1000
    return metrics


def agy_action(step):
    info = step.get("tool_info", {})
    action = {
        "type": "tool",
        "action_id": f"agy-{step['step_index']}",
        "name": step.get("tool_name") or info.get("name"),
    }
    if "parameters" in info:
        action["arguments"] = info["parameters"]
    if "output" in info:
        action["output"] = [{"text": as_text(info["output"])}]
    if error := info.get("error"):
        action["errored"] = True
        action["error"] = (
            {"message": error.get("message"), "code": error.get("type")}
            if isinstance(error, dict)
            else {"message": as_text(error)}
        )
    elif step["state"] == "DONE":
        action["errored"] = False
    if metrics := agy_metrics(step):
        action["metrics"] = metrics
    return action


def legacy_agy_events(records, evidence):
    """Read previously sealed AGY stream-json. New attempts use the official adapter."""
    root = evidence["attemptId"]
    conversation = records[0].get("conversation_id")
    responded = False
    children = set()
    tool_names = {}
    for index, row in enumerate(records, 1):
        kind = row["event"]
        payload = row[kind]
        native = row.get("conversation_id") or payload.get("conversation_id")
        if native:
            conversation = conversation or native
            if native != conversation:
                raise ValueError("Mixed AGY conversations")
            evidence["nativeSessionId"] = native
        if kind == "init":
            if model := payload.get("model"):
                evidence["modelSource"] = "init.model"
                yield {"trajectory": {"agent": {"model": {"name": model}}}}
        elif kind == "result":
            status = {"SUCCESS": "completed", "INTERRUPTED": "cancelled"}.get(
                payload["status"], "failed"
            )
            if payload.get("finished_reason") == "interrupted":
                status = "cancelled"
            terminal = {"status": status}
            if payload.get("error"):
                terminal["error"] = {"message": as_text(payload["error"])}
            if not responded and "response" in payload and status == "completed":
                yield {"step": {"source": "agent", "content": [{"text": payload["response"]}]}}
            yield {"trajectory": terminal}
        elif kind == "step_update":
            step_type = payload["step_type"]
            if step_type == "agent_response":
                step = {"source": "agent"}
                if "text_delta" in payload:
                    step["content"] = [{"text": payload["text_delta"]}]
                    responded = True
                if metrics := agy_metrics(payload):
                    step["metrics"] = metrics
                    # Without this native index the SDK treats a text-free model
                    # turn as a late metrics update to the preceding tool call.
                    if "text_delta" not in payload:
                        step["extensions"] = {"org.adf.agy": {"step_index": payload["step_index"]}}
                yield {"step": step}
            elif step_type == "tool" or "subagent_info" in payload:
                action = agy_action(payload)
                key = action["action_id"]
                action["name"] = action["name"] or tool_names.get(key)
                if action["name"]:
                    if tool_names.setdefault(key, action["name"]) != action["name"]:
                        raise ValueError("Conflicting tool identity")
                    yield {"action": action}
                elif "subagent_info" not in payload:
                    evidence.setdefault("unmappedLines", []).append(index)
                for child in payload.get("subagent_info", {}).get("subagents", []):
                    native_id = child["conversation_id"]
                    if native_id in children or not native_id or native_id == conversation:
                        continue
                    children.add(native_id)
                    yield child_trajectory(
                        root,
                        native_id,
                        child.get("type_name") or "agy",
                        action["action_id"] if action["name"] else None,
                        child.get("role"),
                    )
            elif step_type == "checkpoint":
                if metrics := agy_metrics(payload):
                    yield {
                        "step": {
                            "source": "system",
                            "metrics": metrics,
                            "extensions": {"org.adf.agy": {"step_type": step_type}},
                        }
                    }
            elif step_type != "user_input":
                evidence.setdefault("unmappedLines", []).append(index)
        else:
            evidence.setdefault("unmappedLines", []).append(index)


def events(raw, records, evidence, prompt):
    runner = evidence["runner"]["id"]
    root = evidence["attemptId"]
    if runner == "codex":
        stream = codex_events(raw, records, evidence)
    elif runner == "agy":
        stream = legacy_agy_events(records, evidence)
    else:
        raise ValueError("Unsupported agent")

    def patches():
        agent = {"name": runner, "version": evidence["agentVersion"], "role": evidence["role"]}
        yield {"trajectory": {"agent": agent}}
        if prompt is not None:
            yield {"step": {"source": "user", "content": [{"text": prompt}]}}
        yield from stream

    for seq, patch in enumerate(patches(), 1):
        trajectory = patch.pop("trajectory_id", root)
        # The internal fold requires a timestamp. Use the actual observation window
        # start as a stable ordering anchor only. It is never emitted as a step time.
        patch.update(seq=seq, timestamp=evidence["startedAt"])
        patch["event_id"] = f"adf-{seq}"
        yield {
            "type": "event",
            "session_id": evidence["runId"],
            "trajectory_id": trajectory,
            "event": patch,
        }


def observed_agy_output(action, result):
    body = result.get("content")
    if isinstance(body, str):
        # The SDK starts a tool at the planner response even when AGY recorded
        # the actual creation time. Only use a header within the known interval.
        created, completed, body = parse_tool_header_timestamps(body)
        if created and completed and completed == action.end_time and action.start_time:
            start = datetime.fromisoformat(created)
            if (
                datetime.fromisoformat(action.start_time)
                <= start
                <= datetime.fromisoformat(completed)
            ):
                action.start_time = created
    if body is None or body == "":
        # The SDK falls back to the error message for absent and empty text.
        action.output = [part for part in action.output if part.type != "text"]
        if body == "":
            action.output.insert(0, ContentPart(type="text", text=""))
        elif not action.output:
            action.model_fields_set.discard("output")
    if action.error and not result.get("error") and action.error.message == f"{action.name} failed":
        action.error = None


def observed_agy_results(root, records):
    # The adapter collapses absent and explicitly empty returns. Only repair a
    # known call ID or a single adjacent call, never guess between parallel tools.
    actions = {action.action_id: action for step in root.steps for action in step.actions}
    for previous, result in itertools.pairwise(records):
        # Official fixtures use SYSTEM. AGY 1.5.31 reports file results as MODEL/GENERIC.
        source, kind = result.get("source"), result.get("type")
        if kind in INTERNAL_STEP_TYPES or (
            source != "SYSTEM" and (source, kind) != ("MODEL", "GENERIC")
        ):
            continue
        identifier = result.get("tool_call_id") or result.get("call_id")
        calls = previous.get("tool_calls") or []
        if not identifier and len(calls) == 1:
            call = calls[0]
            identifier = (
                call.get("id")
                or call.get("call_id")
                or call.get("tool_call_id")
                or f"antigravity-cli-{previous['step_index']}-0"
            )
        action = actions.get(identifier)
        if action and action.errored is not None:
            observed_agy_output(action, result)
    return any(action.errored is None for action in actions.values())


def native_agy(raw, records, evidence):
    """Give the SDK private bytes and a filename hint only. Never scan a session store."""
    session = evidence["nativeSessionId"]
    options = adapters.ConvertOptions(
        filename=f"brain/{session}/.system_generated/logs/transcript_full.jsonl",
        session_id=evidence["runId"],
        trajectory_id=evidence["attemptId"],
    )
    # The SDK pairs unnamed parallel returns by position. Never silently reorder
    # records into an apparently valid but misattributed tool result.
    indexes = [row["step_index"] for row in records]
    if any(current < previous for previous, current in itertools.pairwise(indexes)):
        raise ValueError("Out-of-order AGY transcript")
    doc = adapters.load_bytes(raw, from_format="antigravity-cli", options=options)
    (root,) = doc.trajectories
    if root.trajectory_id != evidence["attemptId"] or root.session_id != evidence["runId"]:
        raise ValueError("AGY attempt mismatch")
    agent = root.trajectory.agent
    agent.name, agent.version, agent.role = "agy", evidence["agentVersion"], evidence["role"]
    if agent.model:
        evidence["modelSource"] = "transcript.model"
    # The adapter treats EOF as success, even after a tool call without a result.
    # Only the same CLI's terminal status can establish completion.
    status = {"SUCCESS": "completed", "INTERRUPTED": "cancelled", "ERROR": "failed"}
    fallback = {"stopped": "cancelled", "failed": "failed"}.get(evidence["state"], "incomplete")
    root.trajectory.status = status.get(evidence.get("nativeStatus"), fallback)
    pending = observed_agy_results(root, records)
    if (pending or evidence.get("partialTailBytes")) and root.trajectory.status == "completed":
        root.trajectory.status = "incomplete"
    # Missing row clocks make the SDK interpolate or default to the Unix epoch.
    times = [
        normalize_agy_timestamp(row.get("created_at") or row.get("timestamp")) for row in records
    ]
    if all(t and not t.startswith("1970-") for t in times):
        evidence["eventTimes"] = "transcript"
    return doc


def observed_only(doc, evidence, reported):
    # Never recursively strip user arguments or tool output named start_time, etc.
    doc.meta.manifest = None
    native_times = evidence["eventTimes"] == "transcript"

    def clean(entity, root):
        if not native_times:
            entity.start_time = entity.end_time = None
        if totals := entity.final_metrics:
            totals.total_duration_ms = totals.total_llm_calls = None
        if root and reported:
            # Native terminal totals include omitted internal steps. Do not add them
            # to the folded step totals or attribute them to a referenced subagent.
            if totals is None:
                totals = entity.final_metrics = FinalMetrics()
            for field, value in reported.items():
                setattr(totals, f"total_{field}", value)

    for session in doc.sessions:
        clean(session.session, True)
    for record in doc.trajectories:
        trajectory = record.trajectory
        root = record.trajectory_id == evidence["attemptId"]
        clean(trajectory, root)
        if root and trajectory.status == "running":
            trajectory.status = {"stopped": "cancelled", "failed": "failed"}.get(
                evidence["state"], "incomplete"
            )
        elif trajectory.status == "running":
            # A spawn reference does not attest to a child's status or steps.
            trajectory.status = None
        for step in record.steps:
            if not native_times:
                step.start_time = step.end_time = None
                for action in step.actions:
                    action.start_time = action.end_time = None


def convert(raw, evidence, prompt=None):
    if (
        evidence["partition"] != "development"
        or evidence["bytes"] != len(raw)
        or hashlib.sha256(raw).hexdigest() != evidence["digest"]
        or (
            prompt is not None
            and hashlib.sha256(prompt.encode()).hexdigest() != evidence["promptDigest"]
        )
    ):
        raise ValueError("Observation mismatch")
    evidence = dict(evidence)
    records = []
    for line in io.BytesIO(raw):
        if len(records) >= 65536:
            raise ValueError("Too many events")
        try:
            records.append(json.loads(line))
        except (json.JSONDecodeError, UnicodeDecodeError):
            interrupted = evidence.get("timedOut") or evidence["state"] in ("failed", "stopped")
            if line.endswith(b"\n") or not interrupted:
                raise
            evidence["partialTailBytes"] = len(line)
            raw = raw[: -len(line)]
    if not records:
        raise ValueError("No complete events")
    evidence["sdk"] = atif.__version__
    evidence["eventTimes"] = "unavailable"
    if evidence.get("format") == "antigravity-cli":
        if evidence["runner"]["id"] != "agy":
            raise ValueError("Wrong runner for AGY transcript")
        doc = native_agy(raw, records, evidence)
    else:
        native = records[0].get("thread_id") or records[0].get("conversation_id")
        if native:
            evidence["nativeSessionId"] = native
        doc = adapters.consolidate_events(events(raw, records, evidence, prompt))
    # The SDK snapshots meta before iterating. Include provenance discovered in the stream.
    doc.meta.extensions = {"org.adf.evidence": evidence}
    doc = atif.normalize_document_actions(doc, atif.BuiltinActionNormalizer())
    reported = {}
    if (
        not evidence.get("format")
        and evidence["runner"]["id"] == "agy"
        and records[-1].get("event") == "result"
    ):
        reported = agy_metrics(records[-1]["result"])
    observed_only(doc, evidence, reported)
    output = atif.dumps(doc)
    if any(f.severity == atif.Severity.ERROR for f in atif.validate(output)):
        raise ValueError("Invalid ATIF")
    return output


if __name__ == "__main__":
    if (
        atif.__version__ != "2.0.0"
        or atif.SCHEMA_VERSION != "ATIF-v2.0"
        or not pydantic.__version__.startswith("2.")
    ):
        sys.exit(2)
    try:
        header = json.loads(sys.stdin.buffer.readline())
        sys.stdout.buffer.write(convert(sys.stdin.buffer.read(), **header))
    except Exception:  # noqa: BLE001
        # Decoder exceptions include untrusted tool output. Never log it.
        sys.exit(1)

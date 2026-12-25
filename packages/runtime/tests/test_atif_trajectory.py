"""Offline conformance tests. Pass a pinned upstream ATIF checkout as argv[1]."""

import hashlib
import json
import sys
import unittest
from io import BytesIO
from pathlib import Path

import atif
from atif import adapters
from atif.errors import UnsupportedFormatError
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from atif_trajectory import convert


def validator(checkout):
    source = Path(checkout) / "spec" / "v2.0" / "schema"
    schemas = [json.loads(path.read_bytes()) for path in source.glob("*.schema.json")]
    registry = Registry().with_resources(
        (schema["$id"], Resource.from_contents(schema)) for schema in schemas
    )
    record = next(schema for schema in schemas if "atif-record" in schema["$id"])
    return Draft202012Validator(record, registry=registry)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def jsonl(records):
    return b"".join(json.dumps(row).encode() + b"\n" for row in records)


def native_fixture(name):
    return [json.loads(line) for line in (fixtures / f"{name}.jsonl").read_bytes().splitlines()]


def step(index, kind, state="DONE", **data):
    return {
        "event": "step_update",
        "step_update": {
            "step_index": index,
            "step_type": kind,
            "state": state,
            "conversation_id": "synthetic",
            **data,
        },
    }


def item(index, kind, **data):
    return {"type": "item.completed", "item": {"id": index, "type": kind, **data}}


thread = {"type": "thread.started", "thread_id": "synthetic"}
end = {"type": "turn.completed", "usage": {"input_tokens": 12, "output_tokens": 4}}
init = {"event": "init", "conversation_id": "synthetic", "init": {"model": "test"}}
success = {"event": "result", "result": {"status": "SUCCESS", "response": "done"}}


class Projection(unittest.TestCase):
    def checked_rows(self, wire):
        self.assertEqual(atif.validate_bytes(wire), [])
        rows = [json.loads(line) for line in wire.splitlines()]
        for row in rows:
            schema.validate(row)
        return rows

    def project(self, agent, records, state="completed", tail=b"", **overrides):
        raw = jsonl(records) + tail
        prompt = "authorized synthetic prompt"
        evidence = {
            "runId": "run",
            "attemptId": "attempt",
            "partition": "development",
            "agentVersion": "fixture",
            "runner": {"id": agent, "version": 1},
            "role": "generate",
            "bytes": len(raw),
            "digest": digest(raw),
            "promptDigest": digest(prompt.encode()),
            "requestedModel": "request-only",
            "startedAt": "2026-12-24T05:51:00Z",
            "durationMs": 138.2,
            "state": state,
            **overrides,
        }
        wire = convert(raw, evidence, prompt)
        self.assertEqual(wire, convert(raw, evidence, prompt))
        rows = self.checked_rows(wire)
        self.meta = rows[0]["meta"]["extensions"]["org.adf.evidence"]
        self.steps = [r["step"] for r in rows if r["type"] == "step"]
        self.actions = [action for s in self.steps for action in s.get("actions", [])]
        self.trajectories = {
            r["trajectory_id"]: r["trajectory"] for r in rows if r["type"] == "trajectory"
        }
        self.root = self.trajectories["attempt"]
        self.assertEqual(self.root["agent"]["role"], "generate")
        self.assertEqual(self.steps[0]["source"], "user")
        self.assertEqual(self.steps[0]["content"][0]["text"], prompt)
        for entry in [*self.steps, *self.actions, *self.trajectories.values()]:
            self.assertNotIn("start_time", entry)
            self.assertNotIn("end_time", entry)
            if "total_duration_ms" in entry.get("final_metrics", {}):
                self.assertGreater(entry["final_metrics"]["total_duration_ms"], 0)
        self.assertEqual(self.meta["digest"], digest(raw))
        self.assertEqual(self.meta["durationMs"], 138.2)
        return wire

    def test_codex_keeps_tool_identity_error_and_empty_output(self):
        self.project(
            "codex",
            [
                thread,
                item(
                    "first",
                    "command_execution",
                    command="printf foo",
                    aggregated_output="foo\n",
                    exit_code=0,
                    status="completed",
                ),
                item(
                    "second",
                    "command_execution",
                    command="false",
                    aggregated_output="",
                    exit_code=7,
                    status="failed",
                ),
                item("third", "command_execution", command="declined", status="declined"),
                item("last", "agent_message", text="done"),
                end,
            ],
        )
        self.assertNotIn("model", self.root["agent"])
        self.assertEqual([a["errored"] for a in self.actions], [False, True, True])
        self.assertEqual(self.actions[0]["output"][0]["text"], "foo\n")
        self.assertEqual(self.actions[1]["output"][0]["text"], "")
        self.assertNotIn("output", self.actions[2])
        self.assertEqual(self.actions[1]["canonical"]["shell_command"]["exit_code"], 7)
        self.assertEqual(self.actions[2]["error"]["code"], "declined")

    def test_codex_mcp_distinguishes_an_error_from_an_explicit_empty_return(self):
        tool = {"server": "fixture", "tool": "ask", "arguments": {}}
        self.project(
            "codex",
            [
                thread,
                item("absent", "mcp_tool_call", status="failed", error={"message": "denied"}, **tool),
                item("empty", "mcp_tool_call", status="completed", result="", **tool),
                end,
            ],
        )
        absent, empty = self.actions
        self.assertTrue(absent["errored"])
        self.assertEqual(absent["error"]["message"], "denied")
        self.assertNotIn("output", absent)
        self.assertFalse(empty["errored"])
        self.assertEqual(empty["output"], [{"type": "text", "text": ""}])

    def test_codex_does_not_collapse_equal_outcomes(self):
        data = "long-" + "长" * 30000
        self.project(
            "codex",
            [
                thread,
                *[
                    item(
                        key,
                        "mcp_tool_call",
                        status="completed",
                        server="fixture",
                        tool=key,
                        arguments={"start_time": "supplied", "duration_ms": 0},
                        result={"content": [{"type": "text", "text": data}]},
                    )
                    for key in ["first", "second"]
                ],
                end,
            ],
        )
        self.assertNotEqual(self.actions[0]["name"], self.actions[1]["name"])
        self.assertEqual(self.actions[0]["arguments"]["duration_ms"], 0)
        for action in self.actions:
            self.assertEqual(json.loads(action["output"][0]["text"])["content"][0]["text"], data)

    def test_codex_subagent_and_failure(self):
        self.project(
            "codex",
            [
                thread,
                item("p", "agent_message", text="calling"),
                item(
                    "c",
                    "collab_tool_call",
                    tool="spawn_agent",
                    status="completed",
                    sender_thread_id="synthetic",
                    receiver_thread_ids=["child"],
                    agents_states={"child": {"status": "pending_init"}},
                ),
                item("q", "agent_message", text="observed"),
                end,
            ],
        )
        self.assertEqual(self.trajectories["child"]["parent_action_id"], "c")
        self.assertNotIn("status", self.trajectories["child"])
        self.project(
            "codex", [thread, {"type": "turn.failed", "error": {"message": "x"}}], state="failed"
        )
        self.assertEqual(self.root["status"], "failed")

    def native(self, records, tail=b""):
        # The UUID is a filename hint only. Never discover sessions on the host.
        conversation = "11111111-1111-4111-8111-111111111111"
        path = f"brain/{conversation}/.system_generated/logs/transcript_full.jsonl"
        raw = jsonl(records) + tail
        options = adapters.ConvertOptions(filename=path)
        doc = adapters.load_bytes(raw, from_format="antigravity-cli", options=options)
        # Exercise Harbor's two-stage conversion entirely in memory.
        events = BytesIO()
        result = BytesIO()
        adapters.convert_stream(
            BytesIO(raw),
            events,
            from_format="antigravity-cli",
            to_format="atif-e@2.0",
            options=options,
        )
        self.assertEqual(atif.validate_bytes(events.getvalue()), [])
        events.seek(0)
        adapters.convert_stream(events, result, from_format="atif-e@2.0")
        self.assertEqual(result.getvalue(), atif.dumps(doc))
        rows = self.checked_rows(result.getvalue())
        (root,) = [row for row in rows if row["type"] == "trajectory"]
        self.assertEqual((root["session_id"], root["trajectory_id"]), (conversation, conversation))
        steps = [row["step"] for row in rows if row["type"] == "step"]
        return root["trajectory"], [
            action for entry in steps for action in entry.get("actions", [])
        ]

    def bound_transcript(self, rows, status=None, state="completed", tail=b""):
        raw = jsonl(rows) + tail
        evidence = {
            "runId": "run",
            "attemptId": "attempt",
            "partition": "development",
            "agentVersion": "1.5.31",
            "runner": {"id": "agy", "version": 1},
            "role": "generate",
            "bytes": len(raw),
            "digest": digest(raw),
            "state": state,
            "format": "antigravity-cli",
            "nativeSessionId": "11111111-1111-4111-8111-111111111111",
        }
        if status is not None:
            evidence["nativeStatus"] = status
        result = convert(raw, evidence)
        self.assertEqual(convert(raw, evidence), result)
        records = self.checked_rows(result)
        self.meta = records[0]["meta"]["extensions"]["org.adf.evidence"]
        (root,) = [r for r in records if r["type"] == "trajectory"]
        self.assertEqual((root["session_id"], root["trajectory_id"]), ("run", "attempt"))
        self.steps = [row["step"] for row in records if row["type"] == "step"]
        self.actions = [a for step in self.steps for a in step.get("actions", [])]
        return root["trajectory"]

    def test_official_agy_projection_preserves_model_timing_and_error(self):
        rows = native_fixture("rich_session")
        root = self.bound_transcript(rows, "SUCCESS")
        self.assertEqual(root["status"], "completed")
        self.assertEqual(root["agent"]["role"], "generate")
        self.assertEqual(root["agent"]["version"], "1.5.31")
        self.assertEqual(root["agent"]["model"]["name"], rows[3]["model"])
        self.assertEqual(self.meta["eventTimes"], "transcript")
        self.assertEqual(self.steps[0]["start_time"], rows[1]["created_at"])
        self.assertEqual([a["errored"] for a in self.actions], [False, True, False])
        self.assertEqual(self.actions[1]["canonical"]["shell_command"]["exit_code"], 1)
        self.assertEqual(self.actions[2]["arguments"], rows[7]["tool_calls"][0]["args"])
        rows[4], rows[5] = rows[5], rows[4]
        with self.assertRaises(ValueError):
            self.bound_transcript(rows, "SUCCESS")

    def test_official_agy_projection_never_infers_completion_from_eof(self):
        rows = native_fixture("minimal")[:2]
        for state, status, expected in (
            ("stopped", "INTERRUPTED", "cancelled"),
            ("stopped", None, "cancelled"),
            ("failed", "ERROR", "failed"),
            ("needs_recovery", None, "incomplete"),
        ):
            root = self.bound_transcript(rows, status, state)
            self.assertEqual(root["status"], expected)
            self.assertNotIn("output", self.actions[0])
        root = self.bound_transcript(rows, state="stopped", tail=b'{"step_index":')
        self.assertEqual(root["status"], "cancelled")
        self.assertEqual(self.meta["partialTailBytes"], 14)

    def test_official_agy_projection_distinguishes_truncated_empty_and_absent_output(self):
        rows = native_fixture("minimal")[:3]
        root = self.bound_transcript(rows[:2], "SUCCESS")
        self.assertEqual(root["status"], "incomplete")
        self.assertNotIn("output", self.actions[0])
        rows[-1]["content"] = ""
        self.bound_transcript(rows, "SUCCESS")
        self.assertEqual(self.actions[0]["output"][0]["text"], "")
        del rows[-1]["content"]
        rows[-1]["status"] = "ERROR"
        self.bound_transcript(rows, "ERROR", "failed")
        self.assertTrue(self.actions[0]["errored"])
        self.assertNotIn("output", self.actions[0])
        self.assertNotIn("error", self.actions[0])

    def test_official_agy_projection_discards_unobserved_times(self):
        for clock in (None, 0):
            rows = native_fixture("minimal")
            for row in rows:
                row.pop("model", None)
                row["created_at"] = clock
            root = self.bound_transcript(rows, "SUCCESS")
            self.assertEqual(self.meta["eventTimes"], "unavailable")
            self.assertNotIn("model", root["agent"])
            self.assertNotIn("total_duration_ms", root["final_metrics"])
            for entity in [root, *self.steps, *self.actions]:
                self.assertNotIn("start_time", entity)
                self.assertNotIn("end_time", entity)

    def test_agy_1531_generic_result_uses_the_tool_clock_and_body(self):
        # 1.5.31 emits MODEL/GENERIC for the file tools, even for a failed read.
        rows = native_fixture("minimal")[:3]
        rows[1]["tool_calls"] = [{"name": "read_file", "args": {"Path": "baseline"}}]
        rows[2].update(source="MODEL", type="GENERIC")
        del rows[2]["exit_code"]
        self.bound_transcript(rows, "SUCCESS")
        action = self.actions[0]
        self.assertEqual(self.steps[1]["start_time"], rows[1]["created_at"])
        self.assertEqual(action["start_time"], rows[2]["created_at"])
        self.assertEqual(action["end_time"], "2026-10-30T10:00:04Z")
        self.assertEqual(action["output"][0]["text"], "1 passed in 0.12s")
        rows[2]["content"] = ""
        self.bound_transcript(rows, "SUCCESS")
        self.assertEqual(self.actions[0]["output"][0]["text"], "")
        del rows[2]["content"]
        rows[2]["status"] = "ERROR"
        self.bound_transcript(rows, "ERROR", "failed")
        self.assertTrue(self.actions[0]["errored"])
        self.assertNotIn("output", self.actions[0])
        self.assertNotIn("error", self.actions[0])

    def test_agy_error_message_does_not_imply_a_tool_output(self):
        rows = native_fixture("minimal")[:3]
        rows[2].update(source="MODEL", type="GENERIC", status="ERROR", error="missing file")
        del rows[2]["exit_code"]
        del rows[2]["content"]
        self.bound_transcript(rows, "ERROR", "failed")
        self.assertEqual(self.actions[0]["error"]["message"], "missing file")
        self.assertNotIn("output", self.actions[0])
        rows[2]["content"] = ""
        self.bound_transcript(rows, "ERROR", "failed")
        self.assertEqual(self.actions[0]["output"][0]["text"], "")
        rows[2]["content"] = "missing file"
        self.bound_transcript(rows, "ERROR", "failed")
        self.assertEqual(self.actions[0]["output"][0]["text"], "missing file")

    def test_agy_native_tools_and_synthetic_stream(self):
        minimal, actions = self.native(native_fixture("minimal"))
        self.assertEqual(minimal["step_count"], 3)
        self.assertEqual(actions[0]["canonical"]["shell_command"]["exit_code"], 0)
        self.assertEqual(actions[0]["output"][0]["text"], "1 passed in 0.12s")
        rows = native_fixture("rich_session")
        root, actions = self.native(rows)
        self.assertEqual((root["status"], root["step_count"]), ("completed", 4))
        self.assertEqual(root["agent"]["model"]["name"], rows[3]["model"])
        self.assertEqual([action["errored"] for action in actions], [False, True, False])
        self.assertEqual(actions[1]["canonical"]["shell_command"]["exit_code"], 1)
        self.assertEqual(self.native(rows[:6])[0]["status"], "failed")

        # Re-express just the first two tool interactions as synthetic stream-json.
        stream = [init]
        for index, (call, result) in enumerate(zip(rows[3]["tool_calls"], rows[4:6], strict=True)):
            info = {
                "parameters": call["args"],
                "output": result["content"],
                "error": result.get("error"),
            }
            stream.append(step(index, "tool", tool_name=call["name"], tool_info=info))
        stream.append(success)
        with self.assertRaises(UnsupportedFormatError):
            self.native(stream)
        self.project("agy", stream)
        self.assertNotIn("exit_code", self.actions[1]["canonical"]["shell_command"])
        for native, mapped in zip(actions[:2], self.actions, strict=True):
            for key in ("name", "arguments", "output", "errored", "error"):
                self.assertEqual(native.get(key), mapped.get(key))

    def test_agy_native_reordered_results_need_call_ids(self):
        rows = native_fixture("rich_session")
        read, command = rows[4:6]
        read["step_index"], command["step_index"] = command["step_index"], read["step_index"]
        _, actions = self.native(rows)
        self.assertEqual([a["name"] for a in actions if a["errored"]], ["view_file"])
        for call, result in zip(rows[3]["tool_calls"], (read, command), strict=True):
            call["id"] = call["name"]
            result["tool_call_id"] = call["id"]
        _, actions = self.native(rows)
        self.assertEqual([a["name"] for a in actions if a["errored"]], ["run_command"])

    def test_agy_native_cancellation_depends_on_record_type(self):
        rows = native_fixture("minimal")
        planner = {**rows[-1], "status": "CANCELLED", "content": ""}
        tool = {**rows[2], "status": "CANCELLED", "content": "", "exit_code": None}
        self.assertEqual(self.native([*rows[:2], planner])[0]["status"], "cancelled")
        self.assertEqual(self.native([*rows[:2], tool])[0]["status"], "failed")
        self.project(
            "agy", [init, {"event": "result", "result": {"status": "INTERRUPTED"}}], state="stopped"
        )
        self.assertEqual(self.root["status"], "cancelled")

    def test_agy_native_unfinished_call_is_not_completion_evidence(self):
        rows = native_fixture("minimal")[:2]
        for tail in (b"", b'{"step_index":'):
            root, actions = self.native(rows, tail)
            self.assertEqual(root["status"], "completed")
            self.assertNotIn("output", actions[0])
            self.assertNotIn("errored", actions[0])
        active = step(1, "tool", "ACTIVE", tool_name="run_command")
        self.project("agy", [init, active], state="stopped", tail=b'{"event":')
        self.assertEqual(self.root["status"], "cancelled")
        self.assertEqual(self.meta["partialTailBytes"], 9)
        self.assertNotIn("output", self.actions[0])

    def test_agy_native_absent_fields(self):
        rows = native_fixture("rich_session")
        for row in rows:
            row.pop("created_at", None)
            row.pop("model", None)
        root, actions = self.native(rows)
        self.assertNotIn("model", root["agent"])
        self.assertEqual(actions[0]["start_time"], "1970-01-01T00:00:00Z")
        self.assertEqual(root["final_metrics"]["total_duration_ms"], 0)
        rows = native_fixture("minimal")[:3]
        rows[-1]["content"] = ""
        empty = self.native(rows)
        del rows[-1]["content"]
        self.assertEqual(empty, self.native(rows))
        self.assertNotIn("output", empty[1][0])

    def test_agy_stream_links_deltas_call_and_subagent(self):
        self.project(
            "agy",
            [
                init,
                step(0, "user_input"),
                step(1, "agent_response", "ACTIVE", text_delta="read "),
                step(1, "agent_response", text_delta="this"),
                step(
                    2,
                    "tool",
                    "ACTIVE",
                    tool_name="run_command",
                    tool_info={"parameters": {"CommandLine": "printf hello"}},
                ),
                step(2, "tool", tool_name="run_command", tool_info={"output": "hello\r\n"}),
                step(
                    3,
                    "tool",
                    tool_name="run_command",
                    tool_info={
                        "parameters": {"CommandLine": "false"},
                        "error": {"type": "failed", "message": "fixture"},
                    },
                ),
                step(
                    4,
                    "tool",
                    tool_name="invoke_subagent",
                    subagent_info={
                        "subagents": [
                            {
                                "type_name": "worker",
                                "role": "inspector",
                                "conversation_id": "child",
                                "log_uri": "file:///ignored",
                            }
                        ]
                    },
                ),
                step(5, "agent_response", text_delta="done", usage={"input_tokens": 8}),
                step(6, "checkpoint", usage={"input_tokens": 1}),
                success,
            ],
        )
        self.assertEqual(self.root["agent"]["model"]["name"], "test")
        self.assertEqual(self.steps[1]["content"][0]["text"], "read this")
        self.assertEqual(len(self.actions), 3)
        self.assertEqual(self.actions[0]["output"][0]["text"], "hello\r\n")
        self.assertEqual(self.actions[0]["canonical"]["type"], "shell_command")
        self.assertEqual(self.actions[1]["error"]["message"], "fixture")
        self.assertTrue(self.actions[1]["errored"])
        self.assertEqual(self.trajectories["child"]["parent_trajectory_id"], "attempt")
        self.assertEqual(self.trajectories["child"]["parent_action_id"], "agy-4")
        self.assertNotIn("status", self.trajectories["child"])
        self.assertEqual(self.root["final_metrics"]["total_input_tokens"], 9)

    def test_agy_keeps_partial_tool_identity_and_rejects_mixed_streams(self):
        active = step(
            1,
            "tool",
            "ACTIVE",
            tool_name="run_command",
            tool_info={"parameters": {"CommandLine": "echo"}},
        )
        done = step(1, "tool", tool_info={"output": ""}, duration_seconds=0.07)
        self.project("agy", [init, active, done, step(2, "unknown_kind"), success])
        self.assertEqual(self.actions[0]["name"], "run_command")
        self.assertEqual(self.actions[0]["arguments"], {"CommandLine": "echo"})
        self.assertEqual(self.actions[0]["output"][0]["text"], "")
        self.assertEqual(self.actions[0]["metrics"]["duration_ms"], 70)
        self.assertEqual(self.meta["modelSource"], "init.model")
        self.assertEqual(self.meta["unmappedLines"], [4])
        with self.assertRaises(ValueError):
            self.project("agy", [init, active, step(1, "tool", tool_name="other"), success])
        with self.assertRaises(ValueError):
            self.project("agy", [init, {**init, "conversation_id": "other"}])

    def test_codex_marks_unmapped_items_and_keeps_file_failures(self):
        self.project(
            "codex",
            [
                thread,
                item("n", "new_item"),
                item("f", "file_change", status="failed", changes=[], message="no file"),
                end,
            ],
        )
        self.assertTrue(self.actions[0]["errored"])
        self.assertNotIn("output", self.actions[0])
        self.assertEqual(self.actions[0]["error"]["message"], "no file")
        self.assertEqual(self.meta["unmappedLines"], [2])
        with self.assertRaises(ValueError):
            self.project("codex", [thread, {**thread, "thread_id": "different"}])

    def test_agy_real_stream_counts_cache_and_keeps_text_free_model_turns(self):
        first = {"input_tokens": 10, "output_tokens": 2, "cache_read_tokens": 0}
        second = {"input_tokens": 3, "output_tokens": 2, "cache_read_tokens": 9, "total_tokens": 5}
        self.project(
            "agy",
            [
                init,
                step(1, "agent_response", usage=first),
                step(2, "tool", "ACTIVE", tool_name="read_file"),
                step(2, "tool", tool_name="read_file", tool_info={"output": "ok"}),
                step(3, "agent_response", usage=second),
                step(4, "tool", "ACTIVE", tool_name="write_file"),
                step(4, "tool", tool_name="write_file"),
                {
                    "event": "result",
                    "result": {
                        "status": "ERROR",
                        "error": "interrupted",
                        "finished_reason": "interrupted",
                        "usage": {"input_tokens": 13, "output_tokens": 4, "cache_read_tokens": 9},
                    },
                },
            ],
            state="stopped",
        )
        self.assertEqual(self.root["status"], "cancelled")
        self.assertEqual(self.root["error"]["message"], "interrupted")
        self.assertEqual(self.root["final_metrics"]["total_input_tokens"], 22)
        self.assertEqual([s["metrics"]["input_tokens"] for s in self.steps[1:]], [10, 12])
        self.assertEqual([a["name"] for a in self.actions], ["read_file", "write_file"])
        self.assertNotIn("output", self.actions[1])

    def test_agy_uses_terminal_usage_once_but_never_zero_duration(self):
        result = {
            **success["result"],
            "duration_seconds": 1.25,
            "usage": {"input_tokens": 32, "output_tokens": 9, "thinking_tokens": 2},
        }
        records = [
            init,
            step(1, "agent_response", text_delta="done", usage={"input_tokens": 32}),
            {"event": "result", "result": result},
        ]
        self.project("agy", records)
        totals = self.root["final_metrics"]
        self.assertEqual(totals["total_input_tokens"], 32)
        self.assertEqual(totals["total_output_tokens"], 9)
        self.assertEqual(totals["total_reasoning_tokens"], 2)
        self.assertEqual(totals["total_duration_ms"], 1250)
        self.assertNotIn("total_llm_calls", totals)
        result["duration_seconds"] = 0
        self.project("agy", records)
        self.assertNotIn("total_duration_ms", self.root["final_metrics"])

    def test_agy_explicit_zero_usage_without_steps(self):
        failure = {
            "status": "ERROR",
            "num_turns": 0,
            "duration_seconds": 0,
            "usage": {
                "input_tokens": 0,
                "output_tokens": 0,
                "cache_read_tokens": 0,
                "thinking_tokens": 0,
            },
        }
        self.project("agy", [{"event": "result", "result": failure}], state="stopped")
        totals = self.root["final_metrics"]
        self.assertEqual(totals["total_input_tokens"], 0)
        self.assertNotIn("total_duration_ms", totals)
        self.assertEqual(len(self.steps), 1)

    def test_error_before_init_and_partial_cancellation(self):
        self.project(
            "agy",
            [
                {
                    "event": "result",
                    "result": {
                        "status": "ERROR",
                        "error": "authentication required",
                        "num_turns": 0,
                    },
                }
            ],
            state="failed",
        )
        self.assertEqual(self.root["status"], "failed")
        self.assertEqual(self.actions, [])
        self.assertEqual(len(self.steps), 1)
        self.project("codex", [thread, {"type": "turn.started"}], state="stopped", tail=b'{"type":')
        self.assertEqual(self.meta["partialTailBytes"], 8)
        self.assertEqual(self.root["status"], "cancelled")

    def test_reject_malformed_or_wrong_authority(self):
        for overrides in (
            {"digest": "0" * 64},
            {"promptDigest": "0" * 64},
            {"partition": "holdout"},
            {"tail": b"broken"},
        ):
            with self.assertRaises(ValueError):
                self.project("agy", [init, success], **overrides)
        with self.assertRaises(ValueError):
            self.project(
                "agy",
                [
                    init,
                    {
                        "event": "result",
                        "result": {
                            "status": "SUCCESS",
                            "conversation_id": "other",
                        },
                    },
                ],
            )


if __name__ == "__main__":
    checkout = Path(sys.argv.pop(1))
    schema = validator(checkout)
    fixtures = checkout / "sdks/python/tests/adapters/fixtures/antigravity_cli"
    unittest.main()

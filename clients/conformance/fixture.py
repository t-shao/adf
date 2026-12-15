"""Deterministic, provider-free workflows for the client conformance matrix."""
import hashlib
import json
import sys


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def digest(value):
    return sha256(canonical(value).encode())


def edge(source, outcome, target, exit_graph=False):
    destination = ({"kind": "graph_outcome", "outcome": target} if exit_graph
                   else {"kind": "node", "nodeId": target})
    return {"id": f"{source}:{outcome}", "from": source, "outcome": outcome, "to": destination}


def graph(name, nodes, edges, outcomes=None):
    return {"id": name, "version": 1, "inputs": {}, "entryNodeId": next(iter(nodes)),
            "nodes": nodes, "edges": edges, "outcomes": outcomes or {"done": {"outputs": {}}}}


def bundle(root, *children):
    core = {"irVersion": "wf.ir/v1", "entry": digest(root),
            "graphs": {digest(item): item for item in (root, *children)}}
    return {**core, "bundleDigest": digest(core)}


def router(mode="explicit"):
    return {"kind": "exec", "runner": {"id": "builtin:router", "version": 1},
            "activationMode": mode, "inputs": {}, "outputs": {}, "outcomes": ["pass", "reject"],
            "config": {"source": {"kind": "parameter", "path": ["route", "score"]},
                       "rules": [{"op": "gte", "value": 10, "outcome": "pass"}],
                       "defaultOutcome": "reject"}}


def simple_workflow():
    return bundle(graph("simple", {"route": router()},
                        [edge("route", outcome, "done", True) for outcome in ("pass", "reject")]))


VERIFIER = (
    "import json,sys,pathlib\n"
    "score=int(pathlib.Path(sys.argv[1]).read_text())\n"
    "pathlib.Path(sys.argv[4]).write_text(json.dumps("
    "{'hardGatePassed':True,'metrics':{'score':score}}))\n"
).encode()

MANIFEST = canonical({
    "verifierDigest": sha256(VERIFIER), "testSetDigest": sha256(b"[]"),
    "referenceOutputDigest": sha256(b"[]"),
    "toolchain": {"version": "offline", "verifierExecutable": sys.executable},
    "compilerArgs": [], "metric": "score", "direction": "maximize", "aggregation": "single",
}).encode()
MANIFEST_DIGEST = sha256(MANIFEST)


def controlled_workflow(score, iterations=2):
    candidate = {"kind": "file"}
    report = {"kind": "eval-report"}
    generator = {
        "kind": "exec", "runner": {"id": "shell-exec", "version": 1},
        "activationMode": "explicit", "inputs": {}, "outputs": {"candidate": candidate},
        "outcomes": ["ok"],
        "config": {"executable": sys.executable,
                   "args": ["-c", f"from pathlib import Path; Path('candidate').write_text('{score}')"],
                   "outputSpecs": {"candidate": {"kind": "file", "relativePath": "candidate"}},
                   "successOutcome": "ok"},
    }
    evaluator = {
        "kind": "exec", "runner": {"id": "shell-evaluator", "version": 1},
        "inputs": {"candidate": {**candidate, "required": True}}, "outputs": {"report": report},
        "outcomes": ["ok"], "config": {"candidatePort": "candidate", "reportOutputPort": "report",
                                     "evalSpecDigest": MANIFEST_DIGEST, "passOutcome": "ok",
                                     "failOutcome": "ok"},
    }
    body = graph("body", {"pre": router("auto"), "G": generator, "E": evaluator},
                 [edge("pre", "pass", "G"), edge("pre", "reject", "G"),
                  edge("G", "ok", "E"), edge("E", "ok", "again", True)],
                 {"again": {"outputs": {"candidate": candidate, "report": report}}})
    loop = {
        "kind": "loop", "bodyGraphDigest": digest(body), "inputMap": {}, "carry": {},
        "budget": {"maxIterations": iterations}, "continueOutcomes": ["again"], "stopOutcomes": [],
        "selection": {"kind": "best_evaluated", "candidateBodyPort": "candidate",
                      "reportBodyPort": "report", "evalSpecDigest": MANIFEST_DIGEST,
                      "objectiveMetric": "score", "direction": "maximize",
                      "bestCandidateParentPort": "best", "bestReportParentPort": "bestReport"},
    }
    root = graph("root", {"search": loop}, [
        edge("search", "completed_with_incumbent", "done", True),
        edge("search", "target_met", "done", True),
        edge("search", "no_valid_candidate", "bad", True),
    ], {"done": {"outputs": {"best": candidate, "bestReport": report}}, "bad": {"outputs": {}}})
    return bundle(root, body)


def policy(*bundles):
    return {"trustedExecution": [
        {"runner": node["runner"], "nodeDigest": digest(node)}
        for workflow in bundles for item in workflow["graphs"].values()
        for node in item["nodes"].values()
        if node["kind"] == "exec" and node["runner"]["id"] != "builtin:router"
    ], "trustedEvaluators": [sha256(VERIFIER)]}


def run_params(run_id, workflow, **parameters):
    return {"runId": run_id, "runMode": "production", "bundle": workflow,
            "parameters": {"route": {"score": 12}, **parameters}, "entryArtifacts": {},
            "idempotencyKey": run_id}


def experiment(checkpoint):
    return {
        "experimentId": "conformance", "sourceRunId": "source",
        "sourceCheckpointId": checkpoint["checkpointId"],
        "sourceEventSeq": checkpoint["sourceEventSeq"],
        "sourceBundleDigest": checkpoint["sourceBundleDigest"],
        "targetLoopPath": [], "targetLoopNodeId": "search",
        "evalSpecManifestDigest": MANIFEST_DIGEST,
        "permissionPolicyDigest": digest({"trustedExecution": True}),
        "reportSelectionPolicy": "final_incumbent_fresh_only",
        "evalGateSpec": {"gateId": "score", "evalSpecDigest": MANIFEST_DIGEST,
                         "objectiveMetric": "score", "direction": "maximize", "minImprovement": 2},
    }

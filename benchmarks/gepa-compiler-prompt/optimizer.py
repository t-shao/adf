"""A GEPA subprocess with a development-only, line-delimited host interface."""
from importlib.metadata import version
import json
import sys

import gepa
from gepa.core.adapter import EvaluationBatch

EXPECTED_VERSION = "0.1.4"
DEVELOPMENT = "compiler-development"


class BudgetExhausted(Exception):
    """The owner's persistent ledger denied another charge."""


def send(message):
    print(json.dumps(message, allow_nan=False), flush=True)


def request(kind, **payload):
    send({"kind": kind, **payload})
    response = json.loads(sys.stdin.readline())
    if response["status"] == "budget":
        raise BudgetExhausted(kind)
    if response["status"] != "ok":
        raise RuntimeError("Owner callback failed")
    return response["value"]


class HostAdapter:
    propose_new_texts = None
    source_attempt = None

    def evaluate(self, batch, candidate, capture_traces=False):
        if batch != [DEVELOPMENT] or set(candidate) != {"prompt"}:
            raise ValueError("Expected one development item and one Prompt component")
        evaluation = request("evaluate", prompt=candidate["prompt"])
        feedback = {key: value for key, value in evaluation.items() if key != "attemptSlot"}
        return EvaluationBatch(
            outputs=[feedback],
            scores=[feedback["score"]],
            trajectories=[(feedback, evaluation.get("attemptSlot"))] if capture_traces else None,
        )

    def make_reflective_dataset(self, candidate, eval_batch, components_to_update):
        if components_to_update != ["prompt"]:
            raise ValueError("Unexpected reflection components")
        self.source_attempt = None
        [(feedback, self.source_attempt)] = eval_batch.trajectories
        return {"prompt": [{"Feedback": feedback}]}


class RpcLogger:
    def log(self, message):
        send({"kind": "log", "message": str(message)})


class ProposalRecorder:
    def on_proposal_end(self, event):
        updates = event["new_instructions"]
        if set(updates) != {"prompt"}:
            raise ValueError("A proposal may only change the Prompt component")
        request("proposal", prompt=updates["prompt"])


def optimize(config):
    installed = version("gepa")
    if installed != EXPECTED_VERSION:
        raise RuntimeError(f"Expected gepa=={EXPECTED_VERSION}, got {installed}")
    reflected = 0
    adapter = HostAdapter()

    def reflect(model_input):
        nonlocal reflected
        reflected += 1
        source_attempt = adapter.source_attempt
        adapter.source_attempt = None
        return request("reflect", modelInput=model_input, sourceAttempt=source_attempt)

    def deterministic_proposer(candidate, reflective_dataset, components_to_update):
        if components_to_update != ["prompt"]:
            raise ValueError("Unexpected proposal components")
        return {"prompt": reflect({"candidate": candidate, "feedback": reflective_dataset})}

    options = (
        {"custom_candidate_proposer": deterministic_proposer}
        if config["mode"] == "offline"
        else {"reflection_lm": reflect}
    )
    try:
        result = gepa.optimize(
            seed_candidate={"prompt": config["baselinePrompt"]},
            trainset=[DEVELOPMENT],
            valset=[DEVELOPMENT],
            adapter=adapter,
            callbacks=[ProposalRecorder()],
            logger=RpcLogger(),
            reflection_minibatch_size=1,
            skip_perfect_score=False,
            max_metric_calls=8,
            stop_callbacks=lambda _state: reflected >= config["reflectionRemaining"],
            track_best_outputs=False,
            display_progress_bar=False,
            seed=0,
            **options,
        )
        send({"kind": "done", "gepaVersion": installed, "gepaBest": result.best_candidate,
              "stop": "finished"})
    except BudgetExhausted:
        send({"kind": "done", "gepaVersion": installed, "stop": "owner_budget"})


if __name__ == "__main__":
    optimize(json.loads(sys.stdin.readline()))

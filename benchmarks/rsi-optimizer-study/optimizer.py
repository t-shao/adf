"""Development-only GEPA adapter. The owner charges each RPC before dispatch."""
from importlib.metadata import version
import json
import sys

import gepa
from gepa.core.adapter import EvaluationBatch


class BudgetExhausted(BaseException):
    """Stop even inside GEPA's retry handlers."""


def send(message):
    print(json.dumps(message, allow_nan=False), flush=True)


def request(kind, **payload):
    send({"kind": kind, **payload})
    response = json.loads(sys.stdin.readline())
    if response["status"] == "budget":
        raise BudgetExhausted()
    if response["status"] != "ok":
        raise RuntimeError("Owner callback failed")
    return response["value"]


class HostAdapter:
    propose_new_texts = None

    def evaluate(self, batch, candidate, capture_traces=False):
        if set(candidate) != {"prompt"}:
            raise ValueError("Expected one Prompt component")
        outputs = [request("evaluate", prompt=candidate["prompt"], taskId=task)
                   for task in batch]
        return EvaluationBatch(
            outputs=outputs,
            scores=[output["score"] for output in outputs],
            trajectories=list(zip(batch, outputs, strict=True)) if capture_traces else None,
        )

    def make_reflective_dataset(self, candidate, eval_batch, components_to_update):
        if components_to_update != ["prompt"]:
            raise ValueError("Unexpected reflection components")
        examples = []
        for task, output in eval_batch.trajectories:
            examples.append({
                "Inputs": {"taskId": task},
                "Generated Outputs": output["generatedSummary"],
                "Feedback": {key: value for key, value in output.items()
                             if key != "generatedSummary"},
            })
        return {"prompt": examples}


class RpcLogger:
    def log(self, message):
        send({"kind": "log", "message": str(message)})


class ProposalRecorder:
    def on_proposal_end(self, event):
        updates = event["new_instructions"]
        if set(updates) != {"prompt"}:
            raise ValueError("Unexpected proposal components")
        request("proposal", prompt=updates["prompt"])


def optimize(config):
    installed = version("gepa")
    if installed != "0.1.4":
        raise RuntimeError(f"Expected gepa==0.1.4, got {installed}")
    reflected = 0

    def reflect(model_input):
        nonlocal reflected
        reflected += 1
        return request("reflect", modelInput=model_input)

    def offline_proposer(candidate, reflective_dataset, components_to_update):
        if components_to_update != ["prompt"]:
            raise ValueError("Unexpected proposal components")
        return {"prompt": reflect({"candidate": candidate, "feedback": reflective_dataset})}

    if config["mode"] == "offline":
        options = {"custom_candidate_proposer": offline_proposer}
    elif config["mode"] == "real":
        options = {"reflection_lm": reflect}
    else:
        raise ValueError("Unexpected optimizer mode")
    trainset = config["devFeedback"]
    try:
        result = gepa.optimize(
            seed_candidate={"prompt": config["baselinePrompt"]},
            trainset=trainset,
            valset=config["devPareto"] or trainset,
            adapter=HostAdapter(),
            callbacks=[ProposalRecorder()],
            logger=RpcLogger(),
            reflection_minibatch_size=config["reflectionMinibatchSize"],
            use_merge=config["useMerge"],
            skip_perfect_score=False,
            max_metric_calls=config["maxMetricCalls"],
            stop_callbacks=lambda _state: reflected >= config["reflectionRemaining"],
            track_best_outputs=False,
            display_progress_bar=False,
            raise_on_exception=True,
            seed=0,
            **options,
        )
        send({"kind": "done", "gepaVersion": installed, "gepaBest": result.best_candidate,
              "stop": "finished"})
    except BudgetExhausted:
        send({"kind": "done", "gepaVersion": installed, "stop": "owner_budget"})


if __name__ == "__main__":
    optimize(json.loads(sys.stdin.readline()))

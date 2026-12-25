"""Offline contract test. Consume one verified development pair, without any LM or holdout."""

import json
import sys
from hashlib import sha256

import gepa
from gepa.core.adapter import EvaluationBatch

report = json.loads(sys.stdin.buffer.readline())
wire = sys.stdin.buffer.read()
records = [json.loads(line) for line in wire.splitlines()]
meta = records[0]["meta"]
evidence = meta["extensions"]["org.adf.evidence"]
evaluation = report["evalReport"]
assert meta["schema_version"] == "ATIF-v2.0" and evidence["partition"] == "development"
assert evaluation["generatorEnvelopeDigest"] == evidence["envelopeDigest"]
prompt = next(row["step"] for row in records if row["type"] == "step")
assert prompt["source"] == "user"
seed = {"prompt": prompt["content"][0]["text"]}
consumed = []


class DevelopmentAdapter:
    propose_new_texts = None

    def evaluate(self, batch, candidate, capture_traces=False):
        assert batch == ["development"] and candidate == seed
        return EvaluationBatch(
            outputs=[report],
            scores=[float(evaluation["hardGatePassed"])],
            trajectories=[wire] if capture_traces else None,
        )

    def make_reflective_dataset(self, candidate, eval_batch, components_to_update):
        assert candidate == seed and components_to_update == ["prompt"]
        return {
            "prompt": [
                {
                    "ATIF": eval_batch.trajectories[0].decode(),
                    "Feedback": eval_batch.outputs[0],
                }
            ]
        }


def observe(candidate, reflective_dataset, components_to_update):
    sample = reflective_dataset["prompt"][0]
    assert sample["Feedback"] == report and sample["ATIF"].encode() == wire
    consumed.append(sha256(sample["ATIF"].encode()).hexdigest())
    return candidate


class QuietLogger:
    def log(self, *args):
        pass


result = gepa.optimize(
    seed_candidate=seed,
    trainset=["development"],
    valset=["development"],
    adapter=DevelopmentAdapter(),
    custom_candidate_proposer=observe,
    logger=QuietLogger(),
    reflection_minibatch_size=1,
    skip_perfect_score=False,
    max_metric_calls=4,
    stop_callbacks=lambda state: bool(consumed),
    raise_on_exception=True,
    track_best_outputs=False,
    display_progress_bar=False,
    seed=0,
)
assert consumed and result.best_candidate == seed
print(consumed[0])

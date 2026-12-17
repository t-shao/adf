import type { BestEvaluatedSelection, EvaluationReportPayload, LoopActivation } from './types.js';
import { own } from './utils.js';

/** Authoritative pure ADF score projection. It selects no control edge and writes no evidence. */
export function projectLoopScore(
  selection: BestEvaluatedSelection,
  loop: LoopActivation,
  report: EvaluationReportPayload,
) {
  const score = own(report.metrics, selection.objectiveMetric);
  const eligible = report.hardGatePassed && score !== undefined && Number.isFinite(score);
  const prior =
    loop.incumbentIndex === null ? undefined : loop.candidates[loop.incumbentIndex]!.objectiveScore;
  const strictlyImproved =
    eligible &&
    score !== undefined &&
    (prior === undefined || (selection.direction === 'maximize' ? score > prior : score < prior));
  return {
    score,
    eligible,
    nextIncumbentIndex: strictlyImproved ? loop.candidates.length : loop.incumbentIndex,
    incumbentScore: strictlyImproved ? score : prior,
  };
}

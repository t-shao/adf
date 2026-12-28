import {
  type EvaluationCandidate as Candidate,
  type EvaluationEvidence as Evaluation,
  type EvaluationObjective,
} from '../../packages/experiment/src/index.js';
export interface CompilerArtifact {
  readonly id: string;
  readonly version: number;
  readonly digest: string;
}

export interface CompilerOptSpec extends EvaluationObjective {
  readonly runId: string;
  readonly source: CompilerArtifact;
  readonly maxIterations: number;
  readonly routerThreshold?: number;
}

interface Operation {
  readonly spec: CompilerOptSpec;
  readonly operationKey: string;
}

export interface Winner {
  readonly candidate: Candidate;
  readonly evaluation: Evaluation;
  readonly score: number;
}

/** Operations must return authenticated succeeded receipts from the trusted executor.
 * Each operation key must commit once; retrying the key must return the same receipt. */
export interface CompilerOptExecutor {
  readonly memory?: { readonly digest: string; readonly readOnly: boolean };
  prepare(input: Operation): Promise<CompilerArtifact>;
  generate(
    input: Operation & {
      readonly iteration: number;
      readonly baseline: CompilerArtifact;
      readonly incumbent?: CompilerArtifact;
    },
  ): Promise<Candidate>;
  evaluate(
    input: Operation & { readonly iteration: number; readonly candidate: Candidate },
  ): Promise<Evaluation>;
  consume(input: Operation & { readonly winner: Winner }): Promise<CompilerArtifact>;
}


import type { PreparedTrial, ValidationPlan } from '../../packages/cli/src/index.js';
import type { ArtifactRef, ExecStepNode } from '../../packages/kernel/dist/index.js';
import type { BoundRun, Holdout, HoldoutPair, HoldoutSource, RsiTarget } from '../../packages/runtime/dist/host/index.js';

export interface CompilerValidation extends Pick<ValidationPlan, 'profile' | 'revision' | 'basis' | 'change' | 'summary'> {
  registry: string;
  policyPath: string;
  hypothesis: NonNullable<ValidationPlan['hypothesis']>;
  split: NonNullable<ValidationPlan['split']>;
  holdouts: readonly (Pick<Holdout['gate'], 'gateId' | 'minImprovement' | 'limits'> & { config: string })[];
}

type DevelopmentInput = { text: string; family: string };
type Study = Pick<CompilerValidation, 'split' | 'hypothesis'>;

export function sampleSplit(
  developmentInputs: readonly DevelopmentInput[],
  tasks: readonly { source: Pick<ArtifactRef, 'digest'>; family: string }[],
): CompilerValidation['split'];

export function registerStudy(
  path: string, study: Study, rsi: { registerSplit(split: Study['split']): string },
): void;

export function sampleValidation(
  options: Omit<CompilerValidation, 'split' | 'hypothesis' | 'holdouts'> & {
    developmentInputs: readonly DevelopmentInput[];
    holdouts: readonly (CompilerValidation['holdouts'][number] & { family: string })[];
  },
  describe: boolean,
): ReturnType<typeof compilerValidation>;

export function compilerValidation(options: CompilerValidation): {
  plan: ValidationPlan;
  describe(): {
    trustedExecution: { runner: ExecStepNode['runner']; nodeDigest: string }[];
    trustedEvaluators: string[];
  };
};

export function prepareCompilerHoldout(input: Pick<BoundRun, 'worker' | 'blobs' | 'memory' | 'checkpointer'> & {
  source: ArtifactRef;
  nodes: Record<'prepareBaseline' | 'generate' | 'evaluate' | 'consumeWinner', ExecStepNode>;
  developmentNode?: ExecStepNode;
  target?: RsiTarget;
  gate: Holdout['gate'];
  controlsDigest: string;
}): Promise<PreparedTrial & {
  holdout: Holdout;
  recover(proposalId: string, reader: HoldoutSource): Promise<HoldoutPair>;
}>;

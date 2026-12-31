import type { ArtifactRef, ExecStepNode } from '../../packages/kernel/dist/index.js';
import type {
  BlobStore,
  BoundRun,
  Holdout,
  HoldoutPair,
  HoldoutSource,
  RsiTarget,
  RuleGate,
  WorkflowRule,
  WorkflowWorker,
} from '../../packages/runtime/dist/host/index.js';

export function createCompilerWorkflowRule(options?: {
  minImprovement?: number;
  maxSingleTaskRegression?: number;
}): WorkflowRule;

export function prepareRuleCompilerHoldout(input: {
  worker: Pick<WorkflowWorker, 'executeStep' | 'resolveArtifact'> & {
    readonly archive?: Pick<NonNullable<WorkflowWorker['archive']>, 'deployment'>;
  };
  blobs: BlobStore;
  checkpointer: BoundRun['checkpointer'];
  memory?: BoundRun['memory'];
  controlsDigest: string;
  source: ArtifactRef;
  nodes: Record<'prepareBaseline' | 'generate' | 'evaluate' | 'consumeWinner', ExecStepNode>;
  developmentNode?: ExecStepNode;
  target?: RsiTarget;
  gate: RuleGate;
  objective: { metric: 'speedup'; direction: 'maximize' };
}): Promise<{
  holdout: Holdout<RuleGate>;
  run(rsi: HoldoutSource, proposalId: string): Promise<HoldoutPair>;
  recover(proposalId: string, rsi: HoldoutSource): Promise<HoldoutPair>;
}>;

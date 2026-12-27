import { userInfo } from 'node:os';
import { join } from 'node:path';
import { type AssetRef, computeCanonicalDigest as digest, normalizeJsonValue } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import {
  FileLock,
  type Holdout,
  type HoldoutPair,
  type HoldoutSource,
  MemoryHost,
  type ProjectRsi,
  type RsiRequest,
  type RsiTarget,
  type RuleGate,
  type WorkflowRule,
} from '@adf/runtime/host';
import type { Workspace } from '../workspace.js';
import { resolveScope, type Source } from './sources.js';

export interface PreparedTrial {
  readonly holdout: RsiRequest['holdouts'][number];
  run: (source: HoldoutSource, proposalId: string) => Promise<HoldoutPair>;
  /** Read previously committed receipts only. No worker dispatch or new evidence. */
  recover?: (proposalId: string, reader: HoldoutSource) => Promise<HoldoutPair | undefined>;
}

/** Trusted code supplied to the embedding host. The browser can select only a frozen plan. */
export interface ValidationPlan
  extends Pick<RsiRequest, 'basis' | 'summary' | 'change' | 'hypothesis' | 'split'> {
  readonly profile: string;
  readonly role: string;
  /** Digest of the owner-controlled cases, tools, limits and preparation code. */
  readonly revision: string;
  readonly cases: readonly {
    taskDigest: string;
    gate: Holdout['gate'] | Pick<RuleGate, 'evalSpecDigest'>;
  }[];
  readonly rule?: WorkflowRule;
  readonly prepare: (context: {
    target: RsiTarget;
    planId: string;
    rule?: Omit<RuleGate, 'evalSpecDigest'>;
    check(): void;
  }) => Promise<{ trials: readonly PreparedTrial[]; close?(): void | Promise<void> }>;
}

export type RsiReader = ReturnType<typeof MemoryHost.view>['rsi'];
export function registered(plans: readonly ValidationPlan[], source: Source) {
  return plans.filter(
    plan => plan.profile === source.scope.profile && plan.role === source.scope.role,
  );
}

export function candidateRequest(
  plan: Pick<ValidationPlan, 'basis' | 'change' | 'summary' | 'hypothesis' | 'split'>,
  target: RsiTarget,
  topics: readonly string[],
  assets: Source['assets'],
) {
  const { basis, change, summary, hypothesis, split } = plan;
  const config = target.node.config;
  const base =
    change.kind === 'prompt'
      ? (config.promptRef as AssetRef)
      : (config.skills as AssetRef[] | undefined)?.find(skill => skill.id === change.id);
  const blob = base && assets.blobs.get(base.digest);
  return normalizeJsonValue({
    target,
    topics,
    basis,
    change,
    summary,
    ...(hypothesis && { hypothesis }),
    ...(split && { split }),
    ...(hypothesis && blob && { original: Buffer.from(blob.bytes).toString('utf8') }),
  });
}

function freezePlan(rsi: RsiReader, source: Source, plan: ValidationPlan) {
  if (!/^[0-9a-f]{64}$/.test(plan.revision)) throw new Error('An owner plan revision is required');
  const request = candidateRequest(plan, source.target, source.scope.topics, source.assets);
  const rule = plan.rule ? rsi.registerRule(source.target, plan.rule) : undefined;
  if (!plan.cases.length) throw new Error('Empty validation plan');
  const roster = normalizeJsonValue(
    plan.cases.map(({ taskDigest, gate }) => {
      const numeric = 'objectiveMetric' in gate;
      if (!identifier(taskDigest) || !identifier(gate.evalSpecDigest) || Boolean(rule) === numeric)
        throw new Error('Invalid validation case');
      return { taskDigest, gate: rule ? { ...rule, evalSpecDigest: gate.evalSpecDigest } : gate };
    }),
  );
  const selection = rsi.preview(request, roster);
  if (!selection.eligible) return selection;
  const id = digest(['adf.validation/v1', source.scope.id, plan.revision, roster, selection.token]);
  if (
    !rsi.available(
      id,
      request.split?.final.flatMap(test => [test.taskDigest, test.sourceDigest]) ??
        roster.map(test => test.taskDigest),
    )
  )
    return { eligible: false, reason: 'consumed' } as const;
  return { ...selection, request, rule, id, roster };
}

/** A broken registration cannot hide other plans for the same role. */
export function preview(rsi: RsiReader, source: Source, plan: ValidationPlan) {
  try {
    return freezePlan(rsi, source, plan);
  } catch {
    return { eligible: false, reason: 'unavailable' } as const;
  }
}

export function selection(
  rsi: RsiReader,
  source: Source,
  plans: readonly ValidationPlan[],
  id: string,
) {
  for (const plan of registered(plans, source)) {
    const frozen = preview(rsi, source, plan);
    if (frozen.eligible && frozen.id === id) return { ...frozen, plan };
  }
  throw new RpcFault('stale_conflict');
}

export function journal(rsi: RsiReader, { target }: Source) {
  return rsi.timeline(target);
}

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export class Validations {
  private readonly active = new Set<string>();
  constructor(
    private readonly workspace: Workspace,
    readonly plans: readonly ValidationPlan[],
  ) {}

  running(id: string) {
    return this.active.has(id);
  }

  async validate(body: Record<string, unknown>) {
    const { scope, id } = body;
    if (Object.keys(body).length !== 2 || !identifier(id)) throw new RpcFault('invalid_params');
    const source = resolveScope(this.workspace, scope);
    const target = digest(source.target);
    const project = MemoryHost.open(source.owner);
    try {
      const lock = FileLock.tryAcquire(join(source.owner.directory, `validation-${target}.lock`));
      if (!lock) throw new RpcFault('driver_busy');
      this.active.add(id);
      try {
        const { rsi } = project;
        const log = journal(rsi, source);
        const draft = log.find(row => row.kind === 'proposal' && row.planId === id);
        if (draft && log.some(row => row.kind === 'review' && row.proposalId === draft.id))
          return { ok: true };
        const selected = selection(rsi, source, this.plans, id);
        return await this.run(rsi, source, selected);
      } finally {
        this.active.delete(id);
        lock.release();
      }
    } finally {
      project.close();
    }
  }

  private async run(rsi: ProjectRsi, source: Source, frozen: ReturnType<typeof selection>) {
    const { id, request, rule, plan, roster } = frozen;
    const check = () => {
      resolveScope(this.workspace, source.scope.id);
    };
    const prepared = await plan.prepare({
      target: structuredClone(request.target),
      planId: id,
      ...(rule ? { rule: { ...rule } } : {}),
      check,
    });
    try {
      check();
      const holdouts = prepared.trials.map(test => test.holdout);
      const actual = holdouts.map(({ taskDigest, gate }) => ({ taskDigest, gate }));
      if (digest(actual) !== digest(roster)) throw new RpcFault('stale_conflict');
      const proposal = rsi.propose({ ...request, holdouts }, { preview: frozen.token, planId: id });
      const reader: HoldoutSource = {
        variants: (target, requested) => {
          check();
          if (requested !== proposal.id) throw new RpcFault('invalid_params');
          return rsi.variants(target, proposal.id);
        },
      };
      const pairs: HoldoutPair[] = [];
      for (const trial of prepared.trials) {
        check();
        pairs.push(
          await rsi.runTrial(
            proposal.id,
            trial.holdout.taskDigest,
            () => trial.run(reader, proposal.id),
            trial.recover ? () => trial.recover!(proposal.id, reader) : undefined,
          ),
        );
      }
      check();
      rsi.review(proposal.id, pairs);
      return { ok: true };
    } finally {
      await prepared.close?.();
    }
  }

  decide(body: Record<string, unknown>) {
    const { scope, id, action, reason, blockStable } = body;
    if (
      !identifier(id) ||
      (action !== 'publish' && action !== 'rollback' && action !== 'revoke') ||
      typeof reason !== 'string' ||
      !reason.trim() ||
      reason.length > 512 ||
      reason.includes('\0') ||
      (blockStable !== undefined && (action !== 'revoke' || !identifier(blockStable))) ||
      Object.keys(body).length !== (blockStable === undefined ? 4 : 5)
    )
      throw new RpcFault('invalid_params');
    const source = resolveScope(this.workspace, scope);
    const project = MemoryHost.open(source.owner);
    try {
      const { rsi } = project;
      if (!rsi.history(source.target).some(row => row.id === id))
        throw new RpcFault('stale_conflict');
      const decision = { owner: userInfo().username, reason: reason.trim() };
      if (action === 'publish') {
        for (const plan of registered(this.plans, source))
          if (plan.rule) rsi.registerRule(source.target, plan.rule);
        rsi.publish(id, decision);
      } else if (action === 'rollback') rsi.rollback(id, decision);
      else rsi.revoke(id, decision, blockStable);
      return { ok: true };
    } finally {
      project.close();
    }
  }
}

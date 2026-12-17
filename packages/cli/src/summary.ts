import type { KernelEvent, TrajectoryProjection } from '@adf/kernel';
import type {
  CompareResult,
  InspectRunResult,
  MutationResult,
  PreviewResult,
  RunSummary,
} from '@adf/protocol';

const quoted = (value: string) =>
  /^[\w./:=+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

export interface SummaryContext {
  readonly params?: Readonly<Record<string, unknown>>;
  readonly events?: readonly KernelEvent[];
}

interface SummarySections {
  readonly lines: string[];
  readonly next: (args: string[]) => void;
}

type TrajectoryLoop = TrajectoryProjection['loops'][number];

function incumbentChanges(loop: TrajectoryLoop, events: readonly KernelEvent[]): Set<number> {
  const changes = new Set<number>();
  for (const event of events) {
    if (
      event.kind !== 'LoopCandidateRecorded' ||
      event.loopActivationId !== loop.loopActivationId ||
      event.nextIncumbentIndex === null
    )
      continue;
    // In a fork the first new event may still reference an inherited incumbent.
    // Only mark the round whose candidate actually became the incumbent.
    if (loop.candidates[event.nextIncumbentIndex]?.iteration === event.candidate.iteration) {
      changes.add(event.candidate.iteration);
    }
  }
  return changes;
}

function summarizeCompare(
  compare: CompareResult,
  context: SummaryContext,
  { lines, next }: SummarySections,
) {
  lines.push(`Comparable: ${compare.comparable ? 'yes' : 'no'}`);
  if (compare.reasons.length) lines.push(`Reasons: ${compare.reasons.join(', ')}`);
  for (const [label, key] of [
    ['Baseline', 'baselineRunId'],
    ['Proposed', 'proposedRunId'],
  ] as const) {
    const runId = context.params?.[key];
    if (typeof runId === 'string') {
      lines.push(`${label} run: ${runId}`);
      next(['inspect', '--run-id', runId]);
    }
  }
  if (compare.verdict) {
    const verdict = compare.verdict;
    lines.push(
      `EvalGate: ${verdict.decision} (${verdict.reasonCode})`,
      verdict.message,
      `Baseline: ${verdict.baselineScore ?? '—'}  Proposed: ${verdict.proposedScore ?? '—'}  Delta: ${verdict.delta ?? '—'}`,
    );
  }
}

function previewValue(value: unknown): string {
  const json = JSON.stringify(value) ?? '—';
  return json.length > 240 ? `${json.slice(0, 240)}…` : json;
}

function summarizePreview(
  preview: Exclude<PreviewResult, { oversized: true }>,
  context: SummaryContext,
  { lines, next }: SummarySections,
) {
  lines.push(`Preview: ${preview.status}`);
  if (preview.status === 'compiled') {
    lines.push(`Envelope: ${preview.envelopeDigest}`);
    const { runId, targetActivationId } = context.params ?? {};
    if (typeof runId === 'string' && typeof targetActivationId === 'string') {
      next([
        'submit',
        '--run-id',
        runId,
        '--target-activation-id',
        targetActivationId,
        '--expected-envelope-digest',
        preview.envelopeDigest,
      ]);
    }
    if (preview.dryRun) lines.push(preview.dryRun.summary, ...preview.dryRun.steps);
    for (const change of preview.diff?.entries ?? []) {
      lines.push(
        `Diff: ${change.field}: ${previewValue(change.left)} -> ${previewValue(change.right)}`,
      );
    }
  } else if (preview.status === 'pending_bindings') {
    lines.push(`Pending: ${preview.pendingBindings.join(', ')}`);
  } else if ('message' in preview) {
    lines.push(preview.message);
  }
}

function summarizeLoop(loop: TrajectoryLoop, events: readonly KernelEvent[], lines: string[]) {
  lines.push(
    `Loop ${loop.nodeId}: ${loop.startedIterations}/${loop.maxIterations} (${loop.stopReason ?? loop.status})`,
  );
  if (!loop.candidates.length) {
    for (const iteration of loop.iterations) {
      lines.push(
        `Round ${iteration.iteration}: ${iteration.status} ${iteration.bodyOutcome ?? ''}`.trim(),
      );
    }
    return;
  }
  const changes = incumbentChanges(loop, events);
  lines.push('Round | hardGatePassed | Score | Metrics | Incumbent');
  for (const candidate of loop.candidates) {
    const incumbent = candidate.iteration === loop.incumbent?.iteration;
    const changed = changes.has(candidate.iteration);
    lines.push(
      `${candidate.iteration} | ${candidate.hardGatePassed} | ${candidate.objectiveScore ?? '—'} | ${JSON.stringify(candidate.reportRef.evalReport?.metrics ?? {})} | ${incumbent ? 'current' : changed ? 'became incumbent' : '—'}`,
    );
  }
  if (loop.incumbent) {
    lines.push(
      `Incumbent: round ${loop.incumbent.iteration} (score ${loop.incumbent.objectiveScore})`,
    );
  }
}

function declaredGateOutcomes(
  inspection: InspectRunResult,
  gateInstanceId: string,
  events: readonly KernelEvent[],
): readonly ('pass' | 'reject')[] {
  const initialized = events.find(
    event =>
      event.kind === 'RunInitialized' ||
      event.kind === 'RunInitializedLangGraphV1' ||
      event.kind === 'RunInitializedLangGraphBridgeV1' ||
      event.kind === 'RunInitializedLangGraphCallV1' ||
      event.kind === 'RunInitializedLangGraphLoopV1' ||
      event.kind === 'RunInitializedLangGraphForkV1' ||
      event.kind === 'RunInitializedLangGraphAttributedLoopV1' ||
      event.kind === 'RunInitializedLangGraphScoredForkV1',
  );
  if (
    !initialized ||
    (initialized.kind !== 'RunInitialized' &&
      initialized.kind !== 'RunInitializedLangGraphV1' &&
      initialized.kind !== 'RunInitializedLangGraphBridgeV1' &&
      initialized.kind !== 'RunInitializedLangGraphCallV1' &&
      initialized.kind !== 'RunInitializedLangGraphLoopV1' &&
      initialized.kind !== 'RunInitializedLangGraphForkV1' &&
      initialized.kind !== 'RunInitializedLangGraphAttributedLoopV1' &&
      initialized.kind !== 'RunInitializedLangGraphScoredForkV1')
  )
    return [];
  const opened = events.find(
    event => event.kind === 'GateOpened' && event.gate.gateInstanceId === gateInstanceId,
  );
  const restored = initialized.forkRestored?.activations ?? {};
  const activationId =
    opened?.kind === 'GateOpened'
      ? opened.activationId
      : Object.values(restored).find(
          activation => activation.gate?.gateInstanceId === gateInstanceId,
        )?.activationId;
  if (!activationId) return [];
  const entered = events.find(
    event => event.kind === 'ActivationEntered' && event.activation.activationId === activationId,
  );
  const activation =
    entered?.kind === 'ActivationEntered' ? entered.activation : restored[activationId];
  const frame = activation && inspection.frames[activation.frameInstanceId];
  const node = frame && initialized.bundle.graphs[frame.graphDigest]?.nodes[activation.nodeId];
  return node?.kind === 'gate' ? node.outcomes : [];
}

function summarizeGates(
  inspection: InspectRunResult,
  events: readonly KernelEvent[],
  { lines, next }: SummarySections,
): void {
  for (const gate of inspection.openGates) {
    const outcomes = declaredGateOutcomes(inspection, gate.gateInstanceId, events);
    lines.push(
      `Human gate: ${gate.gateInstanceId} (${outcomes.join(' or ') || 'outcomes unavailable'})`,
    );
    for (const binding of gate.bindings) {
      lines.push(`  Review ${binding.consumerPort}: ${binding.ref.digest}`);
    }
    const outcome = outcomes.includes('pass') ? 'pass' : outcomes[0];
    // Without authoritative gate evidence, never recommend an invalid decision.
    if (!outcome) continue;
    next([
      'gate',
      '--run-id',
      inspection.run.runId,
      '--gate-instance-id',
      gate.gateInstanceId,
      '--binding-digest',
      gate.bindingDigest,
      '--decision-id',
      `${gate.gateInstanceId}-decision`,
      '--outcome',
      outcome,
    ]);
  }
}

function summarizeRun(
  result: InspectRunResult | MutationResult,
  context: SummaryContext,
  { lines, next }: SummarySections,
) {
  const inspection = 'run' in result ? result : undefined;
  const run = 'run' in result ? result.run : result;
  lines.push(`Run ID: ${run.runId}`, `Status: ${run.status}`);
  if ('runMode' in run) lines.push(`Mode: ${run.runMode}`);
  if (inspection?.trajectory.completedOutcome)
    lines.push(`Outcome: ${inspection.trajectory.completedOutcome}`);
  for (const reason of result.waitingReasons) {
    lines.push(`Waiting: ${reason.nodeId} · ${reason.code} · ${reason.message}`);
    if (reason.code === 'awaiting_submit') {
      next([
        'preview',
        '--mode',
        'activation',
        '--run-id',
        run.runId,
        '--target-activation-id',
        reason.activationId,
      ]);
    }
  }
  if (inspection) summarizeGates(inspection, context.events ?? [], { lines, next });
  for (const loop of inspection?.trajectory.loops ?? []) {
    summarizeLoop(loop, context.events ?? [], lines);
  }
  next(['inspect', '--run-id', run.runId]);
  next(['web']);
}

export function buildCliSummary(
  command: string,
  result: unknown,
  driverArgs: readonly string[] = [],
  context: SummaryContext = {},
) {
  const lines: string[] = [];
  const nextCommands: string[] = [];
  const next = (args: string[]) =>
    nextCommands.push(['adf', ...args, ...driverArgs].map(quoted).join(' '));
  const sections = { lines, next };
  if (command === 'init') {
    const { path, templateId } = result as { path: string; templateId: string };
    lines.push(`Created ${path} (${templateId})`);
    next(['run', '--config', path]);
  } else if (command === 'compare') {
    summarizeCompare(result as CompareResult, context, sections);
  } else if (command === 'preview') {
    summarizePreview(result as Exclude<PreviewResult, { oversized: true }>, context, sections);
  } else if (result && typeof result === 'object' && 'runs' in result) {
    lines.push('Run ID | Status | Mode');
    for (const run of result.runs as RunSummary[]) {
      lines.push(`${run.runId} | ${run.status} | ${run.runMode}`);
    }
    if (!(result.runs as RunSummary[]).length) lines.push('No runs.');
    next(['web']);
  } else {
    summarizeRun(result as InspectRunResult | MutationResult, context, sections);
  }
  return { command, lines, nextCommands };
}

export function formatCliSummary(
  command: string,
  result: unknown,
  driverArgs: readonly string[] = [],
  context: SummaryContext = {},
): string {
  const summary = buildCliSummary(command, result, driverArgs, context);
  return [...summary.lines, ...summary.nextCommands.map(command => `Next: ${command}`)].join('\n');
}

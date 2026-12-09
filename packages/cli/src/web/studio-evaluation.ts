import type { ArtifactRef, AttemptAttribution, LoopNode, RunFactsProjection } from '@adf/kernel';
import {
  mappedBindings,
  mergeBindings,
  type OutcomeBindings,
  type OutcomeStates,
  outcomeEntries,
  type PortBindings,
  selectBindings,
} from './studio-bindings.js';

export interface Incumbent {
  readonly bindings: PortBindings;
  readonly possible: boolean;
  readonly guaranteed: boolean;
  readonly knownScore?: number;
  readonly guaranteedScore?: number;
  readonly hasUnknownScore: boolean;
}

function eligibleRefScore(node: LoopNode, report: ArtifactRef): number | undefined {
  if (node.selection.kind !== 'best_evaluated') return undefined;
  const payload = report.evalReport;
  const score = payload?.metrics[node.selection.objectiveMetric];
  return payload?.hardGatePassed && score !== undefined && Number.isFinite(score)
    ? score
    : undefined;
}

function meetsScore(node: LoopNode, score: number | undefined): boolean {
  const selection = node.selection;
  if (
    selection.kind !== 'best_evaluated' ||
    selection.targetThreshold === undefined ||
    score === undefined
  ) {
    return false;
  }
  return selection.direction === 'maximize'
    ? score >= selection.targetThreshold
    : score <= selection.targetThreshold;
}

function scoreBound(
  node: LoopNode,
  left: number | undefined,
  right: number | undefined,
  best: boolean,
): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const maximize =
    node.selection.kind === 'best_evaluated' && node.selection.direction === 'maximize';
  return maximize === best ? Math.max(left, right) : Math.min(left, right);
}

export function targetOnExit(node: LoopNode, incumbent: Incumbent, output: PortBindings) {
  const selection = node.selection;
  if (selection.kind !== 'best_evaluated' || selection.targetThreshold === undefined) {
    return { possible: false, guaranteed: false };
  }
  const reports = output.get(selection.reportBodyPort)?.knownRefs;
  if (!reports) return { possible: true, guaranteed: false };
  return {
    possible: reports.some(
      ref =>
        ref.evalReport?.hardGatePassed !== false &&
        (meetsScore(node, eligibleRefScore(node, ref)) ||
          incumbent.hasUnknownScore ||
          meetsScore(node, incumbent.knownScore)),
    ),
    guaranteed: reports.every(
      ref =>
        ref.evalReport?.hardGatePassed === true &&
        (meetsScore(node, eligibleRefScore(node, ref)) ||
          meetsScore(node, incumbent.guaranteedScore)),
    ),
  };
}

export function iterationInputs(
  node: LoopNode,
  frozenInputs: PortBindings,
  carry: PortBindings,
  incumbent: Incumbent,
): PortBindings {
  const inputs = new Map([...frozenInputs, ...carry]);
  const selection = node.selection;
  if (selection.kind === 'best_evaluated') {
    if (
      selection.injectIncumbentCandidatePort !== undefined &&
      incumbent.bindings.has(selection.candidateBodyPort)
    ) {
      inputs.set(selection.injectIncumbentCandidatePort, {
        ...incumbent.bindings.get(selection.candidateBodyPort)!,
        guaranteed: incumbent.guaranteed,
      });
    }
    if (
      selection.injectIncumbentReportPort !== undefined &&
      incumbent.bindings.has(selection.reportBodyPort)
    ) {
      inputs.set(selection.injectIncumbentReportPort, {
        ...incumbent.bindings.get(selection.reportBodyPort)!,
        guaranteed: incumbent.guaranteed,
      });
    }
  }
  return inputs;
}

export function emptyIncumbent(): Incumbent {
  return { bindings: new Map(), possible: false, guaranteed: false, hasUnknownScore: false };
}

export function scoreFields(knownScore: number | undefined, guaranteedScore: number | undefined) {
  return {
    ...(knownScore === undefined ? {} : { knownScore }),
    ...(guaranteedScore === undefined ? {} : { guaranteedScore }),
  };
}

function incumbentForScore(
  node: LoopNode,
  incumbent: Incumbent,
  pair: PortBindings,
  score: number | undefined,
): Incumbent {
  const knownScore = scoreBound(node, incumbent.knownScore, score, true);
  const guaranteedScore = scoreBound(node, incumbent.guaranteedScore, score, true);
  let bindings = mergeBindings(incumbent.possible ? incumbent.bindings : undefined, pair);
  if (score !== undefined && !incumbent.hasUnknownScore) {
    if (!incumbent.possible || (knownScore === score && incumbent.knownScore !== score)) {
      bindings = pair;
    } else if (
      incumbent.guaranteedScore === incumbent.knownScore &&
      incumbent.knownScore !== undefined
    ) {
      // Ties retain the original incumbent, just as the kernel does.
      bindings = incumbent.bindings;
    }
  }
  return {
    bindings,
    possible: true,
    guaranteed: incumbent.guaranteed || score !== undefined,
    hasUnknownScore: incumbent.hasUnknownScore || score === undefined,
    ...scoreFields(knownScore, guaranteedScore),
  };
}

export interface ReportEvidence {
  readonly owners: ReadonlyMap<string, string>;
  readonly attributions: ReadonlyMap<string, AttemptAttribution>;
}

export function checkpointAttributions(
  facts: RunFactsProjection,
): ReadonlyMap<string, AttemptAttribution> {
  const attributions = new Map(Object.entries(facts.inheritedAttemptAttributions ?? {}));
  for (const [attemptId, attempt] of Object.entries(facts.attempts)) {
    const envelopeDigest =
      'compiledContext' in attempt ? attempt.compiledContext?.envelopeDigest : undefined;
    attributions.set(attemptId, {
      runner: attempt.runner,
      ...(envelopeDigest === undefined ? {} : { envelopeDigest }),
    });
  }
  return attributions;
}

function attributedAttempt(
  ref: ArtifactRef,
  evidence: ReportEvidence,
): AttemptAttribution | undefined {
  return ref.producerAttemptId === null
    ? undefined
    : evidence.attributions.get(ref.producerAttemptId);
}

export function concreteReportOutput(
  selection: Extract<LoopNode['selection'], { kind: 'best_evaluated' }>,
  output: PortBindings,
  ref: ArtifactRef,
  evidence: ReportEvidence,
): PortBindings | undefined {
  if (ref.kind !== 'eval-report' || ref.evalReport?.evalSpecDigest !== selection.evalSpecDigest) {
    return undefined;
  }
  const pointer = ref.evalReport.candidatePointer;
  if (!pointer) return undefined;
  const evaluator = attributedAttempt(ref, evidence);
  const reportEvaluator = ref.evalReport.evaluator;
  if (
    evaluator &&
    (evaluator.envelopeDigest !== reportEvaluator.envelopeDigest ||
      evaluator.runner.id !== reportEvaluator.id ||
      evaluator.runner.version !== reportEvaluator.version)
  ) {
    return undefined;
  }
  const alternative = new Map(output);
  const report = output.get(selection.reportBodyPort)!;
  alternative.set(selection.reportBodyPort, { ...report, knownRefs: [ref] });
  // A frozen report identifies its candidate even when ports joined from
  // several branches. Keep the matching concrete candidate if available.
  const candidate = output.get(selection.candidateBodyPort);
  // Future attempts allocate a new artifact ID, even if their bytes match.
  if (candidate?.knownRefs === undefined && candidate?.freshAttempt === true) return undefined;
  if (candidate?.knownRefs !== undefined) {
    const generatorDigest = ref.evalReport.generatorEnvelopeDigest;
    const matching = candidate.knownRefs.filter(candidateRef => {
      const generator = attributedAttempt(candidateRef, evidence);
      return (
        candidateRef.id === pointer.id &&
        candidateRef.version === pointer.version &&
        candidateRef.digest === pointer.digest &&
        (!generator || generator.envelopeDigest === generatorDigest)
      );
    });
    if (!matching.length) return undefined;
    const owners = new Set(
      matching.flatMap(candidateRef => {
        if (candidateRef.producerAttemptId === null) return [];
        const owner = evidence.owners.get(candidateRef.producerAttemptId);
        return owner === undefined ? [] : [owner];
      }),
    );
    alternative.set(selection.candidateBodyPort, { ...candidate, knownRefs: matching, owners });
  }
  return alternative;
}

export function updateIncumbent(
  node: LoopNode,
  incumbent: Incumbent,
  output: PortBindings,
  evidence: ReportEvidence,
): Incumbent {
  const selection = node.selection;
  if (selection.kind !== 'best_evaluated') return incumbent;
  const pair = selectBindings([selection.candidateBodyPort, selection.reportBodyPort], output);
  const report = pair.get(selection.reportBodyPort)!;
  if (!report.knownRefs) return incumbentForScore(node, incumbent, pair, undefined);
  let combined: Incumbent | undefined;
  for (const ref of report.knownRefs) {
    const alternative = concreteReportOutput(selection, pair, ref, evidence);
    // A mismatched pair terminates before the kernel records a candidate.
    if (!alternative) continue;
    const score = eligibleRefScore(node, ref);
    if (score === undefined) {
      combined = mergeIncumbents(node, combined, incumbent);
      continue;
    }
    combined = mergeIncumbents(
      node,
      combined,
      incumbentForScore(node, incumbent, alternative, score),
    );
  }
  return combined ?? incumbent;
}

export function* concreteIterationExits(
  node: LoopNode,
  exits: OutcomeBindings,
  evidence: ReportEvidence,
): Iterable<[string, PortBindings]> {
  for (const [outcome, states] of outcomeEntries(exits, [
    ...node.continueOutcomes,
    ...node.stopOutcomes,
  ])) {
    for (const output of states) {
      const selection = node.selection;
      const report =
        selection.kind === 'best_evaluated' ? output.get(selection.reportBodyPort) : undefined;
      if (selection.kind !== 'best_evaluated' || !report?.knownRefs?.length) {
        yield [outcome, output];
        continue;
      }
      // A report may identify only one candidate in a coalesced overflow state.
      for (const ref of report.knownRefs) {
        const alternative = concreteReportOutput(selection, output, ref, evidence);
        if (alternative) yield [outcome, alternative];
      }
    }
  }
}

// Join alternatives at a continuation. The best possible known score bounds
// reachability, while the worst guaranteed score is needed to prove early stop.
export function mergeIncumbents(
  node: LoopNode,
  left: Incumbent | undefined,
  right: Incumbent,
): Incumbent {
  if (!left) return right;
  const knownScore = scoreBound(node, left.knownScore, right.knownScore, true);
  const guaranteedScore =
    left.guaranteedScore !== undefined && right.guaranteedScore !== undefined
      ? scoreBound(node, left.guaranteedScore, right.guaranteedScore, false)
      : undefined;
  const bindings =
    left.possible && right.possible
      ? mergeBindings(left.bindings, right.bindings)
      : left.possible
        ? left.bindings
        : right.bindings;
  return {
    bindings,
    possible: left.possible || right.possible,
    guaranteed: left.guaranteed && right.guaranteed,
    hasUnknownScore: left.hasUnknownScore || right.hasUnknownScore,
    ...scoreFields(knownScore, guaranteedScore),
  };
}

export function publishBest(
  node: LoopNode,
  incumbent: Incumbent,
  exits: OutcomeStates,
  outcome: string,
): void {
  const selection = node.selection;
  if (selection.kind !== 'best_evaluated' || !incumbent.possible) return;
  exits.add(
    outcome,
    mappedBindings(
      {
        [selection.bestCandidateParentPort]: selection.candidateBodyPort,
        [selection.bestReportParentPort]: selection.reportBodyPort,
      },
      incumbent.bindings,
    ),
  );
}

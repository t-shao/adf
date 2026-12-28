import { type ArtifactRef, canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  type ArchivedAttempt,
  admittedAgent,
  advanceGraph,
  type BoundRun,
  type GraphAction,
  type RoundEvidence,
  type RunArchive,
  reviewAgent,
  samePointer,
} from '@adf/runtime/host';
import { interrupt } from '@langchain/langgraph';
import { hasPendingWrites } from '../analysis/checkpoint-history.js';
import { finiteNumber, object, string, validateJson } from '../templates/validation.js';
import type {
  RegisteredSteps,
  RegisteredWorkflow,
  WorkflowCompletion,
  WorkflowEvidence,
  WorkflowFeedback,
  WorkflowInput,
  WorkflowOperations,
  WorkflowOutput,
  WorkflowReview,
  WorkflowRound,
} from './registration.js';
import { metricKey } from './registry.js';

export function publicReview(value: unknown): WorkflowReview {
  const request = object(value, 'review');
  const title = string(request.title, 'title');
  const detail = string(request.detail, 'detail');
  if (title.length > 128 || detail.length > 32 * 1024)
    throw new Error('Workflow review exceeds the display limit');
  if (request.artifact === undefined) return { title, detail };
  const artifact = object(request.artifact, 'review artifact');
  return {
    title,
    detail,
    artifact: {
      role: string(artifact.role, 'role'),
      key: string(artifact.key, 'key'),
      port: string(artifact.port, 'port'),
    },
  };
}

function roleNode(steps: RegisteredSteps, role: string) {
  if (!Object.hasOwn(steps.nodes, role)) throw new Error('Unknown registered role');
  return steps.nodes[role]!;
}

function operations(
  steps: RegisteredSteps,
  run: BoundRun,
  evidence: WorkflowEvidence,
  readOnly: boolean,
): WorkflowOperations {
  const { worker, blobs } = run;
  return {
    async execute({ role, key, inputs }) {
      if (readOnly) throw new Error('Inspection cannot execute a worker');
      const request = { key, role, inputs, node: roleNode(steps, role) };
      const result = await worker.executeStep(run.memory?.bind(request) ?? request);
      if (run.memory) {
        for (const output of Object.values(result.outputs)) run.memory.assertOutput(role, output);
      }
      return result;
    },
    resources() {
      return {
        ...evidence,
        putBytes(bytes, expected) {
          if (readOnly) throw new Error('Inspection cannot write workflow assets');
          return blobs.putBytes(bytes, expected);
        },
        recordIdentity(ref) {
          if (readOnly) throw new Error('Inspection cannot record artifacts');
          return worker.recordIdentity(ref);
        },
      };
    },
    confirm(request) {
      const review = { kind: 'workflow_review', ...publicReview(request) };
      if (review.artifact) published(steps, run, review.artifact);
      const { decision, ...response } = object(interrupt(review), 'decision');
      if (
        canonicalJson(response) !== canonicalJson(review) ||
        (decision !== 'approve' && decision !== 'reject')
      )
        throw new Error('Decision does not match the workflow request');
      return decision === 'approve';
    },
  };
}

function committed(
  steps: RegisteredSteps,
  run: BoundRun,
  { role, key }: WorkflowFeedback['verification'],
) {
  const node = roleNode(steps, role);
  const archive = run.worker.archive;
  if (!archive || !key) throw new Error('Missing workflow archive or operation');
  const attempt = archive.committed(key, node.runner);
  const context = archive.context(attempt.attemptId);
  if (
    context?.role !== role ||
    context.nodeDigest !== digest(node) ||
    context.manifestDigest !== run.manifestDigest
  )
    throw new Error('Workflow delivery has no matching role receipt');
  return attempt;
}

/** Only a successful, committed output of this exact registered role can leave the run. */
function published(steps: RegisteredSteps, run: BoundRun, output: WorkflowOutput) {
  const { role, key, port, kind = 'result' } = output;
  if (!['candidate', 'report', 'result'].includes(kind) || !key)
    throw new Error('Invalid workflow output');
  const node = roleNode(steps, role);
  if (!Object.hasOwn(node.outputs, port)) throw new Error('Unknown workflow output');
  const attempt = committed(steps, run, output);
  const { id, version, digest: sha } = attempt.output(port);
  run.blobs.verify(sha);
  const name = output.name;
  if (
    name !== undefined &&
    (typeof name !== 'string' || !name.trim() || name.length > 96 || /[\p{Cc}/\\]/u.test(name))
  )
    throw new Error('Invalid workflow output name');
  return { kind, ref: { id, version, digest: sha }, ...(name && { name }) };
}

function checkUpstream(
  steps: RegisteredSteps,
  run: BoundRun,
  candidate: ArtifactRef,
  role: string,
  recipientAttempt: string | undefined,
) {
  const { archive } = run.worker;
  if (!archive || !run.memory || !recipientAttempt)
    throw new Error('Upstream feedback requires an explicit recipientAttempt');
  const pending = [candidate];
  const visited = new Set<string>();
  while (pending.length) {
    const output = pending.pop()!;
    const consumer = output.producerAttemptId!;
    const context = archive.context(consumer);
    if (!context) throw new Error('Missing committed feedback lineage');
    for (const [inputPort, input] of Object.entries(context.inputs)) {
      const id = input.producerAttemptId;
      if (
        !id ||
        !output.parents.some(
          parent =>
            parent.id === input.id &&
            parent.version === input.version &&
            parent.digest === input.digest,
        )
      )
        continue;
      const source = archive.attempt(id);
      const port = Object.keys(source.result.outputs).find(name =>
        archive.consumed(consumer, source.output(name), inputPort),
      );
      if (!port) throw new Error('Missing committed feedback lineage');
      const ancestor = source.output(port);
      const origin = archive.context(id);
      if (
        !origin ||
        origin.manifestDigest !== run.manifestDigest ||
        origin.nodeDigest !== digest(roleNode(steps, origin.role))
      )
        throw new Error('Invalid committed feedback lineage');
      if (id === recipientAttempt && origin.role === role) {
        run.memory.assertOutput(role, ancestor);
        run.blobs.verify(ancestor.digest);
        return;
      }
      const pointer = digest([id, port]);
      if (!visited.has(pointer)) {
        visited.add(pointer);
        pending.push(ancestor);
      }
    }
  }
  throw new Error('Unrelated feedback recipient');
}

/** The candidate owns its port even when another attempt emits the same name. */
export function materialSources(
  archive: RunArchive,
  producer: ArchivedAttempt,
  verifier: ArchivedAttempt,
  port: string,
  allowed: readonly string[],
) {
  const sources: Record<string, string> = {};
  function select(name: string, attempt: ArchivedAttempt) {
    if (!allowed.includes(name) || name === port) return;
    if (Object.hasOwn(sources, name) && sources[name] !== attempt.attemptId)
      throw new Error(`Ambiguous Memory source port: ${name}`);
    sources[name] = attempt.attemptId;
  }
  if (allowed.includes(port)) sources[port] = producer.attemptId;
  for (const attempt of [producer, verifier]) {
    for (const name of Object.keys(attempt.result.outputs)) select(name, attempt);
  }
  if (allowed.every(name => name === port)) return sources;
  const inputs = Object.values(archive.context(producer.attemptId)?.inputs ?? {});
  const parents = producer.output(port).parents;
  for (const input of inputs) {
    if (!input.producerAttemptId || !parents.some(parent => samePointer(input, parent))) continue;
    const attempt = archive.attempt(input.producerAttemptId);
    for (const name of Object.keys(attempt.result.outputs)) {
      if (allowed.includes(name) && samePointer(attempt.output(name), input)) select(name, attempt);
    }
  }
  return sources;
}

/** A finished graph can be resumed after a crash. The verifier attempt is the ledger event. */
function observation(steps: RegisteredSteps, run: BoundRun, feedback: WorkflowFeedback) {
  const { candidate, verification, summary, fact, recipientAttempt } = feedback;
  const { role, port } = candidate;
  const recipient =
    feedback.recipient === undefined ? role : string(feedback.recipient, 'recipient');
  const node = roleNode(steps, role);
  const { archive } = run.worker;
  const evaluators = steps.evaluation?.roles;
  if (
    !run.memory ||
    !archive ||
    !roleNode(steps, recipient).config.memory ||
    !Object.hasOwn(node.outputs, port) ||
    !evaluators?.includes(verification.role) ||
    evaluators.includes(role) ||
    evaluators.includes(recipient)
  )
    throw new Error('Expected a Memory recipient and a distinct registered evaluator');
  const producer = committed(steps, run, candidate);
  const verifier = committed(steps, run, verification);
  const artifact = producer.output(port);
  const check = roleNode(steps, verification.role);
  const input =
    steps.evaluation?.candidateInputs?.[verification.role] ??
    check.config.candidatePort ??
    'candidate';
  if (typeof input !== 'string') throw new Error('Invalid feedback candidate input');
  run.memory.assertOutput(role, artifact);
  run.blobs.verify(artifact.digest);
  const ref = producer.ref(port);
  const report = archive.verifiedReport(ref, verifier.attemptId, input);
  const outcome = report.evalReport
    ? report.evalReport.hardGatePassed
      ? 'pass'
      : 'reject'
    : verifier.result.outcome;
  if (
    (outcome !== 'pass' && outcome !== 'reject') ||
    (report.evalReport && report.evalReport.evalSpecDigest !== check.config.evalSpecDigest)
  )
    throw new Error('Feedback requires a matching verdict on the committed candidate');
  const link = { attemptId: verifier.attemptId, envelopeDigest: verifier.envelopeDigest };
  const policy = run.memory.evaluationPolicy(recipient);
  const payload = report.evalReport;
  const objective = steps.objective;
  const strategies =
    payload && objective
      ? (policy.strategyMetrics ?? []).filter(id => {
          const name = `adf.strategy.${id}`;
          return (
            name !== objective.metric &&
            Object.hasOwn(payload.metrics, name) &&
            payload.metrics[name] === 1
          );
        })
      : [];
  const value =
    objective && payload && Object.hasOwn(payload.metrics, objective.metric)
      ? payload.metrics[objective.metric]
      : undefined;
  const implementation =
    payload && objective && strategies.length
      ? {
          candidateDigest: artifact.digest,
          generatorEnvelopeDigest: producer.envelopeDigest,
          evalSpecDigest: payload.evalSpecDigest,
          strategies,
          measurement: {
            hardPassed: payload.hardGatePassed,
            metric: objective.metric,
            direction: objective.direction,
            ...(value !== undefined && { value }),
          },
        }
      : undefined;
  const sources = materialSources(
    archive,
    producer,
    verifier,
    port,
    run.memory.materialPorts(recipient),
  );
  const failurePort =
    outcome === 'reject' && Object.keys(verifier.result.outputs).length === 1
      ? Object.keys(verifier.result.outputs)[0]
      : undefined;
  const contextMetrics = Object.fromEntries(
    (policy.context?.metrics ?? [])
      .filter(name => payload && Object.hasOwn(payload.metrics, name))
      .map(name => [name, payload!.metrics[name]!]),
  );
  const note =
    policy.context?.includeStrategy && node.outputs.strategy
      ? producer.text('strategy', 8192)?.trim()
      : undefined;
  const proposal =
    note && Buffer.byteLength(note) <= 1024 && !note.includes('\0') ? note : undefined;
  const context =
    payload && (proposal || Object.keys(contextMetrics).length)
      ? {
          ...(proposal && { proposal }),
          ...(Object.keys(contextMetrics).length && { metrics: contextMetrics }),
        }
      : undefined;
  // Only the host knows which verifier-confirmed strategy labels the owner allowed.
  const labels = implementation?.strategies.join(', ');
  const caption = labels && `${summary} ${labels}`;
  function describe(text: string) {
    const description =
      labels &&
      `${text} Strategies detected: ${labels}. Verification applies to the whole candidate.`;
    return description && text.trim() && Buffer.byteLength(description) <= 4096
      ? description
      : text;
  }
  const replay = {
    candidate: ref,
    ...(feedback.previousFact && { previousFact: describe(feedback.previousFact) }),
  };
  const evidence = {
    summary: caption && summary.trim() && Buffer.byteLength(caption) <= 512 ? caption : summary,
    fact: describe(fact),
    attemptId: verifier.attemptId,
    reportDigest: report.digest,
    ...(report.evalReport && { evalSpecDigest: report.evalReport.evalSpecDigest }),
  };
  if (recipient !== role) {
    checkUpstream(steps, run, artifact, recipient, recipientAttempt);
    return {
      role: recipient,
      replay,
      outcome,
      feedback: {
        ...evidence,
        upstream: { recipientAttempt: recipientAttempt!, outcome },
      },
      selection: {
        archive,
        candidate: ref,
        verification: link,
        sources,
        ...(failurePort && { failurePort }),
      },
    } as const;
  }
  if (recipientAttempt !== undefined && recipientAttempt !== producer.attemptId)
    throw new Error('Mismatched feedback recipient attempt');
  return {
    role,
    replay,
    outcome,
    feedback: {
      ...evidence,
      ...(implementation && { implementation }),
      ...(context && { context }),
      trial: {
        producerId: producer.attemptId,
        port,
        candidateDigest: artifact.digest,
        nodeDigest: digest(node),
        outcome,
      },
    },
    selection: {
      archive,
      candidate: ref,
      verification: link,
      sources,
      ...(failurePort && { failurePort }),
    },
  } as const;
}

async function observe(steps: RegisteredSteps, run: BoundRun, completion: WorkflowCompletion) {
  if (completion.status === 'aborted' || completion.feedback === undefined || run.memory?.readOnly)
    return;
  const notes = completion.feedback;
  const batch = Array.isArray(notes);
  const items: readonly WorkflowFeedback[] = batch ? notes : [notes];
  const entries = Array.from(items, note => observation(steps, run, note));
  // Preserve the single-result contract. A batch can include earlier unsuccessful rounds.
  if (
    !batch &&
    (completion.status === 'verified' || completion.status === 'rejected') &&
    (entries[0]!.outcome === 'pass') !== (completion.status === 'verified')
  )
    throw new Error('Feedback requires a matching verdict on the committed candidate');
  await run.memory?.observeBatch(entries);
}

export interface Delivery {
  strategy?: RoundEvidence['strategy'];
  delivery: {
    usage: { rounds: number };
    state: 'running' | 'failed' | 'delivered';
    artifact?: string;
    metrics?: Readonly<Record<string, number>>;
    targetMet?: boolean;
  };
  outputs?: ReturnType<typeof published>[];
}

function measurements(
  objective: RegisteredSteps['objective'],
  completion: Extract<WorkflowCompletion, { status: 'verified' }>,
) {
  const metrics: Record<string, number> = {};
  if (completion.metrics !== undefined) {
    validateJson(completion.metrics, 'metrics');
    for (const [key, value] of Object.entries(object(completion.metrics, 'metrics'))) {
      if (!metricKey.test(key)) throw new Error('Invalid workflow metric key');
      metrics[key] = finiteNumber(value, key);
    }
  }
  const { score } = completion;
  if (score !== undefined && (!objective || !Number.isFinite(score)))
    throw new Error('Invalid workflow score');
  if (objective && score !== undefined) {
    if (Object.hasOwn(metrics, objective.metric) && metrics[objective.metric] !== score)
      throw new Error('Workflow score does not match objective metric');
    metrics[objective.metric] = score;
  }
  const value =
    objective && Object.hasOwn(metrics, objective.metric) ? metrics[objective.metric] : undefined;
  const target = objective?.target;
  return {
    ...(completion.metrics !== undefined || score !== undefined ? { metrics } : {}),
    ...(objective &&
      target !== undefined &&
      value !== undefined && {
        targetMet: objective.direction === 'minimize' ? value <= target : value >= target,
      }),
  };
}

function strategyText(producer: ArchivedAttempt, port: string, agent: boolean) {
  const text = producer.text(port, 8192)?.trim();
  if (text) return { text, source: agent ? ('agent' as const) : ('workflow' as const) };
}

function deliveredStrategy(
  steps: RegisteredSteps,
  run: BoundRun,
  outputs: readonly WorkflowOutput[],
) {
  const candidates = outputs.filter(output => output.kind === 'candidate');
  if (candidates.length !== 1) return;
  const candidate = candidates[0]!;
  const node = roleNode(steps, candidate.role);
  if (node.outputs.strategy?.kind !== 'text') return;
  const producer = committed(steps, run, candidate);
  return strategyText(producer, 'strategy', Boolean(admittedAgent(node.runner)));
}

function delivery(
  steps: RegisteredSteps,
  run: BoundRun,
  rounds: number,
  completion: WorkflowCompletion | undefined,
  expose: boolean,
): Delivery | undefined {
  const usage = { rounds };
  if (completion?.status === 'completed') return;
  if (!completion) return { delivery: { state: 'running' as const, usage } };
  if (completion.status !== 'verified') {
    if (!['rejected', 'aborted', 'no_valid_candidate'].includes(completion.status))
      throw new Error('Unknown workflow outcome');
    return { delivery: { state: 'failed' as const, usage } };
  }
  const outputs = completion.outputs.map(output => published(steps, run, output));
  if (
    !outputs.length ||
    new Set(outputs.map(output => output.name ?? output.kind)).size !== outputs.length
  )
    throw new Error('Expected distinct committed workflow outputs');
  const strategy = expose && deliveredStrategy(steps, run, completion.outputs);
  return {
    outputs,
    ...(strategy && { strategy }),
    delivery: {
      state: 'delivered' as const,
      usage,
      artifact: outputs[0]!.ref.digest,
      ...measurements(steps.objective, completion),
    },
  };
}

export async function executeRegistered(
  definition: RegisteredWorkflow,
  steps: RegisteredSteps,
  input: WorkflowInput,
  run: BoundRun,
  request: GraphAction,
  cancelled: boolean,
  options: { expose?: boolean; sourceContentDigest?: string } = {},
) {
  const { archive } = run.worker;
  if (!archive) throw new Error('Missing workflow archive');
  const evidence = {
    ...input,
    ...(options.sourceContentDigest && { sourceContentDigest: options.sourceContentDigest }),
    archive,
    nodes: steps.nodes,
    manifestDigest: run.manifestDigest,
    read: run.blobs.read.bind(run.blobs),
  };
  const port = operations(steps, run, evidence, request.action === 'status');
  const graph = definition.graph(port).compile({ checkpointer: run.checkpointer });
  if (graph.checkpointer !== run.checkpointer) throw new Error('Expected the host checkpointer');
  const session = { ...run, recursionLimit: 16 * (input.maxIterations + 1) };
  const state = await advanceGraph(graph, session, request, async () => {
    await run.worker.recordIdentity(input.source);
    return definition.initial ? definition.initial({ ...input, nodes: steps.nodes }) : { ...input };
  });
  const { snapshot, gate } = state;
  const { values, next } = snapshot;
  const rounds: unknown = values.iteration ?? 0;
  if (
    typeof rounds !== 'number' ||
    !Number.isSafeInteger(rounds) ||
    rounds < 0 ||
    rounds > input.maxIterations
  )
    throw new Error('Invalid workflow iteration');
  const finished =
    !cancelled &&
    !gate &&
    !next.length &&
    !hasPendingWrites(snapshot) &&
    snapshot.config.configurable?.checkpoint_id;
  const completion = finished ? definition.complete(values, evidence) : undefined;
  if (finished && !completion) throw new Error('Missing workflow outcome');
  const verified = delivery(steps, run, rounds, completion, options.expose === true);
  if (request.action !== 'status' && completion) await observe(steps, run, completion);
  const review =
    gate && !cancelled && !reviewAgent(gate.value)
      ? publicReview(
          definition.review ? definition.review(gate.value, values, evidence) : gate.value,
        )
      : undefined;
  const approval = !cancelled &&
    gate && {
      id: gate.id,
      value: review
        ? { kind: 'workflow_review', title: review.title, detail: review.detail }
        : gate.value,
      ...(review?.artifact && { artifact: published(steps, run, review.artifact).ref }),
    };
  return {
    ...state,
    getGraphAsync: () => graph.getGraphAsync(),
    result: {
      runId: run.runId,
      workflow: steps.id,
      status: gate ? 'waiting_approval' : (completion?.status ?? 'pending'),
      ...(approval && { approval }),
      ...(next.length === 1 && { nextStage: next[0] }),
      ...(verified?.outputs && { outputs: verified.outputs }),
    },
    verified,
    registration: definition,
    round:
      definition.evidence &&
      ((values: Readonly<Record<string, unknown>>) => {
        const selection = definition.evidence?.(values, evidence);
        return selection && verifiedRound(steps, run, selection);
      }),
    ratioMetric: completion?.status === 'verified' ? completion.ratioMetric : undefined,
  };
}

function verifiedRound(steps: RegisteredSteps, run: BoundRun, selection: WorkflowRound) {
  const { round, candidate, verification, baseline, attachment, selected, strategy } = selection;
  if (!Number.isSafeInteger(round) || round < 1 || !run.worker.archive)
    throw new Error('Invalid round selection');
  const producer = committed(steps, run, candidate);
  const output = producer.output(candidate.port);
  if (output.kind !== 'file') throw new Error('Expected a file candidate');
  const sha = published(steps, run, candidate).ref.digest;
  const node = roleNode(steps, candidate.role);
  const agent = admittedAgent(node.runner);
  if (
    strategy &&
    (strategy.role !== candidate.role ||
      strategy.key !== candidate.key ||
      node.outputs[strategy.port]?.kind !== 'text')
  )
    throw new Error('Expected a strategy from the same producer');
  const description = strategy && strategyText(producer, strategy.port, Boolean(agent));
  let session: RoundEvidence['session'];
  if (agent && node.config.archiveSession === true) {
    try {
      session = run.worker.archive.session(producer.attemptId) ?? null;
    } catch {
      session = null;
    }
  }
  const base = baseline && published(steps, run, baseline).ref.digest;
  const extra = attachment && published(steps, run, attachment).ref.digest;
  if (!verification) {
    if (selected || attachment) throw new Error('Missing round verification');
    return {
      round,
      candidate: sha,
      verdict: 'invalid' as const,
      selected: false,
      ...(base && { baseline: base }),
    };
  }
  const verifier = committed(steps, run, verification);
  const evaluator = roleNode(steps, verification.role);
  const input =
    steps.evaluation?.candidateInputs?.[verification.role] ??
    evaluator.config.candidatePort ??
    'candidate';
  if (
    typeof input !== 'string' ||
    (steps.evaluation && !steps.evaluation.roles.includes(verification.role))
  )
    throw new Error('Unexpected round evaluator');
  const report = run.worker.archive.verifiedReport(
    producer.ref(candidate.port),
    verifier.attemptId,
    input,
  );
  const payload = report.evalReport;
  if (payload && payload.evalSpecDigest !== evaluator.config.evalSpecDigest)
    throw new Error('Unexpected round EvalSpec');
  if (attachment && (attachment.key !== verification.key || attachment.role !== verification.role))
    throw new Error('Unrelated round attachment');
  if (payload?.diagnosticsRef) run.blobs.verify(payload.diagnosticsRef.digest);
  const passed = verifier.result.outcome === 'pass';
  const metric = steps.objective?.metric;
  const valid = !metric || (payload && Object.hasOwn(payload.metrics, metric));
  if (selected && (!passed || !valid)) throw new Error('Cannot select an invalid candidate');
  return {
    round,
    candidate: sha,
    selected: selected === true,
    verdict: !passed ? ('failed' as const) : valid ? ('passed' as const) : ('invalid' as const),
    source: {
      producerAttemptId: producer.attemptId,
      attemptId: verifier.attemptId,
      reportDigest: report.digest,
    },
    ...(base && { baseline: base }),
    ...(description && { strategy: description }),
    ...(session !== undefined && { session }),
    ...(extra && { attachment: extra }),
    ...(payload && { report: report.digest, metrics: payload.metrics }),
    ...(payload?.diagnosticsRef && { attachment: payload.diagnosticsRef.digest }),
  };
}

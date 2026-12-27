import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import {
  advanceGraph,
  type BoundRun,
  commandRunner,
  evaluationRunner,
  type GraphAction,
  reviewAgent,
} from '@adf/runtime/host';
import { interrupt } from '@langchain/langgraph';
import { hasPendingWrites } from '../analysis/checkpoint-history.js';
import { object, string } from '../templates/validation.js';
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
} from './registration.js';

export function publicReview(value: unknown): WorkflowReview {
  const request = object(value, 'review');
  const title = string(request.title, 'title');
  const detail = string(request.detail, 'detail');
  if (title.length > 128 || detail.length > 32 * 1024)
    throw new Error('Workflow review exceeds the display limit');
  return { title, detail };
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
      for (const output of Object.values(result.outputs)) run.memory?.assertOutput(role, output);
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

/** A finished graph can be resumed after a crash. The verifier attempt is the ledger event. */
async function observe(
  steps: RegisteredSteps,
  run: BoundRun,
  feedback: WorkflowFeedback,
  passed: boolean,
) {
  const { memory } = run;
  if (memory?.readOnly) return;
  const { candidate, verification, summary, fact } = feedback;
  const { role, port } = candidate;
  const node = roleNode(steps, role);
  const { archive } = run.worker;
  const evaluators = steps.evaluation?.roles;
  if (
    !memory ||
    !archive ||
    !node.config.memory ||
    !Object.hasOwn(node.outputs, port) ||
    !evaluators?.includes(verification.role) ||
    evaluators.includes(role)
  )
    throw new Error('Expected a Memory producer and a distinct registered evaluator');
  const producer = committed(steps, run, candidate);
  const verifier = committed(steps, run, verification);
  const artifact = producer.output(port);
  const outcome = passed ? 'pass' : 'reject';
  const check = roleNode(steps, verification.role);
  const evaluator = check.runner;
  const input =
    steps.evaluation?.candidateInputs?.[verification.role] ??
    check.config.candidatePort ??
    'candidate';
  const validRunner =
    digest(evaluator) === digest(evaluationRunner) ||
    (digest(evaluator) === digest(commandRunner) && verifier.result.exitCode === (passed ? 0 : 1));
  if (
    !validRunner ||
    typeof input !== 'string' ||
    !archive.consumed(verifier.attemptId, artifact, input) ||
    verifier.result.outcome !== outcome
  )
    throw new Error('Feedback requires a matching verdict on the committed candidate');
  memory.assertOutput(role, artifact);
  run.blobs.verify(artifact.digest);
  const report = archive.verifiedReport(producer.ref(port), verifier.attemptId);
  const link = { attemptId: verifier.attemptId, envelopeDigest: verifier.envelopeDigest };
  const ref = producer.ref(port);
  await memory.observe(
    role,
    {
      summary,
      fact,
      attemptId: verifier.attemptId,
      reportDigest: report?.digest ?? digest([link, ref, outcome]),
      ...(report?.evalReport && { evalSpecDigest: report.evalReport.evalSpecDigest }),
      trial: {
        producerId: producer.attemptId,
        port,
        candidateDigest: artifact.digest,
        nodeDigest: digest(node),
        outcome,
      },
    },
    { archive, candidate: ref, verification: link, sources: { [port]: producer.attemptId } },
  );
}

interface Delivery {
  delivery: {
    usage: { rounds: number };
    state: 'running' | 'failed' | 'delivered';
    artifact?: string;
    metrics?: Readonly<Record<string, number>>;
    targetMet?: boolean;
  };
  outputs?: ReturnType<typeof published>[];
}

function delivery(
  steps: RegisteredSteps,
  run: BoundRun,
  rounds: number,
  completion?: WorkflowCompletion,
): Delivery | undefined {
  const usage = { rounds };
  if (completion?.status === 'completed') return;
  if (!completion) return { delivery: { state: 'running' as const, usage } };
  if (completion.status !== 'verified') {
    if (!['rejected', 'aborted', 'no_valid_candidate'].includes(completion.status))
      throw new Error('Unknown workflow outcome');
    return { delivery: { state: 'failed' as const, usage } };
  }
  const { score } = completion;
  const objective = steps.objective;
  if (score !== undefined && (!objective || !Number.isFinite(score)))
    throw new Error('Invalid workflow score');
  const outputs = completion.outputs.map(output => published(steps, run, output));
  if (
    !outputs.length ||
    new Set(outputs.map(output => output.name ?? output.kind)).size !== outputs.length
  )
    throw new Error('Expected distinct committed workflow outputs');
  const target = objective?.target;
  return {
    outputs,
    delivery: {
      state: 'delivered' as const,
      usage,
      artifact: outputs[0]!.ref.digest,
      ...(objective &&
        score !== undefined && {
          metrics: { [objective.metric]: score },
          ...(target !== undefined && {
            targetMet: objective.direction === 'minimize' ? score <= target : score >= target,
          }),
        }),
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
) {
  const { archive } = run.worker;
  if (!archive) throw new Error('Missing workflow archive');
  const evidence = {
    ...input,
    archive,
    manifestDigest: run.manifestDigest,
    read: run.blobs.read.bind(run.blobs),
  };
  const port = operations(steps, run, evidence, request.action === 'status');
  const graph = definition.graph(port).compile({ checkpointer: run.checkpointer });
  if (graph.checkpointer !== run.checkpointer) throw new Error('Expected the host checkpointer');
  const session = { ...run, recursionLimit: 16 * (input.maxIterations + 1) };
  const state = await advanceGraph(graph, session, request, async () => {
    await run.worker.recordIdentity(input.source);
    return definition.initial ? definition.initial(input) : { ...input };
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
  const verified = delivery(steps, run, rounds, completion);
  if (
    request.action !== 'status' &&
    (completion?.status === 'verified' || completion?.status === 'rejected') &&
    completion.feedback
  )
    await observe(steps, run, completion.feedback, completion.status === 'verified');
  const approval = !cancelled &&
    gate && {
      id: gate.id,
      value: reviewAgent(gate.value)
        ? gate.value
        : {
            kind: 'workflow_review',
            ...publicReview(
              definition.review ? definition.review(gate.value, values, evidence) : gate.value,
            ),
          },
      diagnosis: undefined,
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
    verified: verified && { delivery: verified.delivery, strategy: undefined },
    registration: definition,
    ratioMetric: completion?.status === 'verified' ? completion.ratioMetric : undefined,
  };
}

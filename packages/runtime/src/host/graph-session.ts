import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { type BaseCheckpointSaver, Command, type StateSnapshot } from '@langchain/langgraph';
import type { ReceiptStore } from '../storage/receipt-store.js';

export interface GraphAction {
  action: 'run' | 'status' | 'resume' | 'decide';
  approval?: string;
  decision?: 'approve' | 'reject';
  claimDecision?: () => void;
}

export interface GraphSession {
  runId: string;
  manifestDigest: string;
  receipts: ReceiptStore;
  recursionLimit: number;
}

interface GraphConfig {
  configurable: { thread_id: string };
  durability: 'sync';
  recursionLimit: number;
}

type ResumeCommand = Command<Record<string, unknown>, never, never>;

interface Graph<Input> {
  readonly checkpointer?: BaseCheckpointSaver | boolean | undefined;
  invoke(input: Input | ResumeCommand | null, config: GraphConfig): Promise<unknown>;
  getState(config: GraphConfig): Promise<StateSnapshot>;
  getStateHistory(config: GraphConfig, options: { limit: number }): AsyncIterable<StateSnapshot>;
}

function pending(session: GraphSession, snapshot: StateSnapshot) {
  const ids = new Set<string>();
  return snapshot.tasks
    .flatMap(task => task.interrupts)
    .map(gate => {
      if (
        !gate.id ||
        ids.has(gate.id) ||
        !gate.value ||
        typeof gate.value !== 'object' ||
        Array.isArray(gate.value) ||
        'decision' in gate.value
      )
        throw new Error('Approval requires an identified request object without a decision');
      ids.add(gate.id);
      const receipt = binding(session, gate.value);
      return {
        id: gate.id,
        gate,
        receipt,
        decision: session.receipts.readDecision(receipt, gate.id),
      };
    });
}

function currentGate(approvals: ReturnType<typeof pending>) {
  return approvals.find(item => !item.decision) ?? approvals.at(-1);
}

function binding(session: GraphSession, value: unknown) {
  return { key: session.runId, inputDigest: digest(value), manifestDigest: session.manifestDigest };
}

// The saver persists the indexed Command and the task's ordered prefix separately.
// Only the latter has reached interrupt(). A crash can leave the Command alone.
async function appliedDecisions(
  session: GraphSession,
  checkpointer: BaseCheckpointSaver,
  config: GraphConfig,
  snapshot: StateSnapshot,
) {
  const tuple = await checkpointer.getTuple(config);
  const writes = tuple?.pendingWrites?.filter(([, channel]) => channel === '__resume__') ?? [];
  const tasks = new Map(snapshot.tasks.map(task => [task.id, task]));
  const pendingIds = new Set(snapshot.tasks.flatMap(task => task.interrupts.map(gate => gate.id)));
  const indexed = new Map<string, string>();
  const invalid = () => new Error('Approval requires reconciliation; no action was repeated');
  for (const [id, , values] of writes) {
    if (tasks.has(id)) continue;
    if (!Array.isArray(values) || !values.length) throw invalid();
    // LangGraph can nest the same indexed answer on redelivery of a Command.
    for (const answer of values.flat(Infinity)) {
      if (!answer || typeof answer !== 'object' || !('decision' in answer)) throw invalid();
      const { decision, ...value } = answer;
      const recorded = session.receipts.readDecision(binding(session, value), id);
      if (!recorded || recorded !== decision) throw invalid();
      indexed.set(id, digest(answer));
    }
  }
  // A completed sibling can retain its last interrupt while another task asks
  // a second question. Reserve answers for those exact tasks before matching
  // any historical prefix. Identical prompt text is not a task identity.
  const applied = new Set<string>();
  const earlier: string[] = [];
  const possible = new Map<string, string>();
  for (const [id, , answers] of writes) {
    const task = tasks.get(id);
    if (!task) continue;
    if (!Array.isArray(answers)) throw invalid();
    for (const [position, answer] of answers.entries()) {
      const identity = digest(answer);
      const current =
        position === answers.length - 1
          ? task.interrupts.find(gate => gate.id && indexed.get(gate.id) === identity)?.id
          : undefined;
      if (!current) earlier.push(identity);
      else if (task.result !== undefined || task.error) applied.add(current);
      else possible.set(current, identity);
    }
  }
  const previous = new Map<string, number>();
  for (const [id, identity] of indexed) {
    if (!pendingIds.has(id)) previous.set(identity, (previous.get(identity) ?? 0) + 1);
  }
  function consumePrevious(identity: string) {
    const count = previous.get(identity);
    if (!count) return false;
    previous.set(identity, count - 1);
    return true;
  }
  for (const identity of earlier) {
    if (!consumePrevious(identity)) throw invalid();
  }
  for (const [id, identity] of possible) {
    if (!consumePrevious(identity)) applied.add(id);
  }
  if (Array.from(previous.values()).some(count => count > 0)) throw invalid();
  return applied;
}

/** A durable decision can precede both the resume write and the next checkpoint. */
async function resumeCommand(
  session: GraphSession,
  checkpointer: BaseCheckpointSaver,
  config: GraphConfig,
  snapshot: StateSnapshot,
  request: GraphAction,
) {
  const approvals = pending(session, snapshot);
  const current = currentGate(approvals);
  if (request.action === 'decide' && (!current || current.id !== request.approval))
    throw new RpcFault('stale_conflict', 'Stale approval');
  if (!current) return snapshot.next.length ? null : undefined;
  if (request.decision) {
    if (request.claimDecision && current.decision)
      throw new RpcFault('stale_conflict', 'Decision already recorded. Resume the run.');
    request.claimDecision?.();
    session.receipts.recordDecision(current.receipt, current.id, request.decision);
    current.decision = request.decision;
  }
  // Parallel interrupts share a superstep. Persist one decision per request and
  // let LangGraph resume all branches together once every interrupt is answered.
  if (approvals.some(item => !item.decision)) return;
  const applied = await appliedDecisions(session, checkpointer, config, snapshot);
  const resume: Record<string, unknown> = Object.create(null);
  for (const { id, gate, decision } of approvals) {
    if (!applied.has(id)) resume[id] = { ...(gate.value as object), decision };
  }
  return Object.keys(resume).length
    ? new Command<Record<string, unknown>, never, never>({ resume })
    : null;
}

/** Advance a native compiled graph to its next interrupt or terminal state.
 * The caller owns the run lock, bound manifest and worker grants. LangGraph owns routing. */
export async function advanceGraph<Input>(
  graph: Graph<Input>,
  session: GraphSession,
  request: GraphAction,
  initial: () => Promise<Input> | Input,
) {
  const { action, approval, decision } = request;
  const { checkpointer } = graph;
  if (
    !checkpointer ||
    typeof checkpointer === 'boolean' ||
    !session.runId ||
    !/^[0-9a-f]{64}$/.test(session.manifestDigest) ||
    !Number.isSafeInteger(session.recursionLimit) ||
    session.recursionLimit < 1 ||
    !['run', 'status', 'resume', 'decide'].includes(action) ||
    (action === 'decide'
      ? !approval || !(decision === 'approve' || decision === 'reject')
      : approval !== undefined || decision !== undefined)
  )
    throw new RpcFault('invalid_params', 'Invalid workflow action or binding');
  const config: GraphConfig = {
    configurable: { thread_id: session.runId },
    durability: 'sync',
    recursionLimit: session.recursionLimit,
  };
  let snapshot = await graph.getState(config);
  if (!snapshot.config.configurable?.checkpoint_id && (action === 'run' || action === 'resume')) {
    await graph.invoke(await initial(), config);
    snapshot = await graph.getState(config);
  } else if (action === 'resume' || action === 'decide') {
    const command = await resumeCommand(session, checkpointer, config, snapshot, request);
    if (command !== undefined) {
      await graph.invoke(command, config);
      snapshot = await graph.getState(config);
    }
  }
  const current = currentGate(pending(session, snapshot));
  const gate = current?.gate;
  const decisionRecorded = Boolean(current?.decision);
  return {
    snapshot,
    gate,
    decisionRecorded,
    history: () => graph.getStateHistory(config, { limit: config.recursionLimit + 2 }),
  };
}

import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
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

function pending(snapshot: StateSnapshot) {
  const waiting = snapshot.tasks.flatMap(task => task.interrupts);
  if (waiting.length > 1) throw new Error('Workflow host supports one approval per checkpoint');
  const gate = waiting[0];
  if (
    gate &&
    (!gate.id ||
      !gate.value ||
      typeof gate.value !== 'object' ||
      Array.isArray(gate.value) ||
      'decision' in gate.value)
  )
    throw new Error('Approval requires an identified request object without a decision');
  return gate;
}

function binding(session: GraphSession, value: unknown) {
  return { key: session.runId, inputDigest: digest(value), manifestDigest: session.manifestDigest };
}

/** A durable decision can precede both the resume write and the next checkpoint. */
async function resumeCommand(
  session: GraphSession,
  checkpointer: BaseCheckpointSaver,
  config: GraphConfig,
  snapshot: StateSnapshot,
  request: GraphAction,
) {
  const gate = pending(snapshot);
  if (request.action === 'decide' && (!gate || gate.id !== request.approval))
    throw new RpcFault('stale_conflict', 'Stale approval');
  if (!gate) return snapshot.next.length ? null : undefined;
  if (!gate.id) throw new Error('Approval has no interrupt identity');
  const receipt = binding(session, gate.value);
  const { receipts } = session;
  const { decision, claimDecision } = request;
  if (decision) {
    if (claimDecision && receipts.readDecision(receipt, gate.id))
      throw new RpcFault('stale_conflict', 'Decision already recorded. Resume the run.');
    claimDecision?.();
    receipts.recordDecision(receipt, gate.id, decision);
  }
  const recorded = receipts.readDecision(receipt, gate.id);
  if (!recorded) return;
  const response = { ...(gate.value as object), decision: recorded };
  const tuple = await checkpointer.getTuple(config);
  const writes = tuple?.pendingWrites?.filter(([, channel]) => channel === '__resume__') ?? [];
  if (!writes.length)
    return new Command<Record<string, unknown>, never, never>({ resume: { [gate.id]: response } });
  const responses = writes.flatMap(([, , values]) => (Array.isArray(values) ? values : [values]));
  if (!responses.some(value => canonicalJson(value) === canonicalJson(response)))
    throw new Error('Approval requires reconciliation; no action was repeated');
  return null;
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
  const gate = pending(snapshot);
  const decisionRecorded = Boolean(
    gate?.id && session.receipts.readDecision(binding(session, gate.value), gate.id),
  );
  return {
    snapshot,
    gate,
    decisionRecorded,
    history: () => graph.getStateHistory(config, { limit: config.recursionLimit + 2 }),
  };
}

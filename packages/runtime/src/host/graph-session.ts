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
  configurable: { thread_id: string; checkpoint_ns?: string };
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

function reconciliation() {
  return new Error('Approval requires reconciliation; no action was repeated');
}

// A Command indexes answers by interrupt ID. LangGraph persists the responses seen
// by interrupt() as an ordered prefix per task, without IDs. Bind each position
// before delivering the Command so two identical questions can never swap answers.
function answerPosition(session: GraphSession, task: string, position: number) {
  const key = digest(['adf.graph-answers/v1', session.runId, task]);
  const receipt = { ...binding(session, position), key };
  const revision = String(position);
  return {
    read: () => session.receipts.readDecision(receipt, revision),
    record: (id: string) => session.receipts.recordDecision(receipt, revision, id),
  };
}

type Task = StateSnapshot['tasks'][number];

interface Checkpoints {
  saver: BaseCheckpointSaver;
  subgraph(namespace: string): Promise<StateSnapshot>;
}

function childNamespace(snapshot: StateSnapshot, task: Task): string | undefined {
  if (task.result !== undefined || !task.interrupts.length) return;
  if (task.state && !('tasks' in task.state)) {
    const child = task.state.configurable?.checkpoint_ns;
    if (typeof child === 'string' && child) return child;
  }
  // LangGraph 1.8 omits task.state on errors. Look up the same native namespace
  // before deciding whether the answer reached the failed node or its child.
  if (task.error) {
    const parent = snapshot.config.configurable?.checkpoint_ns;
    return [parent, `${task.name}:${task.id}`].filter(Boolean).join('|');
  }
}

async function savedAnswers(session: GraphSession, checkpoints: Checkpoints, head: StateSnapshot) {
  const indexed = new Map<string, string>();
  const prefixes = new Map<string, unknown[]>();
  const tasks: Task[] = [];
  async function visit(snapshot: StateSnapshot) {
    const tuple = await checkpoints.saver.getTuple(snapshot.config);
    const ids = new Set(snapshot.tasks.map(task => task.id));
    for (const [id, channel, values] of tuple?.pendingWrites ?? []) {
      if (channel !== '__resume__') continue;
      if (!Array.isArray(values) || !values.length) throw reconciliation();
      if (ids.has(id)) {
        prefixes.set(id, values);
        continue;
      }
      // A redelivered Command may nest copies of the same answer.
      const answers = values.flat(Infinity);
      if (!answers.length) throw reconciliation();
      for (const answer of answers) {
        if (!answer || typeof answer !== 'object' || !('decision' in answer))
          throw reconciliation();
        const { decision, ...value } = answer;
        const recorded = session.receipts.readDecision(binding(session, value), id);
        if (!recorded || recorded !== decision) throw reconciliation();
        indexed.set(id, digest(answer));
      }
    }
    for (const task of snapshot.tasks) {
      // A subgraph forwards its interrupts to the root, but stores its own prefix.
      const namespace = childNamespace(snapshot, task);
      if (namespace) {
        const child = await checkpoints.subgraph(namespace);
        if (child.config.configurable?.checkpoint_id) {
          if (child.config.configurable.checkpoint_ns !== namespace) throw reconciliation();
          await visit(child);
          continue;
        }
      }
      tasks.push(task);
    }
  }
  await visit(head);
  return { indexed, prefixes, tasks };
}

async function resumeAnswers(
  session: GraphSession,
  checkpoints: Checkpoints,
  snapshot: StateSnapshot,
  approvals: ReturnType<typeof pending>,
) {
  const { indexed, prefixes, tasks } = await savedAnswers(session, checkpoints, snapshot);
  const applied = new Set<string>();
  const positions = new Map<string, ReturnType<typeof answerPosition>>();
  for (const task of tasks) {
    const prefix = prefixes.get(task.id) ?? [];
    for (const [position, answer] of prefix.entries()) {
      // Before ordered approvals, a node could have one identified request.
      const legacy =
        position === 0 && task.interrupts.length === 1 ? task.interrupts[0]?.id : undefined;
      const id = answerPosition(session, task.id, position).read() ?? legacy;
      if (!id || indexed.get(id) !== digest(answer) || applied.has(id)) throw reconciliation();
      applied.add(id);
    }
    for (const gate of task.interrupts) {
      if (!gate.id) throw reconciliation();
      // SQLite can retain the previous prefix when the final task writes
      // include output. An error, in contrast, does not prove completion.
      if (task.result !== undefined && indexed.has(gate.id)) applied.add(gate.id);
      positions.set(gate.id, answerPosition(session, task.id, prefix.length));
    }
  }
  const resume: Record<string, unknown> = Object.create(null);
  for (const { id, gate, decision } of approvals) {
    if (applied.has(id)) continue;
    const position = positions.get(id);
    // A nested checkpoint can be ahead of the parent interrupt. Ask the graph
    // to propagate that state without sending a second copy of the answer.
    if (!position && indexed.has(id)) continue;
    if (!position) throw reconciliation();
    position.record(id);
    resume[id] = { ...(gate.value as object), decision };
  }
  return Object.keys(resume).length
    ? new Command<Record<string, unknown>, never, never>({ resume })
    : null;
}

/** A durable decision can precede both the resume write and the next checkpoint. */
async function resumeCommand(
  session: GraphSession,
  checkpoints: Checkpoints,
  snapshot: StateSnapshot,
  request: GraphAction,
) {
  const approvals = pending(session, snapshot);
  const current = currentGate(approvals);
  if (request.action === 'decide' && (!current || current.id !== request.approval))
    throw new RpcFault('stale_conflict', 'Stale approval');
  // getState can project completed task writes before the saver commits the
  // next checkpoint. Reapply those writes with a null input, never the source.
  if (!current) return snapshot.tasks.length || snapshot.next.length ? null : undefined;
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
  return resumeAnswers(session, checkpoints, snapshot, approvals);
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
    const checkpoints: Checkpoints = {
      saver: checkpointer,
      subgraph: namespace =>
        graph.getState({
          ...config,
          configurable: { ...config.configurable, checkpoint_ns: namespace },
        }),
    };
    const command = await resumeCommand(session, checkpoints, snapshot, request);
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

import { expect } from 'vitest';
import type {
  ActionIntent,
  AdvanceResult,
  ArtifactRef,
  Attempt,
  KernelEvent,
  RunFactsProjection,
  Signal,
  WorkflowBundle,
} from '../../packages/kernel/src/index.js';
import {
  advance,
  applyEvents,
  canonicalJson,
  initFork,
  initRun,
  resolveGraphOutputs,
} from '../../packages/kernel/src/index.js';
import { artifact, envelope, now } from '../templates/kernel.js';

/** Every signal is evaluated against both the online and reconstructed projections. */
export class Driver {
  facts!: RunFactsProjection;
  events: KernelEvent[] = [];
  last!: AdvanceResult;
  constructor(
    bundle: WorkflowBundle,
    entryArtifacts: Readonly<Record<string, ArtifactRef>> = {},
    runId = 'run',
  ) {
    this.commit(initRun({ runId, bundle, runMode: 'debug', parameters: {}, entryArtifacts }, now));
  }
  static restore(result: AdvanceResult): Driver {
    const driver = Object.create(Driver.prototype) as Driver;
    driver.events = [];
    driver.commit(result);
    return driver;
  }
  commit(result: AdvanceResult) {
    this.last = result;
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
    if (result.events.length) {
      this.facts = applyEvents(this.facts ?? null, result.events);
      this.events.push(...result.events);
      const persisted = JSON.parse(JSON.stringify(this.events)) as KernelEvent[];
      expect(persisted).toStrictEqual(this.events);
      const rebuilt = applyEvents(null, persisted);
      expect(rebuilt).toStrictEqual(this.facts);
      expect(JSON.stringify(rebuilt)).toBe(JSON.stringify(this.facts));
    }
    return result;
  }
  signal(signal: Signal) {
    const rebuilt = applyEvents(null, JSON.parse(JSON.stringify(this.events)));
    const live = advance(this.facts, signal, now);
    const replay = advance(rebuilt, signal, now);
    expect(replay).toStrictEqual(live);
    expect(JSON.stringify(replay)).toBe(JSON.stringify(live));
    expect(canonicalJson(replay)).toBe(canonicalJson(live));
    return this.commit(live);
  }
  onlyIntent(kind: ActionIntent['kind']) {
    const intents = this.last.intents.filter(intent => intent.kind === kind);
    if (intents.length !== 1) {
      throw new Error(`Expected single ${kind}, got ${intents.length}`);
    }
    return intents[0]!;
  }
  attempt(nodeId?: string): Attempt {
    const attempts = Object.values(this.facts.attempts).filter(
      attempt =>
        ['pending_compile', 'running', 'waiting_write_lock', 'compile_failed', 'failed'].includes(
          attempt.status,
        ) &&
        (!nodeId || attempt.nodeId === nodeId),
    );
    const attempt = attempts.at(-1);
    if (!attempt) {
      throw new Error(`No active attempt: ${nodeId}`);
    }
    return attempt;
  }
  compile(attempt = this.attempt()) {
    const node =
      this.facts.bundle.graphs[this.facts.frames[attempt.frameInstanceId]!.graphDigest]!.nodes[
        attempt.nodeId
      ]!;
    if (node.kind !== 'exec') {
      throw new Error('Expected exec node');
    }
    this.signal({
      kind: 'AttemptReported',
      id: 'compile',
      attemptId: attempt.id,
      state: 'compiled',
      compiledContext: envelope(attempt, node.config),
    });
    return this.facts.attempts[attempt.id]!;
  }
  success(
    outputs: Readonly<Record<string, ArtifactRef>> = {},
    outcome = 'ok',
    attempt = this.attempt(),
  ) {
    if (attempt.status === 'pending_compile') {
      attempt = this.compile(attempt);
    }
    this.signal({
      kind: 'AttemptReported',
      id: 'success',
      attemptId: attempt.id,
      state: 'succeeded',
      outcome,
      outputs,
    });
    return attempt;
  }
  produce(port: string, id: string, outcome = 'ok', attempt = this.attempt()) {
    const ref = artifact(id, attempt.id);
    this.success({ [port]: ref }, outcome, attempt);
    return ref;
  }
  decision(outcome: 'pass' | 'reject', feedbackRef?: ArtifactRef) {
    const activation = Object.values(this.facts.activations).find(
      activation => activation.gate?.status === 'open',
    )!;
    const signal: Signal = {
      kind: 'DecisionRecorded',
      id: 'decision',
      decisionId: activation.gate!.gateInstanceId,
      gateInstanceId: activation.gate!.gateInstanceId,
      bindingDigest: activation.gate!.bindingDigest,
      actorId: 'tester',
      outcome,
      ...(feedbackRef ? { feedbackRef } : {}),
    };
    this.signal(signal);
    return signal;
  }
  checkpoint(nodeId: string) {
    const checkpoint = Object.values(this.facts.checkpoints)
      .filter(checkpoint => checkpoint.completedNodeId === nodeId)
      .at(-1);
    if (!checkpoint) {
      throw new Error(`Checkpoint missing: ${nodeId}`);
    }
    return checkpoint;
  }
  fork(bundle: WorkflowBundle, nodeId: string, newRunId = 'fork') {
    return initFork(
      {
        newRunId,
        sourceEvents: this.events,
        checkpointId: this.checkpoint(nodeId).checkpointId,
        draftBundle: bundle,
      },
      now,
    );
  }
  outputs() {
    const resolved = resolveGraphOutputs(
      this.facts,
      this.facts.rootFrameId,
      this.facts.completedOutcome!,
    );
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }
    return resolved.outputs;
  }
}

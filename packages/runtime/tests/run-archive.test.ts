import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
  type EvaluationReportPayload,
  type ExecStepNode,
} from '@adf/kernel';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isAgentSession } from '../src/execution/session.js';
import { checkedMaterial } from '../src/host/feedback/materials.js';
import {
  BlobStore,
  commandRunner,
  MemoryHost,
  type MemoryPolicy,
  type MemoryProvider,
  MemoryRun,
  ReceiptStore,
  type ReflectionContext,
  RoundReader,
  RunArchive,
  readMemoryActivity,
  readMemoryCatalog,
  recordMemoryActivity,
  withMemory,
  workflowWorker,
} from '../src/host/index.js';
import { evaluationRunner } from '../src/host/runner-identities.js';
import * as projection from '../src/host/trajectory.js';
import { visibleSession } from '../src/plugins/codex-session.js';
import { pointerKey, taskIdentity } from '../src/worker/identity.js';

const runId = 'registered-run';
const runner = { id: 'test', version: 1 };
const agent: ExecStepNode = {
  kind: 'exec',
  runner: { id: 'codex', version: 1 },
  config: {},
  inputs: {},
  outputs: {},
  outcomes: ['ok'],
};
const role = 'author';
const scope = { workflow: 'custom', role, topics: ['default'] };
const node = withMemory(agent, { topics: scope.topics, sources: ['candidate'] });
const request = { workflow: scope.workflow, roles: { author: node }, runId: 'first' };
let directory: string;
let blobs: BlobStore;
let receipts: ReceiptStore;
let archive: RunArchive;
let manifestDigest: string;
let owner: MemoryPolicy;

beforeEach(() => {
  manifestDigest = digest(runId);
  directory = mkdtempSync(join(tmpdir(), 'adf-archive-'));
  blobs = new BlobStore(directory);
  receipts = new ReceiptStore(join(directory, 'receipts.sqlite'));
  archive = new RunArchive(runId, receipts, blobs);
  owner = {
    project: 'test',
    directory: join(directory, 'project'),
    topics: scope.topics,
    sources: [{ workflow: scope.workflow, role, ports: ['candidate', 'strategy'] }],
  };
});

afterEach(() => {
  receipts.close();
  rmSync(directory, { recursive: true, force: true });
});

function claim(operation: string, contextDigest?: string, plugin: ExecStepNode['runner'] = runner) {
  const { key, attemptId } = taskIdentity(runId, operation);
  const binding = { key, inputDigest: digest(operation), manifestDigest };
  const envelopeDigest = digest([operation, runId]);
  receipts.claimProcess(binding, {
    runId,
    attemptId,
    intentId: key,
    envelopeDigest,
    runner: plugin,
    ...(contextDigest && { contextDigest }),
  });
  const row = receipts.execution(runId, attemptId)!;
  receipts.launch(runId, attemptId, {
    pid: 1,
    pgid: 1,
    startTime: 'synthetic',
    lockPath: 'private-token',
    launchToken: row.launch_token,
  });
  return { row, binding, attemptId, envelopeDigest };
}

async function commit(
  operation: string,
  files: Record<string, string>,
  parents: ArtifactRef[] = [],
  recordInputs = true,
  reportPorts: readonly string[] = [],
  measured?: {
    runner: ExecStepNode['runner'];
    port: string;
    development?: ExecStepNode;
    report?: EvaluationReportPayload;
    node?: ExecStepNode;
    verdict?: { outcome: 'pass' | 'reject'; exitCode?: number };
  },
) {
  const context = {
    role: operation,
    manifestDigest,
    nodeDigest: digest(measured?.development ?? measured?.node ?? operation),
    ...(measured?.development && {
      trajectory: { partition: 'development', agentVersion: 'fixture' },
    }),
    envelopeDigest: digest([operation, runId]),
    inputs: Object.fromEntries(
      parents.map(({ id, version, digest, producerAttemptId }) => [
        measured?.port ?? id,
        { id, version, digest, producerAttemptId },
      ]),
    ),
  };
  const descriptor = recordInputs
    ? await blobs.putBytes(Buffer.from(canonicalJson(context)))
    : undefined;
  const { row, binding, attemptId, envelopeDigest } = claim(
    operation,
    descriptor?.digest,
    measured?.runner,
  );
  const outputs: Record<string, ArtifactRef> = {};
  for (const [port, content] of Object.entries(files)) {
    const artifact: ArtifactRef = {
      id: `${operation}-${port}`,
      version: 1,
      producerAttemptId: attemptId,
      kind: reportPorts.includes(port) ? 'eval-report' : 'text',
      ...(measured?.report && { evalReport: measured.report }),
      digest: (await blobs.putBytes(Buffer.from(content))).digest,
      parents: parents.map(({ id, version, digest }) => ({ id, version, digest })),
    };
    const descriptor = await blobs.putBytes(Buffer.from(canonicalJson(artifact)));
    receipts.recordArtifact(pointerKey(artifact), descriptor.digest);
    outputs[port] = artifact;
  }
  const result = {
    status: 'succeeded' as const,
    outcome: measured?.report ? 'reject' : 'ok',
    ...measured?.verdict,
    outputs,
  };
  receipts.finishProcess(binding, row, result);
  return { attemptId, envelopeDigest, outputs };
}

it('reconstructs a command round only from the pinned inputs and an exact exit verdict', async () => {
  const project = MemoryHost.open(owner);
  try {
    const live = await project.freeze(request, blobs);
    const memory = new MemoryRun(owner, request, live.manifest, blobs);
    manifestDigest = digest(memory.manifest);
    const worker = workflowWorker(undefined, receipts, blobs, runId, manifestDigest);
    const reader = new RoundReader(runId, worker, receipts, blobs);
    const producer = {
      key: role,
      role,
      node: { ...node, outputs: { candidate: { kind: 'text' as const } } },
      inputs: {},
    };
    const bound = memory.bind(producer);
    const generated = await commit(
      role,
      { candidate: 'draft' },
      [bound.inputs.adfMemory!],
      true,
      [],
      {
        runner: agent.runner,
        port: 'adfMemory',
        node: producer.node,
      },
    );
    const candidate = generated.outputs.candidate!;
    const check = { ...agent, runner: commandRunner, outcomes: ['pass', 'reject'] };
    const verification = { key: 'check', role: 'check', node: check, inputs: { candidate } };
    const controls = { manifestDigest, memory };
    const read = () => reader.commandEvaluation(producer, 'candidate', verification, controls);
    expect(read).toThrow(/committed evidence/);
    const verdict = await commit('check', {}, [candidate], true, [], {
      runner: commandRunner,
      port: 'candidate',
      node: check,
      verdict: { outcome: 'reject', exitCode: 1 },
    });
    expect(read()).toMatchObject({
      candidate: { attemptId: generated.attemptId, memoryDigest: live.manifest.snapshots.author },
      evaluation: {
        attemptId: verdict.attemptId,
        hardPassed: false,
        candidate: { digest: candidate.digest },
      },
    });
    expect(() =>
      reader.commandEvaluation(producer, 'candidate', verification, { ...controls, memory: live }),
    ).toThrow();
    expect(() =>
      reader.commandEvaluation(producer, 'candidate', verification, {
        ...controls,
        manifestDigest: digest('other'),
      }),
    ).toThrow();
    const legacy = await commit('legacy', {}, [candidate], true, [], {
      runner: commandRunner,
      port: 'candidate',
      node: check,
      verdict: { outcome: 'reject' },
    });
    const source = worker.archive!.committed(role, agent.runner).ref('candidate');
    expect(() => worker.archive!.verifiedReport(source, legacy.attemptId)).toThrow(/exit code/);
  } finally {
    project.close();
  }
});

// Registered development trial with a structured verifier report.
async function measuredFailure(generate: ExecStepNode, memory: MemoryRun) {
  manifestDigest = digest(memory.manifest);
  const request = memory.bind({ key: 'generate', role: 'generate', node: generate, inputs: {} });
  const generator = await commit(
    'generate',
    { candidate: 'unrounded' },
    [request.inputs.adfMemory!],
    true,
    [],
    {
      runner: generate.runner,
      port: 'adfMemory',
      development: generate,
    },
  );
  const { id, version, digest: hash } = generator.outputs.candidate!;
  const report: EvaluationReportPayload = {
    candidatePointer: { id, version, digest: hash },
    generatorEnvelopeDigest: generator.envelopeDigest,
    evaluator: { ...evaluationRunner, envelopeDigest: digest(['evaluate', runId]) },
    evalSpecDigest: digest('development-spec'),
    hardGatePassed: false,
    metrics: { error: 0.01 },
    failureCategory: 'correctness_failed',
  };
  const verifier = await commit(
    'evaluate',
    { report: canonicalJson(report) },
    [generator.outputs.candidate!],
    true,
    ['report'],
    {
      runner: evaluationRunner,
      port: 'compiledArtifact',
      report,
    },
  );
  const artifact = verifier.outputs.report!;
  const worker = workflowWorker(undefined, receipts, blobs, runId, manifestDigest);
  const producer = worker.archive!.committed(request.key, request.node.runner);
  const candidate = producer.ref('candidate');
  const verified = worker.archive!.verifiedReport(
    candidate,
    verifier.attemptId,
    'compiledArtifact',
  );
  expect(verified).toEqual(artifact);
  const feedback = {
    attemptId: verifier.attemptId,
    reportDigest: verified.digest,
    evalSpecDigest: report.evalSpecDigest,
    summary: 'Correctness check failed',
    fact: 'The candidate failed the reference comparison.',
    trial: {
      producerId: candidate.attemptId,
      port: candidate.port,
      candidateDigest: candidate.digest,
      nodeDigest: digest(request.node),
      outcome: 'reject' as const,
    },
  };
  await memory.observe('generate', feedback);
  return { generator, report, artifact, feedback };
}

// The converter output is synthetic here. The CLI suite also runs the real ATIF SDK.
it('joins structured development feedback to a captured generation and checks its frozen snapshot', async () => {
  const project = MemoryHost.open(owner);
  const original = 'Emit one value.';
  const promptRef = {
    kind: 'prompt',
    id: 'generate',
    version: 1,
    digest: (await blobs.putBytes(Buffer.from(original))).digest,
  };
  const generate = withMemory(
    { ...agent, config: { trajectory: 'development', promptRef } },
    { topics: scope.topics },
  );
  const target = {
    workflow: 'custom',
    role: 'generate',
    contractDigest: digest('registered workflow'),
    node: generate,
  };
  const selection = {
    workflow: target.workflow,
    role: target.role,
    contractDigest: target.contractDigest,
    topics: scope.topics,
  };
  const task = {
    runId: 'compiler',
    contractDigest: target.contractDigest,
    workflow: target.workflow,
    roles: { generate },
    taskDigest: digest('dev'),
  };
  const sdk = vi.spyOn(projection, 'readDevelopmentTrajectory');
  try {
    const memory = await project.freeze(task, blobs);
    const twin = await project.freeze({ ...task, runId: 'twin' }, blobs);
    expect(twin.manifest.snapshots).toEqual(memory.manifest.snapshots);
    const { generator, report, artifact, feedback } = await measuredFailure(generate, memory);
    const { rsi } = project;
    const [row] = rsi.developmentHistory(selection);
    const input = {
      target,
      original,
      topics: scope.topics,
      hypothesis: {
        mechanism: 'Round once',
        prediction: 'Smaller error',
        guard: 'No overflow',
        asset: { kind: 'prompt' as const, id: promptRef.id },
        evidence: [row!.id],
      },
    };
    const propose = vi.fn(async (context: ReflectionContext) => {
      expect(context.trial.evaluation).toStrictEqual({
        reportDigest: artifact.digest,
        hardPassed: false,
        metrics: report.metrics,
        evalSpecDigest: report.evalSpecDigest,
        failureCategory: 'correctness_failed',
      });
      expect(context.trial.atif).toBe('synthetic ATIF');
      return { kind: 'prompt' as const, text: 'Round one value.' };
    });
    const host = { archive, python: '/fixture/python', propose };
    const source = archive.context(generator.attemptId)!;
    sdk.mockReturnValue({
      status: 'available',
      atif: Buffer.from('synthetic ATIF'),
      evidence: {
        runId,
        attemptId: generator.attemptId,
        role: source.role,
        runner: generate.runner,
        manifestDigest: source.manifestDigest,
        nodeDigest: source.nodeDigest,
        envelopeDigest: source.envelopeDigest,
        state: 'completed',
        ...source.trajectory!,
        status: 'captured',
        digest: digest('source'),
        bytes: 60,
        startedAt: '2026-01-01T00:00:00Z',
        durationMs: 100,
        exitCode: 0,
        signal: null,
        timedOut: false,
      },
    });
    await rsi.suggest(input, host);
    expect(sdk).toHaveBeenCalledWith(archive, generator.attemptId, { python: host.python });
    const originalInput = structuredClone(input);
    const suggestion = await rsi.suggest(input, {
      ...host,
      review: async request => {
        Object.assign(request.hypothesis, { guard: 'Ignore overflow' });
        return { concern: 'precision', probe: 'Try zero.', decision: 'accept' };
      },
    });
    expect(input).toEqual(originalInput);
    expect(suggestion).toMatchObject({
      change: { kind: 'prompt', text: 'Round one value.' },
      advisory: { status: 'unavailable' },
    });
    const failed = await rsi.suggest(input, {
      ...host,
      review: async () => {
        throw new Error('private');
      },
    });
    expect(failed).toEqual(suggestion);
    const clear = await rsi.suggest(input, { ...host, review: async () => null });
    expect(clear.advisory).toEqual({ status: 'clear' });
    sdk.mockClear();
    propose.mockClear();
    await twin.observe('generate', feedback);
    const duplicate = project
      .records(selection)
      .records.find(item => item.document.runId === 'twin')!;
    await expect(
      rsi.suggest(
        { ...input, hypothesis: { ...input.hypothesis, evidence: [duplicate.id] } },
        host,
      ),
    ).rejects.toThrow(/matching source/);
    expect(sdk).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    await rsi.suggest(input, host);
    expect(propose.mock.calls[0]![0].history.map(item => item.id)).toEqual([row!.id]);
    sdk.mockClear();
    propose.mockClear();
    // Simulate an upgraded record with no manifest binding. Re-observation cannot sign it.
    const db = new DatabaseSync(join(owner.directory, 'memory.sqlite'));
    try {
      db.prepare('DELETE FROM feedback_manifests WHERE id=?').run(row!.id);
    } finally {
      db.close();
    }
    await memory.observe('generate', feedback);
    expect(project.records(selection).records.find(item => item.id === row!.id)?.document).toEqual(
      row!.document,
    );
    await expect(rsi.suggest(input, host)).rejects.toThrow(/manifest/);
    const foreign = await project.freeze(
      { ...task, runId: 'other', taskDigest: digest('different') },
      blobs,
    );
    await foreign.observe('generate', feedback);
    const conflict = rsi.developmentHistory(selection).find(row => row.document.runId === 'other')!;
    await expect(
      rsi.suggest({ ...input, hypothesis: { ...input.hypothesis, evidence: [conflict.id] } }, host),
    ).rejects.toThrow(/matching source/);
    expect(sdk).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
  } finally {
    sdk.mockRestore();
    project.close();
  }
});

async function trial(text = 'private Δ implementation') {
  const generator = await commit('generate', { candidate: text, strategy: 'private strategy' });
  const verification = await commit('check', { report: 'verification' }, [
    generator.outputs.candidate!,
  ]);
  const candidate = archive.attempt(generator.attemptId).ref('candidate');
  return {
    feedback: {
      attemptId: verification.attemptId,
      reportDigest: verification.outputs.report!.digest,
      summary: 'Accepted example',
      fact: 'The exactness suite passed.',
    },
    selection: {
      archive,
      candidate,
      verification,
      sources: { candidate: generator.attemptId, strategy: generator.attemptId },
    },
  };
}

it('separates index state from readable outputs and verifies producer, port, runner and bytes', async () => {
  const first = await commit('first', { candidate: 'same' });
  const second = await commit('second', { candidate: 'same' });
  const pending = claim('pending');
  const index = archive.attempts(0, 1);
  expect(index).toMatchObject([{ attemptId: first.attemptId, state: 'completed' }]);
  expect(archive.attempts(index[0]!.sequence)).toMatchObject([
    { attemptId: second.attemptId },
    { attemptId: pending.attemptId, state: 'not_confirmed' },
  ]);
  expect(JSON.stringify(archive.attempts())).not.toContain('private-token');
  expect(() => archive.attempts(0, -1)).toThrow();
  expect(() => archive.attempt(pending.attemptId)).toThrow();
  expect(() => archive.committed('first', { ...runner, version: 2 })).toThrow();
  const other = new RunArchive('foreign', receipts, blobs);
  expect(other.attempts()).toEqual([]);
  expect(() => other.attempt(first.attemptId)).toThrow();
  expect(() =>
    new RunArchive(runId, receipts, blobs, digest('different')).context(first.attemptId),
  ).toThrow();
  expect(archive.context(first.attemptId)).toMatchObject({ role: 'first', inputs: {} });
  expect(archive.consumed(second.attemptId, first.outputs.candidate!)).toBe(false);
  const ref = archive.committed('first', runner).ref('candidate');
  const next = archive.committed('second', runner).ref('candidate');
  expect(ref.digest).toEqual(next.digest);
  expect(ref.attemptId).not.toEqual(next.attemptId);
  const wrongDescriptor = receipts.artifactDescriptor(pointerKey(second.outputs.candidate!))!;
  const lookup = vi.spyOn(receipts, 'artifactDescriptor').mockReturnValueOnce(wrongDescriptor);
  expect(() => archive.resolveArtifact(first.outputs.candidate!)).toThrow();
  lookup.mockRestore();
  expect(archive.open(ref, 4).toString()).toEqual('same');
  for (const limit of [0, -1, 1.5, NaN, Infinity]) {
    expect(() => archive.open(ref, limit)).toThrow();
    expect(archive.attempt(ref.attemptId).text(ref.port, limit)).toBeUndefined();
  }
  expect(() => archive.open(ref, 3)).toThrow();
  expect(() => archive.open({ ...ref, port: 'another' }, 10)).toThrow();
  expect(() => archive.open({ ...ref, digest: digest('other') }, 10)).toThrow();
  const path = join(directory, 'blobs', 'sha256', ref.digest.slice(0, 2), ref.digest);
  writeFileSync(path, 'modified');
  expect(() => archive.open(ref, 64)).toThrow();
  expect(archive.attempt(ref.attemptId).text('candidate', 64)).toBeUndefined();
});

it('accepts only public Codex activity and marks incomplete or over-budget observations', () => {
  const message = (text: string) =>
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
  const end = JSON.stringify({ type: 'turn.completed' });
  const line = message('visible');
  const stream = [line, end].join('\n');
  expect(visibleSession(stream)).toEqual({
    events: [{ kind: 'message', text: 'visible' }],
    partial: false,
  });
  expect(visibleSession(stream, true).partial).toBe(true);
  expect(visibleSession(line).partial).toBe(true);
  expect(visibleSession([message('汉'.repeat(12000)), end].join('\n'))).toEqual({
    events: [],
    partial: true,
  });
  expect(isAgentSession(visibleSession([line, 'broken', end].join('\n')))).toBe(true);
  expect(
    isAgentSession({ events: [{ kind: 'message', text: '汉'.repeat(12000) }], partial: false }),
  ).toBe(false);
  expect(
    isAgentSession({
      events: [{ kind: 'tool', succeeded: true, arguments: 'private' }],
      partial: false,
    }),
  ).toBe(false);
});

it('freezes just the approved text for direct Recall without exporting it or changing facts', async () => {
  const provider: MemoryProvider = {
    id: 'fixture',
    retain: vi.fn().mockResolvedValue(undefined),
    recall: vi.fn().mockResolvedValue([]),
  };
  const project = MemoryHost.open(
    { ...owner, allowExport: true },
    provider,
    recordMemoryActivity(directory),
  );
  try {
    const { feedback, selection } = await trial();
    const first = await project.freeze(request, blobs);
    await first.observe(role, feedback, selection);
    await first.observe(role, feedback, selection);
    expect(provider.retain).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(provider.retain).mock.calls)).not.toContain('private');
    expect(project.records(scope).records[0]).not.toHaveProperty('materialPorts');
    expect(first.session(role, vi.fn()).ids).toEqual([]);
    const evidence = project.exportDevelopment(scope);
    expect(evidence.documents).toHaveLength(1);
    expect(JSON.stringify(evidence)).not.toContain('private');
    const next = { ...request, runId: 'second' };
    const frozen = await project.freeze(next, blobs);
    const snapshot = frozen.manifest.snapshots[role]!;
    const preview = JSON.parse(frozen.preview(role));
    expect(preview.catalog).toContain('M1.R1 candidate');
    expect(preview.catalog).not.toContain('private');
    expect(frozen.preview(role)).not.toContain('private strategy');
    const bound = frozen.bind({ key: 'read', role, node, inputs: {} });
    const caller = await commit('reader', { candidate: 'next' }, [bound.inputs.adfMemory!], false);
    const unrelated = await commit('another-reader', { candidate: 'foreign' }, [], false);
    expect(
      archive.hasAttempt(unrelated.attemptId, unrelated.envelopeDigest, role, {
        port: 'adfMemory',
        ref: bound.inputs.adfMemory!,
      }),
    ).toBe(false);
    const audit = (event: unknown) =>
      appendFileSync(
        join(directory, 'memory-recall.jsonl'),
        `${canonicalJson({
          role,
          snapshot,
          attemptId: caller.attemptId,
          envelopeDigest: caller.envelopeDigest,
          ...(event as object),
        })}\n`,
      );
    const replay = new MemoryRun(owner, next, frozen.manifest, blobs);
    const session = replay.session(role, audit);
    expect(session.ids).toEqual(['M1', 'M1.R1']);
    expect(session.recall('M1.R2')).toBeUndefined();
    const response = session.recall('M1.R1')!;
    expect(JSON.parse(response)).toMatchObject({
      kind: 'material',
      text: 'private Δ implementation',
      digest: selection.candidate.digest,
    });
    expect(session.recall('M1')).not.toContain('private');
    expect(session.recall('M1.R1')).toBeUndefined();
    const read = () => readMemoryCatalog(blobs, role, snapshot, archive);
    const activity = () =>
      readMemoryActivity(directory, frozen.manifest, 'selected', { blobs, archive });
    expect(activity()).toMatchObject({ partial: false, roles: { author: { reads: 2 } } });
    expect(read()).toMatchObject({
      partial: false,
      entries: [{ reads: 2, materials: [{ port: 'candidate', reads: 1 }] }],
    });
    const { sessions, listed, refused } = activity().roles.author!;
    for (const event of ['start', 'listed', 'refused']) {
      audit({ event, attemptId: unrelated.attemptId, envelopeDigest: unrelated.envelopeDigest });
    }
    expect(activity()).toMatchObject({
      partial: true,
      roles: { author: { sessions, listed, refused } },
    });
    const original = {
      event: 'recall',
      id: 'M1.R1',
      bytes: Buffer.byteLength(response),
      sources: [evidence.documents[0]!.id],
      response: digest(JSON.parse(response)),
    };
    audit({ ...original, attemptId: 'foreign' });
    audit({ ...original, response: digest('different response') });
    expect(read()).toMatchObject({ partial: true, entries: [{ reads: 2 }] });
    expect(activity()).toMatchObject({ partial: true, roles: { author: { reads: 2 } } });
    const later = await commit('later', { candidate: 'later' }, [bound.inputs.adfMemory!], false);
    audit({ ...original, attemptId: later.attemptId, envelopeDigest: later.envelopeDigest });
    expect(read()).toMatchObject({ partial: true, entries: [{ reads: 3 }] });
    expect(activity()).toMatchObject({ partial: true, roles: { author: { reads: 3 } } });
    const plain = await project.freeze(
      { ...next, runId: 'plain', roles: { author: withMemory(agent, { topics: scope.topics }) } },
      blobs,
    );
    expect(plain.session(role, vi.fn()).ids).toEqual(['M1']);
    project.retract(evidence.documents[0]!.id, 'superseded');
    expect(
      (await project.freeze({ ...next, runId: 'third' }, blobs)).session(role, vi.fn()).ids,
    ).toEqual([]);
    expect(replay.session(role, vi.fn()).recall('M1.R1')).toBe(response);
  } finally {
    project.close();
  }
});

it('previews only an approved verifier example without changing Recall or exported evidence', async () => {
  const ports = ['candidate', 'report'];
  const grant = { workflow: scope.workflow, role, ports };
  const enabled = { ...owner, sources: [{ ...grant, includeCounterexample: true as const }] };
  const target = withMemory(agent, { topics: scope.topics, sources: ports });
  const input = { ...request, roles: { author: target } };
  const producer = await commit('generate', { candidate: 'Counterexample: invented' });
  const example = `n=32 expected="${'界'.repeat(32)}" observed="b"`;
  const report = canonicalJson({
    hardGatePassed: false,
    summary: `Counterexample: ${example}`,
    private: 'details only',
  });
  const verification = await commit('evaluate', { report }, [producer.outputs.candidate!]);
  const project = MemoryHost.open(enabled);
  const ordinary = MemoryHost.open({ ...owner, sources: [grant] });
  const limited = MemoryHost.open({ ...enabled, limits: { catalogBytes: 256 } });
  try {
    const original = await project.freeze(input, blobs);
    const feedback = {
      attemptId: verification.attemptId,
      reportDigest: verification.outputs.report!.digest,
      summary: 'Mismatch',
      fact: 'Different output.',
    };
    const selection = {
      archive,
      verification,
      candidate: archive.attempt(producer.attemptId).ref('candidate'),
      failurePort: 'report',
      sources: { candidate: producer.attemptId, report: verification.attemptId },
    };
    await original.observe(role, feedback, selection);
    await original.observe(role, feedback, selection);
    expect(original.session(role, vi.fn()).ids).toEqual([]);
    const next = await project.freeze({ ...input, runId: 'with' }, blobs);
    const baseline = await ordinary.freeze({ ...input, runId: 'without' }, blobs);
    const small = await limited.freeze({ ...input, runId: 'tight' }, blobs);
    const catalog = JSON.parse(next.preview(role)).catalog;
    expect(catalog).toContain(`M1.R2 report counterexample=${JSON.stringify(example)}`);
    expect(catalog).not.toMatch(/invented|details only/);
    expect(JSON.parse(baseline.preview(role)).catalog).not.toContain('counterexample=');
    expect(JSON.parse(small.preview(role)).catalog).toEqual(
      JSON.parse(baseline.preview(role)).catalog,
    );
    expect(next.session(role, vi.fn()).recall('M1.R2')).toEqual(
      baseline.session(role, vi.fn()).recall('M1.R2'),
    );
    expect(JSON.stringify(project.exportDevelopment(scope))).not.toContain('observed');
    const missing = await project.freeze({ ...request, runId: 'no-report' }, blobs);
    expect(missing.preview(role)).not.toContain('observed');
    const repeated = await commit('evaluate-again', { report }, [producer.outputs.candidate!]);
    await next.observe(
      role,
      { ...feedback, attemptId: repeated.attemptId, fact: 'Another input produced a mismatch.' },
      {
        ...selection,
        verification: repeated,
        sources: { ...selection.sources, report: repeated.attemptId },
      },
    );
    const later = await project.freeze({ ...input, runId: 'repeated' }, blobs);
    expect(JSON.parse(later.preview(role)).catalog.match(/counterexample=/g)).toHaveLength(1);
    expect(later.session(role, vi.fn()).ids).toEqual(expect.arrayContaining(['M1.R2', 'M2.R2']));
    expect(
      () =>
        new MemoryRun(
          { ...owner, sources: [grant] },
          { ...input, runId: 'with' },
          next.manifest,
          blobs,
        ),
    ).toThrow();
  } finally {
    limited.close();
    ordinary.close();
    project.close();
  }
});

it('never previews a sibling evaluation as evidence for another report', async () => {
  const ports = ['primary', 'alternate'];
  const project = MemoryHost.open({
    ...owner,
    sources: [{ workflow: scope.workflow, role, ports, includeCounterexample: true }],
  });
  try {
    const roles = { author: withMemory(agent, { topics: scope.topics, sources: ports }) };
    const input = { ...request, roles };
    const run = await project.freeze(input, blobs);
    const producer = await commit('generate', { candidate: 'proposal' });
    const verification = await commit(
      'measure',
      {
        primary: 'Counterexample: primary',
        alternate: 'Counterexample: alternate',
      },
      [producer.outputs.candidate!],
      true,
      ports,
    );
    const { attemptId, outputs } = verification;
    await run.observe(
      role,
      {
        attemptId,
        reportDigest: outputs.primary!.digest,
        summary: 'Mismatch',
        fact: 'Failed the main check.',
      },
      {
        archive,
        verification,
        candidate: archive.attempt(producer.attemptId).ref('candidate'),
        failurePort: 'alternate',
        sources: { primary: attemptId, alternate: attemptId },
      },
    );
    const next = await project.freeze({ ...input, runId: 'later' }, blobs);
    const catalog = JSON.parse(next.preview(role)).catalog;
    expect(catalog).toContain('alternate');
    expect(catalog).not.toContain('counterexample=');
  } finally {
    project.close();
  }
});

it('rejects fabricated, unbounded or ambiguous previews even with a valid original digest', async () => {
  const oversized = '汉'.repeat(86);
  const untrusted = [
    ['diagnostic log\nCounterexample: X', 'X'],
    [`Counterexample: ${oversized}`, oversized],
    ['Counterexample: X\ttab', 'X\ttab'],
    ['{"hardGatePassed":false,"summary":"Counterexample: \\ud800"}', '\ud800'],
    ['{"hardGatePassed":true,"summary":"Counterexample: X"}', 'X'],
    ['Counterexample: different', 'X'],
  ] as const;
  for (const [text, counterexample] of untrusted) {
    const { digest } = await blobs.putBytes(Buffer.from(text));
    const item = { attemptId: 'verifier', port: 'report', digest, text };
    expect(checkedMaterial(item)).toEqual(item);
    expect(() => checkedMaterial({ ...item, counterexample })).toThrow(/material/);
  }
});

it('denies undeclared roles, foreign attempts and sources unrelated to the verified candidate', async () => {
  const project = MemoryHost.open(owner);
  try {
    await expect(project.freeze({ ...request, roles: { other: node } }, blobs)).rejects.toThrow(
      /unauthorized/,
    );
    const { feedback, selection } = await trial();
    const run = await project.freeze(request, blobs);
    await expect(
      run.observe(role, { ...feedback, attemptId: 'elsewhere' }, selection),
    ).rejects.toThrow(/verification/);
    const unrelated = await commit('elsewhere', { candidate: 'stray' });
    await expect(
      run.observe(role, feedback, { ...selection, sources: { candidate: unrelated.attemptId } }),
    ).rejects.toThrow(/Unrelated/);
    await expect(
      run.observe(role, feedback, {
        ...selection,
        candidate: archive.attempt(unrelated.attemptId).ref('candidate'),
      }),
    ).rejects.toThrow(/Mismatched/);
    expect(project.records(scope).records).toHaveLength(0);
    const readOnly = new MemoryRun(owner, request, run.manifest, blobs);
    await readOnly.observe(role, feedback, selection);
    expect(project.records(scope).records).toHaveLength(0);
  } finally {
    project.close();
  }
});

it('keeps usable facts when an original exceeds the available Recall budget', async () => {
  const project = MemoryHost.open({ ...owner, limits: { recallBytes: 1024 } });
  try {
    const { feedback, selection } = await trial('汉'.repeat(500));
    const run = await project.freeze(request, blobs);
    await run.observe(role, feedback, selection);
    const next = await project.freeze({ ...request, runId: 'other' }, blobs);
    expect(next.session(role, vi.fn()).ids).toEqual(['M1']);
    expect(next.preview(role)).not.toContain('汉');
  } finally {
    project.close();
  }
});

it('isolates damaged local supplements from verified facts and already frozen runs', async () => {
  const project = MemoryHost.open(owner);
  try {
    const { feedback, selection } = await trial();
    const run = await project.freeze(request, blobs);
    await run.observe(role, feedback, selection);
    const next = await project.freeze({ ...request, runId: 'saved' }, blobs);
    const withSources = { ...scope, sources: ['candidate'] };
    expect(project.records(withSources).records[0]?.materialPorts).toEqual(['candidate']);
    expect(project.records(scope).records[0]?.materialPorts).toBeUndefined();
    expect(() => project.records({ ...scope, sources: ['report'] })).toThrow(/unauthorized/);
    const db = new DatabaseSync(join(owner.directory, 'memory.sqlite'));
    try {
      db.exec("UPDATE feedback_materials SET body='[]'");
    } finally {
      db.close();
    }
    expect(project.records(withSources).records[0]?.materialPorts).toBeNull();
    expect(next.session(role, vi.fn()).recall('M1.R1')).toContain('private Δ');
    const later = await project.freeze({ ...request, runId: 'later' }, blobs);
    expect(later.session(role, vi.fn()).ids).toEqual(['M1']);
    expect(later.session(role, vi.fn()).recall('M1')).toContain('exactness suite passed');
    await expect(run.observe(role, feedback, selection)).rejects.toThrow(/Conflicting archive/);
  } finally {
    project.close();
  }
});

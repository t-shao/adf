import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import type { EvolutionProposal } from '@adf/experiment';
import {
  type ArtifactRef,
  type CallNode,
  canonicalJson,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  type ExecStepNode,
  type GraphDef,
  type LoopNode,
  type WorkflowBundle,
} from '@adf/kernel';
import type {
  CompareResult,
  EventsResult,
  InspectRunResult,
  PreviewResult,
  RpcResponse,
} from '@adf/protocol';
import { requireAgentIsolation, hostPython as testPython } from '@adf/runtime';
import { expect, it } from 'vitest';
import { stringify } from 'yaml';
import { edge, graph, bundle as graphBundle } from '../../../fixtures/templates/kernel.js';
import {
  FIXTURE_ISOLATION,
  fixtureHostEnabled,
  registerNumericVerifier,
  registerOfflineAgent,
} from '../../runtime/tests/fixtures/offline-host.js';
import type { startWebServer } from '../src/index.js';
import {
  expandTemplateConfig,
  parseTemplateYaml,
  renderTemplateYaml,
} from '../src/templates/index.js';
import { OutcomeStates } from '../src/web/studio.js';
import { benchmarkBWorkflow } from './fixtures/benchmark-b-workflow.js';
import { startFixtureStudio } from './fixtures/offline-studio.js';
import { digest, policyFile, publicDriver } from './fixtures/public-driver.js';

type Config = Record<string, unknown>;
type Editable = {
  bundleDigest: string;
  nodes: { key: string; graphId: string; nodeId: string; values: Config }[];
  frozenEvalSpec: { evalSpecDigest: string } | null;
};
type ProposalPreview = {
  proposal: EvolutionProposal;
  bundleDigest: string;
  previews: {
    nodeId: string;
    before: Exclude<PreviewResult, { oversized: true }>;
    after: Exclude<PreviewResult, { oversized: true }>;
    diff: { path: string; before: unknown; after: unknown }[];
  }[];
};
type Experiment = {
  status: string;
  proposal: EvolutionProposal;
  proposalDigest: string;
  experimentSpecDigest: string;
  baselineRunId: string;
  proposedRunId: string;
  spec: { generatorPermissionPolicyDigest: string };
  comparison?: CompareResult;
  diagnostic?: unknown;
};

function defaults(templateId: string): Config {
  return parseTemplateYaml(renderTemplateYaml(templateId)) as Config;
}

async function studio(options: Parameters<typeof startWebServer>[0]) {
  const web = await startFixtureStudio(options);
  const origin = `http://127.0.0.1:${web.port}`;
  const headers = {
    'X-ADF-Session-Token': web.sessionToken,
    Origin: origin,
    'Content-Type': 'application/json',
  };
  const raw = (path: string, body?: unknown, overrides?: Record<string, string>) =>
    fetch(origin + path, {
      headers: overrides ?? headers,
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
  const api = async <Result>(path: string, body?: unknown): Promise<Result> => {
    const response = await raw(path, body);
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    return data as Result;
  };
  let sequence = 0;
  const rpcRaw = (method: string, params: Config): Promise<RpcResponse> =>
    api('/api/rpc', { jsonrpc: '2.0', id: ++sequence, method, params });
  const rpc = async <Result>(method: string, params: Config = {}): Promise<Result> => {
    const response = await rpcRaw(method, params);
    expect('error' in response ? response.error : undefined).toBeUndefined();
    if ('error' in response) throw new Error(response.error.message);
    return response.result as Result;
  };
  const inspect = (runId: string) => rpc<InspectRunResult>('inspect', { runId });
  const wait = async (runId: string) => {
    for (let count = 0; count < 300; count++) {
      const state = await inspect(runId);
      if (
        state.run.status !== 'running' ||
        state.openGates.length ||
        state.waitingReasons.some(reason => reason.code === 'awaiting_submit')
      )
        return state;
      if (
        state.waitingReasons.some(reason =>
          [
            'compile_failed',
            'attempt_failed',
            'missing_required_input',
            'lineage_mismatch',
          ].includes(reason.code),
        )
      )
        throw new Error(JSON.stringify(state.waitingReasons));
      await setTimeout(30);
    }
    throw new Error(
      `Run did not reach a waiting/terminal state: ${JSON.stringify(await inspect(runId))}`,
    );
  };
  const submit = async (runId: string) => {
    const state = await wait(runId);
    const waiting = state.waitingReasons.find(reason => reason.code === 'awaiting_submit');
    if (!waiting || !('activationId' in waiting)) throw new Error('Expected explicit activation');
    const preview = await rpc<PreviewResult>('preview', {
      mode: 'activation',
      runId,
      targetActivationId: waiting.activationId,
    });
    if (!('envelopeDigest' in preview)) throw new Error('Expected compiled envelope');
    await rpc('submit', {
      runId,
      actorId: 'studio-test',
      idempotencyKey: waiting.activationId,
      targetActivationId: waiting.activationId,
      expectedEnvelopeDigest: preview.envelopeDigest,
    });
    return wait(runId);
  };
  const complete = async (runId: string) => {
    for (let count = 0; count < 10; count++) {
      const state = await wait(runId);
      if (state.run.status !== 'running') {
        expect(state.run.status).toBe('completed');
        return state;
      }
      await submit(runId);
    }
    throw new Error('Too many explicit activations');
  };
  const path = (runId: string, action: string) =>
    `/api/runs/${encodeURIComponent(runId)}/${action}`;
  const editable = (state: InspectRunResult, nodeId: string) => {
    const checkpoint = Object.values(state.checkpoints).find(
      item => item.resumable && item.completedNodeId === nodeId,
    )!;
    return {
      checkpointId: checkpoint.checkpointId,
      form: api<Editable>(
        `${path(state.run.runId, 'editable')}?checkpointId=${encodeURIComponent(checkpoint.checkpointId)}`,
      ),
    };
  };
  return {
    web,
    origin,
    headers,
    raw,
    api,
    rpc,
    rpcRaw,
    inspect,
    wait,
    submit,
    complete,
    path,
    editable,
  };
}

function fakeCodex(directory: string) {
  const executable = join(directory, 'fake-codex');
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi',
      'while [ "$1" != "-o" ]; do shift; done',
      'output="$2"',
      'shift 3',
      'case "$1" in',
      '  *"improved"*"new memory"*) printf 13 > "$output";;',
      '  *) if [ -f incumbent ]; then printf 7 > "$output"; else printf 10 > "$output"; fi;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  registerOfflineAgent(
    executable,
    'codex',
    'codex-cli fixture',
    ({ instructions, hasIncumbent }) => ({
      files: {
        'codex-last-message.txt':
          instructions.includes('improved') && instructions.includes('new memory')
            ? '13'
            : hasIncumbent
              ? '7'
              : '10',
      },
    }),
  );
  return executable;
}

function fakeAgy(directory: string) {
  const executable = join(directory, 'fake-agy');
  writeFileSync(
    executable,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "1.5.26"; exit 0; fi',
      'case "$*" in',
      '  *"improved"*"new memory"*) printf 13 > candidate;;',
      '  *) if [ -f incumbent ]; then printf 7 > candidate; else printf 10 > candidate; fi;;',
      'esac',
      `printf '%s' '{"response":"done"}'`,
    ].join('\n'),
    { mode: 0o700 },
  );
  registerOfflineAgent(executable, 'agy', '1.5.26', ({ instructions, hasIncumbent }) => ({
    files: {
      candidate:
        instructions.includes('improved') && instructions.includes('new memory')
          ? '13'
          : hasIncumbent
            ? '7'
            : '10',
    },
    agyResponse: { response: 'done' },
  }));
  return executable;
}

function verifier(directory: string, minimum = 10) {
  const script = [
    'import json, pathlib, sys',
    'score = int(pathlib.Path(sys.argv[1]).read_text())',
    `passed = score >= ${minimum}`,
    `pathlib.Path("diagnostic.txt").write_text("Compiler diagnostic: ${directory}/source.cpp\\nOPENAI_API_KEY=offline-fixture\\n")`,
    'pathlib.Path(sys.argv[4]).write_text(json.dumps({"hardGatePassed": passed, "metrics": {"score":score} if passed else {}, "diagnosticsRelativePath":"build/diagnostic.txt"}))',
  ].join('\n');
  registerNumericVerifier(script, {
    minimum,
    diagnostic: `Compiler diagnostic: ${directory}/source.cpp\nOPENAI_API_KEY=offline-fixture\n`,
  });
  return script;
}

function compilerConfig(executable: string, script: string, input: Config) {
  const config = defaults('compiler-opt');
  return {
    ...config,
    input,
    budget: { maxIterations: 2 },
    generator: {
      runner: 'codex',
      executable,
      prompt: 'baseline',
      memories: ['old memory'],
      permissions: 'read-only',
    },
    evalSpec: {
      ...(config.evalSpec as Config),
      verifier: { text: script },
      testSet: { text: 'fixture' },
      referenceOutput: { text: '10' },
    },
    routerThreshold: 99,
  };
}

it.each(['codex', 'agy'] as const)(
  'starts a %s compiler template, edits unredacted future fields, previews, compares and pins trace through HTTP',
  async runner => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-studio-'));
    let session: Awaited<ReturnType<typeof studio>> | undefined;
    try {
      const dataDir = join(directory, 'data');
      const assets = join(directory, 'inputs');
      mkdirSync(assets);
      const source = join(assets, 'source.cpp');
      writeFileSync(source, '10');
      const executable = runner === 'agy' ? fakeAgy(directory) : fakeCodex(directory);
      const script = verifier(directory);
      const original = compilerConfig(executable, script, { path: source });
      const config = {
        ...original,
        generator: {
          ...original.generator,
          runner,
          permissions: runner === 'agy' ? 'workspace-write' : 'read-only',
        },
      };
      const edited = {
        ...config,
        generator: { ...config.generator, prompt: 'improved', memories: ['new memory'] },
        routerThreshold: 13,
      };
      const expand = (value: unknown) => expandTemplateConfig(value, { readFile: readFileSync });
      const baselineBundle = expand(config).bundle;
      const proposedBundle = expand(edited).bundle;
      const policyPath = join(directory, 'policy.json');
      policyFile(policyPath, [baselineBundle, proposedBundle], script);
      session = await studio({
        dataDir,
        allowReadRoots: [assets],
        ...(runner === 'agy'
          ? { trustedAgyExecutables: [executable] }
          : { trustedCodexExecutables: [executable] }),
        policyPath,
      });
      const { api, rpc, raw, wait, complete, editable, path } = session;
      const templates = await api<{ templates: { id: string; defaults: Config }[] }>(
        '/api/templates',
      );
      expect(templates.templates.map(template => template.id)).toStrictEqual([
        'compiler-opt',
        'bug-triage',
      ]);
      expect(templates.templates[0]?.defaults).toMatchObject({
        template: 'compiler-opt',
        budget: { maxIterations: 4 },
      });
      const launch = { templateId: 'compiler-opt', runId: 'source', config };
      expect(await api('/api/templates/run', launch)).toMatchObject({
        accepted: true,
        runId: 'source',
      });
      expect(await api('/api/templates/run', launch)).toMatchObject({
        accepted: true,
        runId: 'source',
      });
      const waiting = await wait('source');
      const beforeLoop = editable(waiting, 'prepare_baseline');
      const form = await beforeLoop.form;
      expect(form.bundleDigest).toBe(baselineBundle.bundleDigest);
      const generator = form.nodes.find(node => node.nodeId === 'generate')!;
      const router = form.nodes.find(node => node.nodeId === 'route')!;
      expect(generator.values).toStrictEqual({ prompt: 'baseline', memories: ['old memory'] });
      expect(router.values).toStrictEqual({ routerThreshold: 99 });
      const input = {
        checkpointId: beforeLoop.checkpointId,
        edits: {
          [generator.key]: { prompt: 'improved', memories: ['new memory'] },
          [router.key]: { routerThreshold: 13 },
        },
      };
      const preview = await api<ProposalPreview>(path('source', 'proposal-preview'), input);
      expect(preview.bundleDigest).toBe(proposedBundle.bundleDigest);
      expect(preview.proposal).toMatchObject({
        baselineBundleDigest: baselineBundle.bundleDigest,
        proposedBundleDigest: proposedBundle.bundleDigest,
        evalSpecDigest: form.frozenEvalSpec?.evalSpecDigest,
      });
      expect(preview.previews.find(item => item.nodeId === 'generate')?.after.status).toBe(
        'compiled',
      );
      expect(preview.previews.find(item => item.nodeId === 'generate')?.diff).toContainEqual(
        expect.objectContaining({
          path: 'instructions',
          after: expect.stringContaining('improved'),
        }),
      );
      expect(preview.previews.find(item => item.nodeId === 'route')?.after.status).toBe(
        'pending_bindings',
      );
      expect(
        (await raw(path('source', 'proposal-preview'), { ...input, evalSpec: {} })).status,
      ).toBe(400);
      expect(
        (
          await raw(path('source', 'proposal-preview'), {
            ...input,
            edits: { [generator.key]: { evalSpecDigest: '0'.repeat(64) } },
          })
        ).status,
      ).toBe(400);
      const started = await api<Experiment>(path('source', 'proposal-compare'), input);
      expect(started.status, JSON.stringify(started)).toBe('running');
      const parent = await complete('source');
      const repeated = await api<Experiment>(path('source', 'proposal-compare'), input);
      expect(repeated.experimentSpecDigest).toBe(started.experimentSpecDigest);
      const trajectory = parent.trajectory.loops[0]!;
      expect(trajectory.candidates.map(candidate => candidate.hardGatePassed)).toStrictEqual([
        true,
        false,
      ]);
      expect(trajectory.incumbent?.objectiveScore).toBe(10);
      const diagnostic = trajectory.candidates[1]!.reportRef.evalReport!.diagnosticsRef!.digest;
      const blob = await api<{ text: string }>(`/api/blobs/${diagnostic}/preview`);
      expect(blob.text).toContain('Compiler diagnostic');
      expect(blob.text).not.toContain(directory);
      expect(blob.text).not.toContain('offline-fixture');
      const inner = editable(parent, 'generate');
      const innerForm = await inner.form;
      expect(innerForm.nodes.map(node => node.nodeId)).toStrictEqual(['route']);
      expect(innerForm.frozenEvalSpec).toStrictEqual(form.frozenEvalSpec);
      const innerRouter = innerForm.nodes[0]!;
      const innerPreview = await api<ProposalPreview>(path('source', 'proposal-preview'), {
        checkpointId: inner.checkpointId,
        edits: { [innerRouter.key]: { routerThreshold: 10 } },
      });
      expect(innerPreview.previews[0]?.after.status).toBe('pending_bindings');
      const [left, right] = [
        await complete(started.baselineRunId),
        await complete(started.proposedRunId),
      ];
      expect(left.trajectory.loops[0]?.incumbent?.objectiveScore).toBe(10);
      expect(right.trajectory.loops[0]?.incumbent?.objectiveScore).toBe(13);
      const result = await api<Experiment>(path('source', 'proposal-compare'), input);
      expect(result).toMatchObject({
        status: 'complete',
        proposalDigest: started.proposalDigest,
        experimentSpecDigest: started.experimentSpecDigest,
        comparison: {
          comparable: true,
          verdict: { decision: 'accept', baselineScore: 10, proposedScore: 13 },
        },
      });
      expect(await rpc('inspect', { runId: 'source' })).toStrictEqual(parent);
      const stored = await raw(`/api/blobs/${result.proposalDigest}`);
      expect(JSON.parse(await stored.text())).toStrictEqual(result.proposal);
      const db = new DatabaseSync(join(dataDir, 'adf.sqlite'), { readOnly: true });
      try {
        for (const runId of [result.baselineRunId, result.proposedRunId]) {
          for (const objectRef of [result.proposalDigest, result.experimentSpecDigest]) {
            expect(
              db
                .prepare('SELECT object_ref FROM pins WHERE owner_id = ? AND object_ref = ?')
                .get(runId, objectRef)?.object_ref,
            ).toBe(objectRef);
          }
        }
      } finally {
        db.close();
      }
      const events = await rpc<EventsResult>('events', {
        runId: result.proposedRunId,
        afterEventSeq: 0,
        limit: 1,
      });
      expect(events.events[0]).toMatchObject({
        kind: 'RunInitialized',
        bundle: { bundleDigest: proposedBundle.bundleDigest },
      });
      expect(JSON.stringify(events)).not.toContain(executable);
      if (runner === 'agy') {
        const drifted = { ...edited, generator: { ...edited.generator, prompt: 'improved again' } };
        const driftBundle = expand(drifted).bundle;
        policyFile(policyPath, [baselineBundle, proposedBundle, driftBundle], script);
        const driftInput = {
          ...input,
          edits: {
            ...input.edits,
            [generator.key]: { prompt: 'improved again', memories: ['new memory'] },
          },
        };
        await session.web.close();
        session = await studio({
          dataDir,
          allowReadRoots: [assets],
          trustedAgyExecutables: [executable],
          policyPath,
        });
        const drift = await session.api<Experiment>(path('source', 'proposal-compare'), driftInput);
        await session.complete(drift.baselineRunId);
        await session.web.close();
        const extraReadRoot = join(directory, 'extra-read-root');
        mkdirSync(extraReadRoot);
        session = await studio({
          dataDir,
          allowReadRoots: [assets, extraReadRoot],
          trustedAgyExecutables: [executable],
          policyPath,
        });
        await session.complete(drift.proposedRunId);
        const rejected = await session.api<Experiment>(
          path('source', 'proposal-compare'),
          driftInput,
        );
        expect(rejected.comparison).toMatchObject({
          comparable: false,
          reasons: expect.arrayContaining(['eval_manifest_or_policy_mismatch']),
        });
        expect(rejected.comparison?.verdict).toBeUndefined();
      }
    } finally {
      await session?.web.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60000,
);

it.each(['codex', 'agy'] as const)(
  'compiles a %s inner-loop checkpoint, retries after host authorization changes, and preserves the source',
  async runner => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-studio-inner-'));
    let session: Awaited<ReturnType<typeof studio>> | undefined;
    try {
      const executable = runner === 'agy' ? fakeAgy(directory) : fakeCodex(directory);
      const trusted =
        runner === 'agy'
          ? { trustedAgyExecutables: [executable] }
          : { trustedCodexExecutables: [executable] };
      const script = verifier(directory);
      const manifest = canonicalJson({
        verifierDigest: digest(script),
        testSetDigest: digest('fixture'),
        referenceOutputDigest: digest('10'),
        toolchain: { version: 'fixture', verifierExecutable: testPython() },
        compilerArgs: [],
        metric: 'score',
        direction: 'maximize',
        aggregation: 'single',
      });
      const prompt = (text: string) => ({
        id: 'candidate-prompt',
        version: 1,
        digest: digest(text),
      });
      const baseline = benchmarkBWorkflow(
        digest(manifest),
        executable,
        prompt('baseline'),
        undefined,
        runner,
      );
      const proposed = benchmarkBWorkflow(
        digest(manifest),
        executable,
        prompt('improved new memory'),
        undefined,
        runner,
      );
      const policyPath = join(directory, 'policy.json');
      policyFile(policyPath, [baseline, proposed], script);
      session = await studio({
        dataDir: join(directory, 'data'),
        ...trusted,
        policyPath,
      });
      const { rpc, api, wait, submit, editable, path } = session;
      // The fixture contains explicit A/B steps not present in the compiler template.
      // Seed it through the existing public protocol solely to exercise position ②.
      for (const content of [script, 'fixture', '10', manifest, 'baseline']) {
        await rpc('blob.put', { contentBase64: Buffer.from(content).toString('base64') });
      }
      await rpc('run', {
        runId: 'inner',
        runMode: 'debug',
        idempotencyKey: 'inner',
        bundle: baseline,
        parameters: {},
        entryArtifacts: {
          source: {
            id: 'source',
            version: 1,
            digest: digest('10'),
            kind: 'file',
            producerAttemptId: null,
            parents: [],
          },
        },
      });
      const preLoop = editable(await wait('inner'), 'prepare_baseline');
      const preLoopForm = await preLoop.form;
      const preLoopGenerator = preLoopForm.nodes.find(node => node.nodeId === 'C')!;
      const outerInput = {
        checkpointId: preLoop.checkpointId,
        edits: { [preLoopGenerator.key]: { prompt: 'improved new memory' } },
      };
      const outerPreview = await api<ProposalPreview>(
        path('inner', 'proposal-preview'),
        outerInput,
      );
      expect(outerPreview.previews[0]?.before.status).toBe('pending_bindings');
      const outer = await api<Experiment>(path('inner', 'proposal-compare'), outerInput);
      expect(outer.status).toBe('running');
      const state = await submit('inner');
      const cut = editable(state, 'B');
      const form = await cut.form;
      expect(form.nodes.map(node => node.nodeId)).toStrictEqual(['C']);
      const input = {
        checkpointId: cut.checkpointId,
        edits: { [form.nodes[0]!.key]: { prompt: 'improved new memory' } },
      };
      const preview = await api<ProposalPreview>(path('inner', 'proposal-preview'), input);
      expect(preview.bundleDigest).toBe(proposed.bundleDigest);
      expect(preview.previews[0]?.after.status).toBe('compiled');
      expect(preview.previews[0]?.diff).toContainEqual(
        expect.objectContaining({
          path: 'instructions',
          before: expect.stringContaining('baseline'),
          after: expect.stringContaining('improved new memory'),
        }),
      );
      await session.web.close();
      session = undefined;
      const dataDir = join(directory, 'data');
      policyFile(policyPath, [baseline], script);
      session = await studio({ dataDir, ...trusted, policyPath });
      const blocked = await session.api<Experiment>(path('inner', 'proposal-compare'), input);
      expect(blocked.status).toBe('fork_blocked');
      expect(blocked.diagnostic).toMatchObject({ data: { code: 'debug_isolation_refused' } });
      const baselineState = await session.complete(blocked.baselineRunId);
      expect(await session.rpcRaw('inspect', { runId: blocked.proposedRunId })).toMatchObject({
        error: { data: { code: 'run_not_found' } },
      });
      await session.web.close();
      session = undefined;
      policyFile(policyPath, [baseline, proposed], script);
      session = await studio({ dataDir, ...trusted, policyPath });
      const retried = await session.api<Experiment>(path('inner', 'proposal-compare'), input);
      expect(retried).toMatchObject({
        status: 'running',
        baselineRunId: blocked.baselineRunId,
        proposedRunId: blocked.proposedRunId,
        proposalDigest: blocked.proposalDigest,
        experimentSpecDigest: blocked.experimentSpecDigest,
      });
      expect(await session.inspect(retried.baselineRunId)).toStrictEqual(baselineState);
      await session.complete(retried.proposedRunId);
      const result = await session.api<Experiment>(path('inner', 'proposal-compare'), input);
      expect(result.comparison).toMatchObject({
        comparable: true,
        verdict: { decision: 'accept' },
      });
      expect(await session.rpc('inspect', { runId: 'inner' })).toStrictEqual(state);
      await session.complete('inner');
      await session.complete(outer.baselineRunId);
      await session.complete(outer.proposedRunId);
      const outerRepeated = await session.api<Experiment>(
        path('inner', 'proposal-compare'),
        outerInput,
      );
      expect(outerRepeated).toMatchObject({
        experimentSpecDigest: outer.experimentSpecDigest,
        status: 'complete',
        comparison: { comparable: true, verdict: { decision: 'accept' } },
      });
    } finally {
      await session?.web.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60000,
);

it('launches a bug-triage template and approves or rejects the human gate through Studio', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-studio-gate-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const config = {
      ...defaults('bug-triage'),
      diagnose: {
        runner: 'shell-exec',
        command: {
          executable: '/bin/cp',
          args: ['{{input.reproduction}}', '{{output.diagnosis}}'],
        },
      },
      fix: {
        runner: 'shell-exec',
        command: { executable: '/bin/cp', args: ['{{input.diagnosis}}', '{{output.candidate}}'] },
      },
    };
    const policyPath = join(directory, 'policy.json');
    policyFile(policyPath, [expandTemplateConfig(config).bundle], '');
    session = await studio({ dataDir: join(directory, 'data'), policyPath });
    for (const outcome of ['pass', 'reject']) {
      const runId = `triage-${outcome}`;
      await session.api('/api/templates/run', { templateId: 'bug-triage', runId, config });
      const waiting = await session.wait(runId);
      const gate = waiting.openGates[0]!;
      await session.rpc('decide_gate', {
        runId,
        actorId: 'studio',
        decisionId: runId,
        idempotencyKey: runId,
        gateInstanceId: gate.gateInstanceId,
        bindingDigest: gate.bindingDigest,
        outcome,
        reason: 'Reviewed diagnostic',
      });
      const complete = await session.complete(runId);
      expect(complete.trajectory.completedOutcome).toBe(
        outcome === 'pass' ? 'verified' : 'rejected',
      );
    }
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('authenticates new APIs, bounds previews and refuses path, trust and oversized input', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-studio-security-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const allowed = join(directory, 'allowed');
    mkdirSync(allowed);
    const secret = join(directory, 'outside.txt');
    writeFileSync(secret, 'secret');
    const link = join(allowed, 'escape');
    symlinkSync(secret, link);
    session = await studio({ dataDir: join(directory, 'data'), allowReadRoots: [allowed] });
    const { raw, rpc, api, headers, origin, web } = session;
    for (const path of [
      '/api/templates',
      '/api/runs/missing/editable?checkpointId=missing',
      `/api/blobs/${'0'.repeat(64)}/preview`,
    ]) {
      expect((await raw(path, undefined, {})).status).toBe(403);
      expect((await raw(path, undefined, { ...headers, 'X-ADF-Session-Token': '0' })).status).toBe(
        403,
      );
    }
    for (const path of [
      '/api/templates/run',
      '/api/runs/missing/proposal-preview',
      '/api/runs/missing/proposal-compare',
    ]) {
      expect((await raw(path, {}, { ...headers, Origin: 'https://foreign.example' })).status).toBe(
        403,
      );
      expect((await raw(path, {}, { 'X-ADF-Session-Token': web.sessionToken })).status).toBe(403);
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${origin}/api/templates`,
        { headers: { Host: 'foreign.example', 'X-ADF-Session-Token': web.sessionToken } },
        response => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(403);
    const launch = {
      templateId: 'compiler-opt',
      runId: 'forbidden',
      config: defaults('compiler-opt'),
    };
    for (const path of [secret, link]) {
      expect(
        (
          await raw('/api/templates/run', {
            ...launch,
            config: { ...launch.config, input: { path } },
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await raw('/api/templates/run', {
          ...launch,
          config: { ...launch.config, runMode: 'production' },
        })
      ).status,
    ).toBe(400);
    expect((await raw('/api/templates/run', { ...launch, trustedExecution: true })).status).toBe(
      400,
    );
    const denied = await raw('/api/templates/run', launch);
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({
      error: { data: { code: 'debug_isolation_refused' } },
    });
    expect(
      (
        await raw('/api/templates/run', {
          ...launch,
          config: { ...launch.config, input: { text: 'x'.repeat(4 * 1024 * 1024) } },
        })
      ).status,
    ).toBe(400);
    expect(await rpc('inspect')).toStrictEqual({ runs: [] });
    const text = `OPENAI_API_KEY=secret-value\n${directory}/private.txt\n${'line\n'.repeat(10000)}`;
    const stored = await rpc<{ digest: string }>('blob.put', {
      contentBase64: Buffer.from(text).toString('base64'),
    });
    const preview = await api<{ text: string; truncated: boolean }>(
      `/api/blobs/${stored.digest}/preview`,
    );
    expect(preview.truncated).toBe(true);
    expect(preview.text.split('\n').length).toBeLessThanOrEqual(200);
    expect(preview.text).not.toContain('secret-value');
    expect(preview.text).not.toContain(directory);
    const staticPage = await fetch(origin);
    expect(staticPage.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await staticPage.text();
    expect(html).toContain('type="module" src="/app.js"');
    expect(html).not.toMatch(/(?:src|href)=["']https?:/);
    const script = await (await fetch(`${origin}/app.js`)).text();
    const css = await (await fetch(`${origin}/style.css`)).text();
    expect(script).not.toContain('innerHTML');
    expect(script).not.toMatch(/fetch\(["']https?:/);
    expect(css).not.toMatch(/@import|url\(https?:/);
    execFileSync(process.execPath, [
      '--check',
      new URL('../src/web/static/app.js', import.meta.url).pathname,
    ]);
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('round-trips allowlisted asset paths in structured YAML and forks future non-evaluated work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-studio-yaml-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const source = join(directory, 'source: fixture.txt');
    writeFileSync(source, '10');
    const executable = fakeCodex(directory);
    const config = {
      ...defaults('bug-triage'),
      input: { path: source },
      diagnose: {
        runner: 'shell-exec',
        command: {
          executable: '/bin/cp',
          args: ['{{input.reproduction}}', '{{output.diagnosis}}'],
        },
      },
      fix: { runner: 'codex', executable, prompt: 'baseline', permissions: 'read-only' },
    };
    const edited = { ...config, fix: { ...config.fix, prompt: 'improved new memory' } };
    const policyPath = join(directory, 'policy.json');
    const expand = (raw: unknown) => expandTemplateConfig(raw, { readFile: readFileSync }).bundle;
    const yamlConfig = {
      ...config,
      fix: {
        runner: 'shell-exec',
        command: { executable: '/bin/cp', args: ['{{input.diagnosis}}', '{{output.candidate}}'] },
      },
    };
    policyFile(policyPath, [expand(config), expand(edited), expand(yamlConfig)], '');
    session = await studio({
      dataDir: join(directory, 'data'),
      allowReadRoots: [directory],
      trustedCodexExecutables: [executable],
      policyPath,
    });
    const exported = await session.api<{ yaml: string }>('/api/templates/export', yamlConfig);
    expect(parseTemplateYaml(exported.yaml)).toMatchObject({ input: { path: source } });
    const imported = await session.api<Config>('/api/templates/import', { yaml: exported.yaml });
    expect(imported.input).toStrictEqual({ path: source });
    const unauthorized = await session.api<Config>('/api/templates/import', {
      yaml: stringify({ ...yamlConfig, input: { path: '/etc/passwd' } }),
    });
    expect(unauthorized.input).toStrictEqual({ path: '[unauthorized local path]' });
    expect(imported).toStrictEqual(yamlConfig);
    await session.api('/api/templates/run', {
      templateId: 'bug-triage',
      runId: 'yaml-roundtrip',
      config: imported,
    });
    expect((await session.wait('yaml-roundtrip')).openGates).toHaveLength(1);
    const evaluation = defaults('compiler-opt').evalSpec as Config;
    const evalRoundtrip = {
      ...defaults('compiler-opt'),
      input: { path: source },
      evalSpec: {
        ...evaluation,
        verifier: { path: source },
        testSet: { path: source },
        referenceOutput: { path: source },
      },
    };
    const evalYaml = await session.api<{ yaml: string }>('/api/templates/export', evalRoundtrip);
    expect(await session.api('/api/templates/import', { yaml: evalYaml.yaml })).toStrictEqual(
      evalRoundtrip,
    );
    // Separately exercise the editable agent workflow at a human-gate checkpoint.
    await session.api('/api/templates/run', {
      templateId: 'bug-triage',
      runId: 'triage-edit',
      config,
    });
    const parent = await session.wait('triage-edit');
    const gate = parent.openGates[0]!;
    expect(gate.bindings[0]).toMatchObject({
      consumerPort: 'diagnosis',
      ref: { kind: 'file', digest: digest('10') },
    });
    expect(await session.api(`/api/blobs/${gate.bindings[0]!.ref.digest}/preview`)).toMatchObject({
      text: '10',
    });
    expect(await (await session.raw(`/api/blobs/${gate.bindings[0]!.ref.digest}`)).text()).toBe(
      '10',
    );
    const cut = session.editable(parent, 'diagnose');
    const form = await cut.form;
    expect(form.frozenEvalSpec).toBeNull();
    const fix = form.nodes.find(node => node.nodeId === 'fix')!;
    const result = await session.api<{ runId: string; proposal: null; bundleDigest: string }>(
      session.path('triage-edit', 'proposal-fork'),
      { checkpointId: cut.checkpointId, edits: { [fix.key]: { prompt: 'improved new memory' } } },
    );
    expect(result).toMatchObject({ proposal: null, bundleDigest: expand(edited).bundleDigest });
    const fork = await session.wait(result.runId);
    expect(fork.run.runMode).toBe('debug');
    expect(fork.openGates[0]?.bindingDigest).toBe(gate.bindingDigest);
    expect(await session.inspect('triage-edit')).toStrictEqual(parent);
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('[os-agent] redacts one startup policy snapshot and identifies an attached owner', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-studio-policy-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  let owner: Awaited<ReturnType<typeof publicDriver>> | undefined;
  try {
    const dataDir = join(directory, 'data');
    const policyPath = join(directory, 'policy.json');
    const credential = 'opaque-fixture-credential';
    const replacement = 'different-fixture-credential';
    const customHome = 'opaque-service-home-credential';
    const executable = join(directory, 'fixture-codex');
    writeFileSync(
      executable,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli fixture"; exit 0; fi',
        'while [ "$1" != "-o" ]; do shift; done',
        'printf "%s" "$OPENAI_API_KEY" > "$2"',
      ].join('\n'),
      { mode: 0o700 },
    );
    const config = compilerConfig(executable, verifier(directory), { text: '10' });
    policyFile(policyPath, [expandTemplateConfig(config).bundle], verifier(directory));
    const oldPolicy = JSON.parse(readFileSync(policyPath, 'utf8'));
    oldPolicy.debugCredentials.codex.OPENAI_API_KEY = credential;
    oldPolicy.debugCredentials.codex.ADF_DEBUG_SERVICE_HOME = customHome;
    writeFileSync(policyPath, JSON.stringify(oldPolicy));
    // startWebServer synchronously captures the file before its first await.
    const starting = studio({ dataDir, policyPath, trustedCodexExecutables: [executable] });
    writeFileSync(
      policyPath,
      JSON.stringify({
        trustedExecution: [],
        debugCredentials: { codex: { OPENAI_API_KEY: replacement } },
      }),
    );
    session = await starting;
    // Only the original snapshot authorizes these exact nodes.
    await session.api('/api/templates/run', {
      runId: 'snapshot',
      templateId: 'compiler-opt',
      config,
    });
    const waiting = await session.wait('snapshot');
    expect(waiting.waitingReasons.some(reason => reason.code === 'awaiting_submit')).toBe(true);
    // The fixture's output is synthetic and confirms the Driver got the original secret.
    const activation = waiting.waitingReasons.find(reason => reason.code === 'awaiting_submit')!;
    if (!('activationId' in activation)) throw new Error('Missing activation');
    const preview = await session.rpc<PreviewResult>('preview', {
      mode: 'activation',
      runId: 'snapshot',
      targetActivationId: activation.activationId,
    });
    if (!('envelopeDigest' in preview)) throw new Error('Missing envelope');
    await session.rpc('submit', {
      runId: 'snapshot',
      actorId: 'test',
      idempotencyKey: 'snapshot-submit',
      targetActivationId: activation.activationId,
      expectedEnvelopeDigest: preview.envelopeDigest,
    });
    // Evaluator rejects the nonnumeric fixture; the completed generator artifact
    // is still stored in CAS. Poll its recorded attempt rather than the evaluator.
    for (let count = 0; count < 100; count++) {
      const inspected = await session.inspect('snapshot');
      if (
        inspected.trajectory.attempts.some(
          attempt => attempt.nodeId === 'generate' && attempt.status === 'succeeded',
        )
      )
        break;
      await setTimeout(30);
    }
    const produced = await session.raw(`/api/blobs/${digest(credential)}/preview`);
    expect(produced.status).toBe(200);
    expect(await produced.json()).toMatchObject({ text: '[redacted credential]' });
    const stored = await session.rpc<{ digest: string }>('blob.put', {
      contentBase64: Buffer.from(`${credential}\n${customHome}\n${replacement}`).toString('base64'),
    });
    const response = await session.raw(`/api/blobs/${stored.digest}/preview`);
    expect(response.headers.get('X-ADF-Policy-Synced')).toBe('true');
    expect(await response.json()).toMatchObject({
      text: `[redacted credential]\n[redacted credential]\n${replacement}`,
    });
    await session.web.close();
    session = undefined;
    owner = await publicDriver(dataDir, ['--policy', policyPath]);
    session = await studio({ dataDir });
    const bare = [
      'AIzaabcdefghijklmnopqrstuv',
      'ya29.fixture-token',
      'ghp_abcdefghijklmnopqrstuv',
      'glpat-abcdefghijklmnop',
      'xoxb-12345-fixture-token',
      'sk-abcdefghijklmnop',
    ];
    const blob = await owner.put(bare.join('\n'));
    const attached = await session.raw(`/api/blobs/${blob}/preview`);
    expect(attached.headers.get('X-ADF-Policy-Synced')).toBe('false');
    expect(await attached.json()).toMatchObject({
      text: bare.map(() => '[redacted credential]').join('\n'),
    });
  } finally {
    await session?.web.close();
    await owner?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it.each(['codex', 'agy'] as const)(
  'compares router-only edits forked directly after a %s generator completes',
  async runner => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-after-gen-'));
    let session: Awaited<ReturnType<typeof studio>> | undefined;
    try {
      const dataDir = join(directory, 'data');
      const executable = runner === 'agy' ? fakeAgy(directory) : fakeCodex(directory);
      const script = verifier(directory);
      const original = compilerConfig(executable, script, { text: '10' });
      const config = {
        ...original,
        budget: { maxIterations: 1 },
        generator: {
          ...original.generator,
          runner,
          permissions: runner === 'agy' ? 'workspace-write' : 'read-only',
        },
      };
      const edited = { ...config, routerThreshold: 13 };
      const baselineBundle = expandTemplateConfig(config).bundle;
      const proposedBundle = expandTemplateConfig(edited).bundle;
      const policyPath = join(directory, 'policy.json');
      policyFile(policyPath, [baselineBundle, proposedBundle], script);
      session = await studio({
        dataDir,
        ...(runner === 'agy'
          ? { trustedAgyExecutables: [executable] }
          : { trustedCodexExecutables: [executable] }),
        policyPath,
      });
      await session.api('/api/templates/run', {
        runId: 'source',
        templateId: 'compiler-opt',
        config,
      });
      // Complete prepare_baseline + generate, stopping inside loop right before route/evaluate.
      await session.wait('source');
      const afterGenerate = await session.submit('source');
      const checkpoint = session.editable(afterGenerate, 'generate');
      const form = await checkpoint.form;
      const router = form.nodes.find(node => node.nodeId === 'route')!;
      const experiment = await session.api<Experiment>(session.path('source', 'proposal-compare'), {
        checkpointId: checkpoint.checkpointId,
        edits: { [router.key]: { routerThreshold: 13 } },
      });
      expect(experiment.status).toBe('running');
      await session.complete(experiment.baselineRunId);
      await session.complete(experiment.proposedRunId);
      const compared = await session.rpc<CompareResult>('compare', {
        experimentSpecDigest: experiment.experimentSpecDigest,
        baselineRunId: experiment.baselineRunId,
        proposedRunId: experiment.proposedRunId,
      });
      expect(compared.comparable).toBe(true);
      expect(compared.reasons).toStrictEqual([]);
      expect(compared.verdict).toBeDefined();
    } finally {
      await session?.web.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30000,
);

it('isolates loop generator permissions from same-named nodes in enclosing graphs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-same-node-id-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const dataDir = join(directory, 'data');
    const executable = fakeCodex(directory);
    const script = verifier(directory);
    const base = expandTemplateConfig(compilerConfig(executable, script, { text: '10' }));
    const body =
      base.bundle.graphs[
        (base.bundle.graphs[base.bundle.entry]!.nodes.search as { bodyGraphDigest: string })
          .bodyGraphDigest
      ]!;
    const rootOriginal = base.bundle.graphs[base.bundle.entry]!;
    const loopGen = body.nodes.generate as ExecStepNode;
    const prep = rootOriginal.nodes.prepare_baseline as ExecStepNode;
    const rootGen: ExecStepNode = {
      ...loopGen,
      inputs: prep.inputs,
      outputs: prep.outputs,
      config: {
        ...loopGen.config,
        sandbox: 'workspace-write',
        inputFiles: { source: 'source.cpp' },
        outputSpecs: {
          [Object.keys(prep.outputs)[0]!]: { kind: 'file', fromLastMessage: true },
        },
      },
    };
    const bodyReadOnly: GraphDef = {
      ...body,
      nodes: {
        ...body.nodes,
        generate: {
          ...loopGen,
          config: { ...loopGen.config, sandbox: 'read-only' },
        },
      },
    };
    const bodyReadOnlyDigest = computeGraphDigest(bodyReadOnly);
    const searchOriginal = rootOriginal.nodes.search as LoopNode;
    const rootGraph: GraphDef = {
      ...rootOriginal,
      entryNodeId: 'generate',
      nodes: {
        ...Object.fromEntries(
          Object.entries(rootOriginal.nodes).filter(([id]) => id !== 'prepare_baseline'),
        ),
        generate: rootGen,
        search: {
          ...searchOriginal,
          bodyGraphDigest: bodyReadOnlyDigest,
          budget: { maxIterations: 1 },
        },
      },
      edges: [
        {
          id: 'root_gen_to_search',
          from: 'generate',
          outcome: 'ok',
          to: { kind: 'node', nodeId: 'search' },
        },
        ...rootOriginal.edges.filter(edge => edge.from !== 'prepare_baseline'),
      ],
    };
    const entryDigest = computeGraphDigest(rootGraph);
    const core = {
      irVersion: 'wf.ir/v1' as const,
      entry: entryDigest,
      graphs: { [entryDigest]: rootGraph, [bodyReadOnlyDigest]: bodyReadOnly },
    };
    const bundle: WorkflowBundle = { ...core, bundleDigest: computeBundleDigest(core) };
    const routeOriginal = bodyReadOnly.nodes.route as ExecStepNode;
    const routeRule = (routeOriginal.config.rules as readonly Config[])[0]!;
    const editedBody: GraphDef = {
      ...bodyReadOnly,
      nodes: {
        ...bodyReadOnly.nodes,
        route: {
          ...routeOriginal,
          config: {
            ...routeOriginal.config,
            rules: [{ ...routeRule, value: 13 }],
          },
        },
      },
    };
    const editedBodyDigest = computeGraphDigest(editedBody);
    const editedRoot: GraphDef = {
      ...rootGraph,
      nodes: {
        ...rootGraph.nodes,
        search: {
          ...searchOriginal,
          bodyGraphDigest: editedBodyDigest,
          budget: { maxIterations: 1 },
        },
      },
    };
    const editedEntry = computeGraphDigest(editedRoot);
    const editedCore = {
      irVersion: 'wf.ir/v1' as const,
      entry: editedEntry,
      graphs: { [editedEntry]: editedRoot, [editedBodyDigest]: editedBody },
    };
    const proposedBundle: WorkflowBundle = {
      ...editedCore,
      bundleDigest: computeBundleDigest(editedCore),
    };
    const policyPath = join(directory, 'policy.json');
    policyFile(policyPath, [bundle, proposedBundle], script);
    session = await studio({ dataDir, trustedCodexExecutables: [executable], policyPath });
    for (const blob of base.blobs) {
      await session.rpc('blob.put', { contentBase64: Buffer.from(blob.bytes).toString('base64') });
    }
    await session.rpc('run', {
      runId: 'same-id',
      idempotencyKey: 'same-id',
      runMode: 'debug',
      bundle,
      parameters: base.parameters,
      entryArtifacts: base.entryArtifacts,
    });
    const afterRootGen = await session.submit('same-id');
    const checkpoint = session.editable(afterRootGen, 'generate');
    const form = await checkpoint.form;
    const router = form.nodes.find(node => node.nodeId === 'route')!;
    const experiment = await session.api<Experiment>(session.path('same-id', 'proposal-compare'), {
      checkpointId: checkpoint.checkpointId,
      edits: { [router.key]: { routerThreshold: 13 } },
    });
    expect(experiment.status).toBe('running');
    await session.complete(experiment.baselineRunId);
    await session.complete(experiment.proposedRunId);
    const compared = await session.rpc<CompareResult>('compare', {
      experimentSpecDigest: experiment.experimentSpecDigest,
      baselineRunId: experiment.baselineRunId,
      proposedRunId: experiment.proposedRunId,
    });
    expect(compared.comparable).toBe(true);
    expect(compared.reasons).toStrictEqual([]);
    expect(compared.verdict).toBeDefined();
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('compares and previews CallNode-nested adapters with auxiliary shells and shadowed routes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-call-nested-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const dataDir = join(directory, 'data');
    const executable = fakeCodex(directory);
    const script = verifier(directory);
    const base = expandTemplateConfig(compilerConfig(executable, script, { text: '10' }));
    const rootOriginal = base.bundle.graphs[base.bundle.entry]!;
    const searchOriginal = rootOriginal.nodes.search as LoopNode;
    const loopBody = base.bundle.graphs[searchOriginal.bodyGraphDigest]!;
    const routeOriginal = loopBody.nodes.route as ExecStepNode;
    const callRouteConfig = (threshold: number): Config => ({
      source: { kind: 'parameter', path: ['threshold'] },
      rules: [{ outcome: 'done', op: 'gte', value: threshold }],
      defaultOutcome: 'done',
    });
    const callRouteNode = (threshold: number): ExecStepNode => ({
      kind: 'exec',
      runner: { id: 'builtin:router', version: 1 },
      activationMode: 'auto',
      config: callRouteConfig(threshold),
      inputs: {},
      outputs: {},
      outcomes: ['done'],
    });
    const callBody: GraphDef = {
      id: 'call-gen',
      version: 1,
      entryNodeId: 'generate',
      inputs: loopBody.inputs,
      nodes: {
        generate: {
          ...(loopBody.nodes.generate as ExecStepNode),
          config: { ...(loopBody.nodes.generate as ExecStepNode).config, sandbox: 'read-only' },
        },
        route: callRouteNode(20),
      },
      edges: [
        { id: 'g_to_r', from: 'generate', outcome: 'ok', to: { kind: 'node', nodeId: 'route' } },
        {
          id: 'r_to_out',
          from: 'route',
          outcome: 'done',
          to: { kind: 'graph_outcome', outcome: 'done' },
        },
      ],
      outcomes: { done: { outputs: { candidate: { kind: 'file' } } } },
    };
    const callBodyDigest = computeGraphDigest(callBody);
    const loopWithCall: GraphDef = {
      ...loopBody,
      entryNodeId: 'aux',
      nodes: {
        aux: {
          kind: 'exec',
          runner: { id: 'shell-exec', version: 1 },
          activationMode: 'auto',
          config: {
            executable: '/bin/sh',
            args: ['-c', 'true'],
            successOutcome: 'ok',
            outputSpecs: {},
          },
          inputs: {},
          outputs: {},
          outcomes: ['ok'],
        },
        call_gen: {
          kind: 'call',
          graphDigest: callBodyDigest,
          inputMap: Object.fromEntries(Object.keys(loopBody.inputs).map(port => [port, port])),
          outputMaps: { done: { candidate: 'candidate' } },
        },
        evaluate: loopBody.nodes.evaluate!,
        route: routeOriginal,
      },
      edges: [
        { id: 'aux_to_call', from: 'aux', outcome: 'ok', to: { kind: 'node', nodeId: 'call_gen' } },
        {
          id: 'call_to_eval',
          from: 'call_gen',
          outcome: 'done',
          to: { kind: 'node', nodeId: 'evaluate' },
        },
        ...loopBody.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const loopWithCallDigest = computeGraphDigest(loopWithCall);
    const rootGraph: GraphDef = {
      ...rootOriginal,
      nodes: {
        ...rootOriginal.nodes,
        search: {
          ...searchOriginal,
          bodyGraphDigest: loopWithCallDigest,
          budget: { maxIterations: 1 },
        },
      },
    };
    const rootDigest = computeGraphDigest(rootGraph);
    const core = {
      irVersion: 'wf.ir/v1' as const,
      entry: rootDigest,
      graphs: {
        [rootDigest]: rootGraph,
        [loopWithCallDigest]: loopWithCall,
        [callBodyDigest]: callBody,
      },
    };
    const bundle: WorkflowBundle = { ...core, bundleDigest: computeBundleDigest(core) };
    const editedCallBody: GraphDef = {
      ...callBody,
      nodes: { ...callBody.nodes, route: callRouteNode(30) },
    };
    const editedCallDigest = computeGraphDigest(editedCallBody);
    const callGenOriginal = loopWithCall.nodes.call_gen as CallNode;
    const editedLoop: GraphDef = {
      ...loopWithCall,
      nodes: {
        ...loopWithCall.nodes,
        call_gen: { ...callGenOriginal, graphDigest: editedCallDigest },
      },
    };
    const editedLoopDigest = computeGraphDigest(editedLoop);
    const editedRoot: GraphDef = {
      ...rootGraph,
      nodes: {
        ...rootGraph.nodes,
        search: {
          ...searchOriginal,
          bodyGraphDigest: editedLoopDigest,
          budget: { maxIterations: 1 },
        },
      },
    };
    const editedRootDigest = computeGraphDigest(editedRoot);
    const editedCore = {
      irVersion: 'wf.ir/v1' as const,
      entry: editedRootDigest,
      graphs: {
        [editedRootDigest]: editedRoot,
        [editedLoopDigest]: editedLoop,
        [editedCallDigest]: editedCallBody,
      },
    };
    const proposedBundle: WorkflowBundle = {
      ...editedCore,
      bundleDigest: computeBundleDigest(editedCore),
    };
    const policyPath = join(directory, 'policy.json');
    policyFile(policyPath, [bundle, proposedBundle], script);
    session = await studio({ dataDir, trustedCodexExecutables: [executable], policyPath });
    for (const blob of base.blobs) {
      await session.rpc('blob.put', { contentBase64: Buffer.from(blob.bytes).toString('base64') });
    }
    await session.rpc('run', {
      runId: 'call-nested',
      idempotencyKey: 'call-nested',
      runMode: 'debug',
      bundle,
      parameters: { ...base.parameters, threshold: 10 },
      entryArtifacts: base.entryArtifacts,
    });
    const afterPrep = await session.wait('call-nested');
    const checkpoint = session.editable(afterPrep, 'prepare_baseline');
    const form = await checkpoint.form;
    const callRoute = form.nodes.find(
      node => node.graphId === 'call-gen' && node.nodeId === 'route',
    )!;
    expect(callRoute.values.routerThreshold).toBe(20);
    const preview = await session.api<ProposalPreview>(
      session.path('call-nested', 'proposal-preview'),
      {
        checkpointId: checkpoint.checkpointId,
        edits: { [callRoute.key]: { routerThreshold: 30 } },
      },
    );
    expect(preview.previews[0]?.before).toStrictEqual({
      status: 'pending_bindings',
      pendingBindings: [],
    });
    expect(preview.previews[0]?.after).toStrictEqual({
      status: 'pending_bindings',
      pendingBindings: [],
    });
    const invalidPath = await session.rpcRaw('preview', {
      mode: 'draft',
      sourceRunId: 'call-nested',
      checkpointId: checkpoint.checkpointId,
      draftBundle: bundle,
      targetGraphPath: [{ nodeId: 'search', slot: ['call'] }],
    });
    expect('error' in invalidPath ? invalidPath.error.code : undefined).toBe(-32602);
    const badSlot = await session.rpcRaw('preview', {
      mode: 'draft',
      sourceRunId: 'call-nested',
      checkpointId: checkpoint.checkpointId,
      draftBundle: bundle,
      targetGraphPath: [{ nodeId: 'search', slot: { toString: 0 } }],
    });
    expect('error' in badSlot ? badSlot.error.code : undefined).toBe(-32602);
    const experiment = await session.api<Experiment>(
      session.path('call-nested', 'proposal-compare'),
      {
        checkpointId: checkpoint.checkpointId,
        edits: { [callRoute.key]: { routerThreshold: 30 } },
      },
    );
    expect(experiment.status).toBe('running');
    await session.complete(experiment.baselineRunId);
    await session.complete(experiment.proposedRunId);
    const compared = await session.rpc<CompareResult>('compare', {
      experimentSpecDigest: experiment.experimentSpecDigest,
      baselineRunId: experiment.baselineRunId,
      proposedRunId: experiment.proposedRunId,
    });
    expect(compared.comparable).toBe(true);
    expect(compared.reasons).toStrictEqual([]);
    expect(compared.verdict).toBeDefined();
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it.each([
  { maxIterations: 1, callDepth: 0 },
  { maxIterations: 2, callDepth: 0 },
  { maxIterations: 1, callDepth: 1 },
  { maxIterations: 1, callDepth: 2 },
])(
  'scopes branch permissions with $maxIterations iterations and $callDepth nested candidate calls',
  async ({ maxIterations, callDepth }) => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-branch-scope-'));
    let session: Awaited<ReturnType<typeof studio>> | undefined;
    try {
      const dataDir = join(directory, 'data');
      const executable = fakeCodex(directory);
      const script = verifier(directory);
      const base = expandTemplateConfig(compilerConfig(executable, script, { text: '10' }));
      const rootOriginal = base.bundle.graphs[base.bundle.entry]!;
      const searchOriginal = rootOriginal.nodes.search as LoopNode;
      const loopBody = base.bundle.graphs[searchOriginal.bodyGraphDigest]!;
      const routerConfig = (mode: string): ExecStepNode => ({
        kind: 'exec',
        runner: { id: 'builtin:router', version: 1 },
        activationMode: 'auto',
        config: {
          source: { kind: 'parameter', path: ['branch'] },
          rules: [{ outcome: mode, op: 'eq', value: mode }],
          defaultOutcome: 'shell',
        },
        inputs: {},
        outputs: {},
        outcomes: ['shell', 'codex'],
      });
      const shellGen: ExecStepNode = {
        kind: 'exec',
        runner: { id: 'shell-exec', version: 1 },
        activationMode: 'auto',
        config: {
          executable: '/bin/sh',
          args: ['-c', 'printf 11 > candidate.cpp'],
          successOutcome: 'ok',
          outputSpecs: { candidate: { kind: 'file', relativePath: 'candidate.cpp' } },
        },
        inputs: {},
        outputs: { candidate: { kind: 'file' } },
        outcomes: ['ok'],
      };
      const codexGen = {
        ...(loopBody.nodes.generate as ExecStepNode),
        config: { ...(loopBody.nodes.generate as ExecStepNode).config, sandbox: 'read-only' },
      };
      const nestedGraphs: Record<string, GraphDef> = {};
      let shellNode: ExecStepNode | CallNode = shellGen;
      for (let depth = 0; depth < callDepth; depth++) {
        const childPort = depth === 0 ? 'local' : `renamed_${depth}`;
        const parentPort = depth === callDepth - 1 ? 'candidate' : `renamed_${depth + 1}`;
        const childGraph: GraphDef = {
          id: `shell-call-${depth}`,
          version: 1,
          entryNodeId: 'produce',
          inputs: {},
          nodes: {
            produce:
              depth === 0
                ? {
                    ...shellGen,
                    outputs: { local: { kind: 'file' } },
                    config: {
                      ...shellGen.config,
                      outputSpecs: { local: { kind: 'file', relativePath: 'candidate.cpp' } },
                    },
                  }
                : shellNode,
          },
          edges: [
            {
              id: 'produce_done',
              from: 'produce',
              outcome: depth === 0 ? 'ok' : 'done',
              to: { kind: 'graph_outcome', outcome: 'done' },
            },
          ],
          outcomes: { done: { outputs: { [childPort]: { kind: 'file' } } } },
        };
        const childDigest = computeGraphDigest(childGraph);
        nestedGraphs[childDigest] = childGraph;
        shellNode = {
          kind: 'call',
          graphDigest: childDigest,
          inputMap: {},
          outputMaps: { done: { [parentPort]: childPort } },
        };
      }
      const branchBody: GraphDef = {
        ...loopBody,
        entryNodeId: 'branch',
        inputs: { ...loopBody.inputs, priorReport: { kind: 'eval-report', required: false } },
        nodes: {
          branch: {
            ...routerConfig('shell'),
            inputs: { priorReport: { kind: 'eval-report', required: false } },
            config: {
              source: { kind: 'eval_metric', port: 'priorReport', metric: 'score' },
              rules: [{ outcome: 'codex', op: 'gte', value: 10 }],
              defaultOutcome: 'shell',
              onMissing: { outcome: 'shell' },
            },
          },
          shell_generate: shellNode,
          codex_generate: codexGen,
          evaluate: loopBody.nodes.evaluate!,
          route: loopBody.nodes.route!,
        },
        edges: [
          {
            id: 'to_shell',
            from: 'branch',
            outcome: 'shell',
            to: { kind: 'node', nodeId: 'shell_generate' },
          },
          {
            id: 'to_codex',
            from: 'branch',
            outcome: 'codex',
            to: { kind: 'node', nodeId: 'codex_generate' },
          },
          {
            id: 'shell_eval',
            from: 'shell_generate',
            outcome: callDepth === 0 ? 'ok' : 'done',
            to: { kind: 'node', nodeId: 'evaluate' },
          },
          {
            id: 'codex_eval',
            from: 'codex_generate',
            outcome: 'ok',
            to: { kind: 'node', nodeId: 'evaluate' },
          },
          ...loopBody.edges.filter(edge => edge.from !== 'generate'),
        ],
      };
      const branchBodyDigest = computeGraphDigest(branchBody);
      const consumeOrig = rootOriginal.nodes.consume_winner as ExecStepNode;
      const postRouter = routerConfig('shell');
      const rootWithBranches = (postThreshold: number): GraphDef => ({
        ...rootOriginal,
        nodes: {
          ...rootOriginal.nodes,
          search: {
            ...searchOriginal,
            bodyGraphDigest: branchBodyDigest,
            budget: { maxIterations },
            selection: {
              ...(searchOriginal.selection as Extract<
                LoopNode['selection'],
                { kind: 'best_evaluated' }
              >),
              injectIncumbentReportPort: 'priorReport',
            },
          },
          post_route: {
            ...postRouter,
            config: {
              ...postRouter.config,
              source: { kind: 'parameter', path: ['postThreshold'] },
              rules: [{ outcome: 'shell', op: 'gte', value: postThreshold }],
            },
          },
          consume_winner: consumeOrig,
        },
        edges: [
          ...rootOriginal.edges.filter(
            edge => !(edge.from === 'search' && edge.outcome !== 'no_valid_candidate'),
          ),
          {
            id: 'search_done',
            from: 'search',
            outcome: 'completed_with_incumbent',
            to: { kind: 'node', nodeId: 'post_route' },
          },
          {
            id: 'search_met',
            from: 'search',
            outcome: 'target_met',
            to: { kind: 'node', nodeId: 'post_route' },
          },
          {
            id: 'post_shell',
            from: 'post_route',
            outcome: 'shell',
            to: { kind: 'node', nodeId: 'consume_winner' },
          },
          {
            id: 'post_codex',
            from: 'post_route',
            outcome: 'codex',
            to: { kind: 'node', nodeId: 'consume_winner' },
          },
        ],
      });
      const rootBase = rootWithBranches(10);
      const rootBaseDigest = computeGraphDigest(rootBase);
      const baseCore = {
        irVersion: 'wf.ir/v1' as const,
        entry: rootBaseDigest,
        graphs: { [rootBaseDigest]: rootBase, [branchBodyDigest]: branchBody, ...nestedGraphs },
      };
      const bundle: WorkflowBundle = { ...baseCore, bundleDigest: computeBundleDigest(baseCore) };
      const rootProposed = rootWithBranches(20);
      const rootProposedDigest = computeGraphDigest(rootProposed);
      const proposedCore = {
        irVersion: 'wf.ir/v1' as const,
        entry: rootProposedDigest,
        graphs: {
          [rootProposedDigest]: rootProposed,
          [branchBodyDigest]: branchBody,
          ...nestedGraphs,
        },
      };
      const proposedBundle: WorkflowBundle = {
        ...proposedCore,
        bundleDigest: computeBundleDigest(proposedCore),
      };
      const policyPath = join(directory, 'policy.json');
      policyFile(policyPath, [bundle, proposedBundle], script);
      session = await studio({ dataDir, trustedCodexExecutables: [executable], policyPath });
      for (const blob of base.blobs) {
        await session.rpc('blob.put', {
          contentBase64: Buffer.from(blob.bytes).toString('base64'),
        });
      }
      await session.rpc('run', {
        runId: 'branch-scope',
        idempotencyKey: 'branch-scope',
        runMode: 'debug',
        bundle,
        parameters: { ...base.parameters, branch: 'shell', postThreshold: 5 },
        entryArtifacts: base.entryArtifacts,
      });
      const afterBranch = await session.complete('branch-scope');
      expect(
        afterBranch.trajectory.attempts.some(attempt => attempt.nodeId === 'codex_generate'),
      ).toBe(maxIterations === 2);
      // Before branching: prepare_baseline sees both shell_generate and codex_generate -> ambiguous.
      const preBranch = session.editable(afterBranch, 'prepare_baseline');
      const preForm = await preBranch.form;
      const postPre = preForm.nodes.find(node => node.nodeId === 'post_route')!;
      const ambiguous = await session.raw(session.path('branch-scope', 'proposal-compare'), {
        checkpointId: preBranch.checkpointId,
        edits: { [postPre.key]: { routerThreshold: 20 } },
      });
      expect(ambiguous.status).toBe(400);
      expect((await ambiguous.json()).error.message).toContain(
        'Ambiguous generator permission policies',
      );
      // The first branch selected shell. Only a remaining iteration can reach Codex.
      const postBranch = session.editable(afterBranch, 'branch');
      const postForm = await postBranch.form;
      expect(postForm.nodes.some(node => node.nodeId === 'codex_generate')).toBe(
        maxIterations === 2,
      );
      expect(postForm.nodes.some(node => node.nodeId === 'branch')).toBe(false);
      const postAfter = postForm.nodes.find(node => node.nodeId === 'post_route')!;
      const input = {
        checkpointId: postBranch.checkpointId,
        edits: { [postAfter.key]: { routerThreshold: 20 } },
      };
      if (maxIterations === 2) {
        const rejected = await session.raw(session.path('branch-scope', 'proposal-compare'), input);
        expect(rejected.status).toBe(400);
        expect((await rejected.json()).error.message).toContain(
          'Ambiguous generator permission policies',
        );
        const runs = await session.rpc<{ runs: { runId: string }[] }>('inspect');
        expect(runs.runs.map(run => run.runId)).toStrictEqual(['branch-scope']);
        return;
      }
      const experiment = await session.api<Experiment>(
        session.path('branch-scope', 'proposal-compare'),
        input,
      );
      expect(experiment.status).toBe('running');
      await session.complete(experiment.baselineRunId);
      await session.complete(experiment.proposedRunId);
      const compared = await session.rpc<CompareResult>('compare', {
        experimentSpecDigest: experiment.experimentSpecDigest,
        baselineRunId: experiment.baselineRunId,
        proposedRunId: experiment.proposedRunId,
      });
      expect(compared.comparable).toBe(true);
      expect(compared.reasons).toStrictEqual([]);
      expect(compared.verdict).toBeDefined();
    } finally {
      await session?.web.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30000,
);

it('uses only attributed ancestor attempts across an edited fork-of-fork', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-ancestor-policy-'));
  let session: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const executable = fakeCodex(directory);
    const script = verifier(directory);
    const base = expandTemplateConfig(compilerConfig(executable, script, { text: '10' }));
    const root = base.bundle.graphs[base.bundle.entry]!;
    const search = root.nodes.search as LoopNode;
    const body = base.bundle.graphs[search.bodyGraphDigest]!;
    const generator = body.nodes.generate as ExecStepNode;
    const router = body.nodes.route as ExecStepNode;
    const evaluator = body.nodes.evaluate as ExecStepNode;
    const rule = (router.config.rules as readonly Config[])[0]!;
    const bundleFor = (branchThreshold: number, finalThreshold: number): WorkflowBundle => {
      const changedBody: GraphDef = {
        ...body,
        nodes: {
          ...body.nodes,
          // The checkpoint's preliminary evidence is inherited, while the final
          // evaluator must execute in each child for the fresh-report contract.
          preliminary_evaluate: {
            ...evaluator,
            outputs: { preliminaryReport: { kind: 'eval-report' } },
            config: { ...evaluator.config, reportOutputPort: 'preliminaryReport' },
          },
          choose: {
            kind: 'exec',
            runner: { id: 'builtin:router', version: 1 },
            inputs: {},
            outputs: {},
            outcomes: ['skip', 'extra'],
            config: {
              source: { kind: 'parameter', path: ['threshold'] },
              rules: [{ outcome: 'skip', op: 'gte', value: branchThreshold }],
              defaultOutcome: 'extra',
            },
          },
          extra: {
            ...generator,
            outputs: { auxiliary: { kind: 'file' } },
            config: {
              ...generator.config,
              sandbox: 'workspace-write',
              outputSpecs: { auxiliary: { kind: 'file', fromLastMessage: true } },
            },
          },
          route: {
            ...router,
            config: { ...router.config, rules: [{ ...rule, value: finalThreshold }] },
          },
        },
        edges: [
          {
            id: 'generate_choose',
            from: 'generate',
            outcome: 'ok',
            to: { kind: 'node', nodeId: 'choose' },
          },
          {
            id: 'skip_extra',
            from: 'choose',
            outcome: 'skip',
            to: { kind: 'node', nodeId: 'preliminary_evaluate' },
          },
          {
            id: 'run_extra',
            from: 'choose',
            outcome: 'extra',
            to: { kind: 'node', nodeId: 'extra' },
          },
          {
            id: 'extra_evaluate',
            from: 'extra',
            outcome: 'ok',
            to: { kind: 'node', nodeId: 'preliminary_evaluate' },
          },
          ...evaluator.outcomes.map(outcome => ({
            id: `preliminary_${outcome}`,
            from: 'preliminary_evaluate',
            outcome,
            to: { kind: 'node' as const, nodeId: 'evaluate' },
          })),
          ...body.edges.filter(edge => edge.from !== 'generate'),
        ],
      };
      const bodyDigest = computeGraphDigest(changedBody);
      const changedRoot: GraphDef = {
        ...root,
        nodes: {
          ...root.nodes,
          search: { ...search, budget: { maxIterations: 1 }, bodyGraphDigest: bodyDigest },
        },
      };
      const entry = computeGraphDigest(changedRoot);
      const core = {
        irVersion: 'wf.ir/v1' as const,
        entry,
        graphs: { [entry]: changedRoot, [bodyDigest]: changedBody },
      };
      return { ...core, bundleDigest: computeBundleDigest(core) };
    };
    const original = bundleFor(99, 99);
    const parent = bundleFor(13, 99);
    const proposed = bundleFor(13, 13);
    const policyPath = join(directory, 'policy.json');
    policyFile(policyPath, [original, parent, proposed], script);
    session = await studio({
      dataDir: join(directory, 'data'),
      trustedCodexExecutables: [executable],
      policyPath,
    });
    for (const blob of base.blobs) {
      await session.rpc('blob.put', { contentBase64: Buffer.from(blob.bytes).toString('base64') });
    }
    await session.rpc('run', {
      runId: 'grandparent',
      idempotencyKey: 'grandparent',
      runMode: 'debug',
      bundle: original,
      parameters: { ...base.parameters, threshold: 50 },
      entryArtifacts: base.entryArtifacts,
    });
    const grandparent = await session.complete('grandparent');
    expect(
      grandparent.trajectory.attempts.some(
        attempt => attempt.nodeId === 'extra' && attempt.status === 'succeeded',
      ),
    ).toBe(true);
    const generatorCut = session.editable(grandparent, 'generate');
    const form = await generatorCut.form;
    const choose = form.nodes.find(node => node.nodeId === 'choose')!;
    const fork = await session.api<{ runId: string; bundleDigest: string }>(
      session.path('grandparent', 'proposal-fork'),
      { checkpointId: generatorCut.checkpointId, edits: { [choose.key]: { routerThreshold: 13 } } },
    );
    expect(fork.bundleDigest).toBe(parent.bundleDigest);
    const parentState = await session.complete(fork.runId);
    expect(parentState.trajectory.attempts.some(attempt => attempt.nodeId === 'extra')).toBe(false);
    const evaluatorCut = session.editable(parentState, 'preliminary_evaluate');
    const evaluatorForm = await evaluatorCut.form;
    const route = evaluatorForm.nodes.find(node => node.nodeId === 'route')!;
    const experiment = await session.api<Experiment>(session.path(fork.runId, 'proposal-compare'), {
      checkpointId: evaluatorCut.checkpointId,
      edits: { [route.key]: { routerThreshold: 13 } },
    });
    expect(experiment.status).toBe('running');
    expect(experiment.proposal.proposedBundleDigest).toBe(proposed.bundleDigest);
    expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
      computeCanonicalDigest({
        trustedExecution: true,
        codex: {
          sandbox: 'read-only',
          isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
        },
      }),
    );
    await session.complete(experiment.baselineRunId);
    await session.complete(experiment.proposedRunId);
    const compared = await session.rpc<CompareResult>('compare', {
      experimentSpecDigest: experiment.experimentSpecDigest,
      baselineRunId: experiment.baselineRunId,
      proposedRunId: experiment.proposedRunId,
    });
    expect(compared.comparable, JSON.stringify(compared.reasons)).toBe(true);
    expect(compared.reasons).toStrictEqual([]);
  } finally {
    await session?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it('fails closed for pending attached AGY policy but accepts compiled and frozen owner evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-attached-agy-'));
  let owner: Awaited<ReturnType<typeof studio>> | undefined;
  let attached: Awaited<ReturnType<typeof studio>> | undefined;
  try {
    const ownerRoot = join(directory, 'owner-root');
    const attachedRoot = join(directory, 'attached-root');
    mkdirSync(ownerRoot);
    mkdirSync(attachedRoot);
    const executable = fakeAgy(directory);
    const script = verifier(directory);
    const manifest = canonicalJson({
      verifierDigest: digest(script),
      testSetDigest: digest('fixture'),
      referenceOutputDigest: digest('10'),
      toolchain: { version: 'fixture', verifierExecutable: testPython() },
      compilerArgs: [],
      metric: 'score',
      direction: 'maximize',
      aggregation: 'single',
    });
    const prompt = (text: string) => ({ id: 'candidate-prompt', version: 1, digest: digest(text) });
    const baseline = benchmarkBWorkflow(
      digest(manifest),
      executable,
      prompt('baseline'),
      undefined,
      'agy',
    );
    const proposed = benchmarkBWorkflow(
      digest(manifest),
      executable,
      prompt('improved new memory'),
      undefined,
      'agy',
    );
    const policyPath = join(directory, 'policy.json');
    policyFile(policyPath, [baseline, proposed], script);
    const dataDir = join(directory, 'data');
    owner = await studio({
      dataDir,
      allowReadRoots: [ownerRoot],
      trustedAgyExecutables: [executable],
      policyPath,
    });
    attached = await studio({ dataDir, allowReadRoots: [attachedRoot] });
    for (const content of [script, 'fixture', '10', manifest, 'baseline']) {
      await owner.rpc('blob.put', { contentBase64: Buffer.from(content).toString('base64') });
    }
    await owner.rpc('run', {
      runId: 'attached-source',
      runMode: 'debug',
      idempotencyKey: 'attached-source',
      bundle: baseline,
      parameters: {},
      entryArtifacts: {
        source: {
          id: 'source',
          version: 1,
          digest: digest('10'),
          kind: 'file',
          producerAttemptId: null,
          parents: [],
        },
      },
    });
    const state = await attached.wait('attached-source');
    const pendingCut = attached.editable(state, 'prepare_baseline');
    const pendingForm = await pendingCut.form;
    const generator = pendingForm.nodes.find(node => node.nodeId === 'C')!;
    const pendingInput = {
      checkpointId: pendingCut.checkpointId,
      edits: { [generator.key]: { prompt: 'improved new memory' } },
    };
    const preview = await attached.api<ProposalPreview>(
      attached.path('attached-source', 'proposal-preview'),
      pendingInput,
    );
    expect(preview.previews[0]?.before.status).toBe('pending_bindings');
    const rejected = await attached.raw(
      attached.path('attached-source', 'proposal-compare'),
      pendingInput,
    );
    expect(rejected.headers.get('X-ADF-Policy-Synced')).toBe('false');
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error.message).toContain(
      'Cannot freeze experiment for pending AGY node while attached',
    );
    const runs = await attached.rpc<{ runs: { runId: string }[] }>('inspect');
    expect(runs.runs.map(run => run.runId)).toStrictEqual(['attached-source']);

    // An existing contract may be resumed even when the attached preview is pending.
    const frozen = await owner.api<Experiment>(
      owner.path('attached-source', 'proposal-compare'),
      pendingInput,
    );
    expect(frozen.status).toBe('running');
    const retried = await attached.api<Experiment>(
      attached.path('attached-source', 'proposal-compare'),
      pendingInput,
    );
    expect(retried.experimentSpecDigest).toBe(frozen.experimentSpecDigest);
    await attached.complete(retried.baselineRunId);
    await attached.complete(retried.proposedRunId);
    const frozenResult = await attached.rpc<CompareResult>('compare', {
      experimentSpecDigest: retried.experimentSpecDigest,
      baselineRunId: retried.baselineRunId,
      proposedRunId: retried.proposedRunId,
    });
    expect(frozenResult.comparable).toBe(true);
    expect(frozenResult.reasons).toStrictEqual([]);

    const compiledCut = attached.editable(await attached.submit('attached-source'), 'B');
    const compiledForm = await compiledCut.form;
    const compiledInput = {
      checkpointId: compiledCut.checkpointId,
      edits: {
        [compiledForm.nodes.find(node => node.nodeId === 'C')!.key]: {
          prompt: 'improved new memory',
        },
      },
    };
    const compiled = await attached.api<ProposalPreview>(
      attached.path('attached-source', 'proposal-preview'),
      compiledInput,
    );
    expect(compiled.previews[0]?.before.status).toBe('compiled');
    const experiment = await attached.api<Experiment>(
      attached.path('attached-source', 'proposal-compare'),
      compiledInput,
    );
    expect(experiment.status).toBe('running');
    expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
      computeCanonicalDigest({
        trustedExecution: true,
        agy: {
          isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
          sandbox: true,
          addDirectories: false,
          slashCommands: false,
          readRoots: [realpathSync(ownerRoot)],
        },
      }),
    );
    await attached.complete(experiment.baselineRunId);
    await attached.complete(experiment.proposedRunId);
    const compared = await attached.rpc<CompareResult>('compare', {
      experimentSpecDigest: experiment.experimentSpecDigest,
      baselineRunId: experiment.baselineRunId,
      proposedRunId: experiment.proposedRunId,
    });
    expect(compared.comparable).toBe(true);
    expect(compared.reasons).toStrictEqual([]);
  } finally {
    await attached?.web.close();
    await owner?.web.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60000);

const regressionFile = { kind: 'file' } as const;
const regressionReport = { kind: 'eval-report' } as const;

function policyRegressionFixture(directory: string, verifierFactory = verifier) {
  const executable = fakeCodex(directory);
  const script = verifierFactory(directory);
  const base = expandTemplateConfig(compilerConfig(executable, script, { text: '10' }));
  const root = base.bundle.graphs[base.bundle.entry]!;
  const loop = root.nodes.search as LoopNode;
  const body = base.bundle.graphs[loop.bodyGraphDigest]!;
  const generator = body.nodes.generate as ExecStepNode;
  return { directory, executable, script, base, root, loop, body, generator };
}

type PolicyRegressionFixture = ReturnType<typeof policyRegressionFixture>;

async function withPolicyRegressionFixture(
  verify: (fixture: PolicyRegressionFixture) => Promise<void>,
  verifierFactory = verifier,
) {
  const directory = mkdtempSync(join(tmpdir(), 'adf-studio-ports-'));
  try {
    await verify(policyRegressionFixture(directory, verifierFactory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function regressionBundle(
  fixture: PolicyRegressionFixture,
  body: GraphDef,
  children: readonly GraphDef[],
  maxIterations = 1,
) {
  const root: GraphDef = {
    ...fixture.root,
    nodes: {
      ...fixture.root.nodes,
      search: {
        ...fixture.loop,
        bodyGraphDigest: computeGraphDigest(body),
        budget: { maxIterations },
      },
    },
  };
  return graphBundle(root, body, ...children);
}

function regressionRouter(outcome: string, defaultOutcome: string): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'builtin:router', version: 1 },
    inputs: {},
    outputs: {},
    outcomes: [outcome, defaultOutcome],
    config: {
      source: { kind: 'parameter', path: ['branch'] },
      rules: [{ outcome, op: 'eq', value: outcome }],
      defaultOutcome,
    },
  };
}

function regressionShell(port: string): ExecStepNode {
  return {
    kind: 'exec',
    runner: { id: 'shell-exec', version: 1 },
    inputs: {},
    outputs: { [port]: regressionFile },
    outcomes: ['ok'],
    config: {
      executable: '/bin/sh',
      args: ['-c', 'printf 11 > output'],
      successOutcome: 'ok',
      outputSpecs: { [port]: { kind: 'file', relativePath: 'output' } },
    },
  };
}

function renamedGenerator(generator: ExecStepNode, port: string): ExecStepNode {
  return {
    ...generator,
    outputs: { [port]: regressionFile },
    config: {
      ...generator.config,
      outputSpecs: { [port]: { kind: 'file', fromLastMessage: true } },
    },
  };
}

function regressionCall(child: GraphDef, outputMaps: CallNode['outputMaps']): CallNode {
  return {
    kind: 'call',
    graphDigest: computeGraphDigest(child),
    inputMap: { baseline: 'baseline' },
    outputMaps,
  };
}

function regressionThreshold(body: GraphDef, threshold: number): GraphDef {
  const router = body.nodes.route as ExecStepNode;
  const rule = (router.config.rules as readonly Config[])[0]!;
  return {
    ...body,
    nodes: {
      ...body.nodes,
      route: { ...router, config: { ...router.config, rules: [{ ...rule, value: threshold }] } },
    },
  };
}

async function runPolicyRegression(
  fixture: PolicyRegressionFixture,
  bundles: readonly [WorkflowBundle, ...WorkflowBundle[]],
  branch: string,
  verify: (session: Awaited<ReturnType<typeof studio>>, runId: string) => Promise<void>,
) {
  const policyPath = join(fixture.directory, 'policy.json');
  policyFile(policyPath, bundles, fixture.script);
  const session = await studio({
    dataDir: join(fixture.directory, 'data'),
    trustedCodexExecutables: [fixture.executable],
    policyPath,
  });
  try {
    for (const blob of fixture.base.blobs) {
      await session.rpc('blob.put', { contentBase64: Buffer.from(blob.bytes).toString('base64') });
    }
    const runId = 'policy-regression';
    await session.rpc('run', {
      runId,
      idempotencyKey: runId,
      runMode: 'debug',
      bundle: bundles[0],
      parameters: { ...fixture.base.parameters, branch },
      entryArtifacts: fixture.base.entryArtifacts,
    });
    await verify(session, runId);
  } finally {
    await session.web.close();
  }
}

async function expectCodexComparison(
  session: Awaited<ReturnType<typeof studio>>,
  runId: string,
  proposed: WorkflowBundle,
  checkpointNode = 'prepare_baseline',
) {
  const state = await session.wait(runId);
  const cut = session.editable(state, checkpointNode);
  const form = await cut.form;
  const route = form.nodes.find(node => node.nodeId === 'route')!;
  const experiment = await session.api<Experiment>(session.path(runId, 'proposal-compare'), {
    checkpointId: cut.checkpointId,
    edits: { [route.key]: { routerThreshold: 13 } },
  });
  expect(experiment.status).toBe('running');
  expect(experiment.proposal.proposedBundleDigest).toBe(proposed.bundleDigest);
  expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
    computeCanonicalDigest({
      trustedExecution: true,
      codex: {
        sandbox: 'read-only',
        isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
      },
    }),
  );
  await session.complete(experiment.baselineRunId);
  await session.complete(experiment.proposedRunId);
  const compared = await session.rpc<CompareResult>('compare', {
    experimentSpecDigest: experiment.experimentSpecDigest,
    baselineRunId: experiment.baselineRunId,
    proposedRunId: experiment.proposedRunId,
  });
  expect(compared.reasons).toStrictEqual([]);
  expect(compared.comparable).toBe(true);
  return experiment;
}

it('omits alternate iterations when an enclosing call can only reach a loop stop outcome', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const stoppingCall = graph(
      'stopping-call',
      {
        generate: generator,
        evaluate: body.nodes.evaluate!,
        finish: regressionRouter('stop', 'other'),
      },
      [
        edge('generate', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'finish'),
        edge('evaluate', 'reject', 'finish'),
        edge('finish', 'stop', 'stop', true),
        edge('finish', 'other', 'stop', true),
      ],
      { stop: { outputs: { candidate: regressionFile, report: regressionReport } } },
      body.inputs,
    );
    const stoppingBody: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      nodes: {
        branch: regressionRouter('call', 'alternate'),
        stop_call: regressionCall(stoppingCall, {
          stop: { candidate: 'candidate', report: 'report' },
        }),
        alternate: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('branch', 'call', 'stop_call'),
        edge('branch', 'alternate', 'alternate'),
        edge('stop_call', 'stop', 'target', true),
        edge('alternate', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const bundle = regressionBundle(fixture, stoppingBody, [stoppingCall], 2);
    await runPolicyRegression(fixture, [bundle], 'call', async (session, runId) => {
      const state = await session.complete(runId);
      const beforeLoop = await session.editable(state, 'prepare_baseline').form;
      expect(beforeLoop.nodes.some(node => node.nodeId === 'alternate')).toBe(true);
      const cut = session.editable(state, 'evaluate');
      const form = await cut.form;
      expect(form.nodes.map(node => node.nodeId)).toStrictEqual([]);
      expect(state.trajectory.attempts.some(attempt => attempt.nodeId === 'alternate')).toBe(false);
    });
  });
}, 30000);

it('keeps nested call output ports correlated with the matching outcome edges', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const inner = graph(
      'inner-outcomes',
      {
        branch: regressionRouter('codex', 'shell'),
        codex: renamedGenerator(generator, 'shared'),
        shell: regressionShell('shared'),
      },
      [
        edge('branch', 'codex', 'codex'),
        edge('branch', 'shell', 'shell'),
        edge('codex', 'ok', 'o1', true),
        edge('shell', 'ok', 'o2', true),
      ],
      { o1: { outputs: { shared: regressionFile } }, o2: { outputs: { shared: regressionFile } } },
      body.inputs,
    );
    const middle = graph(
      'middle-outcomes',
      { inner: regressionCall(inner, { o1: { shared: 'shared' }, o2: { shared: 'shared' } }) },
      [edge('inner', 'o1', 'o1', true), edge('inner', 'o2', 'o2', true)],
      inner.outcomes,
      body.inputs,
    );
    const nestedBody: GraphDef = {
      ...body,
      entryNodeId: 'outer',
      nodes: {
        outer: regressionCall(middle, { o1: { candidate: 'shared' }, o2: { auxiliary: 'shared' } }),
        fallback: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('outer', 'o1', 'evaluate'),
        edge('outer', 'o2', 'fallback'),
        edge('fallback', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, nestedBody, [inner, middle]);
    const proposed = regressionBundle(fixture, regressionThreshold(nestedBody, 13), [
      inner,
      middle,
    ]);
    await runPolicyRegression(fixture, [baseline, proposed], 'shell', async (session, runId) => {
      await expectCodexComparison(session, runId, proposed);
    });
  });
}, 30000);

it('excludes shell producer attribution when a downstream Codex step overwrites its port', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const child = graph(
      'overwrite',
      { shell: regressionShell('local'), codex: renamedGenerator(generator, 'local') },
      [edge('shell', 'ok', 'codex'), edge('codex', 'ok', 'done', true)],
      { done: { outputs: { local: regressionFile } } },
      body.inputs,
    );
    const nestedBody: GraphDef = {
      ...body,
      entryNodeId: 'call_gen',
      nodes: {
        call_gen: regressionCall(child, { done: { candidate: 'local' } }),
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('call_gen', 'done', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, nestedBody, [child]);
    const proposed = regressionBundle(fixture, regressionThreshold(nestedBody, 13), [child]);
    await runPolicyRegression(fixture, [baseline, proposed], '', async (session, runId) => {
      await expectCodexComparison(session, runId, proposed);
    });
  });
}, 30000);

it('detects candidate conflicts from nested evaluated body outcomes named no_valid_candidate', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, loop, generator } = fixture;
    const inner = graph(
      'inner-evaluated',
      { shell: regressionShell('candidate'), evaluate: body.nodes.evaluate! },
      [
        edge('shell', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'no_valid_candidate', true),
        edge('evaluate', 'reject', 'no_valid_candidate', true),
      ],
      { no_valid_candidate: { outputs: { candidate: regressionFile, report: regressionReport } } },
      body.inputs,
    );
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const innerLoop: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(inner),
      budget: { maxIterations: 1 },
      continueOutcomes: ['no_valid_candidate'],
      stopOutcomes: [],
      selection: {
        ...loop.selection,
        bestCandidateParentPort: 'candidate',
        bestReportParentPort: 'innerReport',
      },
    };
    const nestedBody: GraphDef = {
      ...body,
      entryNodeId: 'ready',
      nodes: {
        ready: regressionShell('ready'),
        branch: regressionRouter('inner', 'codex'),
        inner: innerLoop,
        codex: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('ready', 'ok', 'branch'),
        edge('branch', 'inner', 'inner'),
        edge('branch', 'codex', 'codex'),
        edge('inner', 'target_met', 'evaluate'),
        edge('inner', 'completed_with_incumbent', 'evaluate'),
        edge('inner', 'no_valid_candidate', 'codex'),
        edge('codex', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, nestedBody, [inner]);
    const proposed = regressionBundle(fixture, regressionThreshold(nestedBody, 13), [inner]);
    await runPolicyRegression(fixture, [baseline, proposed], 'inner', async (session, runId) => {
      const state = await session.complete(runId);
      const cut = session.editable(state, 'ready');
      const form = await cut.form;
      const route = form.nodes.find(node => node.nodeId === 'route')!;
      const response = await session.raw(session.path(runId, 'proposal-compare'), {
        checkpointId: cut.checkpointId,
        edits: { [route.key]: { routerThreshold: 13 } },
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain(
        'Ambiguous generator permission policies',
      );
      const runs = await session.rpc<{ runs: { runId: string }[] }>('inspect');
      expect(runs.runs.map(run => run.runId)).toStrictEqual([runId]);
    });
  });
}, 30000);

async function expectPolicyConflict(
  session: Awaited<ReturnType<typeof studio>>,
  runId: string,
  checkpointNode = 'prepare_baseline',
) {
  const state = await session.wait(runId);
  const cut = session.editable(state, checkpointNode);
  const form = await cut.form;
  const route = form.nodes.find(node => node.nodeId === 'route')!;
  const rejected = await session.raw(session.path(runId, 'proposal-compare'), {
    checkpointId: cut.checkpointId,
    edits: { [route.key]: { routerThreshold: 13 } },
  });
  expect(rejected.status).toBe(400);
  expect((await rejected.json()).error.message).toContain(
    'Ambiguous generator permission policies',
  );
  const runs = await session.rpc<{ runs: { runId: string }[] }>('inspect');
  expect(runs.runs.map(run => run.runId)).toStrictEqual([runId]);
}

async function decideRegressionGate(
  session: Awaited<ReturnType<typeof studio>>,
  runId: string,
  outcome: 'pass' | 'reject',
) {
  const waiting = await session.wait(runId);
  const gate = waiting.openGates[0]!;
  expect(gate).toBeDefined();
  await session.rpc('decide_gate', {
    runId,
    actorId: 'studio',
    decisionId: gate.gateInstanceId,
    idempotencyKey: gate.gateInstanceId,
    gateInstanceId: gate.gateInstanceId,
    bindingDigest: gate.bindingDigest,
    outcome,
  });
}

it('preserves gate-forwarded producers on pass and optional rejection feedback', async () => {
  for (const scenario of ['mixed-pass', 'mixed-reject', 'shell-pass'] as const) {
    await withPolicyRegressionFixture(async fixture => {
      const { body, generator } = fixture;
      const mixed = scenario !== 'shell-pass';
      const rejection = scenario === 'mixed-reject';
      const gatedBody: GraphDef = {
        ...body,
        entryNodeId: mixed ? 'branch' : 'shell',
        nodes: {
          ...(mixed ? { branch: regressionRouter('shell', 'codex'), codex: generator } : {}),
          shell: regressionShell(rejection ? 'candidate' : 'raw'),
          gate: {
            kind: 'gate',
            inputs: {
              candidate: {
                ...regressionFile,
                required: true,
                fromPort: rejection ? 'candidate' : 'raw',
              },
            },
            outcomes: rejection ? ['reject'] : ['pass'],
            ...(rejection
              ? { rejectFeedbackOutput: { port: 'candidate', spec: regressionFile } }
              : {}),
          },
          evaluate: body.nodes.evaluate!,
          route: body.nodes.route!,
        },
        edges: [
          ...(mixed
            ? [
                edge('branch', 'shell', 'shell'),
                edge('branch', 'codex', 'codex'),
                edge('codex', 'ok', 'evaluate'),
              ]
            : []),
          edge('shell', 'ok', 'gate'),
          edge('gate', rejection ? 'reject' : 'pass', 'evaluate'),
          ...body.edges.filter(edge => edge.from !== 'generate'),
        ],
      };
      const baseline = regressionBundle(fixture, gatedBody, []);
      const proposed = regressionBundle(fixture, regressionThreshold(gatedBody, 13), []);
      await runPolicyRegression(fixture, [baseline, proposed], 'shell', async (session, runId) => {
        if (mixed) {
          await expectPolicyConflict(session, runId);
          await decideRegressionGate(session, runId, rejection ? 'reject' : 'pass');
          expect((await session.complete(runId)).outputs?.best?.digest).toBe(digest('11'));
          return;
        }
        const state = await session.wait(runId);
        const cut = session.editable(state, 'prepare_baseline');
        const form = await cut.form;
        const route = form.nodes.find(node => node.nodeId === 'route')!;
        const experiment = await session.api<Experiment>(session.path(runId, 'proposal-compare'), {
          checkpointId: cut.checkpointId,
          edits: { [route.key]: { routerThreshold: 13 } },
        });
        expect(experiment.status).toBe('running');
        expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
          computeCanonicalDigest({ trustedExecution: true }),
        );
        for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
          await decideRegressionGate(session, forkId, 'pass');
          await session.complete(forkId);
        }
        const result = await session.rpc<CompareResult>('compare', {
          experimentSpecDigest: experiment.experimentSpecDigest,
          baselineRunId: experiment.baselineRunId,
          proposedRunId: experiment.proposedRunId,
        });
        expect(result.comparable).toBe(true);
        expect(result.reasons).toStrictEqual([]);
      });
    });
  }
}, 60000);

it('preserves shell ownership through a call input and output pass-through', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const passthrough = graph(
      'passthrough',
      { route: { ...regressionRouter('done', 'other'), outcomes: ['done', 'other'] } },
      [edge('route', 'done', 'done', true), edge('route', 'other', 'done', true)],
      { done: { outputs: { local: regressionFile } } },
      { local: { ...regressionFile, required: true } },
    );
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(passthrough),
      inputMap: { local: 'raw' },
      outputMaps: { done: { candidate: 'local' } },
    };
    const callBody: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      nodes: {
        branch: regressionRouter('shell', 'codex'),
        shell: regressionShell('raw'),
        passthrough: call,
        codex: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('branch', 'shell', 'shell'),
        edge('branch', 'codex', 'codex'),
        edge('shell', 'ok', 'passthrough'),
        edge('passthrough', 'done', 'evaluate'),
        edge('codex', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, callBody, [passthrough]);
    const proposed = regressionBundle(fixture, regressionThreshold(callBody, 13), [passthrough]);
    await runPolicyRegression(fixture, [baseline, proposed], 'shell', async (session, runId) => {
      expect((await session.complete(runId)).outputs?.best?.digest).toBe(digest('11'));
      await expectPolicyConflict(session, runId);
    });
  });
}, 30000);

it('propagates a nested loop candidate producer through iteration carry', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const evaluator = body.nodes.evaluate as ExecStepNode;
    const carryRouter: ExecStepNode = {
      ...regressionRouter('done', 'produce'),
      inputs: { priorReport: { ...regressionReport, required: false } },
      config: {
        source: { kind: 'eval_metric', port: 'priorReport', metric: 'score' },
        rules: [{ outcome: 'done', op: 'gte', value: 10 }],
        defaultOutcome: 'produce',
        onMissing: { outcome: 'produce' },
      },
    };
    const carryBody = graph(
      'carry-body',
      {
        branch: carryRouter,
        produce: regressionShell('temp'),
        evaluate: {
          ...evaluator,
          inputs: { candidate: { ...regressionFile, required: true, fromPort: 'temp' } },
        },
      },
      [
        edge('branch', 'done', 'done', true),
        edge('branch', 'produce', 'produce'),
        edge('produce', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'again', true),
        edge('evaluate', 'reject', 'again', true),
      ],
      {
        done: { outputs: { prior: regressionFile } },
        again: {
          outputs: { prior: regressionFile, temp: regressionFile, report: regressionReport },
        },
      },
      {
        prior: { ...regressionFile, required: true },
        priorReport: { ...regressionReport, required: false },
      },
    );
    const carryLoop: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(carryBody),
      inputMap: {},
      carry: {
        prior: { initialFromParentPort: 'baseline', fromBodyOutputPort: 'temp' },
        priorReport: { fromBodyOutputPort: 'report' },
      },
      budget: { maxIterations: 2 },
      continueOutcomes: ['again'],
      stopOutcomes: ['done'],
      selection: {
        kind: 'last_or_early_exit',
        outputMaps: { done: { candidate: 'prior' }, budget_exhausted: { candidate: 'prior' } },
      },
    };
    const outer: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      nodes: {
        branch: regressionRouter('carry', 'codex'),
        carry: carryLoop,
        codex: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('branch', 'carry', 'carry'),
        edge('branch', 'codex', 'codex'),
        edge('carry', 'done', 'evaluate'),
        edge('carry', 'budget_exhausted', 'evaluate'),
        edge('carry', 'aborted_exhausted', 'codex'),
        edge('codex', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, outer, [carryBody]);
    const proposed = regressionBundle(fixture, regressionThreshold(outer, 13), [carryBody]);
    await runPolicyRegression(fixture, [baseline, proposed], 'carry', async (session, runId) => {
      expect((await session.complete(runId)).outputs?.best?.digest).toBe(digest('11'));
      await expectPolicyConflict(session, runId);
    });
  });
}, 30000);

it('seeds ownership at the post-router checkpoint instead of reviving overwritten shell candidates', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const routedBody: GraphDef = {
      ...body,
      entryNodeId: 'shell',
      nodes: {
        shell: regressionShell('candidate'),
        branch: regressionRouter('codex', 'shell'),
        codex: generator,
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('shell', 'ok', 'branch'),
        edge('branch', 'codex', 'codex'),
        edge('branch', 'shell', 'evaluate'),
        edge('codex', 'ok', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, routedBody, []);
    const proposed = regressionBundle(fixture, regressionThreshold(routedBody, 13), []);
    await runPolicyRegression(fixture, [baseline, proposed], 'codex', async (session, runId) => {
      const state = await session.wait(runId);
      expect(
        state.trajectory.attempts.some(
          attempt => attempt.nodeId === 'shell' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
      const cut = Object.values(state.checkpoints).find(
        checkpoint => checkpoint.completedNodeId === 'branch',
      );
      expect(cut?.nextTarget).toStrictEqual({ kind: 'node', nodeId: 'codex' });
      await expectCodexComparison(session, runId, proposed, 'branch');
    });
  });
}, 30000);

it('omits impossible target exits and subsequent iterations after a known synchronous target hit', async () => {
  for (const targetThreshold of [undefined, 5]) {
    await withPolicyRegressionFixture(async fixture => {
      const { body, generator, loop, root } = fixture;
      if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
      const branchBody: GraphDef = {
        ...body,
        entryNodeId: 'branch',
        nodes: {
          ...body.nodes,
          branch: regressionRouter('generate', 'alternate'),
          alternate: generator,
        },
        edges: [
          edge('branch', 'generate', 'generate'),
          edge('branch', 'alternate', 'alternate'),
          edge('alternate', 'ok', 'evaluate'),
          ...body.edges,
        ],
      };
      const editableRouter = body.nodes.route as ExecStepNode;
      const postRouter: ExecStepNode = {
        ...editableRouter,
        inputs: { report: { ...regressionReport, required: true, fromPort: 'bestReport' } },
      };
      const rootWithExits: GraphDef = {
        ...root,
        nodes: {
          ...root.nodes,
          search: {
            ...loop,
            bodyGraphDigest: computeGraphDigest(branchBody),
            budget: { maxIterations: 2 },
            selection: {
              ...loop.selection,
              ...(targetThreshold === undefined ? {} : { targetThreshold }),
            },
          },
          targetOnly: postRouter,
          completedOnly: postRouter,
        },
        edges: [
          ...root.edges.filter(edge => edge.from !== 'search'),
          edge('search', 'target_met', 'targetOnly'),
          edge('search', 'completed_with_incumbent', 'completedOnly'),
          edge('search', 'no_valid_candidate', 'no_valid_candidate', true),
          edge('targetOnly', 'target', 'consume_winner'),
          edge('targetOnly', 'again', 'consume_winner'),
          edge('completedOnly', 'target', 'consume_winner'),
          edge('completedOnly', 'again', 'consume_winner'),
        ],
      };
      const bundle = graphBundle(rootWithExits, branchBody);
      await runPolicyRegression(fixture, [bundle], 'generate', async (session, runId) => {
        if (targetThreshold === undefined) {
          const form = await session.editable(await session.wait(runId), 'prepare_baseline').form;
          expect(form.nodes.some(node => node.nodeId === 'targetOnly')).toBe(false);
          expect(form.nodes.some(node => node.nodeId === 'completedOnly')).toBe(true);
          return;
        }
        const state = await session.complete(runId);
        const cut = session.editable(state, 'evaluate');
        const form = await cut.form;
        expect(form.nodes.some(node => node.nodeId === 'alternate')).toBe(false);
        expect(form.nodes.some(node => node.nodeId === 'completedOnly')).toBe(false);
        expect(form.nodes.some(node => node.nodeId === 'targetOnly')).toBe(true);
        expect(state.trajectory.attempts.some(attempt => attempt.nodeId === 'targetOnly')).toBe(
          true,
        );
      });
    });
  }
}, 30000);

it('includes aborted-exhausted recovery from a pausing gate in the final iteration', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const loopBody = graph(
      'last-round',
      {
        shell: regressionShell('candidate'),
        gate: { kind: 'gate', inputs: {}, outcomes: ['pass', 'reject'] },
      },
      [
        edge('shell', 'ok', 'gate'),
        edge('gate', 'pass', 'done', true),
        edge('gate', 'reject', 'done', true),
      ],
      { done: { outputs: { candidate: regressionFile } } },
    );
    const recovery: ExecStepNode = {
      ...regressionRouter('done', 'other'),
      config: {
        source: { kind: 'parameter', path: ['threshold'] },
        rules: [{ outcome: 'done', op: 'gte', value: 10 }],
        defaultOutcome: 'other',
        onMissing: { outcome: 'other' },
      },
    };
    const root = graph(
      'abort-recovery',
      {
        search: {
          kind: 'loop',
          bodyGraphDigest: computeGraphDigest(loopBody),
          inputMap: {},
          carry: {},
          budget: { maxIterations: 1 },
          continueOutcomes: [],
          stopOutcomes: ['done'],
          selection: {
            kind: 'last_or_early_exit',
            outputMaps: { done: { candidate: 'candidate' }, budget_exhausted: {} },
          },
        },
        recovery,
      },
      [
        edge('search', 'done', 'done', true),
        edge('search', 'budget_exhausted', 'done', true),
        edge('search', 'aborted_exhausted', 'recovery'),
        edge('recovery', 'done', 'recovered', true),
        edge('recovery', 'other', 'recovered', true),
      ],
      { done: { outputs: {} }, recovered: { outputs: {} } },
      fixture.root.inputs,
    );
    await runPolicyRegression(
      fixture,
      [graphBundle(root, loopBody)],
      '',
      async (session, runId) => {
        const waiting = await session.wait(runId);
        expect(waiting.openGates).toHaveLength(1);
        const cut = session.editable(waiting, 'shell');
        const form = await cut.form;
        expect(form.nodes.map(node => node.nodeId)).toStrictEqual(['recovery']);
        const frame = Object.values(waiting.frames).find(
          frame => frame.loopActivationId && frame.status === 'active',
        )!;
        await session.rpc('abort_iteration', {
          runId,
          actorId: 'studio',
          idempotencyKey: 'abort-final',
          expectedIterationFrameId: frame.frameInstanceId,
        });
        expect((await session.complete(runId)).trajectory.completedOutcome).toBe('recovered');
      },
    );
  });
}, 30000);

it('preserves an existing candidate when an optional gate input is absent on one branch', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const gatedBody: GraphDef = {
      ...body,
      entryNodeId: 'shell',
      nodes: {
        shell: regressionShell('candidate'),
        branch: regressionRouter('codex', 'gate'),
        codex: renamedGenerator(generator, 'raw'),
        gate: {
          kind: 'gate',
          inputs: { candidate: { ...regressionFile, required: false, fromPort: 'raw' } },
          outcomes: ['pass'],
        },
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('shell', 'ok', 'branch'),
        edge('branch', 'codex', 'codex'),
        edge('branch', 'gate', 'gate'),
        edge('codex', 'ok', 'gate'),
        edge('gate', 'pass', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, gatedBody, []);
    const proposed = regressionBundle(fixture, regressionThreshold(gatedBody, 13), []);
    await runPolicyRegression(fixture, [baseline, proposed], 'gate', async (session, runId) => {
      const waiting = await session.wait(runId);
      expect(waiting.openGates[0]?.bindings).toStrictEqual([]);
      await expectPolicyConflict(session, runId);
      await decideRegressionGate(session, runId, 'pass');
      const complete = await session.complete(runId);
      expect(complete.outputs?.best?.digest).toBe(digest('11'));
      expect(complete.trajectory.attempts.some(attempt => attempt.nodeId === 'codex')).toBe(false);
    });
  });
}, 30000);

it.each([false, true])(
  'freezes the upstream Codex policy for inputMap candidates (auxiliary shell: %s)',
  async includeAuxiliary => {
    await withPolicyRegressionFixture(async fixture => {
      const { body, generator, root, loop } = fixture;
      const evaluator = body.nodes.evaluate as ExecStepNode;
      const evaluateOnly: GraphDef = {
        ...body,
        entryNodeId: includeAuxiliary ? 'helper' : 'evaluate',
        inputs: { ...body.inputs, candidate: { ...regressionFile, required: true } },
        nodes: {
          ...(includeAuxiliary ? { helper: regressionShell('auxiliary') } : {}),
          evaluate: { ...evaluator, activationMode: 'explicit' },
          route: body.nodes.route!,
        },
        edges: [
          ...(includeAuxiliary ? [edge('helper', 'ok', 'evaluate')] : []),
          ...body.edges.filter(edge => edge.from !== 'generate'),
        ],
      };
      const bundleFor = (loopBody: GraphDef) =>
        graphBundle(
          {
            ...root,
            nodes: {
              ...root.nodes,
              upstream: generator,
              search: {
                ...loop,
                bodyGraphDigest: computeGraphDigest(loopBody),
                inputMap: { ...loop.inputMap, candidate: 'candidate' },
                budget: { maxIterations: 1 },
              },
            },
            edges: [
              edge('prepare_baseline', 'ok', 'upstream'),
              edge('upstream', 'ok', 'search'),
              ...root.edges.filter(edge => edge.from !== 'prepare_baseline'),
            ],
          },
          loopBody,
        );
      const baseline = bundleFor(evaluateOnly);
      const proposed = bundleFor(regressionThreshold(evaluateOnly, 13));
      await runPolicyRegression(fixture, [baseline, proposed], '', async (session, runId) => {
        await session.submit(runId);
        const experiment = await expectCodexComparison(session, runId, proposed, 'upstream');
        if (includeAuxiliary) {
          for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
            const state = await session.inspect(forkId);
            expect(
              state.trajectory.attempts.some(
                attempt => attempt.nodeId === 'helper' && attempt.status === 'succeeded',
              ),
            ).toBe(true);
          }
        }
      });
    });
  },
  30000,
);

function scoredShell(port: string, score: number): ExecStepNode {
  const shell = regressionShell(port);
  return { ...shell, config: { ...shell.config, args: ['-c', `printf ${score} > output`] } };
}

it('matches deterministic best-evaluated exits for low, inherited high, and rejected scores', async () => {
  for (const scenario of ['low', 'incumbent', 'rejected'] as const) {
    await withPolicyRegressionFixture(
      async fixture => {
        const { body, root, loop } = fixture;
        if (loop.selection.kind !== 'best_evaluated')
          throw new Error('Expected evaluated template');
        const evaluator = body.nodes.evaluate as ExecStepNode;
        const currentBody: GraphDef = {
          ...body,
          entryNodeId: 'generate',
          nodes: {
            generate: scoredShell('candidate', scenario === 'rejected' ? 0 : 3),
            evaluate: evaluator,
          },
          edges: [
            edge('generate', 'ok', 'evaluate'),
            edge('evaluate', 'pass', 'done', true),
            edge('evaluate', 'reject', 'done', true),
          ],
          outcomes: { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
        };
        const withBaseline = scenario === 'incumbent';
        const search: LoopNode = {
          ...loop,
          bodyGraphDigest: computeGraphDigest(currentBody),
          budget: { maxIterations: 1 },
          continueOutcomes: [],
          stopOutcomes: ['done'],
          selection: {
            ...loop.selection,
            targetThreshold: 10,
            ...(withBaseline
              ? {
                  baselineCandidateParentPort: 'priorCandidate',
                  baselineReportParentPort: 'priorReport',
                }
              : {}),
          },
        };
        const postRouter: ExecStepNode = {
          ...regressionRouter('done', 'other'),
          config: {
            source: { kind: 'parameter', path: ['threshold'] },
            rules: [{ outcome: 'done', op: 'gte', value: 10 }],
            defaultOutcome: 'other',
            onMissing: { outcome: 'other' },
          },
        };
        const rootGraph = graph(
          'deterministic-exits',
          {
            prepare_baseline: root.nodes.prepare_baseline!,
            ...(withBaseline
              ? {
                  prior_generate: scoredShell('priorCandidate', 20),
                  prior_evaluate: {
                    ...evaluator,
                    inputs: {
                      candidate: { ...regressionFile, required: true, fromPort: 'priorCandidate' },
                    },
                    outputs: { priorReport: regressionReport },
                    config: { ...evaluator.config, reportOutputPort: 'priorReport' },
                  },
                }
              : {}),
            search,
            targetOnly: postRouter,
            completedOnly: postRouter,
            noCandidateOnly: postRouter,
          },
          [
            ...(withBaseline
              ? [
                  edge('prepare_baseline', 'ok', 'prior_generate'),
                  edge('prior_generate', 'ok', 'prior_evaluate'),
                  edge('prior_evaluate', 'pass', 'search'),
                  edge('prior_evaluate', 'reject', 'search'),
                ]
              : [edge('prepare_baseline', 'ok', 'search')]),
            edge('search', 'target_met', 'targetOnly'),
            edge('search', 'completed_with_incumbent', 'completedOnly'),
            edge('search', 'no_valid_candidate', 'noCandidateOnly'),
            ...['targetOnly', 'completedOnly', 'noCandidateOnly'].flatMap(nodeId => [
              edge(nodeId, 'done', nodeId, true),
              edge(nodeId, 'other', nodeId, true),
            ]),
          ],
          {
            targetOnly: { outputs: {} },
            completedOnly: { outputs: {} },
            noCandidateOnly: { outputs: {} },
          },
          root.inputs,
        );
        await runPolicyRegression(
          fixture,
          [graphBundle(rootGraph, currentBody)],
          '',
          async (session, runId) => {
            const state = await session.complete(runId);
            const expected =
              scenario === 'low'
                ? 'completedOnly'
                : withBaseline
                  ? 'targetOnly'
                  : 'noCandidateOnly';
            expect(state.trajectory.completedOutcome).toBe(expected);
            const cut = session.editable(state, 'evaluate');
            const checkpoint = state.checkpoints[cut.checkpointId]!;
            expect(checkpoint.nextTarget).toStrictEqual({ kind: 'graph_outcome', outcome: 'done' });
            expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual([expected]);
          },
        );
      },
      directory => verifier(directory, 3),
    );
  }
}, 60000);

it('includes the next best-evaluated iteration when a stop-only round can be aborted at a gate', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator, root, loop } = fixture;
    const branch: ExecStepNode = {
      ...regressionRouter('alt', 'gate'),
      inputs: { feedback: { kind: 'json', required: false } },
      config: {
        source: { kind: 'json_input', port: 'feedback', path: ['alternate'] },
        rules: [{ outcome: 'alt', op: 'eq', value: true }],
        defaultOutcome: 'gate',
        onMissing: { outcome: 'gate' },
      },
    };
    const gateBody: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      inputs: { ...body.inputs, feedback: { kind: 'json', required: false } },
      nodes: {
        branch,
        shell: regressionShell('candidate'),
        alt: generator,
        evaluate: body.nodes.evaluate!,
        gate: { kind: 'gate', inputs: {}, outcomes: ['pass'] },
      },
      edges: [
        edge('branch', 'gate', 'shell'),
        edge('branch', 'alt', 'alt'),
        edge('shell', 'ok', 'evaluate'),
        edge('alt', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'gate'),
        edge('evaluate', 'reject', 'gate'),
        edge('gate', 'pass', 'done', true),
      ],
      outcomes: { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
    };
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(gateBody),
      carry: { feedback: { acceptAbortFeedback: true } },
      budget: { maxIterations: 2 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
    };
    const bundle = graphBundle({ ...root, nodes: { ...root.nodes, search } }, gateBody);
    await runPolicyRegression(fixture, [bundle], '', async (session, runId) => {
      const waiting = await session.wait(runId);
      expect(waiting.openGates).toHaveLength(1);
      const cut = session.editable(waiting, 'evaluate');
      expect((await cut.form).nodes.map(node => node.nodeId)).toContain('alt');
      const frame = Object.values(waiting.frames).find(
        frame => frame.loopActivationId && frame.status === 'active',
      )!;
      const content = JSON.stringify({ alternate: true });
      const feedback = await session.rpc<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from(content).toString('base64'),
      });
      await session.rpc('abort_iteration', {
        runId,
        actorId: 'studio',
        idempotencyKey: 'best-abort-round-one',
        expectedIterationFrameId: frame.frameInstanceId,
        feedbackRef: {
          id: 'alternate-feedback',
          version: 1,
          digest: feedback.digest,
          kind: 'json',
          producerAttemptId: null,
          parents: [],
        },
      });
      const second = await session.wait(runId);
      expect(
        second.trajectory.loops[0]?.iterations.map(iteration => iteration.status),
      ).toStrictEqual(['aborted', 'running']);
      const afterAlt = await session.submit(runId);
      expect(afterAlt.openGates).toHaveLength(1);
      expect(
        afterAlt.trajectory.attempts.some(
          attempt => attempt.nodeId === 'alt' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
      await decideRegressionGate(session, runId, 'pass');
      await session.complete(runId);
    });
  });
}, 30000);

it('replaces an earlier shell candidate when an optional Gate input is guaranteed present', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator } = fixture;
    const gatedBody: GraphDef = {
      ...body,
      entryNodeId: 'shell',
      nodes: {
        shell: regressionShell('candidate'),
        codex: renamedGenerator(generator, 'raw'),
        gate: {
          kind: 'gate',
          inputs: { candidate: { ...regressionFile, required: false, fromPort: 'raw' } },
          outcomes: ['pass'],
        },
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('shell', 'ok', 'codex'),
        edge('codex', 'ok', 'gate'),
        edge('gate', 'pass', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const baseline = regressionBundle(fixture, gatedBody, []);
    const proposed = regressionBundle(fixture, regressionThreshold(gatedBody, 13), []);
    await runPolicyRegression(fixture, [baseline, proposed], '', async (session, runId) => {
      const waiting = await session.wait(runId);
      const cut = session.editable(waiting, 'prepare_baseline');
      const form = await cut.form;
      const route = form.nodes.find(node => node.nodeId === 'route')!;
      const experiment = await session.api<Experiment>(session.path(runId, 'proposal-compare'), {
        checkpointId: cut.checkpointId,
        edits: { [route.key]: { routerThreshold: 13 } },
      });
      expect(experiment.status).toBe('running');
      expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
        computeCanonicalDigest({
          trustedExecution: true,
          codex: {
            sandbox: 'read-only',
            isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
          },
        }),
      );
      for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
        const atGate = await session.submit(forkId);
        expect(atGate.openGates[0]?.bindings).toHaveLength(1);
        expect(atGate.openGates[0]?.bindings[0]?.ref.digest).toBe(digest('10'));
        await decideRegressionGate(session, forkId, 'pass');
        expect((await session.complete(forkId)).outputs?.best?.digest).toBe(digest('10'));
      }
      const compared = await session.rpc<CompareResult>('compare', {
        experimentSpecDigest: experiment.experimentSpecDigest,
        baselineRunId: experiment.baselineRunId,
        proposedRunId: experiment.proposedRunId,
      });
      expect(compared.comparable).toBe(true);
      expect(compared.reasons).toStrictEqual([]);
    });
  });
}, 30000);

it.each([
  {
    secondScore: 11,
    threshold: 100,
    expected: ['completedOnly'],
    completedOutcome: 'completedOnly',
  },
  {
    secondScore: 0,
    threshold: 10,
    expected: ['noCandidateOnly', 'targetOnly'],
    completedOutcome: 'targetOnly',
  },
])(
  'keeps distinct frozen report exit alternatives (second score $secondScore, threshold $threshold)',
  async ({ secondScore, threshold, expected, completedOutcome }) => {
    await withPolicyRegressionFixture(async fixture => {
      const { body, loop, root } = fixture;
      if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
      const evaluator = body.nodes.evaluate as ExecStepNode;
      const pairOutputs = { candidate: regressionFile, report: regressionReport };
      const passthrough = graph(
        'known-pair',
        { finish: regressionRouter('left', 'right') },
        [edge('finish', 'left', 'done', true), edge('finish', 'right', 'done', true)],
        { done: { outputs: pairOutputs } },
        {
          candidate: { ...regressionFile, required: true },
          report: { ...regressionReport, required: true },
        },
      );
      const callFor = (suffix: string): CallNode => ({
        kind: 'call',
        graphDigest: computeGraphDigest(passthrough),
        inputMap: { candidate: `candidate${suffix}`, report: `report${suffix}` },
        outputMaps: { done: { candidate: 'candidate', report: 'report' } },
      });
      const joinedBody = graph(
        'joined-pairs',
        {
          branch: regressionRouter('left', 'right'),
          left: callFor('A'),
          right: callFor('B'),
        },
        [
          edge('branch', 'left', 'left'),
          edge('branch', 'right', 'right'),
          edge('left', 'done', 'done', true),
          edge('right', 'done', 'done', true),
        ],
        { done: { outputs: pairOutputs } },
        {
          candidateA: { ...regressionFile, required: true },
          reportA: { ...regressionReport, required: true },
          candidateB: { ...regressionFile, required: true },
          reportB: { ...regressionReport, required: true },
          incumbent: { ...regressionFile, required: false },
        },
      );
      const evaluatePair = (suffix: string): ExecStepNode => ({
        ...evaluator,
        inputs: {
          candidate: { ...regressionFile, required: true, fromPort: `candidate${suffix}` },
        },
        outputs: { [`report${suffix}`]: regressionReport },
        config: { ...evaluator.config, reportOutputPort: `report${suffix}` },
      });
      const postRouter: ExecStepNode = {
        ...regressionRouter('done', 'other'),
        config: {
          source: { kind: 'parameter', path: ['threshold'] },
          rules: [{ outcome: 'done', op: 'gte', value: 10 }],
          defaultOutcome: 'other',
          onMissing: { outcome: 'other' },
        },
      };
      const rootGraph = graph(
        'joined-report-exits',
        {
          first: scoredShell('candidateA', 11),
          evaluateA: evaluatePair('A'),
          second: scoredShell('candidateB', secondScore),
          evaluateB: evaluatePair('B'),
          search: {
            ...loop,
            bodyGraphDigest: computeGraphDigest(joinedBody),
            inputMap: Object.fromEntries(
              ['candidateA', 'reportA', 'candidateB', 'reportB'].map(port => [port, port]),
            ),
            budget: { maxIterations: 1 },
            continueOutcomes: [],
            stopOutcomes: ['done'],
            selection: { ...loop.selection, targetThreshold: threshold },
          },
          targetOnly: postRouter,
          completedOnly: postRouter,
          noCandidateOnly: postRouter,
        },
        [
          edge('first', 'ok', 'evaluateA'),
          edge('evaluateA', 'pass', 'second'),
          edge('evaluateA', 'reject', 'second'),
          edge('second', 'ok', 'evaluateB'),
          edge('evaluateB', 'pass', 'search'),
          edge('evaluateB', 'reject', 'search'),
          edge('search', 'target_met', 'targetOnly'),
          edge('search', 'completed_with_incumbent', 'completedOnly'),
          edge('search', 'no_valid_candidate', 'noCandidateOnly'),
          ...['targetOnly', 'completedOnly', 'noCandidateOnly'].flatMap(nodeId => [
            edge(nodeId, 'done', nodeId, true),
            edge(nodeId, 'other', nodeId, true),
          ]),
        ],
        {
          targetOnly: { outputs: {} },
          completedOnly: { outputs: {} },
          noCandidateOnly: { outputs: {} },
        },
        root.inputs,
      );
      await runPolicyRegression(
        fixture,
        [graphBundle(rootGraph, joinedBody, passthrough)],
        'left',
        async (session, runId) => {
          const state = await session.complete(runId);
          expect(state.trajectory.completedOutcome).toBe(completedOutcome);
          const cut = session.editable(state, 'evaluateB');
          expect((await cut.form).nodes.map(node => node.nodeId).sort()).toStrictEqual(expected);
        },
      );
    });
  },
  30000,
);

it('includes abort-reachable iterations when a builtin router can fail on a missing parameter', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator, root, loop } = fixture;
    const branch: ExecStepNode = {
      ...regressionRouter('alt', 'shell'),
      inputs: { feedback: { kind: 'json', required: false } },
      config: {
        source: { kind: 'json_input', port: 'feedback', path: ['alternate'] },
        rules: [{ outcome: 'alt', op: 'eq', value: true }],
        defaultOutcome: 'shell',
        onMissing: { outcome: 'shell' },
      },
    };
    const failingRouter: ExecStepNode = {
      ...regressionRouter('done', 'other'),
      config: {
        source: { kind: 'parameter', path: ['absentParameter'] },
        rules: [{ outcome: 'done', op: 'gte', value: 10 }],
        defaultOutcome: 'other',
        onMissing: 'fail',
      },
    };
    const routerBody: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      inputs: { ...body.inputs, feedback: { kind: 'json', required: false } },
      nodes: {
        branch,
        shell: regressionShell('candidate'),
        alt: generator,
        evaluate: body.nodes.evaluate!,
        alternateEvaluate: body.nodes.evaluate!,
        failingRouter,
      },
      edges: [
        edge('branch', 'shell', 'shell'),
        edge('branch', 'alt', 'alt'),
        edge('shell', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'failingRouter'),
        edge('evaluate', 'reject', 'failingRouter'),
        edge('failingRouter', 'done', 'done', true),
        edge('failingRouter', 'other', 'done', true),
        edge('alt', 'ok', 'alternateEvaluate'),
        edge('alternateEvaluate', 'pass', 'done', true),
        edge('alternateEvaluate', 'reject', 'done', true),
      ],
      outcomes: { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
    };
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(routerBody),
      carry: { feedback: { acceptAbortFeedback: true } },
      budget: { maxIterations: 2 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
    };
    const bundle = graphBundle({ ...root, nodes: { ...root.nodes, search } }, routerBody);
    await runPolicyRegression(fixture, [bundle], '', async (session, runId) => {
      let state = await session.inspect(runId);
      for (
        let poll = 0;
        poll < 300 && !state.waitingReasons.some(reason => reason.code === 'attempt_failed');
        poll++
      ) {
        await setTimeout(30);
        state = await session.inspect(runId);
      }
      expect(state.waitingReasons.some(reason => reason.code === 'attempt_failed')).toBe(true);
      const cut = session.editable(state, 'evaluate');
      expect(state.checkpoints[cut.checkpointId]?.nextTarget).toStrictEqual({
        kind: 'node',
        nodeId: 'failingRouter',
      });
      expect((await cut.form).nodes.map(node => node.nodeId)).toContain('alt');
      const frame = Object.values(state.frames).find(
        frame => frame.loopActivationId && frame.status === 'active',
      )!;
      const feedback = await session.rpc<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from('{"alternate":true}').toString('base64'),
      });
      await session.rpc('abort_iteration', {
        runId,
        actorId: 'studio',
        idempotencyKey: 'router-failure-abort',
        expectedIterationFrameId: frame.frameInstanceId,
        feedbackRef: {
          id: 'restart-feedback',
          version: 1,
          digest: feedback.digest,
          kind: 'json',
          producerAttemptId: null,
          parents: [],
        },
      });
      const complete = await session.complete(runId);
      expect(
        complete.trajectory.loops[0]?.iterations.map(iteration => iteration.status),
      ).toStrictEqual(['aborted', 'completed']);
      expect(
        complete.trajectory.attempts.some(
          attempt => attempt.nodeId === 'alt' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
    });
  });
}, 30000);

it('preserves guaranteed presence through chained optional Gate overwrites and rejection feedback', async () => {
  for (const firstOutcome of ['pass', 'reject'] as const) {
    await withPolicyRegressionFixture(async fixture => {
      const { body, generator } = fixture;
      const shell = regressionShell('candidate');
      const gatedBody: GraphDef = {
        ...body,
        entryNodeId: 'shell',
        nodes: {
          shell: {
            ...shell,
            outputs: { candidate: regressionFile, temp: regressionFile },
            config: {
              ...shell.config,
              args: ['-c', 'printf 11 > output; printf 12 > original-temp'],
              outputSpecs: {
                candidate: { kind: 'file', relativePath: 'output' },
                temp: { kind: 'file', relativePath: 'original-temp' },
              },
            },
          },
          tempGenerator: renamedGenerator(generator, 'temp'),
          branch: regressionRouter('raw', 'gate'),
          rawGenerator: renamedGenerator(generator, 'raw'),
          gate1: {
            kind: 'gate',
            inputs: { temp: { ...regressionFile, required: false, fromPort: 'raw' } },
            outcomes: [firstOutcome],
            ...(firstOutcome === 'reject'
              ? { rejectFeedbackOutput: { port: 'temp', spec: regressionFile } }
              : {}),
          },
          gate2: {
            kind: 'gate',
            inputs: { candidate: { ...regressionFile, required: false, fromPort: 'temp' } },
            outcomes: ['pass'],
          },
          evaluate: body.nodes.evaluate!,
          route: body.nodes.route!,
        },
        edges: [
          edge('shell', 'ok', 'tempGenerator'),
          edge('tempGenerator', 'ok', 'branch'),
          edge('branch', 'raw', 'rawGenerator'),
          edge('branch', 'gate', 'gate1'),
          edge('rawGenerator', 'ok', 'gate1'),
          edge('gate1', firstOutcome, 'gate2'),
          edge('gate2', 'pass', 'evaluate'),
          ...body.edges.filter(edge => edge.from !== 'generate'),
        ],
      };
      const baseline = regressionBundle(fixture, gatedBody, []);
      const proposed = regressionBundle(fixture, regressionThreshold(gatedBody, 13), []);
      await runPolicyRegression(fixture, [baseline, proposed], 'gate', async (session, runId) => {
        const state = await session.wait(runId);
        const cut = session.editable(state, 'prepare_baseline');
        const route = (await cut.form).nodes.find(node => node.nodeId === 'route')!;
        const experiment = await session.api<Experiment>(session.path(runId, 'proposal-compare'), {
          checkpointId: cut.checkpointId,
          edits: { [route.key]: { routerThreshold: 13 } },
        });
        expect(experiment.status).toBe('running');
        expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
          computeCanonicalDigest({
            trustedExecution: true,
            codex: {
              sandbox: 'read-only',
              isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
            },
          }),
        );
        for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
          const atFirstGate = await session.submit(forkId);
          expect(atFirstGate.openGates[0]?.bindings).toStrictEqual([]);
          await decideRegressionGate(session, forkId, firstOutcome);
          const atSecondGate = await session.wait(forkId);
          expect(atSecondGate.openGates[0]?.bindings).toHaveLength(1);
          expect(atSecondGate.openGates[0]?.bindings[0]?.ref.digest).toBe(digest('10'));
          await decideRegressionGate(session, forkId, 'pass');
          const completed = await session.complete(forkId);
          expect(completed.outputs?.best?.digest).toBe(digest('10'));
          expect(
            completed.trajectory.attempts.some(attempt => attempt.nodeId === 'rawGenerator'),
          ).toBe(false);
        }
        const compared = await session.rpc<CompareResult>('compare', {
          experimentSpecDigest: experiment.experimentSpecDigest,
          baselineRunId: experiment.baselineRunId,
          proposedRunId: experiment.proposedRunId,
        });
        expect(compared.comparable).toBe(true);
        expect(compared.reasons).toStrictEqual([]);
      });
    });
  }
}, 60000);

it('short-circuits a matching router rule before an incompatible later rule without exposing abort-only work', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, generator, root, loop } = fixture;
    const finish: ExecStepNode = {
      ...regressionRouter('done', 'other'),
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: [
          { outcome: 'done', op: 'eq', value: 'shell' },
          { outcome: 'other', op: 'gte', value: 10 },
        ],
        defaultOutcome: 'other',
        onMissing: 'fail',
      },
    };
    const routerBody: GraphDef = {
      ...body,
      entryNodeId: 'branch',
      inputs: { ...body.inputs, feedback: { kind: 'json', required: false } },
      nodes: {
        branch: {
          ...regressionRouter('alt', 'shell'),
          inputs: { feedback: { kind: 'json', required: false } },
          config: {
            source: { kind: 'json_input', port: 'feedback', path: ['alternate'] },
            rules: [{ outcome: 'alt', op: 'eq', value: true }],
            defaultOutcome: 'shell',
            onMissing: { outcome: 'shell' },
          },
        },
        shell: regressionShell('candidate'),
        alt: generator,
        evaluate: body.nodes.evaluate!,
        finish,
      },
      edges: [
        edge('branch', 'shell', 'shell'),
        edge('branch', 'alt', 'alt'),
        edge('shell', 'ok', 'evaluate'),
        edge('alt', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'finish'),
        edge('evaluate', 'reject', 'finish'),
        edge('finish', 'done', 'done', true),
        edge('finish', 'other', 'done', true),
      ],
      outcomes: { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
    };
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(routerBody),
      carry: { feedback: { acceptAbortFeedback: true } },
      budget: { maxIterations: 2 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
    };
    const bundle = graphBundle({ ...root, nodes: { ...root.nodes, search } }, routerBody);
    await runPolicyRegression(fixture, [bundle], 'shell', async (session, runId) => {
      const state = await session.complete(runId);
      expect(
        state.trajectory.loops[0]?.iterations.map(iteration => iteration.status),
      ).toStrictEqual(['completed']);
      expect(
        state.trajectory.attempts.some(
          attempt => attempt.nodeId === 'finish' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
      const cut = session.editable(state, 'evaluate');
      expect(state.checkpoints[cut.checkpointId]?.nextTarget).toStrictEqual({
        kind: 'node',
        nodeId: 'finish',
      });
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual([]);
    });
  });
}, 30000);

function frozenPairEvaluator(
  evaluator: ExecStepNode,
  candidatePort: string,
  reportPort: string,
): ExecStepNode {
  return {
    ...evaluator,
    inputs: { candidate: { ...regressionFile, required: true, fromPort: candidatePort } },
    outputs: { [reportPort]: regressionReport },
    config: { ...evaluator.config, reportOutputPort: reportPort },
  };
}

it('excludes loop exits when a frozen report points to a different concrete candidate', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, loop, root } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const mismatchedBody = graph(
      'mismatched-pair',
      { finish: regressionRouter('done', 'other') },
      [edge('finish', 'done', 'done', true), edge('finish', 'other', 'done', true)],
      { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
      {
        candidate: { ...regressionFile, required: true },
        report: { ...regressionReport, required: true },
        incumbent: { ...regressionFile, required: false },
      },
    );
    const targetOnly: ExecStepNode = {
      ...regressionRouter('done', 'other'),
      config: {
        source: { kind: 'parameter', path: ['threshold'] },
        rules: [{ outcome: 'done', op: 'gte', value: 10 }],
        defaultOutcome: 'other',
        onMissing: { outcome: 'other' },
      },
    };
    const rootGraph = graph(
      'mismatched-report-root',
      {
        first: scoredShell('candidateA', 11),
        second: scoredShell('candidateB', 13),
        evaluateB: frozenPairEvaluator(
          body.nodes.evaluate as ExecStepNode,
          'candidateB',
          'reportB',
        ),
        search: {
          ...loop,
          bodyGraphDigest: computeGraphDigest(mismatchedBody),
          inputMap: { candidate: 'candidateA', report: 'reportB' },
          budget: { maxIterations: 1 },
          continueOutcomes: [],
          stopOutcomes: ['done'],
          selection: { ...loop.selection, targetThreshold: 10 },
        },
        targetOnly,
      },
      [
        edge('first', 'ok', 'second'),
        edge('second', 'ok', 'evaluateB'),
        edge('evaluateB', 'pass', 'search'),
        edge('evaluateB', 'reject', 'search'),
        edge('search', 'target_met', 'targetOnly'),
        edge('search', 'completed_with_incumbent', 'done', true),
        edge('search', 'no_valid_candidate', 'bad', true),
        edge('targetOnly', 'done', 'done', true),
        edge('targetOnly', 'other', 'done', true),
      ],
      { done: { outputs: {} }, bad: { outputs: {} } },
      root.inputs,
    );
    const bundle = graphBundle(rootGraph, mismatchedBody);
    await runPolicyRegression(fixture, [bundle], 'done', async (session, runId) => {
      const state = await session.wait(runId);
      expect(state.run.status).toBe('failed');
      const cut = session.editable(state, 'evaluateB');
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual([]);
      const forkId = 'mismatched-pair-fork';
      await session.rpc('fork', {
        newRunId: forkId,
        sourceRunId: runId,
        checkpointId: cut.checkpointId,
        draftBundle: bundle,
        runMode: 'debug',
        idempotencyKey: forkId,
      });
      expect((await session.wait(forkId)).run.status).toBe('failed');
      const events = await session.rpc<EventsResult>('events', {
        runId: forkId,
        afterEventSeq: 0,
        limit: 100,
      });
      expect(events.events).toContainEqual(
        expect.objectContaining({
          kind: 'RunTerminated',
          status: 'failed',
          code: 'eval_candidate_mismatch',
        }),
      );
    });
  });
}, 30000);

it('narrows an inner evaluated winner to its matching Codex producer before the outer comparison', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, loop, root, generator } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const evaluator = body.nodes.evaluate as ExecStepNode;
    const pairPorts = {
      candidate: { ...regressionFile, required: true },
      report: { ...regressionReport, required: true },
    };
    const pairOutputs = { candidate: regressionFile, report: regressionReport };
    const passthrough = graph(
      'frozen-winner-pair',
      { finish: regressionRouter('left', 'right') },
      [edge('finish', 'left', 'done', true), edge('finish', 'right', 'done', true)],
      { done: { outputs: pairOutputs } },
      pairPorts,
    );
    const callFor = (suffix: string): CallNode => ({
      kind: 'call',
      graphDigest: computeGraphDigest(passthrough),
      inputMap: { candidate: `candidate${suffix}`, report: `report${suffix}` },
      outputMaps: { done: { candidate: 'candidate', report: 'report' } },
    });
    const joinedInputs = {
      candidateA: pairPorts.candidate,
      reportA: pairPorts.report,
      candidateB: pairPorts.candidate,
      reportB: pairPorts.report,
    };
    const joinedMap = Object.fromEntries(Object.keys(joinedInputs).map(port => [port, port]));
    const innerBody = graph(
      'inner-winner',
      { branch: regressionRouter('left', 'right'), left: callFor('A'), right: callFor('B') },
      [
        edge('branch', 'left', 'left'),
        edge('branch', 'right', 'right'),
        edge('left', 'done', 'done', true),
        edge('right', 'done', 'done', true),
      ],
      { done: { outputs: pairOutputs } },
      { ...joinedInputs, incumbent: { ...regressionFile, required: false } },
    );
    const inner: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(innerBody),
      inputMap: joinedMap,
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
      selection: {
        ...loop.selection,
        bestCandidateParentPort: 'candidate',
        bestReportParentPort: 'innerReport',
      },
    };
    const outerBody: GraphDef = {
      ...body,
      entryNodeId: 'ready',
      inputs: { ...body.inputs, ...joinedInputs, candidate: pairPorts.candidate },
      nodes: {
        ready: regressionShell('ready'),
        inner,
        evaluate: { ...evaluator, activationMode: 'explicit' },
        route: body.nodes.route!,
      },
      edges: [
        edge('ready', 'ok', 'inner'),
        edge('inner', 'target_met', 'evaluate'),
        edge('inner', 'completed_with_incumbent', 'evaluate'),
        // If the inner report fails, the outer loop retains the known Codex input.
        edge('inner', 'no_valid_candidate', 'evaluate'),
        ...body.edges.filter(edge => edge.from !== 'generate'),
      ],
    };
    const bundleFor = (outer: GraphDef) =>
      graphBundle(
        {
          ...root,
          nodes: {
            ...root.nodes,
            upstream: renamedGenerator(generator, 'candidateA'),
            evaluateA: frozenPairEvaluator(evaluator, 'candidateA', 'reportA'),
            shell: scoredShell('candidateB', 0),
            evaluateB: frozenPairEvaluator(evaluator, 'candidateB', 'reportB'),
            search: {
              ...loop,
              bodyGraphDigest: computeGraphDigest(outer),
              inputMap: { ...loop.inputMap, ...joinedMap, candidate: 'candidateA' },
              budget: { maxIterations: 1 },
            },
          },
          edges: [
            edge('prepare_baseline', 'ok', 'upstream'),
            edge('upstream', 'ok', 'evaluateA'),
            edge('evaluateA', 'pass', 'shell'),
            edge('evaluateA', 'reject', 'shell'),
            edge('shell', 'ok', 'evaluateB'),
            edge('evaluateB', 'pass', 'search'),
            edge('evaluateB', 'reject', 'search'),
            ...root.edges.filter(edge => edge.from !== 'prepare_baseline'),
          ],
        },
        outer,
        innerBody,
        passthrough,
      );
    const baseline = bundleFor(outerBody);
    const proposed = bundleFor(regressionThreshold(outerBody, 13));
    await runPolicyRegression(fixture, [baseline, proposed], 'left', async (session, runId) => {
      await session.submit(runId);
      const experiment = await expectCodexComparison(session, runId, proposed, 'ready');
      for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
        const state = await session.inspect(forkId);
        expect(state.outputs?.best?.digest).toBe(digest('10'));
        expect(state.trajectory.loops.find(item => item.nodeId === 'inner')?.status).toBe(
          'completed',
        );
      }
    });
  });
}, 30000);

it('preserves guaranteed seeded carry across an abort and replaces the shell candidate at the next Gate', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { body, loop, root, generator } = fixture;
    const gatedBody: GraphDef = {
      ...body,
      entryNodeId: 'shell',
      inputs: { ...body.inputs, carryCandidate: { ...regressionFile, required: false } },
      nodes: {
        shell: regressionShell('candidate'),
        gate: {
          kind: 'gate',
          inputs: { candidate: { ...regressionFile, required: false, fromPort: 'carryCandidate' } },
          outcomes: ['pass'],
        },
        evaluate: body.nodes.evaluate!,
        route: body.nodes.route!,
      },
      edges: [
        edge('shell', 'ok', 'gate'),
        edge('gate', 'pass', 'evaluate'),
        edge('evaluate', 'pass', 'route'),
        edge('evaluate', 'reject', 'done', true),
        edge('route', 'target', 'done', true),
        edge('route', 'again', 'done', true),
      ],
      outcomes: { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
    };
    const bundleFor = (loopBody: GraphDef) =>
      graphBundle(
        {
          ...root,
          nodes: {
            ...root.nodes,
            upstream: renamedGenerator(generator, 'carrySeed'),
            search: {
              ...loop,
              bodyGraphDigest: computeGraphDigest(loopBody),
              carry: {
                carryCandidate: { initialFromParentPort: 'carrySeed', acceptAbortFeedback: true },
              },
              budget: { maxIterations: 2 },
              continueOutcomes: [],
              stopOutcomes: ['done'],
            },
          },
          edges: [
            edge('prepare_baseline', 'ok', 'upstream'),
            edge('upstream', 'ok', 'search'),
            ...root.edges.filter(edge => edge.from !== 'prepare_baseline'),
          ],
        },
        loopBody,
      );
    const baseline = bundleFor(gatedBody);
    const proposed = bundleFor(regressionThreshold(gatedBody, 13));
    await runPolicyRegression(fixture, [baseline, proposed], '', async (session, runId) => {
      const waiting = await session.submit(runId);
      expect(waiting.openGates).toHaveLength(1);
      const cut = session.editable(waiting, 'shell');
      const route = (await cut.form).nodes.find(node => node.nodeId === 'route')!;
      const experiment = await session.api<Experiment>(session.path(runId, 'proposal-compare'), {
        checkpointId: cut.checkpointId,
        edits: { [route.key]: { routerThreshold: 13 } },
      });
      expect(experiment.status).toBe('running');
      expect(experiment.spec.generatorPermissionPolicyDigest).toBe(
        computeCanonicalDigest({
          trustedExecution: true,
          codex: {
            sandbox: 'read-only',
            isolation: fixtureHostEnabled ? FIXTURE_ISOLATION : requireAgentIsolation(),
          },
        }),
      );
      for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
        const first = await session.wait(forkId);
        expect(first.openGates).toHaveLength(1);
        const frame = Object.values(first.frames).find(
          frame => frame.loopActivationId && frame.status === 'active',
        )!;
        await session.rpc('abort_iteration', {
          runId: forkId,
          actorId: 'studio',
          idempotencyKey: 'abort-seeded-carry',
          expectedIterationFrameId: frame.frameInstanceId,
        });
        const second = await session.wait(forkId);
        expect(
          second.trajectory.loops[0]?.iterations.map(iteration => iteration.status),
        ).toStrictEqual(['aborted', 'running']);
        expect(second.openGates[0]?.bindings[0]?.ref.digest).toBe(digest('10'));
        await decideRegressionGate(session, forkId, 'pass');
        const state = await session.complete(forkId);
        expect(state.outputs?.best?.digest).toBe(digest('10'));
      }
      const compared = await session.rpc<CompareResult>('compare', {
        experimentSpecDigest: experiment.experimentSpecDigest,
        baselineRunId: experiment.baselineRunId,
        proposedRunId: experiment.proposedRunId,
      });
      expect(compared.comparable).toBe(true);
      expect(compared.reasons).toStrictEqual([]);
    });
  });
}, 30000);

function frozenPairLoopBundle(
  fixture: PolicyRegressionFixture,
  search: LoopNode,
  children: readonly GraphDef[],
): WorkflowBundle {
  const { body, root } = fixture;
  const evaluator = body.nodes.evaluate as ExecStepNode;
  const targetOnly: ExecStepNode = {
    ...regressionRouter('done', 'other'),
    config: {
      source: { kind: 'parameter', path: ['threshold'] },
      rules: [{ outcome: 'done', op: 'gte', value: 10 }],
      defaultOutcome: 'other',
      onMissing: { outcome: 'other' },
    },
  };
  const rootGraph = graph(
    'frozen-pair-regression',
    {
      prepare_baseline: root.nodes.prepare_baseline!,
      first: scoredShell('candidateA', 11),
      evaluateA: frozenPairEvaluator(evaluator, 'candidateA', 'reportA'),
      second: scoredShell('candidateB', 13),
      evaluateB: frozenPairEvaluator(evaluator, 'candidateB', 'reportB'),
      search,
      targetOnly,
    },
    [
      edge('prepare_baseline', 'ok', 'first'),
      edge('first', 'ok', 'evaluateA'),
      edge('evaluateA', 'pass', 'second'),
      edge('evaluateA', 'reject', 'second'),
      edge('second', 'ok', 'evaluateB'),
      edge('evaluateB', 'pass', 'search'),
      edge('evaluateB', 'reject', 'search'),
      edge('search', 'target_met', 'targetOnly'),
      edge('search', 'completed_with_incumbent', 'done', true),
      edge('search', 'no_valid_candidate', 'bad', true),
      edge('targetOnly', 'done', 'done', true),
      edge('targetOnly', 'other', 'done', true),
    ],
    { done: { outputs: {} }, bad: { outputs: {} } },
    root.inputs,
  );
  return graphBundle(rootGraph, ...children);
}

async function expectInvalidFrozenPairFork(
  session: Awaited<ReturnType<typeof studio>>,
  runId: string,
  bundle: WorkflowBundle,
  failureCode: 'eval_candidate_mismatch' | 'eval_spec_mismatch' | 'eval_attribution_mismatch',
  beforeIteration = false,
  checkpointNode = 'evaluateB',
) {
  const state = await session.wait(runId);
  expect(state.run.status).toBe('failed');
  const cut = session.editable(state, checkpointNode);
  const form = await cut.form;
  expect(form.nodes.map(node => node.nodeId)).toStrictEqual([]);
  const forkId = 'invalid-frozen-pair-fork';
  await session.rpc('fork', {
    newRunId: forkId,
    sourceRunId: runId,
    checkpointId: cut.checkpointId,
    draftBundle: bundle,
    runMode: 'debug',
    idempotencyKey: forkId,
  });
  const fork = await session.wait(forkId);
  expect(fork.run.status).toBe('failed');
  const events = await session.rpc<EventsResult>('events', {
    runId: forkId,
    afterEventSeq: 0,
    limit: 100,
  });
  expect(events.events).toContainEqual(
    expect.objectContaining({
      kind: 'RunTerminated',
      status: 'failed',
      code: failureCode,
    }),
  );
  if (beforeIteration) {
    expect(fork.trajectory.loops[0]?.iterations).toStrictEqual([]);
    expect(events.events.some(event => event.kind === 'LoopIterationStarted')).toBe(false);
  }
}

it('preserves cross-branch candidate/report mismatches through a shared graph join', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { loop } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const pairInputs = {
      candidate: { ...regressionFile, required: true },
      report: { ...regressionReport, required: true },
    };
    const pairOutputs = { candidate: regressionFile, report: regressionReport };
    const passthrough = graph(
      'crossed-pair-call',
      { finish: regressionRouter('left', 'right') },
      [edge('finish', 'left', 'done', true), edge('finish', 'right', 'done', true)],
      { done: { outputs: pairOutputs } },
      pairInputs,
    );
    const crossedCall = (candidate: string, report: string): CallNode => ({
      kind: 'call',
      graphDigest: computeGraphDigest(passthrough),
      inputMap: { candidate, report },
      outputMaps: { done: { candidate: 'candidate', report: 'report' } },
    });
    const joinedInputs = {
      candidateA: pairInputs.candidate,
      reportA: pairInputs.report,
      candidateB: pairInputs.candidate,
      reportB: pairInputs.report,
    };
    const crossedBody = graph(
      'crossed-report-join',
      {
        branch: regressionRouter('left', 'right'),
        left: crossedCall('candidateA', 'reportB'),
        right: crossedCall('candidateB', 'reportA'),
        join: regressionRouter('left', 'right'),
      },
      [
        edge('branch', 'left', 'left'),
        edge('branch', 'right', 'right'),
        edge('left', 'done', 'join'),
        edge('right', 'done', 'join'),
        edge('join', 'left', 'done', true),
        edge('join', 'right', 'done', true),
      ],
      { done: { outputs: pairOutputs } },
      { ...joinedInputs, incumbent: { ...regressionFile, required: false } },
    );
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(crossedBody),
      inputMap: Object.fromEntries(Object.keys(joinedInputs).map(port => [port, port])),
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
      selection: { ...loop.selection, targetThreshold: 10 },
    };
    const bundle = frozenPairLoopBundle(fixture, search, [crossedBody, passthrough]);
    await runPolicyRegression(fixture, [bundle], 'left', async (session, runId) => {
      await expectInvalidFrozenPairFork(session, runId, bundle, 'eval_candidate_mismatch');
    });
  });
}, 30000);

it('rejects a mismatched frozen baseline before exposing the first loop iteration', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { loop, body } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const search: LoopNode = {
      ...loop,
      budget: { maxIterations: 1 },
      selection: {
        ...loop.selection,
        baselineCandidateParentPort: 'candidateA',
        baselineReportParentPort: 'reportB',
        targetThreshold: 10,
      },
    };
    const bundle = frozenPairLoopBundle(fixture, search, [body]);
    await runPolicyRegression(fixture, [bundle], 'left', async (session, runId) => {
      await expectInvalidFrozenPairFork(session, runId, bundle, 'eval_candidate_mismatch', true);
    });
  });
}, 30000);

it('excludes frozen report exits whose evaluation specification differs despite matching candidate identity', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { loop } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const manifestBlob = fixture.base.blobs.find(
      blob => blob.digest === (loop.selection as { evalSpecDigest: string }).evalSpecDigest,
    )!;
    const manifest = JSON.parse(Buffer.from(manifestBlob.bytes).toString('utf8')) as Config;
    const newManifest = canonicalJson({
      ...manifest,
      toolchain: { ...(manifest.toolchain as Config), version: 'different-evaluation-spec' },
    });
    const newDigest = digest(newManifest);
    const alteredFixture: PolicyRegressionFixture = {
      ...fixture,
      base: {
        ...fixture.base,
        blobs: [...fixture.base.blobs, { digest: newDigest, bytes: Buffer.from(newManifest) }],
      },
    };
    const body = graph(
      'different-spec-body',
      { finish: regressionRouter('left', 'right') },
      [edge('finish', 'left', 'done', true), edge('finish', 'right', 'done', true)],
      { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
      {
        candidate: { ...regressionFile, required: true },
        report: { ...regressionReport, required: true },
        incumbent: { ...regressionFile, required: false },
      },
    );
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: { candidate: 'candidateA', report: 'reportA' },
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
      selection: { ...loop.selection, evalSpecDigest: newDigest, targetThreshold: 10 },
    };
    const bundle = frozenPairLoopBundle(alteredFixture, search, [body]);
    await runPolicyRegression(alteredFixture, [bundle], 'left', async (session, runId) => {
      await expectInvalidFrozenPairFork(session, runId, bundle, 'eval_spec_mismatch');
    });
  });
}, 30000);

function frozenExitRouter(): ExecStepNode {
  return {
    ...regressionRouter('done', 'other'),
    config: {
      source: { kind: 'parameter', path: ['threshold'] },
      rules: [{ outcome: 'done', op: 'gte', value: 10 }],
      defaultOutcome: 'other',
      onMissing: { outcome: 'other' },
    },
  };
}

it('preserves forty distinct crossed candidate/report states through a shared graph join', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { loop, root } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
    const evalSpecDigest = loop.selection.evalSpecDigest;
    const branchCount = 40;
    const branches = Array.from({ length: branchCount }, (_, index) => `branch${index}`);
    const pairInputs = {
      candidate: { ...regressionFile, required: true },
      report: { ...regressionReport, required: true },
    };
    const pairOutputs = { candidate: regressionFile, report: regressionReport };
    const pairs: Record<string, ArtifactRef> = {};
    const blobs = [...fixture.base.blobs];
    const inputs: Record<string, (typeof pairInputs)[keyof typeof pairInputs]> = {};
    // Each frozen pair is a valid distinct entry artifact. Every call below
    // deliberately selects the report belonging to the *next* candidate.
    for (let index = 0; index < branchCount; index++) {
      const content = String(11 + index);
      const candidatePointer = {
        id: `wide-candidate-${index}`,
        version: 1,
        digest: digest(content),
      };
      const report = {
        candidatePointer,
        generatorEnvelopeDigest: digest('wide-fixture-generator'),
        evaluator: {
          id: 'shell-evaluator',
          version: 1,
          envelopeDigest: digest('wide-fixture-evaluator'),
        },
        evalSpecDigest,
        hardGatePassed: true,
        metrics: { score: 11 + index },
      };
      const reportContent = canonicalJson(report);
      const reportDigest = digest(reportContent);
      pairs[`candidate${index}`] = {
        ...candidatePointer,
        kind: 'file',
        producerAttemptId: null,
        parents: [],
      };
      pairs[`report${index}`] = {
        id: `wide-report-${index}`,
        version: 1,
        digest: reportDigest,
        kind: 'eval-report',
        producerAttemptId: null,
        parents: [candidatePointer],
        evalReport: report,
      };
      inputs[`candidate${index}`] = pairInputs.candidate;
      inputs[`report${index}`] = pairInputs.report;
      blobs.push({ digest: candidatePointer.digest, bytes: Buffer.from(content) });
      blobs.push({ digest: reportDigest, bytes: Buffer.from(reportContent) });
    }
    const wideFixture: PolicyRegressionFixture = {
      ...fixture,
      base: {
        ...fixture.base,
        blobs,
        entryArtifacts: { ...fixture.base.entryArtifacts, ...pairs },
      },
    };
    const passthrough = graph(
      'wide-crossed-pair',
      { finish: regressionRouter('done', 'other') },
      [edge('finish', 'done', 'done', true), edge('finish', 'other', 'done', true)],
      { done: { outputs: pairOutputs } },
      pairInputs,
    );
    const calls = Object.fromEntries(
      branches.map((branch, index) => [
        branch,
        {
          kind: 'call' as const,
          graphDigest: computeGraphDigest(passthrough),
          inputMap: {
            candidate: `candidate${index}`,
            report: `report${(index + 1) % branchCount}`,
          },
          outputMaps: { done: { candidate: 'candidate', report: 'report' } },
        } satisfies CallNode,
      ]),
    );
    const branch: ExecStepNode = {
      ...regressionRouter('branch0', branches.at(-1)!),
      outcomes: branches,
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: branches.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
        defaultOutcome: branches.at(-1)!,
      },
    };
    const crossedBody = graph(
      'wide-crossed-join',
      { branch, ...calls, join: regressionRouter('done', 'other') },
      [
        ...branches.flatMap(branchId => [
          edge('branch', branchId, branchId),
          edge(branchId, 'done', 'join'),
        ]),
        edge('join', 'done', 'done', true),
        edge('join', 'other', 'done', true),
      ],
      { done: { outputs: pairOutputs } },
      { ...inputs, incumbent: { ...regressionFile, required: false } },
    );
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(crossedBody),
      inputMap: Object.fromEntries(Object.keys(inputs).map(port => [port, port])),
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
      selection: { ...loop.selection, targetThreshold: 10 },
    };
    const rootGraph = graph(
      'wide-frozen-root',
      { prepare_baseline: root.nodes.prepare_baseline!, search, targetOnly: frozenExitRouter() },
      [
        edge('prepare_baseline', 'ok', 'search'),
        edge('search', 'target_met', 'targetOnly'),
        edge('search', 'completed_with_incumbent', 'done', true),
        edge('search', 'no_valid_candidate', 'bad', true),
        edge('targetOnly', 'done', 'done', true),
        edge('targetOnly', 'other', 'done', true),
      ],
      { done: { outputs: {} }, bad: { outputs: {} } },
      { ...root.inputs, ...inputs },
    );
    const bundle = graphBundle(rootGraph, crossedBody, passthrough);
    await runPolicyRegression(wideFixture, [bundle], 'branch0', async (session, runId) => {
      await expectInvalidFrozenPairFork(
        session,
        runId,
        bundle,
        'eval_candidate_mismatch',
        false,
        'prepare_baseline',
      );
    });
  });
}, 30000);

it('rejects a frozen report after a future attempt overwrites its candidate with identical bytes', async () => {
  for (const placement of ['baseline', 'body'] as const) {
    await withPolicyRegressionFixture(async fixture => {
      const { loop, body, root } = fixture;
      if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated template');
      const beforeLoop = placement === 'baseline';
      const loopBody = beforeLoop
        ? body
        : graph(
            'fresh-candidate-body',
            { overwrite: scoredShell('candidate', 11) },
            [edge('overwrite', 'ok', 'done', true)],
            { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
            {
              candidate: { ...regressionFile, required: true },
              report: { ...regressionReport, required: true },
              incumbent: { ...regressionFile, required: false },
            },
          );
      const search: LoopNode = {
        ...loop,
        bodyGraphDigest: computeGraphDigest(loopBody),
        inputMap: beforeLoop ? loop.inputMap : { candidate: 'candidateA', report: 'reportA' },
        budget: { maxIterations: 1 },
        continueOutcomes: beforeLoop ? loop.continueOutcomes : [],
        stopOutcomes: beforeLoop ? loop.stopOutcomes : ['done'],
        selection: {
          ...loop.selection,
          targetThreshold: 10,
          ...(beforeLoop
            ? { baselineCandidateParentPort: 'candidateA', baselineReportParentPort: 'reportA' }
            : {}),
        },
      };
      const rootGraph = graph(
        'fresh-candidate-root',
        {
          prepare_baseline: root.nodes.prepare_baseline!,
          first: scoredShell('candidateA', 11),
          evaluateA: frozenPairEvaluator(
            body.nodes.evaluate as ExecStepNode,
            'candidateA',
            'reportA',
          ),
          ...(beforeLoop ? { overwrite: scoredShell('candidateA', 11) } : {}),
          search,
          targetOnly: frozenExitRouter(),
        },
        [
          edge('prepare_baseline', 'ok', 'first'),
          edge('first', 'ok', 'evaluateA'),
          edge('evaluateA', 'pass', beforeLoop ? 'overwrite' : 'search'),
          edge('evaluateA', 'reject', beforeLoop ? 'overwrite' : 'search'),
          ...(beforeLoop ? [edge('overwrite', 'ok', 'search')] : []),
          edge('search', 'target_met', 'targetOnly'),
          edge('search', 'completed_with_incumbent', 'done', true),
          edge('search', 'no_valid_candidate', 'bad', true),
          edge('targetOnly', 'done', 'done', true),
          edge('targetOnly', 'other', 'done', true),
        ],
        { done: { outputs: {} }, bad: { outputs: {} } },
        root.inputs,
      );
      const bundle = graphBundle(rootGraph, loopBody);
      await runPolicyRegression(fixture, [bundle], 'left', async (session, runId) => {
        await expectInvalidFrozenPairFork(
          session,
          runId,
          bundle,
          'eval_candidate_mismatch',
          beforeLoop,
          'evaluateA',
        );
      });
    });
  }
}, 30000);

it('bounds the Cartesian product of successive 46-way call outcomes', async () => {
  const branches = Array.from({ length: 46 }, (_, index) => `branch${index}`);
  const collector = new OutcomeStates();
  let distinctStates = 0;
  for (const left of branches) {
    for (const right of branches) {
      const bindings = new Map([
        ['left', { guaranteed: true, owners: new Set([left]) }],
        ['right', { guaranteed: true, owners: new Set([right]) }],
      ]);
      collector.add('done', bindings);
      distinctStates++;
      if (distinctStates === 2048) {
        collector.add('done', bindings);
        expect(collector.result().get('done')).toHaveLength(2048);
      }
    }
  }
  expect(distinctStates).toBe(2116);
  const states = collector.result().get('done')!;
  expect(states.length).toBeLessThan(2048);
  expect(new Set(states.flatMap(state => [...state.get('left')!.owners]))).toStrictEqual(
    new Set(branches),
  );
  expect(new Set(states.flatMap(state => [...state.get('right')!.owners]))).toStrictEqual(
    new Set(branches),
  );

  await withPolicyRegressionFixture(async fixture => {
    const inputs = Object.fromEntries(
      branches.map(branch => [branch, { ...regressionFile, required: true }]),
    );
    const inputMap = Object.fromEntries(branches.map(branch => [branch, branch]));
    const blobs = [...fixture.base.blobs];
    const artifacts: Record<string, ArtifactRef> & { source: ArtifactRef } = {
      ...fixture.base.entryArtifacts,
    };
    for (const branch of branches) {
      const ref = {
        id: branch,
        version: 1,
        digest: digest(branch),
        kind: 'file' as const,
        producerAttemptId: null,
        parents: [],
      };
      artifacts[branch] = ref;
      blobs.push({ digest: ref.digest, bytes: Buffer.from(branch) });
    }
    const passthrough = graph(
      'exit-value',
      { finish: regressionRouter('done', 'other') },
      [edge('finish', 'done', 'done', true), edge('finish', 'other', 'done', true)],
      { done: { outputs: { value: regressionFile } } },
      { value: { ...regressionFile, required: true } },
    );
    const branchRouter: ExecStepNode = {
      ...regressionRouter(branches[0]!, branches.at(-1)!),
      outcomes: branches,
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: branches.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
        defaultOutcome: branches.at(-1)!,
      },
    };
    const calls = Object.fromEntries(
      branches.map(branch => [
        branch,
        {
          kind: 'call' as const,
          graphDigest: computeGraphDigest(passthrough),
          inputMap: { value: branch },
          outputMaps: { done: { value: 'value' } },
        },
      ]),
    );
    const choices = graph(
      '46-way-choice',
      { choose: branchRouter, ...calls },
      branches.flatMap(branch => [
        edge('choose', branch, branch),
        edge(branch, 'done', 'done', true),
      ]),
      { done: { outputs: { value: regressionFile } } },
      inputs,
    );
    const choose = (port: string): CallNode => ({
      kind: 'call',
      graphDigest: computeGraphDigest(choices),
      inputMap,
      outputMaps: { done: { [port]: 'value' } },
    });
    const product = graph(
      'sequential-choices',
      { first: choose('left'), second: choose('right') },
      [edge('first', 'done', 'second'), edge('second', 'done', 'done', true)],
      { done: { outputs: { left: regressionFile, right: regressionFile } } },
      inputs,
    );
    const root = graph(
      'bounded-product',
      {
        prepare_baseline: fixture.root.nodes.prepare_baseline!,
        product: {
          kind: 'call',
          graphDigest: computeGraphDigest(product),
          inputMap,
          outputMaps: { done: { left: 'left', right: 'right' } },
        },
        route: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'product'),
        edge('product', 'done', 'route'),
        edge('route', 'done', 'done', true),
        edge('route', 'other', 'done', true),
      ],
      { done: { outputs: { left: regressionFile, right: regressionFile } } },
      { ...fixture.root.inputs, ...inputs },
    );
    const bundle = graphBundle(root, product, choices, passthrough);
    await runPolicyRegression(
      { ...fixture, base: { ...fixture.base, blobs, entryArtifacts: artifacts } },
      [bundle],
      branches[0]!,
      async (session, runId) => {
        const state = await session.complete(runId);
        expect(state.outputs?.left?.digest).toBe(digest(branches[0]!));
        expect(state.outputs?.right?.digest).toBe(digest(branches[0]!));
        const cut = session.editable(state, 'prepare_baseline');
        expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual(['route']);
      },
    );
  });
}, 60000);

it('excludes frozen reports with mismatched inherited generator attribution', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const { loop, body, root } = fixture;
    if (loop.selection.kind !== 'best_evaluated') throw new Error('Expected evaluated loop');
    const pairInputs = {
      candidate: { ...regressionFile, required: true },
      report: { ...regressionReport, required: true },
    };
    const loopBody = graph(
      'attributed-pair',
      { finish: regressionRouter('done', 'other') },
      [edge('finish', 'done', 'done', true), edge('finish', 'other', 'done', true)],
      { done: { outputs: { candidate: regressionFile, report: regressionReport } } },
      { ...pairInputs, incumbent: { ...regressionFile, required: false } },
    );
    const search: LoopNode = {
      ...loop,
      bodyGraphDigest: computeGraphDigest(loopBody),
      inputMap: { candidate: 'candidate', report: 'report' },
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: ['done'],
      selection: { ...loop.selection, targetThreshold: 10 },
    };
    const rootGraph = graph(
      'attribution-root',
      {
        prepare_baseline: root.nodes.prepare_baseline!,
        generate: scoredShell('candidate', 11),
        evaluate: body.nodes.evaluate!,
        gate: {
          kind: 'gate',
          inputs: pairInputs,
          outcomes: ['reject'],
          rejectFeedbackOutput: { port: 'report', spec: regressionReport },
        },
        ready: regressionRouter('done', 'other'),
        search,
        targetOnly: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'generate'),
        edge('generate', 'ok', 'evaluate'),
        edge('evaluate', 'pass', 'gate'),
        edge('evaluate', 'reject', 'gate'),
        edge('gate', 'reject', 'ready'),
        edge('ready', 'done', 'search'),
        edge('ready', 'other', 'search'),
        edge('search', 'target_met', 'targetOnly'),
        edge('search', 'completed_with_incumbent', 'done', true),
        edge('search', 'no_valid_candidate', 'bad', true),
        edge('targetOnly', 'done', 'done', true),
        edge('targetOnly', 'other', 'done', true),
      ],
      { done: { outputs: {} }, bad: { outputs: {} } },
      root.inputs,
    );
    const bundle = graphBundle(rootGraph, loopBody);
    await runPolicyRegression(fixture, [bundle], 'done', async (session, runId) => {
      const waiting = await session.wait(runId);
      const gate = waiting.openGates[0]!;
      const report = gate.bindings.find(binding => binding.consumerPort === 'report')!.ref;
      const evalReport = {
        ...report.evalReport!,
        generatorEnvelopeDigest: digest('wrong-generator'),
      };
      const feedback = await session.rpc<{ digest: string }>('blob.put', {
        contentBase64: Buffer.from(canonicalJson(evalReport)).toString('base64'),
      });
      await session.rpc('decide_gate', {
        runId,
        actorId: 'studio',
        decisionId: 'wrong-attribution',
        idempotencyKey: 'wrong-attribution',
        gateInstanceId: gate.gateInstanceId,
        bindingDigest: gate.bindingDigest,
        outcome: 'reject',
        feedbackRef: {
          id: 'wrong-attribution-report',
          version: 1,
          digest: feedback.digest,
          kind: 'eval-report',
          producerAttemptId: null,
          parents: [evalReport.candidatePointer],
          evalReport,
        },
      });
      await expectInvalidFrozenPairFork(
        session,
        runId,
        bundle,
        'eval_attribution_mismatch',
        false,
        'gate',
      );
      const fork = await session.wait('invalid-frozen-pair-fork');
      const cut = session.editable(fork, 'ready');
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual([]);
    });
  });
}, 30000);

it('preserves disconnected graphs when editing a reachable router in a proposal fork', async () => {
  await withPolicyRegressionFixture(async fixture => {
    const root = graph(
      'editable-root',
      {
        prepare_baseline: fixture.root.nodes.prepare_baseline!,
        route: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'route'),
        edge('route', 'done', 'done', true),
        edge('route', 'other', 'done', true),
      ],
      { done: { outputs: {} } },
      fixture.root.inputs,
    );
    const unused = graph(
      'unreferenced',
      { unused: regressionRouter('done', 'other') },
      [edge('unused', 'done', 'done', true), edge('unused', 'other', 'done', true)],
      { done: { outputs: {} } },
    );
    const bundle = graphBundle(root, unused);
    const proposed = graphBundle(regressionThreshold(root, 12), unused);
    await runPolicyRegression(fixture, [bundle, proposed], 'done', async (session, runId) => {
      const state = await session.complete(runId);
      const cut = session.editable(state, 'prepare_baseline');
      const route = (await cut.form).nodes.find(node => node.nodeId === 'route')!;
      const result = await session.api<{ runId: string; bundleDigest: string }>(
        session.path(runId, 'proposal-fork'),
        {
          checkpointId: cut.checkpointId,
          edits: { [route.key]: { routerThreshold: 12 } },
        },
      );
      expect(result.bundleDigest).toBe(proposed.bundleDigest);
      await session.complete(result.runId);
      const events = await session.rpc<EventsResult>('events', {
        runId: result.runId,
        afterEventSeq: 0,
        limit: 100,
      });
      const initialized = events.events.find(
        event => 'kind' in event && event.kind === 'RunInitialized',
      );
      expect(initialized).toMatchObject({ kind: 'RunInitialized', bundle: proposed });
      if (!initialized || !('bundle' in initialized) || initialized.kind !== 'RunInitialized')
        throw new Error('Expected initialized bundle');
      expect(Object.keys(initialized.bundle.graphs)).toHaveLength(2);
      expect(initialized.bundle.graphs[computeGraphDigest(unused)]).toStrictEqual(unused);
    });
  });
}, 30000);

it('bounds 2049 distinct outcomes while retaining overflow call routing', async () => {
  const outcomes = Array.from({ length: 2049 }, (_, index) => `outcome_${index}`);
  const lastOutcome = outcomes.at(-1)!;
  const collector = new OutcomeStates();
  for (const outcome of outcomes) {
    collector.add(outcome, new Map([['value', { guaranteed: true, owners: new Set([outcome]) }]]));
  }
  const result = collector.result();
  expect(result.size).toBeLessThanOrEqual(2048);
  expect(
    [...result.values()].reduce((count, states) => count + states.length, 0) +
      (result.overflow ? 1 : 0),
  ).toBeLessThanOrEqual(2048);
  expect(result.has(lastOutcome)).toBe(false);
  expect(result.get(lastOutcome)?.[0]?.get('value')?.owners).toContain(lastOutcome);

  await withPolicyRegressionFixture(async fixture => {
    const choose: ExecStepNode = {
      ...regressionRouter(outcomes[0]!, lastOutcome),
      outcomes,
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: outcomes.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
        defaultOutcome: lastOutcome,
      },
    };
    const child = graph(
      'many-outcomes',
      { choose },
      outcomes.map(outcome => edge('choose', outcome, outcome, true)),
      Object.fromEntries(
        outcomes.map(outcome => [outcome, { outputs: { value: regressionFile } }]),
      ),
      { value: { ...regressionFile, required: true } },
    );
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(child),
      inputMap: { value: 'source' },
      outputMaps: Object.fromEntries(outcomes.map(outcome => [outcome, { selected: 'value' }])),
    };
    const root = graph(
      'overflow-routing',
      {
        prepare_baseline: fixture.root.nodes.prepare_baseline!,
        call,
        overflowOnly: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'call'),
        ...outcomes.map(outcome =>
          edge(
            'call',
            outcome,
            outcome === lastOutcome ? 'overflowOnly' : 'done',
            outcome !== lastOutcome,
          ),
        ),
        edge('overflowOnly', 'done', 'done', true),
        edge('overflowOnly', 'other', 'done', true),
      ],
      { done: { outputs: { selected: regressionFile } } },
      fixture.root.inputs,
    );
    const bundle = graphBundle(root, child);
    await runPolicyRegression(fixture, [bundle], lastOutcome, async (session, runId) => {
      const state = await session.complete(runId);
      expect(state.outputs?.selected?.digest).toBe(fixture.base.entryArtifacts.source.digest);
      expect(
        state.trajectory.attempts.some(
          attempt => attempt.nodeId === 'overflowOnly' && attempt.status === 'succeeded',
        ),
      ).toBe(true);
      const cut = session.editable(state, 'prepare_baseline');
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual(['overflowOnly']);
    });
  });
}, 60000);

it.each(['call', 'loop'] as const)(
  'preserves parent candidate through spilled %s outcomes with optional output mapping',
  async kind => {
    await withPolicyRegressionFixture(async fixture => {
      const outcomes = Array.from({ length: 2049 }, (_, index) => `outcome_${index}`);
      const overwrite = outcomes.at(-2)!;
      const preserve = outcomes.at(-1)!;
      const choose: ExecStepNode = {
        ...regressionRouter(outcomes[0]!, preserve),
        outcomes,
        config: {
          source: { kind: 'parameter', path: ['branch'] },
          rules: outcomes.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
          defaultOutcome: preserve,
        },
      };
      const child = graph(
        'many-optional-outputs',
        { choose },
        outcomes.map(outcome => edge('choose', outcome, outcome, true)),
        Object.fromEntries(
          outcomes.map(outcome => [
            outcome,
            { outputs: outcome === overwrite ? { replacement: regressionFile } : {} },
          ]),
        ),
        { replacement: { ...regressionFile, required: true } },
      );
      const outputMaps = Object.fromEntries(
        outcomes.map(outcome => [
          outcome,
          outcome === overwrite ? { candidate: 'replacement' } : {},
        ]),
      );
      const inputMap = { replacement: 'source' };
      const spilled: CallNode | LoopNode =
        kind === 'call'
          ? { kind, graphDigest: computeGraphDigest(child), inputMap, outputMaps }
          : {
              kind,
              bodyGraphDigest: computeGraphDigest(child),
              inputMap,
              carry: {},
              budget: { maxIterations: 1 },
              continueOutcomes: [],
              stopOutcomes: outcomes,
              selection: {
                kind: 'last_or_early_exit',
                outputMaps: { ...outputMaps, budget_exhausted: {} },
              },
            };
      const { root, loop, body, generator } = fixture;
      const evaluationBody: GraphDef = {
        ...body,
        entryNodeId: 'evaluate',
        inputs: { ...body.inputs, candidate: { ...regressionFile, required: true } },
        nodes: {
          evaluate: { ...(body.nodes.evaluate! as ExecStepNode), activationMode: 'explicit' },
          route: body.nodes.route!,
        },
        edges: body.edges.filter(edge => edge.from !== 'generate'),
      };
      const makeBundle = (evaluation: GraphDef) =>
        graphBundle(
          {
            ...root,
            nodes: {
              ...root.nodes,
              upstream: generator,
              spilled,
              search: {
                ...loop,
                bodyGraphDigest: computeGraphDigest(evaluation),
                inputMap: { ...loop.inputMap, candidate: 'candidate' },
                budget: { maxIterations: 1 },
              },
            },
            edges: [
              edge('prepare_baseline', 'ok', 'upstream'),
              edge('upstream', 'ok', 'spilled'),
              ...outcomes.map(outcome => {
                const reachesSearch = outcome === overwrite || outcome === preserve;
                return edge('spilled', outcome, reachesSearch ? 'search' : 'skip', !reachesSearch);
              }),
              ...(kind === 'loop'
                ? [
                    edge('spilled', 'budget_exhausted', 'skip', true),
                    edge('spilled', 'aborted_exhausted', 'skip', true),
                  ]
                : []),
              ...root.edges.filter(edge => edge.from !== 'prepare_baseline'),
            ],
            outcomes: { ...root.outcomes, skip: { outputs: {} } },
          },
          child,
          evaluation,
        );
      const baseline = makeBundle(evaluationBody);
      const proposed = makeBundle(regressionThreshold(evaluationBody, 13));
      await runPolicyRegression(fixture, [baseline, proposed], preserve, async (session, runId) => {
        await session.submit(runId);
        await expectCodexComparison(session, runId, proposed, 'upstream');
      });
    });
  },
  60000,
);

it.each(['call', 'loop'] as const)(
  'excludes the overwritten Shell candidate when every spilled %s outcome maps Codex output',
  async kind => {
    await withPolicyRegressionFixture(async fixture => {
      const outcomes = Array.from({ length: 2049 }, (_, index) => `outcome_${index}`);
      const lastOutcome = outcomes.at(-1)!;
      const { root, loop, body, generator } = fixture;
      const choose: ExecStepNode = {
        ...regressionRouter(outcomes[0]!, lastOutcome),
        outcomes,
        config: {
          source: { kind: 'parameter', path: ['branch'] },
          rules: outcomes.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
          defaultOutcome: lastOutcome,
        },
      };
      const child = graph(
        'uniform-overflow-outputs',
        { generate: renamedGenerator(generator, 'replacement'), choose },
        [
          edge('generate', 'ok', 'choose'),
          ...outcomes.map(outcome => edge('choose', outcome, outcome, true)),
        ],
        Object.fromEntries(
          outcomes.map(outcome => [outcome, { outputs: { replacement: regressionFile } }]),
        ),
        body.inputs,
      );
      const outputMaps = Object.fromEntries(
        outcomes.map(outcome => [outcome, { candidate: 'replacement' }]),
      );
      const spilled: CallNode | LoopNode =
        kind === 'call'
          ? { kind, graphDigest: computeGraphDigest(child), inputMap: loop.inputMap, outputMaps }
          : {
              kind,
              bodyGraphDigest: computeGraphDigest(child),
              inputMap: loop.inputMap,
              carry: {},
              budget: { maxIterations: 1 },
              continueOutcomes: [],
              stopOutcomes: outcomes,
              selection: {
                kind: 'last_or_early_exit',
                outputMaps: { ...outputMaps, budget_exhausted: {} },
              },
            };
      const evaluationBody: GraphDef = {
        ...body,
        entryNodeId: 'evaluate',
        inputs: { ...body.inputs, candidate: { ...regressionFile, required: true } },
        nodes: {
          evaluate: { ...(body.nodes.evaluate as ExecStepNode), activationMode: 'explicit' },
          route: body.nodes.route!,
        },
        edges: body.edges.filter(edge => edge.from !== 'generate'),
      };
      const makeBundle = (evaluation: GraphDef) =>
        graphBundle(
          {
            ...root,
            nodes: {
              ...root.nodes,
              shell: regressionShell('candidate'),
              spilled,
              search: {
                ...loop,
                bodyGraphDigest: computeGraphDigest(evaluation),
                inputMap: { ...loop.inputMap, candidate: 'candidate' },
                budget: { maxIterations: 1 },
              },
            },
            edges: [
              edge('prepare_baseline', 'ok', 'shell'),
              edge('shell', 'ok', 'spilled'),
              ...outcomes.map(outcome => edge('spilled', outcome, 'search')),
              ...(kind === 'loop'
                ? [
                    edge('spilled', 'budget_exhausted', 'skip', true),
                    edge('spilled', 'aborted_exhausted', 'skip', true),
                  ]
                : []),
              ...root.edges.filter(edge => edge.from !== 'prepare_baseline'),
            ],
            outcomes: kind === 'loop' ? { ...root.outcomes, skip: { outputs: {} } } : root.outcomes,
          },
          child,
          evaluation,
        );
      const baseline = makeBundle(evaluationBody);
      const proposed = makeBundle(regressionThreshold(evaluationBody, 13));
      await runPolicyRegression(
        fixture,
        [baseline, proposed],
        lastOutcome,
        async (session, runId) => {
          const experiment = await expectCodexComparison(session, runId, proposed, 'shell');
          for (const forkId of [experiment.baselineRunId, experiment.proposedRunId]) {
            const state = await session.inspect(forkId);
            expect(state.outputs?.best?.digest).toBe(digest('10'));
          }
        },
      );
    });
  },
  60000,
);

it('does not synthesize unreachable loop control exits from 2049 spilled stop outcomes', async () => {
  const outcomes = Array.from({ length: 2049 }, (_, index) => `stop_${index}`);
  const lastOutcome = outcomes.at(-1)!;
  const collector = new OutcomeStates(new Set(['budget_exhausted', 'aborted_exhausted']));
  for (const outcome of outcomes) collector.add(outcome, new Map());
  collector.add('aborted_exhausted', new Map());
  const result = collector.result();
  expect(result.get(lastOutcome)).toBeDefined();
  expect(result.get('aborted_exhausted')).toHaveLength(1);
  expect(result.get('budget_exhausted')).toBeUndefined();
  expect(
    [...result.values()].reduce((sum, states) => sum + states.length, 0) +
      (result.overflow ? 1 : 0),
  ).toBeLessThanOrEqual(2048);

  await withPolicyRegressionFixture(async fixture => {
    const choose: ExecStepNode = {
      ...regressionRouter(outcomes[0]!, lastOutcome),
      outcomes,
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: outcomes.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
        defaultOutcome: lastOutcome,
        onMissing: { outcome: lastOutcome },
      },
    };
    const body = graph(
      'stop-only-overflow',
      { choose },
      outcomes.map(outcome => edge('choose', outcome, outcome, true)),
      Object.fromEntries(outcomes.map(outcome => [outcome, { outputs: {} }])),
    );
    const loop: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: {},
      carry: {},
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: outcomes,
      selection: {
        kind: 'last_or_early_exit',
        outputMaps: Object.fromEntries(
          [...outcomes, 'budget_exhausted'].map(outcome => [outcome, {}]),
        ),
      },
    };
    const root = graph(
      'overflow-control-routing',
      {
        prepare_baseline: fixture.root.nodes.prepare_baseline!,
        loop,
        budgetOnly: frozenExitRouter(),
        abortOnly: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'loop'),
        ...outcomes.map(outcome => edge('loop', outcome, 'done', true)),
        edge('loop', 'budget_exhausted', 'budgetOnly'),
        edge('loop', 'aborted_exhausted', 'abortOnly'),
        ...['budgetOnly', 'abortOnly'].flatMap(nodeId => [
          edge(nodeId, 'done', 'done', true),
          edge(nodeId, 'other', 'done', true),
        ]),
      ],
      { done: { outputs: {} } },
      fixture.root.inputs,
    );
    const bundle = graphBundle(root, body);
    await runPolicyRegression(fixture, [bundle], lastOutcome, async (session, runId) => {
      const state = await session.complete(runId);
      expect(state.trajectory.loops[0]?.stopReason).toBe('early_stop');
      const cut = session.editable(state, 'prepare_baseline');
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual([]);
    });
  });
}, 30000);

it('preserves only emitted spilled labels through a Call wrapping a stop-only loop', async () => {
  const outcomes = Array.from({ length: 2049 }, (_, index) => `stop_${index}`);
  const lastOutcome = outcomes.at(-1)!;
  const collector = new OutcomeStates();
  for (const outcome of outcomes) collector.add(outcome, new Map());
  const result = collector.result();
  expect(result.has(lastOutcome)).toBe(false);
  expect(result.get(lastOutcome)).toHaveLength(1);
  expect(result.get('never-emitted')).toBeUndefined();
  expect(result.get('budget_exhausted')).toBeUndefined();
  expect(result.get('aborted_exhausted')).toBeUndefined();
  expect(result.size + (result.overflow ? 1 : 0)).toBeLessThanOrEqual(2048);

  await withPolicyRegressionFixture(async fixture => {
    const choose: ExecStepNode = {
      ...regressionRouter(outcomes[0]!, lastOutcome),
      outcomes,
      config: {
        source: { kind: 'parameter', path: ['branch'] },
        rules: outcomes.slice(0, -1).map(outcome => ({ outcome, op: 'eq', value: outcome })),
        defaultOutcome: lastOutcome,
        onMissing: { outcome: lastOutcome },
      },
    };
    const body = graph(
      'nested-stop-body',
      { choose },
      outcomes.map(outcome => edge('choose', outcome, outcome, true)),
      Object.fromEntries(outcomes.map(outcome => [outcome, { outputs: {} }])),
    );
    const loop: LoopNode = {
      kind: 'loop',
      bodyGraphDigest: computeGraphDigest(body),
      inputMap: {},
      carry: {},
      budget: { maxIterations: 1 },
      continueOutcomes: [],
      stopOutcomes: outcomes,
      selection: {
        kind: 'last_or_early_exit',
        outputMaps: Object.fromEntries(
          [...outcomes, 'budget_exhausted'].map(outcome => [outcome, {}]),
        ),
      },
    };
    const callOutcomes = [...outcomes, 'budget_exhausted', 'aborted_exhausted'];
    const wrapper = graph(
      'nested-stop-wrapper',
      { loop },
      callOutcomes.map(outcome => edge('loop', outcome, outcome, true)),
      Object.fromEntries(callOutcomes.map(outcome => [outcome, { outputs: {} }])),
    );
    const call: CallNode = {
      kind: 'call',
      graphDigest: computeGraphDigest(wrapper),
      inputMap: {},
      outputMaps: Object.fromEntries(callOutcomes.map(outcome => [outcome, {}])),
    };
    const root = graph(
      'nested-overflow-control-routing',
      {
        prepare_baseline: fixture.root.nodes.prepare_baseline!,
        call,
        budgetOnly: frozenExitRouter(),
        abortOnly: frozenExitRouter(),
        stopOnly: frozenExitRouter(),
      },
      [
        edge('prepare_baseline', 'ok', 'call'),
        ...outcomes.map(outcome =>
          edge(
            'call',
            outcome,
            outcome === lastOutcome ? 'stopOnly' : 'done',
            outcome !== lastOutcome,
          ),
        ),
        edge('call', 'budget_exhausted', 'budgetOnly'),
        edge('call', 'aborted_exhausted', 'abortOnly'),
        ...['budgetOnly', 'abortOnly', 'stopOnly'].flatMap(nodeId => [
          edge(nodeId, 'done', 'done', true),
          edge(nodeId, 'other', 'done', true),
        ]),
      ],
      { done: { outputs: {} } },
      fixture.root.inputs,
    );
    const bundle = graphBundle(root, wrapper, body);
    await runPolicyRegression(fixture, [bundle], lastOutcome, async (session, runId) => {
      const state = await session.complete(runId);
      expect(state.trajectory.loops[0]?.stopReason).toBe('early_stop');
      const cut = session.editable(state, 'prepare_baseline');
      expect((await cut.form).nodes.map(node => node.nodeId)).toStrictEqual(['stopOnly']);
    });
  });
}, 30000);

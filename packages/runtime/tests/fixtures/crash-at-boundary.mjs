import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  advance,
  computeBundleDigest,
  computeCanonicalDigest,
  computeGraphDigest,
  initRun,
} from '@adf/kernel';
import { Compiler } from '../../dist/compiler.js';
import { createCapabilities } from '../../dist/execution/capabilities.js';
import { Supervisor } from '../../dist/execution/supervisor.js';
import { createWorkspace } from '../../dist/execution/workspace.js';
import { PluginRegistry } from '../../dist/plugins/registry.js';
import { append } from '../../dist/run-state.js';
import { BlobStore } from '../../dist/storage/blob-store.js';
import { OwnerLock } from '../../dist/storage/owner-lock.js';
import { RuntimeAssets } from '../../dist/storage/runtime-assets.js';
import { SqliteStore } from '../../dist/storage/sqlite-store.js';

const dataDir = process.argv[2];
const boundary = process.argv[3];
const owner = OwnerLock.tryAcquire(dataDir);
if (!owner) {
  throw new Error('Fixture could not acquire driver ownership');
}
const store = new SqliteStore(owner);
const blobs = new BlobStore(owner.dataDir);
const compiler = new Compiler(new PluginRegistry(), blobs);
const runId = 'crash-process';
const script = "require('node:fs').writeFileSync('output', 'durable result')";
const output = { kind: 'file' };
const graph = {
  id: 'crash-graph',
  version: 1,
  inputs: {},
  outcomes: { done: { outputs: { output } } },
  entryNodeId: 'tool',
  nodes: {
    tool: {
      kind: 'exec',
      runner: { id: 'shell-exec', version: 1 },
      config: {
        executable: process.execPath,
        args: boundary === 'prelaunch' ? ['-e', '{{unknown}}'] : ['-e', script],
        successOutcome: 'ok',
        outputSpecs: { output: { kind: 'file', relativePath: 'output' } },
      },
      inputs: {},
      outputs: { output },
      outcomes: ['ok'],
      writeScope: 'repo',
    },
  },
  edges: [
    { id: 'done', from: 'tool', outcome: 'ok', to: { kind: 'graph_outcome', outcome: 'done' } },
  ],
};
const graphDigest = computeGraphDigest(graph);
const core = { irVersion: 'wf.ir/v1', entry: graphDigest, graphs: { [graphDigest]: graph } };
const bundle = { ...core, bundleDigest: computeBundleDigest(core) };
const meta = { now: '2026-12-08T00:00:00.000Z' };
const initialized = initRun(
  { runId, bundle, runMode: 'production', parameters: {}, entryArtifacts: {} },
  meta,
);
const initial = append(null, initialized);
store.commit({ before: null, after: initial, intents: initialized.intents });
const compile = initialized.intents.find(intent => intent.kind === 'compile');
const compiled = advance(
  initial.facts,
  {
    kind: 'AttemptReported',
    id: compile.id,
    attemptId: compile.attemptId,
    state: 'compiled',
    compiledContext: compiler.compile(initial.facts, compile),
  },
  meta,
);
const running = append(initial, compiled);
store.commit({ before: initial, after: running, intents: compiled.intents, completed: compile });
const start = compiled.intents.find(intent => intent.kind === 'start');
store.claimStart(running, start);
const workspace = createWorkspace(
  owner.dataDir,
  runId,
  running.facts.attempts[start.attemptId].createdSeq,
);
store.workspace(runId, start.attemptId, workspace.path);
if (boundary === 'prelaunch') {
  const capabilities = createCapabilities(
    running.facts,
    start.attemptId,
    workspace,
    blobs,
    new RuntimeAssets(owner.dataDir, store),
    new AbortController().signal,
    async () => {
      throw new Error('Unexpected GO');
    },
  );
  let failure;
  try {
    await compiler.registry.get(start.envelope.plugin).execute(start.envelope, capabilities);
  } catch (error) {
    failure = String(error);
  }
  if (
    !failure?.includes('placeholder') ||
    !store.stageResult(runId, start.attemptId, { status: 'failed', error: failure })
  ) {
    throw new Error('Unknown placeholder was not staged as prelaunch failure');
  }
  process.kill(process.pid, 'SIGKILL');
}
const token = store.execution(runId, start.attemptId).launch_token;
const supervisor = await Supervisor.prepare(workspace.path, token);
if (!store.launch(runId, start.attemptId, supervisor.marker)) {
  throw new Error('Unexpected fence');
}
if (boundary === 'staged') {
  supervisor.releaseGo();
  await supervisor.run({
    executable: process.execPath,
    args: ['-e', script],
    cwd: workspace.path,
    env: workspace.env,
  });
  await supervisor.finish();
  const bytes = await blobs.putBytes(readFileSync(join(workspace.path, 'output')));
  const artifact = {
    id: `artifact-${computeCanonicalDigest([runId, start.attemptId, 'output'])}`,
    version: 1,
    digest: bytes.digest,
    kind: 'file',
    producerAttemptId: start.attemptId,
    parents: [],
  };
  if (
    !store.stageResult(runId, start.attemptId, {
      status: 'succeeded',
      outcome: 'ok',
      outputs: { output: artifact },
    })
  ) {
    throw new Error('Cannot stage result');
  }
}
// Simulate abrupt process loss, not orderly driver close or explicit worker shutdown.
process.kill(process.pid, 'SIGKILL');

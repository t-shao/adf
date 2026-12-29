import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  canonicalJson,
  computeCanonicalDigest,
} from '../../packages/kernel/dist/index.js';
import { BlobStore, Compiler, PluginRegistry } from '../../packages/runtime/dist/index.js';
import { admittedAgent, ExecutionDeclined, ReceiptStore, createLocalWorker, traceApproval } from '../../packages/runtime/dist/host/index.js';
import { digest } from '../digest.mjs';
import { compilerOptWorkerOperations } from '../../examples/compiler-opt/operations.mjs';
import { checkPrompt, compilerNodes, source, sourceDigest } from './workflow.mjs';

const cliRequire = createRequire(new URL('../../packages/cli/package.json', import.meta.url));
const { SqliteSaver } = cliRequire('@langchain/langgraph-checkpoint-sqlite');
const sourceRef = { id: 'benchmark-source', version: 1, digest: sourceDigest, kind: 'file', producerAttemptId: null, parents: [] };
const artifactKey = ({ id, version, digest: hash }) => computeCanonicalDigest([id, version, hash]);

/** Only the host can create this adapter or set credentials and approval; no client paths are accepted. */
export function createStockAdapter({ directory, settings, credentials, approve }) {
  if (typeof approve !== 'function' || !credentials || (!credentials.CODEX_HOME && !credentials.OPENAI_API_KEY))
    throw new Error('GEPA requires owner approval and explicit Codex credentials');
  const executable = realpathSync(settings.executable);
  const pinnedExecutable = digest(readFileSync(executable));
  const exactSettings = { ...settings, executable };
  const identity = computeCanonicalDigest(['stock-compiler/v1', exactSettings, pinnedExecutable]);
  return {
    identity,
    source: async expected => {
      assert.equal(expected, sourceDigest);
      return sourceRef;
    },
    async open(path, { readOnly, workload, plan, prompts }) {
      const data = join(directory, 'stock');
      const blobs = new BlobStore(data, [], readOnly);
      const receipts = new ReceiptStore(join(data, 'receipts.sqlite'), readOnly);
      const saver = SqliteSaver.fromConnString(path);
      try {
        if (readOnly) saver.db.pragma('query_only=ON');
        else {
          saver.db.pragma('journal_mode=WAL');
          saver.db.pragma('synchronous=FULL');
        }
        const record = async ref => {
          const result = await blobs.putBytes(Buffer.from(canonicalJson(ref)));
          receipts.recordArtifact(artifactKey(ref), result.digest);
          return result.digest;
        };
        const load = async ref => {
          const id = receipts.artifactDescriptor(artifactKey(ref));
          if (!id) throw new Error('Uncommitted GEPA artifact');
          const bytes = blobs.read(id, 64 * 1024);
          const artifact = JSON.parse(bytes.toString());
          assert.equal(digest(bytes), id);
          assert.equal(artifactKey(artifact), artifactKey(ref));
          return artifact;
        };
        const refuse = async () => { throw new Error('Read-only GEPA owner cannot execute'); };
        const close = () => { saver.db.close(); receipts.close(); };
        if (readOnly) return { saver, controls: { prepare: refuse, arm: refuse }, loadReport: load, close };
        if (digest(readFileSync(executable)) !== pinnedExecutable)
          throw new Error('Codex executable changed during the experiment');
        const manifest = JSON.parse(workload.manifest);
        assert.equal(plan.spec.evalSpecDigest, workload.digest);
        const values = [
          [sourceDigest, source], [workload.digest, workload.manifest],
          [manifest.verifierDigest, workload.verifier], [manifest.testSetDigest, workload.testSet],
          [manifest.referenceOutputDigest, workload.expected],
          ...Object.entries(prompts).map(([side, text]) => [plan.prompts[side], checkPrompt(text)]),
        ];
        for (const [expected, value] of values) {
          const written = await blobs.putBytes(Buffer.from(value));
          assert.equal(written.digest, expected, 'Frozen GEPA asset changed');
        }
        await record(sourceRef);

        const bindings = Object.fromEntries(Object.entries(prompts).map(([side, prompt]) => [
          side, compilerNodes(workload.digest, exactSettings, prompt),
        ]));
        const permitted = new Set(Object.values(bindings).flatMap(nodes =>
          Object.values(nodes).map(node => computeCanonicalDigest(node)),
        ));
        const policy = {
          policy: () => ({}),
          allowsExecutionNode: node => permitted.has(computeCanonicalDigest(node)),
          debugCredentials: { codex: credentials },
        };
        const worker = createLocalWorker(
          new Compiler(new PluginRegistry(), blobs, { toolchains: { codex: { executables: [executable] } } }),
          policy, blobs, receipts, { codex: { executable } },
        );
        const port = {
          async executeStep(request) {
            const [runId, namespace] = JSON.parse(request.key);
            if (namespace !== 'compiler-opt/v1' || !/^[a-f0-9]{64}$/.test(runId))
              throw new Error('Invalid GEPA operation identity');
            const manifestDigest = computeCanonicalDigest([identity, plan.spec, plan.controlsDigest, request.node]);
            const input = { ...request, runId, manifestDigest };
            let expectedEnvelopeDigest;
            if (admittedAgent(request.node.runner)) {
              assert.equal(digest(readFileSync(executable)), pinnedExecutable);
              expectedEnvelopeDigest = worker.previewEnvelopeDigest(input);
              const key = {
                key: request.key, inputDigest: expectedEnvelopeDigest, manifestDigest,
              };
              let decision = receipts.readDecision(key, 'agent-launch-v1');
              if (decision === undefined) {
                const approval = {
                  step: request.role,
                  model: settings.model,
                  prompt: blobs.read(request.node.config.promptRef.digest, 16_384).toString(),
                  permissions: 'read-only',
                  envelopeDigest: expectedEnvelopeDigest,
                };
                const approved = await traceApproval(request.node.runner, async () => (await approve(approval)) === true);
                decision = approved ? 'approve' : 'reject';
                receipts.recordDecision(key, 'agent-launch-v1', decision);
              }
              if (decision !== 'approve') throw new ExecutionDeclined();
            }
            const result = await worker.executeStep({ ...input, expectedEnvelopeDigest });
            for (const ref of Object.values(result.outputs)) await record(ref);
            return result;
          },
          resolveArtifact: load,
          resolveIdentity: refuse,
          recordIdentity: record,
        };
        const operations = side => compilerOptWorkerOperations(port, blobs, bindings[side], { baselinePort: 'draft' });
        return {
          saver,
          controls: {
            prepare: operations('baseline').prepare,
            arm(side, promptDigest) {
              assert.equal(plan.prompts[side], promptDigest);
              return operations(side);
            },
          },
          loadReport: load,
          close,
        };
      } catch (error) {
        saver.db.close();
        receipts.close();
        throw error;
      }
    },
  };
}

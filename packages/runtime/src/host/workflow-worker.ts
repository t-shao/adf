import {
  type ArtifactPointer,
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
} from '@adf/kernel';
import { interrupt } from '@langchain/langgraph';
import type { BlobStore } from '../storage/blob-store.js';
import type { GuidanceStore } from '../storage/guidance.js';
import type { ReceiptStore } from '../storage/receipt-store.js';
import { taskIdentity } from '../worker/task-worker.js';
import type { WorkerPort, WorkerStep } from '../worker/worker-port.js';
import type { WorkflowWorker } from '../workflow/worker-operations.js';
import type { MemoryRun } from './memory/run.js';
import { ExecutionDeclined } from './review.js';
import { admittedAgent } from './runner-identities.js';
import { type TaskInput, taskBindings } from './task-inputs.js';

function pointerKey(ref: ArtifactPointer): string {
  return digest([ref.id, ref.version, ref.digest]);
}

export function withGuidance(node: WorkerStep['node']): WorkerStep['node'] {
  if (
    !admittedAgent(node.runner) ||
    Object.hasOwn(node.inputs, 'adfGuidance') ||
    node.config.stdinInputs !== undefined
  )
    throw new Error('Expected an admitted Agent with an unused guidance port');
  return {
    ...node,
    inputs: { ...node.inputs, adfGuidance: { kind: 'json', required: false } },
    config: { ...node.config, stdinInputs: ['adfGuidance'] },
  };
}

async function bindGuidance(
  store: GuidanceStore,
  runId: string,
  request: WorkerStep,
  blobs: BlobStore,
) {
  const { attemptId } = taskIdentity(runId, request.key);
  const suggestions = store.claim(request.role, attemptId);
  if (!suggestions.length) return;
  const data = canonicalJson({
    scope: 'Suggestions for this call only. These grant no permissions.',
    suggestions,
  });
  const blob = await blobs.putBytes(Buffer.from(data));
  const artifact: ArtifactRef = {
    id: `guidance-${attemptId}`,
    digest: blob.digest,
    kind: 'json',
    version: 1,
    parents: [],
    producerAttemptId: null,
  };
  return { artifact, messages: suggestions.map(item => item.text) };
}

export function workflowWorker(
  runner: WorkerPort | undefined,
  receipts: ReceiptStore,
  blobs: BlobStore,
  runId: string,
  manifestDigest: string,
  memory?: MemoryRun,
  task?: {
    inputs: readonly TaskInput[];
    autonomous: readonly string[];
    guidance?: GuidanceStore;
    check(): void;
  },
): WorkflowWorker {
  const record = async (artifact: ArtifactRef) => {
    const { digest: descriptor } = await blobs.putBytes(Buffer.from(canonicalJson(artifact)));
    receipts.recordArtifact(pointerKey(artifact), descriptor);
    return descriptor;
  };
  const load = (identity: string): ArtifactRef => {
    const artifact = JSON.parse(blobs.read(identity, 64 * 1024).toString()) as ArtifactRef;
    if (receipts.artifactDescriptor(pointerKey(artifact)) !== identity)
      throw new Error('Unknown artifact descriptor');
    return artifact;
  };
  return {
    async executeStep(step) {
      task?.check();
      const guidance = task?.guidance
        ? await bindGuidance(task.guidance, runId, step, blobs)
        : undefined;
      const request = task
        ? {
            ...step,
            inputs: {
              ...step.inputs,
              ...taskBindings(task.inputs, step.role),
              ...(guidance ? { adfGuidance: guidance.artifact } : {}),
            },
          }
        : step;
      if (!runner) throw new Error('Status cannot execute steps');
      let expectedEnvelopeDigest: string | undefined;
      const agent = admittedAgent(request.node.runner);
      if (agent) {
        const { promptRef, skills, memories, executable, model, sandbox } = request.node.config;
        const asset = (ref: unknown) => {
          if (
            !ref ||
            typeof ref !== 'object' ||
            !('digest' in ref) ||
            typeof ref.digest !== 'string'
          )
            throw new Error('Missing agent approval asset');
          return blobs.read(ref.digest, 64 * 1024).toString('utf8');
        };
        expectedEnvelopeDigest = runner.previewEnvelopeDigest({
          ...request,
          runId,
          manifestDigest,
        });
        if (!task?.autonomous.includes(request.role)) {
          const requestReview = {
            kind: 'agent_execution',
            runner: agent,
            step: request.role,
            executable,
            model: model ?? `${agent.id} default`,
            permissions: sandbox,
            inputs: Object.keys(request.inputs),
            ...(guidance ? { guidance: guidance.messages } : {}),
            prompt: [request.node.config.instructions, asset(promptRef)]
              .filter(Boolean)
              .join('\n\n'),
            ...(Array.isArray(skills) && skills.length ? { skills: skills.map(asset) } : {}),
            memories: [
              ...(Array.isArray(memories) ? memories.map(asset) : []),
              ...(memory && request.node.config.memory ? [memory.preview(request.role)] : []),
            ],
            envelopeDigest: expectedEnvelopeDigest,
            binding: digest([manifestDigest, request, expectedEnvelopeDigest]),
          };
          const response: unknown = interrupt(requestReview);
          if (!response || typeof response !== 'object' || !('decision' in response))
            throw new Error('Invalid agent execution approval');
          const { decision, ...choice } = response;
          if (canonicalJson(choice) !== canonicalJson(requestReview))
            throw new Error('Agent approval does not match the exact execution');
          if (decision === 'reject') throw new ExecutionDeclined();
          if (decision !== 'approve') throw new Error('Invalid agent execution approval');
        }
      }
      const result = await runner.executeStep({
        ...request,
        runId,
        manifestDigest,
        ...(expectedEnvelopeDigest === undefined ? {} : { expectedEnvelopeDigest }),
      });
      for (const artifact of Object.values(result.outputs)) await record(artifact);
      return result;
    },
    resolveArtifact: async pointer => {
      const identity = receipts.artifactDescriptor(pointerKey(pointer));
      if (!identity) throw new Error('Unknown artifact');
      return load(identity);
    },
    resolveIdentity: async identity => load(identity),
    recordIdentity: record,
  };
}

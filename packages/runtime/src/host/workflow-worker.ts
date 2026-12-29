import {
  type ArtifactPointer,
  type ArtifactRef,
  canonicalJson,
  computeCanonicalDigest as digest,
} from '@adf/kernel';
import { interrupt } from '@langchain/langgraph';
import { unisolatedFacts } from '../policy.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { GuidanceStore } from '../storage/guidance.js';
import type { ReceiptStore } from '../storage/receipt-store.js';
import { describeArtifact, pointerKey, taskIdentity } from '../worker/identity.js';
import type { SucceededWorkerStep, WorkerPort, WorkerStep } from '../worker/worker-port.js';
import { RunArchive } from './archive.js';
import type { MemoryRun } from './memory/run.js';
import { ExecutionDeclined } from './review.js';
import { admitsAgentInput, admittedAgent } from './runner-identities.js';
import { type TaskInput, taskArtifact, taskBindings } from './task-inputs.js';

export interface WorkflowWorker {
  readonly archive?: RunArchive;
  executeStep(input: WorkerStep): Promise<SucceededWorkerStep>;
  resolveArtifact(pointer: ArtifactPointer): Promise<ArtifactRef>;
  resolveIdentity(identity: string): Promise<ArtifactRef>;
  recordIdentity(artifact: ArtifactRef): Promise<string>;
}

export function withGuidance(node: WorkerStep['node']): WorkerStep['node'] {
  const { stdinInputs = [] } = node.config;
  if (
    !admitsAgentInput(node.runner, 'guidance') ||
    Object.hasOwn(node.inputs, 'adfGuidance') ||
    !Array.isArray(stdinInputs) ||
    stdinInputs.includes('adfGuidance') ||
    (node.config.stdinInputs !== undefined && node.config.inline !== true)
  )
    throw new Error('Expected an admitted Agent with an unused guidance port');
  return {
    ...node,
    inputs: { ...node.inputs, adfGuidance: { kind: 'json', required: false } },
    config: { ...node.config, stdinInputs: [...stdinInputs, 'adfGuidance'] },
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

// One workflow host owns one local execution slot. Let each graph branch enter
// with its own async context and recheck the current grants after waiting.
// An interrupt or failure belongs to the caller and must not poison the slot.
function singleSlot(execute: WorkflowWorker['executeStep']): WorkflowWorker['executeStep'] {
  let available = Promise.resolve();
  return step => {
    const result = available.then(() => execute(step));
    available = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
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
    // Local workers commit indexes atomically. Also support imported and custom worker outputs.
    const existing = receipts.artifactDescriptor(pointerKey(artifact));
    if (existing && existing === digest(artifact)) return existing;
    const { pointer, descriptor } = await describeArtifact(blobs, artifact);
    receipts.recordArtifact(pointer, descriptor);
    return descriptor;
  };
  const entry = task?.inputs.find(input => input.entry && input.resource);
  const reference = entry && taskArtifact(entry);
  const archive = new RunArchive(runId, receipts, blobs, manifestDigest);
  if (archive.deployment === 'unisolated' && (memory || task?.autonomous.length))
    throw new Error('Memory and preauthorization require standard deployment');
  const worker: WorkflowWorker = {
    archive,
    executeStep: singleSlot(async step => {
      task?.check();
      if (reference) {
        for (const [port, ref] of Object.entries(step.inputs)) {
          if (ref.id !== reference.id) continue;
          const files = step.node.config.inputFiles;
          if (
            ref.digest !== reference.digest ||
            !files ||
            typeof files !== 'object' ||
            !Object.hasOwn(files, port)
          )
            throw new Error('A referenced entry requires a bound file input');
        }
      }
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
        const browserLogin = request.node.config.browserLogin === true;
        if (browserLogin || !task?.autonomous.includes(request.role)) {
          const requestReview = {
            kind: 'agent_execution',
            ...(archive.deployment === 'unisolated' && unisolatedFacts),
            runner: agent,
            step: request.role,
            executable,
            model: model ?? `${agent.id} default`,
            permissions: sandbox === true ? 'workspace-write' : sandbox,
            ...(browserLogin && { browserLogin }),
            ...(typeof request.node.config.loginProfile === 'string' && {
              loginProfile: request.node.config.loginProfile,
            }),
            ...(request.node.config.trajectory === 'development' && { trajectory: 'development' }),
            ...(request.node.config.archiveSession === true && { archiveSession: true }),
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
    }),
    resolveArtifact: async pointer => archive.resolveArtifact(pointer),
    resolveIdentity: async identity => archive.resolveIdentity(identity),
    recordIdentity: record,
  };
  return worker;
}

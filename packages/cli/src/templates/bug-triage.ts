import { computeGraphDigest, type GraphDef, type LoopNode } from '@adf/kernel';
import type { TemplateAssets } from './assets.js';
import type { Config } from './validation.js';
import { bundle, commandNode, edge, file, generatorNode, requiredFile } from './workflow.js';

export function bugTriage(config: Config, assets: TemplateAssets, maxIterations: number) {
  const body: GraphDef = {
    id: 'fix-verify',
    version: 1,
    entryNodeId: 'fix',
    inputs: {
      diagnosis: requiredFile,
      reproduction: requiredFile,
      previous: { ...file, required: false },
    },
    nodes: {
      fix: generatorNode(config.fix, 'fix', 'diagnosis', 'candidate', assets, {
        reproduction: requiredFile,
        previous: { ...file, required: false },
      }),
      verify: commandNode(config.verify, 'verify', 'candidate'),
    },
    edges: [
      edge('fix', 'ok', 'verify'),
      edge('verify', 'pass', 'verified', true),
      edge('verify', 'reject', 'again', true),
    ],
    outcomes: {
      verified: { outputs: { candidate: file } },
      again: { outputs: { candidate: file } },
    },
  };
  const loop: LoopNode = {
    kind: 'loop',
    bodyGraphDigest: computeGraphDigest(body),
    budget: { maxIterations },
    inputMap: { diagnosis: 'diagnosis', reproduction: 'reproduction' },
    carry: { previous: { fromBodyOutputPort: 'candidate' } },
    continueOutcomes: ['again'],
    stopOutcomes: ['verified'],
    selection: {
      kind: 'last_or_early_exit',
      outputMaps: {
        verified: { candidate: 'candidate' },
        budget_exhausted: { candidate: 'candidate' },
      },
    },
  };
  const root: GraphDef = {
    id: 'bug-triage',
    version: 1,
    entryNodeId: 'reproduce',
    inputs: { source: requiredFile },
    nodes: {
      reproduce: commandNode(config.reproduce, 'reproduce', 'source', 'reproduction'),
      diagnose: generatorNode(config.diagnose, 'diagnose', 'reproduction', 'diagnosis', assets),
      review: { kind: 'gate', inputs: { diagnosis: requiredFile }, outcomes: ['pass', 'reject'] },
      repair: loop,
    },
    edges: [
      edge('reproduce', 'ok', 'diagnose'),
      edge('diagnose', 'ok', 'review'),
      edge('review', 'pass', 'repair'),
      edge('review', 'reject', 'rejected', true),
      edge('repair', 'verified', 'verified', true),
      edge('repair', 'budget_exhausted', 'budget_exhausted', true),
      edge('repair', 'aborted_exhausted', 'aborted_exhausted', true),
    ],
    outcomes: {
      verified: { outputs: { candidate: file } },
      budget_exhausted: { outputs: { candidate: file } },
      rejected: { outputs: {} },
      aborted_exhausted: { outputs: {} },
    },
  };
  return bundle(root, body);
}

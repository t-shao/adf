import { validateBundle } from '@adf/kernel';
import { PluginRegistry } from '@adf/runtime';
import { TemplateAssets, type TemplateOptions } from './assets.js';
import { bugTriage } from './bug-triage.js';
import { compilerOpt } from './compiler-opt.js';
import { templateIds } from './registry.js';
import { choice, object, positiveInteger, validateJson } from './validation.js';
import type { EditableNode } from './workflow.js';
import { parseTemplateYaml } from './yaml.js';

export type { LocalTemplateFile, TemplateBlob, TemplateOptions } from './assets.js';
export { renderTemplateYaml, type TemplateId, templateIds, templateRegistry } from './registry.js';
export type { EditableNode } from './workflow.js';
export { parseTemplateYaml } from './yaml.js';

export function expandTemplateConfig(input: unknown, options: TemplateOptions = {}) {
  const config = typeof input === 'string' ? parseTemplateYaml(input) : input;
  validateJson(config);
  const root = object(config, 'config');
  const templateId = choice(root.template, 'template', templateIds);
  object(root, 'config', [
    'template',
    'runMode',
    'parameters',
    'input',
    'budget',
    ...(templateId === 'compiler-opt'
      ? ['generator', 'evalSpec', 'routerThreshold']
      : ['reproduce', 'diagnose', 'fix', 'verify']),
  ]);
  const assets = new TemplateAssets(options);
  const entryArtifacts = { source: assets.entry(root.input) };
  const budget = object(root.budget, 'budget', ['maxIterations']);
  const maxIterations = positiveInteger(budget.maxIterations, 'budget.maxIterations');
  const runMode = choice(root.runMode === undefined ? 'debug' : root.runMode, 'runMode', ['debug']);
  const parameters = object(root.parameters === undefined ? {} : root.parameters, 'parameters');
  const bundle =
    templateId === 'compiler-opt'
      ? compilerOpt(root, assets, maxIterations)
      : bugTriage(root, assets, maxIterations);
  const validation = validateBundle(bundle);
  if (!validation.valid) {
    throw new Error(`Invalid template bundle: ${JSON.stringify(validation.diagnostics)}`);
  }
  const registry = new PluginRegistry();
  const editableNodes: EditableNode[] = [];
  for (const graph of Object.values(bundle.graphs)) {
    for (const [nodeId, node] of Object.entries(graph.nodes)) {
      if (node.kind !== 'exec') continue;
      const diagnostics = registry.get(node.runner).validateConfig(node.config, { node });
      if (diagnostics.length) {
        throw new Error(
          `${nodeId}: ${diagnostics.map(diagnostic => diagnostic.message).join('; ')}`,
        );
      }
      if (node.runner.id === 'codex' || node.runner.id === 'agy') {
        editableNodes.push({ graphId: graph.id, nodeId, fields: ['prompt', 'memories'] });
      }
      if (node.runner.id === 'builtin:router') {
        editableNodes.push({ graphId: graph.id, nodeId, fields: ['routerThreshold'] });
      }
    }
  }
  return {
    bundle,
    entryArtifacts,
    parameters,
    runMode,
    templateId,
    editableNodes,
    blobs: [...assets.blobs.values()],
    localFiles: assets.localFiles,
  };
}

export type ExpandedTemplate = ReturnType<typeof expandTemplateConfig>;

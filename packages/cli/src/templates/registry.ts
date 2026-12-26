import { computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import {
  type BoundWorkflow,
  compilerSpec,
  previewBugTriage,
  previewCompilerOpt,
  type RoundReader,
} from '@adf/runtime/host';
import type { StateSnapshot } from '@langchain/langgraph';
import type { RunSummary } from '../analysis/run.js';
import type { Drawable } from '../analysis/workflow-map.js';
import type { TemplateAssets } from './assets.js';
import { bugTriageExecutionNodes } from './bug-triage.js';
import { compilerOptExecution } from './compiler-opt.js';
import { type Config, choice, object, positiveInteger, validateJson } from './validation.js';
import { parseTemplateYaml } from './yaml.js';

/** Owner-built adapters. Templates supply parameters, never graph code or routing. */
const templates = {
  'bug-triage': {
    preview: previewBugTriage,
    fields: ['reproduce', 'diagnose', 'fix', 'verify'],
    generators: ['diagnose', 'fix'],
    state: false,
    build: (raw: Config, assets: TemplateAssets) =>
      ({ kind: 'bug-triage', nodes: bugTriageExecutionNodes(raw, assets) }) as const,
  },
  'compiler-opt': {
    preview: previewCompilerOpt,
    fields: ['generator', 'evalSpec', 'routerThreshold'],
    generators: ['generator'],
    state: true,
    build: (raw: Config, assets: TemplateAssets) =>
      ({ kind: 'compiler-opt', ...compilerOptExecution(raw, assets) }) as const,
  },
} satisfies Record<
  BoundWorkflow['steps']['kind'],
  {
    preview(): Promise<Drawable>;
    fields: string[];
    generators: string[];
    state: boolean;
    build: (raw: Config, assets: TemplateAssets) => BoundWorkflow['steps'];
  }
>;
const kinds = Object.keys(templates) as (keyof typeof templates)[];
export function templatePreviews() {
  return kinds.map(id => ({ id, getGraphAsync: templates[id].preview }));
}

export function isTemplateKind(kind: unknown): kind is keyof typeof templates {
  return typeof kind === 'string' && Object.hasOwn(templates, kind);
}
type Steps = ReturnType<(typeof templates)[keyof typeof templates]['build']>;
type Extend = (role: string) => ExecStepNode;

/** Validate the workflow boundary before opening any owner-managed assets or releases. */
export function parseWorkflowTemplate(text: string) {
  const config = parseTemplateYaml(text);
  validateJson(config);
  const raw = object(config, 'config');
  const kind = choice(raw.template, 'template', kinds);
  const template = templates[kind];
  object(config, 'config', [
    'template',
    'budget',
    'input',
    'parameters',
    'runMode',
    ...template.fields,
  ]);
  if (raw.runMode !== undefined && raw.runMode !== 'debug')
    throw new Error('Workflow host requires debug mode');
  if (Object.keys(object(raw.parameters ?? {}, 'parameters')).length)
    throw new Error('Workflow host does not support extra template parameters yet');
  const maxIterations = positiveInteger(
    object(raw.budget, 'budget', ['maxIterations']).maxIterations,
    'maxIterations',
  );
  if (maxIterations > 64) throw new Error('Workflow budget cannot exceed 64 iterations');
  return { raw, kind, maxIterations, template };
}

/** Bindings are derived from the admitted descriptor, never added to the persisted manifest. */
export function templateBindings(steps: Steps) {
  if (steps.kind === 'bug-triage') {
    const { nodes } = steps;
    return {
      roles: nodes,
      workers: Object.values(nodes),
      memory: { diagnose: nodes.diagnose, fix: nodes.fix },
      tools: [],
      evaluator: digest(nodes.verify),
      objective: undefined,
      conditions: [nodes.reproduce, nodes.verify],
      bind: (extend: Extend) => ({
        ...steps,
        nodes: {
          reproduce: extend('reproduce'),
          diagnose: extend('diagnose'),
          fix: extend('fix'),
          verify: extend('verify'),
        },
      }),
    };
  }
  const { generate, evaluate, evalSpec, threshold } = steps;
  const { metric, direction, toolchain } = evalSpec.manifest;
  return {
    roles: { generate, evaluate },
    workers: [steps.prepareBaseline, generate, evaluate, steps.consumeWinner],
    memory: { generate },
    tools: [toolchain.verifierExecutable],
    // The same EvalSpec can be bound with different auxiliary evaluation
    // inputs. Keep this comparison identity out of the persisted manifest.
    evaluator: digest([evalSpec.digest, evaluate]),
    objective: { metric, direction, ...(threshold === undefined ? {} : { target: threshold }) },
    conditions: [
      evalSpec.digest,
      evaluate,
      steps.prepareBaseline,
      steps.consumeWinner,
      threshold ?? null,
    ],
    bind: (extend: Extend) => ({
      ...steps,
      generate: extend('generate'),
      evaluate: extend('evaluate'),
    }),
  };
}

/** Reconstruct only the evidence supported by the registered graph. */
export function roundInspector(workflow: BoundWorkflow, reader: RoundReader, runId: string) {
  const { steps, source } = workflow;
  if (steps.kind === 'bug-triage')
    return {
      verify: (values: unknown) => reader.repair(values, steps.nodes, source.digest),
      seed: undefined,
    };
  const spec = compilerSpec(workflow, runId);
  return {
    verify: (values: unknown) => reader.compiler(values, spec, steps),
    seed: (values: StateSnapshot['values']) => reader.seed(values.baseline),
  };
}

/** A prepared last generation cannot receive another message in this template. */
export function finalGeneration(run: RunSummary, roles: readonly string[]) {
  return (
    run.workflow === 'compiler-opt' &&
    run.phase === 'waiting_approval' &&
    run.stage === 'generate' &&
    roles.length === 1 &&
    roles[0] === 'generate' &&
    (run.iteration ?? 0) + 1 === run.limit
  );
}

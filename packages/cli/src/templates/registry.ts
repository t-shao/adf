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
import type { RegisteredSteps } from '../workflows/registration.js';
import type { WorkflowRegistry } from '../workflows/registry.js';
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
type Steps = ReturnType<(typeof templates)[keyof typeof templates]['build']> | RegisteredSteps;
type Extend = (role: string) => ExecStepNode;

/** Validate the workflow boundary before opening any owner-managed assets or releases. */
export function parseWorkflowTemplate(text: string, workflows?: WorkflowRegistry) {
  const config = parseTemplateYaml(text);
  validateJson(config);
  const raw = object(config, 'config');
  const kind =
    workflows && !isTemplateKind(raw.template)
      ? 'registered'
      : choice(raw.template, 'template', kinds);
  const template =
    kind === 'registered' ? workflows!.template(raw.template, raw.revision) : templates[kind];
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
  if (Object.keys(object(raw.parameters ?? {}, 'parameters')).length && kind !== 'registered')
    throw new Error('Workflow host does not support extra template parameters yet');
  const maxIterations = positiveInteger(
    object(raw.budget, 'budget', ['maxIterations']).maxIterations,
    'maxIterations',
  );
  if (maxIterations > 64) throw new Error('Workflow budget cannot exceed 64 iterations');
  return { raw, kind, maxIterations, template } as const;
}

function registeredBindings(steps: RegisteredSteps) {
  const { id, revision, parameters, nodes, objective, evaluation } = steps;
  const roles = evaluation?.roles ?? Object.keys(nodes).sort();
  const evaluators = roles.map(role => {
    const node = nodes[role]!;
    const path =
      steps.verifiers && Object.hasOwn(steps.verifiers, role)
        ? steps.verifiers[role]
        : node.config.executable;
    const fingerprint = typeof path === 'string' ? steps.executables?.[path] : undefined;
    return [role, node, fingerprint ?? null];
  });
  const conditions = [
    id,
    revision,
    evaluation?.conditions ?? parameters,
    ...(evaluation?.candidateInputs ? [evaluation.candidateInputs] : []),
    evaluators,
    objective ?? null,
  ];
  return {
    roles: nodes,
    workers: Object.values(nodes),
    memory: nodes,
    tools: Object.values(steps.verifiers ?? {}),
    evaluator: digest(conditions),
    conditions,
    objective,
    bind: (extend: (role: string) => ExecStepNode) => ({
      ...steps,
      nodes: Object.fromEntries(Object.keys(nodes).map(role => [role, extend(role)])),
    }),
  };
}

/** Pin registered evidence and releases to the owner's evaluator, never the mutable Prompt. */
export function registeredScope(steps: Steps) {
  if (steps.kind !== 'registered') return {};
  const contractDigest = steps.evaluation
    ? registeredBindings(steps).evaluator
    : digest([steps.id, steps.revision]);
  return { contractDigest };
}

/** Bindings are derived from the admitted descriptor, never added to the persisted manifest. */
export function templateBindings(steps: Steps) {
  if (steps.kind === 'registered') return registeredBindings(steps);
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

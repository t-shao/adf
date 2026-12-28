import { RpcFault } from '@adf/protocol';
import type { TemplateAssets } from '../templates/assets.js';
import {
  type Config,
  choice,
  object,
  positiveInteger,
  string,
  validateJson,
} from '../templates/validation.js';
import {
  previewOperations,
  type RegisteredSteps,
  type RegisteredWorkflow,
} from './registration.js';

function checkDefinition(workflow: RegisteredWorkflow) {
  const { id, revision, objective, title } = workflow;
  if (
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,62}$/.test(id) ||
    id === 'registered' ||
    typeof revision !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(revision) ||
    (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 128)) ||
    typeof workflow.graph !== 'function' ||
    typeof workflow.complete !== 'function' ||
    Object.values(workflow.nodeLabels ?? {}).some(
      label => typeof label !== 'string' || !label.trim() || label.length > 64,
    ) ||
    (workflow.publicRoutes &&
      (!Array.isArray(workflow.publicRoutes) ||
        workflow.publicRoutes.some(route => typeof route !== 'string')))
  )
    throw new Error('Invalid registered workflow');
  if (typeof objective !== 'function') checkObjective(objective);
}

export const metricKey = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

function checkObjective(objective: RegisteredSteps['objective']) {
  if (objective !== undefined) {
    object(objective, 'objective', ['metric', 'direction', 'target']);
    if (
      typeof objective.metric !== 'string' ||
      !metricKey.test(objective.metric) ||
      !['minimize', 'maximize'].includes(objective.direction) ||
      (objective.target !== undefined && !Number.isFinite(objective.target))
    )
      throw new Error('Invalid workflow objective');
  }
}

/** One immutable list per embedding owner. Registrations are local to that owner. */
export class WorkflowRegistry {
  private readonly entries = new Map<string, RegisteredWorkflow>();

  constructor(workflows: readonly RegisteredWorkflow[] = []) {
    for (const workflow of workflows) {
      checkDefinition(workflow);
      if (this.entries.has(workflow.id)) throw new Error('Duplicate registered workflow');
      this.entries.set(
        workflow.id,
        Object.freeze({
          id: workflow.id,
          revision: workflow.revision,
          graph: workflow.graph.bind(workflow),
          complete: workflow.complete.bind(workflow),
          ...(workflow.bind && { bind: workflow.bind.bind(workflow) }),
          ...(workflow.evaluation && { evaluation: workflow.evaluation.bind(workflow) }),
          ...(workflow.initial && { initial: workflow.initial.bind(workflow) }),
          ...(workflow.review && { review: workflow.review.bind(workflow) }),
          ...(workflow.evidence && { evidence: workflow.evidence.bind(workflow) }),
          ...(workflow.trend && { trend: workflow.trend.bind(workflow) }),
          ...(workflow.title && { title: workflow.title }),
          ...(typeof workflow.objective === 'function'
            ? { objective: workflow.objective.bind(workflow) }
            : workflow.objective && { objective: Object.freeze({ ...workflow.objective }) }),
          ...(workflow.nodeLabels && { nodeLabels: Object.freeze({ ...workflow.nodeLabels }) }),
          ...(workflow.publicRoutes && { publicRoutes: Object.freeze([...workflow.publicRoutes]) }),
        }),
      );
    }
  }

  previews() {
    return Array.from(this.entries.values(), workflow => ({
      id: workflow.id,
      ...(workflow.title && { title: workflow.title }),
      ...(workflow.publicRoutes && { publicRoutes: workflow.publicRoutes }),
      ...(workflow.nodeLabels && { nodeLabels: workflow.nodeLabels }),
      getGraphAsync: () => workflow.graph(previewOperations).compile({}).getGraphAsync(),
    }));
  }

  resolve(id: unknown, revision: unknown) {
    const entry = typeof id === 'string' && this.entries.get(id);
    if (!entry || entry.revision !== revision)
      throw new RpcFault(
        'stale_conflict',
        'Missing workflow registration or revision mismatch. Launch the owner host using executeCli(args, { workflows })',
      );
    return entry;
  }

  template(id: unknown, revision: unknown) {
    const workflow = this.resolve(id, revision);
    return {
      id: workflow.id,
      build(raw: Config, assets: TemplateAssets): RegisteredSteps {
        const parameters = object(raw.parameters ?? {}, 'parameters');
        const nodes = workflow.bind?.(parameters, assets) ?? {};
        object(nodes, 'workers');
        for (const [role, node] of Object.entries(nodes)) {
          if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(role))
            throw new Error('Invalid registered worker role');
          string(node.runner.id, 'runner id');
          positiveInteger(node.runner.version, 'runner version');
          for (const port of [...Object.values(node.inputs), ...Object.values(node.outputs)])
            choice(port.kind, 'artifact kind', ['file', 'json', 'text', 'git-ref', 'eval-report']);
        }
        const evaluation = workflow.evaluation?.(parameters, nodes);
        if (evaluation) {
          object(evaluation, 'evaluation', ['roles', 'conditions', 'candidateInputs']);
          object(evaluation.conditions, 'evaluation conditions');
          if (
            !Array.isArray(evaluation.roles) ||
            !evaluation.roles.length ||
            evaluation.roles.some(role => typeof role !== 'string' || !Object.hasOwn(nodes, role))
          )
            throw new Error('Expected a bound evaluation role');
          if (evaluation.candidateInputs !== undefined) {
            const inputs = object(evaluation.candidateInputs, 'candidate inputs', evaluation.roles);
            for (const [role, input] of Object.entries(inputs)) {
              if (typeof input !== 'string' || !Object.hasOwn(nodes[role]!.inputs, input))
                throw new Error('Expected a bound candidate input');
            }
          }
        }
        const objective =
          typeof workflow.objective === 'function'
            ? workflow.objective(parameters)
            : workflow.objective;
        checkObjective(objective);
        const steps: RegisteredSteps = {
          kind: 'registered',
          id: workflow.id,
          revision: workflow.revision,
          parameters,
          nodes,
          ...(evaluation && { evaluation }),
          ...(objective && { objective: Object.freeze({ ...objective }) }),
        };
        validateJson(steps);
        return steps;
      },
    };
  }
}

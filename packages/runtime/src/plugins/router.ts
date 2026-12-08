import type { CompiledEnvelope, ExecStepNode } from '@adf/kernel';
import {
  computeEnvelopeDigest,
  type ExecutionCapabilities,
  type PluginCompileInput,
  type PluginDiagnostic,
  type PluginExecuteResult,
  type RunnerPlugin,
} from '@adf/plugin-sdk';

type Scalar = string | number | boolean;
type Operator = 'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte';
interface Rule {
  readonly outcome: string;
  readonly op: Operator;
  readonly value: Scalar | readonly Scalar[];
}
type Source =
  | { readonly kind: 'parameter'; readonly path: readonly string[] }
  | {
      readonly kind: 'json_input';
      readonly port: string;
      readonly path: readonly string[];
      readonly maxBytes?: number;
    }
  | { readonly kind: 'eval_metric'; readonly port: string; readonly metric: string }
  | { readonly kind: 'eval_hard_gate'; readonly port: string };
interface RouterConfig {
  readonly source: Source;
  readonly rules: readonly Rule[];
  readonly defaultOutcome: string;
  readonly onMissing?: 'fail' | { readonly outcome: string };
}

const maxJsonBytes = 4 * 1024 * 1024;
const defaultJsonBytes = 1024 * 1024;
const operators = ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte'];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function scalar(value: unknown): value is Scalar {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function readPath(value: unknown, path: readonly string[]): unknown {
  for (const segment of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, segment)) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function validPath(value: unknown): boolean {
  return Array.isArray(value) && value.every(segment => typeof segment === 'string');
}

function validSource(source: unknown, node: ExecStepNode): boolean {
  if (!record(source)) {
    return false;
  }
  if (source.kind === 'parameter') {
    return validPath(source.path);
  }
  if (typeof source.port !== 'string' || !Object.hasOwn(node.inputs, source.port)) {
    return false;
  }
  const port = node.inputs[source.port];
  if (source.kind === 'json_input') {
    const size = source.maxBytes === undefined ? defaultJsonBytes : source.maxBytes;
    return (
      port?.kind === 'json' &&
      validPath(source.path) &&
      typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= maxJsonBytes
    );
  }
  if (source.kind === 'eval_metric') {
    return (
      port?.kind === 'eval-report' && typeof source.metric === 'string' && source.metric.length > 0
    );
  }
  return source.kind === 'eval_hard_gate' && port?.kind === 'eval-report';
}

function validRule(rule: unknown, outcomes: readonly string[]): boolean {
  if (
    !record(rule) ||
    typeof rule.outcome !== 'string' ||
    !outcomes.includes(rule.outcome) ||
    typeof rule.op !== 'string' ||
    !operators.includes(rule.op)
  ) {
    return false;
  }
  if (rule.op === 'in') {
    return Array.isArray(rule.value) && rule.value.every(scalar);
  }
  if (rule.op === 'eq' || rule.op === 'neq') {
    return scalar(rule.value);
  }
  return typeof rule.value === 'number' && Number.isFinite(rule.value);
}

function validate(
  config: Readonly<Record<string, unknown>>,
  node: ExecStepNode,
): PluginDiagnostic[] {
  const diagnostics: PluginDiagnostic[] = [];
  function invalid(path: string): void {
    diagnostics.push({ code: 'invalid_router_config', path, message: `Invalid router ${path}` });
  }
  if (Object.keys(node.outputs).length) {
    invalid('outputs');
  }
  if (!validSource(config.source, node)) {
    invalid('source');
  }
  if (!Array.isArray(config.rules) || !config.rules.every(rule => validRule(rule, node.outcomes))) {
    invalid('rules');
  }
  if (typeof config.defaultOutcome !== 'string' || !node.outcomes.includes(config.defaultOutcome)) {
    invalid('defaultOutcome');
  }
  const missing = config.onMissing;
  if (
    missing !== undefined &&
    missing !== 'fail' &&
    (!record(missing) ||
      typeof missing.outcome !== 'string' ||
      !node.outcomes.includes(missing.outcome))
  ) {
    invalid('onMissing');
  }
  return diagnostics;
}

function compile(input: PluginCompileInput): CompiledEnvelope {
  const config = input.config as unknown as RouterConfig;
  const parameter =
    config.source.kind === 'parameter' ? readPath(input.parameters, config.source.path) : undefined;
  const envelope = {
    plugin: input.runner,
    inputs: input.bindings,
    ...(input.logicalWorkspaceSpec === undefined
      ? {}
      : { workspaceSpec: input.logicalWorkspaceSpec }),
    ...(input.permissionPolicy === undefined ? {} : { toolPermissions: input.permissionPolicy }),
    payload: {
      source: config.source,
      rules: config.rules,
      defaultOutcome: config.defaultOutcome,
      onMissing: config.onMissing ?? 'fail',
      ...(scalar(parameter) ? { parameter } : {}),
    },
  };
  return { ...envelope, envelopeDigest: computeEnvelopeDigest(envelope) };
}

async function sourceValue(
  envelope: CompiledEnvelope,
  source: Source,
  capabilities: ExecutionCapabilities,
): Promise<unknown> {
  if (source.kind === 'parameter') {
    return envelope.payload.parameter;
  }
  const ref = envelope.inputs.find(binding => binding.consumerPort === source.port)?.ref;
  if (source.kind === 'json_input' && ref?.kind === 'json') {
    const text = await capabilities.readBlobUtf8(ref.digest, source.maxBytes ?? defaultJsonBytes);
    return readPath(JSON.parse(text), source.path);
  }
  if (ref?.kind !== 'eval-report') {
    return undefined;
  }
  if (source.kind === 'eval_metric') {
    const metric = readPath(ref.evalReport?.metrics, [source.metric]);
    return typeof metric === 'number' && Number.isFinite(metric) ? metric : undefined;
  }
  if (source.kind === 'eval_hard_gate') {
    const passed = ref.evalReport?.hardGatePassed;
    return typeof passed === 'boolean' ? passed : undefined;
  }
  return undefined;
}

function match(rule: Rule, actual: Scalar): boolean | undefined {
  if (rule.op === 'in' && Array.isArray(rule.value)) {
    if (rule.value.length && !rule.value.some(value => typeof value === typeof actual)) {
      return undefined;
    }
    return rule.value.includes(actual);
  }
  if (typeof rule.value !== typeof actual) {
    return undefined;
  }
  if (rule.op === 'eq') {
    return actual === rule.value;
  }
  if (rule.op === 'neq') {
    return actual !== rule.value;
  }
  if (typeof actual !== 'number' || typeof rule.value !== 'number') {
    return undefined;
  }
  switch (rule.op) {
    case 'gt':
      return actual > rule.value;
    case 'gte':
      return actual >= rule.value;
    case 'lt':
      return actual < rule.value;
    case 'lte':
      return actual <= rule.value;
    default:
      return undefined;
  }
}

function succeeded(outcome: string): PluginExecuteResult {
  return { status: 'succeeded', outcome, outputs: {} };
}

function missing(config: RouterConfig): PluginExecuteResult {
  if (config.onMissing && config.onMissing !== 'fail') {
    return succeeded(config.onMissing.outcome);
  }
  return { status: 'failed', error: 'router_missing_or_invalid_value' };
}

async function execute(
  envelope: CompiledEnvelope,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = envelope.payload as unknown as RouterConfig;
  let actual: unknown;
  try {
    actual = await sourceValue(envelope, config.source, capabilities);
  } catch {
    return missing(config);
  }
  if (!scalar(actual)) {
    return missing(config);
  }
  for (const rule of config.rules) {
    const matched = match(rule, actual);
    if (matched === undefined) {
      return missing(config);
    }
    if (matched) {
      return succeeded(rule.outcome);
    }
  }
  return succeeded(config.defaultOutcome);
}

export const routerPlugin: RunnerPlugin = {
  id: 'builtin:router',
  version: 1,
  validateConfig: (config, context) => validate(config, context.node),
  compile,
  execute,
  dryRun: envelope => ({
    summary: 'Evaluate ordered routing rules in process',
    steps: ['Read frozen source', 'Select first matching rule or default'],
    lateBoundNotes: envelope.lateBoundNotes ?? [],
  }),
};

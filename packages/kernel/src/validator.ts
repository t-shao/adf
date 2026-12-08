import {
  computeBundleDigest,
  computeGraphDigest,
  isPlainObject,
  normalizeJsonValue,
} from './digest.js';
import type {
  BundleValidationDiagnostic,
  BundleValidationResult,
  EdgeDef,
  GraphDef,
  LoopNode,
  NodeDef,
  PortSpec,
  WorkflowBundle,
} from './types.js';
import { compatible, entries, nonempty, own, positive, validAssetRef } from './utils.js';

type Flow = Map<string, { required: boolean; types: PortSpec[] }>;
const uniqueTypes = (types: readonly PortSpec[]): PortSpec[] => [
  ...new Map(types.map(spec => [JSON.stringify([spec.kind, spec.schemaRef]), spec])).values(),
];
const kinds = ['text', 'json', 'file', 'git-ref', 'eval-report'];
const list = (values: readonly string[]) =>
  Array.isArray(values) && values.every(nonempty) && new Set(values).size === values.length;
const has = (sourceRecord: Readonly<Record<string, unknown>>, key: unknown) =>
  nonempty(key) && Object.hasOwn(sourceRecord, key);
const keyMatch = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every(key => right.includes(key));
export function nodeOutcomes(node: NodeDef, workflowBundle: WorkflowBundle): readonly string[] {
  switch (node.kind) {
    case 'exec':
    case 'gate':
      return node.outcomes;
    case 'call':
      return nonempty(node.graphDigest)
        ? Object.keys(own(workflowBundle.graphs, node.graphDigest)?.outcomes ?? {})
        : [];
    case 'loop':
      if (node.selection.kind === 'best_evaluated') {
        return ['target_met', 'completed_with_incumbent', 'no_valid_candidate'];
      }
      try {
        return [...node.stopOutcomes, 'budget_exhausted', 'aborted_exhausted'];
      } catch (error) {
        preserveStructureError(
          error,
          'node.stopOutcomes is not iterable',
          'n.stopOutcomes is not iterable',
        );
      }
  }
}

// Invalid structures historically expose native TypeError messages as diagnostics.
// Keep the two identifier-dependent messages stable across the readability rename.
function preserveStructureError(
  error: unknown,
  renamedMessage: string,
  originalMessage: string,
): never {
  if (error instanceof TypeError && error.message === renamedMessage) {
    throw new TypeError(originalMessage);
  }
  throw error;
}

type DiagnosticReporter = (code: string, message: string, port?: string, edgeId?: string) => void;
type DiagnosticLocation = Pick<BundleValidationDiagnostic, 'graphDigest' | 'nodeId'>;

class InvalidStructure extends Error {
  constructor(
    readonly location: DiagnosticLocation,
    readonly originalError: unknown,
  ) {
    super('Invalid structure');
  }
}

// Keep the diagnostic location immutable across nested validations. A malformed
// value must report the first exception at the same scope as an ordinary diagnostic.
function scoped<T>(location: DiagnosticLocation, validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof InvalidStructure) {
      throw error;
    }
    throw new InvalidStructure(location, error);
  }
}

function reporter(
  diagnostics: BundleValidationDiagnostic[],
  location: DiagnosticLocation,
): DiagnosticReporter {
  return (code, message, port, edgeId) => {
    diagnostics.push({
      code,
      message,
      ...location,
      ...(port !== undefined ? { port } : {}),
      ...(edgeId !== undefined ? { edgeId } : {}),
    });
  };
}

type FlowOrder = { digest: string; graph: GraphDef; order: string[] };

function validatePortSpecs(
  ports: Readonly<Record<string, PortSpec>>,
  reportDiagnostic: DiagnosticReporter,
) {
  if (!isPlainObject(ports)) {
    reportDiagnostic('invalid_structure', 'Expected port map');
    return;
  }
  for (const [port, spec] of entries(ports)) {
    if (
      !nonempty(port) ||
      !isPlainObject(spec) ||
      !kinds.includes(spec.kind) ||
      (spec.schemaRef !== undefined && !nonempty(spec.schemaRef))
    ) {
      reportDiagnostic('invalid_port', 'Invalid port spec', port);
    }
  }
}
function validatePortMap(
  map: Readonly<Record<string, string>>,
  source: Readonly<Record<string, PortSpec>>,
  reportDiagnostic: DiagnosticReporter,
  target?: Readonly<Record<string, PortSpec>>,
) {
  if (!isPlainObject(map)) {
    reportDiagnostic('invalid_mapping', 'Expected mapping');
    return;
  }
  for (const [port, sourcePort] of entries(map)) {
    if (
      !nonempty(port) ||
      !nonempty(sourcePort) ||
      !has(source, sourcePort) ||
      (target && (!has(target, port) || !compatible(source[sourcePort]!, target[port]!)))
    ) {
      reportDiagnostic('invalid_mapping', 'Unknown or incompatible mapped port', port);
    }
  }
}
export function validateBundle(bundle: WorkflowBundle): BundleValidationResult {
  const diagnostics: BundleValidationDiagnostic[] = [];
  const reportDiagnostic = reporter(diagnostics, {});
  const flowOrders: FlowOrder[] = [];
  try {
    validateMappingShapes(bundle, diagnostics);
    if (diagnostics.length) {
      return { valid: false, diagnostics };
    }
    bundle = normalizeJsonValue(bundle);
    if (
      !isPlainObject(bundle) ||
      bundle.irVersion !== 'wf.ir/v1' ||
      !isPlainObject(bundle.graphs)
    ) {
      reportDiagnostic('invalid_bundle', 'Invalid bundle structure or IR version');
      return { valid: false, diagnostics };
    }
    if (bundle.sourceMap !== undefined && !isPlainObject(bundle.sourceMap)) {
      reportDiagnostic('invalid_structure', 'Expected sourceMap object');
    }
    if (bundle.bundleDigest !== computeBundleDigest(bundle)) {
      reportDiagnostic('bundle_digest_mismatch', 'Bundle digest mismatch');
    }
    if (!has(bundle.graphs, bundle.entry)) {
      reportDiagnostic('missing_entry', 'Bundle.entry must be a string identifying a graph');
    }
    for (const [digest, graph] of entries(bundle.graphs)) {
      const order = scoped({ graphDigest: digest }, () =>
        validateGraph(graph, digest, bundle, diagnostics),
      );
      if (order) {
        flowOrders.push({ digest, graph, order });
      }
    }
    for (const digest of Object.keys(bundle.graphs).sort()) {
      validateNesting(bundle, digest, [], diagnostics);
    }
    // Dataflow assumes every referenced graph, port and mapping is well-formed.
    if (diagnostics.length === 0) {
      for (const { digest, graph, order } of flowOrders) {
        scoped({ graphDigest: digest }, () =>
          validateFlow(graph, order, bundle, digest, diagnostics),
        );
      }
    }
  } catch (error) {
    const location = error instanceof InvalidStructure ? error.location : {};
    const cause = error instanceof InvalidStructure ? error.originalError : error;
    reporter(diagnostics, location)(
      'invalid_structure',
      cause instanceof Error ? cause.message : 'Invalid structure',
    );
  }
  return { valid: diagnostics.length === 0, diagnostics };
}

function validateGraph(
  graph: GraphDef,
  digest: string,
  bundle: WorkflowBundle,
  diagnostics: BundleValidationDiagnostic[],
): string[] | undefined {
  const reportDiagnostic = reporter(diagnostics, { graphDigest: digest });
  if (digest !== computeGraphDigest(graph)) {
    reportDiagnostic('graph_digest_mismatch', 'Graph digest mismatch');
  }
  if (
    !isPlainObject(graph) ||
    !nonempty(graph.id) ||
    !positive(graph.version) ||
    !isPlainObject(graph.nodes) ||
    !isPlainObject(graph.outcomes) ||
    !Object.keys(graph.outcomes).length ||
    !Array.isArray(graph.edges) ||
    !isPlainObject(graph.inputs)
  ) {
    reportDiagnostic('invalid_graph', 'Invalid graph structure');
    return undefined;
  }
  validatePortSpecs(graph.inputs, reportDiagnostic);
  for (const [port, spec] of entries(graph.inputs)) {
    if (spec.required !== undefined && typeof spec.required !== 'boolean') {
      reportDiagnostic('invalid_port', 'Invalid required flag', port);
    }
  }
  for (const [outcome, outcomeDefinition] of entries(graph.outcomes)) {
    if (!nonempty(outcome)) {
      reportDiagnostic('invalid_outcome', 'Empty graph outcome');
    }
    validatePortSpecs(outcomeDefinition.outputs, reportDiagnostic);
  }
  if (!has(graph.nodes, graph.entryNodeId)) {
    reportDiagnostic('missing_entry_node', 'Graph.entryNodeId must be a string identifying a node');
  }
  validateEdges(graph, bundle, reportDiagnostic);
  for (const [id, node] of entries(graph.nodes)) {
    const location = { graphDigest: digest, nodeId: id };
    scoped(location, () => validateNode(node, id, graph, bundle, reporter(diagnostics, location)));
  }
  return topologicalOrder(graph, reportDiagnostic);
}

function validateEdges(
  graph: GraphDef,
  bundle: WorkflowBundle,
  reportDiagnostic: DiagnosticReporter,
) {
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    const edgeId = nonempty(edge.id) ? edge.id : undefined;
    if (!edgeId) {
      reportDiagnostic('invalid_edge', 'Edge.id must be a nonempty string');
    } else if (edgeIds.has(edgeId)) {
      reportDiagnostic('duplicate_edge', 'Duplicate edge ID', undefined, edgeId);
    } else {
      edgeIds.add(edgeId);
    }
    const sourceNode = nonempty(edge.from) ? own(graph.nodes, edge.from) : undefined;
    if (
      !sourceNode ||
      !nonempty(edge.outcome) ||
      !nodeOutcomes(sourceNode, bundle).includes(edge.outcome)
    ) {
      reportDiagnostic(
        'invalid_edge',
        'Edge.from and Edge.outcome must be strings identifying an existing source and outcome',
        undefined,
        edgeId,
      );
    }
    if (
      edge.to.kind === 'node'
        ? !has(graph.nodes, edge.to.nodeId)
        : edge.to.kind !== 'graph_outcome' || !has(graph.outcomes, edge.to.outcome)
    ) {
      reportDiagnostic(
        'invalid_edge_target',
        'Edge target ID or outcome must be a string identifying an existing target',
        undefined,
        edgeId,
      );
    }
  }
}

function validateNode(
  node: NodeDef,
  id: string,
  graph: GraphDef,
  bundle: WorkflowBundle,
  reportDiagnostic: DiagnosticReporter,
) {
  if (
    !isPlainObject(node) ||
    !nonempty(id) ||
    !['exec', 'gate', 'call', 'loop'].includes(node.kind) ||
    (node.activationMode !== undefined && !['auto', 'explicit'].includes(node.activationMode))
  ) {
    reportDiagnostic('invalid_node', 'Invalid node');
  }
  if (node.kind === 'exec' || node.kind === 'gate') {
    validateLeafNode(node, reportDiagnostic);
  } else if (node.kind === 'call') {
    validateCallNode(node, bundle, reportDiagnostic);
  } else if (node.kind === 'loop') {
    validateLoopNode(node, bundle, reportDiagnostic);
  }
  for (const outcome of nodeOutcomes(node, bundle)) {
    const count = graph.edges.filter(edge => edge.from === id && edge.outcome === outcome).length;
    if (count !== 1) {
      reportDiagnostic('invalid_outcome_edge', `Expected exactly one edge for ${outcome}`);
    }
  }
}

function validateLeafNode(
  node: Extract<NodeDef, { kind: 'exec' | 'gate' }>,
  reportDiagnostic: DiagnosticReporter,
) {
  validatePortSpecs(node.inputs, reportDiagnostic);
  for (const [port, spec] of entries(node.inputs)) {
    if (
      typeof spec.required !== 'boolean' ||
      (spec.fromPort !== undefined && !nonempty(spec.fromPort))
    ) {
      reportDiagnostic('invalid_input', 'Invalid input spec', port);
    }
    if (
      spec.lineageMatch !== undefined &&
      (!list(spec.lineageMatch) ||
        spec.lineageMatch.some(sourcePort => !has(node.inputs, sourcePort)))
    ) {
      reportDiagnostic('invalid_lineage', 'Invalid lineage reference', port);
    }
    const visit = (sourcePort: string, seen: Set<string>): boolean =>
      !seen.has(sourcePort) &&
      (own(node.inputs, sourcePort)?.lineageMatch ?? []).every(dependencyPort =>
        visit(dependencyPort, new Set([...seen, sourcePort])),
      );
    if (!visit(port, new Set())) {
      reportDiagnostic('lineage_cycle', 'Cyclic lineageMatch', port);
    }
  }
  if (!list(node.outcomes) || !node.outcomes.length) {
    reportDiagnostic('invalid_outcomes', 'Outcomes must be nonempty and unique');
  }
  if (node.kind === 'exec') {
    if (
      !isPlainObject(node.runner) ||
      !nonempty(node.runner.id) ||
      !positive(node.runner.version) ||
      !isPlainObject(node.config) ||
      (node.writeScope !== undefined && !nonempty(node.writeScope))
    ) {
      reportDiagnostic('invalid_exec', 'Invalid runner/config/scope');
    }
    validatePortSpecs(node.outputs, reportDiagnostic);
  } else {
    try {
      if (node.outcomes.some(outcome => outcome !== 'pass' && outcome !== 'reject')) {
        reportDiagnostic('invalid_outcomes', 'Invalid gate outcome');
      }
    } catch (error) {
      preserveStructureError(
        error,
        'node.outcomes.some is not a function',
        'n.outcomes.some is not a function',
      );
    }
    const checklist = node.checklistRef;
    if (checklist !== undefined && !validAssetRef(checklist)) {
      reportDiagnostic('invalid_gate', 'Invalid checklist reference');
    }
    if (
      node.publishApprovedInputs !== undefined &&
      (!list(node.publishApprovedInputs) ||
        node.publishApprovedInputs.some(port => !has(node.inputs, port)))
    ) {
      reportDiagnostic('invalid_gate', 'Unknown approved input port');
    }
    if (node.rejectFeedbackOutput !== undefined) {
      if (!isPlainObject(node.rejectFeedbackOutput) || !nonempty(node.rejectFeedbackOutput.port)) {
        reportDiagnostic('invalid_gate', 'Invalid rejection feedback mapping');
      } else {
        validatePortSpecs(
          { [node.rejectFeedbackOutput.port]: node.rejectFeedbackOutput.spec },
          reportDiagnostic,
        );
      }
    }
  }
}

function validateCallNode(
  node: Extract<NodeDef, { kind: 'call' }>,
  bundle: WorkflowBundle,
  reportDiagnostic: DiagnosticReporter,
) {
  const child = nonempty(node.graphDigest) ? own(bundle.graphs, node.graphDigest) : undefined;
  if (!child) {
    reportDiagnostic('missing_graph', 'Call.graphDigest must be a string identifying a graph');
  } else {
    if (!keyMatch(Object.keys(node.outputMaps), Object.keys(child.outcomes))) {
      reportDiagnostic('invalid_mapping', 'Call outcome maps must cover child outcomes');
    }
    for (const [port, parentPort] of entries(node.inputMap)) {
      if (!has(child.inputs, port) || !nonempty(parentPort)) {
        reportDiagnostic('invalid_mapping', 'Unknown child input', port);
      }
    }
    for (const [port, spec] of entries(child.inputs)) {
      if (spec.required !== false && !has(node.inputMap, port)) {
        reportDiagnostic('missing_input_on_path', 'Missing required child mapping', port);
      }
    }
    for (const [outcome, map] of entries(node.outputMaps)) {
      validatePortMap(map, own(child.outcomes, outcome)?.outputs ?? {}, reportDiagnostic);
    }
  }
}

function validateLoopNode(
  node: LoopNode,
  bundle: WorkflowBundle,
  reportDiagnostic: DiagnosticReporter,
) {
  const child = nonempty(node.bodyGraphDigest)
    ? own(bundle.graphs, node.bodyGraphDigest)
    : undefined;
  if (!child) {
    reportDiagnostic('missing_graph', 'Loop.bodyGraphDigest must be a string identifying a graph');
  } else {
    validateLoop(node, child, reportDiagnostic);
  }
}

function topologicalOrder(
  graph: GraphDef,
  reportDiagnostic: DiagnosticReporter,
): string[] | undefined {
  const degree = new Map(Object.keys(graph.nodes).map(key => [key, 0]));
  for (const edge of graph.edges) {
    if (edge.to.kind === 'node' && degree.has(edge.to.nodeId)) {
      degree.set(edge.to.nodeId, degree.get(edge.to.nodeId)! + 1);
    }
  }
  const queue = [...degree]
    .filter(([, degreeCount]) => degreeCount === 0)
    .map(([key]) => key)
    .sort();
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const edge of graph.edges) {
      if (edge.from === id && edge.to.kind === 'node' && degree.has(edge.to.nodeId)) {
        const degreeCount = degree.get(edge.to.nodeId)! - 1;
        degree.set(edge.to.nodeId, degreeCount);
        if (degreeCount === 0) {
          queue.push(edge.to.nodeId);
        }
      }
    }
  }
  if (order.length !== degree.size) {
    reportDiagnostic('graph_cycle', 'Graph contains a cycle');
  } else {
    return order;
  }

  return undefined;
}

function validateNesting(
  bundle: WorkflowBundle,
  digest: string,
  path: readonly string[],
  diagnostics: BundleValidationDiagnostic[],
): DiagnosticLocation {
  const location = { graphDigest: digest };
  const reportDiagnostic = reporter(diagnostics, location);
  return scoped(location, () => {
    if (path.includes(digest)) {
      reportDiagnostic('recursive_graph', 'Recursive graph reference');
      return location;
    }
    if (path.length > 3) {
      reportDiagnostic('nesting_depth_exceeded', 'Graph nesting exceeds depth 3');
      return location;
    }
    const graph = own(bundle.graphs, digest);
    if (!graph) {
      return location;
    }
    let lastLocation: DiagnosticLocation = location;
    for (const [, node] of entries(graph.nodes)) {
      lastLocation = scoped(lastLocation, () => {
        if (node.kind === 'call' || node.kind === 'loop') {
          const childDigest = node.kind === 'call' ? node.graphDigest : node.bodyGraphDigest;
          if (nonempty(childDigest)) {
            return validateNesting(bundle, childDigest, [...path, digest], diagnostics);
          }
        }
        return lastLocation;
      });
    }
    return lastLocation;
  });
}

/** Check mapping shapes before canonicalization, including non-JSON
 * objects. Read only own data properties, keeping accessors unevaluated. */
function validateMappingShapes(bundle: WorkflowBundle, diagnostics: BundleValidationDiagnostic[]) {
  let location: DiagnosticLocation = {};
  try {
    const data = (object: object, key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      return descriptor && 'value' in descriptor ? descriptor.value : undefined;
    };
    const dataEntries = (object: object) =>
      Object.keys(object)
        .sort()
        .map(key => [key, data(object, key)] as const);

    if (!isPlainObject(bundle)) {
      return;
    }
    const graphs = data(bundle, 'graphs');
    if (!isPlainObject(graphs)) {
      return;
    }
    for (const [digest, graph] of dataEntries(graphs)) {
      if (!isPlainObject(graph)) {
        continue;
      }
      const nodes = data(graph, 'nodes');
      if (!isPlainObject(nodes)) {
        continue;
      }
      location = { ...location, graphDigest: digest };
      for (const [id, node] of dataEntries(nodes)) {
        if (!isPlainObject(node)) {
          continue;
        }
        location = { graphDigest: digest, nodeId: id };
        const reportDiagnostic = reporter(diagnostics, location);
        const kind = data(node, 'kind');
        if (kind === 'call') {
          if (!isPlainObject(data(node, 'inputMap'))) {
            reportDiagnostic('invalid_call_input_map', 'Call.inputMap must be a plain object');
            continue;
          }
          const maps = data(node, 'outputMaps');
          if (!isPlainObject(maps)) {
            reportDiagnostic('invalid_call_output_maps', 'Call.outputMaps must be a plain object');
            continue;
          }
          const invalid = dataEntries(maps).find(([, map]) => !isPlainObject(map));
          if (invalid) {
            reportDiagnostic(
              'invalid_call_output_maps',
              `Call.outputMaps[${invalid[0]}] must be a plain object`,
            );
          }
        } else if (kind === 'loop') {
          if (!isPlainObject(data(node, 'inputMap'))) {
            reportDiagnostic('invalid_loop_input_map', 'Loop.inputMap must be a plain object');
            continue;
          }
          const carries = data(node, 'carry');
          if (!isPlainObject(carries)) {
            reportDiagnostic('invalid_loop_carry', 'Loop.carry must be a plain object');
            continue;
          }
          for (const [port, carry] of dataEntries(carries)) {
            if (!isPlainObject(carry)) {
              reportDiagnostic(
                'invalid_loop_carry',
                `Loop.carry[${port}] must be a plain object`,
                port,
              );
              continue;
            }
            const mapping = data(carry, 'fromBodyOutputPort');
            if (mapping !== undefined && typeof mapping !== 'string' && !isPlainObject(mapping)) {
              reportDiagnostic(
                'invalid_loop_carry',
                `Loop.carry[${port}].fromBodyOutputPort must be a string or plain object`,
                port,
              );
            }
          }
          const selection = data(node, 'selection');
          if (isPlainObject(selection) && data(selection, 'kind') === 'last_or_early_exit') {
            const maps = data(selection, 'outputMaps');
            if (!isPlainObject(maps)) {
              reportDiagnostic(
                'invalid_loop_output_maps',
                'Loop.selection.outputMaps must be a plain object',
              );
              continue;
            }
            const invalid = dataEntries(maps).find(([, map]) => !isPlainObject(map));
            if (invalid) {
              reportDiagnostic(
                'invalid_loop_output_maps',
                `Loop.selection.outputMaps[${invalid[0]}] must be a plain object`,
              );
            }
          }
        }
      }
    }
  } catch (error) {
    throw new InvalidStructure(location, error);
  }
}

function validateLoop(node: LoopNode, body: GraphDef, reportDiagnostic: DiagnosticReporter) {
  if (!isPlainObject(node.budget) || !positive(node.budget.maxIterations)) {
    reportDiagnostic('invalid_loop_budget', 'Loop budget must be positive integer');
  }
  if (
    !Array.isArray(node.continueOutcomes) ||
    !Array.isArray(node.stopOutcomes) ||
    !isPlainObject(node.selection)
  ) {
    reportDiagnostic('invalid_loop', 'Invalid loop structure');
    return;
  }
  const all = [...node.continueOutcomes, ...node.stopOutcomes];
  if (
    !list(all) ||
    !keyMatch(all, Object.keys(body.outcomes)) ||
    all.some(outcome => outcome === 'budget_exhausted' || outcome === 'aborted_exhausted')
  ) {
    reportDiagnostic(
      'invalid_loop_outcomes',
      'Loop exits must partition body outcomes without reserved names',
    );
  }
  validateLoopInputs(node, body, reportDiagnostic);
  const selection = node.selection;
  if (selection.kind === 'best_evaluated') {
    validateBestEvaluated(selection, body, reportDiagnostic);
  } else if (selection.kind === 'last_or_early_exit') {
    validateLastOrEarlyExit(node, selection, body, reportDiagnostic);
  } else {
    reportDiagnostic('invalid_selection', 'Unknown loop selection');
  }
}

function validateLoopInputs(node: LoopNode, body: GraphDef, reportDiagnostic: DiagnosticReporter) {
  const selection = node.selection;
  const injections =
    selection.kind === 'best_evaluated'
      ? [selection.injectIncumbentCandidatePort, selection.injectIncumbentReportPort].filter(
          (port): port is string => port !== undefined,
        )
      : [];
  const targets = [...Object.keys(node.inputMap), ...Object.keys(node.carry), ...injections];
  if (!list(targets)) {
    reportDiagnostic('overlapping_loop_inputs', 'Overlapping loop input targets');
  }
  for (const port of targets) {
    if (!has(body.inputs, port)) {
      reportDiagnostic('invalid_mapping', 'Unknown loop body input', port);
    }
  }
  for (const port of injections) {
    if (own(body.inputs, port)?.required !== false) {
      reportDiagnostic('invalid_loop_input', 'Incumbent injection must be optional', port);
    }
  }
  for (const [port, parent] of entries(node.inputMap)) {
    if (!nonempty(parent)) {
      reportDiagnostic('invalid_mapping', 'Invalid parent input', port);
    }
  }
  if (
    Object.values(node.carry).filter(carrySpec => carrySpec.acceptAbortFeedback === true).length > 1
  ) {
    reportDiagnostic('invalid_loop_carry', 'Multiple abort feedback targets');
  }
  for (const [port, carrySpec] of entries(node.carry)) {
    if (
      carrySpec.initialFromParentPort === undefined &&
      own(body.inputs, port)?.required !== false
    ) {
      reportDiagnostic('invalid_loop_carry', 'Unseeded carry must be optional', port);
    }
    if (
      (carrySpec.initialFromParentPort !== undefined &&
        !nonempty(carrySpec.initialFromParentPort)) ||
      (carrySpec.acceptAbortFeedback !== undefined &&
        typeof carrySpec.acceptAbortFeedback !== 'boolean')
    ) {
      reportDiagnostic('invalid_loop_carry', 'Invalid carry', port);
    }
    if (carrySpec.fromBodyOutputPort !== undefined) {
      if (typeof carrySpec.fromBodyOutputPort === 'string') {
        if (!nonempty(carrySpec.fromBodyOutputPort)) {
          reportDiagnostic('invalid_loop_carry', 'Empty carry output port', port);
        }
      } else {
        for (const [outcome, sourcePort] of entries(carrySpec.fromBodyOutputPort)) {
          if (!node.continueOutcomes.includes(outcome) || !nonempty(sourcePort)) {
            reportDiagnostic('invalid_loop_carry', 'Invalid carry outcome mapping', port);
          }
        }
      }
    }
    for (const outcome of node.continueOutcomes) {
      const outputPort = carryPort(carrySpec.fromBodyOutputPort, outcome);
      if (outputPort !== undefined) {
        const spec = nonempty(outputPort)
          ? own(body.outcomes, outcome)?.outputs[outputPort]
          : undefined;
        if (!spec || !body.inputs[port] || !compatible(spec, body.inputs[port]!)) {
          reportDiagnostic('invalid_loop_carry', 'Invalid carry output mapping', port);
        }
      } else if (body.inputs[port]?.required !== false) {
        reportDiagnostic('missing_input_on_path', 'Missing required carry on continuation', port);
      }
    }
  }
  for (const [port, spec] of entries(body.inputs)) {
    if (
      spec.required !== false &&
      !has(node.inputMap, port) &&
      !node.carry[port]?.initialFromParentPort
    ) {
      reportDiagnostic(
        'missing_input_on_path',
        'Missing required loop input on initial/abort iteration',
        port,
      );
    }
  }
}

function validateBestEvaluated(
  selection: Extract<LoopNode['selection'], { kind: 'best_evaluated' }>,
  body: GraphDef,
  reportDiagnostic: DiagnosticReporter,
) {
  const selectionPorts = [
    selection.candidateBodyPort,
    selection.reportBodyPort,
    selection.bestCandidateParentPort,
    selection.bestReportParentPort,
  ];
  const optionalPorts = [
    selection.baselineCandidateParentPort,
    selection.baselineReportParentPort,
    selection.injectIncumbentCandidatePort,
    selection.injectIncumbentReportPort,
  ];
  if (
    !selectionPorts.every(nonempty) ||
    optionalPorts.some(port => port !== undefined && !nonempty(port))
  ) {
    reportDiagnostic('invalid_selection', 'best_evaluated port names must be nonempty strings');
    return;
  }
  if (
    !nonempty(selection.evalSpecDigest) ||
    !nonempty(selection.objectiveMetric) ||
    selection.bestCandidateParentPort === selection.bestReportParentPort ||
    !['maximize', 'minimize'].includes(selection.direction) ||
    (selection.targetThreshold !== undefined && !Number.isFinite(selection.targetThreshold)) ||
    (selection.baselineCandidateParentPort === undefined) !==
      (selection.baselineReportParentPort === undefined)
  ) {
    reportDiagnostic('invalid_selection', 'Invalid best_evaluated selection');
  }
  for (const [, outcomeDefinition] of entries(body.outcomes)) {
    const candidateSpec = own(outcomeDefinition.outputs, selection.candidateBodyPort);
    const reportSpec = own(outcomeDefinition.outputs, selection.reportBodyPort);
    if (!candidateSpec || reportSpec?.kind !== 'eval-report') {
      reportDiagnostic('invalid_selection', 'Missing candidate or eval-report output');
    }
    if (
      candidateSpec &&
      selection.injectIncumbentCandidatePort &&
      body.inputs[selection.injectIncumbentCandidatePort] &&
      !compatible(candidateSpec, body.inputs[selection.injectIncumbentCandidatePort]!)
    ) {
      reportDiagnostic(
        'invalid_selection',
        'Incompatible candidate injection',
        selection.injectIncumbentCandidatePort,
      );
    }
    if (
      reportSpec &&
      selection.injectIncumbentReportPort &&
      body.inputs[selection.injectIncumbentReportPort] &&
      !compatible(reportSpec, body.inputs[selection.injectIncumbentReportPort]!)
    ) {
      reportDiagnostic(
        'invalid_selection',
        'Incompatible report injection',
        selection.injectIncumbentReportPort,
      );
    }
  }
}

function validateLastOrEarlyExit(
  node: LoopNode,
  selection: Extract<LoopNode['selection'], { kind: 'last_or_early_exit' }>,
  body: GraphDef,
  reportDiagnostic: DiagnosticReporter,
) {
  if (!keyMatch(Object.keys(selection.outputMaps), [...node.stopOutcomes, 'budget_exhausted'])) {
    reportDiagnostic('invalid_selection', 'Missing or extra loop output maps');
    return;
  }
  for (const [outcome, map] of entries(selection.outputMaps)) {
    if (entries(map).some(([port, target]) => !nonempty(port) || !nonempty(target))) {
      reportDiagnostic('invalid_mapping', `Invalid mapped port for ${outcome}`);
      return;
    }
  }
  for (const outcome of node.stopOutcomes) {
    validatePortMap(
      selection.outputMaps[outcome]!,
      body.outcomes[outcome]?.outputs ?? {},
      reportDiagnostic,
    );
  }
  for (const outcome of node.continueOutcomes) {
    validatePortMap(
      selection.outputMaps.budget_exhausted!,
      body.outcomes[outcome]?.outputs ?? {},
      reportDiagnostic,
    );
  }
}

function validateFlow(
  graph: GraphDef,
  order: string[],
  bundle: WorkflowBundle,
  digest: string,
  diagnostics: BundleValidationDiagnostic[],
) {
  const incoming = new Map<string, Flow[]>();
  incoming.set(graph.entryNodeId, [
    new Map(
      entries(graph.inputs).map(([port, spec]) => [
        port,
        { required: spec.required !== false, types: [spec] },
      ]),
    ),
  ]);
  for (const id of order) {
    const location = { graphDigest: digest, nodeId: id };
    const reportDiagnostic = reporter(diagnostics, location);
    const paths = incoming.get(id);
    if (!paths?.length) {
      continue;
    }
    scoped(location, () => {
      const flow = intersectPaths(paths);
      const node = graph.nodes[id]!;
      validateFlowInputs(node, flow, bundle, reportDiagnostic);
      for (const edge of graph.edges.filter(edge => edge.from === id)) {
        routeFlow(graph, edge, transferFlow(node, edge, flow, bundle), incoming, reportDiagnostic);
      }
    });
  }
}

// A port is guaranteed only if present and required on every reachable path;
// possible types are unioned so a single incompatible predecessor cannot be hidden.
function intersectPaths(paths: Flow[]): Flow {
  const flow: Flow = new Map();
  for (const port of new Set(paths.flatMap(flow => [...flow.keys()]))) {
    flow.set(port, {
      required: paths.every(flow => flow.get(port)?.required),
      types: uniqueTypes(paths.flatMap(flow => flow.get(port)?.types ?? [])),
    });
  }

  return flow;
}

function validateFlowInputs(
  node: NodeDef,
  flow: Flow,
  bundle: WorkflowBundle,
  reportDiagnostic: DiagnosticReporter,
) {
  const requirePort = (parent: string, spec: PortSpec, required: boolean, port = parent) => {
    const value = flow.get(parent);
    if (required && !value?.required) {
      reportDiagnostic('missing_input_on_path', `Missing guaranteed input ${parent}`, port);
    }
    if (value?.types.some(actualSpec => !compatible(actualSpec, spec))) {
      reportDiagnostic('incompatible_port_type', `Incompatible possible type of ${parent}`, port);
    }
  };
  if (node.kind === 'exec' || node.kind === 'gate') {
    for (const [port, spec] of entries(node.inputs)) {
      requirePort(spec.fromPort ?? port, spec, spec.required, port);
    }
  } else {
    const childGraph = own(
      bundle.graphs,
      node.kind === 'call' ? node.graphDigest : node.bodyGraphDigest,
    );
    if (childGraph) {
      for (const [port, parent] of entries(node.inputMap)) {
        const spec = own(childGraph.inputs, port);
        if (spec) {
          requirePort(parent, spec, spec.required !== false, port);
        }
      }
      if (node.kind === 'loop') {
        for (const [port, carrySpec] of entries(node.carry)) {
          const spec = own(childGraph.inputs, port);
          if (spec && carrySpec.initialFromParentPort !== undefined) {
            requirePort(carrySpec.initialFromParentPort, spec, spec.required !== false, port);
          }
        }
        const selection = node.selection;
        if (
          selection.kind === 'best_evaluated' &&
          selection.baselineCandidateParentPort !== undefined &&
          selection.baselineReportParentPort !== undefined
        ) {
          for (const outcomeDefinition of Object.values(childGraph.outcomes)) {
            const candidateSpec = own(outcomeDefinition.outputs, selection.candidateBodyPort);
            const reportSpec = own(outcomeDefinition.outputs, selection.reportBodyPort);
            if (candidateSpec) {
              requirePort(selection.baselineCandidateParentPort, candidateSpec, true);
            }
            if (reportSpec) {
              requirePort(selection.baselineReportParentPort, reportSpec, true);
            }
          }
        }
      }
    }
  }
}

function transferFlow(node: NodeDef, edge: EdgeDef, flow: Flow, bundle: WorkflowBundle): Flow {
  const outgoingFlow: Flow = new Map(flow);
  const put = (port: string, types: PortSpec[], required = true) => {
    if (types.length) {
      outgoingFlow.set(port, {
        required: required || !!outgoingFlow.get(port)?.required,
        types: uniqueTypes(required ? types : [...(outgoingFlow.get(port)?.types ?? []), ...types]),
      });
    }
  };
  if (node.kind === 'exec') {
    for (const [port, spec] of entries(node.outputs)) {
      put(port, [spec]);
    }
  } else if (node.kind === 'gate') {
    if (edge.outcome === 'pass') {
      for (const port of node.publishApprovedInputs ?? Object.keys(node.inputs)) {
        const spec = own(node.inputs, port);
        if (spec) {
          const portFlow = flow.get(spec.fromPort ?? port);
          if (portFlow) {
            put(port, portFlow.types, portFlow.required);
          }
        }
      }
    }
    if (edge.outcome === 'reject' && node.rejectFeedbackOutput) {
      put(node.rejectFeedbackOutput.port, [node.rejectFeedbackOutput.spec], false);
    }
  } else if (node.kind === 'call') {
    const childGraph = own(bundle.graphs, node.graphDigest);
    const outcomeDefinition = childGraph && own(childGraph.outcomes, edge.outcome);
    if (outcomeDefinition) {
      for (const [port, sourcePort] of entries(node.outputMaps[edge.outcome]!)) {
        const spec = own(outcomeDefinition.outputs, sourcePort);
        if (spec) {
          put(port, [spec]);
        }
      }
    }
  } else if (node.kind === 'loop') {
    const body = own(bundle.graphs, node.bodyGraphDigest);
    const selection = node.selection;
    if (body && selection.kind === 'best_evaluated' && edge.outcome !== 'no_valid_candidate') {
      put(
        selection.bestCandidateParentPort,
        Object.values(body.outcomes).flatMap(outcomeDefinition =>
          outcomeDefinition.outputs[selection.candidateBodyPort]
            ? [outcomeDefinition.outputs[selection.candidateBodyPort]!]
            : [],
        ),
      );
      put(
        selection.bestReportParentPort,
        Object.values(body.outcomes).flatMap(outcomeDefinition =>
          outcomeDefinition.outputs[selection.reportBodyPort]
            ? [outcomeDefinition.outputs[selection.reportBodyPort]!]
            : [],
        ),
      );
    } else if (
      body &&
      selection.kind === 'last_or_early_exit' &&
      edge.outcome !== 'aborted_exhausted'
    ) {
      const outcomes = edge.outcome === 'budget_exhausted' ? node.continueOutcomes : [edge.outcome];
      for (const [port, sourcePort] of entries(selection.outputMaps[edge.outcome]!)) {
        put(
          port,
          outcomes.flatMap(outcome =>
            body.outcomes[outcome]?.outputs[sourcePort]
              ? [body.outcomes[outcome]!.outputs[sourcePort]!]
              : [],
          ),
        );
      }
    }
  }

  return outgoingFlow;
}

function routeFlow(
  graph: GraphDef,
  edge: EdgeDef,
  outgoingFlow: Flow,
  incoming: Map<string, Flow[]>,
  reportDiagnostic: DiagnosticReporter,
) {
  if (edge.to.kind === 'node') {
    const targetPaths = incoming.get(edge.to.nodeId) ?? [];
    targetPaths.push(outgoingFlow);
    incoming.set(edge.to.nodeId, targetPaths);
  } else {
    const outcomeDefinition = own(graph.outcomes, edge.to.outcome);
    if (outcomeDefinition) {
      for (const [port, spec] of entries(outcomeDefinition.outputs)) {
        const portFlow = outgoingFlow.get(port);
        if (!portFlow?.required) {
          reportDiagnostic(
            'missing_output_on_path',
            'Missing guaranteed graph output',
            port,
            edge.id,
          );
        }
        if (portFlow?.types.some(actualSpec => !compatible(actualSpec, spec))) {
          reportDiagnostic('incompatible_port_type', 'Incompatible graph output', port, edge.id);
        }
      }
    }
  }
}

export function carryPort(
  map: string | Readonly<Record<string, string>> | undefined,
  outcome: string,
): string | undefined {
  return typeof map === 'string' ? map : map && own(map, outcome);
}

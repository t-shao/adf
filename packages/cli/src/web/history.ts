import { randomUUID } from 'node:crypto';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { commonMetrics } from '../analysis/model.js';
import { pairedReadings, type RatioMetric, ratioMetric } from '../analysis/paired.js';
import {
  publicText,
  type RecordedPath,
  recordedPath,
  recordedTrend,
} from '../analysis/recording.js';
import type { TrendSeries } from '../analysis/trend.js';
import type { WorkflowMap } from '../analysis/workflow-map.js';
import { isTemplateKind } from '../templates/registry.js';
import type { Comparison, RunDetail, RunSummary } from './contracts.js';

/** An immutable public recording registered by its authorized host. The
 * private key and matching criteria are never used as paths or sent to a client. */
export interface WorkflowHistory extends RecordedPath {
  key: string;
  workflow: string;
  title: string;
  updated?: string;
  limit?: number;
  note?: string;
  trend?: TrendSeries;
  match?: { source: string; evaluator: string; cohort: string };
  ratioMetric?: RatioMetric;
}

function state(flow: WorkflowMap) {
  if (flow.partial) return 'partial';
  if (flow.failed) return 'failed';
  if (flow.paused) return 'paused';
  return flow.next.length ? 'pending' : 'finished';
}

function snapshot(item: WorkflowHistory, scope: string) {
  const { workflow, note, updated, limit, match } = item;
  if (!/^[a-z][a-z0-9_-]{0,62}$/.test(publicText(workflow)) || isTemplateKind(workflow))
    throw new Error('Expected an external workflow id');
  const id = `h${digest(['workbench/history/v1', workflow, publicText(item.key)]).slice(0, 23)}`;
  const flow = recordedPath(item);
  const trend = item.trend && recordedTrend(item.trend, flow);
  const metric = item.ratioMetric && ratioMetric(item.ratioMetric);
  const identity = match && {
    source: publicText(match.source),
    evaluator: publicText(match.evaluator),
    cohort: publicText(match.cohort),
  };
  const iteration = flow.steps.reduce(
    (last, step) => Math.max(last, step.round ?? 0),
    trend?.points.at(-1)?.round ?? 0,
  );
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit < iteration))
    throw new Error('Invalid history round limit');
  const summary: RunSummary = {
    id,
    workflow,
    title: publicText(item.title),
    phase: 'recorded',
    recording: { state: state(flow), ...(note !== undefined && { note: publicText(note) }) },
    ...(updated !== undefined && { updated: new Date(publicText(updated)).toISOString() }),
    ...(iteration && { iteration }),
    ...(limit && { limit }),
    ...(identity &&
      !flow.partial &&
      !flow.failed && { comparisonGroup: digest([scope, workflow, identity]) }),
  };
  const definition = digest([flow.nodes, flow.edges, flow.annotations ?? {}]);
  return { summary, identity, definition, flow, trend, metric };
}

/** Instance-local. No Workspace binding, receipt store, file or write operation. */
export class RecordedRuns {
  private readonly records = new Map<string, ReturnType<typeof snapshot>>();
  readonly summaries: RunSummary[] = [];

  constructor(histories: readonly WorkflowHistory[]) {
    const scope = randomUUID();
    for (const item of histories) {
      const entry = snapshot(item, scope);
      if (this.records.has(entry.summary.id)) throw new Error('Duplicate history key');
      this.records.set(entry.summary.id, entry);
      this.summaries.push(entry.summary);
    }
  }

  private get(id: string) {
    const entry = this.records.get(id);
    if (!entry) throw new RpcFault('run_not_found');
    return entry;
  }

  read(id: string, history: boolean): RunDetail {
    const { summary, flow, trend } = this.get(id);
    return {
      ...summary,
      outputs: [],
      canCancel: false,
      canResume: false,
      ...(history && { flow }),
      ...(history && trend && { trend }),
    };
  }

  compare(first: string, second: string): Comparison {
    const left = this.get(first);
    const right = this.get(second);
    const sameField = (key: 'source' | 'evaluator' | 'cohort') =>
      left.identity && right.identity ? left.identity[key] === right.identity[key] : null;
    const result: Comparison = {
      left: left.summary,
      right: right.summary,
      same: {
        source: sameField('source'),
        evaluator: sameField('evaluator'),
        cohort: sameField('cohort'),
        definition: left.definition === right.definition,
        memory: null,
        releases: null,
      },
    };
    if (
      !left.summary.comparisonGroup ||
      left.summary.comparisonGroup !== right.summary.comparisonGroup
    )
      return result;
    if (left.metric || right.metric) {
      const paired = left.metric && right.metric && pairedReadings(left.metric, right.metric);
      if (!paired) return result;
      result.paired = paired;
    }
    if (left.trend && right.trend) {
      const series: [TrendSeries, TrendSeries] = [left.trend, right.trend];
      if (commonMetrics(series)?.length) result.trends = series;
    }
    return result;
  }
}

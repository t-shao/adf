import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { RpcFault } from '@adf/protocol';
import { choice, object, string, strings } from '../templates/validation.js';
import { baseView, type Metric, type SavedView, type Scalar, type View } from './model.js';

function path(value: unknown) {
  const key = string(value, 'field');
  if (
    key.length > 128 ||
    !(
      [
        'outcome',
        'title',
        'profile',
        'workflow',
        'phase',
        'score',
        'targetMet',
        'updated',
        'registered',
        'revision',
        'strategy',
        'strategySource',
        'usage.rounds',
      ].includes(key) || /^(?:metadata|metrics)\.[^.]+(?:\.[^.]+)*$/u.test(key)
    )
  )
    throw new Error('Invalid view field');
  return key;
}

function paths(raw: unknown, limit: number) {
  const keys = strings(raw, 'fields').map(path);
  if (keys.length > limit || new Set(keys).size !== keys.length)
    throw new Error('Invalid field count');
  return keys;
}

export function readView(raw: unknown): View {
  try {
    const spec = object(raw, 'view', [
      'version',
      'title',
      'columns',
      'groupBy',
      'compareBy',
      'bestPerTask',
      'filters',
      'sort',
      'chart',
    ]);
    const title = string(spec.title, 'title');
    const columns = paths(spec.columns, 12);
    if (spec.version !== baseView.version || title.length > 72 || !columns.length)
      throw new Error('Invalid view');
    const view: View = {
      version: baseView.version,
      title,
      columns,
      groupBy: paths(spec.groupBy, 6),
    };
    if (spec.bestPerTask !== undefined) {
      if (typeof spec.bestPerTask !== 'boolean' || (spec.bestPerTask && !view.groupBy.length))
        throw new Error('Task summaries require a grouping');
      view.bestPerTask = spec.bestPerTask;
    }
    if (spec.compareBy !== undefined) view.compareBy = path(spec.compareBy);
    if (spec.filters !== undefined) {
      const filters = object(spec.filters, 'filters');
      paths(Object.keys(filters), 10);
      for (const item of Object.values(filters)) {
        if (
          !(
            typeof item === 'boolean' ||
            (typeof item === 'number' && Number.isFinite(item)) ||
            (typeof item === 'string' && item.length <= 256)
          )
        )
          throw new Error('Expected a scalar filter');
      }
      view.filters = filters as Record<string, Scalar>;
    }
    if (spec.sort !== undefined) {
      const sort = object(spec.sort, 'sort', ['field', 'direction']);
      view.sort = {
        field: path(sort.field),
        direction: choice(sort.direction, 'direction', ['asc', 'desc'] as const),
      };
    }
    if (spec.chart !== undefined) {
      const chart = object(spec.chart, 'chart', ['metric', 'type']);
      const metric = path(chart.metric);
      if (!metric.startsWith('metrics.') && metric !== 'score' && metric !== 'usage.rounds')
        throw new Error('Invalid chart metric');
      view.chart = { metric, type: choice(chart.type, 'type', ['bar', 'dot'] as const) };
    }
    return view;
  } catch {
    throw new RpcFault('invalid_params', 'Invalid view definition');
  }
}

export function readMetrics(raw: unknown): Record<string, Metric> {
  const entries = Object.entries(object(raw, 'metrics'));
  if (entries.length > 48) throw new Error('Too many metric labels');
  return Object.fromEntries(
    entries.map(([key, value]) => {
      path(`metrics.${key}`);
      const { label, unit, direction, baseline } = object(value, 'metric', [
        'label',
        'unit',
        'direction',
        'baseline',
      ]);
      const metric: Metric = { label: string(label, 'label') };
      if (unit !== undefined) metric.unit = string(unit, 'unit');
      if (direction !== undefined)
        metric.direction = choice(direction, 'direction', ['maximize', 'minimize'] as const);
      if (baseline !== undefined) metric.baseline = string(baseline, 'baseline');
      if (
        metric.label.length > 60 ||
        (metric.unit?.length ?? 0) > 16 ||
        (metric.baseline?.length ?? 0) > 120
      )
        throw new Error('Invalid metric presentation');
      return [key, metric];
    }),
  );
}

function store(root: string, create = false) {
  const folder = join(root, 'views');
  if (create) mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (existsSync(folder)) {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error('Invalid view storage');
  }
  return folder;
}

function record(view: View, personal: boolean): SavedView {
  return { id: digest([view, personal]).slice(0, 24), personal, view };
}

export function saveView(root: string, raw: unknown, personal = false) {
  const saved = record(readView(raw), personal);
  const folder = store(root, true);
  const target = join(folder, saved.id);
  const temp = join(folder, `.${randomUUID()}`);
  writeFileSync(temp, canonicalJson(saved), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, target);
  return saved;
}

export function listViews(root: string) {
  const folder = store(root);
  const views: SavedView[] = [];
  if (!existsSync(folder)) return views;
  for (const id of readdirSync(folder).sort()) {
    if (!/^[a-f0-9]{24}$/.test(id)) continue;
    try {
      const file = join(folder, id);
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 64 * 1024
      )
        continue;
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      const check = record(readView(saved.view), saved.personal === true);
      if (check.id === id) views.push(check);
    } catch {
      // One malformed view must not hide otherwise valid results.
    }
  }
  return views.sort(
    (left, right) =>
      Number(left.personal) - Number(right.personal) ||
      left.view.title.localeCompare(right.view.title),
  );
}

export function resolveView(root: string, raw: unknown) {
  if (raw === undefined) return baseView;
  if (typeof raw !== 'string') return readView(raw);
  const item = listViews(root).find(saved => saved.id === raw);
  if (!item) throw new RpcFault('invalid_params', 'Unknown view');
  return item.view;
}

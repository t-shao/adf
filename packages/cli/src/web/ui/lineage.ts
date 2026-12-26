import { field, group, inView, type View } from '../../analysis/model.js';
import type { RunSummary } from '../contracts.js';
import { title } from './language.js';

export interface Branch {
  run: RunSummary;
  label: string;
  parent?: RunSummary;
  /** At each fork, is there another child further down the page? */
  lanes: boolean[];
  depth: number;
  number: number;
  sourceNumber?: number;
  children: boolean;
  context: boolean;
}

export interface Family {
  name: string;
  rows: Branch[];
}

export function sourceOf(run: RunSummary) {
  return run.origin?.parent ?? run.rerunOf;
}

export function originLabel(origin: NonNullable<RunSummary['origin']>) {
  return `第 ${origin.round} 轮 · ${origin.mode === 'state' ? '延续状态' : '从方案开始'}`;
}

export function relationLabel(run: RunSummary) {
  return run.origin ? originLabel(run.origin) : run.rerunOf ? '重跑' : undefined;
}

export function runNumbers(runs: RunSummary[]) {
  return new Map([...runs].sort(order).map((run, index) => [run.id, index + 1]));
}

/** A number refers to the same workspace run across views, even when filters hide it. */
export function numberedRun(runs: RunSummary[], text: string) {
  const match = /^#(\d+)$/.exec(text.trim());
  if (!match) return undefined;
  return [...runs].sort(order)[Number(match[1]) - 1]?.id ?? null;
}

function parentIndex(runs: RunSummary[]) {
  const byId = new Map(runs.map(run => [run.id, run]));
  const parents = new Map<RunSummary, RunSummary>();
  for (const run of runs) {
    const source = sourceOf(run);
    const parent = source && byId.get(source);
    if (parent && parent !== run) parents.set(run, parent);
  }
  // A damaged link must neither hide runs nor turn a loop into a plausible history.
  const seen = new Set<RunSummary>();
  for (const run of runs) {
    if (seen.has(run)) continue;
    const path = new Set<RunSummary>();
    let node: RunSummary | undefined = run;
    while (node && !seen.has(node)) {
      seen.add(node);
      path.add(node);
      node = parents.get(node);
    }
    while (node && path.has(node)) {
      const next = parents.get(node);
      parents.delete(node);
      node = next;
    }
  }
  return parents;
}

function identity(run: RunSummary, view: View) {
  return inView(run, view) ? group(run, view.groupBy) : null;
}

function caption(run: RunSummary, view: View, name: string, parent?: RunSummary) {
  const parts = identity(run, view);
  const key = parts?.join(' / ');
  const variant = view.compareBy && field(run, view.compareBy);
  const relation = relationLabel(run);
  if (parent && relation) {
    const sameTask = parts
      ? JSON.stringify(parts) === JSON.stringify(identity(parent, view))
      : title(parent) === title(run);
    const sameVariant = !view.compareBy || variant === field(parent, view.compareBy);
    if (sameTask && sameVariant) return relation;
  }
  const label =
    key === name && variant != null && String(variant).trim()
      ? String(variant)
      : key && key !== name
        ? key
        : title(run);
  return relation ? `${label} · ${relation}` : label;
}

function order(left: RunSummary, right: RunSummary) {
  // A refresh must not renumber an active native run. Recordings are immutable.
  const stamp = (run: RunSummary) => (run.recording ? run.updated : run.registered) ?? '';
  return stamp(left).localeCompare(stamp(right)) || left.id.localeCompare(right.id);
}

/** Group independent roots by the view's declared identity only. A search may keep
 * an ancestor for context but never imports runs from outside the provided scope. */
export function families(
  runs: RunSummary[],
  view: View,
  matches = runs,
  workspace = runs,
): Family[] {
  const parents = parentIndex(runs);
  const matched = new Set(matches.map(run => run.id));
  const included = new Set<RunSummary>();
  for (const run of runs) {
    if (!matched.has(run.id)) continue;
    let current: RunSummary | undefined = run;
    while (current && !included.has(current)) {
      included.add(current);
      current = parents.get(current);
    }
  }
  const children = new Map<RunSummary, RunSummary[]>();
  const groups = new Map<string, { name: string; roots: RunSummary[] }>();
  for (const run of included) {
    const parent = parents.get(run);
    if (parent) {
      const siblings = children.get(parent) ?? [];
      siblings.push(run);
      children.set(parent, siblings);
      continue;
    }
    const key = identity(run, view);
    const id = key ? JSON.stringify([Boolean(run.recording), key]) : run.id;
    const entry = groups.get(id) ?? { name: key?.join(' / ') ?? title(run), roots: [] };
    entry.roots.push(run);
    groups.set(id, entry);
  }
  // Use an explicit stack and bound the amount of indentation per row. A long
  // chain of reruns must not consume the JavaScript stack or the label column.
  const result: Family[] = [];
  const numbers = runNumbers(workspace);
  for (const { name, roots } of groups.values()) {
    const rows: Branch[] = [];
    const stack = roots
      .sort(order)
      .reverse()
      .map(run => ({ run, lanes: [] as boolean[], depth: 0 }));
    while (stack.length) {
      const { run, lanes, depth } = stack.pop()!;
      const parent = parents.get(run);
      const next = children.get(run)?.sort(order) ?? [];
      rows.push({
        run,
        number: numbers.get(run.id)!,
        lanes,
        depth,
        context: !matched.has(run.id),
        children: next.length > 0,
        label: caption(run, view, name, parent),
        ...(parent ? { parent, sourceNumber: numbers.get(parent.id)! } : {}),
      });
      for (let index = next.length - 1; index >= 0; index--) {
        stack.push({
          run: next[index]!,
          depth: depth + 1,
          lanes: lanes.length < 4 ? [...lanes, index < next.length - 1] : lanes,
        });
      }
    }
    result.push({ name, rows });
  }
  return result;
}

import { baseView, type Scalar, type View } from '../../analysis/model.js';
import type { Analysis, Comparison, Dashboard, RunDetail, WorkflowPreview } from '../contracts.js';
import { type client, explain, RequestError } from './client.js';
import { pair } from './compare.js';
import { decode } from './files.js';
import { comparisonAvailable } from './language.js';
import { families } from './lineage.js';
import { type Filter, preferred } from './lists.js';
import { currentView } from './results.js';
import { returnPath, via } from './routes.js';
import type { Page } from './shell.js';

type Reader = Pick<ReturnType<typeof client>, 'dashboard' | 'compare' | 'read' | 'artifact'> &
  Partial<Pick<ReturnType<typeof client>, 'learning' | 'analyze' | 'workflows'>>;
export interface Attachment {
  text: string;
  ready: boolean;
}

export interface Screen {
  data: Dashboard;
  page: Page;
  run?: RunDetail;
  comparison?: Comparison;
  workflows?: WorkflowPreview[];
  preview?: string;
  report?: Analysis;
  learning?: Awaited<ReturnType<NonNullable<Reader['learning']>>>;
  artifact?: Attachment;
  canonical?: string;
  fromResults?: boolean;
  back?: string;
  tree?: boolean;
  focusEntry?: string;
  focusRound?: number;
}

export interface GroupChoice {
  view: View;
  pair: Scalar[];
}

interface Location {
  choice?: GroupChoice | undefined;
  hash: string;
  wide: boolean;
  filter: Filter;
  lastSelection?: string | undefined;
}

async function readAttachment(
  api: Reader,
  id: string,
  digest: string,
  signal: AbortSignal,
): Promise<Attachment> {
  try {
    const blob = await api.artifact(id, digest, signal);
    const text = await decode(blob).catch(() => undefined);
    if (text === undefined)
      return { ready: false, text: '无法预览这份附件，请在本机核对文件内容。' };
    if (!text.trim()) return { ready: false, text: '附件正文为空，请在本机核对后再决定。' };
    return { ready: true, text };
  } catch (error) {
    if (signal.aborted || (error instanceof RequestError && error.status === 403)) throw error;
    return { ready: false, text: explain(error, 'file') };
  }
}

// A running task may have advanced since the list request. Keep detail-only fields out of the queue.
function currentSummary(run: RunDetail) {
  const {
    outputs,
    review,
    canCancel,
    canResume,
    memory,
    releases,
    history,
    executions,
    flow,
    trend,
    guidance,
    explore,
    ...summary
  } = run;
  return summary;
}

export async function readScreen(
  api: Reader,
  signal: AbortSignal,
  location: Location,
): Promise<Screen> {
  const data = await api.dashboard(signal);
  const { hash, wide, filter, lastSelection } = location;
  const [route] = hash.slice(2).split('?back=');
  const back = !data.single ? returnPath(hash, Boolean(data.grants.memory)) : undefined;
  const [path, first, second, third, entry] = route!.split('/');
  if (!data.single && data.grants.memory && path === 'learning' && api.learning) {
    const scope = first && /^[0-9a-f]{64}$/.test(first) ? first : undefined;
    const run = second && /^[0-9a-f]{24}$/.test(second) ? second : undefined;
    const offset = third && /^\d{1,7}$/.test(third) ? Number(third) : 0;
    const learning = await api.learning(
      { ...(scope ? { scope } : {}), ...(run ? { run } : {}), offset },
      signal,
    );
    const view: Screen = { data, page: 'learning', learning };
    if (back && 'scope' in learning && learning.history) view.back = back;
    if ('scope' in learning) {
      // The main navigation and "back to library" must restore the same page and open rows.
      if (!learning.history) {
        const tab =
          learning.releases && (second === 'reviews' || second === 'versions') ? second : 'all';
        const page = tab === 'all' && offset ? `/${offset}` : '';
        view.canonical = `#/learning/${learning.scope.id}/${tab}${page}`;
      } else if (entry && learning.history.entries.some(row => row.id === entry)) {
        view.focusEntry = entry;
      }
    }
    return view;
  }
  if (
    !data.single &&
    ((path === 'results' && !first) ||
      path === 'relations' ||
      (!path && (data.views?.length || data.runs.some(run => run.metadata))))
  ) {
    if (!data.runs.length) return { data, page: 'firstRun' };
    return path === 'relations'
      ? { data, page: 'results', tree: true, canonical: '#/relations' }
      : { data, page: 'results', canonical: '#/results' };
  }
  if (!data.single && path === 'performance' && api.analyze) {
    const active = currentView(data);
    const choice = location.choice;
    const selected =
      choice && JSON.stringify(choice.view) === JSON.stringify(active) ? choice.pair : undefined;
    const previous = back === 'relations' ? 'relations' : 'results';
    const view: Screen = {
      data,
      page: 'performance',
      back: previous,
      canonical: via('#/performance', previous),
    };
    try {
      view.report = await api.analyze(active, selected, signal);
    } catch (error) {
      if (!(error instanceof RequestError && error.status === 400)) throw error;
    }
    return view;
  }
  if (!data.single && path === 'workflows' && api.workflows) {
    const workflows = await api.workflows(signal);
    const preset = data.presets.find(item => item.revision && item.revision === first);
    const id =
      workflows.find(item => item.id === (preset?.workflow ?? first))?.id ?? workflows[0]?.id;
    const preview = preset?.revision ?? id;
    return {
      data,
      page: 'workflows',
      workflows,
      ...(preview && { preview, canonical: `#/workflows/${preview}` }),
    };
  }
  if (!data.single && path === 'presets') return { data, page: 'presets' };
  if (!data.single && path === 'compare') {
    const view: Screen = { data, page: 'compare', ...(back ? { back } : {}) };
    const selection = pair(data.runs, first, second);
    if (!selection) return view;
    const { left, right } = selection;
    try {
      view.comparison = await api.compare(left, right, signal);
      view.canonical = via(`#/compare/${right}/${left}`, back);
    } catch (error) {
      if (!(error instanceof RequestError && error.status === 404)) throw error;
    }
    return view;
  }
  const fromResults = !data.single && path === 'results';
  const current = data.single ? 'current' : path === 'run' || fromResults ? first : undefined;
  const summary = current
    ? data.runs.find(item => item.id === current)
    : wide && (!path || path === 'overview')
      ? preferred(data.runs, filter, lastSelection)
      : undefined;
  if (!current && !summary) return { data, page: data.runs.length ? 'overview' : 'firstRun' };
  const view: Screen = { data, page: 'run', fromResults };
  if (back) view.back = back;
  if (!summary) return view;
  const base = `#/${fromResults ? 'results' : 'run'}/${summary.id}`;
  if (!data.single) view.canonical = via(base, back);
  if (summary.phase === 'starting' || summary.phase === 'unavailable') {
    view.run = { ...summary, canCancel: false, canResume: false, outputs: [] };
    return view;
  }
  let run: RunDetail;
  try {
    run = await api.read(summary.id, true, signal);
  } catch (error) {
    if (error instanceof RequestError && error.status === 404) return view;
    throw error;
  }
  view.data = {
    ...data,
    runs: data.runs.map(row => (row === summary ? currentSummary(run) : row)),
  };
  if (
    !data.single &&
    second === 'round' &&
    run.history?.rounds?.some(item => String(item.round) === third)
  ) {
    view.focusRound = Number(third);
    view.canonical = via(`${base}/round/${third}`, back);
  }
  // When another client releases the writer between requests, wait for a consistent refresh.
  const writable = data.access === 'write';
  view.run = {
    ...run,
    canCancel: writable && data.grants.cancel && run.canCancel,
    canResume: writable && data.grants.resume && run.canResume,
  };
  if (!writable || !data.grants.decide) delete view.run.review;
  if (!writable || !data.grants.explore) delete view.run.explore;
  const review = view.run.review;
  if (review && 'artifact' in review && review.artifact)
    view.artifact = await readAttachment(api, run.id, review.artifact, signal);
  return view;
}

/** Refresh the list and detail independently. New activity elsewhere must not interrupt a review. */
export function screenKeys(view: Screen, developer: boolean, activeView: View = baseView) {
  const { data, page, run, comparison, artifact } = view;
  const { runs, ...settings } = data;
  const rows = JSON.stringify([runs, run?.id, settings]);
  const canCompare = comparisonAvailable(runs);
  const includesRows = ['compare', 'performance', 'results', 'learning'].includes(page);
  const family =
    run && !data.single
      ? families(runs, activeView).find(group => group.rows.some(row => row.run.id === run.id))
      : undefined;
  return {
    family,
    frame: JSON.stringify([
      page,
      (page === 'learning' || page === 'workflows' || (!developer && canCompare)) && view.canonical,
      view.fromResults,
      view.fromResults && run?.id,
      view.fromResults && view.focusRound,
      view.back,
      view.tree,
      developer,
      data.single,
      data.access,
      data.grants,
      data.presets.length > 0,
      canCompare,
    ]),
    rows,
    content:
      JSON.stringify([
        run,
        comparison,
        view.workflows,
        view.preview,
        view.report,
        view.learning,
        family,
        artifact,
        settings,
        runs.length > 1,
      ]) + (includesRows ? rows : ''),
  };
}

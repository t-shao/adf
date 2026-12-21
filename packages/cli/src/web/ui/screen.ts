import type { Comparison, Dashboard, RunDetail } from '../contracts.js';
import { type client, explain, RequestError } from './client.js';
import { pair } from './compare.js';
import { decode } from './files.js';
import { type Filter, preferred } from './lists.js';
import type { Page } from './shell.js';

type Reader = Pick<ReturnType<typeof client>, 'dashboard' | 'compare' | 'read' | 'artifact'> &
  Partial<Pick<ReturnType<typeof client>, 'learning'>>;
export interface Diagnosis {
  text: string;
  ready: boolean;
}

export interface Screen {
  data: Dashboard;
  page: Page;
  run?: RunDetail;
  comparison?: Comparison;
  learning?: Awaited<ReturnType<NonNullable<Reader['learning']>>>;
  diagnosis?: Diagnosis;
  canonical?: string;
}

interface Location {
  hash: string;
  wide: boolean;
  filter: Filter;
  lastSelection?: string | undefined;
}

async function readDiagnosis(
  api: Reader,
  id: string,
  digest: string,
  signal: AbortSignal,
): Promise<Diagnosis> {
  try {
    const blob = await api.artifact(id, digest, signal);
    const text = await decode(blob).catch(() => undefined);
    if (text === undefined)
      return { ready: false, text: '无法预览这份诊断，请在本机核对文件内容。' };
    if (!text.trim()) return { ready: false, text: '诊断正文为空，请在本机核对后再决定。' };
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
  const [path, first, second, third] = hash.slice(2).split('/');
  if (!data.single && data.grants.memory && path === 'learning' && api.learning) {
    const scope = first && /^[0-9a-f]{64}$/.test(first) ? first : undefined;
    const run = second && /^[0-9a-f]{24}$/.test(second) ? second : undefined;
    const offset = third && /^\d{1,7}$/.test(third) ? Number(third) : 0;
    const learning = await api.learning(
      { ...(scope ? { scope } : {}), ...(run ? { run } : {}), offset },
      signal,
    );
    return { data, page: 'learning', learning };
  }
  if (
    !data.single &&
    (path === 'results' || (!path && (data.views?.length || data.runs.some(run => run.metadata))))
  ) {
    return { data, page: 'results' };
  }
  if (!data.single && path === 'presets') return { data, page: 'presets' };
  if (!data.single && path === 'compare') {
    const view: Screen = { data, page: 'compare' };
    const selection = pair(data.runs, first, second);
    if (!selection) return view;
    const { left, right } = selection;
    try {
      view.comparison = await api.compare(left, right, signal);
      view.canonical = `#/compare/${right}/${left}`;
    } catch (error) {
      if (!(error instanceof RequestError && error.status === 404)) throw error;
    }
    return view;
  }
  const current = data.single ? 'current' : path === 'run' ? first : undefined;
  const summary = current
    ? data.runs.find(item => item.id === current)
    : wide && (!path || path === 'overview')
      ? preferred(data.runs, filter, lastSelection)
      : undefined;
  if (!current && !summary) return { data, page: data.runs.length ? 'overview' : 'firstRun' };
  const view: Screen = { data, page: 'run' };
  if (!summary) return view;
  if (!data.single) view.canonical = `#/run/${summary.id}`;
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
  // When another client releases the writer between requests, wait for a consistent refresh.
  const writable = data.access === 'write';
  view.run = {
    ...run,
    canCancel: writable && data.grants.cancel && run.canCancel,
    canResume: writable && data.grants.resume && run.canResume,
  };
  if (!writable || !data.grants.decide) delete view.run.review;
  const review = view.run.review;
  if (review && 'diagnosis' in review)
    view.diagnosis = await readDiagnosis(api, run.id, review.diagnosis, signal);
  return view;
}

/** Refresh the list and detail independently. New activity elsewhere must not interrupt a review. */
export function screenKeys(view: Screen, developer: boolean) {
  const { data, page, run, comparison, diagnosis } = view;
  const { runs, ...settings } = data;
  return {
    frame: JSON.stringify([page, developer, data.single, data.access, data.grants]),
    rows: JSON.stringify([runs, run?.id, settings]),
    content: JSON.stringify([
      run,
      comparison,
      view.learning,
      diagnosis,
      settings,
      page === 'compare' || page === 'results' || page === 'learning'
        ? runs
        : [
            runs.length > 1,
            run &&
              runs.filter(item => item.origin?.parent === run.id || item.id === run.origin?.parent),
          ],
    ]),
  };
}

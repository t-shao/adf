import type { SavedView, Scalar, View } from '../../analysis/model.js';
import type {
  Analysis,
  Approval,
  AssetDetails,
  Comparison,
  Dashboard,
  DashboardUpdate,
  Exploration,
  FeedbackChange,
  Learning,
  LearningQuery,
  Preset,
  RunDetail,
  WorkflowPreview,
} from '../contracts.js';

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly reason?: string,
  ) {
    super(reason);
  }
}

/** Storage may be blocked. URL credentials still work for the lifetime of this page. */
function setting(store: 'localStorage' | 'sessionStorage', name: string, value?: string | null) {
  try {
    const storage = window[store];
    if (value === null) storage.removeItem(name);
    else if (value !== undefined) storage.setItem(name, value);
    else return storage.getItem(name);
  } catch {
    // Keep the in-memory session and view when storage is unavailable.
  }
}

export function developerMode(enabled?: boolean) {
  const mode = enabled === undefined ? undefined : enabled ? 'dev' : 'daily';
  return setting('localStorage', 'adf-view', mode) === 'dev';
}

export function endSession() {
  setting('sessionStorage', 'adfInspectorToken', null);
}

export function startSession() {
  const entry = new URLSearchParams(location.hash.slice(1));
  const token = entry.get('token');
  if (token) {
    const choice = entry.get('page');
    const allowed =
      choice &&
      /^(?:learning|relations|run\/[0-9a-fh][0-9a-f]{23}|compare(?:\/[0-9a-fh][0-9a-f]{23}){2})$/.test(
        choice,
      );
    const page = allowed ? `#/${choice}` : '';
    history.replaceState(null, '', location.pathname + page);
    setting('sessionStorage', 'adfInspectorToken', token);
    return token;
  }
  return setting('sessionStorage', 'adfInspectorToken');
}

export function client(token: string) {
  let previous: { revision: string; runs: Dashboard['runs'] } | undefined;
  async function request(path: string, body?: object, signal?: AbortSignal, revision?: string) {
    // Bound reads, never auto-retry a write whose outcome is unknown.
    if (!body && AbortSignal.any) {
      const timeout = AbortSignal.timeout(15000);
      signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    }
    const response = await fetch(`/api/workspace${path}`, {
      headers: {
        'x-adf-session-token': token,
        ...(revision && { 'x-adf-dashboard': revision }),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw new RequestError(response.status, error?.error);
    }
    return response;
  }
  const get = async <T>(path: string, signal: AbortSignal): Promise<T> =>
    (await request(path, undefined, signal)).json();
  // These writes refresh from the next snapshot. Finish reading the acknowledgement
  // instead of leaving an unread response pending in the browser.
  async function acknowledge(path: string, body: object) {
    const response = await request(path, body);
    await response.text();
  }
  return {
    learning: async (query: LearningQuery, signal: AbortSignal): Promise<Learning> =>
      (await request('/learning', query, signal)).json(),
    change: async (scope: string, id: string): Promise<AssetDetails> =>
      (await request('/rsi/change', { scope, id })).json(),
    validate: (scope: string, id: string) => acknowledge('/rsi/validate', { scope, id }),
    decide: (approval: Approval) => acknowledge('/rsi/decide', approval),
    feedback: (change: FeedbackChange) => acknowledge('/feedback', change),
    analyze: async (view: View, pair?: Scalar[], signal?: AbortSignal): Promise<Analysis> =>
      (await request('/analysis', { view, pair }, signal)).json(),
    saveView: async (view: View): Promise<SavedView> => (await request('/views', { view })).json(),
    async dashboard(signal: AbortSignal): Promise<Dashboard> {
      // Keep the base paired with its request, even if another refresh finishes first.
      const base = previous;
      const response = await request('', undefined, signal, base?.revision ?? 'initial');
      const data: DashboardUpdate = await response.json();
      const revision = response.headers.get('x-adf-dashboard');
      const runs =
        data.runs?.map(row => {
          if (typeof row !== 'number') return row;
          const run = base?.runs[row];
          if (!run) throw new Error('Unknown dashboard row');
          return run;
        }) ?? base?.runs;
      if (!runs) throw new Error('Missing dashboard base');
      if (!signal.aborted) previous = revision ? { revision, runs } : undefined;
      return { ...data, runs };
    },
    workflows: (signal: AbortSignal) => get<WorkflowPreview[]>('/workflows', signal),
    read: (id: string, history: boolean, signal: AbortSignal) =>
      get<RunDetail>(`/runs/${id}${history ? '/history' : ''}`, signal),
    compare: (left: string, right: string, signal: AbortSignal) =>
      get<Comparison>(`/runs/${left}/compare/${right}`, signal),
    start: async (preset: Preset, rerunOf?: string): Promise<{ id: string }> =>
      (
        await request('/runs', {
          profile: preset.name,
          revision: preset.revision,
          ...(rerunOf ? { rerunOf } : {}),
          key: crypto.randomUUID(),
        })
      ).json(),
    explore: async (id: string, input: Exploration): Promise<{ id: string } | { queued: true }> =>
      (await request(`/runs/${id}/explore`, input)).json(),
    suggest: (id: string, text: string, role: string, key: string) =>
      acknowledge(`/runs/${id}/suggest`, { role, text, key }),
    action: (
      id: string,
      operation: 'cancel' | 'resume' | 'decide',
      input?: { approval: string; decision: 'approve' | 'reject' },
    ) =>
      acknowledge(`/runs/${id}/${operation}`, input ? { ...input, key: crypto.randomUUID() } : {}),
    artifact: async (id: string, sha: string, signal?: AbortSignal) =>
      (await request(`/runs/${id}/artifact/${sha}`, undefined, signal)).blob(),
  };
}

export function explain(error: unknown, operation: 'read' | 'write' | 'file') {
  if (error instanceof RequestError) {
    if (error.status === 403) return '会话已失效。请从本机终端重新打开工作台链接。';
    if (error.status === 413) return '此文件超过 1 MB，请从本机运行目录获取。';
    if (error.reason === 'busy') return '本机已有执行请求。请先刷新，核对最新记录。';
    if (error.reason === 'stale') return '内容已更新，请核对最新记录后再操作。';
    if (error.status === 404)
      return operation === 'file'
        ? '文件已不可用，请刷新任务后重试。'
        : '找不到这次运行，请返回任务列表。';
    if (error.status === 405) return '当前工作台没有这项操作的权限。';
    if (error.status === 409 && operation === 'read')
      return '暂时无法核对这次运行的记录，请刷新重试。';
  }
  if (operation === 'write') return '尚未确认操作结果。请先查看最新记录，避免重复提交。';
  if (operation === 'file') return '文件暂时无法读取，请稍后重试。';
  return '暂时无法连接本机服务，请确认服务仍在运行。';
}

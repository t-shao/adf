// Back links are local, typed workbench paths. Limit nesting when a user follows
// a source from its memory history and then opens another comparison.
const runPath = /^(?:run|results)\/[a-z0-9-]{1,64}(?:\/round\/\d{1,9})?$/i;
const learningPath = /^learning(?:\/[a-z0-9-]{1,64}){0,4}$/i;
const comparePath = /^compare\/[a-z0-9-]{1,64}\/[a-z0-9-]{1,64}$/i;

export function returnPath(hash: string, memory = true) {
  const [, ...parts] = hash.split('?back=', 7);
  if (
    !parts.length ||
    parts.some(
      part =>
        !(
          part === 'performance' ||
          part === 'relations' ||
          part === 'results' ||
          part === 'overview' ||
          part === 'presets' ||
          /^workflows(?:\/[a-z0-9_-]{1,64})?$/i.test(part) ||
          runPath.test(part) ||
          comparePath.test(part) ||
          (memory && learningPath.test(part))
        ),
    )
  )
    return;
  return parts.join('?back=');
}

export function via(path: string, back?: string) {
  return back ? `${path}?back=${back}` : path;
}

export function fromHere(path: string) {
  const current = location.hash.slice(2);
  return via(path, current.split('?back=', 6).join('?back='));
}

export function isLibrary(path?: string) {
  return Boolean(path && /^learning\/[a-f0-9]{64}\/all(?:\/\d+)?$/.test(path));
}

export function backLabel(path: string) {
  if (isLibrary(path)) return '返回经验库';
  if (path.startsWith('performance')) return '返回自主表现';
  if (path === 'relations') return '返回关系图';
  if (path === 'results') return '返回任务成果';
  if (path === 'overview') return '返回运行列表';
  if (path.startsWith('workflows')) return '返回工作流';
  if (path === 'presets') return '返回任务预设';
  if (path.startsWith('learning')) return '返回经验与改进';
  if (path.startsWith('compare/')) return '返回运行对比';
  return path.startsWith('results/') ? '返回成果详情' : '返回运行详情';
}

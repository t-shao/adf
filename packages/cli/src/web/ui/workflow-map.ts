import type { WorkflowBindings } from '../../analysis/workflow-bindings.js';
import type { WorkflowDefinition, WorkflowMap } from '../../analysis/workflow-map.js';
import { nodeInfo } from '../../templates/presentation.js';
import { button, el, iconButton } from './elements.js';
import { save } from './files.js';
import { interval, selector } from './measurements.js';
import { nodeDetails, nodeTable } from './workflow-details.js';
import { diagram, pendingState } from './workflow-graph.js';
import type { MapContext } from './workflow-node.js';
import { edgeKey, mermaid, previewFocus } from './workflow-path.js';

const results = {
  passed: '通过',
  failed: '未通过',
  declined: '已拒绝',
  approved: '已确认',
  aborted: '已中止',
  invalid: '无效',
  completed: '已执行',
};

function latestVisit(
  flow: WorkflowMap,
  id: string,
  cursor: number,
  move: (position: number) => void,
) {
  const index = flow.steps.slice(0, cursor).findLastIndex(step => step.nodes.includes(id));
  const step = flow.steps[index];
  const pending = cursor === flow.steps.length && flow.next.includes(id);
  if (pending) return el('span', 'warning wf-latest', pendingState(flow));
  if (!step || id === '__start__') return;
  const positions: [string, string][] = [];
  for (const [stepIndex, record] of flow.steps.entries()) {
    if (!record.nodes.includes(id)) continue;
    const round = record.round ? ` · 第 ${record.round} 轮` : '';
    positions.push([String(stepIndex + 1), `第 ${positions.length + 1} 次${round}`]);
  }
  const picker = selector('选择节点执行记录', positions);
  picker.value = String(index + 1);
  picker.onchange = () => {
    const parent = picker.closest('.wf-inspector');
    move(Number(picker.value));
    parent?.querySelector<HTMLSelectElement>('.wf-latest select')?.focus({ preventScroll: true });
  };
  const label = [
    positions.length < 2 && step.round && `第 ${step.round} 轮`,
    step.result && results[step.result],
    step.nodes.length > 1 && `并行 ${step.nodes.length} 个任务`,
    step.intervalMs !== undefined && `间隔 ${interval(step.intervalMs)}`,
    step.reviewed && '含审批等待',
  ]
    .filter(Boolean)
    .join(' · ');
  const visit = el('span', 'muted', label);
  visit.title = '相邻检查点的时间差，可能包含排队、审批和恢复等待';
  return el(
    'div',
    'inline wf-latest',
    positions.length > 1 && picker,
    visit,
    index + 1 !== cursor && button('定位最近一次', () => move(index + 1), 'text-link'),
  );
}

function playback(first: number, last: number, move: (cursor: number) => void) {
  const range = el('input', 'grow');
  range.type = 'range';
  range.min = String(first);
  range.max = String(last);
  range.setAttribute('aria-label', '回看执行步骤');
  range.oninput = () => move(range.valueAsNumber);
  const hint = el('span', 'wf-step-caption');
  const back = iconButton('上一步', 'back', () => move(range.valueAsNumber - 1));
  const next = iconButton('下一步', 'arrow', () => move(range.valueAsNumber + 1));
  const latest = button('最新', () => move(last), 'plain');
  const panel = el('div', 'inline wf-playback', back, hint, next, range, latest);
  function update(cursor: number, title: string, round?: number) {
    range.value = String(cursor);
    const step = cursor > first ? `第 ${cursor - first} / ${last - first} 步` : '开始';
    hint.textContent = [step, cursor > first && title, round && `第 ${round} 轮`]
      .filter(Boolean)
      .join(' · ');
    range.setAttribute('aria-valuetext', hint.textContent);
    back.disabled = cursor <= first;
    latest.disabled = next.disabled = cursor >= last;
    range.disabled = last <= first;
  }
  return { panel, update };
}

function downloadDiagram(workflow: string, definition: WorkflowDefinition) {
  return button(
    '下载 Mermaid',
    () => {
      const name = workflow.replace(/[^a-z0-9-]/gi, '-');
      save(new Blob([mermaid(definition)], { type: 'text/plain;charset=utf-8' }), `${name}.mmd`);
    },
    'plain',
    'download',
  );
}

function flowLegend({ definition, trace: flow }: MapContext) {
  const legend = el(
    'div',
    'inline wf-legend',
    el('span', flow ? 'wf-key wf-series-0' : 'wf-direct', flow ? '已执行' : '直接连接'),
    el('span', flow ? 'wf-idle' : 'wf-conditional', flow ? '未执行' : '条件分支'),
    flow && flow.next.length > 0 && el('span', 'wf-future', pendingState(flow)),
    definition.edges.some(edge => edge.conditional) &&
      el('span', 'wf-decision-key', el('b', '', '2'), '条件出口数'),
  );
  legend.setAttribute('aria-label', '图例');
  legend.setAttribute('role', 'group');
  return legend;
}

export function flowPanel(
  workflow: string,
  definition: WorkflowDefinition | WorkflowMap,
  preset?: WorkflowBindings,
) {
  const flow = 'steps' in definition ? definition : undefined;
  const bindings = flow?.bindings ?? preset;
  const context: MapContext = {
    workflow,
    definition,
    ...(flow && { trace: flow }),
    ...(bindings && { bindings }),
  };
  const mode = selector('流程图显示', [
    ['path', flow ? '执行路径' : '聚焦节点'],
    ['all', '全部分支'],
  ]);
  const download = downloadDiagram(workflow, definition);
  const listing = button('', () => showList(Boolean(table.hidden)), 'plain', 'layouts');
  const listLabel = el('span', '', '节点清单');
  listing.append(listLabel);
  listing.setAttribute('aria-pressed', 'false');
  const filters = el('div', 'inline wf-controls', mode, listing, download);
  const last = flow?.steps.length ?? 0;
  const first = flow?.steps[0]?.nodes[0] === '__start__' ? 1 : 0;
  const controls = flow && playback(first, last, move);
  const info = el('section', 'wf-inspector');
  info.setAttribute('aria-label', '节点详情');
  info.setAttribute('aria-live', 'polite');
  const legend = flowLegend(context);
  const stats = `LangGraph · ${definition.nodes.length} 个节点 · ${definition.edges.length} 条连接`;
  download.title = stats;
  mode.title = flow ? '切换本次执行路径与全部分支' : '聚焦节点保留相邻连接，展开选中节点的全部出口';
  let cursor = last;
  let focus = '';
  let expanded = false;
  const { frame, update } = diagram(context, selectFromGraph);
  frame.setAttribute('aria-description', stats);
  info.tabIndex = -1;
  const table = nodeTable(context, id => {
    showList(false);
    follow(id);
  });
  table.hidden = true;
  const panel = el(
    'div',
    flow ? 'wf-flow' : 'wf-flow wf-definition',
    legend,
    flow?.partial && el('p', 'warning wf-partial', '历史不完整，仅显示可追溯的步骤'),
    frame,
    controls?.panel,
    info,
    table,
  );
  function showList(visible: boolean) {
    listing.setAttribute('aria-pressed', String(visible));
    listLabel.textContent = visible ? '返回流程图' : '节点清单';
    table.hidden = !visible;
    for (const element of [legend, frame, info, mode]) element.hidden = visible;
    if (controls) controls.panel.hidden = visible;
  }
  function follow(id: string) {
    select(id);
    info.focus({ preventScroll: true });
    info.scrollIntoView({ block: 'nearest' });
  }
  function selectFromGraph(id: string) {
    select(id);
    // Keep the graph in place unless the selected summary would be off screen.
    const summary = info.querySelector('.wf-node-heading');
    if (summary && summary.getBoundingClientRect().bottom > window.innerHeight) {
      info.scrollIntoView({ block: 'nearest' });
    }
  }
  function select(id: string) {
    focus = id;
    expanded = info.querySelector<HTMLDetailsElement>('.wf-technical')?.open ?? expanded;
    const counts = update(cursor, focus, mode.value === 'all');
    const latest = flow && latestVisit(flow, id, cursor, move);
    info.replaceChildren(
      nodeDetails(
        context,
        id,
        cursor,
        follow,
        edge => counts.edges.get(edgeKey(edge.source, edge.target)) ?? 0,
        latest,
      ),
    );
    const fields = info.querySelector<HTMLDetailsElement>('.wf-technical');
    if (fields && expanded) fields.open = true;
  }
  function move(position: number, selected?: string) {
    cursor = Math.min(last, Math.max(first, position));
    const step = flow?.steps[cursor - 1];
    const pending = cursor === last && flow?.next[0];
    const id =
      selected ||
      pending ||
      step?.nodes[0] ||
      (flow ? '__start__' : previewFocus(definition)) ||
      '__start__';
    controls?.update(cursor, nodeInfo(workflow, step?.nodes[0] ?? id).label, step?.round);
    select(id);
  }
  mode.onchange = () => update(cursor, focus, mode.value === 'all');
  move(last);
  return {
    panel,
    filters,
    locate(round: number, stage?: string) {
      const index =
        flow?.steps.findLastIndex(
          step => step.round === round && (!stage || step.nodes.includes(stage)),
        ) ?? -1;
      if (index >= 0) {
        showList(false);
        move(index + 1, stage);
      }
    },
  };
}

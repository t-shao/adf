import type { WorkflowPort } from '../../analysis/workflow-bindings.js';
import type { WorkflowEdge } from '../../analysis/workflow-map.js';
import { nodeBudget, nodeInfo } from '../../templates/presentation.js';
import { button, el, fold, icon } from './elements.js';
import { describeNode, inactiveRoute, type MapContext, routeInfo } from './workflow-node.js';

import { recentDestination } from './workflow-path.js';

type NodeView = ReturnType<typeof describeNode>;
type Select = (id: string) => void;

const kindNames: Record<string, string> = {
  file: '文件',
  text: '文本',
  state: '状态',
  json: 'JSON',
  'eval-report': '评测报告',
};
function portChips(ports: WorkflowPort[]) {
  const list = el('div', 'wf-port-list');
  for (const port of ports) {
    const chip = el(
      'span',
      'wf-port',
      el('code', '', port.name),
      el(
        'small',
        'muted',
        [
          Object.hasOwn(kindNames, port.kind) ? kindNames[port.kind] : port.kind,
          port.optional && '可选',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    list.append(chip);
  }
  return list;
}

function portSummary(node: NodeView) {
  const worker = node.step?.kind === 'worker';
  function column(
    title: string,
    ports: WorkflowPort[],
    names: readonly string[] | undefined,
    channel: string,
  ) {
    const body = el('div');
    if (worker) {
      body.append(
        el(
          'div',
          'wf-worker-ports',
          el('span', 'muted', title),
          ports.length ? portChips(ports) : el('span', 'muted', '未声明'),
        ),
      );
    }
    if (names?.length) {
      body.append(
        el(
          'div',
          'wf-state-fields',
          el('span', 'muted', channel),
          el('code', '', names.join(' · ')),
        ),
      );
    }
    return body;
  }
  const receives = node.step?.kind === 'parallel' ? '任务参数' : '读取状态';
  return el(
    'div',
    'wf-ports',
    column('输入端口', node.inputs, node.step?.reads, receives),
    column('输出端口', node.outputs, node.step?.writes, '可更新状态'),
  );
}

function groupDetail(context: MapContext, id: string, cursor: number) {
  const { definition, trace, workflow } = context;
  const active = definition.edges.filter(edge => !inactiveRoute(context, edge));
  const matches = new Set(
    active
      .filter(
        edge =>
          (edge.source === id || edge.target === id) &&
          definition.annotations?.[edge.target]?.kind === 'parallel',
      )
      .map(edge => edge.target),
  );
  if (matches.size !== 1) return;
  const [parallel] = matches;
  if (!parallel) return;
  const step = trace?.steps.slice(0, cursor).findLast(step => step.nodes.includes(parallel));
  const count = step?.nodes.filter(name => name === parallel).length;
  const sources = active.filter(edge => edge.target === parallel).map(edge => edge.source);
  const targets = active.filter(edge => edge.source === parallel).map(edge => edge.target);
  if (!targets.length) return;
  const title = el(
    'div',
    'wf-group-title',
    el('strong', '', '并行分发'),
    el('span', 'muted', count ? `最近一步执行 ${count} 个任务` : '按输入动态分发'),
  );
  const lanes = el('div', 'wf-lanes');
  const labels =
    count && count <= 3
      ? Array.from({ length: count }, (_, index) => `任务 ${index + 1}`)
      : ['任务 1', '…', `任务 ${count ?? 'N'}`];
  for (const label of labels) lanes.append(el('span', 'wf-lane', label));
  const names = (ids: string[]) =>
    [...new Set(ids)].map(node => nodeInfo(workflow, node).label).join(' / ');
  const fork = el(
    'div',
    'wf-fork',
    el('span', '', names(sources), el('small', 'muted', '分发节点')),
    lanes,
    el('span', '', names(targets), el('small', 'muted', '下游节点')),
  );
  return el('div', 'wf-parallel-detail', title, fork);
}

function navigation(
  context: MapContext,
  id: string,
  cursor: number,
  select: Select,
  count: (edge: WorkflowEdge) => number,
) {
  const { definition, trace, workflow } = context;
  const incoming = definition.edges.filter(edge => edge.target === id);
  const outgoing = definition.edges.filter(edge => edge.source === id);
  const upstream = el('div', 'wf-connections', el('span', 'muted', '上游'));
  for (const edge of incoming) {
    const label = nodeInfo(workflow, edge.source).label;
    const jump = button(label, () => select(edge.source), 'wf-branch');
    jump.dataset.source = edge.source;
    jump.title = routeInfo(context, edge)[1];
    if (inactiveRoute(context, edge)) jump.disabled = true;
    upstream.append(jump);
  }
  const next = trace ? recentDestination(trace, id, cursor) : [];
  const frontier = trace?.steps[cursor - 1]?.nodes.includes(id);
  const branches = el('div', 'wf-routes');
  for (const edge of outgoing) {
    const peer = nodeInfo(workflow, edge.target).label;
    const [short, description, format] = routeInfo(context, edge);
    const disabled = inactiveRoute(context, edge);
    const visits = count(edge);
    const current = next.includes(edge.target);
    const upcoming = frontier && current && edge.target !== '__end__';
    const label = trace && visits > 0 && !upcoming ? `${peer} · ${visits} 次` : peer;
    const jump = button('', () => select(edge.target), 'wf-route wf-branch');
    jump.disabled = disabled;
    jump.dataset.target = edge.target;
    jump.classList.toggle('current', current);
    jump.classList.toggle('conditional', edge.conditional);
    jump.append(
      el(
        'span',
        'wf-rule',
        el('span', 'wf-rule-name', edge.conditional ? short : '下一步'),
        format !== 'implicit' && el('span', 'wf-rule-body', description),
      ),
      el(
        'span',
        'wf-next',
        current &&
          (edge.conditional || !upcoming) &&
          el('small', 'wf-actual', upcoming ? '下一步' : '本次走向'),
        el('span', 'wf-target', icon('arrow', 14), label),
      ),
    );
    jump.title = disabled
      ? description
      : `查看${peer}${trace && visits > 0 ? `，已完成 ${visits} 次转移` : ''}`;
    branches.append(jump);
  }
  branches.setAttribute('role', 'group');
  branches.setAttribute(
    'aria-label',
    outgoing.some(edge => edge.conditional) ? '分支条件' : '下一步',
  );
  return {
    upstream: incoming.length ? upstream : undefined,
    branches: outgoing.length ? branches : undefined,
  };
}

function engineLabel(node: NodeView) {
  return [node.engine.label, node.worker?.model].filter(Boolean).join(' · ');
}

function bindingLabel(context: MapContext, node: NodeView) {
  if (node.worker) return context.bindings?.source === 'run' ? '运行绑定' : '预设声明';
  return node.engine.kind === 'unknown' ? '未绑定' : '模板';
}

function technicalDetails(context: MapContext, node: NodeView, includePurpose: boolean) {
  if (!node.step || node.engine.kind === 'off') return;
  const executor = el(
    'div',
    'wf-executor',
    el('strong', '', '执行器'),
    node.step.role && el('span', 'wf-source', bindingLabel(context, node)),
    el('span', '', node.engine.detail),
  );
  const details = fold(
    '执行器与数据字段',
    'wf-node-fields',
    includePurpose && el('p', '', node.purpose),
    executor,
    portSummary(node),
  );
  details.classList.add('wf-technical');
  return details;
}

export function nodeDetails(
  context: MapContext,
  id: string,
  cursor: number,
  select: Select,
  count: (edge: WorkflowEdge) => number,
  latest?: HTMLElement,
) {
  const node = describeNode(context, id);
  const note = nodeBudget(context.workflow, id, context.bindings);
  const heading = el(
    'div',
    'inline wf-node-heading',
    el('strong', '', node.label),
    node.label !== id && el('code', 'muted', id),
    node.step && el('span', 'wf-engine', engineLabel(node)),
    latest,
    note && !context.trace && el('span', 'wf-budget', note),
  );
  const observed = context.trace?.steps
    .slice(0, cursor)
    .findLast(step => step.nodes.includes(id))?.observation;
  const inactive = node.engine.kind === 'off';
  const description = inactive ? node.engine.detail : observed || node.purpose;
  const { branches, upstream } = navigation(context, id, cursor, select, count);
  const exchange = el(
    'div',
    'wf-exchange',
    el('div', '', el('span', 'muted', '输入'), node.input),
    el('div', '', el('span', 'muted', '输出'), node.output),
  );
  return el(
    'div',
    'wf-node-summary',
    heading,
    el('p', observed ? 'wf-observation-text' : 'wf-purpose', description),
    note && context.trace && el('p', 'wf-budget', note),
    groupDetail(context, id, cursor),
    !inactive && branches,
    !inactive && exchange,
    !inactive && upstream,
    technicalDetails(context, node, Boolean(observed)),
  );
}

function tableCell(title: string, summary: string, fields: string[]) {
  const cell = el(
    'div',
    'wf-cell',
    el('small', 'wf-cell-title', title),
    summary,
    fields.length > 0 && el('code', 'wf-extra muted', fields.join(' · ')),
  );
  cell.setAttribute('role', 'cell');
  return cell;
}

function tableRow(context: MapContext, id: string, select: Select) {
  const { definition, workflow } = context;
  const node = describeNode(context, id);
  const title = button(node.label, () => select(id), 'wf-table-node');
  title.dataset.focus = id;
  const identity = [node.label !== id && id, node.runner].filter(Boolean).join(' · ');
  const primary = el(
    'div',
    'wf-node-cell',
    title,
    el('span', 'muted', engineLabel(node)),
    identity && el('code', 'wf-extra muted', identity),
  );
  const routes = el('div', 'wf-table-branches', el('small', 'wf-cell-title', '去向与条件'));
  for (const edge of definition.edges.filter(
    edge => edge.source === id && !inactiveRoute(context, edge),
  )) {
    const [short, meaning] = routeInfo(context, edge);
    const action = button('', () => select(id), 'wf-table-edge');
    if (edge.conditional) action.append(el('span', 'muted', short), icon('arrow', 13));
    action.append(nodeInfo(workflow, edge.target).label);
    action.title = `${meaning}。查看${node.label}的分支详情`;
    routes.append(action);
  }
  const fields = (ports: WorkflowPort[], names?: readonly string[]) =>
    ports.length ? ports.map(port => port.name + (port.optional ? '?' : '')) : [...(names ?? [])];
  const row = el(
    'div',
    'wf-node-row',
    primary,
    tableCell('输入', node.input, fields(node.inputs, node.step?.reads)),
    tableCell('输出', node.output, fields(node.outputs, node.step?.writes)),
    routes,
  );
  row.setAttribute('role', 'row');
  primary.setAttribute('role', 'rowheader');
  routes.setAttribute('role', 'cell');
  if (node.engine.kind === 'off') row.classList.add('inactive');
  return row;
}

export function nodeTable(context: MapContext, select: Select) {
  const list = el('div', 'wf-inventory');
  list.setAttribute('role', 'table');
  list.setAttribute('aria-label', '工作流节点清单');
  const header = el('div', 'wf-node-row wf-node-columns');
  header.setAttribute('role', 'row');
  for (const label of ['节点 / 执行器', '输入', '输出', '去向与条件']) {
    const heading = el('strong', '', label);
    heading.setAttribute('role', 'columnheader');
    header.append(heading);
  }
  list.append(header);
  const ids = context.definition.nodes.filter(id => id !== '__start__' && id !== '__end__');
  for (const id of ids) list.append(tableRow(context, id, select));
  const show = el('input');
  show.type = 'checkbox';
  show.onchange = () => list.classList.toggle('with-fields', show.checked);
  const tools = el(
    'div',
    'wf-table-tools',
    el('span', 'muted', `${ids.length} 个任务与控制节点`),
    el('label', 'wf-toggle', show, '显示技术字段'),
  );
  return el('section', 'wf-node-table', tools, list);
}

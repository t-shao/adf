import type { WorkflowMap } from '../../analysis/workflow-map.js';
import { nodeInfo } from '../../templates/presentation.js';
import { el, icon, svg } from './elements.js';
import { compactScale, connector, positions, project } from './workflow-layout.js';
import {
  describeNode,
  inactiveRoute,
  type MapContext,
  observedTargets,
  routeInfo,
} from './workflow-node.js';
import { edgeKey, pendingAt, previewBranches, recentDestination, visits } from './workflow-path.js';

function text(content: string, y: number, css: string) {
  const label = svg('text', { y, 'text-anchor': 'middle', class: css });
  label.textContent = content;
  return label;
}

export function pendingState(flow: WorkflowMap) {
  if (flow.failed) return '执行异常';
  return flow.paused ? '等待确认' : '待执行';
}

// The diagram uses short CJK labels. Mask the connector under the whole
// caption, including the white space within characters.
function routeLabel(caption: string) {
  const group = svg('g', { class: 'wf-route-label' });
  const width = caption.length * 12 + 8;
  group.append(svg('rect', { x: -width / 2, y: -11, width, height: 15 }), text(caption, 0, ''));
  return group;
}

function graphFrame(context: MapContext, select: (id: string) => void) {
  const flow = context.definition;
  const peek = el('div', 'wf-peek');
  peek.hidden = true;
  peek.setAttribute('role', 'tooltip');
  const layout = positions(flow.nodes);
  const graph = svg('svg', {
    class: 'wf-map',
    viewBox: `0 0 810 ${layout.height}`,
    role: 'group',
    'aria-label': 'LangGraph 工作流，选择节点查看分支',
  });
  const defs = svg('defs', {});
  for (const variant of ['used', 'other', 'pending', 'focus']) {
    const arrow = svg('marker', {
      id: `wf-${variant}`,
      viewBox: '0 0 8 8',
      refX: 7,
      refY: 4,
      markerWidth: 6,
      markerHeight: 6,
      orient: 'auto',
    });
    arrow.append(svg('path', { d: 'M0 0 8 4 0 8Z', class: `wf-${variant}` }));
    defs.append(arrow);
  }
  const wiring = svg('g', {});
  graph.append(defs, wiring);
  const edges = flow.edges.map(edge => {
    const from = layout.result.get(edge.source)!;
    const to = layout.result.get(edge.target)!;
    // Route early termination to a local exit to avoid crossing unrelated nodes.
    const exit = edge.target === '__end__' && (from.y !== to.y || Math.abs(to.x - from.x) > 201);
    const line = svg('g', { class: 'wf-path' });
    const part = exit ? text('结束', 0, 'wf-exit') : svg('path', {});
    const [short, condition] = routeInfo(context, edge);
    const inactive = inactiveRoute(context, edge);
    line.classList.toggle('wf-dormant', inactive);
    line.dataset.from = edge.source;
    line.dataset.to = edge.target;
    const title = svg('title', {});
    title.textContent = `${condition} → ${nodeInfo(context.workflow, edge.target).label}`;
    const label =
      !exit && (edge.conditional || flow.annotations?.[edge.source]?.kind === 'parallel')
        ? routeLabel(short)
        : undefined;
    line.append(title, part);
    if (label) line.append(label);
    if (!inactive) line.onclick = () => select(edge.source);
    wiring.append(line);
    return {
      edge,
      line,
      label,
      short,
      part,
      from,
      to,
      exit,
      backwards: flow.nodes.indexOf(edge.source) > flow.nodes.indexOf(edge.target),
    };
  });
  const frame = el('div', 'wf-map-scroll', graph, peek);
  return { graph, frame, peek, layout, edges, wiring };
}

type Frame = ReturnType<typeof graphFrame>;

function showPreview(
  frame: HTMLElement,
  peek: HTMLElement,
  node: SVGGElement,
  id: string,
  info: ReturnType<typeof describeNode>,
  endpoint: boolean,
) {
  const area = frame.getBoundingClientRect();
  const bounds = node.getBoundingClientRect();
  const anchor = bounds.left - area.left + bounds.width / 2;
  peek.replaceChildren(
    el('strong', '', info.label, info.label !== id && el('code', '', ' · ', id)),
    el('p', '', info.purpose),
    el(
      'div',
      '',
      !endpoint &&
        el(
          'p',
          'wf-peek-executor',
          [
            info.engine.label,
            info.worker?.model ?? info.runner,
            info.branches > 1 && `${info.branches} 个条件出口`,
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      !endpoint &&
        info.engine.kind !== 'off' &&
        el('p', 'wf-peek-ports', info.input, icon('arrow', 14), info.output),
    ),
  );
  peek.hidden = false;
  peek.style.left = `${Math.min(area.width - peek.offsetWidth - 3, Math.max(3, anchor - peek.offsetWidth / 2))}px`;
  const above = bounds.top - area.top - peek.offsetHeight - 8;
  peek.style.top = `${above > 0 ? above : bounds.bottom - area.top + 8}px`;
}

function graphNodes(
  context: MapContext,
  ids: string[],
  { graph, frame, peek }: Frame,
  select: (id: string) => void,
) {
  return ids.map(id => {
    const endpoint = id === '__start__' || id === '__end__';
    const node = svg('g', {
      class: 'wf-node',
      role: 'button',
      tabindex: 0,
      'data-node': id,
    });
    const caption = text('', 16, 'wf-count');
    const box = svg('rect', { y: -28, height: 56, rx: endpoint ? 28 : 10 });
    const info = describeNode(context, id);
    node.dataset.engine = info.engine.kind;
    const branch = svg('g', { class: 'wf-branch-badge', 'aria-hidden': 'true' });
    if (info.branches > 1) {
      branch.append(
        svg('path', { d: 'M0 -11 11 0 0 11 -11 0Z' }),
        text(String(info.branches), 4, 'wf-badge-number'),
      );
    }
    const parallel = info.engine.kind === 'parallel';
    if (parallel) node.append(svg('path', { class: 'wf-stack', d: 'M-35 33 H35 M-29 38 H29' }));
    const label = text(info.label, endpoint ? 5 : -3, 'wf-label');
    node.append(box, label, caption, branch);
    const hide = () => {
      peek.hidden = true;
    };
    function show() {
      showPreview(frame, peek, node, id, info, endpoint);
    }
    node.onpointerenter = event => {
      if (event.pointerType !== 'touch') show();
    };
    node.onpointerleave = node.onblur = hide;
    node.onfocus = () => {
      if (node.matches(':focus-visible')) show();
    };
    node.onclick = () => {
      hide();
      select(id);
    };
    node.onkeydown = event => {
      hide();
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      select(id);
    };
    graph.append(node);
    return { id, node, label, caption, endpoint, box, info, branch };
  });
}

function exitText(short: string, active: boolean) {
  return active ? `${short} · 结束` : '结束';
}

/** Keep both ends of long public identifiers. The tooltip, inspector and
 * accessible name always retain the entire identifier. */
function fitLabel(label: SVGTextElement, name: string, available: number) {
  label.textContent = name;
  if (label.getComputedTextLength() <= available) return;
  const letters = Array.from(name);
  let start = 0;
  let end = letters.length;
  const shortened = (count: number) => {
    const suffix = Math.floor(count / 3);
    return (
      letters.slice(0, count - suffix).join('') +
      '…' +
      letters.slice(letters.length - suffix).join('')
    );
  };
  while (end - start > 1) {
    const count = Math.floor((start + end) / 2);
    label.textContent = shortened(count);
    if (label.getComputedTextLength() <= available) start = count;
    else end = count;
  }
  label.textContent = shortened(start);
}

function responsiveGraph(
  { graph, frame, layout, edges }: Frame,
  nodes: ReturnType<typeof graphNodes>,
) {
  // Transpose lanes on narrow screens. Keep labels upright and preserve the
  // same controls and focus when resizing or opening the side pane.
  function arrange(compact: boolean) {
    const size = compact ? `${layout.height} 556` : `810 ${layout.height}`;
    graph.setAttribute('viewBox', `0 0 ${size}`);
    graph.classList.toggle('compact', compact);
    for (const { id, node, box, branch } of nodes) {
      const { x, y } = project(layout.result.get(id)!, compact);
      node.setAttribute('transform', `translate(${x} ${y})`);
      branch.setAttribute('transform', compact ? 'translate(38 -21)' : 'translate(47 -21)');
      box.setAttribute('x', compact ? '-46' : '-55');
      box.setAttribute('width', compact ? '92' : '110');
    }
    for (const { part, label, line, short, from, to, exit, backwards } of edges) {
      if (exit) {
        // Keep the local END label clear of incoming arrows on folded rows.
        const offset = from.y === 50 ? 0 : from.x === 88 ? -37 : -57;
        part.textContent = exitText(short, !compact && line.classList.contains('wf-outgoing'));
        const position = compact
          ? [from.y + 28, from.x * compactScale - 35]
          : [from.x + offset, from.y - 36];
        part.setAttribute('transform', `translate(${position.join(' ')})`);
      } else {
        const { path, caption } = connector(from, to, compact, backwards);
        part.setAttribute('d', path);
        part.setAttribute('transform', compact ? `matrix(0 ${compactScale} 1 0 0 0)` : '');
        label?.setAttribute('transform', `translate(${caption.x} ${caption.y})`);
      }
    }
  }
  let narrow: boolean | undefined;
  new ResizeObserver(([entry]) => {
    const width = entry?.contentRect.width;
    if (!width) return;
    const compact = width < 630;
    if (compact === narrow) return;
    narrow = compact;
    arrange(compact);
    for (const { label, info } of nodes) fitLabel(label, info.label, compact ? 74 : 92);
  }).observe(frame);
}

export function diagram(context: MapContext, select: (id: string) => void) {
  const { trace, definition: flow } = context;
  const drawing = graphFrame(context, select);
  const { edges, frame } = drawing;
  const nodes = graphNodes(context, flow.nodes, drawing, select);
  responsiveGraph(drawing, nodes);
  const visibleBranch = previewBranches(flow);
  // Count dispatches at the playback cursor. A task count accumulated
  // over several steps is not a concurrency level.
  function update(cursor: number, focus: string, complete: boolean) {
    const counts = trace
      ? visits(trace, cursor)
      : {
          nodes: new Map<string, number>(),
          edges: new Map<string, number>(),
          parallel: new Map<string, number>(),
        };
    const atHead = trace !== undefined && cursor === trace.steps.length;
    const frontier = atHead ? trace.steps.at(-1)?.nodes : undefined;
    const next = trace ? recentDestination(trace, focus, cursor) : [];
    for (const { edge, line, exit, short, part } of edges) {
      const outgoing = focus === edge.source && !inactiveRoute(context, edge);
      if (exit)
        part.textContent = exitText(
          short,
          outgoing && !drawing.graph.classList.contains('compact'),
        );
      if (outgoing) drawing.wiring.append(line);
      line.classList.toggle('wf-outgoing', outgoing);
      line.classList.toggle('wf-actual-edge', outgoing && next.includes(edge.target));
      const used = trace ? counts.edges.has(edgeKey(edge.source, edge.target)) : !edge.conditional;
      const pending = Boolean(
        trace &&
          frontier &&
          observedTargets(flow, frontier, trace.next, edge.source).includes(edge.target),
      );
      line.classList.toggle('wf-pending', pending);
      line.classList.toggle('wf-used', used);
      line.classList.toggle('wf-other', !used);
      const visible = trace
        ? used || pending || outgoing
        : !inactiveRoute(context, edge) && visibleBranch(edge, focus);
      line.classList.toggle('wf-hidden', !complete && !visible);
    }
    for (const { id, node, caption, endpoint, info } of nodes) {
      const total = counts.nodes.get(id) ?? 0;
      const pending = trace && pendingAt(trace, id, cursor);
      const parallel = counts.parallel.get(id);
      const value =
        parallel && total === parallel
          ? `并行 × ${parallel}`
          : total
            ? `${total} ${parallel ? '个任务' : '次'}`
            : '未执行';
      const subtitle = info.engine.label;
      const status = trace ? (pending ? pendingState(trace) : value) : subtitle;
      node.classList.toggle('visited', total > 0);
      node.classList.toggle('waiting', pending);
      node.setAttribute('aria-pressed', String(focus === id));
      node.setAttribute(
        'aria-label',
        [
          info.label,
          info.label !== id && id,
          trace && info.engine.label,
          status,
          info.branches > 1 && `${info.branches} 个条件出口`,
          info.purpose,
        ]
          .filter(Boolean)
          .join('，'),
      );
      caption.textContent = endpoint ? '' : status;
    }
    return counts;
  }
  return { frame, update };
}

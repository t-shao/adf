import type { RunDetail, StepEvidence } from '../contracts.js';
import { button, el, svg } from './elements.js';
import { goal, inheritedWinner, measure, metricName, number, selectedRound } from './language.js';

export function rounds(events: StepEvidence[]) {
  return events.flatMap((item, index) =>
    item.stage === 'evaluate' && item.round
      ? [
          {
            index,
            round: item.round,
            value: item.result === 'passed' && Number.isFinite(item.score) ? item.score : undefined,
          },
        ]
      : [],
  );
}

type Point = ReturnType<typeof rounds>[number];
const start = 61;
const end = 384;

/** Increase precision only when rounding would give two different gridlines the same label. */
export function tickLabels(values: number[]) {
  let labels = values.map(value => {
    const text = number(value);
    return text.length < 8 ? text : value.toExponential(1);
  });
  for (let digits = 3; digits <= 17 && new Set(labels).size < values.length; digits++) {
    labels = values.map(value => value.toPrecision(digits));
  }
  return labels;
}

function axes(run: RunDetail, values: number[], failures: boolean) {
  const target = run.objective?.target;
  const low = Math.min(...values, target ?? Infinity);
  const high = Math.max(...values, target ?? -Infinity);
  const factor = Number.isFinite(high - low) ? 1 : 2;
  const gap = high / factor - low / factor;
  const average = low / 2 + high / 2;
  const middle = run.objective?.metric === 'bytes' && gap >= 2 ? Math.round(average) : average;
  const y = (value: number) =>
    gap === 0 ? 78 : 22 + ((high / factor - value / factor) / gap) * 103;
  const graph = svg('svg', {
    viewBox: failures ? '0 0 412 184' : '0 0 412 164',
    role: 'group',
    'aria-label': `各轮${metricName(run)}，${goal(run)}`,
  });
  const label = (posX: number, posY: number, text: string, anchor = 'end') => {
    const node = svg('text', { x: posX, y: posY, 'text-anchor': anchor });
    node.textContent = text;
    if (anchor === 'end' && text.length > 5) {
      node.setAttribute('textLength', '48');
      node.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    }
    graph.append(node);
  };
  const line = (tick: number, css: string) =>
    graph.append(svg('line', { x1: start, x2: end, y1: tick, y2: tick, class: css }));
  const grid = [...new Set([high, middle, low])];
  const labels = tickLabels(grid);
  for (const [index, value] of grid.entries()) {
    const tick = y(value);
    line(tick, 'gridline');
    label(start - 9, tick + 4, labels[index]!);
  }
  if (target !== undefined) line(y(target), 'target');
  if (failures) label(start - 9, 149, '无效');
  return { graph, label, y };
}

/** Keep every round on screen. Only thin the axis labels, never the data. */
export function tickIndexes(count: number) {
  const intervals = Math.min(5, count - 1);
  if (intervals <= 0) return [0];
  return Array.from({ length: intervals + 1 }, (_, index) =>
    Math.round((index * (count - 1)) / intervals),
  );
}

function series(
  run: RunDetail,
  points: Point[],
  values: number[],
  readout: HTMLElement,
  choose: (index: number) => void,
) {
  const failures = values.length !== points.length;
  const { graph, label, y } = axes(run, values, failures);
  const ticks = tickIndexes(points.length);
  const dense = points.length > 12;
  const spacing = (end - start) / Math.max(1, points.length - 1);
  const controls: SVGGElement[] = [];
  let current = '';
  const select = (index: number) => {
    const round = run.history?.events[index]?.round;
    const position = points.findIndex(point => point.round === round);
    for (const [index, control] of controls.entries()) {
      const active = index === position;
      control.classList.toggle('chosen', active);
      control.setAttribute('aria-pressed', String(active));
      control.setAttribute('tabindex', index === Math.max(position, 0) ? '0' : '-1');
    }
    current = controls[position]?.getAttribute('aria-label') ?? goal(run);
    readout.textContent = current;
  };
  let line = '';
  for (const [index, point] of points.entries()) {
    const center = points.length === 1 ? (start + end) / 2 : start + index * spacing;
    const height = point.value === undefined ? 145 : y(point.value);
    if (point.value !== undefined) {
      const previous = points[index - 1];
      const linked = previous?.value !== undefined && point.round === previous.round + 1;
      line += `${linked ? 'L' : 'M'}${center},${height} `;
    }
    if (ticks.includes(index)) label(center, failures ? 170 : 150, `第${point.round}轮`, 'middle');
    const value = point.value === undefined ? '无有效成绩' : measure(run, point.value);
    const summary = `第 ${point.round} 轮 · ${value}`;
    const node = svg('g', {
      class: `point${dense ? ' dense' : ''}${point.value === undefined ? ' invalid' : ''}`,
      'aria-label': summary,
      role: 'button',
      transform: `translate(${center} ${height})`,
    });
    node.onpointerenter = node.onfocus = () => {
      readout.textContent = summary;
    };
    node.onpointerleave = node.onblur = () => {
      readout.textContent = current;
    };
    node.id = `point-${point.round}`;
    node.onclick = () => choose(point.index);
    node.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose(point.index);
        return;
      }
      const move = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: points.length - 1 };
      if (!Object.hasOwn(move, event.key)) return;
      event.preventDefault();
      controls[move[event.key as keyof typeof move]]?.focus();
    };
    const width = Math.min(spacing, 48);
    node.append(svg('circle', { r: 11, class: 'hit' }));
    if (point.value === undefined) node.append(svg('path', { d: 'M-4 -4 4 4 M-4 4 4 -4' }));
    else node.append(svg('circle', { r: dense ? 1.65 : 4, class: 'mark' }));
    node.append(
      svg('rect', {
        x: -width / 2,
        y: 8 - height,
        width,
        height: failures ? 148 : 127,
        fill: 'transparent',
      }),
    );
    controls.push(node);
  }
  graph.append(svg('path', { d: line, class: 'series' }), ...controls);
  return { graph, select };
}

function failuresCaption(count: number) {
  if (count) return el('span', 'warning', `× ${count} 轮无成绩`);
}

export function trend(run: RunDetail, choose?: (index: number) => void) {
  const points = rounds(run.history?.events ?? []);
  if (!run.objective || points.length < 2) return;
  const values = points.flatMap(point => (point.value === undefined ? [] : [point.value]));
  if (!values.length) return;
  const readout = el('small', 'muted');
  const panel = el(
    'section',
    'trend',
    el('div', 'section-heading', el('h2', '', metricName(run), '趋势'), readout),
  );
  function activate(index: number) {
    if (choose) return choose(index);
    chart.select(index);
    const round = run.history?.events[index]?.round;
    const details = document.getElementById(`evidence-${round}`);
    if (details instanceof HTMLDetailsElement) {
      details.open = true;
      const bounds = details.getBoundingClientRect();
      const coversScreen = bounds.height > innerHeight * 0.65;
      details.scrollIntoView({ block: coversScreen ? 'start' : 'nearest' });
    }
  }
  const chart = series(run, points, values, readout, activate);
  const winner = selectedRound(run);
  const best = points.find(
    point =>
      point.value !== undefined &&
      point.value === run.score &&
      (run.history?.rounds?.length ? point.round === winner?.round : !run.history?.partial),
  );
  const caption = el(
    'div',
    'chart-caption',
    el('span', 'legend', '有效成绩'),
    run.objective.target !== undefined && el('span', 'legend target-line', goal(run)),
    failuresCaption(points.length - values.length),
    inheritedWinner(run) && el('span', 'muted', '沿用历史最佳'),
  );
  if (best) {
    const text = `最佳 · 第 ${best.round} 轮`;
    caption.append(button(text, () => activate(best.index), 'text-link chart-best'));
  }
  panel.append(chart.graph, caption);
  chart.select(best?.index ?? points.at(-1)!.index);
  function selectRound(round: number) {
    const point = points.find(item => item.round === round);
    if (point) chart.select(point.index);
  }
  return { panel, select: chart.select, selectRound };
}

import type { TrendPoint, TrendSeries } from '../../analysis/trend.js';
import type { RunDetail } from '../contracts.js';
import { button, el, setFoldOpen } from './elements.js';
import { type TrendSelection, trendPanel } from './trend.js';
import { type FlowSelection, flowPanel } from './workflow-map.js';

// Retain only view coordinates during an in-place refresh. The old element and
// its coordinates become collectable as soon as the user changes runs.
interface Selection {
  trend: TrendSelection;
  flow: FlowSelection;
  map?: boolean;
}

const selections = new WeakMap<Element, Selection>();

function createPanel(scope: string) {
  const previous = document.querySelector<HTMLElement>('.wf-visuals');
  const saved = previous?.dataset.scope === scope ? selections.get(previous) : undefined;
  const selection: Selection = saved ?? { trend: {}, flow: {} };
  const panel = el('section', 'wf-visuals');
  panel.dataset.scope = scope;
  selections.set(panel, selection);
  return { panel, selection };
}

interface Interactions {
  onEvent?(index: number): void;
}

function openEvidence(round: number) {
  const detail = document.getElementById(`evidence-${round}`);
  if (!(detail instanceof HTMLDetailsElement)) return;
  setFoldOpen(detail, true);
  detail.scrollIntoView({
    block: detail.getBoundingClientRect().height > innerHeight * 0.65 ? 'start' : 'nearest',
  });
}

export function runVisuals(run: RunDetail, actions: Interactions = {}) {
  const { panel: section, selection } = createPanel(run.id);
  const flow =
    run.flow && flowPanel(run.workflow ?? 'workflow', run.flow, { selection: selection.flow });
  const trend =
    run.trend &&
    trendPanel(
      [run.trend],
      {
        links,
        activate(point, node) {
          const index = run.history?.events.findIndex(
            event => event.round === point.round && event.stage === node,
          );
          if (index === undefined || index < 0) return;
          if (actions.onEvent) actions.onEvent(index);
          else openEvidence(point.round);
        },
      },
      selection.trend,
    );
  if (!trend && !flow) return;
  const header = el('div', 'section-heading');
  const performance = button('性能趋势', () => change(false), '', 'opt');
  const workflow = button('工作流图', () => change(true), '', 'branch');
  const tabs = el('div', 'layout-switch', performance, workflow);
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', '运行图表');
  function links(point: TrendPoint, node?: string) {
    const row = el('div', 'inline wf-jumps');
    const { round } = point;
    if (run.history?.rounds?.some(item => item.round === round))
      row.append(button('本轮方案', () => openEvidence(round), 'text-link'));
    if (flow && run.flow?.steps.some(step => step.round === round)) {
      const target =
        node && run.flow.steps.some(step => step.round === round && step.nodes.includes(node))
          ? node
          : undefined;
      row.append(
        button(
          '回看路径',
          () => {
            change(true);
            flow.locate(round, target);
          },
          'text-link',
        ),
      );
    }
    return row;
  }
  function change(map: boolean) {
    const view = map ? flow : trend;
    if (!view) return;
    const keyboard = tabs.contains(document.activeElement);
    performance.setAttribute('aria-pressed', String(!map));
    workflow.setAttribute('aria-pressed', String(map));
    selection.map = map;
    const title = trend && flow ? tabs : el('h2', '', map ? '工作流图' : '性能趋势');
    header.replaceChildren(title, view.filters);
    section.replaceChildren(header, view.panel);
    if (keyboard) (map ? workflow : performance).focus({ preventScroll: true });
  }
  change(!trend || (!!flow && selection.map === true));
  return {
    panel: section,
    selectRound: trend?.selectRound,
  };
}

export function comparisonTrend(scope: string, names: string[], series?: TrendSeries[]) {
  if (!series?.length) return;
  const { panel, selection } = createPanel(scope);
  const view = trendPanel(series, { names }, selection.trend);
  if (!view) return;
  panel.append(el('div', 'section-heading', el('h2', '', '性能趋势'), view.filters), view.panel);
  return panel;
}

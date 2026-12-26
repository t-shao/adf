import type { TrendPoint, TrendSeries } from '../../analysis/trend.js';
import type { RunDetail } from '../contracts.js';
import { button, el, setFoldOpen } from './elements.js';
import { type TrendInteractions, trendPanel } from './trend.js';
import { flowPanel } from './workflow-map.js';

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
  const flow = run.flow && flowPanel(run.workflow ?? 'workflow', run.flow);
  const trend =
    run.trend &&
    trendPanel([run.trend], {
      links,
      activate(point, node) {
        if (typeof point.stage !== 'number') return;
        const index = run.history?.events.findIndex(
          event => event.round === point.stage && event.stage === node,
        );
        if (index === undefined || index < 0) return;
        if (actions.onEvent) actions.onEvent(index);
        else openEvidence(point.stage);
      },
    });
  if (!trend && !flow) return;
  const header = el('div', 'section-heading');
  const section = el('section', 'wf-visuals', header);
  section.dataset.run = run.id;
  const performance = button('性能趋势', () => change(false), '', 'opt');
  const workflow = button('工作流图', () => change(true), '', 'branch');
  const tabs = el('div', 'layout-switch', performance, workflow);
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', '运行图表');
  function links(point: TrendPoint, node?: string) {
    const row = el('div', 'inline wf-jumps');
    const { stage } = point;
    if (typeof stage !== 'number') return row;
    if (run.history?.rounds?.some(item => item.round === stage))
      row.append(button('本轮方案', () => openEvidence(stage), 'text-link'));
    if (flow && run.flow?.steps.some(step => step.round === stage)) {
      const target =
        node && run.flow.steps.some(step => step.round === stage && step.nodes.includes(node))
          ? node
          : undefined;
      row.append(
        button(
          '回看路径',
          () => {
            change(true);
            flow.locate(stage, target);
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
    section.dataset.view = map ? 'map' : 'trend';
    const title = trend && flow ? tabs : el('h2', '', map ? '工作流图' : '性能趋势');
    header.replaceChildren(title, view.filters);
    section.replaceChildren(header, view.panel);
    if (keyboard) (map ? workflow : performance).focus({ preventScroll: true });
  }
  const previous = document.querySelector<HTMLElement>('.wf-visuals');
  const viewingMap = previous?.dataset.run === run.id && previous.dataset.view === 'map';
  change(!trend || (!!flow && viewingMap));
  return {
    panel: section,
    selectRound: trend?.selectRound,
  };
}

export function comparisonTrend(series?: TrendSeries[], options: TrendInteractions = {}) {
  if (!series?.length) return;
  const view = trendPanel(series, options);
  if (!view) return;
  const panel = el(
    'section',
    'wf-visuals',
    el('div', 'section-heading', el('h2', '', '性能趋势'), view.filters),
    view.panel,
  );
  return panel;
}

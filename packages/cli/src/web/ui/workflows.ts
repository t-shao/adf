import type { Dashboard, Preset, WorkflowPreview } from '../contracts.js';
import { el, heading, icon, link, symbol } from './elements.js';
import { workflowInfo } from './language.js';
import { flowPanel } from './workflow-map.js';

function presetContext(preset: Preset) {
  const fields = [
    `最多 ${preset.limit} 轮`,
    preset.agent && '使用助手',
    preset.memory && '经验检索',
  ];
  const context = el('p', 'wf-preset-meta muted');
  for (const field of fields) if (field) context.append(el('span', '', field));
  return context;
}

function title(item: WorkflowPreview) {
  return item.title ?? workflowInfo(item.id).name;
}

export function workflowsPage(data: Dashboard, items: WorkflowPreview[], current?: string) {
  const profiles = data.presets.filter(
    preset => preset.revision && items.some(item => item.id === preset.workflow),
  );
  const preset = profiles.find(item => item.revision === current);
  const chosen = items.find(item => item.id === (preset?.workflow ?? current)) ?? items[0];
  if (!chosen) return el('p', 'muted', '没有可预览的工作流。');

  const sidebar = el('nav', 'wf-catalog', heading('工作流预览'));
  const picker = el('select', 'wf-picker wf-choice-input');
  picker.setAttribute('aria-label', '选择工作流');
  picker.onchange = () => {
    location.hash = `/workflows/${picker.value}`;
  };
  sidebar.setAttribute('aria-label', '选择工作流');
  function group(label: string) {
    sidebar.append(el('h2', '', label));
    const choices = el('optgroup');
    choices.label = label;
    picker.append(choices);
    return (id: string, workflow: string, name: string, selected: boolean) => {
      const option = el('option', '', name);
      option.value = id;
      option.selected = selected;
      choices.append(option);
      const entry = link(
        `workflows/${id}`,
        'wf-choice',
        symbol(workflow),
        el('span', 'grow', el('strong', '', name), el('small', 'muted', workflow)),
        selected && icon('next', 15),
      );
      if (selected) entry.setAttribute('aria-current', 'page');
      sidebar.append(entry);
    };
  }
  const graph = group('工作流定义');
  for (const item of items) graph(item.id, item.id, title(item), !preset && chosen === item);
  if (profiles.length) {
    const profile = group('任务预设');
    for (const item of profiles)
      profile(item.revision!, item.workflow!, item.title, item === preset);
  }
  sidebar.append(picker);

  const name = el(
    'div',
    'wf-preview-title',
    el('h2', '', preset?.title ?? title(chosen)),
    preset ? presetContext(preset) : el('code', 'muted', chosen.id),
  );
  const view =
    chosen.definition && flowPanel(chosen.id, chosen.definition, { preset: preset?.bindings });
  const detail = el(
    'div',
    'wf-visuals',
    el('div', 'section-heading', name, view?.filters),
    view?.panel ?? el('p', 'muted', '当前工作流暂时无法预览。'),
  );
  return el('div', 'workflow-browser', el('div', 'wf-browser-layout', sidebar, detail));
}

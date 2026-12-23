import type { RunSummary } from '../contracts.js';
import { phaseName, tone, workflowInfo } from './language.js';

type Child = Node | string | number | undefined | false | null;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, css = '', ...children: Child[]) {
  const node = document.createElement(tag);
  if (css) node.className = css;
  for (const item of children) {
    if (item instanceof Node) node.append(item);
    else if (typeof item === 'string' || typeof item === 'number') node.append(String(item));
  }
  return node;
}

export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

const paths = {
  branch:
    'M5 3a3 3 0 1 0 0 6 3 3 0 1 0 0-6M5 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6M19 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6M5 9v6M5 9c0 5 14 0 14 6',
  collapse: 'M3 4h18v16H3zM10 4v16m7-11-3 3 3 3',
  expand: 'M3 4h18v16H3zM10 4v16m4-11 3 3-3 3',
  inbox: 'M3 13 6 4h12l3 9v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M3 13h5l2 3h4l2-3h5',
  history: 'M3 4v5h5 M3.5 9a9 9 0 1 1 .5 7 M12 7v5l3 2',
  layouts: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  compare: 'M3 7h17l-4-4M21 17H4l4 4',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M4 12h16M14 6l6 6-6 6',
  back: 'M20 12H4m6 6-6-6 6-6',
  next: 'M9 6l6 6-6 6',
  down: 'm6 9 6 6 6-6',
  close: 'M6 6l12 12M6 18 18 6',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9.5 9a2.5 2.5 0 1 1 4 2c-1 .8-1.5 1-1.5 2.3 M12 17h.01',
  refresh: 'M20 4v6h-6M4 20v-6h6M20 10A8.3 8.3 0 0 0 4.3 8M4 14a8.3 8.3 0 0 0 15.7 2',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0M15.5 15.5 21 21',
  fix: 'M14 4a6 6 0 0 0-6 8L3 17a2.8 2.8 0 0 0 4 4l6-6a6 6 0 0 0 7-8l-4 4-4-4 4-4z',
  opt: 'M3 18l6-6 4 3 8-10M14 5h7v7',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  check: 'm5 12 4 4L19 6',
  stop: 'M6 6h12v12H6z',
  alert: 'M12 8v5m0 3v.1M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2',
  daily: 'M4 6h16M4 12h16M4 18h10',
  more: 'M5 12h.3m6.5 0h.3m6.6 0h.3',
  tune: 'M3 6h6m4 0h8M3 18h10m4 0h4M9 4v4h4V4ZM13 16v4h4v-4Z',
  preview: 'M2 12S6 5 12 5s10 7 10 7-4 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  file: 'M5 3h9l5 5v13H5z M14 3v5h5m-10 5h6m-6 4h5',
  play: 'M7 4v16l13-8z',
};

export type Icon = keyof typeof paths;
export function icon(name: Icon, size = 18) {
  const node = svg('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'aria-hidden': 'true',
    'stroke-width': name === 'more' ? 3.5 : 1.85,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  node.append(svg('path', { d: paths[name] }));
  return node;
}

export function button(label: string, handler: (() => void) | null, css = 'button', glyph?: Icon) {
  const node = el('button', css, glyph && icon(glyph, 17), label);
  node.type = 'button';
  node.onclick = handler;
  return node;
}

export function writeButton(
  label: string,
  handler: () => void,
  css = 'button',
  glyph?: Icon,
  kind: 'write' | 'cancel' | 'start' = 'write',
) {
  const control = button(label, handler, css, glyph);
  control.dataset.write = kind;
  return control;
}

export function fact(label: string, text: string) {
  return el('div', 'facts', el('span', 'muted', label), el('strong', '', text));
}

export function iconButton(label: string, glyph: Icon, handler: (() => void) | null) {
  const node = button('', handler, 'icon-button', glyph);
  node.title = label;
  node.setAttribute('aria-label', label);
  return node;
}

export function link(href: string, css: string, ...children: Child[]) {
  const node = el('a', css, ...children);
  node.href = `#/${href}`;
  return node;
}

export function symbol(workflow?: string) {
  const glyph = workflowInfo(workflow).icon;
  return el('span', `symbol ${glyph}`, icon(glyph, 19));
}

export function badge(run: RunSummary) {
  return el('span', `status ${tone(run)}`, el('span', 'dot'), phaseName(run));
}

export function fold(title: string | HTMLElement, key: string, ...items: Child[]) {
  const node = el('details', 'fold', el('summary', '', title, icon('down', 16)), ...items);
  node.id = key;
  return node;
}

// The browser queues toggle events. Restoring a page needs the open section's
// content immediately so the saved scroll position fits before the next paint.
const pending = new WeakMap<HTMLDetailsElement, () => HTMLElement>();
export function lazyFold(title: HTMLElement, key: string, content: () => HTMLElement) {
  const section = fold(title, key);
  pending.set(section, content);
  section.addEventListener('toggle', () => {
    if (section.isConnected && section.open) populate(section);
  });
  return section;
}

function populate(section: HTMLDetailsElement) {
  const content = pending.get(section);
  if (!content) return;
  pending.delete(section);
  section.append(content());
}

export function setFoldOpen(section: HTMLDetailsElement, open: boolean) {
  section.open = open;
  if (open) populate(section);
}

export function heading(text: string, action?: HTMLElement | false) {
  return el('div', 'page-heading', el('h1', '', text), action);
}

export function empty(headline: string, body: string, action?: Child) {
  return el(
    'section',
    'empty',
    icon('inbox', 32),
    el('h2', '', headline),
    el('p', 'muted', body),
    action,
  );
}

import type { RunSummary } from '../contracts.js';
import { button, el } from './elements.js';

export async function decode(blob: Blob) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
  if (text.includes('\0')) throw new Error('Binary file');
  return text;
}

function extension(text: string | undefined) {
  if (text === undefined) return 'bin';
  if (/^\s*[[{]/u.test(text)) {
    try {
      JSON.parse(text);
      return 'json';
    } catch {
      return 'txt';
    }
  }
  // Suggest a spreadsheet extension only for literal exports. Never modify the bytes.
  const table = tableData(text);
  const literal = (value: string) => /^(?:[\p{L}\p{N}][\p{L}\p{N}（）()_./ :%-]*)?$/u.test(value);
  if (table?.names.every(literal) && table.rows.every(row => row.every(literal))) return 'csv';
  return 'txt';
}

export function downloadName(
  run: Pick<RunSummary, 'title' | 'updated'>,
  label: string,
  text?: string,
) {
  const words = run.title.match(/[\p{L}\p{N}]+/gu)?.join('-') ?? '';
  const title = Array.from(words).slice(0, 24).join('');
  const at = new Date(run.updated ?? '');
  const part = (value: number) => String(value).padStart(2, '0');
  const day = [at.getFullYear(), at.getMonth() + 1, at.getDate()].map(part).join('');
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(part).join('');
  const stamp = Number.isFinite(at.getTime()) ? `${day}-${time}` : '';
  return `${[title, label, stamp].filter(Boolean).join('-')}.${extension(text)}`;
}

export function save(content: Blob, name: string) {
  const url = URL.createObjectURL(content);
  const anchor = el('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function records(text: string) {
  try {
    const array: unknown = JSON.parse(text);
    if (!Array.isArray(array) || !array.length || array.length > 100) return;
    // Fall back to the original for duplicate keys and numbers that would lose precision.
    const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s/gu, token =>
      token.startsWith('"') ? token : '',
    );
    if (compact !== JSON.stringify(array)) return;
    const names = Object.keys(array[0]);
    const rows: string[][] = [];
    for (const item of array) {
      if (
        !item ||
        Array.isArray(item) ||
        typeof item !== 'object' ||
        Object.keys(item).length !== names.length
      )
        return;
      const cells = names.map(key => item[key]);
      if (!cells.every(cell => ['string', 'number', 'boolean'].includes(typeof cell))) return;
      rows.push(cells.map(String));
    }
    return { names, rows };
  } catch {
    return;
  }
}

/** A conservative convenience view for small, unambiguous exports. Never changes the download. */
export function tableData(text: string) {
  if (!text || text.length > 65536) return;
  if (text.trimStart().startsWith('[')) {
    const table = records(text);
    if (table?.names.length && table.names.length <= 8) return table;
    return;
  }
  if (text.includes('"')) return;
  const [header, ...lines] = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (!header || !lines.length || lines.length > 100) return;
  const names = header.split(',');
  if (
    names.length < 2 ||
    names.length > 8 ||
    new Set(names).size !== names.length ||
    names.some(name => !/^\p{L}[^,\r\n]{0,59}$/u.test(name))
  )
    return;
  const rows = lines.map(line => line.split(','));
  if (rows.some(row => row.length !== names.length)) return;
  return { names, rows };
}

function tableView({ names, rows }: NonNullable<ReturnType<typeof tableData>>) {
  const table = el('table', 'export-grid');
  table.append(el('thead', '', el('tr', '', ...names.map(name => el('th', '', name)))));
  const body = el('tbody');
  for (const row of rows) body.append(el('tr', '', ...row.map(cell => el('td', '', cell))));
  table.append(body);
  const wrapper = el('div', 'export-rows', table);
  wrapper.tabIndex = 0;
  return wrapper;
}

export function fileContents(text: string | undefined, size: number) {
  const source =
    text === undefined ? '此文件不支持文本预览，请下载查看。' : text || '文件内容为空。';
  const raw = el('pre', 'preview-file', source);
  const table = text && tableData(text);
  const bytes = `${size.toLocaleString('zh-CN')} 字节`;
  if (!table) return el('div', '', el('p', 'file-size muted', bytes), raw);
  const view = tableView(table);
  raw.hidden = true;
  const switcher = button(
    '查看原文',
    () => {
      raw.hidden = !raw.hidden;
      view.hidden = !raw.hidden;
      switcher.textContent = raw.hidden ? '查看原文' : '查看表格';
    },
    'text-link',
  );
  const label = `${table.rows.length} 条记录 · ${table.names.length} 列 · ${bytes}`;
  return el(
    'div',
    '',
    el('div', 'section-heading', el('span', 'muted', label), switcher),
    view,
    raw,
  );
}

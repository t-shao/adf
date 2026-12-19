import { expect, it, vi } from 'vitest';
import { serveRecall } from '../src/host/memory/transport.js';

it('[os-agent] exposes only the scoped Recall capability during one session', async () => {
  const recall = vi.fn((id: unknown) => (id === 'M1' ? 'approved detail' : undefined));
  const tool = { name: 'recall', annotations: { readOnlyHint: true } };
  const server = await serveRecall(tool, recall);
  const post = (message: unknown, url = server.url, headers: Record<string, string> = {}) =>
    fetch(url, { method: 'POST', headers, body: JSON.stringify(message) });
  const send = async (method: string, params: object) => {
    const response = await post({ jsonrpc: '2.0', id: 1, method, params });
    expect(response.status).toBe(200);
    return await response.json();
  };
  const read = (args: object) => send('tools/call', { name: 'recall', arguments: args });
  try {
    expect((await post({}, `${server.url}x`)).status).toBe(403);
    expect((await post({}, server.url, { origin: 'https://example.invalid' })).status).toBe(403);
    expect((await fetch(server.url)).status).toBe(405);
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect(
      (
        await post({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: '文'.repeat(7000) },
        })
      ).status,
    ).toBe(413);
    expect((await send('tools/list', {})).result.tools).toEqual([tool]);
    expect((await send('resources/read', { uri: 'file:///secret' })).error.code).toBe(-32601);
    expect(recall).not.toHaveBeenCalled();
    for (const args of [
      { id: 'M1', query: 'all' },
      { id: 'M2' },
      { id: '../feedback' },
      { ids: ['M1'] },
    ]) {
      expect((await read(args)).result.isError).toBe(true);
    }
    expect(
      (await send('tools/call', { name: 'retain', arguments: { id: 'M1' } })).result.isError,
    ).toBe(true);
    expect((await read({ id: 'M1' })).result.content).toEqual([
      { type: 'text', text: 'approved detail' },
    ]);
  } finally {
    server.close();
  }
  await expect(read({ id: 'M1' })).rejects.toThrow();
});

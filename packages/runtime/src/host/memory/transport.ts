import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

interface Request {
  method: string;
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> };
}

/** One loopback capability per process, no user-selected URL, bank or query language. */
export async function serveRecall(
  tool: { name: string },
  recall: (id: unknown) => string | undefined,
  log?: (event: 'initialize' | 'listed') => void,
) {
  const path = `/${randomBytes(32).toString('hex')}`;
  function dispatch({ method, params }: Request) {
    if (method === 'initialize') {
      log?.('initialize');
      return {
        protocolVersion: params?.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'memory', version: '1.0.0' },
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') {
      log?.('listed');
      return { tools: [tool] };
    }
    if (method !== 'tools/call') return undefined;
    const args = params?.arguments;
    const valid =
      params?.name === tool.name &&
      !!args &&
      typeof args === 'object' &&
      Object.keys(args).length === 1 &&
      Object.hasOwn(args, 'id');
    const text = recall(valid ? args.id : undefined);
    if (text === undefined) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Unknown catalog entry or quota exhausted.' }],
      };
    }
    return { content: [{ type: 'text', text }] };
  }

  let host: string;
  const server = createServer(
    { requestTimeout: 5000, headersTimeout: 5000 },
    async (request, response) => {
      const end = (status: number) => response.writeHead(status).end();
      if (
        request.url !== path ||
        request.headers.origin !== undefined ||
        request.headers.host !== host
      )
        return end(403);
      if (request.method !== 'POST') return end(405);
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 16384) return end(413);
          chunks.push(chunk);
        }
        const message = JSON.parse(Buffer.concat(chunks).toString());
        if (message?.jsonrpc !== '2.0') return end(400);
        if (message.id === undefined) return end(202);
        const result = dispatch(message);
        const reply =
          result === undefined
            ? { error: { code: -32601, message: 'Method not found' } }
            : { result };
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }));
      } catch {
        end(400);
      }
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Memory tool unavailable');
  }
  host = `127.0.0.1:${address.port}`;
  return {
    url: `http://${host}${path}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

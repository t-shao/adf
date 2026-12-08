import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import type { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import { RpcFault, type RpcMethodHandler, RpcServer, StdioRpcTransport } from '@adf/protocol';
import type { OwnerLock } from '../storage/owner-lock.js';

function removeSocket(path: string): void {
  try {
    if (!lstatSync(path).isSocket()) {
      throw new Error('Refusing to remove a non-socket at driver.sock');
    }
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

export async function listenOwnerSocket(
  owner: OwnerLock,
  handler: RpcMethodHandler,
): Promise<Server> {
  owner.assertHeld();
  removeSocket(owner.socketPath);
  const server = createServer({ allowHalfOpen: true }, socket => {
    void new StdioRpcTransport(new RpcServer(handler), socket, socket).serve().then(
      () => socket.end(),
      () => socket.destroy(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(owner.socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  chmodSync(owner.socketPath, 0o600);
  return server;
}

function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

export async function connectOwnerSocket(path: string, timeoutMs = 2000): Promise<Socket> {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      return await connect(path);
    } catch (error) {
      if (
        !['ENOENT', 'ECONNREFUSED', 'EAGAIN'].includes((error as NodeJS.ErrnoException).code ?? '')
      ) {
        throw error;
      }
      await setTimeout(25);
    }
  } while (performance.now() < deadline);
  throw new RpcFault('driver_busy');
}

export async function proxyStdio(socket: Socket, input: Readable, output: Writable): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    input.once('error', reject);
    socket.once('end', resolve);
    input.pipe(socket);
    socket.pipe(output, { end: false });
  });
}

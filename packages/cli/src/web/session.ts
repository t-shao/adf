import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function send(
  response: ServerResponse,
  status: number,
  body: string | Buffer,
  type = 'text/plain; charset=utf-8',
) {
  response.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  response.end(body);
}

export function exactOrigin(request: IncomingMessage): boolean {
  return (
    request.headersDistinct.origin?.length === 1 &&
    request.headers.origin === `http://${request.headers.host}`
  );
}

export function hasOwnerSession(request: IncomingMessage, hosts: readonly string[], token: string) {
  const value = request.headers['x-adf-session-token'];
  if (
    request.headersDistinct.host?.length !== 1 ||
    !hosts.includes(request.headers.host ?? '') ||
    request.headersDistinct['x-adf-session-token']?.length !== 1 ||
    typeof value !== 'string' ||
    (request.headers.origin !== undefined && !exactOrigin(request))
  )
    return false;
  const supplied = Buffer.from(value);
  const secret = Buffer.from(token);
  return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}

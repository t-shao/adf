import type { IncomingMessage, ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import { inspectorRequest } from '../src/web/inspector.js';
import type { WorkflowHostStatus } from '../src/workflow-host.js';

const host = '127.0.0.1:8080';
const published = '1'.repeat(64);
const artifact = {
  id: 'internal-artifact',
  version: 1,
  digest: published,
  kind: 'file' as const,
  producerAttemptId: 'internal-attempt',
  parents: [],
};
const state: WorkflowHostStatus = {
  workflow: 'bug-triage',
  runId: 'internal-run-id',
  status: 'verified',
  executions: { truncated: false, entries: ['completed'] },
  outputs: [{ kind: 'candidate', ref: artifact }],
};

async function route(
  method: string,
  url: string,
  headers: Record<string, string> = {},
  duplicateToken = false,
  run: WorkflowHostStatus = state,
  allowDecisions = false,
) {
  const callbacks = {
    hosts: [host],
    token: 'owner-token',
    status: vi.fn(async () => run),
    ...(allowDecisions ? { decide: vi.fn(async () => run) } : {}),
    artifact: vi.fn(() => Buffer.from('result')),
  };
  const incoming = {
    url,
    method,
    headers,
    headersDistinct: {
      ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]])),
      ...(duplicateToken ? { 'x-adf-session-token': ['owner-token', 'owner-token'] } : {}),
    },
  } as IncomingMessage;
  const writeHead = vi.fn();
  const end = vi.fn();
  const setHeader = vi.fn();
  await inspectorRequest(
    incoming,
    { writeHead, end, setHeader } as unknown as ServerResponse,
    callbacks,
  );
  return {
    status: writeHead.mock.calls[0]?.[0],
    headers: writeHead.mock.calls[0]?.[1],
    body: end.mock.calls[0]?.[0],
    setHeader,
    callbacks,
  };
}

it('serves only a local read-only projection and hides internal run IDs', async () => {
  const headers = { host, 'x-adf-session-token': 'owner-token' };
  const old = await route('GET', '/api/native/status', headers);
  expect(old.status).toBe(404);
  expect(old.callbacks.status).not.toHaveBeenCalled();
  const page = await route('GET', '/', { host });
  expect(page.status).toBe(200);
  expect(page.body.toString()).toContain('ADF Inspector');
  const result = await route('GET', '/api/workflow/status', headers);
  expect(result.status).toBe(200);
  expect(result.headers['Cache-Control']).toBe('no-store');
  expect(JSON.parse(result.body)).toEqual({
    workflow: 'bug-triage',
    status: 'verified',
    pendingApproval: false,
    executions: { truncated: false, entries: ['completed'] },
    outputs: [{ label: 'Candidate', digest: published }],
  });
  expect((await route('POST', '/api/workflow/decide', headers)).status).toBe(405);
  expect(
    (
      await route('GET', '/api/workflow/status', {
        ...headers,
        origin: 'https://elsewhere.invalid',
      })
    ).status,
  ).toBe(403);
  expect(
    (await route('GET', '/api/workflow/status', { ...headers, host: 'rebind.invalid' })).status,
  ).toBe(403);
  expect((await route('GET', '/api/workflow/status', { host })).status).toBe(403);
  expect((await route('GET', '/api/workflow/status', headers, true)).status).toBe(403);
});

it('shows the release pin in read-only status but requires approval access for the actual texts', async () => {
  const headers = { host, 'x-adf-session-token': 'owner-token' };
  const pending: WorkflowHostStatus = {
    workflow: 'bug-triage',
    status: 'waiting_approval',
    executions: state.executions,
    runId: 'private-run',
    releases: { fix: published },
    approval: {
      id: 'owner-approval',
      value: {
        kind: 'agent_execution',
        runner: { id: 'codex', version: 1 },
        step: 'fix',
        model: 'fixture',
        permissions: 'read-only',
        inputs: ['diagnosis'],
        prompt: 'private prompt',
        skills: ['private Skill'],
        memories: ['private fact'],
      },
    },
  };
  const status = await route('GET', '/api/workflow/status', headers, false, pending);
  expect(JSON.parse(status.body).releases).toEqual(pending.releases);
  expect(status.body).not.toMatch(/private|owner-approval/);
  const review = await route('GET', '/api/workflow/status', headers, false, pending, true);
  expect(JSON.parse(review.body).review.agent).toMatchObject({
    prompt: 'private prompt',
    skills: ['private Skill'],
    memories: ['private fact'],
  });
});

it('downloads an authenticated published output, not an arbitrary CAS digest', async () => {
  const headers = { host, 'x-adf-session-token': 'owner-token' };
  const result = await route('GET', `/api/workflow/artifact/${published}`, headers);
  expect(result.status).toBe(200);
  expect(result.body.toString()).toBe('result');
  expect(result.setHeader).toHaveBeenCalledWith(
    'Content-Disposition',
    'attachment; filename="adf-output"',
  );
  const hidden = await route('GET', `/api/workflow/artifact/${'0'.repeat(64)}`, headers);
  expect(hidden.status).toBe(404);
  expect(hidden.callbacks.artifact).not.toHaveBeenCalled();
});

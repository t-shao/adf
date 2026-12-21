import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { ReceiptStore } from '../src/storage/receipt-store.js';

function journals() {
  const dir = mkdtempSync(join(tmpdir(), 'adf-guidance-'));
  const roles = ['fix', 'diagnose'];
  const db = join(dir, 'receipts.sqlite');
  const first = new ReceiptStore(db);
  const second = new ReceiptStore(db);
  onTestFinished(() => {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    first,
    second,
    writer: first.guidance('run', roles, true),
    reader: second.guidance('run', roles),
  };
}

it('preserves a claim across disconnects, even an empty one, and scopes delivery by role', () => {
  const { writer, reader, second } = journals();
  expect(writer.claim('diagnose', 'analysis')).toEqual([]);
  const message = { key: 'one', text: 'Try a smaller diff' };
  const first = reader.send(message);
  expect(writer.send(message)).toEqual(first);
  expect(() => reader.send({ ...message, text: 'Other' })).toThrow(/idempotency/);
  const next = writer.send({ ...message, key: 'two', role: 'diagnose' });
  expect(writer.claim('diagnose', 'analysis')).toEqual([]);
  expect(reader.claim('fix', 'fix-1')).toEqual([{ id: first.id, text: message.text }]);
  expect(reader.claim('fix', 'fix-2')).toEqual([]);
  expect(writer.claim('fix', 'fix-1')).toEqual([{ id: first.id, text: message.text }]);
  expect(writer.claim('diagnose', 'retry')).toEqual([{ id: next.id, text: message.text }]);
  expect(() => writer.claim('diagnose', 'fix-1')).toThrow(/identity/);
  expect(() => second.guidance('other', ['fix', 'diagnose'])).toThrow(/scope/);
  expect(() => writer.send({ ...message, key: 'bad', role: 'verify' })).toThrow(/recipient/);
  reader.close();
  expect(writer.send(message)).toEqual(first);
  expect(() => writer.send({ ...message, key: 'late' })).toThrow(/closed/);
  expect(reader.read()).toMatchObject({
    closed: true,
    messages: [
      { role: 'fix', state: 'undelivered', call: 1 },
      { role: 'diagnose', state: 'undelivered', call: 2 },
    ],
  });
});

it('bounds pending suggestions and refuses new messages when cancellation is durable', () => {
  const { writer, reader, first } = journals();
  for (let index = 0; index < 8; index++) writer.send({ key: String(index), text: '意见' });
  expect(() => reader.send({ key: 'more', text: 'more' })).toThrow(/limit/);
  expect(() => reader.send({ key: 'long', text: '语'.repeat(700) })).toThrow(/Invalid/);
  expect(reader.claim('fix', 'fix-1')).toHaveLength(8);
  first.requestCancellation('run');
  expect(() => writer.send({ key: 'cancelled', text: 'x' })).toThrow(/closed/);
});

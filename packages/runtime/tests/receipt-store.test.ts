import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ReceiptStore } from '../src/storage/receipt-store.js';

const binding = { key: 'activation', inputDigest: 'input', manifestDigest: 'manifest' };

describe('durable receipts', () => {
  it('refuses older databases before writing schema or creating sidecars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-format-'));
    try {
      const path = join(dir, 'receipts.sqlite');
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE native_task_receipts (id TEXT PRIMARY KEY)');
      db.close();
      const bytes = readFileSync(path);
      for (const readOnly of [true, false]) {
        expect(() => new ReceiptStore(path, readOnly)).toThrow(/new state directory/);
        expect(readFileSync(path).equals(bytes)).toBe(true);
        expect(readdirSync(dir)).toEqual(['receipts.sqlite']);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists claim, completion and revision-bound decisions across fresh processes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-receipts-'));
    const path = join(dir, 'rx.sqlite');
    // Six separate processes exercise durability. Only load storage in each child.
    const moduleUrl = new URL('../dist/storage/receipt-store.js', import.meta.url).href;
    const run = (code: string) => {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { ReceiptStore } from ${JSON.stringify(moduleUrl)};
        import assert from 'node:assert/strict';
        const db = new ReceiptStore(${JSON.stringify(path)});
        const b = ${JSON.stringify(binding)};
        ${code}
        db.close();
      `,
        ],
        { encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
    };
    try {
      run(`
        const claim = (runId, seq) => {
          const key = runId + seq;
          db.claimProcess({...b,key}, {
            runId, attemptId: key, intentId: key, envelopeDigest: 'envelope',
            runner: {id:'shell-exec',version:1},
          });
          return key;
        };
        for (let seq = 0; seq < 21; seq += 1) claim('target', seq);
        db.markExternalUnknown('target', 'target20');
        claim('other', 0);
        const history = db.recentProcesses('target');
        assert.deepEqual(history, {
          truncated:true, entries:['needs_recovery',...Array(19).fill('not_confirmed')],
        });
        assert.deepEqual(db.recentProcesses('other'), {
          truncated:false, entries:['not_confirmed'],
        });
      `);
      run(`
        const inbox = db.guidance('target', ['generate'], true);
        inbox.send({key:'issue',text:'Try the other order'});
        assert.equal(inbox.claim('generate', 'target20').length, 1);
      `);
      run(`
        const inbox = db.guidance('target', ['generate']);
        assert.equal(inbox.claim('generate', 'target20')[0].text, 'Try the other order');
        assert.equal(inbox.read().messages[0].state, 'uncertain');
        assert.deepEqual(inbox.claim('generate', 'next'), []);
      `);
      run("assert.equal(db.claimTask(b).state, 'new');");
      run(`
        assert.equal(db.claimTask(b).state, 'pending');
        assert.throws(() => db.claimTask({...b,inputDigest:'changed'}), /conflict/);
        db.markTaskUnknown(b);
        assert.equal(db.claimTask(b).state, 'unknown');
        assert.throws(() => db.finishTask(b, NaN));
        db.finishTask(b, {b:1,a:2});
        db.recordDecision(b, 'r1', 'accept');
      `);
      run(`
        assert.deepEqual(db.claimTask(b), {state:'completed',id:b.key,result:{a:2,b:1}});
        assert.deepEqual(db.taskKeys().slice(-3), ['target20','other0',b.key]);
        assert.deepEqual(db.completedResult(b.key), {a:2,b:1});
        assert.equal(db.completedResult('target20'), undefined);
        assert.deepEqual(db.launches('target'), []);
        db.finishTask(b, {a:2,b:1});
        assert.throws(() => db.finishTask(b, 4), /conflict/);
        assert.equal(db.readDecision(b, 'r1'), 'accept');
        assert.equal(db.readDecision(b, 'r2'), undefined);
        db.recordDecision(b,'r1','accept');
        assert.throws(() => db.recordDecision(b,'r1','reject'), /conflict/);
        assert.throws(() => db.readDecision({...b,manifestDigest:'changed'},'r1'), /conflict/);
      `);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

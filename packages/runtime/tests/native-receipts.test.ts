import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const binding = { key: 'activation', inputDigest: 'input', manifestDigest: 'manifest' };

describe('native durable receipts', () => {
  it('persists claim, completion and revision-bound decisions across fresh processes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adf-receipts-'));
    const path = join(dir, 'rx.sqlite');
    const run = (code: string) => {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { NativeReceipts } from ${JSON.stringify(new URL('../src/native/receipts.ts', import.meta.url).href)};
        import assert from 'node:assert/strict';
        const db = new NativeReceipts(${JSON.stringify(path)});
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

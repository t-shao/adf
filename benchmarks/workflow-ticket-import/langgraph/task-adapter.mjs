import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalJson,
  computeCanonicalDigest as hash,
} from '../../../packages/kernel/dist/index.js';

export function taskAdapter(path) {
  const db = new DatabaseSync(path);
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, binding TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT)',
  );
  const lookup = db.prepare('SELECT * FROM tasks WHERE id=?');
  function get(id, binding) {
    const row = lookup.get(id);
    assert(row, 'unknown task');
    assert.equal(row.binding, canonicalJson(binding), 'task binding mismatch');
    if (row.status !== 'accepted' || !row.receipt)
      throw new Error('task outcome unknown: do not rerun');
    return row.receipt;
  }
  async function submit(binding, execute, afterAccept) {
    const id = hash(['ticket-import/v1', binding]);
    if (
      !db
        .prepare("INSERT OR IGNORE INTO tasks VALUES (?,?,'running',NULL)")
        .run(id, canonicalJson(binding)).changes
    )
      return get(id, binding);
    const receipt = await execute();
    assert.equal(
      db
        .prepare("UPDATE tasks SET status='accepted',receipt=? WHERE id=? AND status='running'")
        .run(receipt, id).changes,
      1,
    );
    afterAccept?.();
    return get(id, binding);
  }
  return {
    submit,
    get,
    close: () => db.close(),
    rows: () => db.prepare('SELECT * FROM tasks ORDER BY id').all(),
  };
}

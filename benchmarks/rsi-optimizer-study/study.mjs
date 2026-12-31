import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalJson,
  computeCanonicalDigest as digest,
} from '../../packages/kernel/dist/index.js';
import { checkSplit } from '../../packages/runtime/dist/host/index.js';
import { classifyEditBudget } from './metrics.mjs';

// Workload.key, rows, width, repeats and SHA-256 of Workload.source from
// examples/native-compiler/workloads.py (SEEDS and PAIRS). No Python needed offline.
const workloads = {
  'histogram-64': [
    1024,
    8192,
    8,
    '4f807f73fa20275e03d686712d4982eb77f2ff7681dbcff33cd0c2dc9b040be9',
  ],
  'histogram-128': [
    1024,
    8192,
    8,
    'd161cd8581db7b801a347f671f5d705de936170ace495a667f556a379f71d2bd',
  ],
  'matmul-64': [160, 192, 64, 'eca21267e484a214e6ef648b005913970ead402e2ff2cc7f9593522a568e53cf'],
  'matmul-96': [160, 192, 48, 'cb6cb4bb487df4c3834bcef4fa79c9fccbc3757e78ffcc1a56bdf5610ae3581a'],
  'histogram-32': [
    1024,
    8192,
    8,
    'f3ad0a0faf77aefa6ab5cd0eff3bf970652e5f2dd0f612e438aa9f3022ef32a2',
  ],
  'matmul-128': [160, 192, 32, 'bdd8dc3f4ad79d94e16699a880e3ecca190246069c1ce505f154bc1fe86e2ed2'],
  'conv1d-5': [1024, 4096, 16, '578f342408913448c343dec8f520acdddd4990a3a0b25e4f780ecd81919de775'],
  'conv1d-9': [1024, 4096, 12, 'd6993a32f9d6a22ef1c66d6eca9aa399cce70621dc40b95b969ec1aee6069489'],
  'boxfilter-5': [512, 512, 18, '70b2e73cedd26719044961d574efa1ae5532ca145ae1a9b85fa9aab957433396'],
  'boxfilter-7': [512, 512, 10, '819e797ba8b6bf3aff8fa737c8ca1f40a7c5d09b099f4b9f2c61dd4cd023ad8a'],
};

// Match workloads.py byte-for-byte for the original families. Exp-2 adds conv1d locally.
const header = `#include <cstdint>

// row-major, non-overlapping buffers. rows 1..2048. Inputs can be unaligned.
extern "C" void kernel(const uint8_t* input, const uint8_t* weights,
                       uint32_t* output, int rows, int width) {
`;
const kernels = {
  histogram: `    // One histogram per row. width 1..16384. Often >= 85% of the bytes are zero.
    // Use the high bits of each byte. weights is unused.
    constexpr int bins = @size@;
    for (int row = 0; row < rows; ++row) {
        uint32_t* counts = output + row * bins;
        for (int bin = 0; bin < bins; ++bin) counts[bin] = 0;
        for (int col = 0; col < width; ++col) {
            const unsigned bin = (input[row * width + col] * bins) >> 8;
            ++counts[bin];
        }
    }
`,
  matmul: `    // Dense uint8 product (rows x width) by (width x columns). width 1..1024.
    // Every input byte is in [0,255]. All exact sums fit uint32_t.
    constexpr int columns = @size@;
    for (int row = 0; row < rows; ++row) {
        for (int col = 0; col < columns; ++col) {
            uint32_t total = 0;
            for (int inner = 0; inner < width; ++inner) {
                total += input[row * width + inner] * weights[inner * columns + col];
            }
            output[row * columns + col] = total;
        }
    }
`,
  conv1d: `    // Horizontal triangular convolution with replicated edges. weights is unused.
    // width 1..16384. The largest sum is 255 * 25 for nine taps.
    constexpr int taps = @size@;
    constexpr int radius = taps / 2;
    for (int row = 0; row < rows; ++row) {
        for (int col = 0; col < width; ++col) {
            uint32_t sum = 0;
            for (int dx = -radius; dx <= radius; ++dx) {
                int x = col + dx;
                if (x < 0) x = 0;
                if (x >= width) x = width - 1;
                const int distance = dx < 0 ? -dx : dx;
                sum += input[row * width + x] * (radius + 1 - distance);
            }
            output[row * width + col] = sum;
        }
    }
`,
  boxfilter: `    // Square box average with replicated edges and floor rounding.
    // width 1..2048. One output per input pixel. weights is unused.
    constexpr int side = @size@;
    constexpr int radius = side / 2;
    for (int row = 0; row < rows; ++row) {
        for (int col = 0; col < width; ++col) {
            uint32_t sum = 0;
            for (int dy = -radius; dy <= radius; ++dy) {
                int y = row + dy;
                if (y < 0) y = 0;
                if (y >= rows) y = rows - 1;
                for (int dx = -radius; dx <= radius; ++dx) {
                    int x = col + dx;
                    if (x < 0) x = 0;
                    if (x >= width) x = width - 1;
                    sum += input[y * width + x];
                }
            }
            output[row * width + col] = sum / (side * side);
        }
    }
`,
};

export function sample(taskId) {
  assert(Object.hasOwn(workloads, taskId), 'Unknown native workload');
  const [rows, width, repeats, sourceDigest] = workloads[taskId];
  const [family, parameter] = taskId.split('-');
  const size = Number(parameter);
  const source = header + kernels[family].replace('@size@', parameter) + '}\n';
  assert.equal(createHash('sha256').update(source).digest('hex'), sourceDigest, taskId);
  const taskDigest = digest({ taskId, rows, width, repeats, sourceDigest });
  return { taskId, family, size, rows, width, repeats, source, sourceDigest, taskDigest };
}

export function buildStudySplit({
  devFeedback = ['histogram-64', 'histogram-128', 'matmul-64', 'matmul-96'],
  devPareto = [],
  selection = [],
  final = ['boxfilter-5', 'boxfilter-7'],
  useSourceDigestAsTaskDigest = false,
} = {}) {
  assert(devFeedback.length, 'Expected a feedback cohort');
  const development = [...devFeedback, ...devPareto].map(sample);
  const roster = tasks =>
    tasks.map(({ family, taskDigest, sourceDigest }) => ({ family, taskDigest, sourceDigest }));
  const split = {
    development: roster(development),
    selection: roster(selection.map(sample)),
    final: roster(final.map(sample)).map(task =>
      useSourceDigestAsTaskDigest ? { ...task, taskDigest: task.sourceDigest } : task,
    ),
  };
  checkSplit(split, []);
  return { split, development, devFeedback: [...devFeedback], devPareto: [...devPareto] };
}

export class BudgetExhausted extends Error {
  constructor(kind) {
    super(`Study ${kind} budget exhausted`);
  }
}

export class StudyLedger {
  #pending = new Map();

  constructor(directory, limits) {
    for (const kind of ['dev', 'reflect']) {
      assert(Number.isSafeInteger(limits[kind]) && limits[kind] >= 0, 'Invalid study budget');
    }
    this.limits = Object.freeze({ dev: limits.dev, reflect: limits.reflect });
    this.directory = directory;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    // SQLite releases the owner lock on process death. Charges use a separate file.
    this.owner = new DatabaseSync(join(directory, 'owner.sqlite'));
    try {
      this.owner.exec('BEGIN IMMEDIATE');
      this.db = new DatabaseSync(join(directory, 'study.sqlite'));
      this.db.exec(`
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS frozen (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS run_stats (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          elapsedMs INTEGER NOT NULL DEFAULT 0,
          searchRestarts INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO run_stats(id) VALUES (1);
        CREATE TABLE IF NOT EXISTS charges (
          slot INTEGER PRIMARY KEY, kind TEXT NOT NULL, promptDigest TEXT, taskDigest TEXT, result TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS completed_dev ON charges(promptDigest, taskDigest)
          WHERE kind = 'dev' AND result IS NOT NULL;
        CREATE TABLE IF NOT EXISTS proposals (
          sequence INTEGER PRIMARY KEY, promptDigest TEXT NOT NULL, prompt TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS edit_telemetry (
          sequence INTEGER PRIMARY KEY, contiguousEditBytes INTEGER, hunkEditBytes INTEGER,
          hunkCount INTEGER, strictAllowed INTEGER, hunkAllowed INTEGER, falsePositive INTEGER
        );
      `);
      this.freeze('limits', this.limits);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.db?.close();
    this.owner.close();
  }

  read(name) {
    const row = this.db.prepare('SELECT value FROM frozen WHERE name = ?').get(name);
    return row && JSON.parse(row.value);
  }

  freeze(name, value) {
    const encoded = canonicalJson(value);
    this.db.prepare('INSERT OR IGNORE INTO frozen VALUES (?, ?)').run(name, encoded);
    assert.equal(
      this.db.prepare('SELECT value FROM frozen WHERE name = ?').get(name).value,
      encoded,
      `Frozen study changed: ${name}`,
    );
  }

  recordElapsed(ms) {
    assert(Number.isSafeInteger(ms) && ms >= 0, 'Invalid elapsed time');
    this.db.prepare('UPDATE run_stats SET elapsedMs = elapsedMs + ?').run(ms);
  }

  elapsedMs() {
    return this.db.prepare('SELECT elapsedMs FROM run_stats').get().elapsedMs;
  }

  recordSearchRestart() {
    this.db.exec('UPDATE run_stats SET searchRestarts = searchRestarts + 1');
  }

  searchRestarts() {
    return this.db.prepare('SELECT searchRestarts FROM run_stats').get().searchRestarts;
  }

  spent() {
    const count = this.db.prepare('SELECT count(*) AS total FROM charges WHERE kind = ?');
    return { dev: count.get('dev').total, reflect: count.get('reflect').total };
  }

  reserve(kind, promptDigest = null, taskDigest = null) {
    const charge = this.db
      .prepare(`
      INSERT INTO charges(kind, promptDigest, taskDigest)
      SELECT ?, ?, ? WHERE (SELECT count(*) FROM charges WHERE kind = ?) < ?
      RETURNING slot
    `)
      .get(kind, promptDigest, taskDigest, kind, this.limits[kind]);
    if (!charge) throw new BudgetExhausted(kind);
    return charge.slot;
  }

  cached(prompt, taskDigest) {
    const row = this.db
      .prepare(`
      SELECT result FROM charges WHERE kind = 'dev' AND promptDigest = ? AND taskDigest = ?
      AND result IS NOT NULL
    `)
      .get(digest(prompt), taskDigest);
    return row && JSON.parse(row.result);
  }

  async evaluate(prompt, taskDigest, run) {
    const cached = this.cached(prompt, taskDigest);
    if (cached !== undefined) return cached;
    const promptDigest = digest(prompt);
    const key = digest([promptDigest, taskDigest]);
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const slot = this.reserve('dev', promptDigest, taskDigest);
    const execution = Promise.resolve().then(() => run(slot));
    this.#pending.set(key, execution);
    try {
      const result = await execution;
      this.db
        .prepare('UPDATE charges SET result = ? WHERE slot = ?')
        .run(canonicalJson(result), slot);
      return result;
    } finally {
      this.#pending.delete(key);
    }
  }

  async reflect(run) {
    return run(this.reserve('reflect'));
  }

  recordProposal(baseline, prompt) {
    if (prompt === baseline) return;
    const edit = classifyEditBudget(baseline, prompt);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { lastInsertRowid } = this.db
        .prepare('INSERT INTO proposals(promptDigest, prompt) VALUES (?, ?)')
        .run(digest(prompt), prompt);
      this.db
        .prepare('INSERT INTO edit_telemetry VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(
          lastInsertRowid,
          edit.contiguousEditBytes,
          edit.hunkEditBytes,
          edit.hunkCount,
          Number(edit.strictAllowed),
          Number(edit.hunkAllowed),
          Number(edit.falsePositive),
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  proposals() {
    return this.db.prepare('SELECT * FROM proposals ORDER BY sequence').all();
  }

  telemetry() {
    return this.db
      .prepare('SELECT * FROM edit_telemetry ORDER BY sequence')
      .all()
      .map(row => ({
        ...row,
        strictAllowed: Boolean(row.strictAllowed),
        hunkAllowed: Boolean(row.hunkAllowed),
        falsePositive: Boolean(row.falsePositive),
      }));
  }
}

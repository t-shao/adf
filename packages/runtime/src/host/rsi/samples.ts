import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, computeCanonicalDigest as digest } from '@adf/kernel';
import { fields, isDigest, memoryName } from '../feedback/scope.js';
import type { HoldoutPair } from './gate.js';

/** Owner-provided canonical input, original lineage root and task family. */
export interface StudyCase {
  readonly taskDigest: string;
  readonly sourceDigest: string;
  readonly family: string;
}

export interface StudySplit {
  readonly development: readonly StudyCase[];
  readonly selection: readonly StudyCase[];
  readonly final: readonly StudyCase[];
}

const phases = ['development', 'selection', 'final'] as const;

export function checkSplit(
  split: StudySplit,
  evidence: readonly string[],
  cases?: readonly { taskDigest: string }[],
) {
  if (
    !fields(split, phases) ||
    !phases.every(phase => Array.isArray(split[phase])) ||
    !split.development.length ||
    !split.final.length
  )
    throw new Error('Expected development, selection and final rosters');
  const groups = new Map<string, string>();
  const inputs = new Map<string, keyof StudySplit>();
  for (const phase of phases) {
    for (const item of split[phase]) {
      if (
        !fields(item, ['taskDigest', 'sourceDigest', 'family']) ||
        !isDigest(item.taskDigest) ||
        !isDigest(item.sourceDigest) ||
        !memoryName(item.family) ||
        inputs.has(item.taskDigest)
      )
        throw new Error('Invalid or repeated study sample');
      inputs.set(item.taskDigest, phase);
      for (const group of [item.taskDigest, item.sourceDigest, `family:${item.family}`]) {
        if (groups.has(group) && groups.get(group) !== phase)
          throw new Error('Study family or source crosses partitions');
        groups.set(group, phase);
      }
    }
  }
  if (
    evidence.some(task => inputs.get(task) !== 'development') ||
    (cases &&
      (cases.length !== split.final.length ||
        cases.some((item, index) => item.taskDigest !== split.final[index]!.taskDigest)))
  )
    throw new Error('Development or final sample roster changed');
}

export function hasRsiTable(db: DatabaseSync, table: 'rsi_events' | 'rsi_samples') {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
  );
}

/** Single project-wide allocation index. Preserve consumed v1 task identities on upgrade.
 * Existing events retain their canonical bytes and owner approval IDs. */
export function initializeSamples(db: DatabaseSync) {
  if (hasRsiTable(db, 'rsi_samples')) return;
  db.exec(`CREATE TABLE rsi_samples(
    task TEXT PRIMARY KEY, phase TEXT NOT NULL, source TEXT, family TEXT, proposal TEXT, spec TEXT,
    started INTEGER NOT NULL DEFAULT 0, receipt TEXT, proof TEXT);
    CREATE INDEX sample_spec ON rsi_samples(spec);
    CREATE INDEX sample_family ON rsi_samples(family);
    CREATE INDEX sample_source ON rsi_samples(source);
    INSERT OR IGNORE INTO feedback_inputs(task,source)
      SELECT DISTINCT json_extract(role.value,'$.scope.taskDigest'),''
      FROM runs,json_each(runs.snapshots) role
      WHERE json_extract(role.value,'$.scope.taskDigest') IS NOT NULL;`);
  if (hasRsiTable(db, 'rsi_events'))
    db.exec(`INSERT OR IGNORE INTO rsi_samples(task,phase,proposal,started,spec)
      SELECT json_extract(test.value,'$.taskDigest'),'final',event.id,1,json_extract(test.value,'$.plan.gate.evalSpecDigest')
      FROM rsi_events event,json_each(event.body,'$.tests') test WHERE event.kind='proposal'
      ORDER BY event.seq`);
}

export function assertDevelopment(db: DatabaseSync, task?: string, source?: string, spec?: string) {
  if (!hasRsiTable(db, 'rsi_samples')) return;
  if (
    db
      .prepare(`SELECT 1 FROM rsi_samples WHERE phase!='development' AND
    (task IN (?,?) OR source IN (?,?) OR spec=?) LIMIT 1`)
      .get(task ?? null, source ?? null, task ?? null, source ?? null, spec ?? null)
  )
    throw new Error('Reserved selection or final sample cannot become development feedback');
  if (
    task &&
    source &&
    db
      .prepare("SELECT 1 FROM rsi_samples WHERE phase='development' AND task=? AND source!=?")
      .get(task, source)
  )
    throw new Error('Development source differs from the declared lineage');
}

/** Called only under the existing project write transaction. */
export function allocate(
  db: DatabaseSync,
  split: StudySplit | undefined,
  tasks: readonly string[],
  proposal?: string,
) {
  const prior = db.prepare(`SELECT 1 FROM rsi_samples WHERE
    (phase!=$phase AND (task IN ($task,$source) OR source IN ($task,$source) OR family=$family))
    OR (task=$task AND (source IS NOT $source OR family IS NOT $family))
    OR ($phase='final' AND proposal IS NOT NULL AND proposal IS NOT $proposal AND
       (task IN ($task,$source) OR source IN ($task,$source))) LIMIT 1`);
  const put = db.prepare(`INSERT INTO rsi_samples(task,phase,source,family,proposal)
    VALUES($task,$phase,$source,$family,$proposal)
    ON CONFLICT(task) DO UPDATE SET proposal=coalesce(proposal,excluded.proposal)`);
  const entry = db.prepare('SELECT source FROM feedback_inputs WHERE task=?');
  const seen = db.prepare(`SELECT 1 FROM feedback WHERE json_extract(body,'$.taskDigest') IN (?,?)
    UNION ALL SELECT 1 FROM feedback_inputs WHERE source IN (?,?) OR task IN (?,?) LIMIT 1`);
  for (const phase of phases) {
    const cases = split
      ? split[phase]
      : phase === 'final'
        ? tasks.map(taskDigest => ({ taskDigest, sourceDigest: null, family: null }))
        : [];
    for (const { taskDigest: task, sourceDigest: source, family } of cases) {
      const values = {
        $phase: phase,
        $task: task,
        $source: source,
        $family: family,
        $proposal: phase === 'final' ? (proposal ?? null) : null,
      };
      const linked = entry.get(task);
      if (linked?.source && source && linked.source !== source)
        throw new Error('Declared study source differs from recorded input');
      if (prior.get(values)) throw new Error('Sample already reserved or partition changed');
      if (phase !== 'development' && seen.get(task, source, task, source, task, source))
        throw new Error('Sample overlaps development evidence');
      put.run(values);
    }
  }
}

export function beginTrial(db: DatabaseSync, proposal: string, task: string) {
  const row = db
    .prepare('SELECT started,receipt,proof FROM rsi_samples WHERE proposal=? AND task=?')
    .get(proposal, task);
  if (!row) throw new Error('Unknown final sample reservation');
  if (row.receipt) {
    const pair: HoldoutPair = JSON.parse(String(row.receipt));
    if (digest([pair.baseline, pair.proposed]) !== row.proof)
      throw new Error('Invalid cached final receipt');
    return { pair };
  }
  if (row.started) return { recover: true };
  db.prepare('UPDATE rsi_samples SET started=1 WHERE task=? AND proposal=?').run(task, proposal);
  return { recover: false };
}

export function saveReceipt(db: DatabaseSync, proposal: string, task: string, pair: HoldoutPair) {
  const proof = digest([pair.baseline, pair.proposed]);
  const result = db
    .prepare(`UPDATE rsi_samples SET receipt=?,proof=?
    WHERE task=? AND proposal=? AND started=1 AND (proof IS NULL OR proof=?)`)
    .run(canonicalJson(pair), proof, task, proposal, proof);
  if (!result.changes) throw new Error('Conflicting final receipt');
}

export function closeTrial(
  db: DatabaseSync,
  proposal: string,
  task: string,
  proof: string,
  strict: boolean,
) {
  const result = db
    .prepare(`UPDATE rsi_samples SET receipt=NULL,started=1,proof=?
    WHERE task=? AND proposal=? AND ((started=0 AND ?=0) OR proof=?)`)
    .run(proof, task, proposal, Number(strict), proof);
  if (!result.changes) throw new Error('Missing or conflicting final receipt');
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sharedOptions, privateDirectory, writeReport } from './live.mjs';

const armNames = ['B0', 'B1', 'B2', 'B3'];

function summarizeDevelopment({ sequence, scores, hardPassed }) {
  const values = Object.values(scores);
  const measured = values.filter(score => score !== null);
  const passed = Object.values(hardPassed).filter(Boolean).length;
  return {
    sequence,
    total: values.length,
    measured: measured.length,
    passed,
    passRate: passed / values.length,
    mean: measured.length
      ? measured.reduce((sum, score) => sum + score, 0) / measured.length
      : null,
  };
}

function summarizeFinal(results) {
  const tasks = results.map(({ taskId, baseline, proposed }) => {
    const paired = baseline.hardGatePassed && proposed.hardGatePassed;
    const ratio = paired ? proposed.speedup / baseline.speedup : null;
    if (paired) assert(Number.isFinite(ratio) && ratio > 0, 'Invalid paired speedup');
    return {
      taskId,
      baselinePassed: baseline.hardGatePassed,
      proposedPassed: proposed.hardGatePassed,
      baselineSpeedup: baseline.speedup,
      proposedSpeedup: proposed.speedup,
      ratio,
      delta: paired ? ratio - 1 : null,
    };
  });
  const total = tasks.length;
  const baselinePassed = tasks.filter(task => task.baselinePassed).length;
  const proposedPassed = tasks.filter(task => task.proposedPassed).length;
  const paired = tasks.filter(task => task.ratio !== null);
  const logSum = paired.reduce((sum, task) => sum + Math.log(task.ratio), 0);
  return {
    tasks,
    total,
    baselinePassed,
    proposedPassed,
    baselinePassRate: total ? baselinePassed / total : null,
    proposedPassRate: total ? proposedPassed / total : null,
    paired: paired.length,
    geomMeanRatio: paired.length ? Math.exp(logSum / paired.length) : null,
    worstTaskDelta: paired.length ? Math.min(...paired.map(task => task.delta)) : null,
  };
}

export function summarizeExp2(armReports) {
  const arms = armReports.map(report => {
    const { arm, status, verdict, budgetSpent, elapsedMs, editTelemetry, finalRuns } = report;
    const development = report.developmentResults.map(summarizeDevelopment);
    const selected = development.find(row => row.sequence === report.sequence) ?? null;
    return {
      arm,
      status,
      verdict: verdict ?? null,
      budgetSpent,
      elapsedMs,
      development: { baseline: development[0], selected, candidates: development.slice(1) },
      editTelemetry,
      finalRuns,
      final: summarizeFinal(report.finalResults),
    };
  });
  return { arms };
}

function markdown({ arms }) {
  const rows = [
    '| 臂 | 状态 / 裁决 | 开发 / 反思 | 秒 | 开发基线 | 开发入选 | 连续 / 多区段字节 | 误伤率 | 终测基线 | 终测提案 | 双通过 | 几何均比 | 最差变化 |',
    '| --- | --- | --- | ---: | --- | --- | --- | ---: | --- | --- | ---: | ---: | ---: |',
  ];
  const dev = row => (row ? `${row.passed}/${row.total} · ${row.mean?.toFixed(2) ?? '—'}` : '—');
  for (const {
    arm,
    status,
    verdict,
    budgetSpent,
    elapsedMs,
    development,
    editTelemetry,
    final,
  } of arms) {
    const edits = editTelemetry.entries.map(
      entry => `${entry.contiguousEditBytes}/${entry.hunkEditBytes}`,
    );
    const values = [
      arm,
      verdict ? `${status} / ${verdict}` : status,
      `${budgetSpent.dev}/${budgetSpent.reflect}`,
      (elapsedMs / 1000).toFixed(1),
      dev(development.baseline),
      dev(development.selected),
      edits.join(', ') || '—',
      `${(editTelemetry.falsePositiveRate * 100).toFixed(1)}%`,
      `${final.baselinePassed}/${final.total}`,
      `${final.proposedPassed}/${final.total}`,
      final.paired,
      final.geomMeanRatio?.toFixed(3) ?? '—',
      final.worstTaskDelta === null ? '—' : `${(final.worstTaskDelta * 100).toFixed(2)}%`,
    ];
    rows.push(`| ${values.join(' | ')} |`);
  }
  return rows.join('\n') + '\n';
}

function argumentsForExp2() {
  const { values } = parseArgs({
    options: {
      ...sharedOptions,
      arms: { type: 'string', default: armNames.join(',') },
      'markdown-out': { type: 'string' },
      'dev-budget': { type: 'string', default: '24' },
      'reflect-budget': { type: 'string', default: '4' },
      'dev-feedback': { type: 'string', default: 'histogram-64,histogram-128,matmul-64,matmul-96' },
      'dev-pareto': { type: 'string', default: 'histogram-32,matmul-128' },
      final: { type: 'string', default: 'boxfilter-5,boxfilter-7,conv1d-5,conv1d-9' },
    },
  });
  assert(values.python, 'Expected --python');
  assert(values.preflight || values['state-dir'], 'Expected --state-dir');
  const arms = values.arms.split(',').map(name => name.trim());
  assert(
    arms.every(name => armNames.includes(name)) && new Set(arms).size === arms.length,
    'Invalid --arms',
  );
  for (const key of ['dev-budget', 'reflect-budget']) {
    assert(
      /^\d+$/.test(values[key]) && Number.isSafeInteger(Number(values[key])),
      `Invalid --${key}`,
    );
  }
  const args = [];
  for (const key of [
    'python',
    'model',
    'reflection-model',
    'dev-feedback',
    'dev-pareto',
    'final',
    'minibatch',
    'min-improvement',
  ]) {
    if (values[key] !== undefined) args.push(`--${key}`, values[key]);
  }
  return { values, arms, args };
}

function runLive(args) {
  const script = fileURLToPath(new URL('./live.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    process.stdout.write(child.stdout);
    process.exitCode = child.status ?? 1;
    return;
  }
  return JSON.parse(child.stdout);
}

function main() {
  const { values, arms, args } = argumentsForExp2();
  const directory = values['state-dir'] && privateDirectory(resolve(values['state-dir']));
  const summary = values.preflight
    ? runLive([...args, '--preflight'])
    : runArms(directory, arms, args, values);
  if (!summary) return;
  const json = JSON.stringify(summary, null, 2) + '\n';
  if (values.out) writeReport(values.out, json);
  process.stdout.write(json);
}

function runArms(directory, arms, args, values) {
  const reports = [];
  const budgets = {
    B0: ['6', '0'],
    B1: ['12', '1'],
    B2: [values['dev-budget'], values['reflect-budget']],
    B3: [values['dev-budget'], values['reflect-budget']],
  };
  for (const arm of arms) {
    const [dev, reflect] = budgets[arm];
    const report = runLive([
      ...args,
      '--arm',
      arm,
      '--state-dir',
      privateDirectory(join(directory, arm)),
      '--out',
      join(directory, `${arm}-report.json`),
      '--dev-budget',
      dev,
      '--reflect-budget',
      reflect,
      ...(arm === 'B3' ? ['--use-merge'] : []),
    ]);
    if (!report) return;
    reports.push(report);
  }
  const summary = summarizeExp2(reports);
  const table = markdown(summary);
  process.stderr.write(table);
  if (values['markdown-out']) writeReport(values['markdown-out'], table);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

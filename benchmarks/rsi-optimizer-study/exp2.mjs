import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sharedOptions, privateDirectory, writeReport } from './live.mjs';

const defaultArms = ['B0', 'B1', 'B2', 'B3'];
const armNames = [...defaultArms, 'B1-GEPA'];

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
  return { tasks, ...finalStatistics(tasks) };
}

function finalStatistics(tasks) {
  const total = tasks.length;
  const baselinePassed = tasks.filter(task => task.baselinePassed).length;
  const proposedPassed = tasks.filter(task => task.proposedPassed).length;
  const paired = tasks.filter(task => task.ratio !== null);
  const logSum = paired.reduce((sum, task) => sum + Math.log(task.ratio), 0);
  return {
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
      searchRestarts: report.searchRestarts,
      searchRestarted: report.searchRestarted,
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

function aggregateArm(arm, runs) {
  const replicates = runs.length;
  const selectedSequences = runs.map(run => run.development.selected?.sequence ?? null);
  const nominatedCount = selectedSequences.filter(sequence => sequence !== null).length;
  const acceptedCount = runs.filter(run => run.verdict === 'requires_owner_review').length;
  const totalBudgetSpent = { dev: 0, reflect: 0 };
  const editTelemetry = { total: 0, strictAllowed: 0, falsePositives: 0 };
  let totalElapsedMs = 0;
  for (const run of runs) {
    totalBudgetSpent.dev += run.budgetSpent.dev;
    totalBudgetSpent.reflect += run.budgetSpent.reflect;
    totalElapsedMs += run.elapsedMs;
    editTelemetry.total += run.editTelemetry.total;
    editTelemetry.strictAllowed += run.editTelemetry.strictAllowed;
    editTelemetry.falsePositives += run.editTelemetry.falsePositives;
  }
  const { total: totalTasks, ...final } = finalStatistics(runs.flatMap(run => run.final.tasks));
  return {
    arm,
    replicates,
    nominatedCount,
    nominationRate: nominatedCount / replicates,
    acceptedCount,
    acceptRate: acceptedCount / replicates,
    selectedSequences,
    totalBudgetSpent,
    totalElapsedMs,
    editTelemetry: {
      ...editTelemetry,
      falsePositiveRate: editTelemetry.total
        ? editTelemetry.falsePositives / editTelemetry.total
        : 0,
    },
    final: { totalTasks, ...final, netPassGain: final.proposedPassed - final.baselinePassed },
  };
}

export function summarizeReplicates(replicateSummaries) {
  const groups = new Map();
  for (const { arms } of replicateSummaries) {
    for (const run of arms) {
      if (!groups.has(run.arm)) groups.set(run.arm, []);
      groups.get(run.arm).push(run);
    }
  }
  return Array.from(groups, ([arm, runs]) => aggregateArm(arm, runs));
}

function aggregateMarkdown(aggregate) {
  const rows = [
    '## 多轮聚合',
    '',
    '| 臂 | 轮数 | 提名 | 通过评审 | 入选序号 | 开发 / 反思 | 秒 | 严格准入 | 误伤率 | 终测基线 | 终测提案 | 净增 | 双通过 | 几何均比 | 最差变化 |',
    '| --- | ---: | ---: | ---: | --- | --- | ---: | --- | ---: | --- | --- | ---: | ---: | ---: | ---: |',
  ];
  for (const run of aggregate) {
    const { totalBudgetSpent, editTelemetry, final, replicates } = run;
    const values = [
      run.arm,
      replicates,
      `${run.nominatedCount}/${replicates} (${percent(run.nominationRate)})`,
      `${run.acceptedCount}/${replicates} (${percent(run.acceptRate)})`,
      run.selectedSequences.map(sequence => sequence ?? '—').join(', '),
      `${totalBudgetSpent.dev}/${totalBudgetSpent.reflect}`,
      (run.totalElapsedMs / 1000).toFixed(1),
      `${editTelemetry.strictAllowed}/${editTelemetry.total}`,
      percent(editTelemetry.falsePositiveRate),
      `${final.baselinePassed}/${final.totalTasks}`,
      `${final.proposedPassed}/${final.totalTasks}`,
      final.netPassGain,
      final.paired,
      final.geomMeanRatio?.toFixed(3) ?? '—',
      percent(final.worstTaskDelta),
    ];
    rows.push(`| ${values.join(' | ')} |`);
  }
  return rows.join('\n') + '\n';
}

function percent(rate) {
  return rate === null ? '—' : `${(rate * 100).toFixed(2)}%`;
}

function markdown({ arms }) {
  const rows = [
    '| 臂 | 状态 / 裁决 | 搜索重启 | 开发 / 反思 | 秒 | 开发基线 | 开发入选 | 连续 / 多区段字节 | 误伤率 | 终测基线 | 终测提案 | 双通过 | 几何均比 | 最差变化 |',
    '| --- | --- | ---: | --- | ---: | --- | --- | --- | ---: | --- | --- | ---: | ---: | ---: |',
  ];
  const dev = row => (row ? `${row.passed}/${row.total} · ${row.mean?.toFixed(2) ?? '—'}` : '—');
  for (const {
    arm,
    status,
    verdict,
    searchRestarts,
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
      searchRestarts,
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
      arms: { type: 'string', default: defaultArms.join(',') },
      replicates: { type: 'string', default: '1' },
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
  const replicates = Number(values.replicates);
  assert(
    /^\d+$/.test(values.replicates) && Number.isSafeInteger(replicates) && replicates > 0,
    'Invalid --replicates',
  );
  assert(['eval-gate', 'workflow-rule'].includes(values.gate), 'Invalid --gate');
  const args = [];
  for (const key of [
    'python',
    'gate',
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
  return { values, arms, args, replicates };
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
  const { values, arms, args, replicates } = argumentsForExp2();
  const directory = values['state-dir'] && privateDirectory(resolve(values['state-dir']));
  const summary = values.preflight
    ? runLive([...args, '--preflight'])
    : runReplicates(directory, arms, args, values, replicates);
  if (!summary) return;
  const json = JSON.stringify(summary, null, 2) + '\n';
  if (values.out) writeReport(values.out, json);
  process.stdout.write(json);
}

function runReplicates(directory, arms, args, values, count) {
  const replicates = [];
  for (let index = 1; index <= count; index++) {
    const path = count === 1 ? directory : privateDirectory(join(directory, `r${index}`));
    const summary = runArms(path, arms, args, values);
    if (!summary) return;
    replicates.push(summary);
  }
  const summary =
    count === 1 ? replicates[0] : { replicates, aggregate: summarizeReplicates(replicates) };
  const table =
    count === 1
      ? markdown(summary)
      : aggregateMarkdown(summary.aggregate) +
        replicates.map((round, index) => `\n## 第 ${index + 1} 轮\n\n${markdown(round)}`).join('');
  process.stderr.write(table);
  if (values['markdown-out']) writeReport(values['markdown-out'], table);
  return summary;
}

function runArms(directory, arms, args, values) {
  const reports = [];
  const budgets = {
    B0: ['6', '0'],
    B1: ['12', '1'],
    'B1-GEPA': ['12', '1'],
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
      '--dev-budget',
      dev,
      '--reflect-budget',
      reflect,
      ...(arm === 'B3' ? ['--use-merge'] : []),
    ]);
    if (!report) return;
    // A failed preflight on restart must not replace a completed report.
    writeReport(join(directory, `${arm}-report.json`), JSON.stringify(report, null, 2) + '\n');
    reports.push(report);
  }
  return summarizeExp2(reports);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

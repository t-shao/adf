import { parseArgs } from 'node:util';
import { admittedRunner, type RunnerGrants } from '@adf/runtime/host';
import { choice } from './templates/validation.js';
import { executeWorkflowHost } from './workflow-host.js';
import { WorkflowRegistry } from './workflows/registry.js';

const usage =
  'adf authorize --policy FILE [--hours N | --revoke]\n' +
  'adf run --config FILE --data-dir DIR --policy FILE [--run-id ID]\n' +
  'adf status|resume|cancel --data-dir DIR --policy FILE\n' +
  'adf decide --data-dir DIR --policy FILE --approval ID --outcome approve|reject\n' +
  'adf web --data-dir DIR --policy FILE [--open] [--allow-resume] [--allow-decisions] [--allow-cancel]\n' +
  'adf web --registry FILE --data-dir DIR [--allow-run] [--allow-views] [--allow-guidance] [--allow-explore] [--allow-memory] [--allow-feedback] [--allow-rsi] [--allow-validate] [--allow-publish] [--allow-resume] [--allow-decisions] [--allow-cancel]\n' +
  'adf serve-stdio --registry FILE --data-dir DIR\n' +
  'adf run ticket-import --data-dir DIR [--resume] [--parallel-validation]\n' +
  `Agents require --runner-executable ID=ABSOLUTE_PATH.\n`;

export function parseRunnerFlags(flags: readonly string[] = []): RunnerGrants {
  const runners = new Map<string, { executable: string }>();
  for (const flag of flags) {
    const split = flag.indexOf('=');
    if (split < 1) throw new Error('Expected ID=ABSOLUTE_PATH');
    const id = flag.slice(0, split);
    admittedRunner(id);
    if (runners.has(id)) throw new Error('Duplicate runner grant');
    runners.set(id, { executable: flag.slice(split + 1) });
  }
  return Object.fromEntries(runners);
}

export async function executeWorkflowCli(
  args: readonly string[],
  workflows = new WorkflowRegistry(),
): Promise<number> {
  const parsed = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      config: { type: 'string' },
      'data-dir': { type: 'string' },
      policy: { type: 'string' },
      'run-id': { type: 'string' },
      'runner-executable': { type: 'string', multiple: true },
      approval: { type: 'string' },
      outcome: { type: 'string' },
    },
  });
  if (parsed.values.help || parsed.positionals.length === 0) {
    const { taskUsage } = await import('./task-cli.js');
    process.stdout.write(usage + taskUsage);
    return 0;
  }
  if (parsed.positionals.length !== 1) throw new Error('Expected one workflow host operation');
  const action = choice(parsed.positionals[0], 'operation', [
    'run',
    'status',
    'resume',
    'decide',
    'cancel',
  ] as const);
  const { config, policy: policyPath, approval, outcome } = parsed.values;
  if (!parsed.values['data-dir'] || !policyPath)
    throw new Error('Workflow host requires --data-dir and --policy');
  if ((action === 'run') !== Boolean(config) || (action !== 'run' && parsed.values['run-id']))
    throw new Error('Only run accepts --config and --run-id');
  if (action === 'decide' ? !approval || !outcome : approval || outcome)
    throw new Error('Only decide requires --approval and --outcome');
  const decision =
    outcome === undefined ? undefined : choice(outcome, 'outcome', ['approve', 'reject'] as const);
  const result = await executeWorkflowHost({
    action,
    workflows,
    policyPath,
    dataDir: parsed.values['data-dir'],
    ...(config === undefined ? {} : { config }),
    ...(parsed.values['run-id'] === undefined ? {} : { runId: parsed.values['run-id'] }),
    ...(approval === undefined ? {} : { approval }),
    ...(decision === undefined ? {} : { decision }),
    runners: parseRunnerFlags(parsed.values['runner-executable']),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

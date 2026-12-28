import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { localGraphEnv } from './graph-env.js';
import type { RegisteredWorkflow } from './workflows/registration.js';

/** Named, repository-owned entry. No dynamic import of user-supplied code. */
async function runTicketImport(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'data-dir': { type: 'string' },
      resume: { type: 'boolean' },
      'parallel-validation': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'adf run ticket-import --data-dir DIR [--resume] [--parallel-validation]\n',
    );
    return 0;
  }
  if (!values['data-dir']) throw new Error('Use --data-dir to select a dedicated run directory');
  const directory = fileURLToPath(
    new URL('../../../benchmarks/workflow-ticket-import/langgraph/', import.meta.url),
  );
  if (!existsSync(join(directory, 'node_modules', '@langchain', 'langgraph'))) {
    throw new Error(
      'Ticket example dependencies are not installed; run npm ci in benchmarks/workflow-ticket-import/langgraph',
    );
  }
  const scriptArgs = [
    join(directory, 'run.mjs'),
    values.resume ? 'resume' : 'run',
    resolve(values['data-dir']),
    ...(values['parallel-validation'] ? ['--parallel-validation'] : []),
  ];
  const child = spawn(process.execPath, scriptArgs, {
    stdio: 'inherit',
    env: { ...process.env, ...localGraphEnv },
  });
  return new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolveExit(code ?? 1));
  });
}

export async function executeCli(
  args: readonly string[],
  options: { workflows?: readonly RegisteredWorkflow[] } = {},
): Promise<number> {
  Object.assign(process.env, localGraphEnv);
  if (args[0] === 'authorize') {
    const { authorize } = await import('./authorize.js');
    return authorize(args.slice(1));
  }
  if (args[0] === 'web') {
    const { serveInspector } = await import('./web/inspector.js');
    return serveInspector(args.slice(1), options);
  }
  const { WorkflowRegistry } = await import('./workflows/registry.js');
  const workflows = new WorkflowRegistry(options.workflows);
  if (args[0] === 'run' && args[1] === 'ticket-import') return runTicketImport(args.slice(2));
  if (
    args[0] === 'submit' ||
    args[0] === 'fork' ||
    args[0] === 'describe' ||
    (args[0] &&
      ['status', 'resume', 'cancel', 'decide'].includes(args[0]) &&
      args.some(arg => arg === '--registry' || arg.startsWith('--registry=')))
  ) {
    const { taskCli } = await import('./task-cli.js');
    return taskCli(args[0], args.slice(1), workflows);
  }
  if (args[0] === 'serve-stdio') {
    const { serveStdio } = await import('./stdio.js');
    return serveStdio(args.slice(1), workflows);
  }
  const { executeWorkflowCli } = await import('./workflow-cli.js');
  const action = args[0];
  if (action === 'run' || action === 'resume' || action === 'decide') {
    const { traceOperation, withWorkflowOtel } = await import('@adf/runtime/host');
    return withWorkflowOtel(() =>
      traceOperation('workflow', action, () => executeWorkflowCli(args, workflows)),
    );
  }
  return executeWorkflowCli(args, workflows);
}

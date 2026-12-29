import { localGraphEnv } from './graph-env.js';
import type { RegisteredWorkflow } from './workflows/registration.js';

export async function executeCli(
  args: readonly string[],
  options: {
    workflows?: readonly RegisteredWorkflow[];
    submitter?: import('./web/launch.js').ExplorationSubmitter;
  } = {},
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

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { forkRequest } from './exploration.js';
import { submission } from './task-request.js';
import { object } from './templates/validation.js';
import { taskDefinition } from './workflow-definition.js';
import { executeWorkflowHost } from './workflow-host.js';
import { ownerProfiles, Workspace } from './workspace.js';

export const taskUsage =
  'adf describe --registry FILE --profile NAME [--scope]\n' +
  'adf fork --registry FILE --data-dir DIR --request FILE\n' +
  'adf submit --registry FILE --data-dir DIR --request FILE\n' +
  'adf status|resume|cancel --registry FILE --data-dir DIR --run-id ID\n';

async function run(action: string, args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      help: { type: 'boolean' },
      registry: { type: 'string' },
      profile: { type: 'string' },
      scope: { type: 'boolean' },
      request: { type: 'string' },
      'run-id': { type: 'string' },
      'data-dir': { type: 'string' },
    },
  });
  const allowed =
    action === 'describe'
      ? ['profile', 'scope']
      : ['data-dir', ['submit', 'fork'].includes(action) ? 'request' : 'run-id'];
  if (Object.keys(values).some(key => !['registry', 'help', ...allowed].includes(key)))
    throw new Error('Unexpected option');
  if (values.help) return;
  const registry = values.registry;
  if (!registry) throw new Error('Expected --registry');
  if (action === 'describe') {
    const profile = ownerProfiles(registry).get(values.profile ?? '');
    if (!profile?.task) throw new Error('Expected a registered --profile with a task contract');
    const definition = taskDefinition(
      { ...profile, task: profile.task },
      undefined,
      values.scope ? 'scope' : undefined,
    );
    if (!values.scope) return definition.description;
    if (!definition.followsStable) throw new Error('Expected a workflow following stable');
    const { profile: name, workflow, revision, autonomous, tools } = definition.description;
    return { profile: name, workflow, revision, autonomous, tools, scopeOnly: true };
  }
  const directory = values['data-dir'];
  if (!directory) throw new Error('Expected --data-dir');
  if (action === 'fork') {
    if (!values.request) throw new Error('Expected --request');
    const request = forkRequest(
      JSON.parse(readFileSync(values.request === '-' ? 0 : values.request, 'utf8')),
    );
    const workspace = await Workspace.open(directory, registry, false);
    return workspace.write(writer => writer.fork(request));
  }
  if (action === 'submit') {
    if (!values.request) throw new Error('Expected --request');
    const request = submission(object(JSON.parse(readFileSync(values.request, 'utf8')), 'request'));
    const workspace = await Workspace.open(directory, registry, true);
    const { profile, key, task } = request;
    return workspace.write(writer => writer.submit(profile, key, task ? { task } : {}));
  }
  if (!values['run-id'] || !(action === 'status' || action === 'resume' || action === 'cancel'))
    throw new Error('Expected --run-id');
  const workspace = await Workspace.open(directory, registry, false);
  const { owner } = workspace.binding(values['run-id']);
  return executeWorkflowHost({ ...owner, action });
}

export async function taskCli(action: string, args: readonly string[]) {
  const result = await run(action, args);
  process.stdout.write(result === undefined ? taskUsage : `${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

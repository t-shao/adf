import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeCanonicalDigest as digest } from '@adf/kernel';
import { bugTriageExecutionNodes } from '../../../examples/bug-triage/workflow.mjs';
import { TemplateAssets } from '../src/templates/assets.js';
import { sampleConfig, sampleScope, workflows } from './sample-workflows.js';

export const topics = ['parser'];
export const copy = (input: string, output: string) => ({
  executable: '/bin/cp',
  args: [`{{input.${input}}}`, `{{output.${output}}}`],
});

export function fixture(
  root: string,
  verify = { executable: '/bin/test', args: ['-s', '{{input.candidate}}'] },
) {
  const executable = join(root, 'codex');
  const credentials = join(root, 'login');
  mkdirSync(credentials, { mode: 0o700 });
  writeFileSync(join(credentials, 'auth.json'), 'synthetic-noncredential', { mode: 0o600 });
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'codex-cli 0.174.0'; exit 0; fi
test ! -e adfMemory || exit 10
case "$*" in
  *"details-only"*|*"memory.sqlite"*) exit 11 ;;
esac
if test -f diagnosis; then
  case "$*" in
    *"mcp_servers.memory="*"prior repair"*) printf 'fixed' > candidate ;;
    *) exit 12 ;;
  esac
else
  printf 'diagnosis' > diagnosis
fi
`;
  writeFileSync(executable, script, { mode: 0o700 });
  const generator = { runner: 'codex', executable, memory: { topics }, memories: ['static'] };
  const workflow = {
    template: 'bug-triage',
    input: { text: 'broken' },
    budget: { maxIterations: 1 },
    reproduce: copy('source', 'reproduction'),
    diagnose: { ...generator, prompt: 'Diagnose the problem.' },
    fix: { ...generator, prompt: 'Fix the problem.' },
    verify,
  };
  const config = join(root, 'workflow.yaml');
  const policyPath = join(root, 'policy.json');
  const nodes = bugTriageExecutionNodes(workflow, new TemplateAssets({}));
  const memory = { project: 'parser', directory: join(root, 'project'), topics };
  const policy = {
    trustedExecution: Object.values(nodes).map(node => ({
      runner: node.runner,
      nodeDigest: digest(node),
    })),
    debugCredentials: { codex: { CODEX_HOME: credentials } },
    memory,
  };
  writeFileSync(config, JSON.stringify(sampleConfig(workflow)));
  writeFileSync(policyPath, JSON.stringify(policy));
  const options = {
    workflows,
    policyPath,
    runners: { codex: { executable } },
    dataDir: join(root, 'run'),
  };
  return { config, options, policy, workflow, scope: sampleScope(config, options) };
}

import { hostPython, hostToolVersion } from '@adf/runtime';
export const templateIds = ['compiler-opt', 'bug-triage'] as const;
export type TemplateId = (typeof templateIds)[number];

function compilerOpt(): string {
  const interpreter = hostPython();
  return `# ADF compiler optimization: prepare -> generate/evaluate -> consume winner
template: compiler-opt
runMode: debug
# Local input: replace text with path: ./baseline.cpp (relative to this YAML).
input:
  text: |
    int square(int x) { return x * x; }
# budget counts search rounds, not technical retries.
budget:
  maxIterations: 4
generator:
  # codex or agy require explicit preview/submit. shell-exec is deterministic.
  runner: codex
  prompt: |
    Optimize baseline for performance without changing behavior.
    Write the revised source to candidate.
  # memories are frozen text assets injected into the agent prompt.
  memories:
    - Preserve numerical correctness.
  # permissions request a sandbox, never grant host trust. Use --policy
  # and --codex-executable / --agy-executable on the Driver owner.
  permissions: workspace-write
  # For shell-exec, replace prompt/memories/permissions with command:
  # command: { executable: /bin/cp, args: ['{{input.baseline}}', '{{output.candidate}}'] }
# evalSpec is frozen independently of the generator. Replace this illustrative
# verifier with your real compile, correctness and scoring harness.
evalSpec:
  metric: score
  direction: maximize
  aggregation: single
  verifierExecutable: ${JSON.stringify(interpreter)}
  toolchainVersion: ${JSON.stringify(hostToolVersion(interpreter))}
  compilerArgs: []
  verifier:
    text: |
      import json, sys
      from pathlib import Path
      candidate = Path(sys.argv[1]).read_bytes()
      expected = Path(sys.argv[3]).read_bytes()
      passed = candidate == expected
      Path(sys.argv[4]).write_text(json.dumps({"hardGatePassed": passed, "metrics": {"score": 1} if passed else {}}))
  testSet:
    text: sample
  referenceOutput:
    text: |
      int square(int x) { return x * x; }
# Optional routerThreshold stops search on a passing report at this score.
# routerThreshold: 1
parameters: {}
`;
}

const bugTriage = `# ADF bug triage: reproduce -> diagnose -> human review -> fix/verify
template: bug-triage
runMode: debug
input:
  # Or use path: ./reproduction.txt
  text: |
    Describe the issue and expected behavior here.
budget:
  # Maximum fix/verify rounds.
  maxIterations: 3
# Commands run inside isolated attempt workspaces, not the host repository.
reproduce:
  executable: /bin/cp
  args: ['{{input.source}}', '{{output.reproduction}}']
diagnose:
  runner: codex
  prompt: |
    Analyze the reproduction and propose a minimal fix strategy.
    Write the diagnosis to diagnosis.
  memories: []
  # permissions only request sandbox settings; host --policy grants trust.
  permissions: workspace-write
fix:
  runner: codex
  prompt: |
    Follow the approved diagnosis and repair the issue.
    Write the repaired artifact to candidate.
  memories: []
  permissions: workspace-write
# Verification uses an independent command; exit 0 passes, nonzero retries.
# Replace the illustrative check with a real regression test.
verify:
  executable: /bin/test
  args: ['-s', '{{input.candidate}}']
parameters: {}
`;

export const templateRegistry = {
  'compiler-opt': {
    description: 'Bounded compiler optimization',
    get yaml() {
      return compilerOpt();
    },
  },
  'bug-triage': { description: 'Human-reviewed bug triage', yaml: bugTriage },
} as const;

export function renderTemplateYaml(templateId: string): string {
  if (!Object.hasOwn(templateRegistry, templateId)) {
    throw new Error(`Unknown template "${templateId}". Choose ${templateIds.join(' or ')}.`);
  }
  return templateRegistry[templateId as TemplateId].yaml;
}

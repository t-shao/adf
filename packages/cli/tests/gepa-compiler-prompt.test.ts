import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ArtifactRef } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { expect, it, vi } from 'vitest';
import { readGepaVersion, runOptimizer } from '../../../benchmarks/gepa-compiler-prompt/bridge.mjs';
import {
  checkCodexLogin,
  codexLoginHome,
  reflectWithCodex,
} from '../../../benchmarks/gepa-compiler-prompt/codex-login.mjs';
import { runExperiment } from '../../../benchmarks/gepa-compiler-prompt/experiment.mjs';
import { Ledger, lockDirectory } from '../../../benchmarks/gepa-compiler-prompt/ledger.mjs';
import {
  baselinePrompt,
  freezeWorkloads,
  source,
  sourceDigest,
} from '../../../benchmarks/gepa-compiler-prompt/workflow.mjs';
import {
  FIXTURE_ISOLATION,
  registerNumericVerifier,
  registerOfflineAgent,
} from '../../runtime/tests/fixtures/offline-host.js';
import { digest, publicDriver } from './fixtures/public-driver.js';

const python = process.env.ADF_GEPA_PYTHON;
const testOutput = process.env.ADF_GEPA_OFFLINE_EVIDENCE;
const marker = 'ADF_HOLDOUT_ONLY_4398d661';
const verifier = '# GEPA compiler numeric fixture; never invoked by the synthetic host\n';
const improve = 'fixture-improve';
const regress = 'fixture-regress';
const regressLater = 'fixture-regress-later';
const invalid = 'fixture-invalid';

it('probes the GEPA version without exposing reflection or adapter credentials', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-version-'));
  try {
    const executable = join(directory, 'python-fixture');
    writeFileSync(
      executable,
      `#!/bin/sh
set -eu
test "$1 $2" = '-I -c'
test -z "\${ADF_CODEX_API_KEY+x}\${GEPA_REFLECTION_API_KEY+x}\${OPENAI_API_KEY+x}"
test -z "\${CODEX_HOME+x}\${AGY_HOME+x}"
printf '0.1.4\\n'
`,
      { mode: 0o700 },
    );
    for (const name of [
      'ADF_CODEX_API_KEY',
      'GEPA_REFLECTION_API_KEY',
      'OPENAI_API_KEY',
      'CODEX_HOME',
      'AGY_HOME',
    ]) {
      vi.stubEnv(name, 'synthetic-host-value');
    }
    expect(readGepaVersion(executable)).toBe('0.1.4');
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('[os-agent] stages only the selected Codex login for GEPA reflection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-login-fixture-'));
  try {
    const auth = join(directory, 'auth.json');
    writeFileSync(auth, 'synthetic-login', { mode: 0o600 });
    const home = codexLoginHome(directory);
    const executable = join(home, 'codex-fixture');
    writeFileSync(
      executable,
      `#!/bin/sh
set -e
test -z "$ADF_CODEX_API_KEY$GEPA_REFLECTION_API_KEY"
test "$(cat "$CODEX_HOME/auth.json")" = synthetic-login
test ! -e "$CODEX_HOME/config.toml"
if cat "${home}/auth.json" >/dev/null 2>&1; then exit 9; fi
case "$*" in
  *"login status") printf 'Logged in using ChatGPT\\n'; exit 0 ;;
esac
test "$1 $2 $3" = "-a never exec"
case "$*" in
  *"--disable shell_tool"*"--disable plugins"*"--disable apps"*"read-only -m fixed-reflector"*) ;;
  *) exit 10 ;;
esac
test "$(cat)" = "development-feedback-only"
while [ "$1" != "-o" ]; do shift; done
printf 'fixture proposal' > "$2"
`,
      { mode: 0o700 },
    );
    writeFileSync(join(home, 'config.toml'), 'host config excluded', { mode: 0o600 });
    expect(checkCodexLogin(executable, home)).toBe(true);
    expect(reflectWithCodex(executable, home, 'fixed-reflector', 'development-feedback-only')).toBe(
      'fixture proposal',
    );
    expect(readFileSync(auth, 'utf8')).toBe('synthetic-login');
    chmodSync(auth, 0o644);
    expect(() => codexLoginHome(home)).toThrow('owner-only auth.json');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function defineHost(directory: string, optimizer: string, reflect: (slot: number) => string) {
  const executable = join(directory, 'codex-fixture');
  writeFileSync(executable, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
  const codexVersion = 'codex-cli gepa-fixture';
  const agentCalls: string[] = [];
  registerOfflineAgent(executable, 'codex', codexVersion, ({ instructions, readInput }) => {
    expect(instructions).toContain(`[Input draft contents]\n${source}\n[End of input draft]`);
    expect(() => readInput('draft')).toThrow(/ENOENT/);
    const prompt = instructions.split('\n\nInput draft:')[0]!;
    agentCalls.push(prompt);
    const value = new Map([
      [baselinePrompt, '2'],
      [improve, '3'],
      [regress, '1'],
      [regressLater, '1'],
      [invalid, '0'],
    ]).get(prompt);
    if (value === undefined) throw new Error('Unknown GEPA fixture Prompt');
    return { files: { 'codex-last-message.txt': value } };
  });
  registerNumericVerifier(verifier, {
    metric: 'speedup',
    allowedScores: [1, 2, 3],
    failureCategory: 'correctness_failed',
  });
  return {
    host: {
      mode: 'offline' as const,
      directory,
      dataDir: join(directory, 'adf'),
      python: optimizer,
      settings: { executable, model: 'fixture-only', codexVersion, isolation: FIXTURE_ISOLATION },
      workloads: freezeWorkloads(
        { version: 'fixture-only', verifierExecutable: hostPython() },
        verifier,
      ),
      verifierDigest: digest(verifier),
      credentials: { OPENAI_API_KEY: 'offline-fixture' },
      connect: (path: string, args: string[]) => publicDriver(path, args, true),
      reflect: (input: unknown, slot: number) => {
        expect(JSON.stringify(input)).not.toContain(marker);
        return reflect(slot);
      },
    },
    agentCalls,
  };
}

const scenarios = [
  { name: 'improve', prompts: [improve, regress], chosen: improve, score: 3, decision: 'accept' },
  {
    name: 'regress',
    prompts: [regress, regressLater],
    chosen: regress,
    score: 1,
    decision: 'reject',
  },
  { name: 'hard-fail', prompts: [invalid, invalid], chosen: invalid, score: 0, decision: null },
  { name: 'no-change', prompts: [baselinePrompt, baselinePrompt], chosen: null, score: null },
] as const;

type NativeAcceptanceFixture = NonNullable<Parameters<typeof runExperiment>[0]['nativeAcceptance']>;

function nativeAcceptanceFixture(directory: string, launches: string[]): NativeAcceptanceFixture {
  const ref = (id: string) => ({ id, version: 1, digest: digest(id) });
  return {
    identity: 'synthetic-native-gepa-test',
    source: async checksum => ({ ...ref('source'), digest: checksum }),
    open: async (path, { readOnly, prompts, workload }) => {
      const saver = SqliteSaver.fromConnString(path);
      if (readOnly) saver.db.pragma('query_only=ON');
      const stage = path.endsWith('native-development.sqlite') ? 'dev' : 'holdout';
      expect(workload.testSet.includes(marker)).toBe(stage === 'holdout');
      const record = (value: string) => launches.push(`${stage}:${value}`);
      const assertWritable = () => {
        if (readOnly) throw new Error('Read-only fixture cannot launch');
      };
      return {
        saver,
        controls: {
          prepare: async () => {
            assertWritable();
            record('prepare');
            return ref('shared-draft');
          },
          arm: (label, promptDigest) => {
            const prompt = prompts?.[label];
            expect(prompt && digest(prompt)).toBe(promptDigest);
            return {
              generate: async ({ baseline, spec }) => {
                assertWritable();
                expect(baseline.id).toBe('shared-draft');
                record(`${label}:generate`);
                return {
                  ref: ref(`${spec.runId}-candidate`),
                  attemptId: `${spec.runId}-generate`,
                  envelopeDigest: promptDigest,
                };
              },
              evaluate: async ({ candidate, spec }) => {
                assertWritable();
                expect(spec.evalSpecDigest).toBe(workload.digest);
                record(`${label}:evaluate`);
                const values = new Map([
                  [baselinePrompt, 2],
                  [improve, 3],
                  [regress, 1],
                  [regressLater, 1],
                  [invalid, 0],
                ]);
                const score = values.get(prompt!);
                expect(score).toBeDefined();
                const hardPassed = score !== 0;
                const report = ref(`${spec.runId}-report`);
                const evaluatorEnvelopeDigest = digest('synthetic-frozen-evaluator');
                const attemptId = `${spec.runId}-evaluate`;
                const payload: ArtifactRef = {
                  ...report,
                  kind: 'eval-report',
                  producerAttemptId: attemptId,
                  parents: [candidate.ref],
                  evalReport: {
                    candidatePointer: candidate.ref,
                    generatorEnvelopeDigest: candidate.envelopeDigest,
                    evaluator: {
                      id: 'shell-evaluator',
                      version: 1,
                      envelopeDigest: evaluatorEnvelopeDigest,
                    },
                    evalSpecDigest: workload.digest,
                    metrics: { speedup: score! },
                    hardGatePassed: hardPassed,
                    ...(hardPassed ? {} : { failureCategory: 'correctness_failed' }),
                  },
                };
                writeFileSync(join(directory, `${report.digest}.json`), JSON.stringify(payload), {
                  flag: 'wx',
                });
                return {
                  ref: report,
                  attemptId,
                  candidate: candidate.ref,
                  candidateAttemptId: candidate.attemptId,
                  generatorEnvelopeDigest: candidate.envelopeDigest,
                  evaluatorEnvelopeDigest,
                  evalSpecDigest: workload.digest,
                  hardPassed,
                  metrics: { speedup: score! },
                };
              },
              consume: async ({ winner }) => {
                assertWritable();
                return { ...ref(`${label}:consumed`), digest: winner.candidate.ref.digest };
              },
            };
          },
        },
        loadReport: async pointer =>
          JSON.parse(readFileSync(join(directory, `${pointer.digest}.json`), 'utf8')),
        close: () => saver.db.close(),
      };
    },
  };
}

it.skipIf(!python).each(scenarios)(
  'GEPA runs development and holdout without the legacy Driver: $name',
  async scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-native-holdout-'));
    try {
      const { host, agentCalls } = defineHost(
        directory,
        python!,
        slot => scenario.prompts[slot - 1]!,
      );
      const launches: string[] = [];
      const configured = {
        ...host,
        nativeAcceptance: nativeAcceptanceFixture(directory, launches),
        connect: async () => {
          throw new Error('GEPA touched the legacy Driver');
        },
      };
      const result = await runExperiment(configured);
      const beforeRestart = { launches: [...launches], agentCalls: [...agentCalls] };
      expect(await runExperiment(configured)).toEqual(result);
      expect({ launches, agentCalls }).toEqual(beforeRestart);
      if (testOutput) {
        mkdirSync(testOutput, { recursive: true });
        writeFileSync(
          join(testOutput, `${scenario.name}.json`),
          `${JSON.stringify(result, null, 2)}\n`,
        );
      }
      if (scenario.chosen === null) {
        expect(result).toMatchObject({
          status: 'no_change',
          budgetSpent: { baseline: 0, proposed: 0 },
        });
        expect(launches).toEqual(['dev:prepare', 'dev:proposed:generate', 'dev:proposed:evaluate']);
        return;
      }
      expect(result).toMatchObject({
        acceptanceBackend: 'native-prompt-pair/v1',
        developmentBackend: 'native-prompt-cohort/v1',
        budgetSpent: { baseline: 1, proposed: 1 },
        acceptance: {
          restartVerified: true,
          sourceCheckpoint: expect.any(String),
          before: { hardGatePassed: true },
          after: { hardGatePassed: scenario.name !== 'hard-fail' },
          comparison: scenario.decision
            ? { comparable: true, verdict: { decision: scenario.decision } }
            : { comparable: false, reason: 'hard_gate_failed' },
        },
      });
      expect(launches.filter(call => call.startsWith('holdout:'))).toEqual([
        'holdout:prepare',
        'holdout:baseline:generate',
        'holdout:baseline:evaluate',
        'holdout:proposed:generate',
        'holdout:proposed:evaluate',
      ]);
      expect(launches.filter(call => call === 'dev:prepare')).toHaveLength(1);
      expect(launches.filter(call => call === 'dev:proposed:generate')).toHaveLength(
        new Set([baselinePrompt, ...scenario.prompts]).size,
      );
      expect(agentCalls).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!python).each(scenarios)(
  'GEPA 0.1.4 uses the development-only callback and ADF evidence: $name',
  async scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-'));
    try {
      const { host, agentCalls } = defineHost(
        directory,
        python!,
        slot => scenario.prompts[slot - 1]!,
      );
      expect(host.workloads.holdout.testSet).toContain(marker);
      expect(host.workloads.dev.testSet).not.toContain(marker);
      expect(host.workloads.dev.digest).not.toBe(host.workloads.holdout.digest);
      const result = await runExperiment(host);
      const transcript = readFileSync(join(directory, 'optimizer.ndjson'), 'utf8');
      expect(transcript).toContain('gepaVersion');
      expect(transcript).toContain('baselinePrompt');
      expect(transcript).not.toContain('Callback <');
      expect(transcript).not.toContain('Batched reflection failed');
      expect(transcript).not.toContain(marker);
      expect(transcript).not.toContain(host.workloads.holdout.digest);
      expect(transcript).not.toContain(sourceDigest);
      expect(transcript).not.toContain('offline-fixture');
      expect(result).toMatchObject({
        sourceDigest,
        gepa: { version: '0.1.4' },
        development: { baseline: { score: 2 } },
      });

      if (scenario.chosen === null) {
        expect(result).toMatchObject({
          status: 'no_change',
          development: { proposed: null },
          budgetSpent: { dev: 1, reflect: 2, baseline: 0, proposed: 0 },
        });
        expect(agentCalls).toStrictEqual([baselinePrompt]);
      } else {
        const evidenceRunId = 'dev-2';
        expect(result).toMatchObject({
          status: 'compared',
          development: {
            proposed: {
              promptDigest: digest(scenario.chosen),
              score: scenario.score,
              runId: evidenceRunId,
            },
          },
          budgetSpent: {
            dev: new Set([baselinePrompt, ...scenario.prompts]).size,
            reflect: 2,
            baseline: 1,
            proposed: 1,
          },
          acceptance: {
            restartVerified: true,
            proposal: { evidenceRunIds: [evidenceRunId] },
            mismatch: {
              comparable: false,
              reasons: expect.arrayContaining(['experiment_binding_mismatch']),
            },
          },
        });
        if (scenario.decision == null) {
          expect(result).toMatchObject({
            speedupDelta: null,
            acceptance: {
              after: {
                hardGatePassed: false,
                failureCategory: 'correctness_failed',
                reportDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
              },
              comparison: { comparable: false },
            },
          });
        } else {
          expect(result).toMatchObject({
            speedupDelta: scenario.score - 2,
            acceptance: {
              before: {
                hardGatePassed: true,
                candidateDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
                reportDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
              },
              after: { hardGatePassed: true },
              comparison: { comparable: true, verdict: { decision: scenario.decision } },
            },
          });
        }
        expect(agentCalls).toStrictEqual([
          ...new Set([baselinePrompt, ...scenario.prompts]),
          baselinePrompt,
          scenario.chosen,
        ]);
      }

      const beforeRestart = [...agentCalls];
      expect(await runExperiment(host)).toStrictEqual(result);
      expect(agentCalls).toStrictEqual(beforeRestart);
      expect(readFileSync(join(directory, 'optimizer.ndjson'), 'utf8')).toBe(transcript);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

it('charges before launch and never replenishes interrupted slots after reopening', () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-ledger-'));
  const path = join(directory, 'budget.sqlite');
  try {
    const unlock = lockDirectory(directory);
    expect(() => lockDirectory(directory)).toThrow('Another experiment owner');
    unlock();
    for (let slot = 1; slot <= 8; slot++) {
      const ledger = new Ledger(path);
      try {
        expect(ledger.reserve('dev', { attempt: 'retry of the same request' })).toBe(slot);
        if (slot <= 2) expect(ledger.reserve('reflect', {})).toBe(slot);
        expect(ledger.rows('dev').at(-1)?.result).toBeUndefined();
      } finally {
        ledger.close();
      }
    }
    const ledger = new Ledger(path);
    try {
      expect(ledger.reserve('dev', {})).toBeUndefined();
      expect(ledger.reserve('reflect', {})).toBeUndefined();
      expect(ledger.spent()).toStrictEqual({ dev: 8, reflect: 2, baseline: 0, proposed: 0 });
      expect(ledger.reserve('baseline', {})).toBe(1);
      expect(ledger.reserve('proposed', {})).toBe(1);
      expect(ledger.reserve('baseline', {})).toBeUndefined();
      expect(ledger.reserve('proposed', {})).toBeUndefined();
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(!python)(
  'uses the default GEPA reflection interface in real-mode wiring without a network call',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-reflection-'));
    try {
      const recorded: string[] = [];
      const result = await runOptimizer({
        python: python!,
        config: { mode: 'real', baselinePrompt, reflectionRemaining: 1 },
        transcript: join(directory, 'optimizer.ndjson'),
        callback: async request => {
          if (request.kind === 'reflect') {
            expect(request.modelInput).toEqual(expect.stringContaining(baselinePrompt));
            expect(request.modelInput).toEqual(expect.stringContaining('score'));
            expect(request.modelInput).not.toEqual(expect.stringContaining(marker));
            return { status: 'ok', value: '```\nfixture-improve\n```' };
          }
          if (request.kind === 'proposal') {
            recorded.push(request.prompt);
            return { status: 'ok', value: null };
          }
          return { status: 'ok', value: { score: request.prompt === improve ? 3 : 2 } };
        },
      });
      expect(recorded).toStrictEqual([improve]);
      expect(result).toMatchObject({
        gepaVersion: '0.1.4',
        gepaBest: { prompt: improve },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!python)('keeps an interrupted reflection charge on host restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-interrupt-'));
  const path = join(directory, 'budget.sqlite');
  try {
    const { host, agentCalls } = defineHost(directory, python!, slot => {
      const ledger = new Ledger(path);
      try {
        expect(ledger.spent().reflect).toBe(slot);
        expect(ledger.rows('reflect').at(-1)?.result).toBeUndefined();
      } finally {
        ledger.close();
      }
      if (slot === 1) throw new Error('fixture interruption after durable charge');
      return improve;
    });
    await expect(runExperiment(host)).rejects.toThrow('fixture interruption after durable charge');
    expect(agentCalls).toStrictEqual([baselinePrompt]);
    const resumed = await runExperiment(host);
    expect(resumed).toMatchObject({
      status: 'compared',
      budgetSpent: { dev: 2, reflect: 2, baseline: 1, proposed: 1 },
      acceptance: { comparison: { comparable: true, verdict: { decision: 'accept' } } },
    });
    expect(agentCalls).toStrictEqual([baselinePrompt, improve, baselinePrompt, improve]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

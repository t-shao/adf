import { once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ArtifactRef, computeCanonicalDigest } from '@adf/kernel';
import { hostPython } from '@adf/runtime';
import { traceApproval, withWorkflowOtel } from '@adf/runtime/host';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { expect, it, vi } from 'vitest';
import { digest } from '../../../benchmarks/digest.mjs';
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
} from '../../../benchmarks/gepa-compiler-prompt/workflow.mjs';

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

it('[os-agent] stages only the selected Codex login for GEPA reflection', async () => {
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
    await expect(
      reflectWithCodex(executable, home, 'fixed-reflector', 'development-feedback-only'),
    ).resolves.toBe('fixture proposal');
    expect(readFileSync(auth, 'utf8')).toBe('synthetic-login');
    chmodSync(auth, 0o644);
    expect(() => codexLoginHome(home)).toThrow('owner-only auth.json');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function defineHost(directory: string, optimizer: string, reflect: (slot: number) => string) {
  return {
    mode: 'offline' as const,
    directory,
    python: optimizer,
    settings: {
      executable: 'fixture-only',
      model: 'fixture-only',
      codexVersion: 'fixture-only',
      isolation: 'fixture',
    },
    workloads: freezeWorkloads(
      { version: 'fixture-only', verifierExecutable: hostPython() },
      verifier,
    ),
    verifierDigest: digest(verifier),
    reflect: (input: unknown, slot: number) => {
      expect(JSON.stringify(input)).not.toContain(marker);
      return reflect(slot);
    },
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

type AcceptanceFixture = NonNullable<Parameters<typeof runExperiment>[0]['acceptance']>;

function acceptanceFixture(
  directory: string,
  launches: string[],
  traceApprovals = false,
): AcceptanceFixture {
  const ref = (id: string) => ({ id, version: 1, digest: digest(id) });
  return {
    identity: 'synthetic-gepa-test',
    source: async checksum => ({ ...ref('source'), digest: checksum }),
    open: async (path, { readOnly, prompts, workload }) => {
      const saver = SqliteSaver.fromConnString(path);
      if (readOnly) saver.db.pragma('query_only=ON');
      const stage = path.endsWith('development.sqlite') ? 'dev' : 'holdout';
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
                if (traceApprovals)
                  expect(await traceApproval({ id: 'codex', version: 1 }, async () => true)).toBe(
                    true,
                  );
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
                report.digest = computeCanonicalDigest(payload.evalReport);
                writeFileSync(
                  join(directory, `${report.digest}.json`),
                  JSON.stringify({ ...payload, digest: report.digest }),
                  {
                    flag: 'wx',
                  },
                );
                return {
                  ref: report,
                  attemptId,
                  candidate: candidate.ref,
                  candidateAttemptId: candidate.attemptId,
                  generatorEnvelopeDigest: candidate.envelopeDigest,
                  evaluator: payload.evalReport!.evaluator,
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

it('rejects an unversioned experiment before acquiring a lock or running work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'adf-old-experiment-'));
  try {
    const budget = join(directory, 'budget.sqlite');
    writeFileSync(budget, 'old ledger');
    const host = defineHost(directory, hostPython(), () => improve);
    const launches: string[] = [];
    await expect(
      runExperiment({ ...host, acceptance: acceptanceFixture(directory, launches) }),
    ).rejects.toThrow(/new state directory/);
    expect(launches).toEqual([]);
    expect(readFileSync(budget, 'utf8')).toBe('old ledger');
    expect(readdirSync(directory)).toEqual(['budget.sqlite']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(!python).each(scenarios)(
  'GEPA runs development and holdout without the legacy Driver: $name',
  async scenario => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-holdout-'));
    try {
      const host = defineHost(directory, python!, slot => scenario.prompts[slot - 1]!);
      const launches: string[] = [];
      const configured = {
        ...host,
        acceptance: acceptanceFixture(directory, launches),
      };
      const result = await runExperiment(configured);
      const beforeRestart = [...launches];
      expect(await runExperiment(configured)).toEqual(result);
      expect(launches).toEqual(beforeRestart);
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
        acceptanceBackend: 'prompt-pair/v1',
        developmentBackend: 'prompt-cohort/v1',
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
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!python)(
  'traces a GEPA run and its holdout without rerunning either arm',
  async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adf-gepa-otel-'));
    const payloads: string[] = [];
    const receiver = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      payloads.push(Buffer.concat(chunks).toString('utf8'));
      response.end('{}');
    });
    receiver.listen(0, '127.0.0.1');
    try {
      await once(receiver, 'listening');
      const address = receiver.address();
      if (!address || typeof address === 'string') throw new Error('No local trace receiver');
      vi.stubEnv('ADF_OTEL_ENDPOINT', `http://127.0.0.1:${address.port}/v1/traces`);
      vi.stubEnv('OTEL_TRACES_SAMPLER', 'always_on');
      const host = defineHost(directory, python!, slot => (slot === 1 ? improve : regress));
      const launches: string[] = [];
      const configured = {
        ...host,
        acceptance: acceptanceFixture(directory, launches, true),
      };
      await withWorkflowOtel(async () => {
        expect(await traceApproval({ id: 'codex', version: 1 }, async () => false)).toBe(false);
        const result = await runExperiment(configured);
        expect(result).toMatchObject({
          acceptance: { comparison: { verdict: { decision: 'accept' } } },
        });
        const beforeRestart = [...launches];
        expect(await runExperiment(configured)).toEqual(result);
        expect(launches).toEqual(beforeRestart);

        const failed = join(directory, 'timed-out');
        mkdirSync(failed, { mode: 0o700 });
        const timedOut = defineHost(failed, python!, () => {
          throw Object.assign(new Error('private-reflection-timeout-diagnostic'), {
            code: 'ETIMEDOUT',
          });
        });
        await expect(
          runExperiment({
            ...timedOut,
            acceptance: acceptanceFixture(failed, []),
          }),
        ).rejects.toThrow('private-reflection-timeout-diagnostic');
      });
      const encoded = payloads.join('');
      const id = readFileSync(join(directory, 'trace-id'), 'utf8');
      expect(encoded.split(id)).toHaveLength(3);
      expect(encoded).toContain('adf.eval_gate');
      type WireSpan = {
        name: string;
        traceId: string;
        startTimeUnixNano: string;
        endTimeUnixNano: string;
        attributes: { key: string; value: Record<string, string> }[];
      };
      const spans: WireSpan[] = payloads.flatMap(payload =>
        JSON.parse(payload).resourceSpans.flatMap(
          (resource: { scopeSpans: { spans: WireSpan[] }[] }) =>
            resource.scopeSpans.flatMap(scope => scope.spans),
        ),
      );
      const attr = (span: WireSpan, key: string) =>
        Object.values(span.attributes.find(entry => entry.key === key)?.value ?? {})[0];
      const devKey = 'adf.development.attempt';
      const reflections = spans.filter(span => span.name === 'adf.reflection');
      expect(reflections).toHaveLength(3);
      const timedOut = reflections.find(span => attr(span, 'adf.failure.kind') === 'timeout');
      expect(timedOut && attr(timedOut, 'adf.outcome')).toBe('failed');
      for (const reflection of reflections) {
        const attempt = attr(reflection, devKey);
        expect(attempt).toBeDefined();
        expect(attr(reflection, 'adf.outcome')).toBe(
          reflection === timedOut ? 'failed' : 'completed',
        );
        for (const stage of ['generate', 'evaluate']) {
          expect(
            spans.some(
              span =>
                span.traceId === reflection.traceId &&
                span.name === 'adf.node' &&
                attr(span, 'adf.stage') === stage &&
                attr(span, devKey) === attempt,
            ),
          ).toBe(true);
        }
      }
      const approvals = spans.filter(span => span.name === 'adf.approval');
      for (const approval of approvals) {
        expect(attr(approval, 'adf.stage')).toBe('agent-launch');
        expect(attr(approval, 'adf.runner.id')).toBe('codex');
        expect(Number(attr(approval, 'adf.runner.version'))).toBe(1);
      }
      expect(approvals.filter(span => attr(span, 'adf.outcome') === 'approved')).toHaveLength(
        launches.filter(launch => launch.endsWith(':generate')).length,
      );
      expect(approvals.filter(span => attr(span, 'adf.outcome') === 'rejected')).toHaveLength(1);
      expect(
        approvals.every(span => BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)),
      ).toBe(true);

      expect(encoded).not.toContain(marker);
      expect(encoded).not.toContain(improve);
      expect(encoded).not.toContain('private-reflection-timeout-diagnostic');
    } finally {
      vi.unstubAllEnvs();
      receiver.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  30_000,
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
            expect(request.sourceAttempt).toBe(1);
            expect(request.modelInput).not.toEqual(expect.stringContaining('attemptSlot'));
            return { status: 'ok', value: '```\nfixture-improve\n```' };
          }
          if (request.kind === 'proposal') {
            recorded.push(request.prompt);
            return { status: 'ok', value: null };
          }
          return {
            status: 'ok',
            value: {
              score: request.prompt === improve ? 3 : 2,
              attemptSlot: request.prompt === improve ? 2 : 1,
            },
          };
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
    const host = defineHost(directory, python!, slot => {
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
    const launches: string[] = [];
    const configured = { ...host, acceptance: acceptanceFixture(directory, launches) };
    await expect(runExperiment(configured)).rejects.toThrow(
      'fixture interruption after durable charge',
    );
    expect(launches.filter(call => call === 'dev:proposed:generate')).toHaveLength(1);
    const resumed = await runExperiment(configured);
    expect(resumed).toMatchObject({
      status: 'compared',
      budgetSpent: { dev: 2, reflect: 2, baseline: 1, proposed: 1 },
      acceptance: { comparison: { comparable: true, verdict: { decision: 'accept' } } },
    });
    expect(launches.filter(call => call === 'dev:proposed:generate')).toHaveLength(2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

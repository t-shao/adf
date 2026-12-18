import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  hostCompiler,
  hostPython,
  hostToolProbeEnvironment,
  hostToolVersion,
  inspectIsolationCapabilities,
  resolveHostTool,
} from '../../packages/runtime/dist/index.js';
import { withNativeOtel } from '../../packages/runtime/dist/native/owner-api.js';
import { digest } from '../digest.mjs';
import { readGepaVersion } from './bridge.mjs';
import { checkCodexLogin, codexLoginHome, reflectWithCodex } from './codex-login.mjs';
import { runExperiment } from './experiment.mjs';
import { createNativeStockAdapter } from './native-stock.mjs';
import {
  baselinePrompt,
  experimentPath,
  flags,
  freezeWorkloads,
  minImprovement,
  sourceDigest,
  timeoutMs,
} from './workflow.mjs';

const options = {
  'run-offline': { type: 'boolean' },
  'run-real': { type: 'boolean' },
  preflight: { type: 'boolean' },
  'reuse-codex-login': { type: 'boolean' },
  'state-dir': { type: 'string' },
  python: { type: 'string' },
  out: { type: 'string' },
};

function readVersion(tool) {
  try {
    return hostToolVersion(tool);
  } catch {
    return null;
  }
}

const chatgptSettings = { codexAuth: 'chatgpt-file', reflectionTransport: 'codex-exec-v1' };

function preflight(reuseLogin) {
  const isolation = inspectIsolationCapabilities();
  const blockers = [];
  if (isolation.unisolated.selected) blockers.push('The experiment requires OS isolation');
  for (const name of ['agent', 'candidate']) {
    if (!isolation[name].available) blockers.push(`${name}: ${isolation[name].reason}`);
  }
  const controls = {
    source: 'Benchmark A kernel.cpp',
    sourceDigest,
    baselinePromptDigest: digest(baselinePrompt),
    flags,
    timeoutMs,
    minImprovement,
    platform: process.platform,
    arch: process.arch,
    kernel: release(),
    node: process.version,
    codexModel: process.env.ADF_CODEX_MODEL ?? null,
    reflectionModel: process.env.GEPA_REFLECTION_MODEL ?? null,
    codexCLI: null,
    compiler: null,
    isolation,
    ...(reuseLogin ? chatgptSettings : {}),
  };
  const required = ['ADF_CODEX_MODEL', 'GEPA_REFLECTION_MODEL'];
  if (!reuseLogin) required.push('ADF_CODEX_API_KEY', 'GEPA_REFLECTION_API_KEY');
  for (const name of required) {
    if (!process.env[name]?.trim()) blockers.push(`Missing dedicated configuration: ${name}`);
  }
  for (const model of [controls.codexModel, controls.reflectionModel]) {
    if (model && !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model)) {
      blockers.push('Model identifiers must be explicit and contain no whitespace');
      break;
    }
  }
  let executable;
  let compiler;
  try {
    executable = resolveHostTool(process.env.ADF_CODEX_EXECUTABLE ?? 'codex');
    controls.codexCLI = readVersion(executable);
    if (!controls.codexCLI) blockers.push('Codex CLI version unavailable');
  } catch {
    blockers.push('Codex executable unavailable');
  }
  try {
    compiler = hostCompiler();
    controls.compiler = readVersion(compiler);
    if (!controls.compiler?.includes('clang'))
      blockers.push('A clang++ C++17 toolchain is required');
  } catch {
    blockers.push('clang++ executable unavailable');
  }
  let authHome;
  if (reuseLogin && blockers.length === 0) {
    try {
      authHome = codexLoginHome();
      if (!checkCodexLogin(executable, authHome)) {
        blockers.push('Codex ChatGPT login unavailable inside Agent isolation');
      }
    } catch {
      blockers.push('Codex ChatGPT login requires an owner-only auth.json in CODEX_HOME');
    }
  }
  return { blockers, controls, executable, compiler, authHome };
}

async function reflectWithApi(input) {
  const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
    headers: {
      authorization: `Bearer ${process.env.GEPA_REFLECTION_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: process.env.GEPA_REFLECTION_MODEL, messages }),
  });
  if (!response.ok) throw new Error(`Reflection request failed (HTTP ${response.status})`);
  const result = await response.json();
  if (typeof result.choices?.[0]?.message?.content !== 'string') {
    throw new Error('Reflection model did not return Prompt text');
  }
  return result.choices[0].message.content;
}

async function main(values) {
  const reuseLogin = values['reuse-codex-login'];
  const { blockers, controls, executable, compiler, authHome } = preflight(reuseLogin);
  if (blockers.length || values.preflight) {
    return {
      mode: 'real',
      status: blockers.length ? 'blocked_before_search' : 'preflight_only',
      controls,
      blockers,
      modelInvoked: false,
      budgetSpent: { dev: 0, reflect: 0, baseline: 0, proposed: 0 },
      acceptance: null,
      speedupDelta: null,
    };
  }
  if (!values['state-dir'] || !values.python) {
    throw new Error('--run-real needs --state-dir and --python (GEPA virtual environment)');
  }
  const directory = resolve(values['state-dir']);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const state = statSync(directory);
  if (state.uid !== process.getuid() || (state.mode & 0o077) !== 0) {
    throw new Error('Use a private state directory owned by the experiment user (chmod 700)');
  }
  const python = resolve(values.python); // Preserve the venv invocation path.
  const gepaVersion = readGepaVersion(python);
  if (gepaVersion !== '0.1.4') throw new Error('This experiment requires gepa==0.1.4');
  const probe = spawnSync(
    process.execPath,
    [experimentPath('../../scripts/check-isolation.mjs'), '--require', 'all'],
    { env: hostToolProbeEnvironment(), encoding: 'utf8', timeout: 20_000 },
  );
  if (probe.status !== 0) throw new Error('Strict ADF isolation preflight failed');
  const settings = {
    executable,
    model: controls.codexModel,
    codexVersion: controls.codexCLI,
    codexExecutableDigest: digest(readFileSync(executable)),
    reflectionModel: controls.reflectionModel,
    ...(reuseLogin ? chatgptSettings : {}),
    isolation: controls.isolation.agent.backend,
    candidateIsolation: controls.isolation.candidate.backend,
    host: hostname(),
    platform: controls.platform,
    arch: controls.arch,
    kernel: controls.kernel,
    node: controls.node,
    toolchain: {
      version: controls.compiler,
      compilerExecutable: compiler,
      compilerRealPath: realpathSync(compiler),
      compilerExecutableDigest: digest(readFileSync(realpathSync(compiler))),
      verifierExecutable: hostPython(),
      verifierVersion: hostToolVersion(hostPython()),
    },
  };
  const workloads = freezeWorkloads(settings.toolchain);
  const credentials = reuseLogin ? { CODEX_HOME: authHome } : { OPENAI_API_KEY: process.env.ADF_CODEX_API_KEY };
  if (!process.stdin.isTTY) throw new Error('Native GEPA requires an interactive owner to approve Codex steps');
  const nativeAcceptance = createNativeStockAdapter({
    directory, settings, credentials,
    approve: async ({ step, model, prompt, permissions, envelopeDigest }) => {
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try {
        console.error(JSON.stringify({ step, model, prompt, permissions, envelopeDigest }, null, 2));
        return (await terminal.question('Type approve to run this exact Codex step: ')).trim() === 'approve';
      } finally { terminal.close(); }
    },
  });
  return withNativeOtel(() => runExperiment({
    mode: 'real',
    python,
    directory,
    settings,
    workloads,
    nativeAcceptance,
    verifierDigest: digest(workloads.dev.verifier),
    reflect: reuseLogin
      ? input => reflectWithCodex(executable, authHome, controls.reflectionModel, input)
      : reflectWithApi,
  }));
}

const { values } = parseArgs({ options });
const modes = ['preflight', 'run-offline', 'run-real'].filter(mode => values[mode]);
if (modes.length !== 1) throw new Error('Choose one mode: --preflight, --run-offline, --run-real');
if (values['run-offline']) {
  if (!values.python || values['state-dir'] || values['reuse-codex-login']) {
    throw new Error('--run-offline needs --python and does not accept state or login options');
  }
  // The standard CLI never offers an isolation bypass. Only Vitest owns these fixtures.
  const test = spawnSync(
    'pnpm',
    ['--filter', '@adf/cli', 'test', 'gepa-compiler-prompt', '--testNamePattern=GEPA runs development and holdout'],
    {
      cwd: experimentPath('../..'),
      stdio: 'inherit',
      env: {
        ...process.env,
        ADF_TEST_PROFILE: 'portable',
        ADF_GEPA_PYTHON: resolve(values.python),
        ADF_GEPA_OFFLINE_EVIDENCE: values.out ? resolve(values.out) : '',
      },
    },
  );
  if (test.error) throw test.error;
  process.exitCode = test.status ?? 1;
} else {
  const result = await main(values);
  const json = JSON.stringify(result, null, 2) + '\n';
  if (values.out) writeFileSync(values.out, json, { mode: 0o600 });
  console.log(json.trimEnd());
  if (result.status === 'blocked_before_search') process.exitCode = 1;
}

import { isAbsolute } from 'node:path';
import type {
  EvaluationMeasurement,
  Evaluator,
  MeasurementReader,
  VerifiedEvalManifest,
} from '@adf/plugin-sdk';
import { hostPython, resolveHostTool } from '../execution/host-tools.js';
import { configOf, createEvaluatorPlugin } from './evaluator.js';

async function readMeasurement(
  manifest: VerifiedEvalManifest,
  capabilities: MeasurementReader,
): Promise<EvaluationMeasurement> {
  for (const [path, expected] of [
    ['verifier/verify', manifest.verifierDigest],
    ['verifier/tests', manifest.testSetDigest],
    ['verifier/expected', manifest.referenceOutputDigest],
  ] as const) {
    if ((await capabilities.putBlobFromWorkspace(path)).digest !== expected) {
      throw new Error('Verifier input changed during execution');
    }
  }
  const stored = await capabilities.putBlobFromWorkspace('handoff/result.json');
  return JSON.parse(await capabilities.readBlobUtf8(stored.digest));
}

const shellEvaluator: Evaluator = {
  id: 'shell-evaluator',
  version: 1,
  probe(manifest): Readonly<Record<string, string>> {
    return manifest.toolchain.verifierExecutable === undefined
      ? { verifierExecutable: hostPython() }
      : {};
  },
  async measure({ envelope, manifest, candidate }, capabilities) {
    const config = configOf(envelope);
    const path = config.inputFiles?.[config.candidatePort] ?? 'build/candidate.cpp';
    const candidatePath =
      candidate.kind === 'git-ref'
        ? await capabilities.materializeGitRef?.(candidate, path)
        : await capabilities.materializeBlobToWorkspace(candidate.digest, path);
    if (!candidatePath) {
      throw new Error('Candidate materialization failed');
    }
    const verifier = await capabilities.materializeBlobToWorkspace(
      manifest.verifierDigest,
      'verifier/verify',
      { readOnly: true },
    );
    const testSet = await capabilities.materializeBlobToWorkspace(
      manifest.testSetDigest,
      'verifier/tests',
      { readOnly: true },
    );
    const expected = await capabilities.materializeBlobToWorkspace(
      manifest.referenceOutputDigest,
      'verifier/expected',
      { readOnly: true },
    );
    for (const [port, destination] of Object.entries(config.inputFiles ?? {})) {
      if (port !== config.candidatePort) {
        const input = envelope.inputs.find(binding => binding.consumerPort === port);
        if (!input) {
          throw new Error('Missing auxiliary input');
        }
        await capabilities.materializeBlobToWorkspace(input.ref.digest, destination);
      }
    }
    const frozen = envelope.payload.frozenToolchainFacts as Record<string, string> | undefined;
    const executable = manifest.toolchain.verifierExecutable ?? frozen?.verifierExecutable;
    if (!executable || !isAbsolute(executable)) {
      throw new Error('verifier_toolchain_unavailable: require a frozen absolute interpreter path');
    }
    try {
      // Validate file existence and executability without invoking arbitrary workflow tools.
      // Debug authorization remains the exact node / manifest permission policy.
      resolveHostTool(executable);
    } catch {
      throw new Error('verifier_toolchain_unavailable: frozen interpreter is not executable');
    }
    // The trusted verifier is responsible for compile/run and reports measurement facts only.
    const result = await capabilities.runManagedProcess({
      executable,
      args: [
        verifier,
        candidatePath,
        testSet,
        expected,
        `${capabilities.workspaceDir}/handoff/result.json`,
        ...manifest.compilerArgs,
      ],
      cwdRelative: 'build',
      candidateBuildRelative: 'build',
      stdoutRelativePath: 'handoff/stdout',
      stderrRelativePath: 'handoff/stderr',
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
    });

    if (result.exitCode !== 0 || result.signal || result.timedOut)
      throw new Error('verifier_process_failed');
    return readMeasurement(manifest, capabilities);
  },
  collect: ({ manifest }, _result, reader) => readMeasurement(manifest, reader),
};

export const shellEvaluatorPlugin = createEvaluatorPlugin(shellEvaluator);

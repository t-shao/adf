import { isAbsolute } from 'node:path';
import type { ArtifactRef, CompiledEnvelope, EvaluationReportPayload, PortSpec } from '@adf/kernel';
import { canonicalJson } from '@adf/kernel';
import type {
  ExecutionCapabilities,
  ManagedProcessResult,
  PluginExecuteResult,
  RunnerPlugin,
  VerifiedEvalManifest,
} from '@adf/plugin-sdk';
import { resolveHostTool } from '../execution/host-tools.js';
import { compileShell, safeRelative } from './shell-exec.js';

interface EvaluatorConfig {
  readonly candidatePort: string;
  readonly reportOutputPort: string;
  readonly evalSpecDigest: string;
  readonly timeoutMs?: number;
  readonly inputFiles?: Readonly<Record<string, string>>;
  readonly passOutcome: string;
  readonly failOutcome: string;
}

interface Measurement {
  readonly hardGatePassed: boolean;
  readonly metrics: Readonly<Record<string, number>>;
  readonly failureCategory?: NonNullable<EvaluationReportPayload['failureCategory']>;
  readonly summary?: string;
  readonly diagnosticsRelativePath?: string;
}

function configOf(envelope: CompiledEnvelope): EvaluatorConfig {
  return envelope.payload.config as unknown as EvaluatorConfig;
}

function validateMeasurement(value: Measurement): void {
  if (
    !value ||
    typeof value.hardGatePassed !== 'boolean' ||
    !value.metrics ||
    typeof value.metrics !== 'object' ||
    Array.isArray(value.metrics) ||
    !Object.values(value.metrics).every(
      metric => typeof metric === 'number' && Number.isFinite(metric),
    ) ||
    (value.failureCategory !== undefined &&
      !['candidate_compile_error', 'correctness_failed', 'timeout', 'other'].includes(
        value.failureCategory,
      )) ||
    (value.summary !== undefined && typeof value.summary !== 'string') ||
    (value.diagnosticsRelativePath !== undefined && !safeRelative(value.diagnosticsRelativePath))
  ) {
    throw new Error('Invalid evaluator measurement');
  }
}

function candidateOf(envelope: CompiledEnvelope): ArtifactRef {
  const candidate = envelope.inputs.find(
    input => input.consumerPort === configOf(envelope).candidatePort,
  )?.ref;
  if (!candidate) {
    throw new Error('Missing evaluator candidate');
  }
  return candidate;
}

function generatorDigest(
  candidate: ArtifactRef,
  capabilities: ExecutionCapabilities,
  manifest: VerifiedEvalManifest,
): string {
  if (candidate.producerAttemptId !== null) {
    const digest = capabilities.lookupAttemptAttribution(
      candidate.producerAttemptId,
    )?.envelopeDigest;
    if (digest) {
      return digest;
    }
  } else {
    const provenance = candidate.meta?.baselineProvenance;
    const digest = candidate.meta?.generatorEnvelopeDigest;
    if (
      provenance &&
      typeof provenance === 'object' &&
      !Array.isArray(provenance) &&
      'source' in provenance &&
      typeof provenance.source === 'string' &&
      provenance.source.trim() &&
      'verified' in provenance &&
      provenance.verified === true &&
      typeof digest === 'string' &&
      digest.trim() &&
      (manifest.verifiedBaselines === undefined ||
        manifest.verifiedBaselines.some(
          entry =>
            entry.candidateDigest === candidate.digest &&
            entry.generatorEnvelopeDigest === digest &&
            entry.source === provenance.source,
        ))
    ) {
      return digest;
    }
  }
  throw new Error('Candidate attribution unavailable');
}

async function readMeasurement(
  manifest: VerifiedEvalManifest,
  capabilities: ExecutionCapabilities,
): Promise<Measurement> {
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
  const measurement = JSON.parse(await capabilities.readBlobUtf8(stored.digest)) as Measurement;
  validateMeasurement(measurement);
  if (measurement.hardGatePassed && !Object.hasOwn(measurement.metrics, manifest.metric)) {
    throw new Error('Metric missing');
  }
  return measurement;
}

async function diagnosticArtifact(
  port: string,
  spec: PortSpec,
  digest: string,
  report: EvaluationReportPayload,
  capabilities: ExecutionCapabilities,
): Promise<ArtifactRef> {
  if (spec.kind === 'text' || spec.kind === 'json') {
    const content = await capabilities.readBlobUtf8(digest);
    if (spec.kind === 'json') {
      JSON.parse(content);
    }
  }
  return {
    ...capabilities.allocateArtifactPointer(port, digest),
    kind: spec.kind,
    producerAttemptId: capabilities.attemptId,
    parents: [report.candidatePointer],
    ...(spec.schemaRef ? { schemaRef: spec.schemaRef } : {}),
  };
}

async function publishReport(
  envelope: CompiledEnvelope,
  report: EvaluationReportPayload,
  capabilities: ExecutionCapabilities,
): Promise<Record<string, ArtifactRef>> {
  const config = configOf(envelope);
  const blob = await capabilities.putBlobBytes(Buffer.from(canonicalJson(report)));
  const specs = envelope.payload.outputsSpec as Readonly<Record<string, PortSpec>>;
  const spec = specs[config.reportOutputPort];
  const ref: ArtifactRef = {
    ...capabilities.allocateArtifactPointer(config.reportOutputPort, blob.digest),
    kind: 'eval-report',
    producerAttemptId: capabilities.attemptId,
    parents: [report.candidatePointer],
    evalReport: report,
    ...(spec?.schemaRef ? { schemaRef: spec.schemaRef } : {}),
  };
  const outputs: Record<string, ArtifactRef> = { [config.reportOutputPort]: ref };
  for (const [port, diagnosticSpec] of Object.entries(specs)) {
    if (port === config.reportOutputPort) {
      continue;
    }
    if (!report.diagnosticsRef) {
      throw new Error('Declared diagnostics output is missing');
    }
    outputs[port] = await diagnosticArtifact(
      port,
      diagnosticSpec,
      report.diagnosticsRef.digest,
      report,
      capabilities,
    );
  }
  return outputs;
}

async function collect(
  envelope: CompiledEnvelope,
  result: ManagedProcessResult,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  if (result.exitCode !== 0 || result.signal || result.timedOut) {
    return { status: 'failed', error: 'verifier_process_failed' };
  }
  try {
    const config = configOf(envelope);
    const manifest = await capabilities.resolveVerifiedEvalManifest(config.evalSpecDigest);
    const candidate = candidateOf(envelope);
    const generatorEnvelopeDigest = generatorDigest(candidate, capabilities, manifest);
    const measurement = await readMeasurement(manifest, capabilities);
    const diagnostics = measurement.diagnosticsRelativePath
      ? await capabilities.putBlobFromWorkspace(measurement.diagnosticsRelativePath)
      : undefined;
    const report: EvaluationReportPayload = {
      candidatePointer: { id: candidate.id, version: candidate.version, digest: candidate.digest },
      generatorEnvelopeDigest,
      evaluator: { ...envelope.plugin, envelopeDigest: envelope.envelopeDigest },
      evalSpecDigest: config.evalSpecDigest,
      hardGatePassed: measurement.hardGatePassed,
      metrics: measurement.metrics,
      ...(measurement.failureCategory ? { failureCategory: measurement.failureCategory } : {}),
      ...(measurement.summary === undefined ? {} : { summary: measurement.summary }),
      ...(diagnostics
        ? {
            diagnosticsRef: capabilities.allocateArtifactPointer('diagnostics', diagnostics.digest),
          }
        : {}),
    };
    return {
      status: 'succeeded',
      outcome: measurement.hardGatePassed ? config.passOutcome : config.failOutcome,
      outputs: await publishReport(envelope, report, capabilities),
    };
  } catch (error) {
    return { status: 'failed', error: String(error) };
  }
}

async function execute(
  envelope: CompiledEnvelope,
  capabilities: ExecutionCapabilities,
): Promise<PluginExecuteResult> {
  const config = configOf(envelope);
  const manifest = await capabilities.resolveVerifiedEvalManifest(config.evalSpecDigest);
  const candidate = candidateOf(envelope);
  generatorDigest(candidate, capabilities, manifest);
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
  return collect(envelope, result, capabilities);
}

export const shellEvaluatorPlugin: RunnerPlugin = {
  id: 'shell-evaluator',
  version: 1,
  validateConfig: (raw, { node }) => {
    const config = raw as unknown as EvaluatorConfig;
    const valid =
      typeof config.candidatePort === 'string' &&
      Object.hasOwn(node.inputs, config.candidatePort) &&
      typeof config.reportOutputPort === 'string' &&
      Object.keys(node.outputs).length <= 2 &&
      Object.entries(node.outputs).every(
        ([port, spec]) =>
          port === config.reportOutputPort || ['file', 'text', 'json'].includes(spec.kind),
      ) &&
      node.outputs[config.reportOutputPort]?.kind === 'eval-report' &&
      /^[0-9a-f]{64}$/.test(config.evalSpecDigest) &&
      node.outcomes.includes(config.passOutcome) &&
      node.outcomes.includes(config.failOutcome) &&
      (config.timeoutMs === undefined ||
        (Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0)) &&
      Object.entries(config.inputFiles ?? {}).every(
        ([port, path]) =>
          Object.hasOwn(node.inputs, port) && safeRelative(path) && path.startsWith('build/'),
      );
    return valid
      ? []
      : [{ code: 'invalid_shell_evaluator_config', message: 'Invalid plugin configuration' }];
  },
  compile: compileShell,
  execute,
  collectResult: collect,
};

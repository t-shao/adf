import type { RunnerPlugin } from '@adf/plugin-sdk';
import {
  agyPlugin,
  codexPlugin,
  PluginRegistry,
  routerPlugin,
  shellEvaluatorPlugin,
  shellExecPlugin,
} from '../../src/index.js';

export const numericVerifier =
  'import json,sys,pathlib\npathlib.Path(sys.argv[4]).write_text(json.dumps({"hardGatePassed":True,"metrics":{"score":int(pathlib.Path(sys.argv[1]).read_text())}}))\n';

/**
 * Test-only double for the numeric comparison fixture. It never runs a
 * subprocess or candidate code; the real plugin still performs attribution,
 * manifest verification, report collection and publication.
 */
const numericEvaluator: RunnerPlugin = {
  ...shellEvaluatorPlugin,
  execute: (envelope, capabilities) =>
    shellEvaluatorPlugin.execute(envelope, {
      ...capabilities,
      runManagedProcess: async spec => {
        const manifest = await capabilities.resolveVerifiedEvalManifest(
          String(
            envelope.payload.config &&
              (envelope.payload.config as Record<string, unknown>).evalSpecDigest,
          ),
        );
        if (
          (await capabilities.readBlobUtf8(manifest.verifierDigest)) !== numericVerifier ||
          spec.candidateBuildRelative !== 'build' ||
          envelope.inputs.length !== 1
        ) {
          throw new Error('Numeric evaluator double received a non-fixture request');
        }
        const value = await capabilities.readBlobUtf8(envelope.inputs[0]!.ref.digest);
        if (!/^-?\d+$/.test(value.trim())) {
          throw new Error('Numeric evaluator double requires integer fixture data');
        }
        const result = await capabilities.putBlobBytes(
          Buffer.from(
            JSON.stringify({
              hardGatePassed: true,
              metrics: { score: Number(value) },
            }),
          ),
        );
        await capabilities.materializeBlobToWorkspace(result.digest, 'handoff/result.json');
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          durationMs: 0,
          stdoutPreview: '',
          stderrPreview: '',
        };
      },
    }),
};

export function numericFixtureRegistry(): PluginRegistry {
  return new PluginRegistry([
    routerPlugin,
    shellExecPlugin,
    numericEvaluator,
    codexPlugin,
    agyPlugin,
  ]);
}

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { computeCanonicalDigest, type EvolutionProposal } from '@adf/kernel';
import { stringify } from 'yaml';
import {
  expandTemplateConfig,
  parseTemplateYaml,
  templateIds,
  templateRegistry,
} from '../templates/index.js';
import { object, string } from '../templates/validation.js';
import type { WebOptions } from './server.js';
import { call, put, type StudioDriver } from './studio.js';

const MAX_TEMPLATE_YAML_BYTES = 2 * 1024 * 1024;
export const MAX_STUDIO_REQUEST_BYTES = 4 * 1024 * 1024;

function validateTemplateYamlSize(yaml: string): void {
  if (Buffer.byteLength(yaml, 'utf8') > MAX_TEMPLATE_YAML_BYTES)
    throw new Error('Template YAML exceeds 2 MiB');
  if (Buffer.byteLength(JSON.stringify({ yaml }), 'utf8') > MAX_STUDIO_REQUEST_BYTES)
    throw new Error('Template YAML import payload exceeds 4 MiB');
}

export function templates(options: WebOptions) {
  return {
    templates: templateIds.map(id => ({
      id,
      description: templateRegistry[id].description,
      defaults: parseTemplateYaml(templateRegistry[id].yaml),
      runners: ['codex', 'agy', 'shell-exec'],
      inputChoices: ['text', 'path'],
    })),
    repositories: Object.keys(options.repositories ?? {}),
    allowLocalFiles: Boolean(options.allowReadRoots?.length),
  };
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function allowedAssetPath(path: string, options: WebOptions): string {
  if (!isAbsolute(path)) throw new Error('Local asset paths must be absolute');
  const actual = realpathSync(path);
  const roots = (options.allowReadRoots ?? []).map(root => realpathSync(root));
  if (!roots.some(root => within(root, actual)))
    throw new Error('Local asset outside allowed roots');
  return actual;
}

async function inputFiles(
  driver: StudioDriver,
  config: Record<string, unknown>,
  options: WebOptions,
) {
  const inputs = [config.input];
  if (config.template === 'compiler-opt') {
    const evaluation = object(config.evalSpec, 'evalSpec');
    inputs.push(evaluation.verifier, evaluation.testSet, evaluation.referenceOutput);
  }
  const files = new Map<string, Buffer>();
  for (const raw of inputs) {
    const asset = object(raw, 'asset', ['text', 'path']);
    if (!Object.hasOwn(asset, 'path')) continue;
    const path = string(asset.path, 'asset.path');
    const actual = allowedAssetPath(path, options);
    const stat = statSync(actual);
    if (!stat.isFile() || stat.size > 1024 * 1024)
      throw new Error('Expected a regular asset of at most 1 MiB');
    // The Driver independently authorizes the opened descriptor and hashes the bytes.
    const imported = await call<{ digest: string; byteLength: number }>(driver, 'blob.put', {
      sourcePath: actual,
    });
    if (imported.byteLength > 1024 * 1024) throw new Error('Local asset exceeds 1 MiB');
    files.set(path, await driver.blob(imported.digest));
  }
  return files;
}

export async function launch(driver: StudioDriver, raw: unknown, options: WebOptions) {
  const input = object(raw, 'launch', ['templateId', 'runId', 'config', 'repo']);
  const runId = string(input.runId, 'runId');
  const templateId = string(input.templateId, 'templateId');
  const config = object(input.config, 'config');
  if (config.template !== templateId)
    throw new Error('Template selection and configuration differ');
  if (config.runMode !== undefined && config.runMode !== 'debug')
    throw new Error('Studio launches debug runs only');
  const repositories =
    input.repo === undefined
      ? undefined
      : (() => {
          const repo = object(input.repo, 'repo', ['repoId', 'baseCommit']);
          const repoId = string(repo.repoId, 'repoId');
          if (!Object.hasOwn(options.repositories ?? {}, repoId))
            throw new Error('Unknown registered repository');
          return { [repoId]: { repoId, baseCommit: string(repo.baseCommit, 'baseCommit') } };
        })();
  const files = await inputFiles(driver, config, options);
  const expanded = expandTemplateConfig(config, {
    readFile: path => {
      const bytes = files.get(path);
      if (!bytes) throw new Error('Asset not authorized');
      return bytes;
    },
  });
  for (const blob of expanded.blobs) {
    if ((await put(driver, blob.bytes)) !== blob.digest) throw new Error('Asset digest mismatch');
  }
  const params = {
    runId,
    runMode: 'debug',
    bundle: expanded.bundle,
    parameters: expanded.parameters,
    entryArtifacts: expanded.entryArtifacts,
    ...(repositories === undefined ? {} : { repositories }),
  };
  return call(driver, 'run', {
    ...params,
    idempotencyKey: `studio-launch-${computeCanonicalDigest(params)}`,
  });
}

function validateAndSanitizeTemplate(raw: unknown, sanitize: (value: unknown) => unknown) {
  // Reuse the compiler's complete configuration validation without opening
  // host files or publishing assets. Launch still authorizes actual bytes.
  const validationOptions = { readFile: () => new Uint8Array() };
  expandTemplateConfig(raw, validationOptions);
  const sanitized = sanitize(raw);
  expandTemplateConfig(sanitized, validationOptions);
  return sanitized;
}

// YAML is parsed only on the server using the same strict CLI template parser.
export function importTemplate(raw: unknown, sanitize: (value: unknown) => unknown) {
  const input = object(raw, 'import', ['yaml']);
  const yaml = string(input.yaml, 'yaml');
  validateTemplateYamlSize(yaml);
  const config = object(parseTemplateYaml(yaml), 'config');
  return validateAndSanitizeTemplate(config, sanitize);
}

function isEvolutionProposal(raw: unknown): raw is EvolutionProposal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'template' in raw) return false;
  const proposal = raw as Record<string, unknown>;
  return (
    typeof proposal.proposalId === 'string' &&
    proposal.proposalId.length > 0 &&
    typeof proposal.targetChangeSummary === 'string' &&
    Array.isArray(proposal.evidenceRunIds) &&
    proposal.evidenceRunIds.every(runId => typeof runId === 'string' && runId.length > 0) &&
    [proposal.baselineBundleDigest, proposal.proposedBundleDigest, proposal.evalSpecDigest].every(
      digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest),
    )
  );
}

export function exportYaml(raw: unknown, sanitize: (value: unknown) => unknown) {
  const isProposal = isEvolutionProposal(raw);
  const value = isProposal ? sanitize(raw) : validateAndSanitizeTemplate(raw, sanitize);
  const yaml = stringify(value);
  if (!isProposal) validateTemplateYamlSize(yaml);
  return { yaml };
}

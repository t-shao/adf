import { createHash } from 'node:crypto';
import { type AssetRef, computeCanonicalDigest as digest, type ExecStepNode } from '@adf/kernel';
import { fields, isDigest, memoryName } from '../feedback/scope.js';
import { admitsAgentInput } from '../runner-identities.js';

export interface RsiTarget {
  readonly contractDigest?: string;
  readonly workflow: string;
  readonly role: string;
  /** Original, policy-controlled node, before any releases. */
  readonly node: ExecStepNode;
}

export type AssetChange =
  | { readonly kind: 'prompt'; readonly text: string }
  | {
      readonly kind: 'skill';
      readonly id: string;
      /** SKILL.md and explicitly selected, owner-supplied text. Never resolve file paths here. */
      readonly text: string;
      readonly references?: Readonly<Record<string, string>>;
    };

export interface Revision {
  readonly node: ExecStepNode;
  /** Only the new or replaced assets, to be imported into the run CAS. */
  readonly texts: readonly string[];
}

export interface RevisionAsset extends AssetRef {
  readonly kind: 'prompt' | 'skill';
  readonly text: string;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function targetKey(project: string, { workflow, role, node, contractDigest }: RsiTarget) {
  if (contractDigest !== undefined && !isDigest(contractDigest))
    throw new Error('Invalid evaluation contract');
  if (!memoryName(workflow) || !memoryName(role) || !admitsAgentInput(node.runner, 'textAssets'))
    throw new Error('RSI requires an admitted agent role with text assets');
  return digest([project, workflow, role, node, ...(contractDigest ? [contractDigest] : [])]);
}

/** Holdout grants pin this capture-free node. Never alter the development target. */
export function evaluationNode(node: ExecStepNode): ExecStepNode {
  const { trajectory, ...config } = node.config;
  if (trajectory === undefined) return node;
  if (trajectory !== 'development') throw new Error('Unknown trajectory declaration');
  return { ...node, config };
}

function references(node: ExecStepNode) {
  const prompt = node.config.promptRef as AssetRef;
  const skills = (node.config.skills ?? []) as (AssetRef & { mode: 'required' | 'optional' })[];
  if (
    prompt?.kind !== 'prompt' ||
    !Array.isArray(skills) ||
    skills.some(
      skill => skill.kind !== 'skill' || !['required', 'optional'].includes(skill.mode),
    ) ||
    [prompt, ...skills].some(
      ref =>
        !memoryName(ref.id) ||
        !isDigest(ref.digest) ||
        !Number.isSafeInteger(ref.version) ||
        ref.version < 1,
    ) ||
    new Set([prompt, ...skills].map(ref => ref.id)).size !== skills.length + 1
  )
    throw new Error('Invalid base Prompt or Skill references');
  return { prompt, skills };
}

/** Select from the registered node, never the published overlay. New Skills have no base. */
export function originalAsset(
  node: ExecStepNode,
  asset: { kind: 'prompt' } | Pick<RevisionAsset, 'kind' | 'id'>,
): AssetRef | undefined {
  const { prompt, skills } = references(node);
  return asset.kind === 'prompt' ? prompt : skills.find(skill => skill.id === asset.id);
}

function assetText(change: AssetChange, promptId: string) {
  const { kind, text } = change;
  if (typeof text !== 'string' || !text.trim()) throw new Error('Empty RSI asset');
  if (kind === 'prompt' && fields(change, ['kind', 'text'])) return text;
  if (
    kind !== 'skill' ||
    !fields(change, ['kind', 'id', 'text', 'references']) ||
    !memoryName(change.id) ||
    change.id === promptId
  )
    throw new Error('Invalid RSI asset change');
  const { references = {} } = change;
  if (!references || typeof references !== 'object' || Array.isArray(references))
    throw new Error('Expected Skill reference texts');
  const parts = [text];
  for (const path of Object.keys(references).sort()) {
    const content = references[path];
    const [directory, ...names] = path.split('/');
    if (
      directory !== 'references' ||
      !names.length ||
      !names.every(memoryName) ||
      typeof content !== 'string' ||
      !content.trim()
    )
      throw new Error('Invalid Skill reference');
    parts.push(`## ${path}\n\n${content}`);
  }
  return parts.join('\n\n');
}

/** Restrict the change surface to a single text. Never merge arbitrary node config. */
export function revise(
  node: ExecStepNode,
  assets: readonly RevisionAsset[],
  change: AssetChange,
  revision: number,
) {
  const { prompt, skills } = references(node);
  const { kind } = change;
  const text = assetText(change, prompt.id);
  if (
    text.includes('\0') ||
    Buffer.from(text).toString('utf8') !== text ||
    Buffer.byteLength(text) > 64 * 1024
  )
    throw new Error('Invalid RSI asset change');
  const id = kind === 'prompt' ? prompt.id : change.id;
  const base = kind === 'prompt' ? prompt : skills.find(skill => skill.id === id);
  const previous = assets.find(asset => asset.id === id) ?? base;
  const version = (base?.version ?? 0) + revision;
  const identity = hash(text);
  if (!Number.isSafeInteger(version)) throw new Error('Invalid RSI version');
  if (previous?.digest === identity) return;
  const updated: RevisionAsset = { id, kind, version, digest: identity, text };
  return assets.some(asset => asset.id === id)
    ? assets.map(asset => (asset.id === id ? updated : asset))
    : [...assets, updated];
}

export function materialize(node: ExecStepNode, assets: readonly RevisionAsset[]): Revision {
  const { prompt, skills } = references(node);
  const byId = new Map(skills.map(skill => [skill.id, skill]));
  let promptRef = prompt;
  for (const { text, ...ref } of assets) {
    if (hash(text) !== ref.digest) throw new Error('RSI asset integrity mismatch');
    if (ref.kind === 'prompt') promptRef = ref;
    else byId.set(ref.id, { ...ref, mode: byId.get(ref.id)?.mode ?? 'required' });
  }
  const config = {
    ...node.config,
    promptRef,
    ...(byId.size ? { skills: [...byId.values()] } : {}),
  };
  return { node: { ...node, config }, texts: assets.map(asset => asset.text) };
}

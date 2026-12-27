import { createHash } from 'node:crypto';
import { type AssetRef, computeCanonicalDigest as digest } from '@adf/kernel';
import { fields, isDigest, memoryName, validText } from '../feedback/scope.js';
import type { AssetChange, RevisionAsset, RsiTarget } from './assets.js';

/** An owner-reviewed, falsifiable claim about one asset of this target role.
 * The prediction and guard describe the frozen tests. They never configure a gate. */
export interface Hypothesis {
  readonly mechanism: string;
  readonly evidence: readonly string[];
  readonly prediction: string;
  readonly guard: string;
  readonly asset: {
    readonly kind: AssetChange['kind'];
    readonly id: string;
    readonly references?: readonly string[];
  };
  /** Explain why the edits depend on one another, with an ablation or manual check. */
  readonly coordination?: string;
}

/** Conservative UTF-8 edit budget. Count removed plus inserted bytes in the smallest
 * contiguous replacement. Distant disjoint edits can cost more, never less. */
export function editBytes(before: string, after: string) {
  const left = Buffer.from(before);
  const right = Buffer.from(after);
  const length = Math.min(left.length, right.length);
  let start = 0;
  while (start < length && left[start] === right[start]) start++;
  let end = 0;
  while (end < length - start && left[left.length - 1 - end] === right[right.length - 1 - end])
    end++;
  return left.length + right.length - 2 * (start + end);
}

export function validateHypothesis(hypothesis: Hypothesis, evidence: readonly string[]) {
  if (
    !fields(hypothesis, [
      'mechanism',
      'prediction',
      'guard',
      'asset',
      'evidence',
      'coordination',
    ]) ||
    ![hypothesis.mechanism, hypothesis.prediction, hypothesis.guard].every(text =>
      validText(text, 512),
    ) ||
    !Array.isArray(hypothesis.evidence) ||
    !hypothesis.evidence.length ||
    hypothesis.evidence.length > 20 ||
    new Set(hypothesis.evidence).size !== hypothesis.evidence.length ||
    !hypothesis.evidence.every(id => isDigest(id) && evidence.includes(id))
  )
    throw new Error('Expected one hypothesis backed by active development evidence');
  const { asset, coordination } = hypothesis;
  if (
    !fields(asset, ['id', 'kind', 'references']) ||
    !memoryName(asset.id) ||
    (asset.kind !== 'skill' && asset.kind !== 'prompt') ||
    (asset.references !== undefined &&
      (asset.kind !== 'skill' ||
        !Array.isArray(asset.references) ||
        new Set(asset.references).size !== asset.references.length ||
        !asset.references.every(path => {
          if (typeof path !== 'string') return false;
          const [directory, ...parts] = path.split('/');
          return directory === 'references' && parts.length > 0 && parts.every(memoryName);
        }))) ||
    ((asset.references?.length || coordination !== undefined) && !validText(coordination, 512))
  )
    throw new Error('Change outside hypothesis asset or missing coordination review');
}

/** The original text is a transient CAS witness. Only the hypothesis and count are stored. */
export function checkHypothesis(
  hypothesis: Hypothesis,
  evidence: readonly string[],
  target: RsiTarget,
  change: AssetChange,
  assets: readonly RevisionAsset[],
  previous: readonly RevisionAsset[],
  original?: string,
) {
  validateHypothesis(hypothesis, evidence);
  const { asset } = hypothesis;
  const paths = change.kind === 'skill' ? Object.keys(change.references ?? {}).sort() : [];
  const config = target.node.config;
  const base =
    change.kind === 'prompt'
      ? (config.promptRef as AssetRef)
      : (config.skills as readonly AssetRef[] | undefined)?.find(skill => skill.id === change.id);
  const id = change.kind === 'prompt' ? base!.id : change.id;
  if (
    asset.id !== id ||
    asset.kind !== change.kind ||
    digest([...(asset.references ?? [])].sort()) !== digest(paths)
  )
    throw new Error('Change outside hypothesis asset or missing coordination review');
  const active = previous.find(item => item.id === id);
  const updated = assets.find(item => item.id === id)!;
  const before = active?.text ?? (base ? original : '');
  if (
    typeof before !== 'string' ||
    (!active && base && createHash('sha256').update(before).digest('hex') !== base.digest)
  )
    throw new Error('Missing or mismatched original RSI asset');
  const bytes = editBytes(before, updated.text);
  if (bytes > 2048) throw new Error('RSI edit exceeds 2048 UTF-8 bytes');
  return { hypothesis, editBytes: bytes };
}

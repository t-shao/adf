/** Positive readings of a ratio-scale metric. Sample identities remain server-side. */
export interface RatioMetric {
  key: string;
  label: string;
  unit: string;
  direction: 'minimize' | 'maximize';
  samples: Readonly<Record<string, number>>;
}

export function ratioMetric(metric: RatioMetric) {
  const { key, label, unit, direction } = metric;
  if (!metric.samples || typeof metric.samples !== 'object' || Array.isArray(metric.samples))
    throw new Error('Expected samples keyed by id');
  const samples = new Map(Object.entries(metric.samples));
  if (
    ![key, label, unit].every(item => typeof item === 'string' && item.trim()) ||
    (direction !== 'minimize' && direction !== 'maximize') ||
    !samples.size
  )
    throw new Error('Invalid ratio metric');
  for (const [id, value] of samples) {
    if (!id.trim() || !Number.isFinite(value) || value <= 0)
      throw new Error('Expected positive paired readings');
  }
  return { key, label, unit, direction, samples };
}

/** Only use inside the host's session-scoped digest. Values and display labels may vary. */
export function pairingIdentity(metric: ReturnType<typeof ratioMetric>) {
  return [metric.key, metric.unit, metric.direction, [...metric.samples.keys()].sort()];
}

// Never compare by array position or silently drop unmatched cases. Each
// matched sample has equal weight, including those with identical values.
export function pairedReadings(
  left: ReturnType<typeof ratioMetric>,
  right: ReturnType<typeof ratioMetric>,
) {
  if (
    left.key !== right.key ||
    left.unit !== right.unit ||
    left.direction !== right.direction ||
    left.samples.size !== right.samples.size
  )
    return;
  let better = 0;
  let worse = 0;
  let tied = 0;
  let total = 0;
  for (const [key, base] of left.samples) {
    const other = right.samples.get(key);
    if (other === undefined) return;
    const gain =
      left.direction === 'minimize'
        ? Math.log(base) - Math.log(other)
        : Math.log(other) - Math.log(base);
    total += gain;
    if (base === other) tied++;
    else if (left.direction === 'minimize' ? other < base : other > base) better++;
    else worse++;
  }
  const ratio = Math.exp(total / left.samples.size);
  if (!Number.isFinite(ratio) || ratio <= 0) return;
  return { label: left.label, ratio, better, tied, worse };
}

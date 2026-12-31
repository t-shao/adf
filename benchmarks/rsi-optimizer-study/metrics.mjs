export function contiguousEditBytes(before, after) {
  const left = Buffer.from(before);
  const right = Buffer.from(after);
  const length = Math.min(left.length, right.length);
  let start = 0;
  while (start < length && left[start] === right[start]) start++;
  let end = 0;
  while (end < length - start && left[left.length - 1 - end] === right[right.length - 1 - end]) {
    end++;
  }
  return left.length + right.length - 2 * (start + end);
}

function lines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function commonLines(left, right) {
  const width = right.length + 1;
  const cells = (left.length + 1) * width;
  // Charge the whole unmatched region when the LCS table would be too large.
  if (cells > 4_000_000) return [];
  const lengths = new Uint32Array(cells);
  for (let row = left.length - 1; row >= 0; row--) {
    for (let column = right.length - 1; column >= 0; column--) {
      const index = row * width + column;
      lengths[index] =
        left[row] === right[column]
          ? 1 + lengths[index + width + 1]
          : Math.max(lengths[index + width], lengths[index + 1]);
    }
  }
  const matches = [];
  let row = 0;
  let column = 0;
  while (row < left.length && column < right.length) {
    const index = row * width + column;
    if (left[row] === right[column]) {
      matches.push([row, column]);
      row++;
      column++;
    } else if (lengths[index + width] >= lengths[index + 1]) {
      row++;
    } else {
      column++;
    }
  }
  return matches;
}

export function hunkEditStats(before, after) {
  const left = lines(before);
  const right = lines(after);
  while (left.length && left.at(-1) === right.at(-1)) {
    left.pop();
    right.pop();
  }
  let prefix = 0;
  while (prefix < left.length && left[prefix] === right[prefix]) prefix++;
  const removed = left.slice(prefix);
  const inserted = right.slice(prefix);
  const matches = commonLines(removed, inserted);
  matches.push([removed.length, inserted.length]);
  let hunkCount = 0;
  let removedBytes = 0;
  let insertedBytes = 0;
  let from = 0;
  let to = 0;
  for (const [row, column] of matches) {
    if (row !== from || column !== to) {
      hunkCount++;
      removedBytes += Buffer.byteLength(removed.slice(from, row).join(''));
      insertedBytes += Buffer.byteLength(inserted.slice(to, column).join(''));
    }
    from = row + 1;
    to = column + 1;
  }
  return {
    hunkEditBytes: removedBytes + insertedBytes,
    hunkCount,
    removedBytes,
    insertedBytes,
    beforeBytes: Buffer.byteLength(before),
    afterBytes: Buffer.byteLength(after),
  };
}

export function classifyEditBudget(before, after, limit = 2048) {
  const contiguous = contiguousEditBytes(before, after);
  const { hunkEditBytes, hunkCount } = hunkEditStats(before, after);
  const strictAllowed = contiguous <= limit;
  const hunkAllowed = hunkEditBytes <= limit;
  return {
    contiguousEditBytes: contiguous,
    hunkEditBytes,
    hunkCount,
    strictAllowed,
    hunkAllowed,
    falsePositive: !strictAllowed && hunkAllowed,
  };
}

export function summarizeEditTelemetry(entries) {
  const total = entries.length;
  const strictAllowed = entries.filter(entry => entry.strictAllowed).length;
  const hunkAllowed = entries.filter(entry => entry.hunkAllowed).length;
  const falsePositives = entries.filter(entry => entry.falsePositive).length;
  const falsePositiveRate = total ? falsePositives / total : 0;
  let recommendation = '继续采样';
  if (falsePositiveRate >= 0.2) recommendation = '升级多区段 diff';
  else if (falsePositiveRate < 0.1) recommendation = '保持现状';
  return { total, strictAllowed, hunkAllowed, falsePositives, falsePositiveRate, recommendation };
}

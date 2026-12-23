/** Wire format shared by workflow verifiers and validation of archived previews.
 * Plain text works for any verifier. The standard evaluation report wraps it in summary. */
export function failureExample(text: string): string | undefined {
  let line = text.split(/\r?\n/u, 1)[0];
  if (text.startsWith('{')) {
    try {
      const report = JSON.parse(text);
      if (report.hardGatePassed !== false || typeof report.summary !== 'string') return;
      line = report.summary;
    } catch {
      return;
    }
  }
  const example = line?.match(/^Counterexample: (.+)$/u)?.[1];
  if (example?.trim() && Buffer.byteLength(example) <= 256 && !/[\p{Cc}\p{Cs}]/u.test(example))
    return example;
}

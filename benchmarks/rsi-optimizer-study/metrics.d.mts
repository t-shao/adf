export function contiguousEditBytes(before: string, after: string): number;
export interface HunkStats {
  hunkEditBytes: number;
  hunkCount: number;
  removedBytes: number;
  insertedBytes: number;
  beforeBytes: number;
  afterBytes: number;
}
export function hunkEditStats(before: string, after: string): HunkStats;
export interface EditTelemetry {
  contiguousEditBytes: number;
  hunkEditBytes: number;
  hunkCount: number;
  strictAllowed: boolean;
  hunkAllowed: boolean;
  falsePositive: boolean;
}
export function classifyEditBudget(before: string, after: string, limit?: number): EditTelemetry;
export function summarizeEditTelemetry(entries: readonly EditTelemetry[]): {
  total: number;
  strictAllowed: number;
  hunkAllowed: number;
  falsePositives: number;
  falsePositiveRate: number;
  recommendation: string;
};

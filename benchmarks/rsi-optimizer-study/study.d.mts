import type { StudyCase, StudySplit } from '../../packages/runtime/dist/host/index.js';
import type { EditTelemetry } from './metrics.mjs';

export interface SplitOptions {
  devFeedback?: readonly string[];
  devPareto?: readonly string[];
  selection?: readonly string[];
  final?: readonly string[];
  useSourceDigestAsTaskDigest?: boolean;
}
export interface NativeSample extends StudyCase {
  taskId: string;
  family: 'histogram' | 'matmul' | 'boxfilter' | 'conv1d';
  size: number;
  rows: number;
  width: number;
  repeats: number;
  source: string;
}
export function sample(taskId: string): NativeSample;
export interface StudyRoster {
  split: StudySplit;
  development: NativeSample[];
  devFeedback: string[];
  devPareto: string[];
}
export function buildStudySplit(options?: SplitOptions): StudyRoster;
export interface Budget {
  dev: number;
  reflect: number;
}
export class BudgetExhausted extends Error {}
export class StudyLedger {
  constructor(directory: string, limits: Budget);
  readonly directory: string;
  readonly limits: Readonly<Budget>;
  close(): void;
  read(name: string): unknown;
  freeze(name: string, value: unknown): void;
  recordElapsed(ms: number): void;
  elapsedMs(): number;
  recordSearchRestart(): void;
  searchRestarts(): number;
  spent(): Budget;
  cached<T>(prompt: string, taskDigest: string): T | undefined;
  evaluate<T>(prompt: string, taskDigest: string, run: (slot: number) => Promise<T>): Promise<T>;
  reflect<T>(run: (slot: number) => Promise<T>): Promise<T>;
  recordProposal(baseline: string, prompt: string): void;
  proposals(): { sequence: number; promptDigest: string; prompt: string }[];
  telemetry(): (EditTelemetry & { sequence: number })[];
}

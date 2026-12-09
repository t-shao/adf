import type { freezeWorkloads } from './workflow.mjs';

type Host = {
  mode: 'offline' | 'real';
  python: string;
  directory: string;
  dataDir: string;
  settings: { model: string; executable: string; codexVersion: string; isolation: string };
  workloads: ReturnType<typeof freezeWorkloads>;
  verifierDigest: string;
  credentials: Readonly<Record<string, string>>;
  connect?: (
    directory: string,
    args: string[],
  ) => Promise<{
    close(): Promise<void>;
    call<Result>(method: string, params: Record<string, unknown>): Promise<Result>;
  }>;
  reflect(input: unknown, slot: number): string | Promise<string>;
};

export function runExperiment(host: Host): Promise<unknown>;

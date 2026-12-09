type Kind = 'dev' | 'reflect' | 'baseline' | 'proposed';

export function lockDirectory(directory: string): () => void;

export class Ledger {
  constructor(path: string);
  close(): void;
  reserve(kind: Kind, request: unknown): number | undefined;
  rows(kind: Kind): { slot: number; request: unknown; result: unknown }[];
  spent(): Record<Kind, number>;
}

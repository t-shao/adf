export type IsolationCapability<
  Backend extends string = 'seatbelt' | 'bubblewrap' | 'bubblewrap-landlock' | 'none',
> =
  | { readonly available: true; readonly backend: Backend }
  | { readonly available: false; readonly reason: string };

/**
 * Platform-neutral Agent filesystem contract. Only the backend knows how a
 * system read root, writable workspace, or protected prefix is represented.
 */
export interface AgentIsolationRequest {
  readonly executable: string;
  readonly args: readonly string[];
  readonly workspace: string;
  readonly additionalReadRoots?: readonly string[];
  readonly additionalReadFiles?: readonly string[];
  readonly protectedPrefixes: readonly string[];
  readonly readOnlyFiles?: readonly string[];
  readonly denyNetwork?: boolean;
  /** Host-only managed roots must never be mounted as Agent read roots. */
  readonly privateReadRoots?: readonly string[];
  /** The supervisor supplies a lifetime sentinel descriptor only for actual execution. */
  readonly supervised?: boolean;
}

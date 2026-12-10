import type { RpcError, RpcErrorData, RpcId, RpcResponse } from './types.js';

export const ERROR_CODES = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  internal_error: -32603,
  not_initialized: -32001,
  incompatible_version: -32002,
  driver_busy: -32003,
  capability_not_supported: -32004,
  idempotency_conflict: -32010,
  run_not_found: -32011,
  stale_conflict: -32012,
  run_id_conflict: -32013,
  fork_rejected: -32020,
  production_fork_not_supported: -32021,
  validation_failed: -32022,
  blob_not_found: -32030,
  blob_digest_mismatch: -32031,
  path_access_denied: -32032,
  debug_isolation_refused: -32040,
  deployment_mismatch: -32041,
} as const;

export class RpcFault extends Error {
  readonly rpcError: RpcError;
  constructor(
    private readonly code: keyof typeof ERROR_CODES,
    message: string = code,
    data: Partial<RpcErrorData> = {},
  ) {
    super(message);
    this.rpcError = { code: ERROR_CODES[code], message, data: { code, ...data } };
  }

  clone(): RpcFault {
    return new RpcFault(this.code, this.message, structuredClone(this.rpcError.data));
  }
}

export function errorResponse(id: RpcId, fault: RpcFault): RpcResponse {
  return { jsonrpc: '2.0', id, error: fault.rpcError };
}

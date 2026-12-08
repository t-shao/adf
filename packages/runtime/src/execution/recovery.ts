export interface RecoveryEvidence {
  readonly kind: 'in_process' | 'process_group';
  readonly phase: string;
  readonly kernelStatus: string;
  readonly stopFence: boolean;
  readonly pendingCompile?: boolean;
  readonly neverReleased: boolean;
  readonly stopped: boolean;
  readonly completeResult: boolean;
  readonly verifiedSupervisor: boolean;
}

export type RecoveryDecision =
  | { readonly priority: 1; readonly action: 'recompute' | 'supersede' }
  | { readonly priority: 2; readonly action: 'report_stopped' | 'stop_group' | 'isolate' }
  | { readonly priority: 3; readonly action: 'report_result' }
  | { readonly priority: 4; readonly action: 'report_unknown_failure' }
  | { readonly priority: 5; readonly action: 'supervise' }
  | { readonly priority: 6; readonly action: 'isolate' };

export function decideRecovery(evidence: RecoveryEvidence): RecoveryDecision {
  const stopping = evidence.stopFence || evidence.kernelStatus === 'stopping';
  if (
    !stopping &&
    (evidence.pendingCompile || evidence.kind === 'in_process' || evidence.neverReleased)
  ) {
    return {
      priority: 1,
      action:
        evidence.kernelStatus === 'running' || evidence.pendingCompile ? 'recompute' : 'supersede',
    };
  }
  if (stopping) {
    if (
      (evidence.neverReleased || evidence.stopped || evidence.kind === 'in_process') &&
      evidence.kernelStatus === 'stopping'
    ) {
      return { priority: 2, action: 'report_stopped' };
    }
    return { priority: 2, action: evidence.verifiedSupervisor ? 'stop_group' : 'isolate' };
  }
  if (evidence.kernelStatus === 'running' && evidence.stopped && evidence.completeResult) {
    return { priority: 3, action: 'report_result' };
  }
  if (
    evidence.kernelStatus === 'running' &&
    evidence.stopped &&
    ['launched', 'result_staged', 'needs_recovery'].includes(evidence.phase)
  ) {
    return { priority: 4, action: 'report_unknown_failure' };
  }
  if (evidence.kernelStatus === 'running' && evidence.verifiedSupervisor) {
    return { priority: 5, action: 'supervise' };
  }
  return { priority: 6, action: 'isolate' };
}

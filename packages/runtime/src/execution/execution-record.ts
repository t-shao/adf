export interface ExecutionRow {
  readonly run_id: string;
  readonly attempt_id: string;
  readonly execution_kind: 'in_process' | 'process_group';
  readonly phase: string;
  readonly stop_fence: number;
  readonly launch_token: string;
  readonly workspace_path: string | null;
  readonly supervisor_marker: string | null;
  readonly pgid: number | null;
  readonly supervisor_pid: number | null;
  readonly staged_result_json: string | null;
  readonly start_intent_id: string;
}

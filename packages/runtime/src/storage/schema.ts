export const schema = `
-- 1. Run 目录与事件头锚点
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,                 -- running | completed | failed | cancelled
  run_mode TEXT NOT NULL,               -- production | debug
  bundle_digest TEXT NOT NULL,
  source_run_id TEXT,
  source_checkpoint_id TEXT,
  source_event_seq INTEGER,
  proposal_id TEXT,
  experiment_spec_digest TEXT,          -- 可选：受控对照实验运行前冻结的 ExperimentSpec CAS 摘要
  head_event_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 2. 唯一真相事件流水账
CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  id_seq_after INTEGER NOT NULL,
  payload_json TEXT NOT NULL,           -- 规范化完整 KernelEvent JSON
  PRIMARY KEY (run_id, event_seq),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 3. 业务幂等回执单（scope 使用 canonicalJson 编码的结构化元组；外部/结果/停机作用域互不混用）
CREATE TABLE IF NOT EXISTS receipts (
  scope TEXT NOT NULL,                  -- 如 ["rpc","run"] | ["rpc","fork",srcRunId,ckptId] | ["rpc","run_cmd",runId,method] | ["internal","attempt_report",runId,attemptId]
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_digest TEXT NOT NULL,         -- 规范化业务请求载荷 SHA-256（不含 JSON-RPC id）
  outcome_kind TEXT NOT NULL,           -- result | business_error（瞬时存储/锁故障绝不缓存）
  response_json TEXT NOT NULL,          -- 仅存业务 result 或 error.data，重试时以本次 JSON-RPC id 包装返回
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope, idempotency_key)
);

-- 4. Kernel 意图派发队列（compile / start / stop / notify_gate）
CREATE TABLE IF NOT EXISTS outbox (
  run_id TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- compile | start | stop | notify_gate
  attempt_id TEXT,
  gate_instance_id TEXT,
  payload_json TEXT NOT NULL,           -- 完整 ActionIntent JSON
  state TEXT NOT NULL,                  -- pending | dispatched | completed | superseded
  created_event_seq INTEGER NOT NULL,
  completed_event_seq INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, intent_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 5. 受管执行与进程组监督现场（随 start 意图同事务建立，彻底消除 stop_fence 漏写窗口）
CREATE TABLE IF NOT EXISTS executions (
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  start_intent_id TEXT NOT NULL,
  execution_kind TEXT NOT NULL,         -- in_process | process_group
  runner_id TEXT NOT NULL,
  runner_version INTEGER NOT NULL,
  envelope_digest TEXT NOT NULL,
  workspace_path TEXT,                  -- in_process 插件可为空；process_group 为安全分配目录
  launch_token TEXT NOT NULL UNIQUE,    -- 每次放行唯一令牌
  pid INTEGER,
  pgid INTEGER,
  supervisor_pid INTEGER,               -- 保持到整组退出的监督器 PID（不以已退出原组长作为唯一判据）
  supervisor_marker TEXT,               -- 监督器启动身份指纹 + 哨兵锁文件路径
  phase TEXT NOT NULL,                  -- queued | preparing | launched | result_staged | stopping | succeeded | failed | stopped | needs_recovery
  stop_fence INTEGER NOT NULL DEFAULT 0,-- 单调 0 -> 1：一旦置 1 永不清零，立即封死未放行启动与迟到结果
  stop_reason TEXT,
  staged_result_json TEXT,
  external_effect_state TEXT NOT NULL DEFAULT 'none', -- none | unknown | confirmed
  recovery_note TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, attempt_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);

-- 6. 不可变资产与快照防删钉子表（首版保留不 GC）
CREATE TABLE IF NOT EXISTS pins (
  pin_id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_kind TEXT NOT NULL,             -- run | checkpoint | incumbent | eval_report | asset | git_ref | experiment
  owner_id TEXT NOT NULL,
  object_kind TEXT NOT NULL,            -- blob | git_ref
  object_ref TEXT NOT NULL,             -- blob 为 64 位 sha256；git_ref 为 <repoKey>:<refName>:<commitOid>
  created_at TEXT NOT NULL,
  UNIQUE (owner_kind, owner_id, object_kind, object_ref)
);

-- Runtime migration staging: durable cohort facts and intents; never dispatched by Driver v1.
CREATE TABLE IF NOT EXISTS parallel_cohorts (
  run_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  PRIMARY KEY (run_id, group_id),
  FOREIGN KEY (run_id) REFERENCES runs(run_id)
);
CREATE TABLE IF NOT EXISTS parallel_facts (
  run_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  request_key TEXT NOT NULL,
  fact_json TEXT NOT NULL,
  PRIMARY KEY (run_id, group_id, ordinal),
  UNIQUE (run_id, group_id, request_key),
  FOREIGN KEY (run_id, group_id) REFERENCES parallel_cohorts(run_id, group_id)
);
CREATE TABLE IF NOT EXISTS parallel_effects (
  run_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  effect_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, group_id, effect_id),
  FOREIGN KEY (run_id, group_id) REFERENCES parallel_cohorts(run_id, group_id)
);

CREATE INDEX IF NOT EXISTS idx_outbox_state ON outbox(state, run_id);
CREATE INDEX IF NOT EXISTS idx_executions_phase ON executions(phase);
CREATE INDEX IF NOT EXISTS idx_pins_object ON pins(object_kind, object_ref);
`;

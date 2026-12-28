/**
 * W9Bots v3 Single-Authority SQLite Store (Node.js v26 built-in `node:sqlite`)
 *
 * Uses WAL journal mode + busy_timeout + `BEGIN IMMEDIATE` write transactions
 * to provide durable, atomic, single-writer concurrency across all v3 subsystems
 * with ZERO external npm dependencies.
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const V3_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
-- 1. Auth Devices, Pairing Codes & Policy Generation (Phase 0)
CREATE TABLE IF NOT EXISTS auth_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  policy_generation INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_pairing_codes (
  code_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  allowed_bots_json TEXT NOT NULL DEFAULT '["*"]',
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  consumed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS auth_devices (
  device_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  allowed_bots_json TEXT NOT NULL DEFAULT '["*"]',
  policy_generation INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER,
  revoked_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_auth_devices_active ON auth_devices(revoked_at_ms, token_hash);

-- 2. Chunked Resumable Streams & Actor Job Queue (Phase 1: Cloudflare Agents + OpenRig)
CREATE TABLE IF NOT EXISTS bot_streams (
  stream_id TEXT PRIMARY KEY,
  bot_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL CHECK (state IN ('streaming', 'completed', 'errored', 'canceled')),
  last_seq INTEGER NOT NULL DEFAULT 0,
  retention_floor INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  closed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bot_streams_bot ON bot_streams(bot_key, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS bot_stream_blocks (
  stream_id TEXT NOT NULL,
  block_no INTEGER NOT NULL,
  seq_from INTEGER NOT NULL,
  seq_to INTEGER NOT NULL,
  body TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (stream_id, block_no)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_active_streams (
  bot_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (bot_key, session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS bot_jobs (
  job_id TEXT PRIMARY KEY,
  bot_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'canceled', 'interrupted')),
  priority_time INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT,
  singleflight_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  generation INTEGER NOT NULL DEFAULT 1,
  locked_until_ms INTEGER,
  owner_pid INTEGER,
  result_json TEXT,
  error_message TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_bot_jobs_queue ON bot_jobs(bot_key, status, priority_time ASC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bot_jobs_idempotency
  ON bot_jobs(bot_key, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 3. Bots Registry, Wake Queue, Runs, Budget & Routines (Phase 1: Paperclip)
CREATE TABLE IF NOT EXISTS v3_bots (
  bot_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  reports_to TEXT,
  adapter_type TEXT NOT NULL DEFAULT 't3_thread',
  adapter_config_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('pending_approval', 'ready', 'paused_budget', 'paused', 'terminated')),
  max_concurrent_runs INTEGER NOT NULL DEFAULT 1,
  daily_budget_cents INTEGER NOT NULL DEFAULT 0,
  monthly_budget_cents INTEGER NOT NULL DEFAULT 0,
  signal_coverage TEXT NOT NULL DEFAULT 'partial'
    CHECK (signal_coverage IN ('none', 'partial', 'complete')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS wakeup_requests (
  wake_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  task_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'deferred', 'claimed', 'coalesced', 'completed', 'cancelled')),
  coalesced_count INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  run_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  requested_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wakeup_bot_status ON wakeup_requests(bot_id, status, requested_at_ms ASC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_wakeup_idempotency
  ON wakeup_requests(idempotency_key) WHERE idempotency_key IS NOT NULL AND status IN ('queued', 'deferred', 'claimed');

CREATE TABLE IF NOT EXISTS bot_runs (
  run_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  task_id TEXT,
  parent_run_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'scheduled_retry', 'succeeded', 'failed', 'timed_out', 'cancelled')),
  attempt INTEGER NOT NULL DEFAULT 1,
  retry_not_before_ms INTEGER,
  reserved_cents INTEGER NOT NULL DEFAULT 0,
  actual_cents INTEGER NOT NULL DEFAULT 0,
  usage_json TEXT NOT NULL DEFAULT '{}',
  session_params_json TEXT NOT NULL DEFAULT '{}',
  pid INTEGER,
  pgid INTEGER,
  signal_coverage TEXT NOT NULL DEFAULT 'partial',
  last_output_at_ms INTEGER,
  snooze_until_ms INTEGER,
  cancel_requested_at_ms INTEGER,
  cancel_reason TEXT,
  started_at_ms INTEGER,
  finished_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_runs_active ON bot_runs(bot_id, status);
CREATE INDEX IF NOT EXISTS idx_bot_runs_task ON bot_runs(task_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS cost_events (
  cost_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  run_id TEXT,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_cents INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT UNIQUE,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cost_events_bot_time ON cost_events(bot_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS v3_routines (
  routine_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('interval', 'cron', 'fixed_time', 'webhook')),
  schedule_expr TEXT NOT NULL,
  concurrency_policy TEXT NOT NULL DEFAULT 'skip_if_active'
    CHECK (concurrency_policy IN ('skip_if_active', 'coalesce_if_active', 'always_enqueue')),
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at_ms INTEGER,
  last_run_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS v3_routine_runs (
  routine_run_id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL,
  task_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('enqueued', 'coalesced', 'skipped', 'failed')),
  reason TEXT,
  triggered_at_ms INTEGER NOT NULL
);

-- 4. Execution Lineage, 5-State Approvals & Checkpoints (Phase 1: OpenClaw + LangGraphJS)
CREATE TABLE IF NOT EXISTS execution_lineage (
  run_id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  claim_id TEXT,
  lifecycle_generation INTEGER NOT NULL DEFAULT 1,
  parent_run_id TEXT,
  parent_session_key TEXT,
  relation TEXT NOT NULL DEFAULT 'root',
  depth INTEGER NOT NULL DEFAULT 0,
  tool_policy_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lineage_session ON execution_lineage(session_key, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS lineage_handoffs (
  handoff_token TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  session_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  claim_id TEXT,
  lifecycle_generation INTEGER NOT NULL DEFAULT 1,
  spawn_context_json TEXT NOT NULL DEFAULT '{}',
  expires_at_ms INTEGER NOT NULL,
  consumed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'allowed', 'denied', 'expired', 'cancelled')),
  bot_key TEXT NOT NULL,
  source_session_key TEXT NOT NULL,
  run_id TEXT,
  task_id TEXT,
  request_binding TEXT NOT NULL,
  presentation_json TEXT NOT NULL,
  allowed_decisions_json TEXT NOT NULL DEFAULT '["allow-once","deny"]',
  audience_sessions_json TEXT NOT NULL DEFAULT '[]',
  runtime_epoch INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  expires_at_ms INTEGER NOT NULL,
  decision TEXT,
  terminal_reason TEXT,
  resolved_by TEXT,
  resolved_role TEXT,
  resolved_at_ms INTEGER,
  consumed_at_ms INTEGER,
  consumed_by TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_approvals_status_expires_created ON approvals(status, expires_at_ms, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_approvals_bot ON approvals(bot_key, status);

CREATE TABLE IF NOT EXISTS run_checkpoints (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT,
  step INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
);

CREATE TABLE IF NOT EXISTS run_writes (
  thread_id TEXT NOT NULL,
  checkpoint_ns TEXT NOT NULL DEFAULT '',
  checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  channel TEXT NOT NULL,
  value_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
);

-- 5. Multi-Bot Group Rooms, Loop Guard & Delivery Ledger (Phase 2: AgentTeams + Hermes + CowAgent)
CREATE TABLE IF NOT EXISTS group_rooms (
  room_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  leader_member_id TEXT,
  unmentioned_policy TEXT NOT NULL DEFAULT 'none'
    CHECK (unmentioned_policy IN ('none', 'last_speaker', 'all', 'leader')),
  allow_agent_mentions INTEGER NOT NULL DEFAULT 1,
  max_agent_hops INTEGER NOT NULL DEFAULT 4,
  relay_paused INTEGER NOT NULL DEFAULT 0,
  relay_pause_reason TEXT,
  human_epoch INTEGER NOT NULL DEFAULT 1,
  relay_generation INTEGER NOT NULL DEFAULT 1,
  roster_version INTEGER NOT NULL DEFAULT 1,
  memory_version INTEGER NOT NULL DEFAULT 1,
  memory_md TEXT NOT NULL DEFAULT '',
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS group_room_members (
  room_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  host_id TEXT NOT NULL DEFAULT 'local',
  thread_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL,
  role_snapshot TEXT NOT NULL DEFAULT '',
  power_level INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'removed')),
  joined_at_seq INTEGER NOT NULL DEFAULT 0,
  last_delivered_seq INTEGER NOT NULL DEFAULT 0,
  last_roster_version INTEGER NOT NULL DEFAULT 0,
  last_memory_version INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (room_id, member_id)
);

-- Handles are only unique among active members, so a removed/muted member's
-- handle can be reused without blocking a fresh invite.
CREATE UNIQUE INDEX IF NOT EXISTS uq_room_active_handle
  ON group_room_members(room_id, handle) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS group_room_messages (
  room_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('human', 'agent', 'system')),
  sender_member_id TEXT,
  sender_name TEXT NOT NULL,
  content TEXT NOT NULL,
  mentioned_member_ids_json TEXT NOT NULL DEFAULT '[]',
  visible_to_member_ids_json TEXT,
  reply_to_seq INTEGER,
  hop_count INTEGER NOT NULL DEFAULT 0,
  human_epoch INTEGER NOT NULL DEFAULT 1,
  is_notify_only INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (room_id, seq)
);

CREATE TABLE IF NOT EXISTS loop_guard_state (
  scope_key TEXT PRIMARY KEY,
  events_json TEXT NOT NULL DEFAULT '[]',
  cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
  chains_json TEXT NOT NULL DEFAULT '{}',
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS delivery_obligations (
  obligation_id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  instance_id TEXT NOT NULL DEFAULT 'default',
  target_id TEXT NOT NULL,
  content TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'attempting', 'delivered', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  owner_pid INTEGER,
  owner_started_at_ms INTEGER,
  retry_not_before_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  routing_metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_status ON delivery_obligations(status, retry_not_before_ms);

-- 6. 9-State Tasks, Beads DAG Dependencies, Leases & File Reservations (Phase 2)
CREATE TABLE IF NOT EXISTS v3_tasks (
  task_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'execution' CHECK (kind IN ('main', 'execution')),
  parent_task_id TEXT,
  room_id TEXT,
  origin_kind TEXT NOT NULL DEFAULT 'manual',
  origin_id TEXT,
  title TEXT NOT NULL,
  spec TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned', 'prepared', 'assigned', 'in_progress', 'submitted', 'completed', 'revision', 'blocked', 'cancelled')),
  decision_status TEXT NOT NULL DEFAULT 'open'
    CHECK (decision_status IN ('open', 'blocked', 'frozen', 'paused', 'spec_conflict')),
  stall_count INTEGER NOT NULL DEFAULT 0,
  assignee TEXT,
  execution_run_id TEXT,
  claim_epoch INTEGER NOT NULL DEFAULT 0,
  lease_expires_at_ms INTEGER,
  heartbeat_at_ms INTEGER,
  row_version INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 50,
  pinned INTEGER NOT NULL DEFAULT 0,
  submission_id TEXT,
  result_digest TEXT,
  deliverables_json TEXT NOT NULL DEFAULT '[]',
  conclusions_json TEXT NOT NULL DEFAULT '[]',
  pr_checks_json TEXT NOT NULL DEFAULT '[]',
  retry_attempt INTEGER NOT NULL DEFAULT 0,
  retry_not_before_ms INTEGER,
  history_json TEXT NOT NULL DEFAULT '[]',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_v3_tasks_status ON v3_tasks(status, priority ASC, created_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_v3_tasks_lease ON v3_tasks(status, lease_expires_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS uq_open_routine_task
  ON v3_tasks(origin_kind, origin_id)
  WHERE origin_kind = 'routine' AND origin_id IS NOT NULL AND status IN ('planned', 'prepared', 'assigned', 'in_progress', 'submitted');

CREATE TABLE IF NOT EXISTS v3_task_dependencies (
  source_id TEXT NOT NULL,
  depends_on_id TEXT NOT NULL,
  dep_type TEXT NOT NULL CHECK (dep_type IN ('blocks', 'conditional_blocks', 'relates_to', 'parent_child')),
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (source_id, depends_on_id, dep_type)
);
CREATE INDEX IF NOT EXISTS idx_task_deps_depends_on ON v3_task_dependencies(depends_on_id, dep_type);

CREATE TABLE IF NOT EXISTS file_reservations (
  reservation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  holder_id TEXT NOT NULL,
  path_pattern TEXT NOT NULL,
  exclusive INTEGER NOT NULL DEFAULT 1,
  reason TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  released_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_file_res_active ON file_reservations(project_id, released_at_ms, expires_at_ms);

-- 7. Bi-Temporal Memory Facts, Proposals, Dream Consolidation & Recall Log (Phase 2)
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'team', 'global_readonly')),
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  value TEXT NOT NULL,
  fact_text TEXT NOT NULL,
  valid_at TEXT NOT NULL,
  invalid_at TEXT,
  expired_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT,
  confidence REAL NOT NULL DEFAULT 0.8,
  strength REAL NOT NULL DEFAULT 1.0,
  superseded_by TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'expired', 'pending')),
  content_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_active ON memory_facts(namespace, status, invalid_at, expired_at);
CREATE INDEX IF NOT EXISTS idx_facts_key ON memory_facts(namespace, subject, predicate, valid_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_facts_active_hash
  ON memory_facts(namespace, content_hash) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS memory_evidence (
  fact_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  quote TEXT,
  event_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (fact_id, source_ref)
);

CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  branch_id TEXT,
  subject TEXT,
  predicate TEXT,
  value TEXT,
  fact_text TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.7,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'merged')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decision_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_proposals_pending ON memory_proposals(namespace, status, created_at);

CREATE TABLE IF NOT EXISTS memory_consolidation_runs (
  id TEXT PRIMARY KEY,
  bot_key TEXT NOT NULL,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  model TEXT,
  cursor_from TEXT,
  cursor_to TEXT,
  facts_added INTEGER NOT NULL DEFAULT 0,
  facts_superseded INTEGER NOT NULL DEFAULT 0,
  facts_merged INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS bot_memory_cursors (
  bot_key TEXT PRIMARY KEY,
  last_compacted_message_id TEXT,
  turns_since_dream INTEGER NOT NULL DEFAULT 0,
  last_dream_at TEXT,
  memory_revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS recall_log (
  bot_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_no INTEGER NOT NULL,
  fact_id TEXT NOT NULL,
  injected_at TEXT NOT NULL,
  PRIMARY KEY (bot_key, session_id, turn_no, fact_id)
);

-- 8. A2A-lite Federation, Pairing Revision Fencing & Multi-Instance IM Channels (Phase 3)
CREATE TABLE IF NOT EXISTS a2a_tasks (
  task_id TEXT PRIMARY KEY,
  context_id TEXT NOT NULL,
  target_bot_id TEXT NOT NULL,
  source_peer_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('submitted', 'working', 'input-required', 'auth-required', 'completed', 'failed', 'canceled', 'rejected')),
  closure_reason TEXT,
  handoff_target TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  messages_json TEXT NOT NULL DEFAULT '[]',
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  webhook_url TEXT,
  webhook_secret TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_a2a_tasks_state ON a2a_tasks(target_bot_id, state, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS peer_links (
  environment_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  peer_fingerprint TEXT NOT NULL,
  home_fingerprint TEXT NOT NULL,
  pairing_revision INTEGER NOT NULL DEFAULT 1,
  skills_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stale', 'revoked')),
  last_seen_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_instances (
  instance_id TEXT PRIMARY KEY,
  channel_type TEXT NOT NULL,
  bound_agent_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  credentials_json TEXT NOT NULL DEFAULT '{}',
  members_json TEXT NOT NULL DEFAULT '[]',
  peers_json TEXT NOT NULL DEFAULT '[]',
  session_namespace TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_inbound_dedup (
  platform TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (platform, instance_id, chat_id, message_id)
) WITHOUT ROWID;
`;

const GROUP_ROOM_MEMBERS_TABLE_SQL = `
CREATE TABLE group_room_members__migrated (
  room_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  host_id TEXT NOT NULL DEFAULT 'local',
  thread_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT NOT NULL,
  role_snapshot TEXT NOT NULL DEFAULT '',
  power_level INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'removed')),
  joined_at_seq INTEGER NOT NULL DEFAULT 0,
  last_delivered_seq INTEGER NOT NULL DEFAULT 0,
  last_roster_version INTEGER NOT NULL DEFAULT 0,
  last_memory_version INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (room_id, member_id)
)`;

/**
 * Migrate legacy SQLite databases where `group_room_members` carried a
 * whole-table `UNIQUE(room_id, handle)` constraint. SQLite cannot drop table
 * constraints in place, so rebuild the table and re-create the partial unique
 * index that only enforces uniqueness among `status = 'active'` members.
 */
function migrateGroupRoomMemberHandleIndex(db) {
  const tableSql = String(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'group_room_members'").get()?.sql ?? "",
  );
  if (!tableSql) return;
  const hasLegacyUnique = /UNIQUE\s*\(\s*room_id\s*,\s*handle\s*\)/i.test(tableSql);
  if (!hasLegacyUnique) {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_room_active_handle ON group_room_members(room_id, handle) WHERE status = 'active'",
    );
    return;
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DROP TABLE IF EXISTS group_room_members__migrated");
    db.exec(GROUP_ROOM_MEMBERS_TABLE_SQL);
    db.exec(
      `INSERT INTO group_room_members__migrated (
         room_id, member_id, host_id, thread_id, bot_id, display_name, handle,
         role_snapshot, power_level, status, joined_at_seq, last_delivered_seq,
         last_roster_version, last_memory_version, created_at_ms, updated_at_ms
       )
       SELECT room_id, member_id, host_id, thread_id, bot_id, display_name, handle,
              role_snapshot, power_level, status, joined_at_seq, last_delivered_seq,
              last_roster_version, last_memory_version, created_at_ms, updated_at_ms
       FROM group_room_members`,
    );
    db.exec("DROP TABLE group_room_members");
    db.exec("ALTER TABLE group_room_members__migrated RENAME TO group_room_members");
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_room_active_handle ON group_room_members(room_id, handle) WHERE status = 'active'",
    );
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }
}

/** CW-10: terminal rows older than 7 days are eligible for periodic pruning. */
export const V3_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const TERMINAL_STREAM_EVENT_STATES = ["completed", "errored", "canceled", "cancelled", "failed", "done", "closed"];

function sqliteTableExists(db, table) {
  try {
    return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  } catch {
    return false;
  }
}

function sqliteTableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name)));
  } catch {
    return new Set();
  }
}

/**
 * CW-10 periodic storage hygiene:
 *  - `PRAGMA wal_checkpoint(PASSIVE)` (non-blocking, safe while readers/writers are active);
 *  - prune terminal `stream_events` rows (when that table exists) and terminal `wakeup_requests`
 *    (`completed` / `cancelled` / `coalesced`) older than `terminalRetentionMs` (default 7 days).
 * Never throws; returns a small summary for logging/tests.
 */
export function runV3StorageMaintenance(db, { nowMs = Date.now(), terminalRetentionMs = V3_TERMINAL_RETENTION_MS } = {}) {
  const summary = { passiveCheckpoint: null, purged: { streamEvents: 0, wakeupRequests: 0 }, cutoffMs: 0 };
  if (!db || typeof db.prepare !== "function") return summary;
  const nowNum = Number(nowMs);
  const now = Number.isFinite(nowNum) ? nowNum : Date.now();
  const retentionNum = Number(terminalRetentionMs);
  const retention = Number.isFinite(retentionNum) && retentionNum > 0 ? Math.floor(retentionNum) : V3_TERMINAL_RETENTION_MS;
  const cutoffMs = now - retention;
  summary.cutoffMs = cutoffMs;
  try {
    summary.passiveCheckpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? null;
  } catch {
    summary.passiveCheckpoint = null;
  }
  if (sqliteTableExists(db, "stream_events")) {
    const cols = sqliteTableColumns(db, "stream_events");
    const stateCol = ["status", "state", "stream_state"].find((name) => cols.has(name));
    const timeCol = ["created_at_ms", "updated_at_ms", "ts_ms"].find((name) => cols.has(name));
    if (stateCol && timeCol) {
      try {
        const placeholders = TERMINAL_STREAM_EVENT_STATES.map(() => "?").join(", ");
        const info = db
          .prepare(`DELETE FROM stream_events WHERE lower(${stateCol}) IN (${placeholders}) AND ${timeCol} < ?`)
          .run(...TERMINAL_STREAM_EVENT_STATES, cutoffMs);
        summary.purged.streamEvents = Number(info?.changes ?? 0) || 0;
      } catch {
        summary.purged.streamEvents = 0;
      }
    }
  }
  if (sqliteTableExists(db, "wakeup_requests")) {
    const cols = sqliteTableColumns(db, "wakeup_requests");
    if (cols.has("status") && cols.has("updated_at_ms")) {
      try {
        const info = db
          .prepare(
            "DELETE FROM wakeup_requests WHERE status IN ('completed', 'cancelled', 'coalesced') AND updated_at_ms < ?",
          )
          .run(cutoffMs);
        summary.purged.wakeupRequests = Number(info?.changes ?? 0) || 0;
      } catch {
        summary.purged.wakeupRequests = 0;
      }
    }
  }
  return summary;
}

/**
 * Open or create the W9Bots v3 SQLite authority database.
 * Supports `:memory:` for unit tests or a filesystem path for production.
 */
export function openV3Database(dbPath = ":memory:") {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA_SQL);
  migrateGroupRoomMemberHandleIndex(db);

  // Seed singleton auth_meta row if absent
  db.prepare(
    "INSERT OR IGNORE INTO auth_meta (id, policy_generation, updated_at) VALUES (1, 1, ?)",
  ).run(new Date().toISOString());

  let txDepth = 0;

  /**
   * Execute `fn(db)` inside an atomic `BEGIN IMMEDIATE` transaction (or SAVEPOINT if nested).
   * Keep transactions strictly short & synchronous — never do network I/O inside `withWriteTx`.
   */
  function withWriteTx(fn) {
    if (txDepth > 0) {
      const sp = `sp_${txDepth}`;
      db.exec(`SAVEPOINT ${sp}`);
      txDepth++;
      try {
        const res = fn(db);
        txDepth--;
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        return res;
      } catch (err) {
        txDepth--;
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {}
        throw err;
      }
    }
    db.exec("BEGIN IMMEDIATE");
    txDepth = 1;
    try {
      const res = fn(db);
      txDepth = 0;
      db.exec("COMMIT");
      return res;
    } catch (err) {
      txDepth = 0;
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  return {
    db,
    dbPath,
    withWriteTx,
    close() {
      try {
        if (txDepth === 0) db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {}
      try {
        db.close();
      } catch {}
    },
  };
}

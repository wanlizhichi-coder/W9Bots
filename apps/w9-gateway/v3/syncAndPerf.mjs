/**
 * W9Bots v3 — incremental message sync and low-latency runtime helpers.
 * Node.js v26 built-ins only.
 */

import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";

// [P2-3] Message IDs are only unique per bot: two different bots may mirror the
// same upstream message id without colliding. The composite key is
// `UNIQUE (bot_key, message_id)`; legacy databases created with a global
// `message_id TEXT NOT NULL UNIQUE` are migrated in place (see ensureMessageSchema).
const MESSAGE_COLUMNS = Object.freeze([
  "bot_key",
  "seq",
  "message_id",
  "role",
  "content",
  "revision",
  "status",
  "metadata_json",
  "created_at_ms",
  "updated_at_ms",
]);

function messageTableSql(tableName) {
  return `
CREATE TABLE IF NOT EXISTS ${tableName} (
  bot_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (bot_key, seq),
  UNIQUE (bot_key, message_id)
) WITHOUT ROWID;
`;
}

const MESSAGE_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_v3_msg_updated ON v3_bot_messages(bot_key, updated_at_ms);";
const MESSAGE_TABLE_SQL = `${messageTableSql("v3_bot_messages")}${MESSAGE_INDEX_SQL}`;

function hasCompositeMessageUnique(sql) {
  return /UNIQUE\s*\(\s*bot_key\s*,\s*message_id\s*\)/i.test(String(sql || ""));
}

/**
 * Create the table if absent and migrate legacy single-column `message_id UNIQUE`
 * schemas to `UNIQUE (bot_key, message_id)` without losing rows.
 * @returns {boolean} true when a migration ran.
 */
function ensureMessageSchema(store, db) {
  db.exec(MESSAGE_TABLE_SQL);
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'v3_bot_messages'")
    .get();
  if (hasCompositeMessageUnique(row?.sql)) return false;

  let migrated = false;
  writeTx(store, (tx) => {
    const current = tx
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'v3_bot_messages'")
      .get();
    if (hasCompositeMessageUnique(current?.sql)) return;
    const existingColumns = new Set(
      tx.prepare("PRAGMA table_info(v3_bot_messages)").all().map((c) => String(c.name)),
    );
    const missing = MESSAGE_COLUMNS.filter((name) => !existingColumns.has(name));
    if (missing.length > 0) {
      throw new Error(
        `v3_bot_messages migration aborted: legacy table is missing columns ${missing.join(", ")}`,
      );
    }
    const cols = MESSAGE_COLUMNS.join(", ");
    tx.exec("DROP TABLE IF EXISTS v3_bot_messages_v2");
    tx.exec(messageTableSql("v3_bot_messages_v2"));
    tx.exec(`INSERT OR IGNORE INTO v3_bot_messages_v2 (${cols}) SELECT ${cols} FROM v3_bot_messages`);
    tx.exec("DROP TABLE v3_bot_messages");
    tx.exec("ALTER TABLE v3_bot_messages_v2 RENAME TO v3_bot_messages");
    // The old index was dropped together with the legacy table; recreate it.
    tx.exec(MESSAGE_INDEX_SQL);
    migrated = true;
  });
  return migrated;
}

const DEFAULT_MAX_MESSAGES_PER_BOT = 2000;

function normalizeRetainLimit(value) {
  if (value === null || value === undefined || value === false) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function getDb(store) {
  if (store?.db) return store.db;
  if (store?.prepare && store?.exec) return store;
  throw new TypeError("store must be an openV3Database result or a DatabaseSync instance");
}

function writeTx(store, fn) {
  if (typeof store?.withWriteTx === "function") return store.withWriteTx(fn);
  const db = getDb(store);
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

/**
 * Run `fn(db)` inside a single read-consistent section. Prefers an injected
 * `withReadTx`; otherwise opens a short `BEGIN DEFERRED` read transaction on
 * the connection (falling back to a plain synchronous run when a transaction
 * is already active on this connection).
 */
function runReadSnapshot(store, db, fn) {
  if (typeof store?.withReadTx === "function") return store.withReadTx(fn);
  try {
    db.exec("BEGIN DEFERRED");
  } catch {
    return fn(db);
  }
  try {
    const result = fn(db);
    try { db.exec("COMMIT"); } catch {}
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

function finiteInt(value, fallback, min = -Infinity) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.trunc(n));
}

function parseMetadata(value) {
  if (value && typeof value === "object") return value;
  try { return value ? JSON.parse(value) : {}; } catch { return {}; }
}

function rowToMessage(row) {
  if (!row) return null;
  return {
    botKey: row.bot_key,
    seq: Number(row.seq),
    messageId: row.message_id,
    role: row.role,
    content: row.content,
    revision: Number(row.revision),
    status: row.status,
    metadata: parseMetadata(row.metadata_json),
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

function botHash(botKey) {
  return crypto.createHash("sha256").update(String(botKey)).digest("hex").slice(0, 16);
}

function calculateEtag(botKey, latestSeq, maxRevisionSum) {
  return `W/"${botHash(botKey)}:${latestSeq}:${maxRevisionSum}"`;
}

/**
 * Durable per-bot, row-oriented incremental message store.
 *
 * @param {object} [options]
 * @param {object|import("node:sqlite").DatabaseSync} [options.store]
 * @param {() => number} [options.now]
 * @param {number|null} [options.maxMessagesPerBot=2000] Retain at most this many
 *   newest rows (by `seq`) per bot after each append; `0` or `null` disables trimming.
 */
export function createIncrementalMessageStore({
  store,
  now = () => Date.now(),
  maxMessagesPerBot = DEFAULT_MAX_MESSAGES_PER_BOT,
} = {}) {
  const db = getDb(store);
  const migrated = ensureMessageSchema(store, db);
  const retainLimit = normalizeRetainLimit(maxMessagesPerBot);

  function appendMessage({ botKey, messageId, role, content, status = "final", metadata = {} } = {}) {
    if (botKey == null || messageId == null) throw new TypeError("botKey and messageId are required");
    const key = String(botKey);
    const id = String(messageId);
    return writeTx(store, (tx) => {
      const existing = tx
        .prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? AND message_id = ?")
        .get(key, id);
      if (existing) return rowToMessage(existing);
      const next = tx.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM v3_bot_messages WHERE bot_key = ?").get(key);
      const timestamp = finiteInt(now(), Date.now());
      tx.prepare(`INSERT INTO v3_bot_messages
        (bot_key, seq, message_id, role, content, revision, status, metadata_json, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
        .run(key, Number(next.next_seq), id, String(role ?? "assistant"), String(content ?? ""), String(status ?? "final"), JSON.stringify(metadata ?? {}), timestamp, timestamp);
      if (retainLimit > 0) {
        // Keep the `retainLimit` newest rows for this bot; trim only by oldest `seq`.
        const boundary = tx
          .prepare("SELECT seq FROM v3_bot_messages WHERE bot_key = ? ORDER BY seq DESC LIMIT 1 OFFSET ?")
          .get(key, retainLimit - 1);
        if (boundary) {
          tx.prepare("DELETE FROM v3_bot_messages WHERE bot_key = ? AND seq < ?").run(
            key,
            Number(boundary.seq),
          );
        }
      }
      return rowToMessage(tx.prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? AND seq = ?").get(key, Number(next.next_seq)));
    });
  }

  function patchMessage({ botKey, messageId, content, status, metadataPatch } = {}) {
    if (botKey == null || messageId == null) throw new TypeError("botKey and messageId are required");
    return writeTx(store, (tx) => {
      const old = tx.prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? AND message_id = ?").get(String(botKey), String(messageId));
      if (!old) return null;
      const metadata = { ...parseMetadata(old.metadata_json), ...(metadataPatch && typeof metadataPatch === "object" ? metadataPatch : {}) };
      const timestamp = Math.max(finiteInt(now(), Date.now()), Number(old.updated_at_ms) + 1);
      tx.prepare(`UPDATE v3_bot_messages
        SET content = ?, status = ?, metadata_json = ?, revision = revision + 1, updated_at_ms = ?
        WHERE bot_key = ? AND message_id = ?`)
        .run(content === undefined ? old.content : String(content), status === undefined ? old.status : String(status), JSON.stringify(metadata), timestamp, String(botKey), String(messageId));
      return rowToMessage(tx.prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? AND message_id = ?").get(String(botKey), String(messageId)));
    });
  }

  function getDelta({
    botKey,
    afterSeq = 0,
    updatedSinceMs = 0,
    updatedAfterSeq = 0,
    limit = 100,
    ifNoneMatch = null,
  } = {}) {
    if (botKey == null) throw new TypeError("botKey is required");
    const key = String(botKey);
    const after = finiteInt(afterSeq, 0, 0);
    const since = finiteInt(updatedSinceMs, 0, 0);
    const updatedAfter = finiteInt(updatedAfterSeq, 0, 0);
    // [P2-5] Clamp the page size to a bounded range [1, 500].
    const pageSize = Math.min(500, Math.max(1, finiteInt(limit, 100, 1)));
    // [P2-3] Read latest/etag, newRows and updatedRows from one consistent
    // snapshot so a concurrent writer can never pair an ETag with rows from a
    // different revision of the table.
    return runReadSnapshot(store, db, (tx) => {
      const latest = tx
        .prepare(
          `SELECT COALESCE(MAX(seq), 0) AS latest_seq,
                  MIN(seq) AS min_seq,
                  COALESCE(SUM(revision), 0) AS max_revision_sum
           FROM v3_bot_messages WHERE bot_key = ?`,
        )
        .get(key);
      const latestSeq = Number(latest.latest_seq);
      // [P2-5] Oldest surviving seq for this bot (null when nothing is retained).
      const trimmedBeforeSeq = latest.min_seq == null ? null : Number(latest.min_seq);
      // A caller resuming from a cursor older than the retained window has lost rows.
      const gapDetected = Boolean(after > 0 && trimmedBeforeSeq != null && after < trimmedBeforeSeq - 1);
      const etag = calculateEtag(key, latestSeq, Number(latest.max_revision_sum));
      const newRows = tx
        .prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
        .all(key, after, pageSize);
      // [P2-3] Only scan revised rows when the caller passed a positive
      // `updatedSinceMs`. With 0/omitted the query used to match every row
      // (`updated_at_ms > 0`) with `seq <= afterSeq`, so `updatedMessages` was
      // never empty and `If-None-Match` could never produce a 304.
      // [P2-5] `updatedAfterSeq` is an optional cursor over updated rows.
      const updatedRows = since > 0
        ? tx
            .prepare(
              "SELECT * FROM v3_bot_messages WHERE bot_key = ? AND updated_at_ms > ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
            )
            .all(key, since, updatedAfter, after, pageSize)
        : [];
      const lastDeliveredSeq = newRows.length > 0 ? Number(newRows[newRows.length - 1].seq) : null;
      const nextAfterSeq = lastDeliveredSeq == null ? after : lastDeliveredSeq;
      const hasMore = Boolean(lastDeliveredSeq != null && lastDeliveredSeq < latestSeq);
      if (ifNoneMatch != null && String(ifNoneMatch) === etag && newRows.length === 0 && updatedRows.length === 0) {
        return {
          notModified: true,
          etag,
          latestSeq,
          trimmedBeforeSeq,
          gapDetected,
          nextAfterSeq,
          hasMore,
          messages: [],
          updatedMessages: [],
        };
      }
      return {
        notModified: false,
        etag,
        latestSeq,
        trimmedBeforeSeq,
        gapDetected,
        nextAfterSeq,
        hasMore,
        messages: newRows.map(rowToMessage),
        updatedMessages: updatedRows.map(rowToMessage),
      };
    });
  }

  /**
   * Delete every incremental-sync message row owned by `botKey`.
   * Returns the number of rows removed; subsequent `getDelta` calls report
   * `latestSeq === 0` and no messages.
   */
  function clearBotMessages(botKey) {
    if (botKey == null) throw new TypeError("botKey is required");
    return writeTx(store, (tx) => {
      const res = tx.prepare("DELETE FROM v3_bot_messages WHERE bot_key = ?").run(String(botKey));
      return Number(res?.changes ?? 0);
    });
  }

  return { appendMessage, patchMessage, getDelta, clearBotMessages, migrated, maxMessagesPerBot: retainLimit };
}

/** Fast provisional report plus an optional asynchronous in-place refinement. */
export function createTwoPhaseReporter({ messageStore, onBroadcast, refineFn = null, refineTimeoutMs = 5_000, now = () => Date.now() } = {}) {
  if (!messageStore?.appendMessage || !messageStore?.patchMessage) throw new TypeError("messageStore is required");
  const broadcast = typeof onBroadcast === "function" ? onBroadcast : () => {};
  function reportWorkerEvent({ botKey, reportId, eventKind, title, rawConclusion, threadUrl, metadata = {} } = {}) {
    const started = now();
    const message = messageStore.appendMessage({
      botKey,
      messageId: `report:${String(botKey)}:${String(reportId)}`,
      role: "assistant",
      content: [title, rawConclusion].filter((x) => x != null && String(x) !== "").join("\n"),
      status: "provisional",
      metadata: { ...metadata, reportId, eventKind, threadUrl },
    });
    try { broadcast({ type: "proactive_fast", botKey, seq: message.seq, message }); } catch {}
    const fastMs = Math.max(0, Number(now()) - Number(started));
    let refinementPromise = Promise.resolve(null);
    if (typeof refineFn === "function") {
      refinementPromise = Promise.resolve().then(async () => {
        let timedOut = false;
        let timeoutHandle;
        const timeout = Math.max(1, finiteInt(refineTimeoutMs, 5_000, 1));
        let refined;
        try {
          refined = await Promise.race([
            Promise.resolve().then(() => refineFn({ botKey, reportId, eventKind, title, rawConclusion, threadUrl, metadata, message })),
            new Promise((resolve) => { timeoutHandle = setTimeout(() => { timedOut = true; resolve(null); }, timeout); }),
          ]);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
        }
        if (timedOut || refined == null) return null;
        const patch = typeof refined === "string" ? { content: refined } : refined;
        const updated = messageStore.patchMessage({
          botKey,
          messageId: message.messageId,
          content: patch.content === undefined ? message.content : patch.content,
          status: patch.status === undefined ? "refined" : patch.status,
          metadataPatch: patch.metadataPatch || patch.metadata,
        });
        if (updated) {
          try { broadcast({ type: "proactive_refined", botKey, seq: updated.seq, revision: updated.revision, message: updated }); } catch {}
        }
        return updated;
      }).catch(() => null);
    }
    return { message, fastMs, refinementPromise };
  }
  return { reportWorkerEvent };
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

/**
 * CW-07: hard cap on retained latency samples per endpoint/origin. Previously the metrics array
 * grew without bound for the lifetime of the process (slow resident-memory leak).
 */
export const KEEP_ALIVE_METRIC_SAMPLE_LIMIT = 128;

/** Reusable HTTP/HTTPS keep-alive agents with endpoint latency metrics. */
export function createKeepAliveAgentPool({ maxSockets = 16, keepAliveMsecs = 30_000, maxMetricSamples = KEEP_ALIVE_METRIC_SAMPLE_LIMIT } = {}) {
  const agents = {
    http: new http.Agent({ keepAlive: true, maxSockets: finiteInt(maxSockets, 16, 1), keepAliveMsecs: finiteInt(keepAliveMsecs, 30_000, 0) }),
    https: new https.Agent({ keepAlive: true, maxSockets: finiteInt(maxSockets, 16, 1), keepAliveMsecs: finiteInt(keepAliveMsecs, 30_000, 0) }),
  };
  const sampleLimit = finiteInt(maxMetricSamples, KEEP_ALIVE_METRIC_SAMPLE_LIMIT, 1);
  const metrics = new Map();
  function getAgent(url) {
    const protocol = url instanceof URL ? url.protocol : new URL(String(url)).protocol;
    if (protocol === "http:") return agents.http;
    if (protocol === "https:") return agents.https;
    throw new TypeError(`unsupported URL protocol: ${protocol}`);
  }
  function recordMetric(endpoint, { ttftMs = 0, totalMs = 0, ok = false } = {}) {
    const key = String(endpoint);
    let rows = metrics.get(key);
    if (!rows) {
      rows = [];
      metrics.set(key, rows);
    }
    rows.push({ ttftMs: Math.max(0, Number(ttftMs) || 0), totalMs: Math.max(0, Number(totalMs) || 0), ok: Boolean(ok) });
    // Bounded ring buffer: drop the oldest samples once the cap is exceeded.
    if (rows.length > sampleLimit) rows.splice(0, rows.length - sampleLimit);
  }
  function summarize(rows) {
    const n = rows.length;
    return {
      count: n,
      okCount: rows.reduce((sum, row) => sum + (row.ok ? 1 : 0), 0),
      successRate: n ? rows.reduce((sum, row) => sum + (row.ok ? 1 : 0), 0) / n : 0,
      p50Ms: percentile(rows.map((row) => row.totalMs), 0.5),
      p95Ms: percentile(rows.map((row) => row.totalMs), 0.95),
      p50: percentile(rows.map((row) => row.totalMs), 0.5),
      p95: percentile(rows.map((row) => row.totalMs), 0.95),
      ttftP50Ms: percentile(rows.map((row) => row.ttftMs), 0.5),
      ttftP95Ms: percentile(rows.map((row) => row.ttftMs), 0.95),
    };
  }
  function getStats() {
    const result = {};
    const all = [];
    for (const [endpoint, rows] of metrics) { result[endpoint] = summarize(rows); all.push(...rows); }
    result.total = summarize(all);
    return result;
  }
  function destroy() { agents.http.destroy(); agents.https.destroy(); }
  return { getAgent, recordMetric, getStats, destroy };
}

/** 24 ms SSE token micro-batcher preserving control-frame order. */
export function createSseDeltaBatcher({ flushIntervalMs = 24, maxBatchBytes = 512, onFlush } = {}) {
  if (typeof onFlush !== "function") throw new TypeError("onFlush is required");
  const interval = Math.max(1, finiteInt(flushIntervalMs, 24, 1));
  const maxBytes = Math.max(1, finiteInt(maxBatchBytes, 512, 1));
  let chunks = [];
  let bytes = 0;
  let timer = null;
  let closed = false;
  function clearTimer() { if (timer !== null) { clearTimeout(timer); timer = null; } }
  function emit(frame) { try { onFlush(frame); } catch {} }
  function flush() {
    if (!chunks.length) { clearTimer(); return null; }
    clearTimer();
    const frame = { type: "delta", text: chunks.join(""), mergedChunks: chunks.length };
    chunks = []; bytes = 0; emit(frame); return frame;
  }
  function schedule() { if (timer === null) timer = setTimeout(() => { timer = null; flush(); }, interval); }
  function pushDelta(text) {
    if (closed) return false;
    const value = String(text ?? "");
    if (!value) return true;
    chunks.push(value); bytes += Buffer.byteLength(value);
    if (bytes >= maxBytes) flush(); else schedule();
    return true;
  }
  function pushControl(frame) {
    if (closed) return false;
    flush();
    emit(frame);
    return true;
  }
  function close() { if (closed) return; flush(); clearTimer(); closed = true; }
  return { pushDelta, pushControl, flush, close };
}

/** TTL-scoped, single-flight MCP session reuse pool. */
export function createMcpSessionPool({ createSession, ttlMs = 300_000, now = () => Date.now() } = {}) {
  if (typeof createSession !== "function") throw new TypeError("createSession is required");
  const sessions = new Map();
  const pending = new Map();
  const ttl = Math.max(1, finiteInt(ttlMs, 300_000, 1));
  async function getSession(environmentId) {
    const key = String(environmentId);
    const current = sessions.get(key);
    const timestamp = Number(now());
    if (current && timestamp - current.createdAt < ttl) return current.session;
    if (pending.has(key)) return pending.get(key);
    const promise = Promise.resolve().then(() => createSession(environmentId)).then((session) => {
      sessions.set(key, { session, createdAt: Number(now()) });
      pending.delete(key);
      return session;
    }, (error) => {
      pending.delete(key);
      sessions.delete(key);
      throw error;
    });
    pending.set(key, promise);
    return promise;
  }
  function invalidate(environmentId) { sessions.delete(String(environmentId)); }
  async function call(environmentId, fn) {
    const key = String(environmentId);
    const session = await getSession(key);
    try { return await fn(session); } catch (error) { invalidate(key); throw error; }
  }
  function clear() { sessions.clear(); pending.clear(); }
  return { getSession, get: getSession, getOrCreate: getSession, acquire: getSession, call, withSession: call, execute: call, invalidate, clear, size: () => sessions.size };
}

/** Bounded concurrent worker polling with per-worker exponential backoff. */
export function createBoundedConcurrentPoller({ maxConcurrency = 4, baseBackoffMs = 5_000, maxBackoffMs = 120_000, now = () => Date.now() } = {}) {
  const concurrency = Math.max(1, finiteInt(maxConcurrency, 4, 1));
  const base = Math.max(1, finiteInt(baseBackoffMs, 5_000, 1));
  const max = Math.max(base, finiteInt(maxBackoffMs, 120_000, base));
  const failures = new Map();
  const keyOf = (worker) => String(worker?.key ?? `${worker?.envId ?? worker?.environmentId ?? ""}:${worker?.threadId ?? ""}`);
  async function poll(workers, workerFn) {
    if (!Array.isArray(workers)) throw new TypeError("workers must be an array");
    if (typeof workerFn !== "function") throw new TypeError("workerFn is required");
    const output = new Array(workers.length);
    let cursor = 0;
    async function consume() {
      while (true) {
        const index = cursor++;
        if (index >= workers.length) return;
        const worker = workers[index];
        const key = keyOf(worker);
        const state = failures.get(key) || { count: 0, nextAt: 0 };
        const currentTime = Number(now());
        if (currentTime < state.nextAt) {
          output[index] = { worker, skipped: true, retryAtMs: state.nextAt };
          continue;
        }
        try {
          const value = await workerFn(worker);
          failures.delete(key);
          output[index] = { worker, ok: true, value };
        } catch (error) {
          const count = state.count + 1;
          const delay = Math.min(max, base * (2 ** Math.min(count - 1, 30)));
          failures.set(key, { count, nextAt: Number(now()) + delay, lastError: error });
          output[index] = { worker, ok: false, error, retryAtMs: Number(now()) + delay };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, workers.length) }, () => consume()));
    return output;
  }
  return {
    poll,
    pollWorkers: poll,
    run: poll,
    scan: poll,
    getBackoff(worker) { return failures.get(keyOf(worker)) || { count: 0, nextAt: 0 }; },
    reset(worker) { failures.delete(keyOf(worker)); },
    resetAll() { failures.clear(); },
  };
}

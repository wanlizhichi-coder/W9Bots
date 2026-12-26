/**
 * W9Bots v3 — Chunked Persistent Streams (SSE + Last-Event-ID resume) &
 *               Per-Bot Single-Thread Stateful Actor Mailbox Queue
 *
 * Zero external dependencies (Node.js v26 built-ins only).
 * Reuses `bot_streams`, `bot_stream_blocks`, `bot_active_streams`, `bot_jobs`
 * defined in `db.mjs`. Clean-room implementation inspired by:
 *   - Cloudflare Agents: chunked append-only stream persistence (256 KiB blocks)
 *   - OpenRig: subscribe-first, then replay up to a frozen watermark, then drain live buffer
 *   - A2A-JS: consumer (SSE / reader) fully decoupled from producer (backend writer)
 *
 * Export surface:
 *   createChunkedStreamManager({ store, maxBlockBytes, retentionMaxBlocks, heartbeatMs, now })
 *     -> { createStream, appendEvent, closeStream, getStream, getActiveStream,
 *          readEventsAfter, subscribeStream, attachSseResponse }
 *   createBotActorQueue({ store, leaseMs, now })
 *     -> { enqueue, claimNext, heartbeat, complete, fail, recoverStaleJobs, getJob,
 *          listJobs, setActiveHandlers, registerSteerHandler, isTerminalStatus, leaseMs }
 *   createActorRunner({ queue, botKey, handler, onSteer, onCancel, ownerPid, autoHeartbeat })
 *     -> { submit, stop, isBusy, botKey }
 */

import { W9Error, randomId } from "./contracts.mjs";

const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "canceled", "interrupted"]);
const VALID_CLOSE_STATES = new Set(["completed", "errored", "canceled"]);
const REPLAY_PAGE_SIZE = 200;

/**
 * Steer jobs must sort ahead of every queued normal job (normal priority_time is a
 * positive epoch-ms sequence) while keeping FIFO order among themselves. They are
 * assigned monotonically increasing negative priority_time values in this reserved range.
 */
const STEER_PRIORITY_BASE = -1_000_000_000;

function toInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function safeCall(fn, arg) {
  if (typeof fn !== "function") return;
  try {
    fn(arg);
  } catch {
    // Consumer callbacks must never break the producer / other subscribers.
  }
}

/** Split a comma-joined JSON object body (`{...},{...}`) respecting nested strings/braces. */
function splitBlockFrames(body) {
  if (!body || typeof body !== "string") return [];
  const out = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" || ch === "]") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          out.push(body.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

function buildFrame(seq, eventPayload, ts) {
  let type = "message";
  let data = eventPayload;
  if (
    eventPayload &&
    typeof eventPayload === "object" &&
    !Array.isArray(eventPayload) &&
    typeof eventPayload.type === "string" &&
    eventPayload.type.trim() !== ""
  ) {
    type = eventPayload.type.trim();
    data = Object.prototype.hasOwnProperty.call(eventPayload, "data") ? eventPayload.data : eventPayload;
  }
  return { seq, type, ts, data };
}

// ============================================================================
// 1. Chunked Persistent Stream Manager
// ============================================================================

export function createChunkedStreamManager({
  store,
  maxBlockBytes = 256 * 1024,
  retentionMaxBlocks = 64,
  heartbeatMs = 30_000,
  maxSseConnections = 64,
  maxSseBufferedBytes = 1024 * 1024,
  now = () => Date.now(),
} = {}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createChunkedStreamManager requires a store from openV3Database()", 400);
  }
  const blockLimit = Math.max(64, toInt(maxBlockBytes, 256 * 1024));
  const retentionLimit = Math.max(1, toInt(retentionMaxBlocks, 64));
  const defaultHeartbeatMs = Math.max(0, toInt(heartbeatMs, 30_000));
  // v3 SSE hardening: bounded concurrent connections + slow-client backpressure.
  const sseConnectionLimit = Math.max(1, toInt(maxSseConnections, 64));
  const sseBufferedByteLimit = Math.max(1024, toInt(maxSseBufferedBytes, 1024 * 1024));
  /** @type {Set<object>} live SSE responses attached through this manager */
  const activeSse = new Set();

  /** @type {Map<string, Set<object>>} streamId -> live/replaying subscribers */
  const subscribers = new Map();

  function rowToStream(r) {
    if (!r) return null;
    let metadata = {};
    try {
      metadata = JSON.parse(r.metadata_json || "{}");
    } catch {
      metadata = {};
    }
    return {
      streamId: r.stream_id,
      botKey: r.bot_key,
      sessionId: r.session_id,
      epoch: r.epoch,
      state: r.state,
      lastSeq: r.last_seq,
      retentionFloor: r.retention_floor,
      metadata,
      errorMessage: r.error_message ?? null,
      createdAtMs: r.created_at_ms,
      updatedAtMs: r.updated_at_ms,
      closedAtMs: r.closed_at_ms ?? null,
    };
  }

  function getStreamRow(db, streamId) {
    return db.prepare("SELECT * FROM bot_streams WHERE stream_id = ?").get(streamId);
  }

  /** Append one frame JSON onto the current tail block, rolling over at `maxBlockBytes`. */
  function appendFrameTx(db, streamId, frame, ts) {
    const frameJson = JSON.stringify(frame);
    const frameBytes = Buffer.byteLength(frameJson, "utf8");
    const last = db
      .prepare(
        "SELECT block_no, body, byte_size FROM bot_stream_blocks WHERE stream_id = ? ORDER BY block_no DESC LIMIT 1",
      )
      .get(streamId);
    if (!last) {
      db.prepare(
        `INSERT INTO bot_stream_blocks (stream_id, block_no, seq_from, seq_to, body, byte_size, created_at_ms, updated_at_ms)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(streamId, frame.seq, frame.seq, frameJson, frameBytes, ts, ts);
      return { blockNo: 1, created: true, byteSize: frameBytes };
    }
    const hasBody = typeof last.body === "string" && last.body.length > 0;
    const appendedBytes = last.byte_size + (hasBody ? 1 : 0) + frameBytes;
    // Roll over when the current block would overflow; an oversized single frame gets its own block.
    if (hasBody && appendedBytes > blockLimit) {
      const nextNo = last.block_no + 1;
      db.prepare(
        `INSERT INTO bot_stream_blocks (stream_id, block_no, seq_from, seq_to, body, byte_size, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(streamId, nextNo, frame.seq, frame.seq, frameJson, frameBytes, ts, ts);
      return { blockNo: nextNo, created: true, byteSize: frameBytes };
    }
    const body = hasBody ? `${last.body},${frameJson}` : frameJson;
    db.prepare(
      "UPDATE bot_stream_blocks SET body = ?, byte_size = ?, seq_to = ?, updated_at_ms = ? WHERE stream_id = ? AND block_no = ?",
    ).run(body, appendedBytes, frame.seq, ts, streamId, last.block_no);
    return { blockNo: last.block_no, created: false, byteSize: appendedBytes };
  }

  /** Evict the oldest blocks beyond `retentionMaxBlocks`, advancing `retention_floor`. */
  function pruneBlocksTx(db, streamId, ts) {
    const count = db.prepare("SELECT COUNT(*) AS c FROM bot_stream_blocks WHERE stream_id = ?").get(streamId).c;
    const excess = count - retentionLimit;
    if (excess <= 0) return null;
    const victims = db
      .prepare("SELECT block_no, seq_to FROM bot_stream_blocks WHERE stream_id = ? ORDER BY block_no ASC LIMIT ?")
      .all(streamId, excess);
    let prunedThrough = 0;
    const del = db.prepare("DELETE FROM bot_stream_blocks WHERE stream_id = ? AND block_no = ?");
    for (const v of victims) {
      del.run(streamId, v.block_no);
      if (v.seq_to > prunedThrough) prunedThrough = v.seq_to;
    }
    if (prunedThrough > 0) {
      db.prepare(
        "UPDATE bot_streams SET retention_floor = CASE WHEN retention_floor < ? THEN ? ELSE retention_floor END, updated_at_ms = ? WHERE stream_id = ?",
      ).run(prunedThrough, prunedThrough, ts, streamId);
    }
    return prunedThrough || null;
  }

  /** Read frames with seq in `(afterSeq, maxSeq]`, up to `limit`, across blocks in order. */
  function readFramesRange(db, streamId, afterSeq, maxSeq, limit) {
    if (maxSeq <= afterSeq || limit <= 0) return { events: [], nextAfterSeq: afterSeq, hasMore: false };
    const blocks = db
      .prepare(
        `SELECT block_no, seq_from, seq_to, body FROM bot_stream_blocks
         WHERE stream_id = ? AND seq_to > ? AND seq_from <= ? ORDER BY block_no ASC`,
      )
      .all(streamId, afterSeq, maxSeq);
    const events = [];
    let last = afterSeq;
    let full = false;
    outer: for (const b of blocks) {
      if (b.seq_to <= afterSeq || b.seq_from > maxSeq) continue;
      for (const token of splitBlockFrames(b.body)) {
        let frame;
        try {
          frame = JSON.parse(token);
        } catch {
          continue; // Defensive: skip a corrupted token rather than failing the whole page.
        }
        const seq = frame && typeof frame.seq === "number" ? frame.seq : null;
        if (seq == null || seq <= afterSeq || seq > maxSeq) continue;
        if (events.length >= limit) {
          full = true;
          break outer;
        }
        events.push(frame);
        last = seq;
      }
    }
    const hasMore = full || (events.length >= limit && last < maxSeq);
    return { events, nextAfterSeq: last, hasMore };
  }

  function createStream({ streamId, botKey, sessionId = "default", metadata = {} } = {}) {
    if (!streamId || typeof streamId !== "string") {
      throw new W9Error("INVALID_STREAM_ID", "streamId is required", 400);
    }
    if (!botKey || typeof botKey !== "string") {
      throw new W9Error("INVALID_BOT_KEY", "botKey is required", 400);
    }
    const ses = sessionId == null || sessionId === "" ? "default" : String(sessionId);
    const metaJson = JSON.stringify(metadata ?? {});
    const stream = store.withWriteTx((db) => {
      const existing = db.prepare("SELECT stream_id FROM bot_streams WHERE stream_id = ?").get(streamId);
      if (existing) {
        throw new W9Error("STREAM_EXISTS", `stream already exists: ${streamId}`, 409);
      }
      const ts = now();
      // Epoch is monotonic per (botKey, sessionId): a restarted/replaced stream can never
      // reuse sequence numbers from an older epoch.
      const maxEpoch = db
        .prepare("SELECT COALESCE(MAX(epoch), 0) AS m FROM bot_streams WHERE bot_key = ? AND session_id = ?")
        .get(botKey, ses).m;
      const epoch = toInt(maxEpoch, 0) + 1;
      db.prepare(
        `INSERT INTO bot_streams
           (stream_id, bot_key, session_id, epoch, state, last_seq, retention_floor, metadata_json, error_message, created_at_ms, updated_at_ms, closed_at_ms)
         VALUES (?, ?, ?, ?, 'streaming', 0, 0, ?, NULL, ?, ?, NULL)`,
      ).run(streamId, botKey, ses, epoch, metaJson, ts, ts);
      db.prepare(
        `INSERT INTO bot_active_streams (bot_key, session_id, stream_id, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(bot_key, session_id) DO UPDATE SET stream_id = excluded.stream_id, updated_at_ms = excluded.updated_at_ms`,
      ).run(botKey, ses, streamId, ts);
      return rowToStream(getStreamRow(db, streamId));
    });
    return stream;
  }

  function appendEvent(streamId, eventPayload) {
    let frame;
    try {
      frame = store.withWriteTx((db) => {
        const row = getStreamRow(db, streamId);
        if (!row) throw new W9Error("STREAM_NOT_FOUND", `stream not found: ${streamId}`, 404);
        if (row.state !== "streaming") {
          throw new W9Error("STREAM_CLOSED", `stream ${streamId} is ${row.state}`, 409);
        }
        const ts = toInt(now(), 0);
        const seq = row.last_seq + 1;
        const f = buildFrame(seq, eventPayload, ts);
        // JSON.stringify inside appendFrameTx validates serializability inside the tx.
        appendFrameTx(db, streamId, f, ts);
        db.prepare("UPDATE bot_streams SET last_seq = ?, updated_at_ms = ? WHERE stream_id = ?").run(seq, ts, streamId);
        pruneBlocksTx(db, streamId, ts);
        return f;
      });
    } catch (err) {
      if (err instanceof W9Error) throw err;
      throw new W9Error("INVALID_EVENT", `event payload is not JSON-serializable: ${err?.message || err}`, 400);
    }
    // Persisted first, then broadcast to in-memory subscribers.
    broadcast(streamId, frame, null);
    return frame;
  }

  function closeInfoFromRow(row) {
    return {
      type: row.state === "errored" ? "error" : "done",
      state: row.state,
      seq: row.last_seq,
      epoch: row.epoch,
      streamId: row.stream_id,
      errorMessage: row.error_message ?? null,
    };
  }

  function closeStream(streamId, { state = "completed", errorMessage = null } = {}) {
    if (!VALID_CLOSE_STATES.has(state)) {
      throw new W9Error("INVALID_STREAM_STATE", `invalid terminal state: ${state}`, 400);
    }
    let terminalFrame = null;
    let alreadyClosed = false;
    const row = store.withWriteTx((db) => {
      const cur = getStreamRow(db, streamId);
      if (!cur) throw new W9Error("STREAM_NOT_FOUND", `stream not found: ${streamId}`, 404);
      if (cur.state !== "streaming") {
        alreadyClosed = true;
        return cur;
      }
      const ts = toInt(now(), 0);
      const seq = cur.last_seq + 1;
      terminalFrame = {
        seq,
        type: state === "errored" ? "error" : "done",
        ts,
        data: { state, errorMessage: errorMessage ?? null },
      };
      appendFrameTx(db, streamId, terminalFrame, ts);
      db.prepare(
        `UPDATE bot_streams SET state = ?, error_message = ?, last_seq = ?, closed_at_ms = ?, updated_at_ms = ?
         WHERE stream_id = ? AND state = 'streaming'`,
      ).run(state, errorMessage ?? null, seq, ts, ts, streamId);
      pruneBlocksTx(db, streamId, ts);
      // CAS cleanup: only delete the active pointer if it still points at THIS stream,
      // so a slow-finishing old stream can never clobber a newer stream's pointer.
      db.prepare("DELETE FROM bot_active_streams WHERE bot_key = ? AND session_id = ? AND stream_id = ?").run(
        cur.bot_key,
        cur.session_id,
        streamId,
      );
      return getStreamRow(db, streamId);
    });
    const stream = rowToStream(row);
    if (alreadyClosed || !terminalFrame) {
      return { stream, alreadyClosed: true, terminalFrame: null };
    }
    const info = closeInfoFromRow(row);
    broadcast(streamId, terminalFrame, info);
    return { stream, alreadyClosed: false, terminalFrame, closeInfo: info };
  }

  function getStream(streamId) {
    return rowToStream(getStreamRow(store.db, streamId));
  }

  function getActiveStream(botKey, sessionId = "default") {
    const ses = sessionId == null || sessionId === "" ? "default" : String(sessionId);
    const r = store.db
      .prepare(
        `SELECT s.* FROM bot_active_streams a JOIN bot_streams s ON s.stream_id = a.stream_id
         WHERE a.bot_key = ? AND a.session_id = ?`,
      )
      .get(botKey, ses);
    return rowToStream(r);
  }

  function readEventsAfter(streamId, afterSeq = 0, { limit = 500, clientEpoch = null } = {}) {
    const db = store.db;
    const row = getStreamRow(db, streamId);
    if (!row) throw new W9Error("STREAM_NOT_FOUND", `stream not found: ${streamId}`, 404);
    let cursor = toInt(afterSeq, 0);
    if (cursor < 0) cursor = 0;
    const lim = Math.max(1, Math.min(5000, toInt(limit, 500)));
    const base = {
      streamId,
      botKey: row.bot_key,
      sessionId: row.session_id,
      epoch: row.epoch,
      state: row.state,
      lastSeq: row.last_seq,
      retentionFloor: row.retention_floor,
    };
    if (cursor < row.retention_floor) {
      return {
        ...base,
        pruned: true,
        resyncRequired: true,
        reason: "pruned",
        outOfRange: false,
        events: [],
        nextAfterSeq: cursor,
        hasMore: false,
      };
    }
    if (clientEpoch != null && clientEpoch !== "") {
      const ce = toInt(clientEpoch, NaN);
      if (ce !== row.epoch) {
        return {
          ...base,
          pruned: true,
          resyncRequired: true,
          reason: "epoch_mismatch",
          clientEpoch: Number.isNaN(ce) ? clientEpoch : ce,
          outOfRange: false,
          events: [],
          nextAfterSeq: cursor,
          hasMore: false,
        };
      }
    }
    if (cursor > row.last_seq) {
      // Cursor beyond the tail: degrade safely (empty page, clamped cursor), never throw.
      return {
        ...base,
        pruned: false,
        resyncRequired: false,
        outOfRange: true,
        events: [],
        nextAfterSeq: row.last_seq,
        hasMore: false,
      };
    }
    const page = readFramesRange(db, streamId, cursor, row.last_seq, lim);
    return {
      ...base,
      pruned: false,
      resyncRequired: false,
      outOfRange: false,
      events: page.events,
      nextAfterSeq: page.nextAfterSeq,
      hasMore: page.hasMore,
    };
  }

  function addSub(sub) {
    let set = subscribers.get(sub.streamId);
    if (!set) {
      set = new Set();
      subscribers.set(sub.streamId, set);
    }
    set.add(sub);
  }

  function removeSub(sub) {
    const set = subscribers.get(sub.streamId);
    if (!set) return;
    set.delete(sub);
    if (set.size === 0) subscribers.delete(sub.streamId);
  }

  function broadcast(streamId, frame, closeInfo) {
    const set = subscribers.get(streamId);
    if (!set || set.size === 0) return;
    for (const sub of [...set]) {
      if (sub.closed) {
        set.delete(sub);
        continue;
      }
      if (sub.state === "live") {
        if (!sub.closed && frame.seq > sub.lastDelivered) {
          sub.lastDelivered = frame.seq;
          safeCall(sub.onFrame, frame);
        }
        if (closeInfo && !sub.closed) finishSub(sub, closeInfo);
      } else {
        // Replaying: only frames beyond the frozen watermark need buffering.
        if (frame.seq > sub.upTo) sub.buffer.push(frame);
        if (closeInfo && !sub.closeInfo) sub.closeInfo = closeInfo;
      }
    }
  }

  function finishSub(sub, info) {
    if (sub.closed) {
      sub.resolveReady();
      return;
    }
    sub.closed = true;
    sub.state = "closed";
    removeSub(sub);
    if (info) safeCall(sub.onClose, info);
    sub.resolveReady();
  }

  function resyncSub(sub, reason, extra = {}) {
    if (sub.closed) return;
    const info = {
      type: "resync",
      resyncRequired: true,
      reason,
      streamId: sub.streamId,
      epoch: sub.epoch,
      ...extra,
    };
    safeCall(sub.onFrame, { ...info });
    finishSub(sub, { ...info });
  }

  function subscribeStream(streamId, opts = {}) {
    const { onFrame, onClose } = opts;
    let cursor = toInt(opts.afterSeq, 0);
    if (cursor < 0) cursor = 0;
    const clientEpoch = opts.clientEpoch;
    const row = getStreamRow(store.db, streamId);
    if (!row) throw new W9Error("STREAM_NOT_FOUND", `stream not found: ${streamId}`, 404);

    let resolveReady;
    const ready = new Promise((r) => {
      resolveReady = r;
    });
    const sub = {
      streamId,
      epoch: row.epoch,
      state: "replaying",
      closed: false,
      buffer: [],
      closeInfo: null,
      lastDelivered: cursor,
      upTo: row.last_seq,
      onFrame: typeof onFrame === "function" ? onFrame : null,
      onClose: typeof onClose === "function" ? onClose : null,
      ready,
      resolveReady,
      unsubscribe() {
        if (sub.closed) return;
        sub.closed = true;
        sub.state = "closed";
        sub.buffer = [];
        removeSub(sub);
        resolveReady();
      },
    };

    // 1. Epoch fencing: a client from an older epoch must resync to the new stream.
    if (clientEpoch != null && clientEpoch !== "") {
      const ce = toInt(clientEpoch, NaN);
      if (ce !== row.epoch) {
        resyncSub(sub, "epoch_mismatch", {
          clientEpoch: Number.isNaN(ce) ? clientEpoch : ce,
          lastSeq: row.last_seq,
          retentionFloor: row.retention_floor,
        });
        return sub;
      }
    }
    // 2. Retention pruning: required history is gone -> resync.
    if (cursor < row.retention_floor) {
      resyncSub(sub, "pruned", {
        afterSeq: cursor,
        lastSeq: row.last_seq,
        retentionFloor: row.retention_floor,
      });
      return sub;
    }
    // 3. Out-of-range cursor degrades safely to the current tail (no skipped live frames).
    if (cursor > row.last_seq) cursor = row.last_seq;
    sub.lastDelivered = cursor;

    const streamWasStreaming = row.state === "streaming";

    // 4. OpenRig protocol: register in-memory buffer listener FIRST ...
    if (streamWasStreaming) addSub(sub);
    // ... then freeze the watermark `upTo` from SQLite.
    sub.upTo = row.last_seq;
    const upTo = sub.upTo;
    const epoch = sub.epoch;

    // 5. Replay asynchronously in pages, then emit up-to-date, then drain live buffer.
    (async () => {
      try {
        let cur = sub.lastDelivered;
        while (cur < upTo && !sub.closed) {
          const page = readFramesRange(store.db, streamId, cur, upTo, REPLAY_PAGE_SIZE);
          for (const f of page.events) {
            if (sub.closed) return;
            if (f.seq <= sub.lastDelivered) continue;
            sub.lastDelivered = f.seq;
            safeCall(sub.onFrame, f);
            cur = f.seq;
          }
          if (page.events.length === 0) break;
          cur = page.nextAfterSeq;
          if (cur >= upTo) break;
          // Yield so concurrent live appends get buffered while we replay.
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (sub.closed) return;

        const midRow = getStreamRow(store.db, streamId);
        if (!midRow) {
          finishSub(sub, { type: "error", state: "errored", seq: sub.lastDelivered, epoch, streamId, errorMessage: "stream_missing" });
          return;
        }
        if (midRow.epoch !== epoch) {
          resyncSub(sub, "epoch_mismatch", { lastSeq: midRow.last_seq, retentionFloor: midRow.retention_floor });
          return;
        }
        // If retention advanced past our replay cursor while we were yielding, history is lost.
        if (sub.lastDelivered < upTo && midRow.retention_floor > sub.lastDelivered) {
          resyncSub(sub, "pruned", {
            afterSeq: sub.lastDelivered,
            lastSeq: midRow.last_seq,
            retentionFloor: midRow.retention_floor,
          });
          return;
        }

        safeCall(sub.onFrame, { type: "up-to-date", seq: upTo, epoch, streamId });
        if (sub.closed) return;

        // Drain buffered live frames (seq > upTo) that arrived during replay, dedup-guarded.
        sub.buffer.sort((a, b) => a.seq - b.seq);
        const buffered = sub.buffer;
        sub.buffer = [];
        for (const f of buffered) {
          if (sub.closed) return;
          if (f.seq > sub.lastDelivered) {
            sub.lastDelivered = f.seq;
            safeCall(sub.onFrame, f);
          }
        }
        if (sub.closed) return;

        const endRow = getStreamRow(store.db, streamId);
        const terminal =
          sub.closeInfo ||
          (endRow && endRow.state !== "streaming" ? closeInfoFromRow(endRow) : null);
        if (terminal) {
          finishSub(sub, terminal);
          return;
        }
        sub.state = "live";
        sub.resolveReady();
      } catch (err) {
        if (!sub.closed) {
          finishSub(sub, {
            type: "error",
            state: "errored",
            seq: sub.lastDelivered,
            epoch,
            streamId,
            errorMessage: err?.message || String(err),
          });
        }
      }
    })();

    return sub;
  }

  function attachSseResponse(req, res, streamId, opts = {}) {
    const reqHeaders = (req && req.headers) || {};
    let url;
    try {
      url = new URL((req && req.url) || "/", "http://w9.local");
    } catch {
      url = new URL("http://w9.local/");
    }
    const lastIdHeader = reqHeaders["last-event-id"] ?? reqHeaders["Last-Event-ID"];
    const fromQuery = url.searchParams.get("from");
    const epochQuery = url.searchParams.get("epoch");
    const clientEpoch = epochQuery != null && epochQuery !== "" ? epochQuery : null;

    let afterSeq = 0;
    if (lastIdHeader != null && String(lastIdHeader).trim() !== "") {
      const n = Number.parseInt(String(lastIdHeader).trim(), 10);
      afterSeq = Number.isFinite(n) && n >= 0 ? n : 0;
    } else if (fromQuery != null && fromQuery !== "") {
      const n = Number.parseInt(fromQuery, 10);
      afterSeq = Number.isFinite(n) && n >= 0 ? n : 0;
    }

    // Connection cap: refuse with 503 instead of silently piling up sockets.
    if (activeSse.size >= sseConnectionLimit) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", "Retry-After": "5" });
      res.end(JSON.stringify({ error: "sse_capacity_exceeded", limit: sseConnectionLimit }));
      return null;
    }

    if (!getStreamRow(store.db, streamId)) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "stream_not_found", streamId }));
      return null;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    let ended = false;
    let sub = null;
    let timer = null;
    const sseSlot = { res };
    activeSse.add(sseSlot);
    const releaseSlot = () => {
      activeSse.delete(sseSlot);
    };
    const intervalMs = opts.heartbeatMs === undefined ? defaultHeartbeatMs : Math.max(0, toInt(opts.heartbeatMs, 0));

    const cleanup = () => {
      ended = true;
      releaseSlot();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (sub) {
        const s = sub;
        sub = null;
        s.unsubscribe();
      }
    };
    const destroySlowClient = () => {
      cleanup();
      try {
        if (typeof res.destroy === "function" && !res.destroyed) res.destroy();
      } catch {
        // ignore
      }
    };
    const write = (chunk) => {
      if (ended || res.writableEnded || res.destroyed) return false;
      try {
        res.write(chunk);
        // Slow-client backpressure: buffered bytes over the limit → drop the
        // client (and its subscription) rather than growing memory unbounded.
        if (Number(res.writableLength) > sseBufferedByteLimit) {
          destroySlowClient();
          return false;
        }
        return true;
      } catch {
        cleanup();
        return false;
      }
    };
    const end = () => {
      if (ended) return;
      ended = true;
      releaseSlot();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // ignore
      }
    };

    if (intervalMs > 0) {
      timer = setInterval(() => {
        write(": heartbeat\n\n");
      }, intervalMs);
      if (typeof timer.unref === "function") timer.unref();
    }
    if (typeof res.on === "function") {
      res.on("close", cleanup);
      res.on("error", cleanup);
    }
    if (req && typeof req.on === "function") req.on("aborted", cleanup);

    const formatFrame = (frame) => {
      let out = "";
      const hasId =
        frame.seq !== undefined && frame.seq !== null && Number.isFinite(Number(frame.seq)) && frame.type !== "resync";
      if (hasId) out += `id: ${frame.seq}\n`;
      out += `event: ${frame.type || "message"}\n`;
      out += `data: ${JSON.stringify(frame)}\n\n`;
      return out;
    };

    try {
      sub = subscribeStream(streamId, {
        afterSeq,
        clientEpoch,
        onFrame: (frame) => {
          write(formatFrame(frame));
        },
        onClose: () => {
          end();
        },
      });
    } catch {
      cleanup();
      end();
      return null;
    }
    if (ended) {
      // The connection was torn down during synchronous replay (slow-client
      // backpressure or socket error) before `sub` was assigned — unsubscribe
      // the freshly created subscription so it never lingers in the registry.
      if (sub) {
        const s = sub;
        sub = null;
        try {
          s.unsubscribe();
        } catch {
          // ignore
        }
      }
      return null;
    }
    if (sub && sub.closed) {
      // Already terminated synchronously (resync or pre-closed stream): nothing to hold.
      if (sub) {
        const s = sub;
        sub = null;
        s.unsubscribe();
      }
      end();
    }
    return sub;
  }

  return {
    createStream,
    appendEvent,
    closeStream,
    getStream,
    getActiveStream,
    readEventsAfter,
    subscribeStream,
    attachSseResponse,
    subscriberCount(streamId) {
      const set = subscribers.get(streamId);
      return set ? set.size : 0;
    },
    sseConnectionCount() {
      return activeSse.size;
    },
    options: {
      maxBlockBytes: blockLimit,
      retentionMaxBlocks: retentionLimit,
      heartbeatMs: defaultHeartbeatMs,
      maxSseConnections: sseConnectionLimit,
      maxSseBufferedBytes: sseBufferedByteLimit,
    },
  };
}

// ============================================================================
// 2. Per-Bot Actor Mailbox Queue (bot_jobs)
// ============================================================================

function rowToJob(r) {
  if (!r) return null;
  let payload = null;
  try {
    payload = JSON.parse(r.payload_json ?? "null");
  } catch {
    payload = null;
  }
  let result = null;
  if (r.result_json != null) {
    try {
      result = JSON.parse(r.result_json);
    } catch {
      result = r.result_json;
    }
  }
  return {
    jobId: r.job_id,
    botKey: r.bot_key,
    kind: r.kind,
    status: r.status,
    priorityTime: r.priority_time,
    payload,
    idempotencyKey: r.idempotency_key ?? null,
    singleflightKey: r.singleflight_key ?? null,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    generation: r.generation,
    lockedUntilMs: r.locked_until_ms ?? null,
    ownerPid: r.owner_pid ?? null,
    result,
    errorMessage: r.error_message ?? null,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  };
}

function isTerminalJobStatus(status) {
  return TERMINAL_JOB_STATUSES.has(status);
}

export function createBotActorQueue({ store, leaseMs = 30_000, now = () => Date.now() } = {}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createBotActorQueue requires a store from openV3Database()", 400);
  }
  const lease = Math.max(1, toInt(leaseMs, 30_000));

  /** botKey -> { jobId, generation, onSteer, onCancel } (in-memory bridge to the active runner) */
  const activeHandlers = new Map();
  /** `${botKey}\0${idempotencyKey}` -> prior cancel result (idempotent cancel replay) */
  const cancelLedger = new Map();

  const getJobStmt = (db) => db.prepare("SELECT * FROM bot_jobs WHERE job_id = ?");

  // Late-bound handle so the queue can expose `queue.createActorRunner(...)`.
  let api = null;

  function queuePosition(db, botKey, priorityTime) {
    return db
      .prepare("SELECT COUNT(*) AS c FROM bot_jobs WHERE bot_key = ? AND status = 'queued' AND priority_time <= ?")
      .get(botKey, priorityTime).c;
  }

  function nextSteerPriority(db, botKey) {
    const m = db
      .prepare("SELECT MAX(priority_time) AS m FROM bot_jobs WHERE bot_key = ? AND priority_time < 0")
      .get(botKey).m;
    if (m == null) return STEER_PRIORITY_BASE + 1;
    return Math.min(toInt(m, STEER_PRIORITY_BASE) + 1, -1);
  }

  function insertJob(db, { jobId, botKey, kind, status, priorityTime, payload, idempotencyKey, singleflightKey, attempts, maxAttempts, generation, lockedUntilMs, ownerPid, resultJson, errorMessage, ts }) {
    db.prepare(
      `INSERT INTO bot_jobs
         (job_id, bot_key, kind, status, priority_time, payload_json, idempotency_key, singleflight_key,
          attempts, max_attempts, generation, locked_until_ms, owner_pid, result_json, error_message,
          created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      jobId,
      botKey,
      kind,
      status,
      priorityTime,
      JSON.stringify(payload ?? null),
      idempotencyKey ?? null,
      singleflightKey ?? null,
      attempts,
      maxAttempts,
      generation,
      lockedUntilMs ?? null,
      ownerPid ?? null,
      resultJson ?? null,
      errorMessage ?? null,
      ts,
      ts,
    );
    return rowToJob(getJobStmt(db).get(jobId));
  }

  function enqueueCancel({ botKey, payload = {}, idempotencyKey = null }) {
    const ledgerKey = idempotencyKey != null ? `${botKey}\u0000${idempotencyKey}` : null;
    if (ledgerKey && cancelLedger.has(ledgerKey)) {
      return { ...cancelLedger.get(ledgerKey), deduplicated: true };
    }
    const targetJobId =
      payload && typeof payload === "object" && payload.jobId != null ? String(payload.jobId) : null;
    const reason =
      payload && typeof payload === "object" && payload.reason != null ? String(payload.reason) : "canceled_by_client";
    let notifyTarget = null;

    const result = store.withWriteTx((db) => {
      const ts = toInt(now(), 0);
      let row;
      if (targetJobId) {
        row = db.prepare("SELECT * FROM bot_jobs WHERE job_id = ? AND bot_key = ?").get(targetJobId, botKey);
      } else {
        row = db
          .prepare(
            "SELECT * FROM bot_jobs WHERE bot_key = ? AND status = 'running' ORDER BY priority_time ASC, updated_at_ms ASC LIMIT 1",
          )
          .get(botKey);
      }
      if (!row) {
        return { job: null, canceled: false, queued: false, position: 0, mode: "cancel", reason: "no_running_job" };
      }
      if (row.status === "running") {
        const res = db
          .prepare(
            "UPDATE bot_jobs SET status = 'canceled', error_message = ?, generation = generation + 1, locked_until_ms = NULL, updated_at_ms = ? WHERE job_id = ? AND status = 'running' AND generation = ?",
          )
          .run(reason, ts, row.job_id, row.generation);
        if (res.changes !== 1) {
          const fresh = rowToJob(getJobStmt(db).get(row.job_id));
          return { job: fresh, canceled: false, queued: false, position: 0, mode: "cancel", reason: "race_lost" };
        }
        notifyTarget = { jobId: row.job_id, generation: row.generation, reason };
        return {
          job: rowToJob(getJobStmt(db).get(row.job_id)),
          canceled: true,
          queued: false,
          position: 0,
          mode: "cancel",
          reason: "canceled_running_job",
        };
      }
      if (row.status === "queued" && targetJobId) {
        db.prepare(
          "UPDATE bot_jobs SET status = 'canceled', error_message = ?, generation = generation + 1, updated_at_ms = ? WHERE job_id = ? AND status = 'queued'",
        ).run(reason, ts, row.job_id);
        return {
          job: rowToJob(getJobStmt(db).get(row.job_id)),
          canceled: true,
          queued: false,
          position: 0,
          mode: "cancel",
          reason: "canceled_queued_job",
        };
      }
      return { job: rowToJob(row), canceled: false, queued: false, position: 0, mode: "cancel", reason: "already_terminal" };
    });

    if (notifyTarget) {
      const active = activeHandlers.get(botKey);
      if (
        active &&
        active.jobId === notifyTarget.jobId &&
        active.generation === notifyTarget.generation &&
        typeof active.onCancel === "function"
      ) {
        try {
          active.onCancel(notifyTarget.reason, { jobId: notifyTarget.jobId, generation: notifyTarget.generation });
        } catch {
          // ignore callback failures
        }
      }
    }
    if (ledgerKey) cancelLedger.set(ledgerKey, result);
    return result;
  }

  function enqueue({
    botKey,
    kind = "chat",
    payload = {},
    mode = "enqueue",
    idempotencyKey = null,
    singleflightKey = null,
    maxAttempts = 3,
  } = {}) {
    if (!botKey || typeof botKey !== "string") {
      throw new W9Error("INVALID_BOT_KEY", "botKey is required", 400);
    }
    if (mode !== "enqueue" && mode !== "steer" && mode !== "cancel") {
      throw new W9Error("INVALID_MODE", `unknown enqueue mode: ${mode}`, 400);
    }
    if (mode === "cancel") return enqueueCancel({ botKey, payload, idempotencyKey });

    const idem = idempotencyKey ?? null;
    const sf = singleflightKey ?? null;
    const maxAtt = Math.max(1, toInt(maxAttempts, 3));
    const active = activeHandlers.get(botKey) || null;
    let notifySteer = null;

    const result = store.withWriteTx((db) => {
      const ts = toInt(now(), 0);

      if (idem != null) {
        const existing = db
          .prepare("SELECT * FROM bot_jobs WHERE bot_key = ? AND idempotency_key = ?")
          .get(botKey, idem);
        if (existing) {
          const job = rowToJob(existing);
          return {
            job,
            position: job.status === "queued" ? queuePosition(db, botKey, job.priorityTime) : 0,
            queued: job.status === "queued",
            deduplicated: true,
            folded: false,
            steered: mode === "steer",
            delivered: false,
            mode,
          };
        }
      }

      if (sf != null) {
        const existing = db
          .prepare(
            "SELECT * FROM bot_jobs WHERE bot_key = ? AND singleflight_key = ? AND status = 'queued' ORDER BY priority_time ASC LIMIT 1",
          )
          .get(botKey, sf);
        if (existing) {
          const job = rowToJob(existing);
          return {
            job,
            position: queuePosition(db, botKey, job.priorityTime),
            queued: true,
            deduplicated: true,
            folded: true,
            steered: mode === "steer",
            delivered: false,
            mode,
          };
        }
      }

      if (mode === "steer") {
        const steerPt = nextSteerPriority(db, botKey);
        if (active && typeof active.onSteer === "function") {
          // Deliver directly into the currently running job's steer callback.
          const jobId = randomId("job");
          const job = insertJob(db, {
            jobId,
            botKey,
            kind: kind || "steer",
            status: "completed",
            priorityTime: steerPt,
            payload,
            idempotencyKey: idem,
            singleflightKey: sf,
            attempts: 1,
            maxAttempts: 1,
            generation: 1,
            lockedUntilMs: null,
            ownerPid: active.pid ?? null,
            resultJson: JSON.stringify({ steered: true, targetJobId: active.jobId ?? null }),
            errorMessage: null,
            ts,
          });
          notifySteer = { handler: active.onSteer, job, targetJobId: active.jobId, targetGeneration: active.generation };
          return {
            job,
            position: 0,
            queued: false,
            deduplicated: false,
            folded: false,
            steered: true,
            delivered: true,
            mode,
          };
        }
        const job = insertJob(db, {
          jobId: randomId("job"),
          botKey,
          kind: kind || "steer",
          status: "queued",
          priorityTime: steerPt,
          payload,
          idempotencyKey: idem,
          singleflightKey: sf,
          attempts: 0,
          maxAttempts: maxAtt,
          generation: 1,
          ts,
        });
        return {
          job,
          position: queuePosition(db, botKey, steerPt),
          queued: true,
          deduplicated: false,
          folded: false,
          steered: true,
          delivered: false,
          mode,
        };
      }

      // Normal enqueue: strictly increasing per-bot FIFO priority_time (same-ms -> +1).
      const maxPt = db
        .prepare("SELECT COALESCE(MAX(priority_time), 0) AS m FROM bot_jobs WHERE bot_key = ?")
        .get(botKey).m;
      const pt = Math.max(ts, toInt(maxPt, 0) + 1);
      const job = insertJob(db, {
        jobId: randomId("job"),
        botKey,
        kind: kind || "chat",
        status: "queued",
        priorityTime: pt,
        payload,
        idempotencyKey: idem,
        singleflightKey: sf,
        attempts: 0,
        maxAttempts: maxAtt,
        generation: 1,
        ts,
      });
      return {
        job,
        position: queuePosition(db, botKey, pt),
        queued: true,
        deduplicated: false,
        folded: false,
        steered: false,
        delivered: false,
        mode,
      };
    });

    if (notifySteer) {
      try {
        notifySteer.handler(payload, {
          job: notifySteer.job,
          targetJobId: notifySteer.targetJobId,
          targetGeneration: notifySteer.targetGeneration,
        });
      } catch {
        // Direct steer delivery failures must not fail the recorded steer job.
      }
    }
    return result;
  }

  function claimNext(botKey, { ownerPid = process.pid } = {}) {
    if (!botKey || typeof botKey !== "string") {
      throw new W9Error("INVALID_BOT_KEY", "botKey is required", 400);
    }
    return store.withWriteTx((db) => {
      const running = db
        .prepare("SELECT job_id FROM bot_jobs WHERE bot_key = ? AND status = 'running' LIMIT 1")
        .get(botKey);
      if (running) return null;
      const next = db
        .prepare(
          "SELECT * FROM bot_jobs WHERE bot_key = ? AND status = 'queued' ORDER BY priority_time ASC, created_at_ms ASC, job_id ASC LIMIT 1",
        )
        .get(botKey);
      if (!next) return null;
      const ts = toInt(now(), 0);
      const res = db
        .prepare(
          `UPDATE bot_jobs
             SET status = 'running', attempts = attempts + 1, generation = generation + 1,
                 locked_until_ms = ?, owner_pid = ?, updated_at_ms = ?
           WHERE job_id = ? AND status = 'queued' AND generation = ?`,
        )
        .run(ts + lease, ownerPid, ts, next.job_id, next.generation);
      if (res.changes !== 1) return null;
      return rowToJob(getJobStmt(db).get(next.job_id));
    });
  }

  function heartbeat(jobId, generation) {
    return store.withWriteTx((db) => {
      const ts = toInt(now(), 0);
      const res = db
        .prepare(
          "UPDATE bot_jobs SET locked_until_ms = ?, updated_at_ms = ? WHERE job_id = ? AND generation = ? AND status = 'running'",
        )
        .run(ts + lease, ts, jobId, generation);
      if (res.changes !== 1) {
        throw new W9Error("CLAIM_LOST", `heartbeat rejected: claim lost for job ${jobId} generation ${generation}`, 409);
      }
      return rowToJob(getJobStmt(db).get(jobId));
    });
  }

  function complete(jobId, generation, result = null) {
    return store.withWriteTx((db) => {
      const ts = toInt(now(), 0);
      let resultJson = null;
      if (result !== undefined) {
        if (result === null) resultJson = null;
        else {
          const s = JSON.stringify(result);
          resultJson = s === undefined ? null : s;
        }
      }
      const res = db
        .prepare(
          `UPDATE bot_jobs
             SET status = 'completed', result_json = ?, error_message = NULL, locked_until_ms = NULL, updated_at_ms = ?
           WHERE job_id = ? AND generation = ? AND status = 'running'`,
        )
        .run(resultJson, ts, jobId, generation);
      if (res.changes !== 1) {
        throw new W9Error("CLAIM_LOST", `complete rejected: claim lost for job ${jobId} generation ${generation}`, 409);
      }
      return rowToJob(getJobStmt(db).get(jobId));
    });
  }

  function fail(jobId, generation, errorMessage = "job_failed") {
    return store.withWriteTx((db) => {
      const row = db
        .prepare("SELECT * FROM bot_jobs WHERE job_id = ? AND generation = ? AND status = 'running'")
        .get(jobId, generation);
      if (!row) {
        throw new W9Error("CLAIM_LOST", `fail rejected: claim lost for job ${jobId} generation ${generation}`, 409);
      }
      const ts = toInt(now(), 0);
      const msg = errorMessage == null ? "job_failed" : String(errorMessage);
      if (row.attempts < row.max_attempts) {
        db.prepare(
          "UPDATE bot_jobs SET status = 'queued', error_message = ?, locked_until_ms = NULL, owner_pid = NULL, updated_at_ms = ? WHERE job_id = ?",
        ).run(msg, ts, jobId);
        return { job: rowToJob(getJobStmt(db).get(jobId)), requeued: true };
      }
      db.prepare(
        "UPDATE bot_jobs SET status = 'failed', error_message = ?, locked_until_ms = NULL, updated_at_ms = ? WHERE job_id = ?",
      ).run(msg, ts, jobId);
      return { job: rowToJob(getJobStmt(db).get(jobId)), requeued: false };
    });
  }

  function recoverStaleJobs({ currentPid = process.pid, includeCurrentPid = true } = {}) {
    return store.withWriteTx((db) => {
      const ts = toInt(now(), 0);
      const rows = db
        .prepare(
          "SELECT * FROM bot_jobs WHERE status = 'running' AND (locked_until_ms IS NULL OR locked_until_ms < ?) ORDER BY priority_time ASC",
        )
        .all(ts);
      const requeued = [];
      const interrupted = [];
      for (const row of rows) {
        if (!includeCurrentPid && row.owner_pid === currentPid) continue;
        const msg =
          row.owner_pid != null
            ? `lease_expired_recovered_from_pid_${row.owner_pid}`
            : "lease_expired_recovered";
        if (row.attempts < row.max_attempts) {
          const res = db
            .prepare(
              "UPDATE bot_jobs SET status = 'queued', error_message = ?, locked_until_ms = NULL, owner_pid = NULL, updated_at_ms = ? WHERE job_id = ? AND status = 'running' AND generation = ?",
            )
            .run(msg, ts, row.job_id, row.generation);
          if (res.changes === 1) requeued.push(rowToJob(getJobStmt(db).get(row.job_id)));
        } else {
          const res = db
            .prepare(
              "UPDATE bot_jobs SET status = 'interrupted', error_message = ?, locked_until_ms = NULL, updated_at_ms = ? WHERE job_id = ? AND status = 'running' AND generation = ?",
            )
            .run(msg, ts, row.job_id, row.generation);
          if (res.changes === 1) interrupted.push(rowToJob(getJobStmt(db).get(row.job_id)));
        }
      }
      return {
        total: requeued.length + interrupted.length,
        requeued,
        interrupted,
        jobs: [...requeued, ...interrupted],
        currentPid,
      };
    });
  }

  function getJob(jobId) {
    return rowToJob(getJobStmt(store.db).get(jobId));
  }

  function listJobs(botKey, { status = null } = {}) {
    const rows = status
      ? store.db
          .prepare("SELECT * FROM bot_jobs WHERE bot_key = ? AND status = ? ORDER BY priority_time ASC, created_at_ms ASC")
          .all(botKey, status)
      : store.db.prepare("SELECT * FROM bot_jobs WHERE bot_key = ? ORDER BY priority_time ASC, created_at_ms ASC").all(botKey);
    return rows.map(rowToJob);
  }

  /** Register the in-memory steer/cancel hooks for the currently running job of a bot. */
  function setActiveHandlers(botKey, { jobId = null, generation = null, onSteer = null, onCancel = null, pid = process.pid } = {}) {
    const token = { jobId, generation, onSteer, onCancel, pid };
    activeHandlers.set(botKey, token);
    return () => {
      if (activeHandlers.get(botKey) === token) activeHandlers.delete(botKey);
    };
  }

  /** Standalone steer callback registration (for runners that don't use createActorRunner). */
  function registerSteerHandler(botKey, fn) {
    const cur = activeHandlers.get(botKey);
    if (cur) {
      const prev = cur.onSteer;
      cur.onSteer = fn;
      return () => {
        if (activeHandlers.get(botKey) === cur) cur.onSteer = prev;
      };
    }
    const token = { jobId: null, generation: null, onSteer: fn, onCancel: null, pid: process.pid };
    activeHandlers.set(botKey, token);
    return () => {
      if (activeHandlers.get(botKey) === token) activeHandlers.delete(botKey);
    };
  }

  api = {
    enqueue,
    claimNext,
    heartbeat,
    complete,
    fail,
    recoverStaleJobs,
    getJob,
    listJobs,
    setActiveHandlers,
    registerSteerHandler,
    isTerminalStatus: isTerminalJobStatus,
    leaseMs: lease,
    /** Convenience: bind an actor runner to this queue. */
    createActorRunner(opts = {}) {
      return createActorRunner({ queue: api, ...opts });
    },
  };
  return api;
}

// ============================================================================
// 3. Per-Bot Single-Thread Serial Actor Runner
// ============================================================================

export function createActorRunner({
  queue = null,
  store = null,
  botKey,
  handler,
  onSteer = null,
  onCancel = null,
  ownerPid = process.pid,
  autoHeartbeat = true,
} = {}) {
  if (!queue && store) queue = createBotActorQueue({ store });
  if (!queue || typeof queue.enqueue !== "function" || typeof queue.claimNext !== "function") {
    throw new W9Error("INVALID_QUEUE", "createActorRunner requires a queue from createBotActorQueue() (or a store)", 400);
  }
  if (!botKey || typeof botKey !== "string") {
    throw new W9Error("INVALID_BOT_KEY", "botKey is required", 400);
  }
  if (typeof handler !== "function") {
    throw new W9Error("INVALID_HANDLER", "handler must be a function", 400);
  }
  const leaseMs = toInt(queue.leaseMs, 30_000);

  /** jobId -> Array<(job) => void> */
  const waiters = new Map();
  /** jobId -> per-submit onSteer override */
  const jobSteerCallbacks = new Map();
  let pumpPromise = null;
  let stopMode = null; // null | "afterCurrent" | "drain"

  function addWaiter(jobId) {
    return new Promise((resolve) => {
      let list = waiters.get(jobId);
      if (!list) {
        list = [];
        waiters.set(jobId, list);
      }
      list.push(resolve);
    });
  }

  function resolveWaiters(jobId, job) {
    const list = waiters.get(jobId);
    if (!list) return;
    waiters.delete(jobId);
    jobSteerCallbacks.delete(jobId);
    for (const resolve of list) resolve(job);
  }

  function resolveOrphanWaiters() {
    for (const jobId of [...waiters.keys()]) {
      resolveWaiters(jobId, queue.getJob(jobId));
    }
  }

  async function runJob(job) {
    const controller = new AbortController();
    const perJobSteer = jobSteerCallbacks.get(job.jobId) || null;
    const steerFn = (steerPayload, extra = {}) => {
      const ctx = { job, jobId: job.jobId, targetJobId: job.jobId, signal: controller.signal, ...extra };
      let out;
      if (typeof perJobSteer === "function") out = perJobSteer(steerPayload, ctx);
      if (typeof onSteer === "function") {
        const o = onSteer(steerPayload, ctx);
        if (out === undefined) out = o;
      }
      return out;
    };
    const cancelFn = (reason, extra = {}) => {
      try {
        controller.abort(reason ?? "canceled");
      } catch {
        // ignore
      }
      if (typeof onCancel === "function") {
        try {
          onCancel(reason ?? "canceled", { job, jobId: job.jobId, signal: controller.signal, ...extra });
        } catch {
          // ignore
        }
      }
    };

    const unregister = queue.setActiveHandlers(botKey, {
      jobId: job.jobId,
      generation: job.generation,
      onSteer: steerFn,
      onCancel: cancelFn,
      pid: ownerPid,
    });

    let hbTimer = null;
    if (autoHeartbeat) {
      const interval = Math.max(25, Math.floor(leaseMs / 3));
      hbTimer = setInterval(() => {
        try {
          queue.heartbeat(job.jobId, job.generation);
        } catch (err) {
          if (err && err.code === "CLAIM_LOST") {
            try {
              controller.abort("CLAIM_LOST");
            } catch {
              // ignore
            }
          }
        }
      }, interval);
      if (typeof hbTimer.unref === "function") hbTimer.unref();
    }

    const ctx = {
      job,
      jobId: job.jobId,
      botKey,
      attempt: job.attempts,
      signal: controller.signal,
      heartbeat: () => queue.heartbeat(job.jobId, job.generation),
      steer: (p, extra) => steerFn(p, extra),
    };

    let thrown = null;
    let result;
    let finalJob = null;
    let requeued = false;
    try {
      result = await handler(job.payload, ctx);
    } catch (err) {
      thrown = err;
    } finally {
      if (hbTimer) clearInterval(hbTimer);
      unregister();
    }

    const aborted = controller.signal.aborted || (thrown && thrown.name === "AbortError");
    if (aborted) {
      finalJob = queue.getJob(job.jobId);
      if (finalJob && finalJob.status === "running") {
        // Aborted without an explicit DB cancel (e.g. lease lost): settle defensively.
        try {
          const r = queue.fail(job.jobId, job.generation, thrown?.message || String(controller.signal.reason || "aborted"));
          finalJob = r.job;
          requeued = r.requeued;
        } catch {
          finalJob = queue.getJob(job.jobId) || finalJob;
        }
      }
    } else if (thrown) {
      try {
        const r = queue.fail(job.jobId, job.generation, thrown?.message || String(thrown));
        finalJob = r.job;
        requeued = r.requeued;
      } catch (err) {
        if (err && err.code === "CLAIM_LOST") finalJob = queue.getJob(job.jobId) || job;
        else throw err;
      }
    } else {
      try {
        finalJob = queue.complete(job.jobId, job.generation, result === undefined ? null : result);
      } catch (err) {
        if (err && err.code === "CLAIM_LOST") finalJob = queue.getJob(job.jobId) || job;
        else throw err;
      }
    }

    if (!requeued) resolveWaiters(job.jobId, finalJob);
    return { job: finalJob, requeued };
  }

  function kick() {
    if (pumpPromise) return pumpPromise;
    let settled = false;
    let p;
    p = (async () => {
      try {
        while (true) {
          if (stopMode === "afterCurrent") break;
          const job = queue.claimNext(botKey, { ownerPid });
          if (!job) break;
          try {
            await runJob(job);
          } catch {
            resolveWaiters(job.jobId, queue.getJob(job.jobId) || job);
          }
        }
      } finally {
        settled = true;
        if (pumpPromise === p) pumpPromise = null;
      }
    })();
    if (!settled) pumpPromise = p;
    return p;
  }

  function submit({
    kind = "chat",
    payload = {},
    mode = "enqueue",
    idempotencyKey = null,
    singleflightKey = null,
    maxAttempts = 3,
    onSteer: perJobOnSteer = null,
  } = {}) {
    const res = queue.enqueue({ botKey, kind, payload, mode, idempotencyKey, singleflightKey, maxAttempts });
    if (mode === "cancel") return Promise.resolve(res);
    const job = res.job;
    if (!job) return Promise.resolve(res);
    if (isTerminalJobStatus(job.status)) return Promise.resolve(job);
    // Deduplicated onto a job actively owned by another process: cannot await its completion here.
    if (res.deduplicated && job.status === "running" && job.ownerPid !== ownerPid) {
      return Promise.resolve(job);
    }
    if (typeof perJobOnSteer === "function") jobSteerCallbacks.set(job.jobId, perJobOnSteer);
    const p = addWaiter(job.jobId);
    kick();
    return p;
  }

  async function stop({ drain = true } = {}) {
    stopMode = drain ? "drain" : "afterCurrent";
    try {
      if (pumpPromise) {
        await pumpPromise;
      }
      if (drain) {
        // Drain anything already queued for this bot (unless a new stop arrived).
        if (stopMode === "drain") await kick();
      }
    } finally {
      stopMode = null;
      resolveOrphanWaiters();
    }
  }

  function isBusy() {
    return pumpPromise != null;
  }

  return {
    botKey,
    submit,
    stop,
    isBusy,
    /** Await the current pump (if running); resolves when idle. */
    whenIdle() {
      return pumpPromise || Promise.resolve();
    },
  };
}

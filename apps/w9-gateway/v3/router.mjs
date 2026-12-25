/**
 * W9Bots v3 — Unified HTTP/SSE Router (Wave B / W-B2)
 *
 * Wires every v3 subsystem behind a single `handleRequest(req, res, urlObj)`
 * dispatcher that mounts under:
 *   - /api/v3/*
 *   - /.well-known/agent-card.json
 *   - /a2a/*
 *
 * Any other path returns `false` without touching the response so the host
 * `server.mjs` can continue serving the legacy v2 routes unchanged.
 *
 * Clean-room implementation using Node.js built-ins only.
 */

import { W9Error, W9_V3_VERSION, PRINCIPAL_ROLES, scrubSecrets, randomId } from "./contracts.mjs";
import { openV3Database } from "./db.mjs";
import { createSecurityManager } from "./security.mjs";
import { createChunkedStreamManager, createBotActorQueue } from "./streamsAndActor.mjs";
import {
  createWakeQueue,
  createBudgetController,
  createActiveRunWatchdog,
  createRoutineScheduler,
} from "./wakeAndBudget.mjs";
import {
  createLineageTracker,
  createApprovalManager,
  createRunCheckpointer,
} from "./approvalsAndLineage.mjs";
import {
  createBotLoopGuard,
  createGroupRoomManager,
  createDeliveryLedger,
} from "./groupRoomsAndLoopGuard.mjs";
import { createTaskGraphEngine, createFileReservationManager } from "./taskGraphAndBoard.mjs";
import { createMemoryEngine } from "./memoryDream.mjs";
import {
  createFederationRegistry,
  createA2aTaskEngine,
  createAdapterRegistry,
  createChannelRouter,
} from "./federationAndAdapters.mjs";

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const APPROVAL_STREAM_HEARTBEAT_MS = 15_000;
const VALID_PRINCIPAL_ROLES = new Set(Object.values(PRINCIPAL_ROLES));
const VALID_BOT_STATUSES = new Set(["pending_approval", "ready", "paused_budget", "paused", "terminated"]);
const VALID_SIGNAL_COVERAGE = new Set(["none", "partial", "complete"]);
const HUMAN_ROLES = new Set(["human", "operator", "admin", "operator-ui"]);
const MEMORY_PROPOSAL_STATUSES = new Set(["pending", "accepted", "rejected", "merged"]);

/**
 * Key names whose values must never leave the gateway in plaintext.
 * Matches camelCase / snake_case variants (lower-cased before testing).
 */
const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|passphrase|privatekey|apikey|authorization|cookie|credentials?|ticket|encryptkey|encodingaeskey|signingkey)$/i;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(obj, ...keys) {
  if (!isPlainObject(obj)) return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined) return obj[key];
  }
  return undefined;
}

function toInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toBool(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}

function parseJsonSafe(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v === null || v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Deep-redact sensitive keys and scrub credential-like substrings.
 * `ancestors` tracks only the current path so shared (DAG) references are
 * rendered normally while true reference cycles degrade to "[Circular]".
 */
function redactValue(value, ancestors = new WeakSet()) {
  if (typeof value === "string") return scrubSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return "[Circular]";
  ancestors.add(value);
  try {
    if (typeof value.toJSON === "function") {
      try {
        return redactValue(value.toJSON(), ancestors);
      } catch {
        return "[UNSERIALIZABLE]";
      }
    }
    if (Array.isArray(value)) return value.map((item) => redactValue(item, ancestors));
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined) continue;
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactValue(val, ancestors);
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/** Strip every credential value while listing which keys were present. */
function maskCredentials(credentials) {
  const masked = {};
  const keys = [];
  if (isPlainObject(credentials)) {
    for (const key of Object.keys(credentials)) {
      keys.push(key);
      masked[key] = "[REDACTED]";
    }
  }
  return { masked, keys };
}

function mapError(err) {
  if (err instanceof W9Error) {
    const status =
      Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 400;
    const body = { error: err.message || err.code || "error", code: err.code || "ERROR" };
    if (err.details !== undefined) body.details = err.details;
    return { status, body };
  }
  const message = String(err?.message ?? "internal error");
  const explicitCode =
    typeof err?.code === "string" && /^[A-Z][A-Z0-9_]*$/.test(err.code) ? err.code : null;

  if (explicitCode === "MEMORY_VERSION_CONFLICT" || message === "MEMORY_VERSION_CONFLICT") {
    return { status: 409, body: { error: "room memory version conflict", code: "MEMORY_VERSION_CONFLICT" } };
  }
  if (explicitCode === "MEMORY_TOO_LARGE" || message === "MEMORY_TOO_LARGE") {
    return { status: 413, body: { error: "room memory exceeds the size limit", code: "MEMORY_TOO_LARGE" } };
  }
  if (message === "ROOM_NOT_FOUND") {
    return { status: 404, body: { error: "room not found", code: "ROOM_NOT_FOUND" } };
  }
  if (message === "MEMBER_NOT_FOUND") {
    return { status: 404, body: { error: "member not found", code: "MEMBER_NOT_FOUND" } };
  }
  if (err instanceof TypeError || err instanceof RangeError) {
    return { status: 400, body: { error: message, code: "INVALID_ARGUMENT" } };
  }
  if (explicitCode) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 400;
    return { status, body: { error: message, code: explicitCode } };
  }
  return { status: 500, body: { error: "internal server error", code: "INTERNAL_ERROR" } };
}

async function readJsonBody(req, limitBytes = MAX_JSON_BODY_BYTES) {
  const method = String(req?.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return {};
  if (!req || typeof req[Symbol.asyncIterator] !== "function") return {};
  const chunks = [];
  let size = 0;
  let exceeded = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limitBytes) {
      // Keep draining (without buffering) so the client receives the 413
      // response instead of a socket reset mid-upload.
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) chunks.push(buf);
  }
  if (exceeded) {
    throw new W9Error("PAYLOAD_TOO_LARGE", "request body exceeds the allowed size", 413);
  }
  if (size === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new W9Error("INVALID_JSON", "request body must be valid JSON", 400);
  }
  return parsed === null || parsed === undefined ? {} : parsed;
}

function requestClientIp(req) {
  const addr = req?.socket?.remoteAddress || req?.connection?.remoteAddress || "";
  return String(addr || "");
}

/** Convert "POST /api/v3/rooms/:roomId/messages" into a matcher. */
function makeRoute(method, pattern, handler, paramNames = null) {
  let regex;
  let names = paramNames;
  if (pattern instanceof RegExp) {
    regex = pattern;
    names = names || [];
  } else {
    const collected = [];
    const source = String(pattern)
      .split("/")
      .map((segment) => {
        if (segment.startsWith(":")) {
          collected.push(segment.slice(1));
          return "([^/]+)";
        }
        return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    regex = new RegExp(`^${source}$`);
    names = collected;
  }
  return { method: String(method).toUpperCase(), regex, names, handler };
}

// ---------------------------------------------------------------------------
// Runtime factory
// ---------------------------------------------------------------------------

/**
 * Create the unified v3 runtime.
 *
 * @param {object} [options]
 * @param {string} [options.dbPath=":memory:"]
 * @param {string|Buffer} [options.signingSecret]
 * @param {string|Buffer} [options.masterSecret]
 * @param {string[]} [options.allowedOrigins]
 * @param {"permissive"|"enforce"} [options.authMode="permissive"]
 * @param {string} [options.localHostName]
 * @param {string} [options.localFingerprint]
 * @param {object|Function|null} [options.syncAndPerf] Optional incremental-sync/metrics hooks.
 *   Either an object `{ messageStore, metrics, agentPool, ... }` or a factory
 *   `(runtime) => hooks` called after the store is opened. When provided, the router
 *   mounts `GET /api/v3/bots/:botKey/messages/delta` and `GET /api/v3/metrics`.
 * @param {() => number} [options.now]
 */
export function createV3Runtime({
  dbPath = ":memory:",
  signingSecret,
  masterSecret,
  allowedOrigins = [],
  authMode = "permissive",
  localHostName = "w9-gateway",
  localFingerprint = "local",
  syncAndPerf = null,
  now = () => Date.now(),
} = {}) {
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const effectiveAuthMode = authMode === "enforce" ? "enforce" : "permissive";
  const startedAtMs = Number(now()) || 0;

  // ---- Database & subsystems ------------------------------------------------
  const store = openV3Database(dbPath);
  const security = createSecurityManager({
    store,
    signingSecret,
    allowedOrigins,
    authMode: effectiveAuthMode,
    now,
  });
  const streams = createChunkedStreamManager({ store, now });
  const actorQueue = createBotActorQueue({ store, now });
  const wakeQueue = createWakeQueue({ store, now });
  const budget = createBudgetController({ store, now });
  const watchdog = createActiveRunWatchdog({ store, now });
  const routines = createRoutineScheduler({ store, wakeQueue, now });
  const lineage = createLineageTracker({ store, now });
  const approvals = createApprovalManager({ store, lineageTracker: lineage, now });
  const checkpointer = createRunCheckpointer({ store, now });
  const loopGuard = createBotLoopGuard({ store, now });
  const groupRooms = createGroupRoomManager({ store, loopGuard, now });
  const deliveryLedger = createDeliveryLedger({ store, now });
  const taskGraph = createTaskGraphEngine({ store, now });
  const fileReservations = createFileReservationManager({ store, now });
  const memory = createMemoryEngine({ store, now });
  const federation = createFederationRegistry({
    store,
    localHostName,
    localFingerprint,
    signingSecret: signingSecret ?? null,
    now,
  });
  const a2a = createA2aTaskEngine({ store, now });
  const adapters = createAdapterRegistry();
  const channelRouter = createChannelRouter({ store, now });

  // ---- Optional incremental sync / perf hook (never a hard dependency) -----
  const runtime = {
    store,
    security,
    streams,
    actorQueue,
    wakeQueue,
    budget,
    watchdog,
    routines,
    lineage,
    approvals,
    checkpointer,
    loopGuard,
    groupRooms,
    deliveryLedger,
    taskGraph,
    fileReservations,
    memory,
    federation,
    a2a,
    adapters,
    channelRouter,
    handleRequest,
    close,
  };

  let syncHooks = null;
  if (typeof syncAndPerf === "function") {
    try {
      syncHooks = syncAndPerf(runtime) ?? null;
    } catch {
      syncHooks = null;
    }
  } else if (syncAndPerf && typeof syncAndPerf === "object") {
    syncHooks = syncAndPerf;
  }
  const deltaStore =
    syncHooks && typeof syncHooks.getDelta === "function"
      ? syncHooks
      : (syncHooks?.messageStore?.getDelta ? syncHooks.messageStore : null) ||
        (syncHooks?.incrementalMessageStore?.getDelta ? syncHooks.incrementalMessageStore : null) ||
        (syncHooks?.messages?.getDelta ? syncHooks.messages : null) ||
        (syncHooks?.store?.getDelta ? syncHooks.store : null) ||
        null;

  function collectMetrics() {
    if (!syncHooks || typeof syncHooks !== "object") return {};
    const out = {};
    const candidates = {
      agentPool: syncHooks.agentPool ?? syncHooks.keepAlivePool ?? syncHooks.pool ?? null,
      metrics: syncHooks.metrics ?? syncHooks.metricsRegistry ?? syncHooks.registry ?? null,
      sync: syncHooks,
    };
    for (const [name, cand] of Object.entries(candidates)) {
      if (!cand || typeof cand !== "object") continue;
      try {
        if (typeof cand.getStats === "function") out[name] = cand.getStats();
        else if (typeof cand.snapshot === "function") out[name] = cand.snapshot();
        else if (typeof cand.getMetrics === "function") out[name] = cand.getMetrics();
      } catch {
        // Metrics must never break the endpoint.
      }
    }
    if (typeof syncHooks.getMetrics === "function") {
      try {
        out.custom = syncHooks.getMetrics();
      } catch {
        // ignore
      }
    }
    return out;
  }

  // ---- SSE client registry (for clean shutdown) -----------------------------
  const sseClients = new Set();

  function trackSseClient(client) {
    sseClients.add(client);
    return () => sseClients.delete(client);
  }

  // ---- Response helpers -----------------------------------------------------

  function sendJson(res, status, data, { raw = false, headers = {} } = {}) {
    if (!res || res.writableEnded || res.destroyed) return;
    let payload;
    try {
      payload = data === undefined ? null : raw ? data : redactValue(data);
      const body = JSON.stringify(payload);
      const byteLength = Buffer.byteLength(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": String(byteLength),
        ...headers,
      });
      res.end(body);
    } catch {
      if (!res.writableEnded) {
        try {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "response serialization failed", code: "INTERNAL_ERROR" }));
        } catch {
          // ignore
        }
      }
    }
  }

  function sendError(res, status, code, message, details, extraHeaders = {}) {
    const body = { error: message || code || "error", code: code || "ERROR" };
    if (details !== undefined) body.details = details;
    sendJson(res, status, body, { headers: extraHeaders });
  }

  // ---- DB row mappers -------------------------------------------------------

  function mapBotRow(row) {
    if (!row) return null;
    return {
      botId: row.bot_id,
      name: row.name,
      role: row.role,
      reportsTo: row.reports_to ?? null,
      adapterType: row.adapter_type,
      adapterConfig: parseJsonSafe(row.adapter_config_json, {}),
      status: row.status,
      maxConcurrentRuns: row.max_concurrent_runs,
      dailyBudgetCents: row.daily_budget_cents,
      monthlyBudgetCents: row.monthly_budget_cents,
      signalCoverage: row.signal_coverage,
      createdAtMs: row.created_at_ms,
      updatedAtMs: row.updated_at_ms,
    };
  }

  function listBots() {
    return store.db
      .prepare("SELECT * FROM v3_bots ORDER BY created_at_ms ASC, bot_id ASC")
      .all()
      .map(mapBotRow);
  }

  function getBot(botId) {
    const row = store.db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(String(botId));
    return mapBotRow(row);
  }

  function mapRoomMessageRow(row) {
    if (!row) return null;
    return {
      roomId: row.room_id,
      seq: row.seq,
      messageId: row.message_id,
      senderType: row.sender_type,
      senderMemberId: row.sender_member_id ?? null,
      senderName: row.sender_name,
      content: row.content,
      mentionedMemberIds: parseJsonSafe(row.mentioned_member_ids_json, []),
      visibleToMemberIds:
        row.visible_to_member_ids_json == null
          ? null
          : parseJsonSafe(row.visible_to_member_ids_json, []),
      replyToSeq: row.reply_to_seq ?? null,
      hopCount: row.hop_count,
      humanEpoch: row.human_epoch,
      notifyOnly: Boolean(row.is_notify_only),
      metadata: parseJsonSafe(row.metadata_json, {}),
      createdAtMs: row.created_at_ms,
    };
  }

  function mapRoomMemberRow(row) {
    if (!row) return null;
    return {
      ...row,
      roomId: row.room_id,
      memberId: row.member_id,
      hostId: row.host_id,
      threadId: row.thread_id,
      botId: row.bot_id,
      displayName: row.display_name,
      handle: row.handle,
      roleSnapshot: row.role_snapshot,
      powerLevel: row.power_level,
      status: row.status,
      lastDeliveredSeq: row.last_delivered_seq,
    };
  }

  function listRoomMembers(roomId) {
    try {
      return store.db
        .prepare(
          "SELECT * FROM group_room_members WHERE room_id = ? AND status = 'active' ORDER BY joined_at_seq ASC, member_id ASC",
        )
        .all(String(roomId))
        .map(mapRoomMemberRow);
    } catch {
      return [];
    }
  }

  function withRoomAliases(room) {
    if (!room) return room;
    const roomId = room.roomId ?? room.room_id ?? null;
    const members = Array.isArray(room.members)
      ? room.members
      : roomId
        ? listRoomMembers(roomId)
        : [];
    return {
      ...room,
      members,
      relayPauseReason: room.relayPauseReason ?? room.relay_pause_reason ?? null,
    };
  }

  function countRows(sql) {    try {
      return Number(store.db.prepare(sql).get()?.c ?? 0);
    } catch {
      return 0;
    }
  }

  function collectCounts() {
    return {
      bots: countRows("SELECT COUNT(*) AS c FROM v3_bots"),
      streams: countRows("SELECT COUNT(*) AS c FROM bot_streams"),
      activeStreams: countRows("SELECT COUNT(*) AS c FROM bot_active_streams"),
      actorJobs: countRows("SELECT COUNT(*) AS c FROM bot_jobs"),
      wakeups: countRows("SELECT COUNT(*) AS c FROM wakeup_requests"),
      runs: countRows("SELECT COUNT(*) AS c FROM bot_runs"),
      routines: countRows("SELECT COUNT(*) AS c FROM v3_routines"),
      approvals: countRows("SELECT COUNT(*) AS c FROM approvals"),
      approvalsPending: countRows("SELECT COUNT(*) AS c FROM approvals WHERE status = 'pending'"),
      lineage: countRows("SELECT COUNT(*) AS c FROM execution_lineage"),
      checkpoints: countRows("SELECT COUNT(*) AS c FROM run_checkpoints"),
      rooms: countRows("SELECT COUNT(*) AS c FROM group_rooms"),
      roomMessages: countRows("SELECT COUNT(*) AS c FROM group_room_messages"),
      tasks: countRows("SELECT COUNT(*) AS c FROM v3_tasks"),
      reservations: countRows("SELECT COUNT(*) AS c FROM file_reservations"),
      memoryFacts: countRows("SELECT COUNT(*) AS c FROM memory_facts"),
      memoryProposals: countRows("SELECT COUNT(*) AS c FROM memory_proposals"),
      memoryProposalsPending: countRows(
        "SELECT COUNT(*) AS c FROM memory_proposals WHERE status = 'pending'",
      ),
      a2aTasks: countRows("SELECT COUNT(*) AS c FROM a2a_tasks"),
      peers: countRows("SELECT COUNT(*) AS c FROM peer_links"),
      channelInstances: countRows("SELECT COUNT(*) AS c FROM channel_instances"),
      deliveryObligations: countRows("SELECT COUNT(*) AS c FROM delivery_obligations"),
    };
  }

  // ---- Auth helpers ---------------------------------------------------------

  function extractAuthBotKey(method, pathname, url, body) {
    let m = pathname.match(/^\/api\/v3\/actor\/([^/]+)\/jobs(?:\/[^/]*)?$/);
    if (m) return safeDecode(m[1]);
    m = pathname.match(/^\/api\/v3\/bots\/([^/]+)(?:\/|$)/);
    if (m) return safeDecode(m[1]);
    m = pathname.match(/^\/api\/v3\/budget\/([^/]+)(?:\/raise)?$/);
    if (m) return safeDecode(m[1]);
    const queryBotKey = url.searchParams.get("botKey");
    if (queryBotKey) return queryBotKey;
    if (method === "POST" && isPlainObject(body)) {
      if (
        pathname === "/api/v3/streams" ||
        pathname === "/api/v3/wakeups" ||
        pathname === "/api/v3/approvals"
      ) {
        const v = pick(body, "botKey", "botId", "bot_key", "bot_id");
        if (typeof v === "string" && v) return v;
      }
    }
    return undefined;
  }

  function resolveActorIdentity(principal, body, { fallbackRole = "operator-ui", fallbackId = "local-operator" } = {}) {
    if (principal && principal.authenticated === true && principal.role && principal.role !== "anonymous") {
      const id =
        (principal.label && String(principal.label).trim()) ||
        principal.deviceId ||
        principal.role;
      return { resolvedBy: String(id), resolvedRole: String(principal.role) };
    }
    const resolvedRole =
      pick(body, "resolvedRole", "resolved_role", "actorRole", "actor_role") ?? fallbackRole;
    const resolvedBy =
      pick(body, "resolvedBy", "resolved_by", "actorId", "actor_id") ?? fallbackId;
    return { resolvedBy: String(resolvedBy || fallbackId), resolvedRole: String(resolvedRole || fallbackRole) };
  }

  // ==========================================================================
  // Route handlers
  // ==========================================================================

  // ---- 1. Auth & Security ---------------------------------------------------

  async function handlePairCode(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const role = String(pick(body, "role") ?? PRINCIPAL_ROLES.OPERATOR_UI);
    if (!VALID_PRINCIPAL_ROLES.has(role)) {
      throw new W9Error("INVALID_ROLE", `unsupported principal role: ${role}`, 400);
    }
    const rawBots = pick(body, "allowedBots", "allowed_bots") ?? ["*"];
    if (!Array.isArray(rawBots) || rawBots.some((b) => typeof b !== "string")) {
      throw new W9Error("INVALID_ARGUMENT", "allowedBots must be an array of strings", 400);
    }
    const label = String(pick(body, "label") ?? "");
    const ttlMs = toInt(pick(body, "ttlMs", "ttl_ms"), 300_000);
    const minted = security.mintPairingCode({ role, label, allowedBots: rawBots, ttlMs });
    sendJson(ctx.res, 201, minted, { raw: true });
  }

  async function handlePair(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const code = pick(body, "code", "pairingCode", "pairing_code");
    if (typeof code !== "string" || !code) {
      throw new W9Error("INVALID_ARGUMENT", "code is required", 400);
    }
    const result = security.exchangePairingCode(code, { clientIp: ctx.clientIp });
    if (!result.ok) {
      const status = Number.isInteger(result.status) ? result.status : 401;
      const headers = {};
      if (result.retryAfterMs) headers["Retry-After"] = String(Math.ceil(result.retryAfterMs / 1000));
      sendError(ctx.res, status, result.code || "PAIRING_INVALID", "pairing failed", undefined, headers);
      return;
    }
    const { ok: _ok, ...issued } = result;
    sendJson(ctx.res, 200, issued, { raw: true });
  }

  async function handleSseTicket(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const ttlMs = toInt(pick(body, "ttlMs", "ttl_ms"), 60_000);
    const principal = ctx.principal && ctx.principal.authenticated
      ? ctx.principal
      : { role: "anonymous", allowedBots: [], authenticated: false };
    const issued = security.issueSseTicket(principal, { clientIp: ctx.clientIp, ttlMs });
    sendJson(ctx.res, 201, issued, { raw: true });
  }

  async function handleRevoke(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    if (toBool(pick(body, "all"), false)) {
      sendJson(ctx.res, 200, security.revokeAllDevices());
      return;
    }
    const deviceId = pick(body, "deviceId", "device_id");
    if (typeof deviceId !== "string" || !deviceId.trim()) {
      throw new W9Error("INVALID_ARGUMENT", "deviceId is required (or pass all: true)", 400);
    }
    sendJson(ctx.res, 200, security.revokeDevice(deviceId.trim()));
  }

  // ---- 2. Resumable Streams & Actor ----------------------------------------

  async function handleCreateStream(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const streamId = String(pick(body, "streamId", "stream_id") ?? randomId("str", 10));
    const botKey = pick(body, "botKey", "bot_key");
    const sessionId = pick(body, "sessionId", "session_id") ?? "default";
    const metadata = pick(body, "metadata") ?? {};
    if (!isPlainObject(metadata)) throw new W9Error("INVALID_ARGUMENT", "metadata must be an object", 400);
    const stream = streams.createStream({ streamId, botKey, sessionId, metadata });
    sendJson(ctx.res, 201, { stream });
  }

  async function handleActiveStream(ctx) {
    const botKey = ctx.url.searchParams.get("botKey") || ctx.url.searchParams.get("bot_key");
    if (!botKey) throw new W9Error("INVALID_ARGUMENT", "botKey is required", 400);
    const sessionId = ctx.url.searchParams.get("sessionId") || ctx.url.searchParams.get("session_id") || "default";
    const stream = streams.getActiveStream(botKey, sessionId);
    sendJson(ctx.res, 200, { stream: stream ?? null });
  }

  async function handleAppendStreamEvent(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : ctx.body ?? {};
    const frame = streams.appendEvent(ctx.params.streamId, body);
    sendJson(ctx.res, 201, { event: frame, seq: frame.seq });
  }

  async function handleCloseStream(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const state = pick(body, "state") ?? "completed";
    const errorMessage = pick(body, "errorMessage", "error_message") ?? null;
    const result = streams.closeStream(ctx.params.streamId, { state, errorMessage });
    sendJson(ctx.res, 200, result);
  }

  async function handleStreamEventsSse(ctx) {
    const { streamId } = ctx.params;
    const stream = streams.getStream(streamId);
    if (!stream) throw new W9Error("STREAM_NOT_FOUND", `stream not found: ${streamId}`, 404);
    // The stream manager writes SSE frames itself, so wrap res.write to run the
    // same sensitive-field redaction as every JSON response on each `data:` line.
    const originalWrite = ctx.res.write.bind(ctx.res);
    ctx.res.write = function redactingWrite(chunk, ...rest) {
      try {
        const text =
          typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : null;
        if (text && text.includes("data: ")) {
          const redacted = text.replace(/^data: (.*)$/m, (match, json) => {
            try {
              return `data: ${JSON.stringify(redactValue(JSON.parse(json)))}`;
            } catch {
              return match;
            }
          });
          return originalWrite(redacted, ...rest);
        }
      } catch {
        // fall through to the original chunk untouched
      }
      return originalWrite(chunk, ...rest);
    };
    const sub = streams.attachSseResponse(ctx.req, ctx.res, streamId, { heartbeatMs: 30_000 });
    if (sub) {
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
          sub.unsubscribe?.();
        } catch {
          // ignore
        }
        sseClients.delete(client);
      };
      const client = {
        res: ctx.res,
        close: () => {
          cleanup();
          try {
            if (!ctx.res.writableEnded) ctx.res.end();
          } catch {
            // ignore
          }
        },
      };
      trackSseClient(client);
      ctx.res.on("close", cleanup);
      ctx.res.on("error", cleanup);
    }
  }

  async function handleActorEnqueue(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const { botKey } = ctx.params;
    const result = actorQueue.enqueue({
      botKey,
      kind: pick(body, "kind") ?? "chat",
      payload: pick(body, "payload") ?? {},
      mode: pick(body, "mode") ?? "enqueue",
      idempotencyKey: pick(body, "idempotencyKey", "idempotency_key") ?? null,
      singleflightKey: pick(body, "singleflightKey", "singleflight_key") ?? null,
      maxAttempts: pick(body, "maxAttempts", "max_attempts") ?? 3,
    });
    sendJson(ctx.res, 201, result);
  }

  async function handleActorJobsList(ctx) {
    const status = ctx.url.searchParams.get("status") || null;
    const jobs = actorQueue.listJobs(ctx.params.botKey, { status });
    sendJson(ctx.res, 200, { botKey: ctx.params.botKey, jobs });
  }

  // ---- 3. Bots / Wakeups / Budget / Routines --------------------------------

  async function handleCreateBot(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const botId = String(pick(body, "botId", "bot_id") ?? "").trim();
    if (!botId) throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    const name = String(pick(body, "name") ?? "").trim();
    if (!name) throw new W9Error("INVALID_BOT_NAME", "name is required", 400);
    const role = String(pick(body, "role") ?? "").trim();
    const reportsToRaw = pick(body, "reportsTo", "reports_to");
    const reportsTo = reportsToRaw === undefined || reportsToRaw === null || reportsToRaw === "" ? null : String(reportsToRaw);
    const adapterType = String(pick(body, "adapterType", "adapter_type") ?? "t3_thread");
    const adapterConfig = pick(body, "adapterConfig", "adapter_config") ?? {};
    if (!isPlainObject(adapterConfig)) throw new W9Error("INVALID_ARGUMENT", "adapterConfig must be an object", 400);
    const status = String(pick(body, "status") ?? "ready");
    if (!VALID_BOT_STATUSES.has(status)) {
      throw new W9Error("INVALID_BOT_STATUS", `unsupported bot status: ${status}`, 400);
    }
    const maxConcurrentRuns = toInt(pick(body, "maxConcurrentRuns", "max_concurrent_runs"), 1);
    if (maxConcurrentRuns < 1) throw new W9Error("INVALID_ARGUMENT", "maxConcurrentRuns must be >= 1", 400);
    const dailyBudgetCents = toInt(pick(body, "dailyBudgetCents", "daily_budget_cents"), 0);
    const monthlyBudgetCents = toInt(pick(body, "monthlyBudgetCents", "monthly_budget_cents"), 0);
    if (dailyBudgetCents < 0 || monthlyBudgetCents < 0) {
      throw new W9Error("INVALID_BUDGET", "budget values must be non-negative", 400);
    }
    const signalCoverage = String(pick(body, "signalCoverage", "signal_coverage") ?? "partial");
    if (!VALID_SIGNAL_COVERAGE.has(signalCoverage)) {
      throw new W9Error("INVALID_SIGNAL_COVERAGE", `unsupported signalCoverage: ${signalCoverage}`, 400);
    }
    const created = store.withWriteTx((db) => {
      if (db.prepare("SELECT bot_id FROM v3_bots WHERE bot_id = ?").get(botId)) {
        throw new W9Error("BOT_EXISTS", `bot ${botId} already exists`, 409);
      }
      const ts = Number(now());
      db.prepare(
        `INSERT INTO v3_bots
           (bot_id, name, role, reports_to, adapter_type, adapter_config_json, status,
            max_concurrent_runs, daily_budget_cents, monthly_budget_cents, signal_coverage,
            created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        botId,
        name,
        role,
        reportsTo,
        adapterType,
        JSON.stringify(adapterConfig),
        status,
        maxConcurrentRuns,
        dailyBudgetCents,
        monthlyBudgetCents,
        signalCoverage,
        ts,
        ts,
      );
      return mapBotRow(db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(botId));
    });
    sendJson(ctx.res, 201, { bot: created });
  }

  async function handleListBots(ctx) {
    sendJson(ctx.res, 200, { bots: listBots() });
  }

  async function handleEnqueueWakeup(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const botId = pick(body, "botId", "bot_id");
    const result = wakeQueue.enqueueWakeup({
      botId,
      taskId: pick(body, "taskId", "task_id") ?? null,
      reason: pick(body, "reason") ?? "manual",
      payload: pick(body, "payload") ?? {},
      idempotencyKey: pick(body, "idempotencyKey", "idempotency_key") ?? null,
      allowCoalesce: toBool(pick(body, "allowCoalesce", "allow_coalesce"), true),
      isFollowUpComment: toBool(pick(body, "isFollowUpComment", "is_follow_up_comment"), false),
      parentRunId: pick(body, "parentRunId", "parent_run_id") ?? null,
    });
    sendJson(ctx.res, 201, result);
  }

  async function handleGetBudget(ctx) {
    sendJson(ctx.res, 200, budget.getBudgetStatus(ctx.params.botId));
  }

  async function handleRaiseBudget(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const args = {};
    const daily = pick(body, "dailyBudgetCents", "daily_budget_cents");
    const monthly = pick(body, "monthlyBudgetCents", "monthly_budget_cents");
    if (daily !== undefined) args.dailyBudgetCents = daily;
    if (monthly !== undefined) args.monthlyBudgetCents = monthly;
    sendJson(ctx.res, 200, budget.raiseBudgetAndResume(ctx.params.botId, args));
  }

  async function handleUpsertRoutine(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const args = {
      botId: pick(body, "botId", "bot_id"),
      title: pick(body, "title"),
      prompt: pick(body, "prompt"),
      scheduleKind: pick(body, "scheduleKind", "schedule_kind") ?? "interval",
      scheduleExpr: pick(body, "scheduleExpr", "schedule_expr"),
      concurrencyPolicy: pick(body, "concurrencyPolicy", "concurrency_policy") ?? "skip_if_active",
      enabled: toBool(pick(body, "enabled"), true),
    };
    const routineId = pick(body, "routineId", "routine_id");
    if (routineId !== undefined && routineId !== null) args.routineId = routineId;
    const nextRunAtMs = pick(body, "nextRunAtMs", "next_run_at_ms");
    if (nextRunAtMs !== undefined) args.nextRunAtMs = nextRunAtMs;
    sendJson(ctx.res, 201, { routine: routines.upsertRoutine(args) });
  }

  async function handleListRoutines(ctx) {
    const botId = ctx.url.searchParams.get("botId") || ctx.url.searchParams.get("bot_id") || null;
    const enabledOnly = toBool(ctx.url.searchParams.get("enabledOnly") ?? ctx.url.searchParams.get("enabled_only"), false);
    sendJson(ctx.res, 200, { routines: routines.listRoutines({ botId, enabledOnly }) });
  }

  async function handleTickRoutines(ctx) {
    const result = await routines.tickDueRoutines();
    sendJson(ctx.res, 200, result);
  }

  // ---- 4. Approvals & Lineage & Checkpointer --------------------------------

  async function handleCreateApproval(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const approval = approvals.createApproval({
      kind: pick(body, "kind"),
      botKey: pick(body, "botKey", "bot_key"),
      sourceSessionKey: pick(body, "sourceSessionKey", "source_session_key"),
      runId: pick(body, "runId", "run_id") ?? null,
      taskId: pick(body, "taskId", "task_id") ?? null,
      actionPayload: pick(body, "actionPayload", "action_payload") ?? {},
      presentation: pick(body, "presentation") ?? {},
      allowedDecisions: pick(body, "allowedDecisions", "allowed_decisions"),
      runtimeEpoch: pick(body, "runtimeEpoch", "runtime_epoch") ?? 1,
      ttlMs: pick(body, "ttlMs", "ttl_ms") ?? 600_000,
    });
    sendJson(ctx.res, 201, { approval, ...approval });
  }

  function approvalSessionKeyFromQuery(url) {
    const q = url.searchParams;
    return q.get("sessionKey") || q.get("session_key") || q.get("session") || null;
  }

  async function handlePendingApprovals(ctx) {
    const sessionKey = approvalSessionKeyFromQuery(ctx.url);
    if (!sessionKey) throw new W9Error("INVALID_ARGUMENT", "sessionKey is required", 400);
    const pending = approvals.listPendingForSession(sessionKey);
    sendJson(ctx.res, 200, { sessionKey, approvals: pending, count: pending.length });
  }

  /**
   * `GET /api/v3/approvals?status=pending&sessionKey=...` (frontend `listPendingApprovals`).
   * With a session key this is identical to `/api/v3/approvals/pending`; without one it
   * lists every unexpired approval matching the requested status (default: pending).
   */
  async function handleListApprovals(ctx) {
    const sessionKey = approvalSessionKeyFromQuery(ctx.url);
    if (sessionKey) {
      const pending = approvals.listPendingForSession(sessionKey);
      sendJson(ctx.res, 200, { sessionKey, approvals: pending, count: pending.length });
      return;
    }
    const statusRaw = ctx.url.searchParams.get("status");
    const status = statusRaw ? String(statusRaw).trim().toLowerCase() : "pending";
    if (status === "pending") {
      try {
        approvals.expireStaleApprovals();
      } catch {
        // Expiry sweep is best-effort; listing must still answer.
      }
      const nowMs = Number(now());
      const ids = store.db
        .prepare(
          "SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at_ms >= ? ORDER BY created_at_ms ASC, approval_id ASC",
        )
        .all(nowMs)
        .map((r) => r.approval_id);
      const list = [];
      for (const id of ids) {
        try {
          const approval = approvals.getApproval(id);
          if (approval) list.push(approval);
        } catch {
          // skip
        }
      }
      sendJson(ctx.res, 200, { sessionKey: null, status, approvals: list, count: list.length });
      return;
    }
    const ids = store.db
      .prepare(
        "SELECT approval_id FROM approvals WHERE status = ? ORDER BY created_at_ms ASC, approval_id ASC LIMIT 500",
      )
      .all(status)
      .map((r) => r.approval_id);
    const list = [];
    for (const id of ids) {
      try {
        const approval = approvals.getApproval(id);
        if (approval) list.push(approval);
      } catch {
        // skip
      }
    }
    sendJson(ctx.res, 200, { sessionKey: null, status, approvals: list, count: list.length });
  }

  async function handleDecideApproval(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const humanActor = isPlainObject(body.humanActor) ? body.humanActor : isPlainObject(body.human_actor) ? body.human_actor : null;
    const identityBody = humanActor
      ? {
          ...body,
          resolvedBy: pick(body, "resolvedBy", "resolved_by") ?? pick(humanActor, "id"),
          resolvedRole: pick(body, "resolvedRole", "resolved_role") ?? pick(humanActor, "role"),
        }
      : body;
    const { resolvedBy, resolvedRole } = resolveActorIdentity(ctx.principal, identityBody);
    const result = approvals.decideApproval({
      approvalId: ctx.params.id,
      decision: pick(body, "decision"),
      resolvedBy,
      resolvedRole,
      expectedRequestBinding: pick(body, "expectedRequestBinding", "expected_request_binding") ?? null,
      expectedRuntimeEpoch: pick(body, "expectedRuntimeEpoch", "expected_runtime_epoch", "expectedVersion", "expected_version") ?? null,
      terminalReason: pick(body, "terminalReason", "terminal_reason") ?? null,
    });
    const outcome = result?.outcome;
    if (outcome === "resolved") {
      sendJson(ctx.res, 200, result);
      return;
    }
    if (outcome === "already_resolved") {
      sendJson(ctx.res, 409, {
        error: "approval already resolved",
        code: "APPROVAL_ALREADY_RESOLVED",
        outcome,
        approval: result.approval,
      });
      return;
    }
    if (outcome === "expired") {
      sendJson(ctx.res, 410, {
        error: "approval expired",
        code: "APPROVAL_EXPIRED",
        outcome,
        approval: result.approval,
      });
      return;
    }
    sendJson(ctx.res, 409, {
      error: "approval conflict",
      code: "APPROVAL_CONFLICT",
      outcome: outcome || "conflict",
      reason: result?.reason ?? null,
      approval: result?.approval ?? null,
    });
  }

  async function handleConsumeApproval(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const identity = resolveActorIdentity(ctx.principal, body, { fallbackId: "local-operator" });
    const consumedBy =
      ctx.principal?.authenticated === true
        ? identity.resolvedBy
        : pick(body, "consumedBy", "consumed_by") ?? identity.resolvedBy;
    const expectedRequestBinding = pick(
      body,
      "expectedRequestBinding",
      "expected_request_binding",
      "requestBinding",
      "request_binding",
    );
    const result = approvals.consumeAllowOnce(ctx.params.id, { consumedBy, expectedRequestBinding });
    const outcome = result?.outcome;
    if (outcome === "consumed") {
      sendJson(ctx.res, 200, result);
      return;
    }
    sendJson(ctx.res, 409, {
      error: `allow-once consumption failed: ${outcome || "conflict"}`,
      code: `APPROVAL_${String(outcome || "conflict").toUpperCase()}`,
      outcome: outcome || "conflict",
      reason: result?.reason ?? null,
      approval: result?.approval ?? null,
    });
  }

  async function handleApprovalsStreamSse(ctx) {
    const sessionKey = ctx.url.searchParams.get("sessionKey") || ctx.url.searchParams.get("session_key");
    if (!sessionKey) throw new W9Error("INVALID_ARGUMENT", "sessionKey is required", 400);
    const res = ctx.res;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write(": connected\n\n");

    let closed = false;
    let unsubscribe = () => {};
    const timer = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        try {
          res.write(": heartbeat\n\n");
        } catch {
          // ignore
        }
      }
    }, APPROVAL_STREAM_HEARTBEAT_MS);
    if (typeof timer.unref === "function") timer.unref();

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try {
        unsubscribe();
      } catch {
        // ignore
      }
      sseClients.delete(client);
    };
    const client = {
      res,
      close: () => {
        close();
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // ignore
        }
      },
    };
    trackSseClient(client);
    if (typeof res.on === "function") {
      res.on("close", close);
      res.on("error", close);
    }
    if (typeof ctx.req.on === "function") ctx.req.on("aborted", close);

    unsubscribe = approvals.subscribeApprovals(sessionKey, (event) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        const payload = redactValue(event);
        const idPart = `${event.approvalId ?? "approval"}:${event.revision ?? 0}`;
        res.write(`id: ${idPart}\nevent: ${event.type || "session.approval"}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // A broken socket must never break other subscribers.
      }
    });
  }

  async function handleResumeCheckpoint(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const result = checkpointer.resumeRun({
      threadId: pick(body, "threadId", "thread_id"),
      checkpointNs: pick(body, "checkpointNs", "checkpoint_ns") ?? "",
      checkpointId: pick(body, "checkpointId", "checkpoint_id"),
      taskId: pick(body, "taskId", "task_id"),
      resumePayload: pick(body, "resumePayload", "resume_payload"),
    });
    sendJson(ctx.res, 200, result);
  }

  // ---- 5. Group Rooms & Loop Guard ------------------------------------------

  async function enqueueRoomWakeups(roomId, postResult, body) {
    if (toBool(pick(body, "autoWake", "auto_wake"), true) === false) return [];
    const targets = Array.isArray(postResult?.wakeTargets) ? postResult.wakeTargets : [];
    if (targets.length === 0) return [];
    const queued = [];
    for (const memberId of targets) {
      try {
        const member = store.db
          .prepare("SELECT bot_id FROM group_room_members WHERE room_id = ? AND member_id = ? AND status = 'active'")
          .get(roomId, memberId);
        if (!member?.bot_id) continue;
        const bot = store.db.prepare("SELECT bot_id FROM v3_bots WHERE bot_id = ?").get(member.bot_id);
        if (!bot) continue;
        const wake = wakeQueue.enqueueWakeup({
          botId: member.bot_id,
          reason: "room_mention",
          payload: {
            roomId,
            seq: postResult.seq,
            messageId: postResult.messageId,
            senderName: postResult.message?.senderName ?? body?.senderName ?? "",
            memberId,
          },
        });
        queued.push({
          botId: member.bot_id,
          memberId,
          decision: wake?.decision ?? null,
          wakeId: wake?.wakeup?.wake_id ?? null,
          runId: wake?.runId ?? null,
        });
      } catch {
        // Wake admission failure (budget, concurrency, invalid report chain) must not fail the post.
      }
    }
    return queued;
  }

  async function handleCreateRoom(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const roomId = String(pick(body, "roomId", "room_id") ?? randomId("room", 8));
    let room = groupRooms.createRoom({
      roomId,
      title: pick(body, "title") ?? roomId,
      leaderMemberId: pick(body, "leaderMemberId", "leader_member_id") ?? null,
      unmentionedPolicy: pick(body, "unmentionedPolicy", "unmentioned_policy") ?? "none",
      allowAgentMentions: toBool(pick(body, "allowAgentMentions", "allow_agent_mentions"), true),
      maxAgentHops: pick(body, "maxAgentHops", "max_agent_hops") ?? 4,
    });
    const initialMemoryMd = pick(body, "memoryMd", "memory_md");
    if (typeof initialMemoryMd === "string" && initialMemoryMd.length > 0) {
      try {
        room = groupRooms.updateRoomMemory(roomId, {
          expectedVersion: room.memoryVersion ?? room.memory_version ?? 1,
          memoryMd: initialMemoryMd,
        });
      } catch {
        // Keep the freshly created room even if initial memory could not be applied.
      }
    }
    room = withRoomAliases(room);
    sendJson(ctx.res, 201, { room, ...room });
  }

  async function handleListRooms(ctx) {
    sendJson(ctx.res, 200, { rooms: groupRooms.listRooms().map(withRoomAliases) });
  }

  async function handleGetRoom(ctx) {
    const room = withRoomAliases(groupRooms.getRoom(ctx.params.roomId));
    if (!room) throw new W9Error("ROOM_NOT_FOUND", `room not found: ${ctx.params.roomId}`, 404);
    sendJson(ctx.res, 200, { room, ...room });
  }

  async function handleAddRoomMember(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const member = groupRooms.addMember(ctx.params.roomId, {
      memberId: pick(body, "memberId", "member_id"),
      threadId: pick(body, "threadId", "thread_id"),
      botId: pick(body, "botId", "bot_id"),
      displayName: pick(body, "displayName", "display_name"),
      handle: pick(body, "handle"),
      hostId: pick(body, "hostId", "host_id"),
      roleSnapshot: pick(body, "roleSnapshot", "role_snapshot"),
      powerLevel: pick(body, "powerLevel", "power_level"),
    });
    sendJson(ctx.res, 201, { member, ...member });
  }

  async function handleRemoveRoomMember(ctx) {
    const { roomId, memberId } = ctx.params;
    const existing = store.db
      .prepare("SELECT status FROM group_room_members WHERE room_id = ? AND member_id = ?")
      .get(roomId, memberId);
    if (!existing || existing.status !== "active") {
      throw new W9Error("MEMBER_NOT_FOUND", `member not found: ${memberId}`, 404);
    }
    const removed = groupRooms.removeMember(roomId, memberId);
    if (!removed) throw new W9Error("MEMBER_NOT_FOUND", `member not found: ${memberId}`, 404);
    sendJson(ctx.res, 200, { removed: true, roomId, memberId });
  }

  async function handlePostRoomMessage(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const input = {
      senderType: pick(body, "senderType", "sender_type"),
      senderMemberId: pick(body, "senderMemberId", "sender_member_id") ?? null,
      senderName: pick(body, "senderName", "sender_name") ?? "",
      content: pick(body, "content", "text") ?? "",
      replyToSeq: pick(body, "replyToSeq", "reply_to_seq") ?? null,
      hopCount: pick(body, "hopCount", "hop_count") ?? 0,
      humanEpoch: pick(body, "humanEpoch", "human_epoch") ?? null,
      visibleToMemberIds: pick(body, "visibleToMemberIds", "visible_to_member_ids") ?? null,
      metadata: pick(body, "metadata") ?? {},
      isReplyToBot: pick(body, "isReplyToBot", "is_reply_to_bot"),
      expectReply: pick(body, "expectReply", "expect_reply"),
      chainId: pick(body, "chainId", "chain_id"),
      scopeKey: pick(body, "scopeKey", "scope_key"),
    };
    const result = groupRooms.postMessage(ctx.params.roomId, input);
    const wakeupsQueued = result?.rejected || result?.suppressed ? [] : await enqueueRoomWakeups(ctx.params.roomId, result, body);
    sendJson(ctx.res, 201, { ...result, roomId: ctx.params.roomId, wakeupsQueued });
  }

  async function handleListRoomMessages(ctx) {
    const roomId = ctx.params.roomId;
    const room = groupRooms.getRoom(roomId);
    if (!room) throw new W9Error("ROOM_NOT_FOUND", `room not found: ${roomId}`, 404);
    const afterSeq = toInt(
      ctx.url.searchParams.get("afterSeq") ?? ctx.url.searchParams.get("after_seq"),
      0,
    );
    const limit = Math.min(Math.max(toInt(ctx.url.searchParams.get("limit"), 200), 1), 1000);
    const rows = store.db
      .prepare("SELECT * FROM group_room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(roomId, Math.max(0, afterSeq), limit);
    const messages = rows.map(mapRoomMessageRow);
    sendJson(ctx.res, 200, {
      roomId,
      messages,
      count: messages.length,
      lastSeq: room.lastSeq,
      hasMore: rows.length === limit,
    });
  }

  async function handleRoomContext(ctx) {
    const result = groupRooms.packIncrementalContext(ctx.params.roomId, ctx.params.memberId);
    sendJson(ctx.res, 200, result);
  }

  async function handleRoomMemoryPatch(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const room = withRoomAliases(
      groupRooms.updateRoomMemory(ctx.params.roomId, {
        expectedVersion: pick(body, "expectedVersion", "expected_version"),
        memoryMd: pick(body, "memoryMd", "memory_md") ?? "",
      }),
    );
    sendJson(ctx.res, 200, { room, ...room });
  }

  async function handleRoomStop(ctx) {
    const room = withRoomAliases(groupRooms.stopRoomRelay(ctx.params.roomId));
    sendJson(ctx.res, 200, { room, ...room });
  }

  // ---- 6. Task Graph / Kanban / File Reservations ----------------------------

  async function handleCreateTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const taskId = pick(body, "taskId", "task_id") ?? randomId("task", 8);
    const task = taskGraph.createTask({
      taskId,
      kind: pick(body, "kind") ?? "execution",
      parentTaskId: pick(body, "parentTaskId", "parent_task_id") ?? null,
      roomId: pick(body, "roomId", "room_id") ?? null,
      originKind: pick(body, "originKind", "origin_kind") ?? "manual",
      originId: pick(body, "originId", "origin_id") ?? null,
      title: pick(body, "title"),
      spec: pick(body, "spec") ?? "",
      priority: pick(body, "priority") ?? 50,
      pinned: toBool(pick(body, "pinned"), false),
    });
    sendJson(ctx.res, 201, { task, ...task });
  }

  async function handleReadyTasks(ctx) {
    const assignee = ctx.url.searchParams.get("assignee") || null;
    const limit = toInt(ctx.url.searchParams.get("limit"), 50);
    const tasks = taskGraph.getReadyTasks({ assignee, limit });
    sendJson(ctx.res, 200, { tasks, count: tasks.length });
  }

  async function handleKanban(ctx) {
    sendJson(ctx.res, 200, taskGraph.getKanbanBoard());
  }

  async function handleAddDependency(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const dependsOnId = pick(body, "dependsOnId", "depends_on_id", "dependsOnTaskId", "dependsOn", "depends_on");
    const depType = pick(body, "depType", "dep_type") ?? "blocks";
    const dependency = taskGraph.addDependency({
      sourceId: ctx.params.taskId,
      dependsOnId,
      depType,
    });
    sendJson(ctx.res, 201, {
      dependency,
      task: taskGraph.getTask(ctx.params.taskId) ?? null,
    });
  }

  async function handleClaimTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const task = taskGraph.claimTask(ctx.params.taskId, {
      workerId: pick(body, "workerId", "worker_id"),
      leaseMs: pick(body, "leaseMs", "lease_ms"),
    });
    sendJson(ctx.res, 200, { task, ...task });
  }

  async function handleSubmitTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const task = taskGraph.submitTask(ctx.params.taskId, {
      workerId: pick(body, "workerId", "worker_id") ?? null,
      expectedRowVersion: pick(body, "expectedRowVersion", "expected_row_version") ?? null,
      submissionId: pick(body, "submissionId", "submission_id"),
      summary: pick(body, "summary"),
      deliverables: pick(body, "deliverables") ?? [],
      conclusions: pick(body, "conclusions") ?? [],
    });
    sendJson(ctx.res, 200, { task, ...task });
  }

  async function handleReviewTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    let reviewerId = pick(body, "reviewerId", "reviewer_id");
    let reviewerRole = pick(body, "reviewerRole", "reviewer_role") ?? null;
    if (ctx.principal?.authenticated === true && ctx.principal.role) {
      if (!reviewerId) {
        reviewerId = ctx.principal.label || ctx.principal.deviceId || ctx.principal.role;
      }
      if (!reviewerRole) reviewerRole = ctx.principal.role;
    }
    const result = taskGraph.reviewTask(ctx.params.taskId, {
      reviewerId,
      reviewerRole,
      submissionId: pick(body, "submissionId", "submission_id"),
      approve: toBool(pick(body, "approve"), false),
      reason: pick(body, "reason") ?? "",
    });
    sendJson(ctx.res, 200, result);
  }

  async function handleUnfreezeTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const approvalId = String(pick(body, "approvalId", "approval_id") ?? "").trim();
    let humanActor = pick(body, "humanActor", "human_actor");
    if (isPlainObject(humanActor)) {
      humanActor = { id: humanActor.id ?? humanActor.actorId ?? null, role: humanActor.role ?? null };
    }
    if (ctx.principal?.authenticated === true && ctx.principal.role) {
      const role = ctx.principal.role;
      if (HUMAN_ROLES.has(role) || !isPlainObject(humanActor)) {
        humanActor = {
          id: ctx.principal.label || ctx.principal.deviceId || role,
          role,
        };
      }
    } else if (!isPlainObject(humanActor)) {
      humanActor = {
        id: pick(body, "actorId", "actor_id", "humanId", "human_id") ?? "local-operator",
        role: pick(body, "role", "humanRole", "human_role") ?? "operator-ui",
      };
    }
    // If the referenced approval exists, it must actually be an allowed approval.
    if (approvalId) {
      let existing = null;
      try {
        existing = approvals.getApproval(approvalId);
      } catch {
        existing = null;
      }
      if (existing && existing.status !== "allowed") {
        throw new W9Error(
          "APPROVAL_NOT_ALLOWED",
          `approval ${approvalId} is ${existing.status}, not allowed`,
          409,
          { approvalId, status: existing.status },
        );
      }
    }
    const task = taskGraph.unfreezeWithHumanApproval(ctx.params.taskId, { humanActor, approvalId });
    sendJson(ctx.res, 200, { task, ...task });
  }

  async function handleCreateReservation(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const reservation = fileReservations.reserve({
      projectId: pick(body, "projectId", "project_id") ?? "default",
      holderId: pick(body, "holderId", "holder_id"),
      pathPattern: pick(body, "pathPattern", "path_pattern"),
      exclusive: toBool(pick(body, "exclusive"), true),
      reason: pick(body, "reason") ?? "",
      ttlMs: pick(body, "ttlMs", "ttl_ms"),
    });
    sendJson(ctx.res, 201, { reservation, ...reservation });
  }

  async function handleListReservations(ctx) {
    const projectId =
      ctx.url.searchParams.get("projectId") || ctx.url.searchParams.get("project_id") || "default";
    const active = fileReservations.listActive(projectId);
    sendJson(ctx.res, 200, { projectId, reservations: active, count: active.length });
  }

  // ---- 7. Bi-Temporal Memory & Dream ----------------------------------------

  async function handleMemoryRemember(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const result = memory.rememberFact({
      namespace: pick(body, "namespace"),
      visibility: pick(body, "visibility"),
      subject: pick(body, "subject"),
      predicate: pick(body, "predicate"),
      value: pick(body, "value"),
      factText: pick(body, "factText", "fact_text"),
      sourceType: pick(body, "sourceType", "source_type"),
      sourceRef: pick(body, "sourceRef", "source_ref"),
      confidence: pick(body, "confidence"),
      validAt: pick(body, "validAt", "valid_at"),
      explicitSupersede: toBool(pick(body, "explicitSupersede", "explicit_supersede"), false),
      botKey: pick(body, "botKey", "bot_key") ?? null,
    });
    sendJson(ctx.res, 201, result);
  }

  function isoToMs(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  /** Enrich a raw `memory_facts` row with the camelCase aliases the frontend consumes. */
  function mapMemoryFactRow(row) {
    if (!row) return null;
    const factId = row.factId ?? row.fact_id ?? row.id ?? "";
    const factText = row.factText ?? row.fact_text ?? row.value ?? "";
    return {
      ...row,
      factId,
      fact_id: row.fact_id ?? factId,
      factText,
      content: row.content ?? factText,
      updatedAtMs: row.updatedAtMs ?? row.updated_at_ms ?? isoToMs(row.updated_at),
      createdAtMs: row.createdAtMs ?? row.created_at_ms ?? isoToMs(row.created_at),
    };
  }

  /** Enrich a raw `memory_proposals` row with the camelCase aliases the frontend consumes. */
  function mapMemoryProposalRow(row) {
    if (!row) return null;
    const proposalId = row.proposalId ?? row.proposal_id ?? row.id ?? "";
    return {
      ...row,
      proposalId,
      proposal_id: row.proposal_id ?? proposalId,
      factText: row.factText ?? row.fact_text ?? "",
      fact_text: row.fact_text ?? row.factText ?? "",
      proposedBy: row.proposedBy ?? row.proposed_by ?? row.source_ref ?? "worker",
      createdAtMs: row.createdAtMs ?? row.created_at_ms ?? isoToMs(row.created_at),
      ...(row.created_at !== undefined ? { createdAt: row.created_at } : {}),
    };
  }

  async function handleMemoryActive(ctx) {
    const namespace = ctx.url.searchParams.get("namespace");
    const includeTeam =
      ctx.url.searchParams.get("includeTeam") ?? ctx.url.searchParams.get("include_team") ?? null;
    const q = ctx.url.searchParams.get("q") ?? ctx.url.searchParams.get("query") ?? "";
    const limit = toInt(ctx.url.searchParams.get("limit"), 30);
    const facts = memory
      .queryActiveFacts({
        namespace,
        includeTeamNamespace: includeTeam && includeTeam !== "true" && includeTeam !== "1" ? includeTeam : null,
        query: q,
        limit,
      })
      .map(mapMemoryFactRow);
    sendJson(ctx.res, 200, { namespace, facts, count: facts.length });
  }

  async function handleMemoryAsOf(ctx) {
    const namespace = ctx.url.searchParams.get("namespace");
    const atIso = ctx.url.searchParams.get("atIso") ?? ctx.url.searchParams.get("at_iso") ?? ctx.url.searchParams.get("at") ?? "";
    const facts = memory.queryFactsAsOf({ namespace, atIso });
    sendJson(ctx.res, 200, { namespace, atIso, facts, count: facts.length });
  }

  async function handleMemorySubmitProposal(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const result = memory.submitProposal({
      namespace: pick(body, "namespace"),
      branchId: pick(body, "branchId", "branch_id"),
      subject: pick(body, "subject"),
      predicate: pick(body, "predicate"),
      value: pick(body, "value"),
      factText: pick(body, "factText", "fact_text"),
      sourceRef: pick(body, "sourceRef", "source_ref"),
      confidence: pick(body, "confidence"),
    });
    sendJson(ctx.res, 201, {
      ...result,
      proposalId: result?.id ?? result?.proposalId ?? result?.proposal?.id ?? null,
      proposal: mapMemoryProposalRow(result?.proposal) ?? result?.proposal ?? null,
    });
  }

  async function handleMemoryListProposals(ctx) {
    const namespace = ctx.url.searchParams.get("namespace");
    const statusRaw = ctx.url.searchParams.get("status");
    const status = statusRaw || null;
    if (status && !MEMORY_PROPOSAL_STATUSES.has(status)) {
      throw new W9Error("MEMORY_INVALID_INPUT", `invalid proposal status: ${status}`, 400);
    }
    const limit = Math.min(Math.max(toInt(ctx.url.searchParams.get("limit"), 100), 1), 500);
    let proposals;
    if (typeof namespace === "string" && namespace.trim()) {
      proposals = memory.listProposals({ namespace, status, limit });
    } else {
      // Frontend `listV3MemoryProposals()` may omit namespace to list across all namespaces.
      const rows = status
        ? store.db
            .prepare(
              "SELECT * FROM memory_proposals WHERE status = ? ORDER BY created_at ASC, id ASC LIMIT ?",
            )
            .all(status, limit)
        : store.db
            .prepare("SELECT * FROM memory_proposals ORDER BY created_at ASC, id ASC LIMIT ?")
            .all(limit);
      proposals = rows;
    }
    const mapped = proposals.map(mapMemoryProposalRow);
    sendJson(ctx.res, 200, { namespace: namespace ?? null, proposals: mapped, count: mapped.length });
  }

  async function handleMemoryDecideProposal(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    let accept = pick(body, "accept", "approve");
    if (typeof accept !== "boolean") {
      const decision = String(pick(body, "decision") ?? "").toLowerCase();
      if (decision === "accept" || decision === "accepted" || decision === "approve" || decision === "approved") accept = true;
      else if (decision === "reject" || decision === "rejected" || decision === "deny" || decision === "denied") accept = false;
      else accept = Boolean(accept);
    }
    let reviewer = pick(body, "reviewer", "reviewerId", "reviewer_id");
    if (!reviewer) {
      reviewer =
        ctx.principal?.authenticated === true
          ? ctx.principal.label || ctx.principal.role || "operator"
          : "operator";
    }
    const result = memory.decideProposal(ctx.params.id, {
      accept,
      reason: pick(body, "reason") ?? "",
      reviewer,
      promoteToTeam: toBool(pick(body, "promoteToTeam", "promote_to_team"), false),
      teamNamespace: pick(body, "teamNamespace", "team_namespace") ?? undefined,
      botKey: pick(body, "botKey", "bot_key") ?? null,
    });
    let proposal = null;
    try {
      proposal = mapMemoryProposalRow(
        store.db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(String(ctx.params.id)),
      );
    } catch {
      proposal = null;
    }
    sendJson(ctx.res, 200, {
      ...result,
      ...(proposal ? { proposal, namespace: proposal.namespace } : {}),
    });
  }

  /**
   * `POST /api/v3/memory/dream` — trigger Dream consolidation for a bot.
   * Accepts the frontend payload `{ botKey, trigger: "manual" }`; scopes default
   * to a per-bot private namespace so partial requests never crash.
   */
  async function handleMemoryDream(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const botKeyRaw = pick(body, "botKey", "bot_key", "botId", "bot_id");
    const botKey = typeof botKeyRaw === "string" ? botKeyRaw.trim() : "";
    if (!botKey) throw new W9Error("MEMORY_INVALID_INPUT", "botKey must be a non-empty string", 400);
    const triggerRaw = pick(body, "trigger") ?? "manual";
    const trigger = typeof triggerRaw === "string" && triggerRaw.trim() ? triggerRaw.trim() : "manual";
    const namespaceRaw = pick(body, "namespace");
    const namespace =
      typeof namespaceRaw === "string" && namespaceRaw.trim() ? namespaceRaw.trim() : `private:${botKey}`;
    const teamNamespaceRaw = pick(body, "teamNamespace", "team_namespace");
    const teamNamespace =
      typeof teamNamespaceRaw === "string" && teamNamespaceRaw.trim() ? teamNamespaceRaw.trim() : undefined;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const consolidatorFn =
      typeof pick(body, "consolidatorFn") === "function"
        ? pick(body, "consolidatorFn")
        : async () => {
            const plan = pick(body, "plan", "output");
            return isPlainObject(plan) ? plan : {};
          };
    const result = await memory.runDreamConsolidation({
      botKey,
      namespace,
      ...(teamNamespace ? { teamNamespace } : {}),
      trigger,
      messages,
      consolidatorFn,
      cursorTo: pick(body, "cursorTo", "cursor_to") ?? null,
      model: pick(body, "model") ?? null,
      tokensUsed: pick(body, "tokensUsed", "tokens_used") ?? null,
    });
    sendJson(ctx.res, 200, {
      ok: true,
      trigger: result?.trigger ?? trigger,
      botKey,
      namespace: result?.namespace ?? namespace,
      summary: result,
      ...result,
    });
  }

  // ---- 8. A2A-lite / Federation / Multi-IM ----------------------------------

  function requestBaseUrl(req) {
    const host = req?.headers?.host || "127.0.0.1";
    const forwarded = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    const proto = forwarded === "https" ? "https" : "http";
    return `${proto}://${host}`;
  }

  async function handleAgentCard(ctx) {
    const bots = listBots()
      .filter((bot) => bot.status !== "terminated")
      .map((bot) => ({
        id: bot.botId,
        name: bot.name,
        role: bot.role,
        description: bot.role,
        tags: bot.role ? [bot.role] : undefined,
      }));
    const card = federation.buildAgentCard({
      baseUrl: requestBaseUrl(ctx.req),
      bots,
      signingSecret: signingSecret ?? null,
    });
    sendJson(ctx.res, 200, card);
  }

  async function handleA2aSend(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const isRpc = body.jsonrpc === "2.0" || (isPlainObject(body.params) && !body.message);
    let args;
    let rpcId = null;
    if (isRpc) {
      rpcId = body.id ?? null;
      const p = isPlainObject(body.params) ? body.params : {};
      const message = p.message ?? p;
      const meta = isPlainObject(p.metadata) ? p.metadata : {};
      const config = isPlainObject(p.configuration) ? p.configuration : {};
      args = {
        taskId: pick(p, "taskId", "task_id") ?? pick(message, "taskId", "task_id") ?? pick(meta, "taskId", "task_id"),
        contextId: pick(p, "contextId", "context_id") ?? pick(message, "contextId", "context_id") ?? pick(meta, "contextId", "context_id"),
        targetBotId: pick(meta, "targetBotId", "target_bot_id") ?? pick(p, "targetBotId", "target_bot_id") ?? pick(message, "targetBotId", "target_bot_id"),
        sourcePeerId: pick(meta, "sourcePeerId", "source_peer_id") ?? pick(p, "sourcePeerId", "source_peer_id") ?? null,
        message,
        webhookUrl: pick(config, "webhookUrl", "webhook_url") ?? pick(meta, "webhookUrl", "webhook_url") ?? pick(p, "webhookUrl", "webhook_url") ?? null,
        webhookSecret: pick(config, "webhookSecret", "webhook_secret") ?? pick(meta, "webhookSecret", "webhook_secret") ?? pick(p, "webhookSecret", "webhook_secret") ?? null,
        returnImmediately: config.blocking === true ? false : pick(p, "returnImmediately", "return_immediately") !== false,
        waitTimeoutMs: pick(config, "waitTimeoutMs", "wait_timeout_ms") ?? pick(p, "waitTimeoutMs", "wait_timeout_ms") ?? 30_000,
      };
    } else {
      args = {
        taskId: pick(body, "taskId", "task_id"),
        contextId: pick(body, "contextId", "context_id"),
        targetBotId: pick(body, "targetBotId", "target_bot_id"),
        sourcePeerId: pick(body, "sourcePeerId", "source_peer_id") ?? null,
        message: pick(body, "message", "text", "content"),
        webhookUrl: pick(body, "webhookUrl", "webhook_url") ?? null,
        webhookSecret: pick(body, "webhookSecret", "webhook_secret") ?? null,
        returnImmediately: !(pick(body, "returnImmediately", "return_immediately") === false || body.blocking === true),
        waitTimeoutMs: pick(body, "waitTimeoutMs", "wait_timeout_ms") ?? 30_000,
      };
    }
    if (args.taskId === undefined || args.taskId === null || args.taskId === "") delete args.taskId;
    if (args.contextId === undefined || args.contextId === null || args.contextId === "") delete args.contextId;
    if (args.waitTimeoutMs === undefined || args.waitTimeoutMs === null) args.waitTimeoutMs = 30_000;
    const task = await a2a.sendMessage(args);
    if (isRpc) {
      sendJson(ctx.res, 201, { jsonrpc: "2.0", id: rpcId, result: { task } });
    } else {
      sendJson(ctx.res, 201, { task });
    }
  }

  async function handleA2aGetTask(ctx) {
    const task = a2a.getTask(ctx.params.taskId);
    if (!task) throw new W9Error("TASK_NOT_FOUND", `A2A task not found: ${ctx.params.taskId}`, 404);
    sendJson(ctx.res, 200, { task, ...task });
  }

  async function handleA2aCancel(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const reason = pick(body, "reason") ?? null;
    const task = a2a.cancelTask(ctx.params.taskId, reason);
    sendJson(ctx.res, 200, { task, ...task });
  }

  async function handleRegisterPeer(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const result = federation.registerPeer({
      environmentId: pick(body, "environmentId", "environment_id"),
      label: pick(body, "label"),
      endpointUrl: pick(body, "endpointUrl", "endpoint_url"),
      peerFingerprint: pick(body, "peerFingerprint", "peer_fingerprint"),
      homeFingerprint: pick(body, "homeFingerprint", "home_fingerprint", "localFingerprint") ?? localFingerprint,
      skills: pick(body, "skills") ?? [],
    });
    sendJson(ctx.res, 201, result);
  }

  async function handleListPeers(ctx) {
    const status = ctx.url.searchParams.get("status") || null;
    const peers = federation.listPeers({ status });
    sendJson(ctx.res, 200, { peers, count: peers.length });
  }

  async function handleUpsertChannelInstance(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const instance = channelRouter.upsertChannelInstance({
      instanceId: pick(body, "instanceId", "instance_id"),
      channelType: pick(body, "channelType", "channel_type"),
      boundAgentId: pick(body, "boundAgentId", "bound_agent_id"),
      name: pick(body, "name") ?? "",
      credentials: pick(body, "credentials") ?? {},
      members: pick(body, "members") ?? [],
      peers: pick(body, "peers") ?? [],
      sessionNamespace: pick(body, "sessionNamespace", "session_namespace") ?? "",
      enabled: toBool(pick(body, "enabled"), true),
    });
    const { credentials, ...rest } = instance;
    const { masked, keys } = maskCredentials(credentials);
    const sanitized = { ...rest, credentials: masked, credentialKeys: keys };
    sendJson(ctx.res, 201, { instance: sanitized, ...sanitized });
  }

  async function handleChannelInbound(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const result = channelRouter.routeInbound({
      platform: pick(body, "platform"),
      instanceId: pick(body, "instanceId", "instance_id"),
      chatId: pick(body, "chatId", "chat_id"),
      messageId: pick(body, "messageId", "message_id"),
      senderId: pick(body, "senderId", "sender_id") ?? null,
      text: pick(body, "text", "content") ?? "",
      explicitAgentId: pick(body, "explicitAgentId", "explicit_agent_id") ?? null,
    });
    sendJson(ctx.res, 200, result);
  }

  // ---- 9. Status & optional incremental sync hooks ---------------------------

  async function handleStatus(ctx) {
    const counts = collectCounts();
    sendJson(ctx.res, 200, {
      ok: true,
      version: W9_V3_VERSION,
      authMode: effectiveAuthMode,
      startedAtMs,
      nowMs: Number(now()),
      uptimeMs: Math.max(0, Number(now()) - startedAtMs),
      subsystems: {
        security: true,
        streams: true,
        actorQueue: true,
        wakeQueue: true,
        budget: true,
        watchdog: true,
        routines: true,
        lineage: true,
        approvals: true,
        checkpointer: true,
        loopGuard: true,
        groupRooms: true,
        deliveryLedger: true,
        taskGraph: true,
        fileReservations: true,
        memory: true,
        federation: true,
        a2a: true,
        adapters: true,
        channelRouter: true,
        syncAndPerf: Boolean(syncHooks),
        deltaSync: Boolean(deltaStore),
      },
      counts,
    });
  }

  async function handleMessagesDelta(ctx) {
    if (!deltaStore) {
      throw new W9Error("SYNC_NOT_CONFIGURED", "incremental sync is not configured", 501);
    }
    const { botKey } = ctx.params;
    const query = ctx.url.searchParams;
    const afterSeq = toInt(query.get("afterSeq") ?? query.get("after_seq"), 0);
    const updatedSinceMs = toInt(query.get("updatedSinceMs") ?? query.get("updated_since_ms"), 0);
    const limit = toInt(query.get("limit"), 100);
    const ifNoneMatch = ctx.req.headers["if-none-match"] ?? null;
    const delta = await deltaStore.getDelta({ botKey, afterSeq, updatedSinceMs, limit, ifNoneMatch });
    if (delta?.notModified) {
      ctx.res.writeHead(304, { ETag: delta.etag });
      ctx.res.end();
      return;
    }
    sendJson(ctx.res, 200, { botKey, ...delta }, { headers: delta?.etag ? { ETag: delta.etag } : {} });
  }

  async function handleMetrics(ctx) {
    sendJson(ctx.res, 200, {
      ok: true,
      version: W9_V3_VERSION,
      generatedAtMs: Number(now()),
      uptimeMs: Math.max(0, Number(now()) - startedAtMs),
      metrics: collectMetrics(),
      counts: collectCounts(),
    });
  }

  // ==========================================================================
  // Route table
  // ==========================================================================

  const routes = [
    // 1. Auth & security
    makeRoute("POST", "/api/v3/auth/pair-code", handlePairCode),
    makeRoute("POST", "/api/v3/auth/pair", handlePair),
    makeRoute("POST", "/api/v3/auth/sse-ticket", handleSseTicket),
    makeRoute("POST", "/api/v3/auth/revoke", handleRevoke),

    // 2. Resumable streams & actor
    makeRoute("POST", "/api/v3/streams", handleCreateStream),
    makeRoute("GET", "/api/v3/streams/active", handleActiveStream),
    makeRoute("POST", "/api/v3/streams/:streamId/events", handleAppendStreamEvent),
    makeRoute("POST", "/api/v3/streams/:streamId/close", handleCloseStream),
    makeRoute("GET", "/api/v3/streams/:streamId/events", handleStreamEventsSse),
    makeRoute("POST", "/api/v3/actor/:botKey/jobs", handleActorEnqueue),
    makeRoute("GET", "/api/v3/actor/:botKey/jobs", handleActorJobsList),

    // 3. Bots / wakeups / budget / routines
    makeRoute("POST", "/api/v3/bots", handleCreateBot),
    makeRoute("GET", "/api/v3/bots", handleListBots),
    makeRoute("POST", "/api/v3/wakeups", handleEnqueueWakeup),
    makeRoute("GET", "/api/v3/budget/:botId", handleGetBudget),
    makeRoute("POST", "/api/v3/budget/:botId/raise", handleRaiseBudget),
    makeRoute("POST", "/api/v3/routines", handleUpsertRoutine),
    makeRoute("GET", "/api/v3/routines", handleListRoutines),
    makeRoute("POST", "/api/v3/routines/tick", handleTickRoutines),

    // 4. Approvals / lineage / checkpointer
    makeRoute("POST", "/api/v3/approvals", handleCreateApproval),
    makeRoute("GET", "/api/v3/approvals", handleListApprovals),
    makeRoute("GET", "/api/v3/approvals/pending", handlePendingApprovals),
    makeRoute("GET", "/api/v3/approvals/stream", handleApprovalsStreamSse),
    makeRoute("POST", "/api/v3/approvals/:id/decide", handleDecideApproval),
    makeRoute("POST", "/api/v3/approvals/:id/consume", handleConsumeApproval),
    makeRoute("POST", "/api/v3/checkpoints/resume", handleResumeCheckpoint),

    // 5. Group rooms & loop guard
    makeRoute("POST", "/api/v3/rooms", handleCreateRoom),
    makeRoute("GET", "/api/v3/rooms", handleListRooms),
    makeRoute("GET", "/api/v3/rooms/:roomId", handleGetRoom),
    makeRoute("POST", "/api/v3/rooms/:roomId/members", handleAddRoomMember),
    makeRoute("DELETE", "/api/v3/rooms/:roomId/members/:memberId", handleRemoveRoomMember),
    makeRoute("POST", "/api/v3/rooms/:roomId/messages", handlePostRoomMessage),
    makeRoute("GET", "/api/v3/rooms/:roomId/messages", handleListRoomMessages),
    makeRoute("GET", "/api/v3/rooms/:roomId/context/:memberId", handleRoomContext),
    makeRoute("PATCH", "/api/v3/rooms/:roomId/memory", handleRoomMemoryPatch),
    makeRoute("POST", "/api/v3/rooms/:roomId/stop", handleRoomStop),
    makeRoute("POST", "/api/v3/rooms/:roomId/stop-relay", handleRoomStop),

    // 6. Task graph / kanban / file reservations
    makeRoute("POST", "/api/v3/tasks", handleCreateTask),
    makeRoute("GET", "/api/v3/tasks/ready", handleReadyTasks),
    makeRoute("GET", "/api/v3/board/kanban", handleKanban),
    makeRoute("GET", "/api/v3/kanban", handleKanban),
    makeRoute("POST", "/api/v3/tasks/:taskId/dependencies", handleAddDependency),
    makeRoute("POST", "/api/v3/tasks/:taskId/claim", handleClaimTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/submit", handleSubmitTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/review", handleReviewTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/unfreeze", handleUnfreezeTask),
    makeRoute("POST", "/api/v3/reservations", handleCreateReservation),
    makeRoute("GET", "/api/v3/reservations", handleListReservations),

    // 7. Bi-temporal memory & dream proposals
    makeRoute("POST", "/api/v3/memory/remember", handleMemoryRemember),
    makeRoute("GET", "/api/v3/memory/active", handleMemoryActive),
    makeRoute("GET", "/api/v3/memory/facts", handleMemoryActive),
    makeRoute("GET", "/api/v3/memory/as-of", handleMemoryAsOf),
    makeRoute("POST", "/api/v3/memory/proposals", handleMemorySubmitProposal),
    makeRoute("GET", "/api/v3/memory/proposals", handleMemoryListProposals),
    makeRoute("POST", "/api/v3/memory/proposals/:id/decide", handleMemoryDecideProposal),
    makeRoute("POST", "/api/v3/memory/dream", handleMemoryDream),

    // 8. A2A-lite / federation / multi-IM
    makeRoute("GET", "/.well-known/agent-card.json", handleAgentCard),
    makeRoute("POST", "/a2a/message:send", handleA2aSend),
    makeRoute("GET", "/a2a/tasks/:taskId", handleA2aGetTask),
    makeRoute("POST", /^\/a2a\/tasks\/([^/]+):cancel$/, handleA2aCancel, ["taskId"]),
    makeRoute("POST", /^\/a2a\/tasks\/([^/]+)\/cancel$/, handleA2aCancel, ["taskId"]),
    makeRoute("POST", "/api/v3/peers", handleRegisterPeer),
    makeRoute("GET", "/api/v3/peers", handleListPeers),
    makeRoute("POST", "/api/v3/channels/instances", handleUpsertChannelInstance),
    makeRoute("POST", "/api/v3/channels/inbound", handleChannelInbound),

    // 9. Status & optional incremental sync hooks
    makeRoute("GET", "/api/v3/status", handleStatus),
    makeRoute("GET", "/api/v3/bots/:botKey/messages/delta", handleMessagesDelta),
    makeRoute("GET", "/api/v3/metrics", handleMetrics),
  ];

  // ==========================================================================
  // Dispatcher
  // ==========================================================================

  function wantsHandling(pathname) {
    return (
      pathname === "/.well-known/agent-card.json" ||
      pathname === "/api/v3" ||
      pathname.startsWith("/api/v3/") ||
      pathname === "/a2a" ||
      pathname.startsWith("/a2a/")
    );
  }

  /**
   * Handle a request if it belongs to the v3 surface.
   * Returns `true` when handled (response written) and `false` otherwise.
   *
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @param {URL|object} [urlObj]
   * @returns {Promise<boolean>}
   */
  async function handleRequest(req, res, urlObj) {
    let url;
    if (urlObj instanceof URL) {
      url = urlObj;
    } else if (urlObj && typeof urlObj.pathname === "string" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(String(req?.url || ""))) {
      try {
        url = new URL(`${urlObj.pathname}${urlObj.search || ""}`, "http://w9.local");
      } catch {
        url = new URL("http://w9.local/");
      }
    } else {
      try {
        url = new URL(String(req?.url || "/"), "http://w9.local");
      } catch {
        url = new URL("http://w9.local/");
      }
    }
    const pathname = url.pathname || "/";
    if (!wantsHandling(pathname)) return false;

    const method = String(req?.method || "GET").toUpperCase();

    // --- Security headers / CORS preflight --------------------------------
    const originState = security.applySecurityHeaders(req, res, { allowCredentials: true });
    if (!originState.ok) {
      sendError(res, originState.status || 403, originState.code || "ORIGIN_FORBIDDEN", "origin forbidden");
      return true;
    }
    const originHeader = req?.headers?.origin;
    if (originState.allowed) {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Last-Event-ID, If-None-Match",
      );
      res.setHeader("Access-Control-Expose-Headers", "ETag, Retry-After");
      if (!originHeader) {
        res.setHeader("Access-Control-Max-Age", "86400");
      }
    }
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return true;
    }

    // --- Body collection (only for mutating methods) ----------------------
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const mapped = mapError(err);
      sendError(res, mapped.status, mapped.body.code, mapped.body.error, mapped.body.details);
      return true;
    }

    // --- Authentication & principal ACL -----------------------------------
    const exempt =
      (method === "POST" && pathname === "/api/v3/auth/pair") ||
      (method === "GET" && pathname === "/.well-known/agent-card.json");
    let principal = { role: "anonymous", allowedBots: [], authenticated: false, via: "none" };
    if (!exempt) {
      let botKey = extractAuthBotKey(method, pathname, url, body);
      if (!botKey) {
        const streamMatch = pathname.match(/^\/api\/v3\/streams\/([^/]+)\/events$/);
        if (streamMatch) {
          try {
            const stream = streams.getStream(safeDecode(streamMatch[1]));
            if (stream?.botKey) botKey = stream.botKey;
          } catch {
            // fall through: route handler reports 404 after auth
          }
        }
      }
      const auth = security.authenticateRequest(req, {
        clientIp: requestClientIp(req),
        pathname,
        method,
        botKey,
      });
      if (!auth.ok) {
        const status = Number.isInteger(auth.status) ? auth.status : 401;
        const code = auth.code || (status === 401 ? "AUTH_REQUIRED" : "FORBIDDEN");
        const message = status === 401 ? "authentication required" : "forbidden";
        sendError(
          res,
          status,
          code,
          message,
          undefined,
          status === 401 ? { "WWW-Authenticate": "Bearer" } : {},
        );
        return true;
      }
      if (auth.principal) principal = auth.principal;
    }

    // --- Route matching ----------------------------------------------------
    let routeMatch = null;
    let params = null;
    const otherMethods = new Set();
    for (const route of routes) {
      const m = route.regex.exec(pathname);
      if (!m) continue;
      if (route.method !== method) {
        otherMethods.add(route.method);
        continue;
      }
      routeMatch = route;
      params = {};
      route.names.forEach((name, i) => {
        params[name] = safeDecode(m[i + 1] ?? "");
      });
      break;
    }

    if (!routeMatch) {
      if (otherMethods.size > 0) {
        const allow = [...otherMethods, "OPTIONS"].join(", ");
        sendError(res, 405, "METHOD_NOT_ALLOWED", `method ${method} not allowed for ${pathname}`, undefined, {
          Allow: allow,
        });
      } else {
        sendError(res, 404, "NOT_FOUND", `no v3 route for ${method} ${pathname}`);
      }
      return true;
    }

    // --- Invoke handler ----------------------------------------------------
    const ctx = {
      req,
      res,
      url,
      pathname,
      method,
      params,
      body,
      principal,
      clientIp: requestClientIp(req),
      authMode: effectiveAuthMode,
    };
    try {
      await routeMatch.handler(ctx);
    } catch (err) {
      if (res.headersSent) {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // ignore
        }
      } else {
        const mapped = mapError(err);
        sendError(res, mapped.status, mapped.body.code, mapped.body.error, mapped.body.details);
      }
    }
    return true;
  }

  // ==========================================================================
  // Shutdown
  // ==========================================================================

  function close() {
    for (const client of [...sseClients]) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    try {
      store.close();
    } catch {
      // ignore
    }
  }

  return runtime;
}

export default { createV3Runtime };

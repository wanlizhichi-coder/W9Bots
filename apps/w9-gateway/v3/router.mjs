/** W9Bots v3 — Unified HTTP/SSE Router (Wave B / W-B2) */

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
  isNoReplyOnly,
} from "./groupRoomsAndLoopGuard.mjs";
import { createTaskGraphEngine, createFileReservationManager } from "./taskGraphAndBoard.mjs";
import { createMemoryEngine } from "./memoryDream.mjs";
import {
  createFederationRegistry,
  createA2aTaskEngine,
  createAdapterRegistry,
  createChannelRouter,
  validateWebhookUrl,
} from "./federationAndAdapters.mjs";

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const APPROVAL_STREAM_HEARTBEAT_MS = 15_000;
const VALID_PRINCIPAL_ROLES = new Set(Object.values(PRINCIPAL_ROLES));
const VALID_BOT_STATUSES = new Set([
  "pending_approval",
  "ready",
  "paused_budget",
  "paused",
  "terminated",
]);
const VALID_SIGNAL_COVERAGE = new Set(["none", "partial", "complete"]);
const HUMAN_ROLES = new Set(["human", "operator", "admin", "operator-ui"]);
// Machine principals that must never claim a human identity or mint privileged
// pairing codes from a restricted (non-loopback, non-wildcard) device.
const MACHINE_PRINCIPAL_ROLES = new Set([
  PRINCIPAL_ROLES.ENV_WORKER,
  PRINCIPAL_ROLES.SERVER_POLLER,
  PRINCIPAL_ROLES.BENCH_RUNNER,
]);
// Roles that may mint pairing codes (or revoke devices) when the request did
// not originate from loopback. `PRINCIPAL_ROLES` has no `owner` role, so the
// previous `"owner"` entry was dead code and has been removed.
const PAIR_CODE_ALLOWED_ROLES = new Set([PRINCIPAL_ROLES.OPERATOR_UI]);
// Roles a restricted non-wildcard operator device may issue pairing codes for.
const RESTRICTED_DEVICE_MINTABLE_ROLES = new Set([PRINCIPAL_ROLES.OPERATOR_UI]);
// Input limits for group-room payloads (avoid raw SQLite bind errors / abuse).
const MAX_ROOM_FIELD_LENGTH = 256;
const MAX_ROOM_DISPLAY_NAME_LENGTH = 128;
const MAX_ROOM_CONTENT_LENGTH = 256 * 1024;
const MAX_ROOM_HOP_COUNT = 64;
// Exact loopback socket addresses accepted as local requests for pairing-code issuance.
const LOOPBACK_REMOTE_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const MEMORY_PROPOSAL_STATUSES = new Set(["pending", "accepted", "rejected", "merged"]);

/**
 * Key names whose values must never leave the gateway in plaintext.
 * Matches camelCase / snake_case variants (lower-cased before testing).
 */
const SENSITIVE_KEY_RE =
  /(token|secret|password|passwd|passphrase|privatekey|apikey|authorization|cookie|credentials?|ticket|encryptkey|encodingaeskey|signingkey)$/i;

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
    return {
      status: 409,
      body: { error: "room memory version conflict", code: "MEMORY_VERSION_CONFLICT" },
    };
  }
  if (explicitCode === "MEMORY_TOO_LARGE" || message === "MEMORY_TOO_LARGE") {
    return {
      status: 413,
      body: { error: "room memory exceeds the size limit", code: "MEMORY_TOO_LARGE" },
    };
  }
  if (message === "ROOM_NOT_FOUND") {
    return { status: 404, body: { error: "room not found", code: "ROOM_NOT_FOUND" } };
  }
  if (message === "MEMBER_NOT_FOUND") {
    return { status: 404, body: { error: "member not found", code: "MEMBER_NOT_FOUND" } };
  }
  if (
    explicitCode === "HANDLE_CONFLICT" ||
    /UNIQUE constraint failed:\s*group_room_members\.room_id,\s*group_room_members\.handle/i.test(
      message,
    )
  ) {
    return {
      status: 409,
      body: {
        error: "room member handle conflicts with an active member",
        code: "HANDLE_CONFLICT",
      },
    };
  }
  if (err instanceof TypeError || err instanceof RangeError) {
    return { status: 400, body: { error: message, code: "INVALID_ARGUMENT" } };
  }
  if (explicitCode) {
    const status =
      Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 400;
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
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limitBytes) {
      // Oversized payloads are aborted immediately rather than draining an
      // arbitrarily large upload; caller answers 413 PAYLOAD_TOO_LARGE.
      try {
        if (typeof req.destroy === "function") req.destroy();
      } catch {
        // ignore destroy failures
      }
      throw new W9Error("PAYLOAD_TOO_LARGE", "request body exceeds the allowed size", 413);
    }
    chunks.push(buf);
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

const ROOM_WAKEUP_CONTEXT_MAX_CHARS = 12_000;
const MAX_DREAM_MESSAGES = 500;
const DEFAULT_BACKGROUND_LOOP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_SSE_CONNECTIONS = 64;
const DEFAULT_MAX_SSE_BUFFERED_BYTES = 1024 * 1024;

/**
 * True only when the TCP peer itself is loopback. `x-forwarded-for` /
 * `x-real-ip` headers are deliberately ignored (never trusted) so a proxied
 * remote client cannot masquerade as local.
 */
function isLoopbackRemote(req) {
  const addr = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || "")
    .trim()
    .toLowerCase();
  return LOOPBACK_REMOTE_ADDRESSES.has(addr);
}

/**
 * True when the TCP peer is inside Tailscale's CGNAT range (100.64.0.0/10).
 * The tailnet hosts (Mac mini Client 100.64.0.11, MacBook 100.64.0.12)
 * run the local dashboards and are treated like loopback for permissive-mode
 * human actions. Headers are never consulted.
 */
function isTailscaleCgnatRemote(req) {
  const addr = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || "")
    .trim()
    .toLowerCase();
  const m = addr.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
  return a === 100 && b >= 64 && b <= 127;
}

/** Loopback or Tailscale CGNAT — the networks the local dashboards live on. */
function isTrustedHumanNetwork(req) {
  return isLoopbackRemote(req) || isTailscaleCgnatRemote(req);
}

function mapBotRowPublic(row) {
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

/** Idempotently register a bot in `v3_bots` so group-room mentions can be woken. */
export function ensureBotRegistered(storeOrOptions, maybeOptions) {
  let store = null;
  let opts = {};
  if (
    storeOrOptions &&
    typeof storeOrOptions === "object" &&
    (storeOrOptions.db || typeof storeOrOptions.withWriteTx === "function")
  ) {
    store = storeOrOptions;
    opts = isPlainObject(maybeOptions) ? maybeOptions : {};
  } else {
    opts = isPlainObject(storeOrOptions) ? storeOrOptions : {};
    store = opts.store ?? opts.db ?? null;
  }
  if (!store || !store.db || typeof store.db.prepare !== "function") {
    throw new TypeError("ensureBotRegistered requires an open v3 store");
  }
  const botId = String(pick(opts, "botId", "bot_id") ?? "").trim();
  if (!botId) throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
  const nameProvided = typeof opts.name === "string" && opts.name.trim().length > 0;
  const name = nameProvided ? opts.name.trim().slice(0, 200) : botId;
  const roleProvided = typeof opts.role === "string" && opts.role.trim().length > 0;
  const role = roleProvided ? opts.role.trim().slice(0, 200) : "";
  const model =
    typeof opts.model === "string" && opts.model.trim().length > 0
      ? opts.model.trim().slice(0, 200)
      : null;
  const hostIdRaw = pick(opts, "hostId", "host_id");
  const hostId =
    typeof hostIdRaw === "string" && hostIdRaw.trim().length > 0 ? hostIdRaw.trim() : null;
  const statusRaw = pick(opts, "status");
  const status = VALID_BOT_STATUSES.has(statusRaw) ? statusRaw : "ready";
  const nowRaw = Number(pick(opts, "nowMs", "now_ms") ?? NaN);
  const ts = Number.isFinite(nowRaw) ? nowRaw : Date.now();

  const run = (db) => {
    const existing = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(botId);
    if (!existing) {
      const adapterConfig = {};
      if (model) adapterConfig.model = model;
      if (hostId) adapterConfig.hostId = hostId;
      db.prepare(
        `INSERT OR IGNORE INTO v3_bots
           (bot_id, name, role, reports_to, adapter_type, adapter_config_json, status,
            max_concurrent_runs, daily_budget_cents, monthly_budget_cents, signal_coverage,
            created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, NULL, 't3_thread', ?, ?, 1, 0, 0, 'partial', ?, ?)`,
      ).run(botId, name, role, JSON.stringify(adapterConfig), status, ts, ts);
    }
    const row = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(botId);
    if (!row) return null;
    if (existing) {
      // Light-touch refresh: only name/role when explicitly supplied and different.
      const nextName = nameProvided && name !== row.name ? name : row.name;
      const nextRole = roleProvided && role !== row.role ? role : row.role;
      let config = parseJsonSafe(row.adapter_config_json, {});
      if (!isPlainObject(config)) config = {};
      let configChanged = false;
      if (model && config.model !== model) {
        config.model = model;
        configChanged = true;
      }
      if (hostId && config.hostId !== hostId) {
        config.hostId = hostId;
        configChanged = true;
      }
      if (nextName !== row.name || nextRole !== row.role || configChanged) {
        db.prepare(
          "UPDATE v3_bots SET name = ?, role = ?, adapter_config_json = ?, updated_at_ms = ? WHERE bot_id = ?",
        ).run(
          nextName,
          nextRole,
          configChanged ? JSON.stringify(config) : row.adapter_config_json,
          ts,
          botId,
        );
      }
    }
    return mapBotRowPublic(db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(botId));
  };
  return typeof store.withWriteTx === "function" ? store.withWriteTx(run) : run(store.db);
}

/** True when `callerPattern` covers every bot that `requestedPattern` can match. */
function botScopeCovers(callerPattern, requestedPattern) {
  const c = String(callerPattern ?? "");
  const r = String(requestedPattern ?? "");
  if (!r) return false;
  if (c === "*") return true;
  if (c === r) return true;
  return c.endsWith("*") && r.startsWith(c.slice(0, -1));
}

/** Validate a non-empty string field and return the trimmed-free original value. */
function requireRoomString(
  value,
  field,
  { required = true, maxLength = MAX_ROOM_FIELD_LENGTH } = {},
) {
  if (value === undefined || value === null) {
    if (!required) return undefined;
    throw new W9Error("INVALID_INPUT", `${field} must be a non-empty string`, 400);
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new W9Error("INVALID_INPUT", `${field} must be a non-empty string`, 400);
  }
  if (value.length > maxLength) {
    throw new W9Error("INVALID_INPUT", `${field} exceeds maximum length ${maxLength}`, 400);
  }
  return value;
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

/** Create the unified v3 runtime. */
export function createV3Runtime({
  dbPath = ":memory:",
  signingSecret,
  masterSecret: _masterSecret,
  allowedOrigins = [],
  authMode = "permissive",
  localHostName = "w9-gateway",
  localFingerprint = "local",
  syncAndPerf = null,
  now = () => Date.now(),
  executeRoomWakeup = null,
  executeMemoryDream = null,
  enableBackgroundLoops = false,
  backgroundLoopIntervalMs = DEFAULT_BACKGROUND_LOOP_INTERVAL_MS,
  logger = console,
  getAbnormalBots = null,
  maxSseConnections = DEFAULT_MAX_SSE_CONNECTIONS,
  maxSseBufferedBytes = DEFAULT_MAX_SSE_BUFFERED_BYTES,
  allowPrivateWebhooks = false,
  trustedWebhookPeers = [],
  orphanQueuedRunTimeoutMs = 10 * 60 * 1000,
} = {}) {
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const roomWakeupExecutor = typeof executeRoomWakeup === "function" ? executeRoomWakeup : null;
  const memoryDreamExecutor = typeof executeMemoryDream === "function" ? executeMemoryDream : null;
  const backgroundLoopsEnabled = enableBackgroundLoops === true;
  const loopIntervalMs = Math.max(
    10,
    toInt(backgroundLoopIntervalMs, DEFAULT_BACKGROUND_LOOP_INTERVAL_MS),
  );
  const effectiveAuthMode = authMode === "enforce" ? "enforce" : "permissive";
  const startedAtMs = Number(now()) || 0;
  const effectiveLogger = logger && typeof logger === "object" ? logger : null;
  const abnormalBotsSupplier = typeof getAbnormalBots === "function" ? getAbnormalBots : null;
  const sseConnectionLimit = Math.max(1, toInt(maxSseConnections, DEFAULT_MAX_SSE_CONNECTIONS));
  const sseBufferedByteLimit = Math.max(
    1024,
    toInt(maxSseBufferedBytes, DEFAULT_MAX_SSE_BUFFERED_BYTES),
  );

  // Runtime lifecycle flags: once `closed`, background drains / loops stop touching the store.
  let closed = false;
  let backgroundTimer = null;
  const activeDrains = new Set();
  const activeDrainRunIds = new Set();
  /** wakeId -> { roomId, memberId, wakeId, runId, scheduledAtMs } */
  const activeRoomWakeups = new Map();
  /** roomId -> Array<{ memberId, status, reason?, atMs }> (last 20) */
  const recentWakeupOutcomesByRoom = new Map();
  const orphanQueuedTimeoutMs =
    Number.isFinite(Number(orphanQueuedRunTimeoutMs)) && Number(orphanQueuedRunTimeoutMs) > 0
      ? Math.trunc(Number(orphanQueuedRunTimeoutMs))
      : 10 * 60 * 1000;

  const store = openV3Database(dbPath);
  const security = createSecurityManager({
    store,
    signingSecret,
    allowedOrigins,
    authMode: effectiveAuthMode,
    now,
  });
  const streams = createChunkedStreamManager({
    store,
    now,
    maxSseConnections: sseConnectionLimit,
    maxSseBufferedBytes: sseBufferedByteLimit,
  });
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
  const a2a = createA2aTaskEngine({
    store,
    now,
    allowPrivateWebhooks: allowPrivateWebhooks === true,
    trustedPeers: trustedWebhookPeers,
  });
  const adapters = createAdapterRegistry();
  const channelRouter = createChannelRouter({ store, now });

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
    whenIdle,
    runMaintenancePass,
    ensureBotRegistered: (opts) => ensureBotRegistered(store, { nowMs: Number(now()), ...opts }),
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

  const sseClients = new Set();

  function trackSseClient(client) {
    sseClients.add(client);
    return () => sseClients.delete(client);
  }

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
          res.end(
            JSON.stringify({ error: "response serialization failed", code: "INTERNAL_ERROR" }),
          );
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

  function countRows(sql) {
    try {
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

  /** Restricted bot patterns for an authenticated non-wildcard operator-ui device, else null. */
  function restrictedOperatorScope(principal) {
    if (
      !principal ||
      principal.authenticated !== true ||
      principal.role !== PRINCIPAL_ROLES.OPERATOR_UI
    ) {
      return null;
    }
    const bots = Array.isArray(principal.allowedBots) ? principal.allowedBots.map(String) : [];
    if (bots.includes("*")) return null;
    return bots;
  }

  function scopeCoversBot(scope, botKey) {
    if (!Array.isArray(scope)) return true;
    const key = typeof botKey === "string" ? botKey.trim() : "";
    if (!key) return false;
    return scope.some((pattern) => botScopeCovers(pattern, key));
  }

  function scopeCoversAllBots(scope, botKeys) {
    if (!Array.isArray(scope)) return true;
    return botKeys.every((key) => scopeCoversBot(scope, key));
  }

  function resolveStreamBotKey(pathname) {
    const streamMatch = String(pathname || "").match(
      /^\/api\/v3\/streams\/([^/]+)\/(?:events|close)$/,
    );
    if (!streamMatch) return undefined;
    try {
      const stream = streams.getStream(safeDecode(streamMatch[1]));
      return stream?.botKey || undefined;
    } catch {
      return undefined;
    }
  }

  /** Bot key for ACL purposes: path/query/body first, then the stream's owning botKey. */
  function resolveAuthBotKey(method, pathname, url, body) {
    return extractAuthBotKey(method, pathname, url, body) || resolveStreamBotKey(pathname);
  }

  function approvalBotKeyById(approvalId) {
    const id = typeof approvalId === "string" ? approvalId.trim() : "";
    if (!id) return null;
    try {
      const row = store.db.prepare("SELECT bot_key FROM approvals WHERE approval_id = ?").get(id);
      if (row && typeof row.bot_key === "string" && row.bot_key.trim()) return row.bot_key.trim();
    } catch {
      // fall through to the approvals engine
    }
    try {
      const approval = approvals.getApproval(id);
      if (approval && typeof approval.botKey === "string" && approval.botKey.trim())
        return approval.botKey.trim();
    } catch {
      // unknown approval
    }
    return null;
  }

  /** Every bot id that ever belonged to a room (active, muted or removed). */
  function roomMemberBotIds(roomId) {
    try {
      return store.db
        .prepare("SELECT DISTINCT bot_id FROM group_room_members WHERE room_id = ?")
        .all(String(roomId ?? ""))
        .map((row) => (typeof row?.bot_id === "string" ? row.bot_id.trim() : ""))
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  /**
   * A room is in scope only when every bot that belongs (or belonged) to it is
   * covered by the caller's scope; a memberless room holds no other bot's data.
   */
  function roomAccessibleToScope(roomId, scope) {
    if (!Array.isArray(scope)) return true;
    if (!groupRooms.getRoom(roomId)) return false;
    return scopeCoversAllBots(scope, roomMemberBotIds(roomId));
  }

  /** Bot ids a task is associated with: assignee, room members, routine owner and ancestors. */
  function taskBotAssociations(task, depth = 0, seen = new Set()) {
    if (!task || typeof task !== "object" || depth > 8) return [];
    const taskId = task.task_id ?? task.taskId;
    if (typeof taskId === "string" && taskId) {
      if (seen.has(taskId)) return [];
      seen.add(taskId);
    }
    const keys = [];
    const assignee = typeof task.assignee === "string" ? task.assignee.trim() : "";
    if (assignee) keys.push(assignee);
    const roomId =
      typeof task.room_id === "string"
        ? task.room_id
        : typeof task.roomId === "string"
          ? task.roomId
          : "";
    if (roomId) keys.push(...roomMemberBotIds(roomId));
    if (task.origin_kind === "routine" && typeof task.origin_id === "string" && task.origin_id) {
      try {
        const routine = store.db
          .prepare("SELECT bot_id FROM v3_routines WHERE routine_id = ?")
          .get(task.origin_id);
        if (routine?.bot_id) keys.push(String(routine.bot_id));
      } catch {
        // routine may no longer exist
      }
    }
    if (
      task.origin_kind === "group_room" &&
      typeof task.origin_id === "string" &&
      task.origin_id &&
      !roomId
    ) {
      keys.push(...roomMemberBotIds(task.origin_id));
    }
    const parentId = typeof task.parent_task_id === "string" ? task.parent_task_id : "";
    if (parentId) {
      try {
        const parent = store.db.prepare("SELECT * FROM v3_tasks WHERE task_id = ?").get(parentId);
        if (parent) keys.push(...taskBotAssociations(parent, depth + 1, seen));
      } catch {
        // ignore missing parent
      }
    }
    return [...new Set(keys)];
  }

  function taskAccessibleToScope(task, scope) {
    if (!Array.isArray(scope)) return true;
    if (!task || typeof task !== "object") return false;
    return scopeCoversAllBots(scope, taskBotAssociations(task));
  }

  function taskRowById(taskId) {
    try {
      return (
        store.db.prepare("SELECT * FROM v3_tasks WHERE task_id = ?").get(String(taskId ?? "")) ??
        null
      );
    } catch {
      return null;
    }
  }

  function routineBotKey(routineId) {
    if (typeof routineId !== "string" || !routineId.trim()) return null;
    try {
      const row = store.db
        .prepare("SELECT bot_id FROM v3_routines WHERE routine_id = ?")
        .get(routineId.trim());
      return row?.bot_id ? String(row.bot_id) : null;
    } catch {
      return null;
    }
  }

  function reservationHolderId(reservationId) {
    try {
      const row = store.db
        .prepare("SELECT holder_id FROM file_reservations WHERE reservation_id = ?")
        .get(String(reservationId ?? ""));
      return row?.holder_id ? String(row.holder_id) : null;
    } catch {
      return null;
    }
  }

  /**
   * Route-level authorization for restricted operator-ui principals when the
   * generic `authorizeAction` check had no top-level botKey to evaluate.
   * Returns true only when the target resource(s) are provably inside scope.
   */
  function authorizeScopedOperatorRoute(principal, { method, pathname, url, body }) {
    const scope = restrictedOperatorScope(principal);
    if (scope === null) return false;
    const m = String(method || "GET").toUpperCase();
    const path = String(pathname || "/");
    const bodyObj = isPlainObject(body) ? body : {};
    const query = url && typeof url.searchParams?.get === "function" ? url.searchParams : null;

    const approvalActionMatch = path.match(/^\/api\/v3\/approvals\/([^/]+)\/(?:decide|consume)$/);
    if (approvalActionMatch) {
      if (m !== "POST") return false;
      const botKey = approvalBotKeyById(safeDecode(approvalActionMatch[1]));
      return Boolean(botKey) && scopeCoversBot(scope, botKey);
    }
    if (
      m === "GET" &&
      (path === "/api/v3/approvals" ||
        path === "/api/v3/approvals/pending" ||
        path === "/api/v3/approvals/stream")
    ) {
      // Handlers filter lists / SSE snapshots to approvals whose botKey is in scope.
      return true;
    }

    if (path === "/api/v3/rooms") {
      if (m === "GET") return true; // list is filtered to rooms fully inside scope
      if (m === "POST") return true; // creating an empty room associates no other bot
      return false;
    }
    const roomMatch = path.match(/^\/api\/v3\/rooms\/([^/]+)(?:\/(.*))?$/);
    if (roomMatch) {
      const roomId = safeDecode(roomMatch[1]);
      const rest = roomMatch[2] || "";
      if (!roomAccessibleToScope(roomId, scope)) return false;
      if (rest === "members" && m === "POST") {
        // The invited bot itself must be inside the caller's scope.
        const memberBotId = pick(bodyObj, "botId", "bot_id");
        return typeof memberBotId === "string" && scopeCoversBot(scope, memberBotId);
      }
      if (rest.startsWith("members/") && m === "DELETE") {
        const memberId = safeDecode(rest.slice("members/".length));
        try {
          const row = store.db
            .prepare("SELECT bot_id FROM group_room_members WHERE room_id = ? AND member_id = ?")
            .get(roomId, memberId);
          if (row?.bot_id && !scopeCoversBot(scope, row.bot_id)) return false;
        } catch {
          return false;
        }
      }
      return true;
    }

    if ((path === "/api/v3/kanban" || path === "/api/v3/board/kanban") && m === "GET") {
      return true; // handler filters tasks to in-scope associations
    }
    if (path === "/api/v3/tasks/ready" && m === "GET") {
      const assignee = query?.get("assignee");
      if (assignee && !scopeCoversBot(scope, assignee)) return false;
      return true; // handler filters to in-scope assignees when no assignee is given
    }
    if (path === "/api/v3/tasks") {
      if (m !== "POST") return false;
      const assignee = pick(
        bodyObj,
        "assignee",
        "assigneeBotId",
        "assignee_bot_id",
        "assignee_bot",
      );
      if (typeof assignee === "string" && assignee.trim() && !scopeCoversBot(scope, assignee))
        return false;
      const roomId = pick(bodyObj, "roomId", "room_id");
      if (typeof roomId === "string" && roomId.trim() && !roomAccessibleToScope(roomId, scope))
        return false;
      if (pick(bodyObj, "originKind", "origin_kind") === "routine") {
        const botKey = routineBotKey(pick(bodyObj, "originId", "origin_id"));
        if (botKey && !scopeCoversBot(scope, botKey)) return false;
      }
      return true;
    }
    const taskMatch = path.match(/^\/api\/v3\/tasks\/([^/]+)(?:\/([^/]+))?$/);
    if (taskMatch) {
      const taskId = safeDecode(taskMatch[1]);
      const action = taskMatch[2] || "";
      const task = taskRowById(taskId);
      if (!task || !taskAccessibleToScope(task, scope)) return false;
      if (m === "PATCH" && !action) {
        const hasAssignee =
          Object.prototype.hasOwnProperty.call(bodyObj, "assignee") ||
          Object.prototype.hasOwnProperty.call(bodyObj, "assigneeBotId") ||
          Object.prototype.hasOwnProperty.call(bodyObj, "assignee_bot_id") ||
          Object.prototype.hasOwnProperty.call(bodyObj, "assignee_bot");
        if (hasAssignee) {
          const assignee = pick(
            bodyObj,
            "assignee",
            "assigneeBotId",
            "assignee_bot_id",
            "assignee_bot",
          );
          if (typeof assignee === "string" && assignee.trim() && !scopeCoversBot(scope, assignee))
            return false;
        }
      }
      if (action === "dependencies" && m === "POST") {
        const depId = pick(
          bodyObj,
          "dependsOnId",
          "depends_on_id",
          "dependsOnTaskId",
          "dependsOn",
          "depends_on",
        );
        const depTask = depId ? taskRowById(String(depId)) : null;
        if (depTask && !taskAccessibleToScope(depTask, scope)) return false;
      }
      if (action === "unfreeze" && m === "POST") {
        const approvalId = pick(bodyObj, "approvalId", "approval_id");
        if (typeof approvalId === "string" && approvalId.trim()) {
          const botKey = approvalBotKeyById(approvalId.trim());
          if (botKey && !scopeCoversBot(scope, botKey)) return false;
        }
      }
      return true;
    }

    if (path === "/api/v3/bots") {
      if (m === "GET") return true; // handler filters bots to in-scope bot ids
      if (m === "POST") {
        const botId = pick(bodyObj, "botId", "bot_id");
        return typeof botId === "string" && scopeCoversBot(scope, botId);
      }
      return false;
    }

    if (path === "/api/v3/routines") {
      if (m === "GET") {
        const botId = query?.get("botId") || query?.get("bot_id");
        if (botId) return scopeCoversBot(scope, botId);
        return true; // handler filters routines to in-scope bots
      }
      if (m === "POST") {
        const botId = pick(bodyObj, "botId", "bot_id");
        return typeof botId === "string" && scopeCoversBot(scope, botId);
      }
      return false;
    }

    if (path === "/api/v3/reservations") {
      if (m === "GET") return true; // handler filters reservations to in-scope holders
      if (m === "POST") {
        const holderId = pick(bodyObj, "holderId", "holder_id");
        return typeof holderId === "string" && scopeCoversBot(scope, holderId);
      }
      return false;
    }
    const reservationMatch = path.match(/^\/api\/v3\/file-reservations\/([^/]+)$/);
    if (reservationMatch && m === "DELETE") {
      const holderId = reservationHolderId(safeDecode(reservationMatch[1]));
      return Boolean(holderId) && scopeCoversBot(scope, holderId);
    }

    return false;
  }

  function resolveActorIdentity(
    principal,
    body,
    { fallbackRole = "operator-ui", fallbackId = "local-operator" } = {},
  ) {
    if (
      principal &&
      principal.authenticated === true &&
      principal.role &&
      principal.role !== "anonymous"
    ) {
      const id =
        (principal.label && String(principal.label).trim()) || principal.deviceId || principal.role;
      return { resolvedBy: String(id), resolvedRole: String(principal.role) };
    }
    const resolvedRole =
      pick(body, "resolvedRole", "resolved_role", "actorRole", "actor_role") ?? fallbackRole;
    const resolvedBy = pick(body, "resolvedBy", "resolved_by", "actorId", "actor_id") ?? fallbackId;
    return {
      resolvedBy: String(resolvedBy || fallbackId),
      resolvedRole: String(resolvedRole || fallbackRole),
    };
  }

  async function handlePairCode(ctx) {
    // [P1-5] Pairing-code issuance is privileged: only a genuine loopback peer
    // or an already-authenticated operator principal may mint codes.
    // Anonymous remote callers (e.g. Tailscale 100.x) are rejected even in
    // permissive auth mode.
    const caller = ctx.principal;
    const isLoopback = isLoopbackRemote(ctx.req);
    const authenticatedOperator = Boolean(
      caller &&
      caller.authenticated === true &&
      caller.role &&
      caller.role !== "anonymous" &&
      PAIR_CODE_ALLOWED_ROLES.has(String(caller.role)),
    );
    if (!isLoopback && !authenticatedOperator) {
      throw new W9Error(
        "PAIR_CODE_FORBIDDEN",
        "pair-code issuance requires loopback or authenticated operator",
        403,
      );
    }
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const role = String(pick(body, "role") ?? PRINCIPAL_ROLES.OPERATOR_UI);
    if (!VALID_PRINCIPAL_ROLES.has(role)) {
      throw new W9Error("INVALID_ROLE", `unsupported principal role: ${role}`, 400);
    }
    const callerBots = Array.isArray(caller?.allowedBots) ? caller.allowedBots.map(String) : [];
    const callerIsWildcard = callerBots.includes("*");

    // [P1-5] Remote callers cannot escalate scope or mint machine principals
    // beyond what their own device was granted.
    if (!isLoopback) {
      if (!callerIsWildcard) {
        if (!RESTRICTED_DEVICE_MINTABLE_ROLES.has(role)) {
          throw new W9Error(
            "PAIR_CODE_SCOPE_EXCEEDED",
            `a restricted device may only mint ${[...RESTRICTED_DEVICE_MINTABLE_ROLES].join("/")} pairing codes`,
            403,
            { role, callerRole: caller?.role ?? null },
          );
        }
      } else if (
        MACHINE_PRINCIPAL_ROLES.has(role) &&
        !PAIR_CODE_ALLOWED_ROLES.has(String(caller?.role))
      ) {
        throw new W9Error(
          "PAIR_CODE_FORBIDDEN",
          "machine-role pairing codes require loopback or a wildcard operator",
          403,
          { role, callerRole: caller?.role ?? null },
        );
      }
    }

    const requestedBotsRaw = pick(body, "allowedBots", "allowed_bots");
    let rawBots;
    if (requestedBotsRaw === undefined) {
      // Default: loopback/wildcard callers may mint "*"; a restricted remote
      // caller inherits its own scope instead of silently escalating.
      rawBots = !isLoopback && !callerIsWildcard ? [...callerBots] : ["*"];
    } else {
      rawBots = requestedBotsRaw;
    }
    if (!Array.isArray(rawBots) || rawBots.some((b) => typeof b !== "string")) {
      throw new W9Error("INVALID_ARGUMENT", "allowedBots must be an array of strings", 400);
    }
    if (!isLoopback && !callerIsWildcard) {
      const exceeds = rawBots.some((requested) => {
        if (requested === "*") return true;
        return !callerBots.some((granted) => botScopeCovers(granted, requested));
      });
      if (exceeds) {
        throw new W9Error(
          "PAIR_CODE_SCOPE_EXCEEDED",
          "requested allowedBots exceeds the caller's own bot scope",
          403,
          { requested: rawBots, granted: callerBots },
        );
      }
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
      if (result.retryAfterMs)
        headers["Retry-After"] = String(Math.ceil(result.retryAfterMs / 1000));
      sendError(
        ctx.res,
        status,
        result.code || "PAIRING_INVALID",
        "pairing failed",
        undefined,
        headers,
      );
      return;
    }
    const { ok: _ok, ...issued } = result;
    sendJson(ctx.res, 200, issued, { raw: true });
  }

  async function handleSseTicket(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const ttlMs = toInt(pick(body, "ttlMs", "ttl_ms"), 60_000);
    const principal =
      ctx.principal && ctx.principal.authenticated
        ? ctx.principal
        : { role: "anonymous", allowedBots: [], authenticated: false };
    const issued = security.issueSseTicket(principal, { clientIp: ctx.clientIp, ttlMs });
    sendJson(ctx.res, 201, issued, { raw: true });
  }

  async function handleRevoke(ctx) {
    // [P2-6] Device revocation is privileged: loopback, or an authenticated
    // operator-ui principal. Revoking ALL devices requires loopback or a
    // wildcard operator so a restricted device cannot lock out the fleet.
    const caller = ctx.principal;
    const isLoopback = isLoopbackRemote(ctx.req);
    const authenticatedOperator = Boolean(
      caller &&
      caller.authenticated === true &&
      caller.role &&
      caller.role !== "anonymous" &&
      PAIR_CODE_ALLOWED_ROLES.has(String(caller.role)),
    );
    if (!isLoopback && !authenticatedOperator) {
      throw new W9Error(
        "REVOKE_FORBIDDEN",
        "device revocation requires loopback or an authenticated operator",
        403,
      );
    }
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const callerBots = Array.isArray(caller?.allowedBots) ? caller.allowedBots.map(String) : [];
    const callerIsWildcard = callerBots.includes("*");
    // [P1-1] A restricted operator-ui device (non-loopback, non-wildcard) may
    // never revoke the fleet or an out-of-scope device, and a single-device
    // revoke never bumps the global policy_generation.
    const restricted = !isLoopback && !callerIsWildcard;
    if (toBool(pick(body, "all"), false)) {
      if (restricted) {
        throw new W9Error(
          "REVOKE_FORBIDDEN",
          "revoking all devices requires loopback or a wildcard operator",
          403,
        );
      }
      sendJson(ctx.res, 200, security.revokeAllDevices());
      return;
    }
    const deviceId = pick(body, "deviceId", "device_id");
    if (typeof deviceId !== "string" || !deviceId.trim()) {
      throw new W9Error("INVALID_ARGUMENT", "deviceId is required (or pass all: true)", 400);
    }
    const targetId = deviceId.trim();
    if (restricted) {
      // Only an existing operator-ui device whose allowedBots is a subset of
      // the caller's own scope may be revoked. Unknown IDs, wildcard devices,
      // non-operator devices and out-of-scope devices are all refused.
      const target = typeof security.getDevice === "function" ? security.getDevice(targetId) : null;
      const targetBots = Array.isArray(target?.allowedBots) ? target.allowedBots.map(String) : [];
      // [B11-001] Use scope coverage (e.g. caller `kckj:*` covers target `kckj:foo`)
      // instead of exact Set membership, while still refusing wildcard targets.
      const withinScope =
        Boolean(target) &&
        String(target.role) === PRINCIPAL_ROLES.OPERATOR_UI &&
        targetBots.every(
          (entry) => entry !== "*" && callerBots.some((granted) => botScopeCovers(granted, entry)),
        );
      if (!withinScope) {
        throw new W9Error(
          "REVOKE_FORBIDDEN",
          "restricted operator may only revoke in-scope operator-ui devices",
          403,
        );
      }
    }
    sendJson(ctx.res, 200, security.revokeDevice(targetId));
  }

  async function handleCreateStream(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const streamId = String(pick(body, "streamId", "stream_id") ?? randomId("str", 10));
    const botKey = pick(body, "botKey", "bot_key");
    const sessionId = pick(body, "sessionId", "session_id") ?? "default";
    const metadata = pick(body, "metadata") ?? {};
    if (!isPlainObject(metadata))
      throw new W9Error("INVALID_ARGUMENT", "metadata must be an object", 400);
    const stream = streams.createStream({ streamId, botKey, sessionId, metadata });
    sendJson(ctx.res, 201, { stream });
  }

  async function handleActiveStream(ctx) {
    const botKey = ctx.url.searchParams.get("botKey") || ctx.url.searchParams.get("bot_key");
    if (!botKey) throw new W9Error("INVALID_ARGUMENT", "botKey is required", 400);
    const sessionId =
      ctx.url.searchParams.get("sessionId") || ctx.url.searchParams.get("session_id") || "default";
    const stream = streams.getActiveStream(botKey, sessionId);
    sendJson(ctx.res, 200, { stream: stream ?? null });
  }

  async function handleAppendStreamEvent(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : (ctx.body ?? {});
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
    if (sseClients.size >= sseConnectionLimit) {
      throw new W9Error(
        "SSE_CAPACITY_EXCEEDED",
        `too many SSE connections (limit ${sseConnectionLimit})`,
        503,
      );
    }
    // The stream manager writes SSE frames itself, so wrap res.write to run the
    // same sensitive-field redaction as every JSON response on each `data:` line.
    const originalWrite = ctx.res.write.bind(ctx.res);
    ctx.res.write = function redactingWrite(chunk, ...rest) {
      try {
        const text =
          typeof chunk === "string"
            ? chunk
            : Buffer.isBuffer(chunk)
              ? chunk.toString("utf8")
              : null;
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

  async function handleCreateBot(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const botId = String(pick(body, "botId", "bot_id") ?? "").trim();
    if (!botId) throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    const name = String(pick(body, "name") ?? "").trim();
    if (!name) throw new W9Error("INVALID_BOT_NAME", "name is required", 400);
    const role = String(pick(body, "role") ?? "").trim();
    const reportsToRaw = pick(body, "reportsTo", "reports_to");
    const reportsTo =
      reportsToRaw === undefined || reportsToRaw === null || reportsToRaw === ""
        ? null
        : String(reportsToRaw);
    const adapterType = String(pick(body, "adapterType", "adapter_type") ?? "t3_thread");
    const adapterConfig = pick(body, "adapterConfig", "adapter_config") ?? {};
    if (!isPlainObject(adapterConfig))
      throw new W9Error("INVALID_ARGUMENT", "adapterConfig must be an object", 400);
    const status = String(pick(body, "status") ?? "ready");
    if (!VALID_BOT_STATUSES.has(status)) {
      throw new W9Error("INVALID_BOT_STATUS", `unsupported bot status: ${status}`, 400);
    }
    const maxConcurrentRuns = toInt(pick(body, "maxConcurrentRuns", "max_concurrent_runs"), 1);
    if (maxConcurrentRuns < 1)
      throw new W9Error("INVALID_ARGUMENT", "maxConcurrentRuns must be >= 1", 400);
    const dailyBudgetCents = toInt(pick(body, "dailyBudgetCents", "daily_budget_cents"), 0);
    const monthlyBudgetCents = toInt(pick(body, "monthlyBudgetCents", "monthly_budget_cents"), 0);
    if (dailyBudgetCents < 0 || monthlyBudgetCents < 0) {
      throw new W9Error("INVALID_BUDGET", "budget values must be non-negative", 400);
    }
    const signalCoverage = String(pick(body, "signalCoverage", "signal_coverage") ?? "partial");
    if (!VALID_SIGNAL_COVERAGE.has(signalCoverage)) {
      throw new W9Error(
        "INVALID_SIGNAL_COVERAGE",
        `unsupported signalCoverage: ${signalCoverage}`,
        400,
      );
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
    // [B11-003] Restricted operator-ui only lists bots inside its scope.
    const scope = restrictedOperatorScope(ctx.principal);
    const bots = listBots().filter((bot) => scopeCoversBot(scope, bot?.botId));
    sendJson(ctx.res, 200, { bots });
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
    const enabledOnly = toBool(
      ctx.url.searchParams.get("enabledOnly") ?? ctx.url.searchParams.get("enabled_only"),
      false,
    );
    // [B11-003] Restricted operator-ui only lists routines owned by in-scope bots.
    const scope = restrictedOperatorScope(ctx.principal);
    const list = routines
      .listRoutines({ botId, enabledOnly })
      .filter((routine) => scopeCoversBot(scope, routine?.botId ?? routine?.bot_id));
    sendJson(ctx.res, 200, { routines: list });
  }

  async function handleTickRoutines(ctx) {
    const result = await routines.tickDueRoutines();
    sendJson(ctx.res, 200, result);
  }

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
    // [B11-003] Restricted operator-ui only sees approvals of bots inside its scope.
    const scope = restrictedOperatorScope(ctx.principal);
    const pending = approvals
      .listPendingForSession(sessionKey)
      .filter((approval) => scopeCoversBot(scope, approval?.botKey));
    sendJson(ctx.res, 200, { sessionKey, approvals: pending, count: pending.length });
  }

  /**
   * `GET /api/v3/approvals?status=pending&sessionKey=...` (frontend `listPendingApprovals`).
   * With a session key this is identical to `/api/v3/approvals/pending`; without one it
   * lists every unexpired approval matching the requested status (default: pending).
   */
  async function handleListApprovals(ctx) {
    const APPROVALS_LIST_LIMIT = 200;
    const scope = restrictedOperatorScope(ctx.principal);
    const sessionKey = approvalSessionKeyFromQuery(ctx.url);
    if (sessionKey) {
      const pending = approvals
        .listPendingForSession(sessionKey)
        .filter((approval) => scopeCoversBot(scope, approval?.botKey))
        .slice(0, APPROVALS_LIST_LIMIT);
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
          "SELECT approval_id FROM approvals WHERE status = 'pending' AND expires_at_ms >= ? ORDER BY created_at_ms ASC, approval_id ASC LIMIT ?",
        )
        .all(nowMs, APPROVALS_LIST_LIMIT)
        .map((r) => r.approval_id);
      const list = [];
      for (const id of ids) {
        try {
          const approval = approvals.getApproval(id);
          if (approval && scopeCoversBot(scope, approval.botKey)) list.push(approval);
        } catch {
          // skip
        }
      }
      sendJson(ctx.res, 200, { sessionKey: null, status, approvals: list, count: list.length });
      return;
    }
    const ids = store.db
      .prepare(
        "SELECT approval_id FROM approvals WHERE status = ? ORDER BY created_at_ms ASC, approval_id ASC LIMIT ?",
      )
      .all(status, APPROVALS_LIST_LIMIT)
      .map((r) => r.approval_id);
    const list = [];
    for (const id of ids) {
      try {
        const approval = approvals.getApproval(id);
        if (approval && scopeCoversBot(scope, approval.botKey)) list.push(approval);
      } catch {
        // skip
      }
    }
    sendJson(ctx.res, 200, { sessionKey: null, status, approvals: list, count: list.length });
  }

  async function handleDecideApproval(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const humanActor = isPlainObject(body.humanActor)
      ? body.humanActor
      : isPlainObject(body.human_actor)
        ? body.human_actor
        : null;
    // [P1 security] Only a human actor may decide approvals.
    //  - enforce mode: a strictly authenticated human-role principal is required.
    const principal = ctx.principal;
    const authenticated = principal?.authenticated === true;
    const principalRole = authenticated ? String(principal.role ?? "") : "";
    const authenticatedHuman =
      authenticated &&
      principalRole &&
      principalRole !== "anonymous" &&
      HUMAN_ROLES.has(principalRole);
    if (
      authenticated &&
      principalRole &&
      principalRole !== "anonymous" &&
      !HUMAN_ROLES.has(principalRole)
    ) {
      throw new W9Error(
        "HUMAN_ACTOR_REQUIRED",
        `role ${principalRole || "unknown"} may not decide approvals`,
        403,
      );
    }
    if (!authenticatedHuman) {
      if (effectiveAuthMode === "enforce") {
        throw new W9Error(
          "HUMAN_ACTOR_REQUIRED",
          "an authenticated human principal is required to decide approvals",
          403,
        );
      }
      if (!isTrustedHumanNetwork(ctx.req)) {
        throw new W9Error(
          "HUMAN_ACTOR_REQUIRED",
          "approval decisions from anonymous callers outside loopback/Tailscale are forbidden",
          403,
        );
      }
    }
    // [P2-6] An authenticated principal's role/identity can never be overridden
    // by body-supplied `resolvedRole` / `humanActor.role` escalation.
    if (authenticatedHuman) {
      const role = principalRole;
      const actorId = String(
        (principal.label && String(principal.label).trim()) || principal.deviceId || role,
      );
      const result = approvals.decideApproval({
        approvalId: ctx.params.id,
        decision: pick(body, "decision"),
        resolvedBy: actorId,
        resolvedRole: role,
        expectedRequestBinding:
          pick(body, "expectedRequestBinding", "expected_request_binding") ?? null,
        expectedRuntimeEpoch:
          pick(
            body,
            "expectedRuntimeEpoch",
            "expected_runtime_epoch",
            "expectedVersion",
            "expected_version",
          ) ?? null,
        terminalReason: pick(body, "terminalReason", "terminal_reason") ?? null,
      });
      return sendDecideApprovalResult(ctx, result);
    }
    const identityBody = humanActor
      ? {
          ...body,
          resolvedBy: pick(body, "resolvedBy", "resolved_by") ?? pick(humanActor, "id"),
          resolvedRole: pick(body, "resolvedRole", "resolved_role") ?? pick(humanActor, "role"),
        }
      : body;
    const { resolvedBy, resolvedRole } = resolveActorIdentity(ctx.principal, identityBody);
    // Reject machine roles self-reporting as a human in permissive mode.
    if (!HUMAN_ROLES.has(String(resolvedRole))) {
      throw new W9Error(
        "HUMAN_ACTOR_REQUIRED",
        `role ${resolvedRole || "unknown"} may not decide approvals`,
        403,
      );
    }
    const explicitRoleRaw = pick(identityBody, "role", "humanRole", "human_role");
    if (
      explicitRoleRaw !== undefined &&
      explicitRoleRaw !== null &&
      String(explicitRoleRaw).trim() !== "" &&
      !HUMAN_ROLES.has(String(explicitRoleRaw).trim())
    ) {
      throw new W9Error(
        "HUMAN_ACTOR_REQUIRED",
        `role ${explicitRoleRaw} may not decide approvals`,
        403,
      );
    }
    const result = approvals.decideApproval({
      approvalId: ctx.params.id,
      decision: pick(body, "decision"),
      resolvedBy,
      resolvedRole,
      expectedRequestBinding:
        pick(body, "expectedRequestBinding", "expected_request_binding") ?? null,
      expectedRuntimeEpoch:
        pick(
          body,
          "expectedRuntimeEpoch",
          "expected_runtime_epoch",
          "expectedVersion",
          "expected_version",
        ) ?? null,
      terminalReason: pick(body, "terminalReason", "terminal_reason") ?? null,
    });
    return sendDecideApprovalResult(ctx, result);
  }

  function sendDecideApprovalResult(ctx, result) {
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
        : (pick(body, "consumedBy", "consumed_by") ?? identity.resolvedBy);
    const expectedRequestBinding = pick(
      body,
      "expectedRequestBinding",
      "expected_request_binding",
      "requestBinding",
      "request_binding",
    );
    const result = approvals.consumeAllowOnce(ctx.params.id, {
      consumedBy,
      expectedRequestBinding,
    });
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
    const sessionKey =
      ctx.url.searchParams.get("sessionKey") || ctx.url.searchParams.get("session_key");
    if (!sessionKey) throw new W9Error("INVALID_ARGUMENT", "sessionKey is required", 400);
    if (sseClients.size >= sseConnectionLimit) {
      throw new W9Error(
        "SSE_CAPACITY_EXCEEDED",
        `too many SSE connections (limit ${sseConnectionLimit})`,
        503,
      );
    }
    const res = ctx.res;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write(": connected\n\n");

    // Always converge first: every new connection (initial or reconnect)
    // receives the authoritative pending-card snapshot as a `resync` event so
    // cards decided on another client while this one was offline disappear.
    // [B11-003] Restricted operator-ui streams only approvals inside its scope.
    const streamScope = restrictedOperatorScope(ctx.principal);
    let pendingSnapshot = [];
    try {
      pendingSnapshot = approvals
        .listPendingForSession(sessionKey)
        .filter((approval) => scopeCoversBot(streamScope, approval?.botKey));
    } catch {
      pendingSnapshot = [];
    }
    try {
      const resyncPayload = redactValue({
        type: "resync",
        sessionKey,
        approvals: pendingSnapshot,
        count: pendingSnapshot.length,
        atMs: Number(now()),
      });
      res.write(`event: resync\ndata: ${JSON.stringify(resyncPayload)}\n\n`);
    } catch {
      // A broken socket must never crash the handler.
    }

    let closed = false;
    let unsubscribe = () => {};
    let client = null;
    const isSlowClient = () => Number(res.writableLength) > sseBufferedByteLimit;
    const dropSlowClient = () => {
      try {
        if (client) client.close();
        else clearInterval(timer);
      } catch {
        // ignore
      }
      try {
        if (typeof res.destroy === "function" && !res.destroyed) res.destroy();
      } catch {
        // ignore
      }
    };
    const timer = setInterval(() => {
      if (!closed && !res.writableEnded && !res.destroyed) {
        try {
          res.write(": heartbeat\n\n");
          if (isSlowClient()) dropSlowClient();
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
    client = {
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

    unsubscribe = approvals.subscribeApprovals(
      sessionKey,
      (event) => {
        if (closed || res.writableEnded || res.destroyed) return;
        // [B11-003] Never leak live approval events for bots outside a restricted operator's scope.
        if (!scopeCoversBot(streamScope, event?.approval?.botKey ?? event?.botKey)) return;
        try {
          const payload = redactValue(event);
          const idPart = `${event.approvalId ?? "approval"}:${event.revision ?? 0}`;
          res.write(
            `id: ${idPart}\nevent: ${event.type || "session.approval"}\ndata: ${JSON.stringify(payload)}\n\n`,
          );
          if (isSlowClient()) dropSlowClient();
        } catch {
          // A broken socket must never break other subscribers.
        }
      },
      { replay: false },
    );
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

  /**
   * Schedule a non-blocking drain of one queued room wakeup. The promise is
   * tracked so `close()`/tests can observe in-flight work; failures are swallowed
   * (never an unhandledRejection).
   */
  const ROOM_WAKEUP_RECENT_OUTCOMES_LIMIT = 20;

  function recordWakeupOutcome(roomId, memberId, status, reason = null) {
    if (!roomId || !memberId) return;
    const key = String(roomId);
    let list = recentWakeupOutcomesByRoom.get(key);
    if (!list) {
      list = [];
      recentWakeupOutcomesByRoom.set(key, list);
    }
    const entry = { memberId: String(memberId), status, atMs: Number(now()) };
    if (reason !== null && reason !== undefined && reason !== "") entry.reason = String(reason);
    list.push(entry);
    if (list.length > ROOM_WAKEUP_RECENT_OUTCOMES_LIMIT) {
      list.splice(0, list.length - ROOM_WAKEUP_RECENT_OUTCOMES_LIMIT);
    }
  }

  function getRecentWakeupOutcomes(roomId) {
    const list = recentWakeupOutcomesByRoom.get(String(roomId));
    return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
  }

  function getRoomActiveWakeups(roomId) {
    const key = String(roomId);
    const members = [];
    const seen = new Set();
    const add = (memberId) => {
      if (!memberId) return;
      const id = String(memberId);
      if (seen.has(id)) return;
      seen.add(id);
      members.push(id);
    };
    for (const entry of activeRoomWakeups.values()) {
      if (entry.roomId === key) add(entry.memberId);
    }
    try {
      const rows = store.db
        .prepare(
          "SELECT wake_id, bot_id, status, payload_json FROM wakeup_requests WHERE reason = 'room_mention' AND status IN ('queued', 'deferred') ORDER BY requested_at_ms ASC, wake_id ASC",
        )
        .all();
      for (const row of rows) {
        const payload = parseJsonSafe(row.payload_json, {});
        if (!payload || payload.roomId !== key) continue;
        add(payload.memberId);
      }
    } catch {
      // DB lookup is additive; in-memory active drains still answer.
    }
    return members;
  }

  function scheduleRoomWakeupDrain(args) {
    if (closed || !roomWakeupExecutor) return;
    const wakeId = args?.wakeId ?? null;
    if (wakeId && args?.roomId && args?.memberId) {
      activeRoomWakeups.set(wakeId, {
        roomId: String(args.roomId),
        memberId: String(args.memberId),
        wakeId,
        runId: args?.runId ?? null,
        scheduledAtMs: Number(now()),
      });
    }
    if (args?.runId) activeDrainRunIds.add(args.runId);
    const tracked = Promise.resolve()
      .then(() => drainRoomWakeup(args))
      .catch(() => {})
      .finally(() => {
        activeDrains.delete(tracked);
        if (wakeId) activeRoomWakeups.delete(wakeId);
        if (args?.runId) activeDrainRunIds.delete(args.runId);
      });
    activeDrains.add(tracked);
  }

  /**
   * When `releaseAndDrain` promotes a deferred room_mention wakeup into a fresh
   * queued Run, immediately resume its drain. Without this, a busy bot's
   * concurrent @mention would sit in `queued` forever.
   */
  function schedulePromotedRoomWakeup(promoted, fallback = {}) {
    if (closed || !promoted || !promoted.wakeup || promoted.wakeup.reason !== "room_mention")
      return false;
    const wakeup = promoted.wakeup;
    const payload = parseJsonSafe(wakeup.payload_json, {});
    const roomId = payload?.roomId ?? fallback.roomId ?? null;
    const memberId = payload?.memberId ?? fallback.memberId ?? null;
    const wakeId = promoted.wakeId ?? wakeup.wake_id ?? null;
    const runId = promoted.runId ?? promoted.run?.run_id ?? null;
    const promotedBotId = wakeup.bot_id ?? fallback.botId ?? null;
    if (!roomId || !memberId || !wakeId || !runId || !promotedBotId) return false;
    let triggerMessage = null;
    const triggerMessageId = payload?.triggerMessageId ?? payload?.messageId ?? null;
    const triggerSeq = payload?.seq ?? null;
    try {
      if (triggerMessageId) {
        triggerMessage = mapRoomMessageRow(
          store.db
            .prepare("SELECT * FROM group_room_messages WHERE room_id = ? AND message_id = ?")
            .get(roomId, triggerMessageId),
        );
      }
      if (!triggerMessage && triggerSeq !== null && triggerSeq !== undefined) {
        triggerMessage = mapRoomMessageRow(
          store.db
            .prepare("SELECT * FROM group_room_messages WHERE room_id = ? AND seq = ?")
            .get(roomId, Number(triggerSeq)),
        );
      }
    } catch {
      triggerMessage = null;
    }
    const hopRaw = Number(payload?.hopCount ?? 0);
    scheduleRoomWakeupDrain({
      roomId,
      memberId,
      botId: promotedBotId,
      wakeId,
      runId,
      triggerMessage,
      chainId: typeof payload?.chainId === "string" ? payload.chainId : null,
      hopCount: Number.isInteger(hopRaw) && hopRaw >= 0 ? hopRaw : 0,
    });
    return true;
  }

  /** Wait until every in-flight background room drain (including chained hops) settles. */
  async function whenIdle() {
    while (activeDrains.size > 0) {
      await Promise.allSettled(activeDrains);
    }
  }

  /**
   * Drain a single queued room wakeup end-to-end:
   *   claim run → budget pre-flight → pack incremental context → executeRoomWakeup
   *   → post reply back into the room → optionally chain next hop → finalize run → record cost.
   * Never throws; returns a summary object for observability.
   */
  async function drainRoomWakeup({
    roomId,
    memberId,
    botId,
    wakeId,
    runId,
    triggerMessage = null,
    chainId = null,
    hopCount = 0,
  }) {
    if (closed || !roomWakeupExecutor)
      return { runId, status: "skipped", reason: "closed_or_unwired" };
    try {
      wakeQueue.markRunRunning(runId);
    } catch {
      // Run was cancelled / already claimed — nothing to execute.
      recordWakeupOutcome(roomId, memberId, "failed", "run_not_runnable");
      return { runId, status: "skipped", reason: "run_not_runnable" };
    }

    let finalStatus = "failed";
    let errorText = null;
    let usage = null;
    let model = null;
    let postedSeq = null;
    let pendingHop = null;
    let budgetReserved = false;
    let outcomeStatus = "failed";
    let outcomeReason = null;
    try {
      if (closed) {
        finalStatus = "cancelled";
        errorText = "runtime_closed";
      }

      // Budget pre-flight: only enforced when the bot has a configured cap;
      // bots without limits are allowed through untouched.
      let budgetBlockedReason = null;
      if (!closed) {
        try {
          const bstatus = budget.getBudgetStatus(botId);
          const hasCap =
            Number(bstatus?.dailyBudgetCents) > 0 || Number(bstatus?.monthlyBudgetCents) > 0;
          if (hasCap) {
            const reserve = budget.reserveBudget({ botId, runId });
            if (reserve?.allowed) budgetReserved = true;
            else budgetBlockedReason = reserve?.reason || "budget_exceeded";
          }
        } catch {
          // Best-effort: an unreadable budget status must not block the wakeup.
        }
      }

      if (budgetBlockedReason) {
        throw new W9Error("BUDGET_BLOCKED", `budget blocked: ${budgetBlockedReason}`, 409);
      }

      const memberRow = closed
        ? null
        : store.db
            .prepare("SELECT * FROM group_room_members WHERE room_id = ? AND member_id = ?")
            .get(roomId, memberId);
      if (!closed && !memberRow) {
        throw new W9Error("MEMBER_NOT_FOUND", `member not found: ${memberId}`, 404);
      }
      const member = memberRow ? mapRoomMemberRow(memberRow) : null;

      // Incremental group context (also advances this member's delivery cursor).
      // ROSTER is included on every wakeup by packIncrementalContext.
      let contextText = "";
      let roster = null;
      let leaderMemberId = null;
      if (!closed && member) {
        try {
          const packed = groupRooms.packIncrementalContext(roomId, memberId);
          if (typeof packed?.context === "string") contextText = packed.context;
          if (Array.isArray(packed?.roster)) roster = packed.roster;
          leaderMemberId = packed?.leaderMemberId ?? null;
          if (contextText.length > ROOM_WAKEUP_CONTEXT_MAX_CHARS) {
            contextText = contextText.slice(0, ROOM_WAKEUP_CONTEXT_MAX_CHARS);
          }
        } catch {
          contextText = "";
        }
        if (!roster && typeof groupRooms.getRoster === "function") {
          try {
            const built = groupRooms.getRoster(roomId);
            roster = built?.members ?? null;
            leaderMemberId = built?.leaderMemberId ?? leaderMemberId;
          } catch {
            roster = null;
          }
        }
      }

      let result = null;
      if (closed) {
        finalStatus = "cancelled";
        errorText = "runtime_closed";
      } else {
        result = await roomWakeupExecutor({
          roomId,
          member,
          botId,
          wakeId,
          runId,
          message: triggerMessage,
          contextText,
          roster,
          leaderMemberId,
        });
      }

      if (result && typeof result === "object") {
        if (isPlainObject(result.usage)) usage = result.usage;
        if (typeof result.model === "string" && result.model.trim()) model = result.model.trim();
      }
      const replyText = typeof result?.replyText === "string" ? result.replyText.trim() : "";

      if (closed) {
        errorText = "runtime_closed";
        outcomeStatus = "failed";
        outcomeReason = "runtime_closed";
      } else if (!replyText) {
        // Executor chose to stay silent (e.g. null reply): run completes quietly.
        finalStatus = "succeeded";
        outcomeStatus = "suppressed";
        outcomeReason = "empty_reply";
      } else if (isNoReplyOnly(replyText)) {
        // Loose `[[NO_REPLY]]` recognition (wrapped in backticks/punctuation/
        // whitespace): never post the marker into the room.
        finalStatus = "succeeded";
        outcomeStatus = "suppressed";
        outcomeReason = "no_reply_marker";
      } else {
        const nextHop =
          (Number.isInteger(Number(hopCount)) && Number(hopCount) >= 0 ? Number(hopCount) : 0) + 1;
        const effectiveChainId =
          typeof chainId === "string" && chainId.trim() ? chainId.trim() : String(roomId);
        const postResult = groupRooms.postMessage(roomId, {
          senderType: "agent",
          senderMemberId: memberId,
          senderName: member?.displayName || memberId,
          content: replyText,
          chainId: effectiveChainId,
          hopCount: nextHop,
          metadata: {
            botId,
            wakeId,
            runId,
            inReplyTo: triggerMessage?.messageId ?? null,
            inReplyToSeq: triggerMessage?.seq ?? null,
          },
        });
        postedSeq = postResult?.seq ?? null;
        finalStatus = "succeeded";
        if (postResult?.rejected) {
          outcomeStatus = "suppressed";
          outcomeReason = postResult.reason ?? "rejected";
        } else if (postResult?.suppressed) {
          outcomeStatus = "suppressed";
          outcomeReason = postResult.noReply ? "no_reply_marker" : "suppressed";
        } else {
          outcomeStatus = "replied";
        }

        // Chained hop: only when the reply mentioned another bot, LoopGuard admitted it
        // and relay is not paused (max_agent_hops not exceeded). Enqueued after this
        // run is finalized so a returning chain never races its own concurrency slot.
        if (
          !postResult?.rejected &&
          !postResult?.suppressed &&
          postResult?.relayPaused !== true &&
          Array.isArray(postResult?.wakeTargets) &&
          postResult.wakeTargets.length > 0
        ) {
          pendingHop = { postResult, chainId: effectiveChainId, hopCount: nextHop };
        }
      }
    } catch (err) {
      finalStatus = "failed";
      errorText =
        err instanceof W9Error
          ? `${err.code}: ${err.message}`
          : String(err?.message ?? err ?? "room wakeup failed");
      outcomeStatus = "failed";
      outcomeReason = errorText;
    }

    if (closed) {
      recordWakeupOutcome(roomId, memberId, outcomeStatus, outcomeReason ?? errorText);
      return { runId, status: finalStatus, error: errorText, postedSeq };
    }
    try {
      // Usage accounting (only when the executor reported cost / token figures).
      // Accepts both camelCase/snake_case and OpenAI `prompt_tokens` / `completion_tokens`.
      if (usage) {
        const costUsdRaw = usage.costUsd ?? usage.cost_usd;
        const costUsd = Number(costUsdRaw);
        const hasCost = costUsdRaw !== undefined && costUsdRaw !== null && Number.isFinite(costUsd);
        const inputTokens =
          Number(
            usage.inputTokens ??
              usage.input_tokens ??
              usage.promptTokens ??
              usage.prompt_tokens ??
              0,
          ) || 0;
        const outputTokens =
          Number(
            usage.outputTokens ??
              usage.output_tokens ??
              usage.completionTokens ??
              usage.completion_tokens ??
              0,
          ) || 0;
        const costCentsRaw = usage.costCents ?? usage.cost_cents;
        const costCents =
          costCentsRaw !== undefined &&
          costCentsRaw !== null &&
          Number.isFinite(Number(costCentsRaw))
            ? Math.max(0, Math.round(Number(costCentsRaw)))
            : hasCost
              ? Math.max(0, Math.round(costUsd * 100))
              : 0;
        if (hasCost || costCentsRaw != null || inputTokens > 0 || outputTokens > 0) {
          budget.recordCostAndCheckHardStop({
            botId,
            runId,
            provider: String(usage.provider ?? "room_wakeup"),
            model: model || (typeof usage.model === "string" ? usage.model : ""),
            inputTokens,
            outputTokens,
            costCents,
            idempotencyKey: `room_wakeup:${runId}`,
          });
        }
      }
    } catch {
      // Cost accounting must never break run finalization.
    }
    let released = false;
    let drained = null;
    try {
      drained = wakeQueue.releaseAndDrain(runId, {
        finalStatus,
        usage: usage ?? (errorText ? { error: errorText } : null),
      });
      released = true;
    } catch {
      // Run already finalized elsewhere — fall through to the reservation sweep.
    }
    // Guarantee the pre-flight reservation never lingers on the run row even if
    // releaseAndDrain failed (e.g. the run was finalized by another path).
    try {
      store.db
        .prepare("UPDATE bot_runs SET reserved_cents = 0 WHERE run_id = ? AND reserved_cents <> 0")
        .run(runId);
    } catch {
      // Best-effort: never break the drain result.
    }
    // A busy bot's concurrent @mention was deferred; once this run releases, the
    // promoted wakeup must be drained immediately or it stays queued forever.
    if (drained?.promoted?.wakeup?.reason === "room_mention") {
      try {
        schedulePromotedRoomWakeup(drained.promoted, { roomId, memberId, botId });
      } catch {
        // Promotion wiring failure must never fail the completed run.
      }
    }
    if (pendingHop && !closed) {
      try {
        await enqueueRoomWakeups(
          roomId,
          pendingHop.postResult,
          { autoWake: true },
          {
            chainId: pendingHop.chainId,
            hopCount: pendingHop.hopCount,
          },
        );
      } catch {
        // Chained hop admission failure must not fail the completed run.
      }
    }
    recordWakeupOutcome(roomId, memberId, outcomeStatus, outcomeReason);
    return { runId, status: finalStatus, error: errorText, postedSeq, budgetReserved, released };
  }

  async function enqueueRoomWakeups(roomId, postResult, body, chainMeta = {}) {
    const meta = isPlainObject(chainMeta) ? chainMeta : {};
    if (toBool(pick(body, "autoWake", "auto_wake"), true) === false) return [];
    const targets = Array.isArray(postResult?.wakeTargets) ? postResult.wakeTargets : [];
    if (targets.length === 0) return [];
    const chainIdRaw = pick(meta, "chainId") ?? pick(body, "chainId", "chain_id");
    const chainId =
      typeof chainIdRaw === "string" && chainIdRaw.trim() ? chainIdRaw.trim() : String(roomId);
    const hopRaw = Number(meta.hopCount ?? 0);
    const hopCount = Number.isInteger(hopRaw) && hopRaw >= 0 ? hopRaw : 0;
    const triggerMessage = postResult?.message ?? null;
    const queued = [];
    for (const memberId of targets) {
      try {
        const member = store.db
          .prepare(
            "SELECT bot_id, display_name, role_snapshot, host_id FROM group_room_members WHERE room_id = ? AND member_id = ? AND status = 'active'",
          )
          .get(roomId, memberId);
        if (!member?.bot_id) continue;
        // Auto-register room members that were added before `v3_bots` had a row
        // (or bypassed the member route) so their wakeups are never silently dropped.
        ensureBotRegistered(store, {
          botId: member.bot_id,
          name: member.display_name || memberId,
          role: member.role_snapshot || "",
          hostId: member.host_id ?? null,
          nowMs: Number(now()),
        });
        const bot = store.db
          .prepare("SELECT bot_id FROM v3_bots WHERE bot_id = ?")
          .get(member.bot_id);
        if (!bot) continue;
        const wake = wakeQueue.enqueueWakeup({
          botId: member.bot_id,
          reason: "room_mention",
          payload: {
            roomId,
            seq: postResult.seq,
            messageId: postResult.messageId,
            triggerMessageId: postResult.messageId,
            senderName: postResult.message?.senderName ?? body?.senderName ?? "",
            memberId,
            chainId,
            hopCount,
          },
        });
        const entry = {
          botId: member.bot_id,
          memberId,
          decision: wake?.decision ?? null,
          wakeId: wake?.wakeup?.wake_id ?? null,
          runId: wake?.runId ?? null,
        };
        queued.push(entry);
        if (
          roomWakeupExecutor &&
          wake?.decision === "proceed" &&
          entry.wakeId &&
          entry.runId &&
          wake?.wakeup?.status === "queued"
        ) {
          scheduleRoomWakeupDrain({
            roomId,
            memberId,
            botId: member.bot_id,
            wakeId: entry.wakeId,
            runId: entry.runId,
            triggerMessage,
            chainId,
            hopCount,
          });
        }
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
    const includeArchived = toBool(
      ctx.url.searchParams.get("includeArchived") ?? ctx.url.searchParams.get("include_archived"),
      false,
    );
    // [B11-003] Restricted operator-ui only lists rooms whose member bots are all in scope.
    const scope = restrictedOperatorScope(ctx.principal);
    const rooms = groupRooms
      .listRooms({ includeArchived })
      .map(withRoomAliases)
      .filter((room) => roomAccessibleToScope(room.roomId ?? room.room_id, scope));
    sendJson(ctx.res, 200, {
      rooms,
      includeArchived,
    });
  }

  async function handleGetRoom(ctx) {
    const baseRoom = withRoomAliases(groupRooms.getRoom(ctx.params.roomId));
    if (!baseRoom) throw new W9Error("ROOM_NOT_FOUND", `room not found: ${ctx.params.roomId}`, 404);
    const activeWakeups = getRoomActiveWakeups(ctx.params.roomId);
    const recentWakeupOutcomes = getRecentWakeupOutcomes(ctx.params.roomId);
    const room = { ...baseRoom, activeWakeups, recentWakeupOutcomes };
    sendJson(ctx.res, 200, { room, ...room, activeWakeups, recentWakeupOutcomes });
  }

  async function handleAddRoomMember(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const roomId = ctx.params.roomId;
    if (!groupRooms.getRoom(roomId)) {
      throw new W9Error("ROOM_NOT_FOUND", `room not found: ${roomId}`, 404);
    }
    // [P2-6] Validate every field before it reaches SQLite so malformed types
    // return a clean 400 INVALID_INPUT instead of a 500 bind error.
    const memberId = requireRoomString(pick(body, "memberId", "member_id"), "memberId");
    const threadId = requireRoomString(pick(body, "threadId", "thread_id"), "threadId");
    const botId = requireRoomString(pick(body, "botId", "bot_id"), "botId");
    const displayName = requireRoomString(
      pick(body, "displayName", "display_name"),
      "displayName",
      {
        required: false,
        maxLength: MAX_ROOM_DISPLAY_NAME_LENGTH,
      },
    );
    const handle = requireRoomString(pick(body, "handle"), "handle", {
      required: false,
      maxLength: MAX_ROOM_DISPLAY_NAME_LENGTH,
    });
    const hostId = requireRoomString(pick(body, "hostId", "host_id"), "hostId", {
      required: false,
    });
    const roleSnapshot = requireRoomString(
      pick(body, "roleSnapshot", "role_snapshot"),
      "roleSnapshot",
      {
        required: false,
        maxLength: MAX_ROOM_FIELD_LENGTH,
      },
    );
    const powerLevelRaw = pick(body, "powerLevel", "power_level");
    if (
      powerLevelRaw !== undefined &&
      powerLevelRaw !== null &&
      !Number.isFinite(Number(powerLevelRaw))
    ) {
      throw new W9Error("INVALID_INPUT", "powerLevel must be a finite number", 400);
    }
    // Non-canonical botKey (no `bot:`-style prefix) that is not yet registered:
    // warn once so operators notice legacy fixtures without breaking them.
    let existingBot = null;
    try {
      existingBot = store.db.prepare("SELECT bot_id FROM v3_bots WHERE bot_id = ?").get(botId);
    } catch {
      existingBot = null;
    }
    if (!existingBot && !botId.includes(":")) {
      try {
        effectiveLogger?.warn?.(
          `[v3 rooms] member ${memberId} uses non-canonical botId "${botId}" (expected a namespaced botKey like "bot:...")`,
        );
      } catch {
        // Logging must never break member creation.
      }
    }
    const member = groupRooms.addMember(roomId, {
      memberId,
      threadId,
      botId,
      displayName,
      handle,
      hostId,
      roleSnapshot,
      powerLevel: powerLevelRaw,
    });
    // Auto-register the room's bot in `v3_bots` so `@Bot` mentions can actually
    // enqueue wakeups (previously an unregistered bot caused every wake to be
    // silently dropped).
    let registeredBot = null;
    try {
      registeredBot = ensureBotRegistered(store, {
        botId,
        name: displayName ?? member?.displayName ?? memberId,
        role: roleSnapshot ?? member?.roleSnapshot ?? "",
        model: typeof pick(body, "model") === "string" ? pick(body, "model") : undefined,
        hostId: hostId ?? member?.hostId ?? null,
        nowMs: Number(now()),
      });
    } catch {
      registeredBot = null;
    }
    sendJson(ctx.res, 201, {
      member,
      ...member,
      ...(registeredBot ? { bot: registeredBot, botRegistered: true } : {}),
    });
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
    const roomId = ctx.params.roomId;
    if (!groupRooms.getRoom(roomId)) {
      throw new W9Error("ROOM_NOT_FOUND", `room not found: ${roomId}`, 404);
    }
    // [P2-6] Strict field validation → 400 INVALID_INPUT instead of SQLite errors.
    const senderTypeRaw = pick(body, "senderType", "sender_type");
    if (
      typeof senderTypeRaw !== "string" ||
      !["human", "agent", "system"].includes(senderTypeRaw)
    ) {
      throw new W9Error("INVALID_INPUT", "senderType must be one of human, agent, system", 400);
    }
    const senderType = senderTypeRaw;
    // Authenticated machine principals may never impersonate a human sender
    // (which would trigger a human_epoch reset / relay unpause).
    if (
      ctx.principal?.authenticated === true &&
      MACHINE_PRINCIPAL_ROLES.has(String(ctx.principal.role)) &&
      senderType === "human"
    ) {
      throw new W9Error(
        "FORBIDDEN_SENDER_TYPE",
        "machine principals may not post messages as senderType human",
        403,
      );
    }
    const contentRaw = pick(body, "content", "text") ?? "";
    if (typeof contentRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "content must be a string", 400);
    }
    if (contentRaw.length > MAX_ROOM_CONTENT_LENGTH) {
      throw new W9Error(
        "INVALID_INPUT",
        `content exceeds maximum length ${MAX_ROOM_CONTENT_LENGTH}`,
        400,
      );
    }
    const senderMemberIdRaw = pick(body, "senderMemberId", "sender_member_id");
    const senderMemberId =
      senderMemberIdRaw == null ? null : requireRoomString(senderMemberIdRaw, "senderMemberId");
    const senderNameRaw = pick(body, "senderName", "sender_name") ?? "";
    if (typeof senderNameRaw !== "string" || senderNameRaw.length > MAX_ROOM_FIELD_LENGTH) {
      throw new W9Error(
        "INVALID_INPUT",
        `senderName must be a string up to ${MAX_ROOM_FIELD_LENGTH} chars`,
        400,
      );
    }
    const replyToSeqRaw = pick(body, "replyToSeq", "reply_to_seq");
    let replyToSeq = null;
    if (replyToSeqRaw !== undefined && replyToSeqRaw !== null) {
      if (!Number.isInteger(replyToSeqRaw) || replyToSeqRaw < 0) {
        throw new W9Error("INVALID_INPUT", "replyToSeq must be a non-negative integer", 400);
      }
      replyToSeq = replyToSeqRaw;
    }
    const hopCountRaw = pick(body, "hopCount", "hop_count");
    let hopCount = 0;
    if (hopCountRaw !== undefined && hopCountRaw !== null) {
      if (!Number.isInteger(hopCountRaw) || hopCountRaw < 0 || hopCountRaw > MAX_ROOM_HOP_COUNT) {
        throw new W9Error(
          "INVALID_INPUT",
          `hopCount must be an integer between 0 and ${MAX_ROOM_HOP_COUNT}`,
          400,
        );
      }
      hopCount = hopCountRaw;
    }
    const humanEpochRaw = pick(body, "humanEpoch", "human_epoch");
    let humanEpoch = null;
    if (humanEpochRaw !== undefined && humanEpochRaw !== null) {
      if (!Number.isInteger(humanEpochRaw) || humanEpochRaw < 0) {
        throw new W9Error("INVALID_INPUT", "humanEpoch must be a non-negative integer", 400);
      }
      humanEpoch = humanEpochRaw;
    }
    const visibleRaw = pick(body, "visibleToMemberIds", "visible_to_member_ids");
    let visibleToMemberIds = null;
    if (visibleRaw !== undefined && visibleRaw !== null) {
      if (!Array.isArray(visibleRaw) || visibleRaw.some((v) => typeof v !== "string" || !v)) {
        throw new W9Error(
          "INVALID_INPUT",
          "visibleToMemberIds must be an array of non-empty strings",
          400,
        );
      }
      visibleToMemberIds = visibleRaw;
    }
    const metadataRaw = pick(body, "metadata");
    if (metadataRaw !== undefined && metadataRaw !== null && !isPlainObject(metadataRaw)) {
      throw new W9Error("INVALID_INPUT", "metadata must be an object", 400);
    }
    const input = {
      senderType,
      senderMemberId,
      senderName: senderNameRaw,
      content: contentRaw,
      replyToSeq,
      hopCount,
      humanEpoch,
      visibleToMemberIds,
      metadata: metadataRaw ?? {},
      isReplyToBot: pick(body, "isReplyToBot", "is_reply_to_bot"),
      expectReply: pick(body, "expectReply", "expect_reply"),
      chainId: pick(body, "chainId", "chain_id"),
      scopeKey: pick(body, "scopeKey", "scope_key"),
    };
    const result = groupRooms.postMessage(roomId, input);
    const chainIdRaw = pick(body, "chainId", "chain_id");
    const chainId =
      typeof chainIdRaw === "string" && chainIdRaw.trim() ? chainIdRaw.trim() : String(roomId);
    const resultHopRaw = Number(result?.message?.hopCount ?? result?.message?.hop_count ?? 0);
    const resultHop = Number.isInteger(resultHopRaw) && resultHopRaw >= 0 ? resultHopRaw : 0;
    const wakeupsQueued =
      result?.rejected || result?.suppressed
        ? []
        : await enqueueRoomWakeups(roomId, result, body, {
            chainId,
            hopCount: hopCount > 0 ? hopCount : resultHop,
          });
    sendJson(ctx.res, 201, {
      ...result,
      roomId,
      wakeupsQueued,
      executorActive: Boolean(roomWakeupExecutor),
    });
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
    const safeAfterSeq = Math.max(0, afterSeq);
    if (safeAfterSeq >= Number(room.lastSeq ?? 0)) {
      sendJson(ctx.res, 200, {
        roomId,
        messages: [],
        count: 0,
        lastSeq: room.lastSeq,
        hasMore: false,
      });
      return;
    }
    const rows = store.db
      .prepare(
        "SELECT * FROM group_room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(roomId, safeAfterSeq, limit);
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

  /** `PATCH /api/v3/rooms/:roomId` — rename, reply policy, maxAgentHops, leader. */
  async function handleUpdateRoom(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const roomId = ctx.params.roomId;
    if (!groupRooms.getRoom(roomId)) {
      throw new W9Error("ROOM_NOT_FOUND", `room not found: ${roomId}`, 404);
    }
    const titleRaw = pick(body, "title", "name");
    if (titleRaw !== undefined && (typeof titleRaw !== "string" || titleRaw.trim().length === 0)) {
      throw new W9Error("INVALID_INPUT", "title must be a non-empty string", 400);
    }
    if (typeof titleRaw === "string" && titleRaw.length > MAX_ROOM_FIELD_LENGTH) {
      throw new W9Error(
        "INVALID_INPUT",
        `title exceeds maximum length ${MAX_ROOM_FIELD_LENGTH}`,
        400,
      );
    }
    const hopsRaw = pick(body, "maxAgentHops", "max_agent_hops");
    if (hopsRaw !== undefined && hopsRaw !== null) {
      if (!Number.isInteger(hopsRaw) || hopsRaw < 0 || hopsRaw > MAX_ROOM_HOP_COUNT) {
        throw new W9Error(
          "INVALID_INPUT",
          `maxAgentHops must be an integer between 0 and ${MAX_ROOM_HOP_COUNT}`,
          400,
        );
      }
    }
    const replyPolicyRaw = pick(body, "replyPolicy", "reply_policy");
    let replyPolicy = replyPolicyRaw;
    if (isPlainObject(replyPolicyRaw)) {
      replyPolicy = {
        ...(replyPolicyRaw.unmentionedPolicy !== undefined
          ? { unmentionedPolicy: replyPolicyRaw.unmentionedPolicy }
          : replyPolicyRaw.unmentioned_policy !== undefined
            ? { unmentionedPolicy: replyPolicyRaw.unmentioned_policy }
            : {}),
        ...(replyPolicyRaw.allowAgentMentions !== undefined
          ? { allowAgentMentions: toBool(replyPolicyRaw.allowAgentMentions, true) }
          : replyPolicyRaw.allow_agent_mentions !== undefined
            ? { allowAgentMentions: toBool(replyPolicyRaw.allow_agent_mentions, true) }
            : {}),
        ...(replyPolicyRaw.maxAgentHops !== undefined
          ? { maxAgentHops: replyPolicyRaw.maxAgentHops }
          : replyPolicyRaw.max_agent_hops !== undefined
            ? { maxAgentHops: replyPolicyRaw.max_agent_hops }
            : {}),
      };
    }
    const unmentionedRaw = pick(body, "unmentionedPolicy", "unmentioned_policy");
    const leaderRaw = pick(body, "leaderMemberId", "leader_member_id");
    if (leaderRaw !== undefined && leaderRaw !== null && typeof leaderRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "leaderMemberId must be a string or null", 400);
    }
    const allowMentionsRaw = pick(body, "allowAgentMentions", "allow_agent_mentions");
    const room = withRoomAliases(
      groupRooms.updateRoom(roomId, {
        ...(titleRaw !== undefined ? { title: titleRaw } : {}),
        ...(hopsRaw !== undefined && hopsRaw !== null ? { maxAgentHops: hopsRaw } : {}),
        ...(replyPolicy !== undefined ? { replyPolicy } : {}),
        ...(unmentionedRaw !== undefined ? { unmentionedPolicy: unmentionedRaw } : {}),
        ...(leaderRaw !== undefined ? { leaderMemberId: leaderRaw } : {}),
        ...(allowMentionsRaw !== undefined
          ? { allowAgentMentions: toBool(allowMentionsRaw, true) }
          : {}),
      }),
    );
    sendJson(ctx.res, 200, { room, ...room });
  }

  /**
   * `DELETE /api/v3/rooms/:roomId` — archive by default (pause relay + mark
   * archived, non-destructive). Pass `?hard=true` / `?mode=delete` / body
   * `{ delete: true }` to physically delete the room and its rows.
   */
  async function handleDeleteRoom(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const roomId = ctx.params.roomId;
    const room = groupRooms.getRoom(roomId);
    if (!room) throw new W9Error("ROOM_NOT_FOUND", `room not found: ${roomId}`, 404);
    const modeRaw = String(pick(body, "mode") ?? ctx.url.searchParams.get("mode") ?? "")
      .trim()
      .toLowerCase();
    const hard =
      toBool(
        pick(body, "hard", "delete", "purge") ??
          ctx.url.searchParams.get("hard") ??
          ctx.url.searchParams.get("delete"),
        false,
      ) ||
      modeRaw === "delete" ||
      modeRaw === "hard" ||
      modeRaw === "purge";
    if (hard) {
      const deleted = groupRooms.deleteRoom(roomId);
      sendJson(ctx.res, 200, { deleted: Boolean(deleted), archived: false, hard: true, roomId });
      return;
    }
    const archivedRoom = withRoomAliases(
      groupRooms.archiveRoom(roomId, {
        reason: typeof pick(body, "reason") === "string" ? pick(body, "reason") : "archived",
      }),
    );
    sendJson(ctx.res, 200, {
      archived: true,
      deleted: false,
      hard: false,
      roomId,
      room: archivedRoom,
      ...archivedRoom,
    });
  }

  async function handleCreateTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const taskId = pick(body, "taskId", "task_id") ?? randomId("task", 8);
    const description = pick(body, "description", "desc");
    if (description !== undefined && description !== null && typeof description !== "string") {
      throw new W9Error("INVALID_INPUT", "description must be a string", 400);
    }
    const specRaw = pick(body, "spec");
    if (specRaw !== undefined && specRaw !== null && typeof specRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "spec must be a string", 400);
    }
    const assigneeRaw = pick(body, "assignee", "assigneeBotId", "assignee_bot_id", "assignee_bot");
    if (assigneeRaw !== undefined && assigneeRaw !== null && typeof assigneeRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "assignee/assigneeBotId must be a string", 400);
    }
    const priorityRaw = pick(body, "priority");
    if (
      priorityRaw !== undefined &&
      priorityRaw !== null &&
      !Number.isFinite(Number(priorityRaw))
    ) {
      throw new W9Error("INVALID_INPUT", "priority must be a finite number", 400);
    }
    const task = taskGraph.createTask({
      taskId,
      kind: pick(body, "kind") ?? "execution",
      parentTaskId: pick(body, "parentTaskId", "parent_task_id") ?? null,
      roomId: pick(body, "roomId", "room_id") ?? null,
      originKind: pick(body, "originKind", "origin_kind") ?? "manual",
      originId: pick(body, "originId", "origin_id") ?? null,
      title: pick(body, "title"),
      spec: specRaw ?? "",
      description: typeof description === "string" ? description : undefined,
      priority: priorityRaw ?? 50,
      pinned: toBool(pick(body, "pinned"), false),
      assignee: assigneeRaw ?? null,
    });
    sendJson(ctx.res, 201, { task, ...task });
  }

  /** `PATCH /api/v3/tasks/:taskId` — edit title / description(spec) / priority / assignee. */
  async function handleUpdateTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const titleRaw = pick(body, "title");
    if (titleRaw !== undefined && (typeof titleRaw !== "string" || titleRaw.trim().length === 0)) {
      throw new W9Error("INVALID_INPUT", "title must be a non-empty string", 400);
    }
    const specRaw = pick(body, "spec");
    const descriptionRaw = pick(body, "description", "desc");
    if (specRaw !== undefined && specRaw !== null && typeof specRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "spec must be a string", 400);
    }
    if (
      descriptionRaw !== undefined &&
      descriptionRaw !== null &&
      typeof descriptionRaw !== "string"
    ) {
      throw new W9Error("INVALID_INPUT", "description must be a string", 400);
    }
    const priorityRaw = pick(body, "priority");
    if (
      priorityRaw !== undefined &&
      priorityRaw !== null &&
      !Number.isFinite(Number(priorityRaw))
    ) {
      throw new W9Error("INVALID_INPUT", "priority must be a finite number", 400);
    }
    const hasAssignee =
      Object.prototype.hasOwnProperty.call(body, "assignee") ||
      Object.prototype.hasOwnProperty.call(body, "assigneeBotId") ||
      Object.prototype.hasOwnProperty.call(body, "assignee_bot_id") ||
      Object.prototype.hasOwnProperty.call(body, "assignee_bot");
    const assigneeRaw = pick(body, "assignee", "assigneeBotId", "assignee_bot_id", "assignee_bot");
    if (hasAssignee && assigneeRaw !== null && typeof assigneeRaw !== "string") {
      throw new W9Error("INVALID_INPUT", "assignee/assigneeBotId must be a string or null", 400);
    }
    const auth = ctx.principal?.authenticated === true ? ctx.principal : null;
    const task = taskGraph.updateTask(ctx.params.taskId, {
      ...(titleRaw !== undefined ? { title: titleRaw } : {}),
      ...(specRaw !== undefined
        ? { spec: specRaw }
        : descriptionRaw !== undefined
          ? { description: descriptionRaw }
          : {}),
      ...(priorityRaw !== undefined && priorityRaw !== null ? { priority: priorityRaw } : {}),
      ...(hasAssignee ? { assignee: assigneeRaw ?? null } : {}),
      actor:
        pick(body, "actor", "actorId", "actor_id") ??
        (auth ? auth.label || auth.deviceId || auth.role : null),
      actorRole: pick(body, "actorRole", "actor_role") ?? (auth ? auth.role : null),
      note: typeof pick(body, "note") === "string" ? pick(body, "note") : "",
    });
    sendJson(ctx.res, 200, { task, ...task });
  }

  /** `DELETE /api/v3/tasks/:taskId` — archive by transitioning to cancelled (idempotent on terminal). */
  async function handleDeleteTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const auth = ctx.principal?.authenticated === true ? ctx.principal : null;
    const result = taskGraph.deleteTask(ctx.params.taskId, {
      actor:
        pick(body, "actor", "actorId", "actor_id") ??
        (auth ? auth.label || auth.deviceId || auth.role : null),
      actorRole: pick(body, "actorRole", "actor_role") ?? (auth ? auth.role : null),
      reason: typeof pick(body, "reason", "note") === "string" ? pick(body, "reason", "note") : "",
    });
    sendJson(ctx.res, 200, {
      deleted: result.deleted,
      archived: result.archived,
      alreadyTerminal: result.alreadyTerminal,
      task: result.task,
      ...result.task,
    });
  }

  async function handleReadyTasks(ctx) {
    const assignee = ctx.url.searchParams.get("assignee") || null;
    const limit = toInt(ctx.url.searchParams.get("limit"), 50);
    // [B11-003] Restricted operator-ui only sees ready tasks assigned to in-scope bots.
    const scope = restrictedOperatorScope(ctx.principal);
    const tasks = taskGraph
      .getReadyTasks({ assignee, limit })
      .filter((task) => taskAccessibleToScope(task, scope));
    sendJson(ctx.res, 200, { tasks, count: tasks.length });
  }

  /**
   * Latest `pending` and `allowed` approval IDs per task, taken from the
   * `approvals` table, so the board can drive the freeze → request → approve →
   * unfreeze loop end-to-end.
   */
  function buildTaskApprovalIndex() {
    const pendingByTask = new Map();
    const allowedByTask = new Map();
    try {
      const nowMs = Number(now());
      // [P1-3][P2-4] Only unconsumed, unexpired `allowed` approvals of kind
      // `task.unfreeze` may drive an unfreeze; consumed/expired rows and
      // unrelated approval kinds must never resurface on the board.
      const rows = store.db
        .prepare(
          `SELECT approval_id, task_id, status, expires_at_ms, consumed_at_ms, created_at_ms
           FROM approvals
           WHERE task_id IS NOT NULL
             AND kind = 'task.unfreeze'
             AND (
               (status = 'pending' AND expires_at_ms >= ?)
               OR (status = 'allowed' AND consumed_at_ms IS NULL AND expires_at_ms >= ?)
             )
           ORDER BY created_at_ms DESC, approval_id DESC`,
        )
        .all(nowMs, nowMs);
      for (const row of rows) {
        const taskId = row?.task_id;
        if (typeof taskId !== "string" || !taskId) continue;
        if (row.status === "pending") {
          if (!pendingByTask.has(taskId)) pendingByTask.set(taskId, String(row.approval_id));
        } else if (row.status === "allowed") {
          if (row.consumed_at_ms != null) continue;
          if (!allowedByTask.has(taskId)) allowedByTask.set(taskId, String(row.approval_id));
        }
      }
    } catch {
      // Approval lookup is additive metadata; the board must always render.
    }
    return { pendingByTask, allowedByTask };
  }

  function isTaskApprovalGateable(task) {
    if (!task || typeof task !== "object") return false;
    const decision = task.decision_status ?? task.decisionStatus;
    const status = task.status;
    return (
      decision === "frozen" || decision === "blocked" || status === "frozen" || status === "blocked"
    );
  }

  async function handleKanban(ctx) {
    const board = taskGraph.getKanbanBoard();
    const { pendingByTask, allowedByTask } = buildTaskApprovalIndex();
    // [B11-003] Restricted operator-ui only sees tasks whose bot associations are all in scope.
    const scope = restrictedOperatorScope(ctx.principal);
    const withApprovals = {};
    for (const [column, tasks] of Object.entries(board)) {
      if (!Array.isArray(tasks)) {
        withApprovals[column] = tasks;
        continue;
      }
      withApprovals[column] = tasks
        .filter((task) => taskAccessibleToScope(task, scope))
        .map((task) => {
          const taskId = task?.task_id ?? task?.taskId;
          const gateable = isTaskApprovalGateable(task);
          return {
            ...task,
            pendingApprovalId: gateable ? (pendingByTask.get(taskId) ?? null) : null,
            allowedApprovalId: gateable ? (allowedByTask.get(taskId) ?? null) : null,
          };
        });
    }
    sendJson(ctx.res, 200, withApprovals);
  }

  async function handleAddDependency(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const dependsOnId = pick(
      body,
      "dependsOnId",
      "depends_on_id",
      "dependsOnTaskId",
      "dependsOn",
      "depends_on",
    );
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
    const taskId = String(ctx.params.taskId ?? "");
    const approvalId = String(pick(body, "approvalId", "approval_id") ?? "").trim();
    if (!approvalId) {
      throw new W9Error("APPROVAL_REQUIRED", "approvalId is required", 400);
    }

    // [P1-3][P2-6] Resolve the human actor without allowing body-supplied role
    // spoofing. An authenticated non-human principal (env-worker, server-poller,
    // bench-runner, bot-run) can never upgrade itself via `humanActor.role`;
    // in enforce mode anonymous callers are likewise rejected.
    let humanActor;
    if (ctx.principal?.authenticated === true) {
      const principalRole = String(ctx.principal.role ?? "");
      if (!HUMAN_ROLES.has(principalRole)) {
        throw new W9Error(
          "HUMAN_ACTOR_REQUIRED",
          `role ${principalRole || "unknown"} may not unfreeze tasks`,
          403,
        );
      }
      humanActor = {
        id: String(
          (ctx.principal.label && String(ctx.principal.label).trim()) ||
            ctx.principal.deviceId ||
            principalRole,
        ),
        role: principalRole,
      };
    } else {
      if (effectiveAuthMode === "enforce") {
        throw new W9Error(
          "HUMAN_ACTOR_REQUIRED",
          "an authenticated human principal is required to unfreeze tasks",
          403,
        );
      }
      // Permissive mode: only anonymous callers on loopback or the Tailscale
      // CGNAT range (local dashboards: Mac mini Client / MacBook) may unfreeze.
      // External anonymous callers are refused outright.
      if (!isTrustedHumanNetwork(ctx.req)) {
        throw new W9Error(
          "HUMAN_ACTOR_REQUIRED",
          "anonymous callers outside loopback/Tailscale may not unfreeze tasks",
          403,
        );
      }
      let bodyActor = pick(body, "humanActor", "human_actor");
      if (isPlainObject(bodyActor)) {
        humanActor = {
          id: bodyActor.id ?? bodyActor.actorId ?? null,
          role: bodyActor.role ?? null,
        };
      } else {
        humanActor = {
          id: pick(body, "actorId", "actor_id", "humanId", "human_id") ?? "local-operator",
          role: pick(body, "role", "humanRole", "human_role") ?? "operator-ui",
        };
      }
      if (!humanActor || typeof humanActor.role !== "string" || !HUMAN_ROLES.has(humanActor.role)) {
        throw new W9Error("HUMAN_ACTOR_REQUIRED", "a human role is required to unfreeze", 403);
      }
    }

    const nowMs = Number(now());
    const consumedBy = String(humanActor.id ?? humanActor.role ?? "human");
    // Single atomic transaction: validate the approval, CAS-consume it, then
    // unfreeze the task. If unfreeze fails (e.g. NOT_FROZEN) the consumption
    // is rolled back with the rest of the transaction.
    const outcome = store.withWriteTx(() => {
      const existing = approvals.getApproval(approvalId);
      if (!existing) {
        throw new W9Error("APPROVAL_NOT_FOUND", `approval ${approvalId} not found`, 404, {
          approvalId,
        });
      }
      // [P2-4] Only a `task.unfreeze` approval may release a frozen task; an
      // unrelated approved action on the same taskId must never unfreeze it.
      if (String(existing.kind ?? "") !== "task.unfreeze") {
        throw new W9Error("APPROVAL_KIND_MISMATCH", "Approval kind must be task.unfreeze", 403, {
          approvalId,
          kind: existing.kind ?? null,
          expectedKind: "task.unfreeze",
        });
      }
      if (existing.status !== "allowed") {
        throw new W9Error(
          "APPROVAL_NOT_ALLOWED",
          `approval ${approvalId} is ${existing.status}, not allowed`,
          409,
          { approvalId, status: existing.status },
        );
      }
      if (existing.taskId !== taskId) {
        throw new W9Error(
          "APPROVAL_TASK_MISMATCH",
          `approval ${approvalId} does not belong to task ${taskId}`,
          403,
          { approvalId, taskId, approvalTaskId: existing.taskId ?? null },
        );
      }
      if (existing.consumedAtMs != null) {
        throw new W9Error(
          "APPROVAL_ALREADY_CONSUMED",
          `approval ${approvalId} was already consumed`,
          409,
          { approvalId, consumedAtMs: existing.consumedAtMs },
        );
      }
      if (existing.expiresAtMs == null || Number(existing.expiresAtMs) < nowMs) {
        throw new W9Error("APPROVAL_EXPIRED", `approval ${approvalId} has expired`, 409, {
          approvalId,
          expiresAtMs: existing.expiresAtMs ?? null,
        });
      }
      const cas = store.db
        .prepare(
          `UPDATE approvals
           SET consumed_at_ms = ?, consumed_by = ?, updated_at_ms = ?, revision = revision + 1
           WHERE approval_id = ? AND status = 'allowed' AND consumed_at_ms IS NULL
             AND expires_at_ms >= ? AND task_id = ? AND kind = 'task.unfreeze'`,
        )
        .run(nowMs, consumedBy, nowMs, approvalId, nowMs, taskId);
      if (Number(cas.changes) !== 1) {
        // Re-read to report the precise conflict if another writer raced us.
        const fresh = approvals.getApproval(approvalId);
        if (!fresh) {
          throw new W9Error("APPROVAL_NOT_FOUND", `approval ${approvalId} not found`, 404, {
            approvalId,
          });
        }
        if (fresh.consumedAtMs != null) {
          throw new W9Error(
            "APPROVAL_ALREADY_CONSUMED",
            `approval ${approvalId} was already consumed`,
            409,
            {
              approvalId,
              consumedAtMs: fresh.consumedAtMs,
            },
          );
        }
        if (fresh.expiresAtMs == null || Number(fresh.expiresAtMs) < nowMs) {
          throw new W9Error("APPROVAL_EXPIRED", `approval ${approvalId} has expired`, 409, {
            approvalId,
          });
        }
        throw new W9Error("APPROVAL_NOT_ALLOWED", `approval ${approvalId} is not consumable`, 409, {
          approvalId,
          status: fresh.status,
        });
      }
      const task = taskGraph.unfreezeWithHumanApproval(taskId, { humanActor, approvalId });
      return { task, approval: approvals.getApproval(approvalId) };
    });
    sendJson(ctx.res, 200, { task: outcome.task, ...outcome.task, approval: outcome.approval });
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
    // [B11-003] Restricted operator-ui only lists reservations held by in-scope bots.
    const scope = restrictedOperatorScope(ctx.principal);
    const active = fileReservations
      .listActive(projectId)
      .filter((reservation) =>
        scopeCoversBot(scope, reservation?.holderId ?? reservation?.holder_id),
      );
    sendJson(ctx.res, 200, { projectId, reservations: active, count: active.length });
  }

  /** `POST /api/v3/tasks/:taskId/transition` — explicit state-machine transition. */
  async function handleTransitionTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const nextStatusRaw = pick(
      body,
      "status",
      "nextStatus",
      "next_status",
      "toStatus",
      "to_status",
      "to",
    );
    const nextStatus = typeof nextStatusRaw === "string" ? nextStatusRaw.trim() : "";
    if (!nextStatus) {
      throw new W9Error("INVALID_ARGUMENT", "status (target task status) is required", 400);
    }
    const patchRaw = pick(body, "patch");
    if (patchRaw !== undefined && patchRaw !== null && !isPlainObject(patchRaw)) {
      throw new W9Error("INVALID_ARGUMENT", "patch must be an object", 400);
    }
    const expectedRaw = pick(
      body,
      "expectedRowVersion",
      "expected_row_version",
      "expectedVersion",
      "expected_version",
    );
    let expectedRowVersion = null;
    if (expectedRaw !== undefined && expectedRaw !== null && expectedRaw !== "") {
      const n = Number(expectedRaw);
      if (!Number.isFinite(n))
        throw new W9Error("INVALID_ARGUMENT", "expectedRowVersion must be a number", 400);
      expectedRowVersion = Math.trunc(n);
    }
    const auth = ctx.principal?.authenticated === true ? ctx.principal : null;
    const actor =
      pick(body, "actor", "actorId", "actor_id") ??
      (auth ? auth.label || auth.deviceId || auth.role : null);
    const actorRole = pick(body, "actorRole", "actor_role") ?? (auth ? auth.role : null);
    const noteRaw = pick(body, "note");
    const task = taskGraph.transitionTask(ctx.params.taskId, nextStatus, {
      actor,
      actorRole,
      expectedRowVersion,
      patch: isPlainObject(patchRaw) ? patchRaw : {},
      note: typeof noteRaw === "string" ? noteRaw : "",
    });
    sendJson(ctx.res, 200, { task, ...task });
  }

  /** `POST /api/v3/tasks/:taskId/heartbeat` — renew a claimed task's lease. */
  async function handleHeartbeatTask(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const workerIdRaw = pick(body, "workerId", "worker_id");
    const workerId = typeof workerIdRaw === "string" ? workerIdRaw.trim() : "";
    if (!workerId) throw new W9Error("WORKER_ID_REQUIRED", "workerId is required", 400);
    const epochRaw = pick(
      body,
      "expectedClaimEpoch",
      "expected_claim_epoch",
      "claimEpoch",
      "claim_epoch",
    );
    let expectedClaimEpoch = null;
    if (epochRaw !== undefined && epochRaw !== null && epochRaw !== "") {
      const n = Number(epochRaw);
      if (!Number.isFinite(n))
        throw new W9Error("INVALID_ARGUMENT", "expectedClaimEpoch must be a number", 400);
      expectedClaimEpoch = Math.trunc(n);
    }
    const args = { workerId, expectedClaimEpoch };
    const leaseRaw = pick(body, "leaseMs", "lease_ms");
    if (leaseRaw !== undefined && leaseRaw !== null && leaseRaw !== "") {
      const n = Number(leaseRaw);
      if (!Number.isFinite(n) || n < 1)
        throw new W9Error("INVALID_ARGUMENT", "leaseMs must be a positive number", 400);
      args.leaseMs = Math.trunc(n);
    }
    const task = taskGraph.heartbeatTask(ctx.params.taskId, args);
    sendJson(ctx.res, 200, { task, ...task });
  }

  /** `DELETE /api/v3/file-reservations/:reservationId` — release a file reservation. */
  async function handleReleaseReservation(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const query = ctx.url.searchParams;
    const holderIdRaw =
      pick(body, "holderId", "holder_id") ?? query.get("holderId") ?? query.get("holder_id");
    const holderId =
      typeof holderIdRaw === "string" && holderIdRaw.trim() ? holderIdRaw.trim() : undefined;
    const force = toBool(pick(body, "force") ?? query.get("force"), false);
    const releaseFn =
      typeof fileReservations.release === "function"
        ? fileReservations.release
        : fileReservations.releaseReservation;
    const reservation = releaseFn.call(fileReservations, ctx.params.reservationId, {
      holderId,
      force,
    });
    sendJson(ctx.res, 200, { released: true, reservation, ...reservation });
  }

  /** `DELETE /api/v3/bots/:botKey/messages` — clear a bot's incremental-sync messages. */
  async function handleClearBotMessages(ctx) {
    const botKey = String(ctx.params.botKey ?? "");
    if (!botKey) throw new W9Error("INVALID_BOT_KEY", "botKey is required", 400);
    const candidates = [
      deltaStore,
      syncHooks?.messageStore,
      syncHooks?.incrementalMessageStore,
      syncHooks?.messages,
      syncHooks?.store,
    ];
    const target = candidates.find((c) => c && typeof c.clearBotMessages === "function");
    if (!target) {
      throw new W9Error("SYNC_NOT_CONFIGURED", "incremental sync is not configured", 501);
    }
    const deleted = Number(target.clearBotMessages(botKey)) || 0;
    sendJson(ctx.res, 200, { ok: true, botKey, deleted, cleared: deleted });
  }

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
        includeTeamNamespace:
          includeTeam && includeTeam !== "true" && includeTeam !== "1" ? includeTeam : null,
        query: q,
        limit,
      })
      .map(mapMemoryFactRow);
    sendJson(ctx.res, 200, { namespace, facts, count: facts.length });
  }

  async function handleMemoryAsOf(ctx) {
    const namespace = ctx.url.searchParams.get("namespace");
    const atIso =
      ctx.url.searchParams.get("atIso") ??
      ctx.url.searchParams.get("at_iso") ??
      ctx.url.searchParams.get("at") ??
      "";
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
    sendJson(ctx.res, 200, {
      namespace: namespace ?? null,
      proposals: mapped,
      count: mapped.length,
    });
  }

  async function handleMemoryDecideProposal(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    let accept = pick(body, "accept", "approve");
    if (typeof accept !== "boolean") {
      const decision = String(pick(body, "decision") ?? "").toLowerCase();
      if (
        decision === "accept" ||
        decision === "accepted" ||
        decision === "approve" ||
        decision === "approved"
      )
        accept = true;
      else if (
        decision === "reject" ||
        decision === "rejected" ||
        decision === "deny" ||
        decision === "denied"
      )
        accept = false;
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
   * Most recent incremental-sync messages for a bot (`v3_bot_messages`, the table
   * owned by `createIncrementalMessageStore`), oldest → newest. Empty when the
   * table has not been created (syncAndPerf not mounted).
   */
  function loadRecentBotMessages(botKey, limit = 200) {
    try {
      const page = Math.max(1, Math.min(2000, toInt(limit, 200)));
      const rows = store.db
        .prepare("SELECT * FROM v3_bot_messages WHERE bot_key = ? ORDER BY seq DESC LIMIT ?")
        .all(String(botKey), page);
      return rows.reverse().map((row) => ({
        messageId: row.message_id,
        id: row.message_id,
        seq: Number(row.seq),
        role: row.role,
        content: row.content,
        status: row.status,
        createdAtMs: Number(row.created_at_ms),
        updatedAtMs: Number(row.updated_at_ms),
        metadata: parseJsonSafe(row.metadata_json, {}),
      }));
    } catch {
      return [];
    }
  }

  /** `POST /api/v3/memory/dream` — trigger Dream consolidation for a bot. */
  async function handleMemoryDream(ctx) {
    const body = isPlainObject(ctx.body) ? ctx.body : {};
    const botKeyRaw = pick(body, "botKey", "bot_key", "botId", "bot_id");
    const botKey = typeof botKeyRaw === "string" ? botKeyRaw.trim() : "";
    if (!botKey)
      throw new W9Error("MEMORY_INVALID_INPUT", "botKey must be a non-empty string", 400);
    const triggerRaw = pick(body, "trigger") ?? "manual";
    const trigger =
      typeof triggerRaw === "string" && triggerRaw.trim() ? triggerRaw.trim() : "manual";
    const namespaceRaw = pick(body, "namespace");
    const namespace =
      typeof namespaceRaw === "string" && namespaceRaw.trim()
        ? namespaceRaw.trim()
        : `private:${botKey}`;
    const teamNamespaceRaw = pick(body, "teamNamespace", "team_namespace");
    const teamNamespace =
      typeof teamNamespaceRaw === "string" && teamNamespaceRaw.trim()
        ? teamNamespaceRaw.trim()
        : undefined;

    const inlinePlan = pick(body, "plan", "output");
    const hasInlinePlan = isPlainObject(inlinePlan);
    const inlineConsolidatorRaw = pick(body, "consolidatorFn");
    const hasInlineConsolidator = typeof inlineConsolidatorRaw === "function";
    const hasDreamLlm = Boolean(memoryDreamExecutor);

    if (!hasInlineConsolidator && !hasInlinePlan && !hasDreamLlm) {
      // No plan, no consolidator, no LLM hook: never pretend consolidation ran
      // (the previous `{}` fallback silently cleared the dream cursor).
      sendJson(ctx.res, 200, {
        ok: true,
        skipped: true,
        reason: "dream_llm_unconfigured",
        trigger,
        botKey,
        namespace,
      });
      return;
    }

    const messages = Array.isArray(body.messages)
      ? body.messages
      : loadRecentBotMessages(botKey, MAX_DREAM_MESSAGES);
    let consolidatorFn;
    if (hasInlineConsolidator) {
      consolidatorFn = inlineConsolidatorRaw;
    } else if (hasInlinePlan) {
      consolidatorFn = async () => inlinePlan;
    } else {
      consolidatorFn = async ({ messages: dreamMessages, activeFacts, pendingProposals }) => {
        const produced = await memoryDreamExecutor({
          botKey,
          namespace,
          ...(teamNamespace ? { teamNamespace } : {}),
          trigger,
          messages: Array.isArray(dreamMessages) ? dreamMessages : [],
          activeFacts: Array.isArray(activeFacts) ? activeFacts : [],
          pendingProposals: Array.isArray(pendingProposals) ? pendingProposals : [],
        });
        if (isPlainObject(produced) && isPlainObject(produced.plan)) return produced.plan;
        return isPlainObject(produced) ? produced : {};
      };
    }

    const retractsRaw = pick(body, "retracts");
    if (retractsRaw !== undefined && retractsRaw !== null && !Array.isArray(retractsRaw)) {
      throw new W9Error("MEMORY_INVALID_INPUT", "retracts must be an array", 400);
    }
    const proposalDecisionsRaw = pick(body, "proposalDecisions", "proposal_decisions");
    if (
      proposalDecisionsRaw !== undefined &&
      proposalDecisionsRaw !== null &&
      !Array.isArray(proposalDecisionsRaw)
    ) {
      throw new W9Error("MEMORY_INVALID_INPUT", "proposalDecisions must be an array", 400);
    }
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
      ...(Array.isArray(retractsRaw) ? { retracts: retractsRaw } : {}),
      ...(Array.isArray(proposalDecisionsRaw) ? { proposalDecisions: proposalDecisionsRaw } : {}),
    });
    sendJson(ctx.res, 200, {
      ok: true,
      trigger: result?.trigger ?? trigger,
      botKey,
      namespace: result?.namespace ?? namespace,
      dreamLlm: hasDreamLlm
        ? "active"
        : hasInlinePlan || hasInlineConsolidator
          ? "inline"
          : "unwired",
      summary: result,
      ...result,
    });
  }

  function requestBaseUrl(req) {
    const host = req?.headers?.host || "127.0.0.1";
    const forwarded = String(req?.headers?.["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim()
      .toLowerCase();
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
        taskId:
          pick(p, "taskId", "task_id") ??
          pick(message, "taskId", "task_id") ??
          pick(meta, "taskId", "task_id"),
        contextId:
          pick(p, "contextId", "context_id") ??
          pick(message, "contextId", "context_id") ??
          pick(meta, "contextId", "context_id"),
        targetBotId:
          pick(meta, "targetBotId", "target_bot_id") ??
          pick(p, "targetBotId", "target_bot_id") ??
          pick(message, "targetBotId", "target_bot_id"),
        sourcePeerId:
          pick(meta, "sourcePeerId", "source_peer_id") ??
          pick(p, "sourcePeerId", "source_peer_id") ??
          null,
        message,
        webhookUrl:
          pick(config, "webhookUrl", "webhook_url") ??
          pick(meta, "webhookUrl", "webhook_url") ??
          pick(p, "webhookUrl", "webhook_url") ??
          null,
        webhookSecret:
          pick(config, "webhookSecret", "webhook_secret") ??
          pick(meta, "webhookSecret", "webhook_secret") ??
          pick(p, "webhookSecret", "webhook_secret") ??
          null,
        returnImmediately:
          config.blocking === true
            ? false
            : pick(p, "returnImmediately", "return_immediately") !== false,
        waitTimeoutMs:
          pick(config, "waitTimeoutMs", "wait_timeout_ms") ??
          pick(p, "waitTimeoutMs", "wait_timeout_ms") ??
          30_000,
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
        returnImmediately: !(
          pick(body, "returnImmediately", "return_immediately") === false || body.blocking === true
        ),
        waitTimeoutMs: pick(body, "waitTimeoutMs", "wait_timeout_ms") ?? 30_000,
      };
    }
    if (args.taskId === undefined || args.taskId === null || args.taskId === "") delete args.taskId;
    if (args.contextId === undefined || args.contextId === null || args.contextId === "")
      delete args.contextId;
    if (args.waitTimeoutMs === undefined || args.waitTimeoutMs === null)
      args.waitTimeoutMs = 30_000;
    if (args.webhookUrl !== undefined && args.webhookUrl !== null && args.webhookUrl !== "") {
      const trustedPeers = Array.isArray(trustedWebhookPeers)
        ? [...trustedWebhookPeers]
        : trustedWebhookPeers
          ? [trustedWebhookPeers]
          : [];
      try {
        const rows = store.db
          .prepare("SELECT endpoint_url FROM peer_links WHERE status = 'active'")
          .all();
        for (const row of rows) {
          if (row?.endpoint_url) trustedPeers.push(row.endpoint_url);
        }
      } catch {
        // peer_links lookup is best-effort; explicit trusted peers still apply.
      }
      args.webhookUrl = validateWebhookUrl(args.webhookUrl, {
        allowPrivateWebhooks: allowPrivateWebhooks === true,
        trustedPeers,
      });
    }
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
      homeFingerprint:
        pick(body, "homeFingerprint", "home_fingerprint", "localFingerprint") ?? localFingerprint,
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

  /** Collect abnormal-bot summaries without ever letting the supplier break /status. */
  function collectAbnormalBots() {
    if (!abnormalBotsSupplier) return [];
    try {
      const raw = abnormalBotsSupplier();
      if (!Array.isArray(raw)) return [];
      return raw.slice(0, 100).map((item) => {
        if (isPlainObject(item)) return item;
        if (typeof item === "string") return { botId: item };
        return { value: item };
      });
    } catch {
      return [];
    }
  }

  async function handleStatus(ctx) {
    const abnormalBots = collectAbnormalBots();
    const counts = { ...collectCounts(), abnormalBots: abnormalBots.length };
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
      // Honest wiring state: what is actually connected to a live executor/loop
      // versus protocol-only / legacy surfaces. Booleans above stay for compat.
      wiringStatus: {
        groupRoomExecutor: roomWakeupExecutor ? "active" : "unwired",
        memoryDreamLlm: memoryDreamExecutor ? "active" : "unwired",
        backgroundLoops: backgroundLoopsEnabled ? "active" : "disabled",
        a2aExecutor: "protocol_only",
        multiImDispatcher: "protocol_only",
        deliveryLedger: "legacy_outbox_active",
        lineageAndCheckpointer: "protocol_only",
      },
      counts,
      abnormalBots,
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
    const updatedAfterSeq = toInt(
      query.get("updatedAfterSeq") ?? query.get("updated_after_seq"),
      0,
    );
    const limit = toInt(query.get("limit"), 100);
    const ifNoneMatch = ctx.req.headers["if-none-match"] ?? null;
    const delta = await deltaStore.getDelta({
      botKey,
      afterSeq,
      updatedSinceMs,
      updatedAfterSeq,
      limit,
      ifNoneMatch,
    });
    if (delta?.notModified) {
      ctx.res.writeHead(304, { ETag: delta.etag });
      ctx.res.end();
      return;
    }
    sendJson(
      ctx.res,
      200,
      { botKey, ...delta },
      { headers: delta?.etag ? { ETag: delta.etag } : {} },
    );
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
    makeRoute("PATCH", "/api/v3/rooms/:roomId", handleUpdateRoom),
    makeRoute("DELETE", "/api/v3/rooms/:roomId", handleDeleteRoom),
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
    makeRoute("PATCH", "/api/v3/tasks/:taskId", handleUpdateTask),
    makeRoute("DELETE", "/api/v3/tasks/:taskId", handleDeleteTask),
    makeRoute("GET", "/api/v3/board/kanban", handleKanban),
    makeRoute("GET", "/api/v3/kanban", handleKanban),
    makeRoute("POST", "/api/v3/tasks/:taskId/dependencies", handleAddDependency),
    makeRoute("POST", "/api/v3/tasks/:taskId/claim", handleClaimTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/submit", handleSubmitTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/review", handleReviewTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/unfreeze", handleUnfreezeTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/transition", handleTransitionTask),
    makeRoute("POST", "/api/v3/tasks/:taskId/heartbeat", handleHeartbeatTask),
    makeRoute("POST", "/api/v3/reservations", handleCreateReservation),
    makeRoute("GET", "/api/v3/reservations", handleListReservations),
    makeRoute("DELETE", "/api/v3/file-reservations/:reservationId", handleReleaseReservation),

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
    makeRoute("DELETE", "/api/v3/bots/:botKey/messages", handleClearBotMessages),
    makeRoute("DELETE", "/api/bots/:botKey/messages", handleClearBotMessages),
    makeRoute("GET", "/api/v3/metrics", handleMetrics),
  ];

  function wantsHandling(pathname) {
    return (
      pathname === "/.well-known/agent-card.json" ||
      pathname === "/api/v3" ||
      pathname.startsWith("/api/v3/") ||
      pathname === "/a2a" ||
      pathname.startsWith("/a2a/")
    );
  }

  /** Handle a request if it belongs to the v3 surface. */
  async function handleRequest(req, res, urlObj) {
    let url;
    if (urlObj instanceof URL) {
      url = urlObj;
    } else if (
      urlObj &&
      typeof urlObj.pathname === "string" &&
      !/^[a-z][a-z0-9+.-]*:\/\//i.test(String(req?.url || ""))
    ) {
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
    const method = String(req?.method || "GET").toUpperCase();
    // `DELETE /api/bots/:botKey/messages` (legacy-shaped path without /v3) is
    // owned by the v3 message-store clearer; the legacy server only serves GET there.
    const legacyClearMessages =
      method === "DELETE" && /^\/api\/bots\/[^/]+\/messages$/.test(pathname);
    if (!wantsHandling(pathname) && !legacyClearMessages) return false;

    const originState = security.applySecurityHeaders(req, res, { allowCredentials: true });
    if (!originState.ok) {
      sendError(
        res,
        originState.status || 403,
        originState.code || "ORIGIN_FORBIDDEN",
        "origin forbidden",
      );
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
        sendError(
          res,
          405,
          "METHOD_NOT_ALLOWED",
          `method ${method} not allowed for ${pathname}`,
          undefined,
          {
            Allow: allow,
          },
        );
      } else {
        sendError(res, 404, "NOT_FOUND", `no v3 route for ${method} ${pathname}`);
      }
      return true;
    }

    const exempt =
      (method === "POST" && pathname === "/api/v3/auth/pair") ||
      (method === "GET" && pathname === "/.well-known/agent-card.json");
    let principal = { role: "anonymous", allowedBots: [], authenticated: false, via: "none" };
    let authDeferredOperatorScope = false;
    if (!exempt) {
      let botKey = extractAuthBotKey(method, pathname, url, null);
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
        // [B11-003] Always defer operator-ui bot-scope ACL to the post-body check
        // below so restricted operators can be authorized against the resource's
        // own botKey / membership (rooms, kanban, tasks, approvals, ...) instead
        // of being blanket-denied whenever the route has no top-level botKey.
        deferOperatorBotScope: true,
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
      authDeferredOperatorScope = auth.deferred === true;
    }

    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const mapped = mapError(err);
      sendError(res, mapped.status, mapped.body.code, mapped.body.error, mapped.body.details);
      return true;
    }

    // Finish the operator-ui bot-scope ACL after the body is available (deferred
    // so oversized payloads are rejected before parsing). When the route carries
    if (authDeferredOperatorScope) {
      const botKey = resolveAuthBotKey(method, pathname, url, body);
      let access = security.authorizeAction(principal, { method, pathname, botKey });
      if (!access.ok && access.code === "BOT_FORBIDDEN" && principal?.role === "operator-ui") {
        const scopedAllowed = authorizeScopedOperatorRoute(principal, {
          method,
          pathname,
          url,
          params,
          body,
        });
        if (scopedAllowed) access = { ok: true, authorized: true, scoped: true };
      }
      if (!access.ok) {
        const status = Number.isInteger(access.status) ? access.status : 403;
        const code = access.code || (status === 401 ? "AUTH_REQUIRED" : "FORBIDDEN");
        sendError(res, status, code, status === 401 ? "authentication required" : "forbidden");
        return true;
      }
    }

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

  /**
   * Time out orphaned `queued` runs (e.g. an in-memory promotion/drain was lost
   * across a restart) and release/promote any deferred wakeup behind them.
   */
  function sweepStaleQueuedRuns() {
    if (closed) return [];
    const nowMs = Number(now());
    const cutoff = nowMs - orphanQueuedTimeoutMs;
    let rows;
    try {
      rows = store.db
        .prepare(
          "SELECT run_id, bot_id FROM bot_runs WHERE status = 'queued' AND updated_at_ms <= ? ORDER BY updated_at_ms ASC, run_id ASC LIMIT 100",
        )
        .all(cutoff);
    } catch {
      return [];
    }
    const swept = [];
    for (const row of rows) {
      if (activeDrainRunIds.has(row.run_id)) continue;
      let wakePayload = null;
      try {
        const wake = store.db
          .prepare(
            "SELECT payload_json FROM wakeup_requests WHERE run_id = ? AND reason = 'room_mention' LIMIT 1",
          )
          .get(row.run_id);
        if (wake) wakePayload = parseJsonSafe(wake.payload_json, {});
      } catch {
        wakePayload = null;
      }
      let drained = null;
      try {
        drained = wakeQueue.releaseAndDrain(row.run_id, {
          finalStatus: "timed_out",
          usage: { error: "orphan_queued_run_timeout" },
        });
      } catch {
        continue;
      }
      swept.push(row.run_id);
      if (wakePayload?.roomId && wakePayload?.memberId) {
        recordWakeupOutcome(
          wakePayload.roomId,
          wakePayload.memberId,
          "failed",
          "orphan_queued_run_timeout",
        );
      }
      if (drained?.promoted?.wakeup?.reason === "room_mention") {
        try {
          schedulePromotedRoomWakeup(drained.promoted, {});
        } catch {
          // Promotion wiring failure must not abort the sweep.
        }
      }
    }
    return swept;
  }

  /**
   * Run one maintenance pass: watchdog sweep, due-routine ticks, expired lease
   * reclaim and budget enforcement. Each item is isolated so one failure never
   * skips the others. Async sweeps are fire-and-forget with rejection guards.
   */
  function runMaintenancePass() {
    if (closed) return;
    const warn = (label, err) => {
      try {
        effectiveLogger?.warn?.(`[v3 maintenance] ${label} failed`, err);
      } catch {
        // Logging must never break the maintenance loop.
      }
    };
    const guardAsync = (label, fn) => {
      try {
        const out = fn();
        if (out && typeof out.then === "function") {
          out.then(
            () => {},
            (err) => {
              warn(label, err);
            },
          );
        }
      } catch (err) {
        warn(label, err);
      }
    };
    guardAsync("watchdog.sweep", () => watchdog.sweep());
    guardAsync("routines.tickDueRoutines", () => routines.tickDueRoutines());
    guardAsync("taskGraph.reclaimExpiredLeases", () => taskGraph.reclaimExpiredLeases());
    guardAsync("budget.runBudgetEnforcementSweep", () => budget.runBudgetEnforcementSweep());
    guardAsync("wakeQueue.sweepStaleQueuedRuns", () => sweepStaleQueuedRuns());
  }

  if (backgroundLoopsEnabled) {
    // Boot-time orphan reaping runs once immediately.
    try {
      watchdog.reapOrphanRunsOnBoot();
    } catch {
      // Boot reaping failures must never prevent the runtime from starting.
    }
    backgroundTimer = setInterval(runMaintenancePass, loopIntervalMs);
    if (typeof backgroundTimer.unref === "function") backgroundTimer.unref();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (backgroundTimer) {
      clearInterval(backgroundTimer);
      backgroundTimer = null;
    }
    for (const client of Array.from(sseClients)) {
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

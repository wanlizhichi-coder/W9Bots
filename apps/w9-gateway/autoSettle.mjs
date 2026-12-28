/**
 * W9Bots Background Dispatched Worker Auto-Settle Module
 *
 * Strictly scoped to background worker subthreads explicitly dispatched by W9Bots
 * (`dispatch_task` and `delegate_to_home_thread`). Never touches ordinary user chat
 * threads, manually created child threads, or Bot permanent Home threads.
 *
 * T3 Code settle contract (verified against T3 Code v0.1.17 server source):
 * - Primary backend API: T3 Code MCP Streamable HTTP (`POST <t3Origin>/mcp`, JSON-RPC 2.0)
 *   invoking tool `t3_thread_organize` with `{ action: "settle", threadId, environmentId? }`.
 *   - Local threads omit `environmentId` (or pass local envId).
 *   - Cross-machine threads pass target `environmentId`; T3 Server's `PeerForwarding`
 *     transparently forwards via `peer_environment_links` (or direct env endpoint map if configured).
 * - Client-side RPC fallback (when frontend is open and Gateway has no MCP token configured):
 *   WebSocket RPC `orchestration.dispatchCommand` with `{ type: "thread.settle", commandId, threadId }`.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";

/**
 * Unified feature/rollback switch for P5 T3 transport pooling & bounded concurrency.
 * Set `W9_T3_MCP_POOL=0` (or `false` / `off` / `no`) to revert immediately to
 * per-call MCP handshakes, non-multiplexed SSH, and serial per-environment polling.
 */
export function isT3McpPoolEnabled(explicitOption) {
  if (typeof explicitOption === "boolean") return explicitOption;
  const raw = String(process.env.W9_T3_MCP_POOL ?? "1").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

const activePooledMcpClients = new Set();
let mcpExitHookRegistered = false;

function ensureMcpExitHook() {
  if (mcpExitHookRegistered) return;
  mcpExitHookRegistered = true;
  process.on("beforeExit", () => {
    if (activePooledMcpClients.size === 0) return;
    for (const client of [...activePooledMcpClients]) {
      activePooledMcpClients.delete(client);
      try {
        void client.close().catch(() => {});
      } catch {
        // best-effort session cleanup on process exit
      }
    }
  });
}

export const AUTO_SETTLE_DISPATCH_ACTIONS = new Set([
  "dispatch_task",
  "delegate_to_home_thread",
]);

/**
 * W1-B P1: bounded retry policy for a completed ordinary worker whose FIRST report was
 * persisted but whose auto-settle RPC failed (so `entry.status === "completed"` while
 * `entry.lastSettledAt` is still null). Delays before each retry: 60s -> 5min -> 15min,
 * then 15min for retries 4 and 5; at most 5 automatic retries.
 */
export const AUTO_SETTLE_MAX_RETRIES = 5;
export const AUTO_SETTLE_RETRY_BACKOFF_MS = Object.freeze([60_000, 300_000, 900_000, 900_000, 900_000]);

/**
 * Decides whether an unsettled completed worker is due for an auto-settle retry.
 * Legacy entries with no schedule get a first backoff window (`needsSchedule: true`).
 */
export function planAutoSettleRetry(entry, nowMs = Date.now()) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const rawCount = Number(entry?.settleRetryCount);
  const retryCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  if (entry?.settleRetryExhaustedAt) {
    return { due: false, retryCount, nextRetryAtMs: null, exhausted: true, needsSchedule: false };
  }
  if (retryCount >= AUTO_SETTLE_MAX_RETRIES) {
    return { due: false, retryCount, nextRetryAtMs: null, exhausted: true, needsSchedule: false };
  }
  const rawNext = Number(entry?.nextSettleRetryAtMs);
  const nextRetryAtMs = Number.isFinite(rawNext) && rawNext > 0 ? rawNext : null;
  if (nextRetryAtMs === null) {
    return {
      due: false,
      retryCount,
      nextRetryAtMs: now + AUTO_SETTLE_RETRY_BACKOFF_MS[0],
      exhausted: false,
      needsSchedule: true,
    };
  }
  return { due: now >= nextRetryAtMs, retryCount, nextRetryAtMs, exhausted: false, needsSchedule: false };
}

/**
 * Computes the retry bookkeeping patch after a failed auto-settle retry attempt.
 * Returns `{ retryCount, nextSettleRetryAtMs, settleRetryExhaustedAt, exhausted }`.
 */
export function nextAutoSettleRetryState(entry, nowMs = Date.now()) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const rawCount = Number(entry?.settleRetryCount);
  const prev = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
  const retryCount = prev + 1;
  if (retryCount >= AUTO_SETTLE_MAX_RETRIES) {
    return {
      retryCount,
      nextSettleRetryAtMs: null,
      settleRetryExhaustedAt: new Date(now).toISOString(),
      exhausted: true,
    };
  }
  const delay =
    AUTO_SETTLE_RETRY_BACKOFF_MS[Math.min(retryCount, AUTO_SETTLE_RETRY_BACKOFF_MS.length - 1)];
  return {
    retryCount,
    nextSettleRetryAtMs: now + delay,
    settleRetryExhaustedAt: null,
    exhausted: false,
  };
}

const MAX_DISPATCHED_WORKERS = 200;
const MAX_SETTLED_REPORT_IDS = 300;
const MCP_PROTOCOL_VERSION = "2025-06-18";

const RUNNING_STATUSES = new Set([
  "running",
  "working",
  "preparing",
  "starting",
  "queued",
  "waiting",
]);

const INTERRUPTED_STATUSES = new Set([
  "interrupted",
  "aborted",
  "cancelled",
  "canceled",
  "rolled_back",
]);

const FAILED_STATUSES = new Set(["failed", "error", "limited"]);

const ATTENTION_STATUSES = new Set([
  "attention",
  "approval",
  "input",
  "action",
  "request",
  "waiting_confirmation",
]);

/**
 * Parses `botKey` formatted as `<environmentId>:<homeThreadId>`.
 * `homeThreadId` may itself contain colons (e.g. `mcp:<uuid>`), so we split on the first colon.
 */
export function parseBotKey(botKey) {
  if (typeof botKey !== "string") return null;
  const trimmed = botKey.trim();
  const idx = trimmed.indexOf(":");
  if (idx <= 0 || idx >= trimmed.length - 1) return null;
  const environmentId = trimmed.slice(0, idx).trim();
  const threadId = trimmed.slice(idx + 1).trim();
  if (!environmentId || !threadId) return null;
  return { environmentId, threadId };
}

/**
 * Strictly normalizes proactive report event kind without silently defaulting unknown,
 * interrupted, cancelled, or running statuses to `"completed"`.
 */
export function normalizeProactiveEventKind(rawEventKind, worker = {}) {
  const runStatus =
    typeof worker?.runStatus === "string" ? worker.runStatus.trim().toLowerCase() : "";

  if (worker?.isRunning === true || RUNNING_STATUSES.has(runStatus)) {
    return "working";
  }
  if (worker?.hasPendingRequests === true || worker?.isWaitingForConfirmation === true) {
    return "attention";
  }
  if (FAILED_STATUSES.has(runStatus)) {
    return "failed";
  }
  if (INTERRUPTED_STATUSES.has(runStatus)) {
    return "interrupted";
  }

  const raw = typeof rawEventKind === "string" ? rawEventKind.trim().toLowerCase() : "";
  if (raw === "completed") return "completed";
  if (FAILED_STATUSES.has(raw)) return "failed";
  if (INTERRUPTED_STATUSES.has(raw)) return "interrupted";
  if (ATTENTION_STATUSES.has(raw)) return "attention";
  if (RUNNING_STATUSES.has(raw)) return "working";
  return "unknown";
}

function normalizeOptionalTimestamp(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function normalizeWatchUntilMs(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeDispatchedWorkerEntry(raw, botHomeThreadId) {
  if (!raw || typeof raw !== "object") return null;
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  const environmentId = typeof raw.environmentId === "string" ? raw.environmentId.trim() : "";
  const sourceAction = typeof raw.sourceAction === "string" ? raw.sourceAction.trim() : "";
  if (!threadId || !environmentId || !AUTO_SETTLE_DISPATCH_ACTIONS.has(sourceAction)) return null;
  // Home-thread tracking entries are ONLY valid for gateway-dispatched `delegate_to_home_thread`
  // actions explicitly flagged `isHomeThread: true`. Ordinary `dispatch_task` workers can never
  // register the Bot's permanent Home thread.
  const isHomeThread = raw.isHomeThread === true && sourceAction === "delegate_to_home_thread";
  if (botHomeThreadId && threadId === botHomeThreadId && !isHomeThread) return null;
  return {
    threadId,
    environmentId,
    title: typeof raw.title === "string" ? raw.title : "",
    sourceAction,
    actionId: typeof raw.actionId === "string" ? raw.actionId : "",
    messageId: typeof raw.messageId === "string" ? raw.messageId : "",
    dispatchedAt: typeof raw.dispatchedAt === "string" ? raw.dispatchedAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    status: typeof raw.status === "string" ? raw.status : "dispatched",
    lastReportId: typeof raw.lastReportId === "string" ? raw.lastReportId : null,
    lastRunId: typeof raw.lastRunId === "string" ? raw.lastRunId : null,
    lastSettledAt: typeof raw.lastSettledAt === "string" ? raw.lastSettledAt : null,
    lastSettledReportId: typeof raw.lastSettledReportId === "string" ? raw.lastSettledReportId : null,
    lastSettledRunId: typeof raw.lastSettledRunId === "string" ? raw.lastSettledRunId : null,
    lastReportedRunId: normalizeOptionalTimestamp(raw.lastReportedRunId),
    lastReportedState: normalizeOptionalTimestamp(raw.lastReportedState),
    watchStoppedAt: normalizeOptionalTimestamp(raw.watchStoppedAt),
    // W1-B P1: auto-settle retry bookkeeping survives every normalization pass.
    settleRetryCount:
      typeof raw.settleRetryCount === "number" && Number.isFinite(raw.settleRetryCount) && raw.settleRetryCount > 0
        ? Math.floor(raw.settleRetryCount)
        : 0,
    nextSettleRetryAtMs:
      typeof raw.nextSettleRetryAtMs === "number" &&
      Number.isFinite(raw.nextSettleRetryAtMs) &&
      raw.nextSettleRetryAtMs > 0
        ? raw.nextSettleRetryAtMs
        : null,
    settleRetryExhaustedAt: normalizeOptionalTimestamp(raw.settleRetryExhaustedAt),
    ...(isHomeThread
      ? {
          isHomeThread: true,
          baselineRunId: normalizeOptionalTimestamp(raw.baselineRunId),
          baselineRunCount:
            typeof raw.baselineRunCount === "number" && Number.isFinite(raw.baselineRunCount)
              ? Math.max(0, Math.floor(raw.baselineRunCount))
              : null,
          lastReportedRunId: normalizeOptionalTimestamp(raw.lastReportedRunId),
          lastReportedAt: normalizeOptionalTimestamp(raw.lastReportedAt),
          watchUntilMs: normalizeWatchUntilMs(raw.watchUntilMs),
        }
      : {}),
  };
}

/**
 * Registers or updates a dispatched background worker on a Bot record.
 * - `dispatch_task` and `delegate_to_home_thread` create/update entries.
 * - `message_worker` (`updateOnlyExisting: true`) ONLY re-arms an already-registered
 *   dispatched worker; it NEVER promotes an ordinary or manually created thread.
 * - Bot permanent Home thread is ALWAYS rejected.
 */
export function upsertDispatchedWorker(bot, input, options = {}) {
  const { updateOnlyExisting = false } = options;
  const home = parseBotKey(bot?.botKey);
  const threadId = typeof input?.threadId === "string" ? input.threadId.trim() : "";
  const environmentId = typeof input?.environmentId === "string" ? input.environmentId.trim() : "";
  const sourceAction = typeof input?.sourceAction === "string" ? input.sourceAction.trim() : "";

  if (!threadId || !environmentId) return null;
  // Exact Bot Home thread may ONLY be tracked by an explicit gateway Home-thread dispatch entry
  // (`delegate_to_home_thread` with `isHomeThread: true`). Ordinary workers stay rejected.
  const allowHomeThread = input?.isHomeThread === true && sourceAction === "delegate_to_home_thread";
  if (home && threadId === home.threadId && !allowHomeThread) return null;
  if (!Array.isArray(bot.dispatchedWorkers)) bot.dispatchedWorkers = [];

  const nowIso = typeof input?.dispatchedAt === "string" && input.dispatchedAt
    ? input.dispatchedAt
    : new Date().toISOString();

  const homeFields = allowHomeThread
    ? {
        isHomeThread: true,
        baselineRunId: normalizeOptionalTimestamp(input.baselineRunId),
        baselineRunCount:
          typeof input.baselineRunCount === "number" && Number.isFinite(input.baselineRunCount)
            ? Math.max(0, Math.floor(input.baselineRunCount))
            : null,
        lastReportedRunId: null,
        lastReportedAt: null,
        watchUntilMs: normalizeWatchUntilMs(input.watchUntilMs),
      }
    : null;

  const existing = bot.dispatchedWorkers.find(
    (w) => w.threadId === threadId && w.environmentId === environmentId,
  );
  if (existing) {
    if (typeof input?.title === "string" && input.title.trim()) {
      existing.title = input.title.trim();
    }
    if (typeof input?.actionId === "string" && input.actionId) existing.actionId = input.actionId;
    if (typeof input?.messageId === "string" && input.messageId) existing.messageId = input.messageId;
    existing.updatedAt = nowIso;
    if (typeof input?.status === "string" && input.status) {
      existing.status = input.status;
    } else {
      existing.status = "dispatched";
    }
    if (homeFields && existing.isHomeThread === true) {
      // Re-arming the same Home thread with a fresh dispatch: reset baseline/report watermark.
      existing.baselineRunId = homeFields.baselineRunId;
      existing.baselineRunCount = homeFields.baselineRunCount;
      existing.lastReportedRunId = null;
      existing.lastReportedAt = null;
      existing.watchUntilMs = homeFields.watchUntilMs;
      existing.dispatchedAt = nowIso;
      existing.sourceAction = sourceAction;
    }
    return existing;
  }

  if (updateOnlyExisting || !AUTO_SETTLE_DISPATCH_ACTIONS.has(sourceAction)) {
    return null;
  }

  const entry = {
    threadId,
    environmentId,
    title: typeof input?.title === "string" ? input.title.trim() : "",
    sourceAction,
    actionId: typeof input?.actionId === "string" ? input.actionId : "",
    messageId: typeof input?.messageId === "string" ? input.messageId : "",
    dispatchedAt: nowIso,
    updatedAt: nowIso,
    status: typeof input?.status === "string" && input.status ? input.status : "dispatched",
    lastReportId: null,
    lastRunId: null,
    lastSettledAt: null,
    lastSettledReportId: null,
    lastSettledRunId: null,
    settleRetryCount: 0,
    nextSettleRetryAtMs: null,
    settleRetryExhaustedAt: null,
    ...(homeFields || {}),
  };
  bot.dispatchedWorkers.push(entry);
  if (bot.dispatchedWorkers.length > MAX_DISPATCHED_WORKERS) {
    bot.dispatchedWorkers = bot.dispatchedWorkers.slice(-MAX_DISPATCHED_WORKERS);
  }
  return entry;
}

/**
 * Ensures `dispatchedWorkers` and `settledReportIds` exist on a loaded bot record,
 * sanitizes out any Home thread entries, and backfills already-dispatched workers
 * from persisted `messages[].actions[]` so pre-existing tasks remain recognized.
 */
export function ensureBotAutoSettleState(bot) {
  const home = parseBotKey(bot?.botKey);
  const homeThreadId = home?.threadId || "";
  const rawWorkers = Array.isArray(bot?.dispatchedWorkers) ? bot.dispatchedWorkers : [];
  const normalized = [];
  const seen = new Set();

  for (const item of rawWorkers) {
    const clean = normalizeDispatchedWorkerEntry(item, homeThreadId);
    if (!clean) continue;
    const key = `${clean.environmentId}::${clean.threadId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(clean);
  }
  bot.dispatchedWorkers = normalized.slice(-MAX_DISPATCHED_WORKERS);

  if (Array.isArray(bot?.messages)) {
    for (const msg of bot.messages) {
      if (!Array.isArray(msg?.actions)) continue;
      for (const act of msg.actions) {
        if (
          act &&
          AUTO_SETTLE_DISPATCH_ACTIONS.has(act.name) &&
          act.status === "dispatched" &&
          typeof act.linkedThreadId === "string" &&
          typeof act.linkedEnvironmentId === "string"
        ) {
          const key = `${act.linkedEnvironmentId.trim()}::${act.linkedThreadId.trim()}`;
          if (!seen.has(key)) {
            const added = upsertDispatchedWorker(bot, {
              threadId: act.linkedThreadId,
              environmentId: act.linkedEnvironmentId,
              title: act.linkedTitle || act.args?.title || "",
              sourceAction: act.name,
              actionId: act.id || "",
              messageId: msg.id || "",
              dispatchedAt: act.dispatchedAt || msg.createdAt || new Date().toISOString(),
              ...(act.name === "delegate_to_home_thread" && act.isHomeThread === true
                ? {
                    isHomeThread: true,
                    baselineRunId: act.baselineRunId,
                    baselineRunCount: act.baselineRunCount,
                    watchUntilMs: act.watchUntilMs,
                  }
                : {}),
            });
            if (added) seen.add(key);
          }
        }
      }
    }
  }

  bot.settledReportIds = Array.isArray(bot?.settledReportIds)
    ? bot.settledReportIds.filter((x) => typeof x === "string" && x.trim()).slice(-MAX_SETTLED_REPORT_IDS)
    : [];
  return bot;
}

/**
 * Single authoritative gate deciding whether a proactive worker report may trigger
 * automatic thread settlement (`thread.settle` / `t3_thread_organize(action="settle")`).
 */
export function evaluateAutoSettleEligibility({
  botKey,
  bot,
  reportId,
  eventKind,
  worker = {},
  reportPersisted = false,
  deduplicated = false,
}) {
  if (!reportPersisted) {
    return { eligible: false, reason: "report_not_persisted" };
  }
  // HARD SAFETY RED LINE: the Bot's permanent Home thread can NEVER be auto-settled,
  // regardless of how it was dispatched, what status was reported, or dedupe flags.
  const home = parseBotKey(botKey);
  const rawThreadId = typeof worker?.threadId === "string" ? worker.threadId.trim() : "";
  const rawEnvironmentId =
    typeof worker?.environmentId === "string" ? worker.environmentId.trim() : "";
  const rawDispatchedWorkers = Array.isArray(bot?.dispatchedWorkers) ? bot.dispatchedWorkers : [];
  const matchedHomeEntry = rawDispatchedWorkers.find(
    (entry) =>
      entry &&
      entry.isHomeThread === true &&
      typeof entry.threadId === "string" &&
      entry.threadId.trim() === rawThreadId &&
      (!rawEnvironmentId ||
        (typeof entry.environmentId === "string" &&
          entry.environmentId.trim() === rawEnvironmentId)),
  );
  if (
    worker?.isHomeThread === true ||
    (home && rawThreadId && rawThreadId === home.threadId) ||
    matchedHomeEntry
  ) {
    return { eligible: false, reason: "bot_home_thread" };
  }

  if (deduplicated) {
    return { eligible: false, reason: "deduplicated" };
  }

  const normalizedKind = normalizeProactiveEventKind(eventKind, worker);
  if (normalizedKind !== "completed") {
    return { eligible: false, reason: `event_kind_${normalizedKind}` };
  }

  const runStatus =
    typeof worker?.runStatus === "string" ? worker.runStatus.trim().toLowerCase() : "";
  if (runStatus && runStatus !== "completed") {
    return { eligible: false, reason: `run_status_${runStatus}` };
  }

  if (
    worker?.isRunning === true ||
    worker?.hasPendingRequests === true ||
    worker?.isWaitingForConfirmation === true
  ) {
    return { eligible: false, reason: "worker_not_idle" };
  }

  if (worker?.isUserChat === true) {
    return { eligible: false, reason: "excluded_thread_kind" };
  }

  const threadId = rawThreadId;
  const environmentId = rawEnvironmentId;
  if (!threadId || !environmentId) {
    return { eligible: false, reason: "missing_worker_ref" };
  }

  const dispatchedWorkers = rawDispatchedWorkers;
  const workerEntry = dispatchedWorkers.find(
    (entry) =>
      entry.threadId === threadId &&
      entry.environmentId === environmentId &&
      entry.isHomeThread !== true &&
      AUTO_SETTLE_DISPATCH_ACTIONS.has(entry.sourceAction),
  );
  if (!workerEntry) {
    return { eligible: false, reason: "not_dispatched_worker" };
  }

  const settledReportIds = Array.isArray(bot?.settledReportIds) ? bot.settledReportIds : [];
  if (reportId && settledReportIds.includes(reportId)) {
    return { eligible: false, reason: "already_settled_report" };
  }

  const runId = typeof worker?.runId === "string" ? worker.runId.trim() : "";
  if (runId && workerEntry.lastSettledRunId && workerEntry.lastSettledRunId === runId) {
    return { eligible: false, reason: "already_settled_run" };
  }
  if (!runId && reportId && workerEntry.lastSettledReportId === reportId) {
    return { eligible: false, reason: "already_settled_report" };
  }

  return {
    eligible: true,
    reason: null,
    target: {
      environmentId,
      threadId,
      runId: runId || null,
      sourceAction: workerEntry.sourceAction,
    },
    workerEntry,
  };
}

/**
 * Records successful settlement on the Bot record for durable idempotency across restarts.
 */
export function recordWorkerSettled(bot, { reportId, environmentId, threadId, runId, settledAt }) {
  ensureBotAutoSettleState(bot);
  const nowIso = settledAt || new Date().toISOString();
  if (reportId && !bot.settledReportIds.includes(reportId)) {
    bot.settledReportIds.push(reportId);
    if (bot.settledReportIds.length > MAX_SETTLED_REPORT_IDS) {
      bot.settledReportIds = bot.settledReportIds.slice(-MAX_SETTLED_REPORT_IDS);
    }
  }
  const entry = bot.dispatchedWorkers.find(
    (w) => w.threadId === threadId && w.environmentId === environmentId,
  );
  if (entry) {
    entry.status = "completed";
    entry.updatedAt = nowIso;
    entry.lastSettledAt = nowIso;
    // Settled: clear any pending auto-settle retry bookkeeping.
    entry.settleRetryCount = 0;
    entry.nextSettleRetryAtMs = null;
    entry.settleRetryExhaustedAt = null;
    if (reportId) {
      entry.lastReportId = reportId;
      entry.lastSettledReportId = reportId;
    }
    if (runId) {
      entry.lastRunId = runId;
      entry.lastSettledRunId = runId;
    }
  }
  return bot;
}

/**
 * Parses Streamable HTTP MCP response bodies (supports both `application/json` and
 * `text/event-stream` payloads matching T3 Code's `AcpMcpStdioBridge.ts`).
 */
export async function parseMcpResponsePayloads(response) {
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  const text = await response.text();
  if (!text.trim()) return [];

  if (contentType.includes("text/event-stream")) {
    const payloads = [];
    const blocks = text.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines = [];
      for (const rawLine of block.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const joined = dataLines.join("\n").trim();
      if (!joined || joined === "[DONE]") continue;
      try {
        const parsed = JSON.parse(joined);
        if (Array.isArray(parsed)) payloads.push(...parsed);
        else payloads.push(parsed);
      } catch {
        // ignore non-JSON SSE heartbeat frames
      }
    }
    return payloads;
  }

  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function readLocalT3RuntimeOrigin(t3Home) {
  try {
    const fp = path.join(t3Home, "userdata", "server-runtime.json");
    const raw = fs.readFileSync(fp, "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.origin === "string" && parsed.origin.trim()) {
      return parsed.origin.trim().replace(/\/+$/, "");
    }
  } catch {
    // ignore missing/unreadable runtime file
  }
  return "http://127.0.0.1:3773";
}

function readLocalT3EnvironmentId(t3Home) {
  try {
    const fp = path.join(t3Home, "userdata", "environment-id");
    const raw = fs.readFileSync(fp, "utf8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

function readTokenFromFile(filePath) {
  if (!filePath || typeof filePath !== "string") return "";
  try {
    return fs.readFileSync(filePath.trim(), "utf8").trim();
  } catch {
    return "";
  }
}

function parseEnvEndpointsJson(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Creates a sanctioned T3 Code MCP HTTP client for calling `t3_thread_organize` (settle)
 * and `t3_thread_read` across local and linked cross-machine environments.
 *
 * Cross-machine routing strategy:
 * 1. If `envEndpoints[environmentId]` is configured (via `options.envEndpoints` or
 *    `W9_T3_ENV_ENDPOINTS`), routes directly to that environment's `/mcp` endpoint.
 * 2. Otherwise connects to the local Mac mini Server T3 `/mcp` endpoint (discovered from
 *    `~/.t3/userdata/server-runtime.json` or `W9_T3_MCP_URL`) and passes `environmentId`
 *    when targeting a remote machine — T3 Server's built-in `PeerForwarding` forwards the
 *    call via `peer_environment_links` (Mac mini Client / MacBook).
 */
export function createT3McpClient(options = {}) {
  const t3Home = options.t3Home || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number(options.timeoutMs ?? process.env.W9_T3_SETTLE_TIMEOUT_MS ?? 10000);
  const explicitPoolOption = typeof options.sessionPool === "boolean" ? options.sessionPool : undefined;
  const sessionTtlMsRaw = Number(options.sessionTtlMs ?? process.env.W9_T3_MCP_SESSION_TTL_MS ?? 10 * 60 * 1000);
  const sessionTtlMs =
    Number.isFinite(sessionTtlMsRaw) && sessionTtlMsRaw > 0 ? sessionTtlMsRaw : 10 * 60 * 1000;

  // Per-mcpUrl session cache (`mcpUrl -> { mcpUrl, token, sessionId, protocolVersion, lastUsedAt }`)
  // and single-flight initialization promises so concurrent cold callers share one handshake.
  const sessions = new Map();
  const inFlightInits = new Map();
  let reqSeq = 1;
  let poolGeneration = 0;
  const stats = { hits: 0, misses: 0, reconnects: 0, closes: 0 };

  function resolveTarget(environmentId) {
    const targetEnvId = typeof environmentId === "string" ? environmentId.trim() : "";
    const envEndpoints = parseEnvEndpointsJson(
      options.envEndpoints ?? process.env.W9_T3_ENV_ENDPOINTS,
    );

    if (targetEnvId && envEndpoints[targetEnvId] && typeof envEndpoints[targetEnvId] === "object") {
      const entry = envEndpoints[targetEnvId];
      const entryOrigin =
        typeof entry.origin === "string" && entry.origin.trim()
          ? entry.origin.trim().replace(/\/+$/, "")
          : "";
      const entryUrl =
        typeof entry.mcpUrl === "string" && entry.mcpUrl.trim()
          ? entry.mcpUrl.trim()
          : entryOrigin
            ? `${entryOrigin}/mcp`
            : "";
      const entryToken =
        (typeof entry.token === "string" ? entry.token.trim() : "") ||
        readTokenFromFile(entry.tokenFile);
      if (entryUrl && entryToken) {
        return {
          mcpUrl: entryUrl,
          token: entryToken,
          passEnvironmentId: false,
          routeMode: "direct-env",
        };
      }
    }

    const token =
      (typeof options.token === "string" ? options.token.trim() : "") ||
      (process.env.W9_T3_MCP_TOKEN || "").trim() ||
      readTokenFromFile(options.tokenFile ?? process.env.W9_T3_MCP_TOKEN_FILE);
    if (!token) return null;

    const explicitUrl =
      (typeof options.mcpUrl === "string" ? options.mcpUrl.trim() : "") ||
      (process.env.W9_T3_MCP_URL || "").trim();
    const origin =
      (typeof options.t3Origin === "string" ? options.t3Origin.trim().replace(/\/+$/, "") : "") ||
      (process.env.W9_T3_ORIGIN || "").trim().replace(/\/+$/, "") ||
      readLocalT3RuntimeOrigin(t3Home);
    const mcpUrl = explicitUrl || `${origin}/mcp`;

    const localEnvId =
      (typeof options.localEnvironmentId === "string" ? options.localEnvironmentId.trim() : "") ||
      (process.env.W9_T3_LOCAL_ENV_ID || "").trim() ||
      readLocalT3EnvironmentId(t3Home);

    const passEnvironmentId = Boolean(targetEnvId && (!localEnvId || targetEnvId !== localEnvId));
    return {
      mcpUrl,
      token,
      passEnvironmentId,
      routeMode: passEnvironmentId ? "peer-forward" : "local",
    };
  }

  function isConfigured(environmentId) {
    return resolveTarget(environmentId) !== null;
  }

  function isRetryableSessionError(err) {
    if (!err) return false;
    // Application-level tool errors mean the session is alive; never drop or retry.
    if (err.isToolError === true) return false;
    const status = Number(err.httpStatus);
    if (status === 404 || status === 410) return true;
    if (status === 401 || status === 403) return false;
    const msg = String(err.message || "");
    if (status === 400 && /session|not initialized|expired/i.test(msg)) return true;
    if (err.isRpcError === true) {
      return /session|not initialized|expired/i.test(msg);
    }
    if (Number.isFinite(status) && status > 0) return false;
    if (err.name === "AbortError") return false;
    // No HTTP status and not an application/RPC error -> transport / socket failure.
    return true;
  }

  async function deleteSessionBestEffort(session) {
    if (!session?.sessionId) return;
    stats.closes += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 2000));
    try {
      await fetchImpl(session.mcpUrl, {
        method: "DELETE",
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${session.token}`,
          "mcp-session-id": session.sessionId,
          ...(session.protocolVersion ? { "mcp-protocol-version": session.protocolVersion } : {}),
        },
        signal: ctrl.signal,
      });
    } catch {
      // best-effort session termination
    } finally {
      clearTimeout(timer);
    }
  }

  async function callToolOneShot(target, toolName, args) {
    let sessionId = null;
    let protocolVersion = MCP_PROTOCOL_VERSION;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);

    const buildHeaders = (extra = {}) => ({
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${target.token}`,
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      ...extra,
    });

    const postRpc = async (body, extraHeaders = {}) => {
      const res = await fetchImpl(target.mcpUrl, {
        method: "POST",
        headers: buildHeaders({
          "content-type": "application/json",
          ...extraHeaders,
        }),
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const respSession = res.headers?.get?.("mcp-session-id");
      if (respSession) sessionId = respSession;
      if (!res.ok) {
        const snippet = await res.text().catch(() => "");
        const err = new Error(
          `T3 MCP HTTP ${res.status}${snippet ? `: ${snippet.slice(0, 240)}` : ""}`,
        );
        err.httpStatus = res.status;
        throw err;
      }
      return parseMcpResponsePayloads(res);
    };

    try {
      // 1. Initialize MCP session
      const initId = `w9-init-${reqSeq++}`;
      const initPayloads = await postRpc({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "w9bots-gateway", version: "2.6" },
        },
      });
      const initEnv = initPayloads.find((p) => p && typeof p === "object" && p.id === initId);
      if (initEnv?.error) {
        throw new Error(`T3 MCP initialize failed: ${initEnv.error.message || JSON.stringify(initEnv.error)}`);
      }
      if (typeof initEnv?.result?.protocolVersion === "string" && initEnv.result.protocolVersion) {
        protocolVersion = initEnv.result.protocolVersion;
      }

      // 2. Send initialized notification
      await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

      // 3. Call tool
      const callId = `w9-call-${reqSeq++}`;
      const callPayloads = await postRpc(
        {
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
          },
        },
        {
          "mcp-method": "tools/call",
          "mcp-name": toolName,
        },
      );
      const callEnv = callPayloads.find((p) => p && typeof p === "object" && p.id === callId);
      if (!callEnv) {
        throw new Error(`T3 MCP ${toolName} returned no JSON-RPC response envelope`);
      }
      if (callEnv.error) {
        throw new Error(
          `T3 MCP ${toolName} RPC error (${callEnv.error.code ?? "unknown"}): ${callEnv.error.message || JSON.stringify(callEnv.error)}`,
        );
      }
      const toolResult = callEnv.result;
      if (toolResult?.isError === true) {
        const errText =
          toolResult?.content?.find?.((part) => typeof part?.text === "string")?.text ||
          JSON.stringify(toolResult);
        throw new Error(`T3 MCP ${toolName} tool error: ${errText.slice(0, 300)}`);
      }
      return toolResult?.structuredContent ?? toolResult;
    } finally {
      clearTimeout(timer);
      if (sessionId) {
        try {
          await fetchImpl(target.mcpUrl, {
            method: "DELETE",
            headers: buildHeaders(),
          });
        } catch {
          // best-effort session termination
        }
      }
    }
  }

  async function establishSession(target) {
    const key = target.mcpUrl;
    const existingInit = inFlightInits.get(key);
    if (existingInit && existingInit.token === target.token && existingInit.gen === poolGeneration) {
      return existingInit.promise;
    }
    const gen = poolGeneration;
    const initPromise = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      let sessionId = null;
      let protocolVersion = MCP_PROTOCOL_VERSION;
      try {
        const buildHeaders = (extra = {}) => ({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${target.token}`,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
          ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
          ...extra,
        });
        const postRpc = async (body, extraHeaders = {}) => {
          const res = await fetchImpl(target.mcpUrl, {
            method: "POST",
            headers: buildHeaders({
              "content-type": "application/json",
              ...extraHeaders,
            }),
            body: JSON.stringify(body),
            signal: ctrl.signal,
          });
          const respSession = res.headers?.get?.("mcp-session-id");
          if (respSession) sessionId = respSession;
          if (!res.ok) {
            const snippet = await res.text().catch(() => "");
            const err = new Error(
              `T3 MCP HTTP ${res.status}${snippet ? `: ${snippet.slice(0, 240)}` : ""}`,
            );
            err.httpStatus = res.status;
            throw err;
          }
          return parseMcpResponsePayloads(res);
        };

        const initId = `w9-init-${reqSeq++}`;
        const initPayloads = await postRpc({
          jsonrpc: "2.0",
          id: initId,
          method: "initialize",
          params: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "w9bots-gateway", version: "2.6" },
          },
        });
        const initEnv = initPayloads.find((p) => p && typeof p === "object" && p.id === initId);
        if (initEnv?.error) {
          const err = new Error(
            `T3 MCP initialize failed: ${initEnv.error.message || JSON.stringify(initEnv.error)}`,
          );
          err.isRpcError = true;
          throw err;
        }
        if (typeof initEnv?.result?.protocolVersion === "string" && initEnv.result.protocolVersion) {
          protocolVersion = initEnv.result.protocolVersion;
        }

        await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" });

        const session = {
          mcpUrl: target.mcpUrl,
          token: target.token,
          sessionId,
          protocolVersion,
          lastUsedAt: Date.now(),
        };
        if (sessionId) {
          if (gen === poolGeneration) {
            sessions.set(key, session);
            activePooledMcpClients.add(clientApi);
            ensureMcpExitHook();
          } else {
            // Client was closed while handshake was in flight: clean up orphaned session.
            void deleteSessionBestEffort(session);
          }
        }
        return session;
      } finally {
        clearTimeout(timer);
        if (inFlightInits.get(key)?.promise === initPromise) {
          inFlightInits.delete(key);
        }
      }
    })();
    inFlightInits.set(key, { token: target.token, gen, promise: initPromise });
    return initPromise;
  }

  async function invokeToolsCall(target, session, toolName, args) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const callId = `w9-call-${reqSeq++}`;
      const res = await fetchImpl(target.mcpUrl, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${target.token}`,
          ...(session.sessionId ? { "mcp-session-id": session.sessionId } : {}),
          ...(session.protocolVersion ? { "mcp-protocol-version": session.protocolVersion } : {}),
          "content-type": "application/json",
          "mcp-method": "tools/call",
          "mcp-name": toolName,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: callId,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
          },
        }),
        signal: ctrl.signal,
      });
      const respSession = res.headers?.get?.("mcp-session-id");
      if (respSession) session.sessionId = respSession;
      if (!res.ok) {
        const snippet = await res.text().catch(() => "");
        const err = new Error(
          `T3 MCP HTTP ${res.status}${snippet ? `: ${snippet.slice(0, 240)}` : ""}`,
        );
        err.httpStatus = res.status;
        throw err;
      }
      const callPayloads = await parseMcpResponsePayloads(res);
      const callEnv = callPayloads.find((p) => p && typeof p === "object" && p.id === callId);
      if (!callEnv) {
        throw new Error(`T3 MCP ${toolName} returned no JSON-RPC response envelope`);
      }
      if (callEnv.error) {
        const err = new Error(
          `T3 MCP ${toolName} RPC error (${callEnv.error.code ?? "unknown"}): ${callEnv.error.message || JSON.stringify(callEnv.error)}`,
        );
        err.rpcCode = callEnv.error.code;
        err.isRpcError = true;
        throw err;
      }
      const toolResult = callEnv.result;
      if (toolResult?.isError === true) {
        const errText =
          toolResult?.content?.find?.((part) => typeof part?.text === "string")?.text ||
          JSON.stringify(toolResult);
        const err = new Error(`T3 MCP ${toolName} tool error: ${errText.slice(0, 300)}`);
        err.isToolError = true;
        throw err;
      }
      session.lastUsedAt = Date.now();
      return toolResult?.structuredContent ?? toolResult;
    } finally {
      clearTimeout(timer);
    }
  }

  async function callTool(target, toolName, args) {
    if (!isT3McpPoolEnabled(explicitPoolOption)) {
      return callToolOneShot(target, toolName, args);
    }
    const key = target.mcpUrl;
    const now = Date.now();
    let session = sessions.get(key) || null;
    if (session) {
      const valid =
        session.token === target.token &&
        Boolean(session.sessionId) &&
        now - session.lastUsedAt < sessionTtlMs;
      if (valid) {
        stats.hits += 1;
      } else {
        sessions.delete(key);
        if (sessions.size === 0) activePooledMcpClients.delete(clientApi);
        session = null;
      }
    }
    if (!session) {
      stats.misses += 1;
      session = await establishSession(target);
    }

    try {
      return await invokeToolsCall(target, session, toolName, args);
    } catch (err) {
      if (!isRetryableSessionError(err)) {
        throw err;
      }
      // Invalidate the broken/expired session (guarded by identity so concurrent reconnects aren't clobbered)
      // and reconnect once.
      if (sessions.get(key) === session) {
        sessions.delete(key);
        if (sessions.size === 0) activePooledMcpClients.delete(clientApi);
      }
      stats.reconnects += 1;
      const freshSession = await establishSession(target);
      return await invokeToolsCall(target, freshSession, toolName, args);
    }
  }

  async function close() {
    poolGeneration += 1;
    activePooledMcpClients.delete(clientApi);
    const entries = [...sessions.values()];
    sessions.clear();
    inFlightInits.clear();
    await Promise.allSettled(entries.map((entry) => deleteSessionBestEffort(entry)));
  }

  function getPoolStats() {
    return {
      enabled: isT3McpPoolEnabled(explicitPoolOption),
      size: sessions.size,
      hits: stats.hits,
      misses: stats.misses,
      reconnects: stats.reconnects,
      closes: stats.closes,
    };
  }

  async function settleThread({ environmentId, threadId }) {
    const target = resolveTarget(environmentId);
    if (!target) {
      const err = new Error("T3 MCP credentials not configured on Gateway");
      err.code = "T3_MCP_UNCONFIGURED";
      throw err;
    }
    const args = {
      action: "settle",
      threadId,
      ...(target.passEnvironmentId ? { environmentId } : {}),
    };
    const result = await callTool(target, "t3_thread_organize", args);
    return {
      ok: true,
      via: "t3-mcp",
      routeMode: target.routeMode,
      sequence: typeof result?.sequence === "number" ? result.sequence : null,
      settlesWhenTurnEnds: result?.settlesWhenTurnEnds === true,
    };
  }

  async function readThread({ environmentId, threadId, limit = 20 }) {
    const target = resolveTarget(environmentId);
    if (!target) {
      const err = new Error("T3 MCP credentials not configured on Gateway");
      err.code = "T3_MCP_UNCONFIGURED";
      throw err;
    }
    const args = {
      threadId,
      view: "messages",
      limit,
      ...(target.passEnvironmentId ? { environmentId } : {}),
    };
    return callTool(target, "t3_thread_read", args);
  }

  async function sendToThread({ environmentId, threadId, message }) {
    const target = resolveTarget(environmentId);
    if (!target) {
      const err = new Error("T3 MCP credentials not configured on Gateway");
      err.code = "T3_MCP_UNCONFIGURED";
      throw err;
    }
    if (typeof message !== "string" || !message.trim()) {
      throw new Error("sendToThread requires a non-empty message");
    }
    const args = {
      threadId,
      message,
      ...(target.passEnvironmentId ? { environmentId } : {}),
    };
    const result = await callTool(target, "t3_thread_send", args);
    return {
      ok: true,
      via: "t3-mcp",
      routeMode: target.routeMode,
      threadId,
      runId: result?.runId ?? null,
      delivery: result?.delivery ?? null,
      requestId: result?.requestId ?? null,
      raw: result,
    };
  }

  const clientApi = {
    resolveTarget,
    isConfigured,
    settleThread,
    readThread,
    sendToThread,
    close,
    getPoolStats,
  };
  return clientApi;
}

// ---------------------------------------------------------------------------
// Official `t3` CLI bridge (local + cross-machine over SSH, execFile only)
// ---------------------------------------------------------------------------

const CLI_THREAD_ID_RE = /^[a-zA-Z0-9:._-]{1,128}$/;
const CLI_PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const CLI_SSH_TARGET_RE = /^[a-zA-Z0-9._@-]{1,128}$/;
// eslint-disable-next-line no-control-regex
const CLI_SHELL_META_RE = /[;&|`$<>\n\r"']/;

const T3_NATIVE_GEMINI_MODELS = new Set([
  "gemini-4-neon",
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-carbon",
]);
const T3_NATIVE_CODEX_MODELS = new Set([
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
]);

/**
 * Maps a W9Bots fast-chat model slug to the corresponding T3 Code thread
 * `{ provider, model }` configuration for `t3 thread configure`.
 * Never returns a disallowed `fable 5.2` model, and never routes Claude through
 * `antigravity` (always `claudeAgent`). Returns `null` for unrecognized slugs.
 */
export function resolveT3ThreadModelConfig(modelId) {
  if (typeof modelId !== "string") return null;
  const raw = modelId.trim();
  if (!raw || raw.length > 128 || CLI_SHELL_META_RE.test(raw)) return null;
  const lower = raw.toLowerCase();
  if (/fable[\s._-]*5[\s._-]*2/.test(lower)) return null;
  if (lower.startsWith("claude-")) {
    return { provider: "claudeAgent", model: raw };
  }
  if (T3_NATIVE_GEMINI_MODELS.has(lower)) {
    return { provider: "antigravity", model: lower };
  }
  if (lower.startsWith("gemini-")) {
    return { provider: "antigravity", model: "gemini-4-neon" };
  }
  if (T3_NATIVE_CODEX_MODELS.has(lower)) {
    return { provider: "codex", model: lower };
  }
  if (lower.startsWith("gpt-") || lower.startsWith("codex")) {
    return { provider: "codex", model: "gpt-6.2-sol" };
  }
  return null;
}
const CLI_DEFAULT_TIMEOUT_MS = 15000;
// `t3 thread send` should not block a chat turn for the full 15s read timeout; callers may
// still override per call via `sendToThread({ ..., timeoutMs })`.
const CLI_SEND_DEFAULT_TIMEOUT_MS = 8000;
// `t3 thread settle` is a short bookkeeping RPC; 10s default, overridable per call.
const CLI_SETTLE_DEFAULT_TIMEOUT_MS = 10000;
const CLI_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function isValidCliThreadId(threadId) {
  return typeof threadId === "string" && CLI_THREAD_ID_RE.test(threadId);
}

function isValidCliSshTarget(value) {
  return typeof value === "string" && CLI_SSH_TARGET_RE.test(value);
}

function isValidCliT3Bin(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 512 &&
    !CLI_SHELL_META_RE.test(value)
  );
}

function parseCliHostsConfig(raw) {
  let parsed = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    const envId = typeof key === "string" ? key.trim() : "";
    if (!envId || !value || typeof value !== "object") continue;
    const ssh = typeof value.ssh === "string" ? value.ssh.trim() : "";
    const t3Bin = typeof value.t3Bin === "string" ? value.t3Bin.trim() : "";
    if (!isValidCliSshTarget(ssh) || !isValidCliT3Bin(t3Bin)) continue;
    out[envId] = { ssh, t3Bin };
  }
  return out;
}

/**
 * Minimal zero-dependency execFile runner with optional stdin payload.
 * Supports both real `child_process.execFile` (callback) and test-injected mocks:
 * - callback style: `execFileImpl(cmd, args, opts, cb)` returning a ChildProcess (with stdin)
 * - promise style: `async (cmd, args, opts) => ({ stdout, stderr })` or a string
 * Always invoked with an argv array (never a shell).
 */
function runCliExecFile(execFileImpl, cmd, args, { timeoutMs, input } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      if (err) {
        const wrapped = new Error(
          `t3 CLI exec failed (${cmd}): ${err?.message || String(err)}${stderr ? ` :: ${String(stderr).slice(0, 300)}` : ""}`,
        );
        wrapped.code = err?.code;
        wrapped.stderr = stderr ? String(stderr) : "";
        reject(wrapped);
        return;
      }
      resolve({ stdout: stdout === undefined || stdout === null ? "" : String(stdout), stderr: stderr ? String(stderr) : "" });
    };
    const opts = {
      timeout: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CLI_DEFAULT_TIMEOUT_MS,
      maxBuffer: CLI_MAX_OUTPUT_BYTES,
      encoding: "utf8",
      windowsHide: true,
    };
    let maybePromise;
    try {
      maybePromise = execFileImpl(cmd, args, opts, (err, stdout, stderr) => settle(err, stdout, stderr));
    } catch (err) {
      settle(err);
      return;
    }
    if (input !== undefined) {
      const writeStdin = (child) => {
        try {
          if (child && child.stdin && typeof child.stdin.end === "function") {
            child.stdin.end(String(input));
          }
        } catch {
          // stdin may already be closed (e.g. process exited early)
        }
      };
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(writeStdin, () => {});
      } else {
        writeStdin(maybePromise);
      }
    }
    // Promise-style test mocks resolve directly instead of invoking the callback.
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise.then(
        (result) => {
          if (result && typeof result === "object" && ("stdout" in result || "stderr" in result)) {
            settle(null, result.stdout, result.stderr);
          } else if (typeof result === "string") {
            settle(null, result, "");
          }
        },
        (err) => settle(err),
      );
    }
  });
}

function parseCliJson(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Some wrappers print a banner before the JSON payload; take the last JSON object/array.
    const firstBrace = text.search(/[[{]/);
    if (firstBrace > 0) {
      try {
        return JSON.parse(text.slice(firstBrace));
      } catch {
        // fall through
      }
    }
    throw new Error(`t3 CLI returned non-JSON output: ${text.slice(0, 200)}`);
  }
}

/**
 * Normalizes raw `t3 thread show --json` output into the `inspectThreadReadForProactiveReport`
 * compatible shape (`{ thread, messages, items, recentRuns }`).
 */
export function normalizeT3CliThreadShowPayload(parsed) {
  const payload = parsed && typeof parsed === "object" ? parsed : {};
  const thread = payload.thread && typeof payload.thread === "object" ? payload.thread : {};
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const items = messages
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      const rawRunId = m.runId ?? m.run_id;
      return {
        type:
          m.role === "assistant"
            ? "assistant_message"
            : m.role === "user"
              ? "user_message"
              : m.role === "system"
                ? "system_message"
                : "notification",
        text: typeof m.text === "string" ? m.text : "",
        runId: typeof rawRunId === "string" ? rawRunId : null,
      };
    });
  if (typeof payload.error === "string" && payload.error.trim()) {
    // Only the explicit payload.error is an error notification; historical system prompts
    // stay `system_message` so `latestError` never mistakes them for failures.
    items.push({ type: "notification", text: payload.error.trim(), runId: null });
  }
  const recentRuns = [];
  const latestRunId = typeof thread.latestRunId === "string" ? thread.latestRunId.trim() : "";
  if (latestRunId) {
    recentRuns.push({
      runId: latestRunId,
      status: typeof thread.status === "string" ? thread.status : "",
      ...(typeof thread.runCount === "number" ? { ordinal: thread.runCount } : {}),
    });
  }
  return { thread, messages, items, recentRuns };
}

/**
 * Creates a bridge around the official T3 Code `t3` CLI (`~/.t3/bin/t3`) for reading
 * and sending to local or remote threads without any long-lived MCP token.
 *
 * - Local: `t3Bin`
 * - Remote: `ssh -o BatchMode=yes -o ConnectTimeout=6 <host.ssh> <host.t3Bin> ...`
 * All invocations use `execFile` argv arrays (never `exec` / shell interpolation).
 */
export function createT3CliBridge(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const t3Home = opts.t3Home || process.env.T3CODE_HOME || path.join(os.homedir(), ".t3");
  const t3Bin = opts.t3Bin ?? process.env.W9_T3_CLI_BIN ?? path.join(t3Home, "bin", "t3");
  const localEnvironmentId =
    opts.localEnvironmentId ??
    process.env.W9_T3_LOCAL_ENV_ID ??
    readLocalT3EnvironmentId(t3Home);
  const execFileImpl = typeof opts.execFileImpl === "function" ? opts.execFileImpl : execFile;
  const injectedExecFile = typeof opts.execFileImpl === "function";
  const timeoutMsRaw = Number(opts.timeoutMs ?? process.env.W9_T3_CLI_TIMEOUT_MS ?? CLI_DEFAULT_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : CLI_DEFAULT_TIMEOUT_MS;
  const cliHosts = parseCliHostsConfig(opts.cliHosts ?? process.env.W9_T3_CLI_HOSTS);
  const explicitControlMaster =
    typeof opts.sshControlMaster === "boolean" ? opts.sshControlMaster : undefined;
  const controlPersist =
    typeof opts.sshControlPersist === "string" && /^[0-9]+[smhd]?$/.test(opts.sshControlPersist.trim())
      ? opts.sshControlPersist.trim()
      : "120s";
  const usedControlPaths = new Map();

  function buildSshControlPath(sshTarget) {
    const hash = crypto.createHash("sha1").update(String(sshTarget)).digest("hex").slice(0, 12);
    const tmpDir = os.tmpdir();
    const candidate = path.join(tmpDir, `w9s-${process.pid}-${hash}`);
    // Unix domain socket `sun_path` is limited to 104 bytes on macOS (108 on Linux).
    if (Buffer.byteLength(candidate, "utf8") <= 96) {
      return candidate;
    }
    const shortName = `w9s-${process.pid}-${hash.slice(0, 8)}`;
    const shortCandidate = path.join(tmpDir, shortName);
    if (Buffer.byteLength(shortCandidate, "utf8") <= 96) {
      return shortCandidate;
    }
    return path.join("/tmp", shortName);
  }

  function buildRemotePrefixArgs(host) {
    const baseArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6"];
    if (isT3McpPoolEnabled(explicitControlMaster)) {
      const controlPath = buildSshControlPath(host.ssh);
      usedControlPaths.set(host.ssh, controlPath);
      return [
        ...baseArgs,
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPath=${controlPath}`,
        "-o",
        `ControlPersist=${controlPersist}`,
        host.ssh,
        host.t3Bin,
      ];
    }
    return [...baseArgs, host.ssh, host.t3Bin];
  }

  function hasLocalCli() {
    if (injectedExecFile) return true;
    if (!isValidCliT3Bin(t3Bin)) return false;
    try {
      return fs.existsSync(t3Bin);
    } catch {
      return false;
    }
  }

  function normalizeEnvId(environmentId) {
    return typeof environmentId === "string" ? environmentId.trim() : "";
  }

  function isLocalEnvironment(envId) {
    return Boolean(envId && typeof localEnvironmentId === "string" && localEnvironmentId.trim() === envId);
  }

  function isConfigured(environmentId) {
    const envId = normalizeEnvId(environmentId);
    if (envId) {
      if (isLocalEnvironment(envId)) return hasLocalCli();
      return Object.prototype.hasOwnProperty.call(cliHosts, envId);
    }
    return hasLocalCli() || Object.keys(cliHosts).length > 0;
  }

  function resolveRoute(environmentId) {
    const envId = normalizeEnvId(environmentId);
    if (envId) {
      if (isLocalEnvironment(envId)) {
        if (!hasLocalCli()) {
          throw new Error(`t3 CLI not available locally for environment ${envId}`);
        }
        return { mode: "local", cmd: t3Bin, prefixArgs: [] };
      }
      const host = cliHosts[envId];
      if (!host) {
        const err = new Error(`t3 CLI not configured for environment ${envId}`);
        err.code = "T3_CLI_UNCONFIGURED";
        throw err;
      }
      return { mode: "remote", cmd: "ssh", prefixArgs: buildRemotePrefixArgs(host) };
    }
    if (hasLocalCli()) return { mode: "local", cmd: t3Bin, prefixArgs: [] };
    const firstKey = Object.keys(cliHosts)[0];
    if (firstKey) {
      const host = cliHosts[firstKey];
      return { mode: "remote", cmd: "ssh", prefixArgs: buildRemotePrefixArgs(host) };
    }
    const err = new Error("t3 CLI not available on Gateway");
    err.code = "T3_CLI_UNCONFIGURED";
    throw err;
  }

  async function readThread({ environmentId, threadId, limit = 20 } = {}) {
    if (!isValidCliThreadId(threadId)) {
      throw new Error(`Invalid threadId for t3 CLI bridge: ${String(threadId).slice(0, 64)}`);
    }
    const numericLimit = Number(limit);
    const safeLimit = Number.isFinite(numericLimit)
      ? Math.max(1, Math.min(200, Math.floor(numericLimit)))
      : 20;
    const route = resolveRoute(environmentId);
    const args = [
      ...route.prefixArgs,
      "thread",
      "show",
      threadId,
      "--messages",
      String(safeLimit),
      "--json",
    ];
    const { stdout } = await runCliExecFile(execFileImpl, route.cmd, args, { timeoutMs });
    const parsed = parseCliJson(stdout);
    const normalized = normalizeT3CliThreadShowPayload(parsed);
    return { ...normalized, via: "t3-cli", routeMode: route.mode };
  }

  async function sendToThread({ environmentId, threadId, message, timeoutMs: timeoutOverrideMs } = {}) {
    if (!isValidCliThreadId(threadId)) {
      throw new Error(`Invalid threadId for t3 CLI bridge: ${String(threadId).slice(0, 64)}`);
    }
    if (typeof message !== "string" || !message.trim()) {
      throw new Error("t3 CLI bridge sendToThread requires a non-empty message");
    }
    const overrideRaw = Number(timeoutOverrideMs);
    const callTimeoutMs =
      Number.isFinite(overrideRaw) && overrideRaw > 0 ? overrideRaw : CLI_SEND_DEFAULT_TIMEOUT_MS;
    const route = resolveRoute(environmentId);
    const args = [...route.prefixArgs, "thread", "send", threadId, "-", "--json"];
    const { stdout } = await runCliExecFile(execFileImpl, route.cmd, args, {
      timeoutMs: callTimeoutMs,
      input: message,
    });
    let parsed = null;
    if (String(stdout || "").trim()) {
      try {
        parsed = parseCliJson(stdout);
      } catch {
        parsed = null;
      }
    }
    return {
      ok: true,
      via: "t3-cli",
      routeMode: route.mode,
      threadId,
      runId: parsed?.runId ?? null,
      delivery: parsed?.delivery ?? null,
      requestId: parsed?.requestId ?? null,
      raw: parsed,
    };
  }

  /**
   * Official `t3 thread settle <threadId> --json` via `execFile` argv (local or SSH host from
   * `W9_T3_CLI_HOSTS`; never shell-interpolated). Used as the server-side auto-settle executor
   * fallback when no T3 MCP token is configured.
   */
  async function settleThread({ environmentId, threadId, timeoutMs: timeoutOverrideMs } = {}) {
    if (!isValidCliThreadId(threadId)) {
      throw new Error(`Invalid threadId for t3 CLI bridge: ${String(threadId).slice(0, 64)}`);
    }
    const overrideRaw = Number(timeoutOverrideMs);
    const callTimeoutMs =
      Number.isFinite(overrideRaw) && overrideRaw > 0 ? overrideRaw : CLI_SETTLE_DEFAULT_TIMEOUT_MS;
    const route = resolveRoute(environmentId);
    const args = [...route.prefixArgs, "thread", "settle", threadId, "--json"];
    const { stdout } = await runCliExecFile(execFileImpl, route.cmd, args, { timeoutMs: callTimeoutMs });
    let parsed = null;
    if (String(stdout || "").trim()) {
      try {
        parsed = parseCliJson(stdout);
      } catch {
        parsed = null;
      }
    }
    return {
      ok: true,
      settled: true,
      via: "t3-cli",
      routeMode: route.mode,
      threadId,
      sequence: typeof parsed?.sequence === "number" && Number.isFinite(parsed.sequence) ? parsed.sequence : null,
      settledAt: typeof parsed?.settledAt === "string" ? parsed.settledAt : null,
      raw: parsed,
    };
  }

  /**
   * Official `t3 thread configure <threadId> --provider <p> --model <m> --json` via `execFile`
   * argv (never shell-interpolated). Keeps a Bot's T3 home thread aligned with the user's
   * selected model in the top BotThreadBanner dropdown.
   */
  async function configureThread({ environmentId, threadId, provider, model, timeoutMs: timeoutOverrideMs } = {}) {
    if (!isValidCliThreadId(threadId)) {
      throw new Error(`Invalid threadId for t3 CLI bridge: ${String(threadId).slice(0, 64)}`);
    }
    const safeProvider = typeof provider === "string" ? provider.trim() : "";
    const safeModel = typeof model === "string" ? model.trim() : "";
    if (!CLI_PROVIDER_ID_RE.test(safeProvider)) {
      throw new Error(`Invalid provider for t3 CLI bridge: ${String(provider).slice(0, 64)}`);
    }
    if (!safeModel || safeModel.length > 128 || CLI_SHELL_META_RE.test(safeModel)) {
      throw new Error(`Invalid model for t3 CLI bridge: ${String(model).slice(0, 64)}`);
    }
    if (/fable[\s._-]*5[\s._-]*2/i.test(safeModel)) {
      throw new Error("Refusing to configure disallowed model fable 5.2");
    }
    const overrideRaw = Number(timeoutOverrideMs);
    const callTimeoutMs =
      Number.isFinite(overrideRaw) && overrideRaw > 0 ? overrideRaw : CLI_SETTLE_DEFAULT_TIMEOUT_MS;
    const route = resolveRoute(environmentId);
    const args = [
      ...route.prefixArgs,
      "thread",
      "configure",
      threadId,
      "--provider",
      safeProvider,
      "--model",
      safeModel,
      "--json",
    ];
    const { stdout } = await runCliExecFile(execFileImpl, route.cmd, args, { timeoutMs: callTimeoutMs });
    let parsed = null;
    if (String(stdout || "").trim()) {
      try {
        parsed = parseCliJson(stdout);
      } catch {
        parsed = null;
      }
    }
    return {
      ok: true,
      configured: true,
      via: "t3-cli",
      routeMode: route.mode,
      threadId,
      provider: safeProvider,
      model: safeModel,
      raw: parsed,
    };
  }

  async function close() {
    const entries = [...usedControlPaths.entries()];
    usedControlPaths.clear();
    if (injectedExecFile || entries.length === 0) return;
    await Promise.allSettled(
      entries.map(async ([sshTarget, controlPath]) => {
        try {
          if (!fs.existsSync(controlPath)) return;
          await runCliExecFile(
            execFileImpl,
            "ssh",
            ["-o", "BatchMode=yes", "-o", `ControlPath=${controlPath}`, "-O", "exit", sshTarget],
            { timeoutMs: 2000 },
          );
        } catch {
          // best-effort master socket teardown
        }
      }),
    );
  }

  return {
    t3Bin,
    localEnvironmentId: localEnvironmentId || null,
    hosts: cliHosts,
    hasLocalCli,
    isConfigured,
    readThread,
    sendToThread,
    settleThread,
    configureThread,
    close,
  };
}

/**
 * Extracts the numeric `:ordinal:N` suffix of a T3 runId (falling back to a numeric
 * `run.ordinal` field when present). Returns null when the run carries no ordinal.
 */
function extractRunOrdinal(run) {
  const runId = typeof run?.runId === "string" ? run.runId : "";
  let ordinal = null;
  for (const match of runId.matchAll(/:ordinal:(\d+)/g)) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) ordinal = parsed;
  }
  if (ordinal !== null) return ordinal;
  if (typeof run?.ordinal === "number" && Number.isFinite(run.ordinal)) return run.ordinal;
  return null;
}

function extractRunTimestampMs(run) {
  for (const key of ["updatedAt", "createdAt", "startedAt", "completedAt", "finishedAt"]) {
    const raw = run?.[key];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string" && raw.trim()) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return -Infinity;
}

/**
 * Deterministically selects the newest run when `thread.latestRunId` is absent or does not
 * match any entry in `recentRuns`. Highest numeric `:ordinal:N` wins, then the newest
 * `updatedAt`/`createdAt` timestamp. Never trusts array order (`runs.at(-1)`): real T3
 * payloads may list runs newest-first, and blind `.at(-1)` would report yesterday's run.
 */
export function pickLatestRunDeterministic(runs) {
  const list = Array.isArray(runs) ? runs.filter((r) => r && typeof r === "object") : [];
  if (list.length === 0) return null;
  const withOrdinal = list.filter((r) => extractRunOrdinal(r) !== null);
  const pool = withOrdinal.length > 0 ? withOrdinal : list;
  let best = pool[0];
  let bestOrdinal = extractRunOrdinal(best);
  let bestTs = extractRunTimestampMs(best);
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i];
    const ordinal = extractRunOrdinal(candidate);
    const ts = extractRunTimestampMs(candidate);
    if (withOrdinal.length > 0) {
      if (ordinal > bestOrdinal || (ordinal === bestOrdinal && ts > bestTs)) {
        best = candidate;
        bestOrdinal = ordinal;
        bestTs = ts;
      }
    } else if (ts > bestTs) {
      best = candidate;
      bestTs = ts;
    }
  }
  return best;
}

/**
 * Inspects a `t3_thread_read` result for the headless backend worker poller.
 * Strictly distinguishes completed vs running vs attention vs failed vs interrupted.
 */
export function inspectThreadReadForProactiveReport(readResult) {
  const thread = readResult?.thread;
  if (!thread || typeof thread !== "object") {
    return { state: "unknown" };
  }
  if (thread.archived === true || thread.settled === true) {
    return { state: "already_done" };
  }
  const threadStatusRaw = typeof thread.status === "string" ? thread.status.trim().toLowerCase() : "";
  const threadWorkStateRaw =
    typeof thread.workState === "string" ? thread.workState.trim().toLowerCase() : "";
  const latestRunId = thread.latestRunId || null;
  // Human confirmation / question requests take priority over every "busy" signal: in real
  // T3 v0.1.17 a thread waiting for the human still has a non-null activeRunId, so checking
  // activeRunId first would misclassify "attention" as "running" forever.
  if (
    (typeof thread.pendingRequestCount === "number" && thread.pendingRequestCount > 0) ||
    (Array.isArray(thread.pendingQuestionRequestIds) && thread.pendingQuestionRequestIds.length > 0)
  ) {
    const pendingQ = Array.isArray(thread.pendingQuestionRequestIds) ? thread.pendingQuestionRequestIds.length : 0;
    const pendingCount =
      typeof thread.pendingRequestCount === "number" && thread.pendingRequestCount > 0
        ? thread.pendingRequestCount
        : pendingQ;
    return {
      state: "attention",
      runId: thread.latestRunId || null,
      runStatus: "waiting",
      pendingRequestCount: pendingCount,
      pendingSummary: "后台任务正在等待你的确认或补充信息。",
    };
  }
  // Explicitly recognize "subagents still in flight" states so we never report premature completion.
  if (
    threadStatusRaw === "waiting_for_children" ||
    threadWorkStateRaw === "waiting_for_children" ||
    thread.hasPendingChildRuns === true
  ) {
    return {
      state: "running",
      runId: latestRunId,
      runStatus: threadStatusRaw || "waiting_for_children",
    };
  }
  if (
    thread.activeRunId != null ||
    thread.blockedOnThreadWait === true ||
    (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0) ||
    (typeof thread.runningSubagentCount === "number" && thread.runningSubagentCount > 0)
  ) {
    return {
      state: "running",
      runId: latestRunId,
      runStatus: threadStatusRaw || "running",
    };
  }

  // Compatible with both MCP `t3_thread_read` (`items` + `recentRuns`) and raw CLI
  // `t3 thread show --json` (`messages` + `thread.status`) shapes.
  const items = Array.isArray(readResult.items)
    ? readResult.items
    : Array.isArray(readResult.messages)
      ? readResult.messages
          .filter((m) => m && typeof m === "object")
          .map((m) => {
            const rawRunId = m.runId ?? m.run_id;
            return {
              type:
                m.role === "assistant"
                  ? "assistant_message"
                  : m.role === "user"
                    ? "user_message"
                    : m.role === "system"
                      ? "system_message"
                      : "notification",
              text: typeof m.text === "string" ? m.text : "",
              runId: typeof rawRunId === "string" ? rawRunId : null,
            };
          })
      : [];

  let runs = Array.isArray(readResult.recentRuns) ? readResult.recentRuns.filter(Boolean) : [];
  const latestRunIdTrimmed = typeof thread.latestRunId === "string" ? thread.latestRunId.trim() : "";
  if (runs.length === 0 && latestRunIdTrimmed) {
    runs = [{ runId: latestRunIdTrimmed, status: threadStatusRaw }];
  }
  const latestRun =
    (latestRunIdTrimmed
      ? runs.find((r) => typeof r?.runId === "string" && r.runId.trim() === latestRunIdTrimmed)
      : null) || pickLatestRunDeterministic(runs);
  if (!latestRun) {
    return { state: "idle" };
  }

  const runStatus = String(latestRun.status || "").trim().toLowerCase();
  if (RUNNING_STATUSES.has(runStatus) || runStatus === "waiting_for_children") {
    return { state: "running", runId: latestRun.runId || null, runStatus };
  }

  // Strictly bind the reported reply to the latest run. Mixing older runs (e.g. yesterday's
  // ordinal:27 reply) into today's ordinal:29 report is a cross-turn leak. Only fall back to
  // the very last assistant message when there is no target runId OR no assistant item carries
  // a runId at all (legacy CLI shape). When messages DO carry runIds but none belongs to the
  // target run, return an empty reply instead of leaking the previous run's text.
  const targetRunId = latestRun.runId || null;
  const allAssistantItems = items.filter(
    (item) => item?.type === "assistant_message" && typeof item?.text === "string" && item.text.trim(),
  );
  const sameRunItems = targetRunId
    ? allAssistantItems.filter((item) => item.runId === targetRunId)
    : [];
  const anyAssistantItemHasRunId = allAssistantItems.some((item) => Boolean(item.runId));
  const allowLegacyFallback = !targetRunId || !anyAssistantItemHasRunId;
  const targetItems =
    sameRunItems.length > 0 ? sameRunItems : allowLegacyFallback ? allAssistantItems.slice(-1) : [];
  const latestAssistantReply = targetItems.map((item) => item.text.trim()).join("\n\n").slice(-6000);

  if (runStatus === "completed") {
    return {
      state: "completed",
      runId: latestRun.runId || null,
      runStatus: "completed",
      title: typeof thread.title === "string" ? thread.title : "",
      latestAssistantReply,
    };
  }
  if (FAILED_STATUSES.has(runStatus)) {
    const errItem = [...items]
      .reverse()
      .find((item) => item?.type === "notification" && typeof item?.text === "string" && item.text.trim());
    return {
      state: "failed",
      runId: latestRun.runId || null,
      runStatus: "failed",
      title: typeof thread.title === "string" ? thread.title : "",
      latestAssistantReply,
      latestError: errItem?.text?.trim()?.slice(0, 1500) || "",
    };
  }
  if (INTERRUPTED_STATUSES.has(runStatus)) {
    return {
      state: "interrupted",
      runId: latestRun.runId || null,
      runStatus,
      title: typeof thread.title === "string" ? thread.title : "",
      latestAssistantReply,
    };
  }
  return { state: "unknown", runId: latestRun.runId || null, runStatus };
}

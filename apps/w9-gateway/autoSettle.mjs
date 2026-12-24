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

export const AUTO_SETTLE_DISPATCH_ACTIONS = new Set([
  "dispatch_task",
  "delegate_to_home_thread",
]);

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

function normalizeDispatchedWorkerEntry(raw, botHomeThreadId) {
  if (!raw || typeof raw !== "object") return null;
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  const environmentId = typeof raw.environmentId === "string" ? raw.environmentId.trim() : "";
  const sourceAction = typeof raw.sourceAction === "string" ? raw.sourceAction.trim() : "";
  if (!threadId || !environmentId || !AUTO_SETTLE_DISPATCH_ACTIONS.has(sourceAction)) return null;
  if (botHomeThreadId && threadId === botHomeThreadId) return null;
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
  if (home && threadId === home.threadId) return null;
  if (!Array.isArray(bot.dispatchedWorkers)) bot.dispatchedWorkers = [];

  const nowIso = typeof input?.dispatchedAt === "string" && input.dispatchedAt
    ? input.dispatchedAt
    : new Date().toISOString();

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
              dispatchedAt: msg.createdAt || new Date().toISOString(),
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

  if (worker?.isHomeThread === true || worker?.isUserChat === true) {
    return { eligible: false, reason: "excluded_thread_kind" };
  }

  const threadId = typeof worker?.threadId === "string" ? worker.threadId.trim() : "";
  const environmentId =
    typeof worker?.environmentId === "string" ? worker.environmentId.trim() : "";
  if (!threadId || !environmentId) {
    return { eligible: false, reason: "missing_worker_ref" };
  }

  const home = parseBotKey(botKey);
  if (home && threadId === home.threadId) {
    return { eligible: false, reason: "bot_home_thread" };
  }

  const dispatchedWorkers = Array.isArray(bot?.dispatchedWorkers) ? bot.dispatchedWorkers : [];
  const workerEntry = dispatchedWorkers.find(
    (entry) =>
      entry.threadId === threadId &&
      entry.environmentId === environmentId &&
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

  async function callTool(target, toolName, args) {
    let sessionId = null;
    let protocolVersion = MCP_PROTOCOL_VERSION;
    let reqSeq = 1;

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
        throw new Error(
          `T3 MCP HTTP ${res.status}${snippet ? `: ${snippet.slice(0, 240)}` : ""}`,
        );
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

  return {
    resolveTarget,
    isConfigured,
    settleThread,
    readThread,
  };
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
  if (
    thread.activeRunId != null ||
    (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0)
  ) {
    return { state: "running" };
  }
  if (
    (typeof thread.pendingRequestCount === "number" && thread.pendingRequestCount > 0) ||
    (Array.isArray(thread.pendingQuestionRequestIds) && thread.pendingQuestionRequestIds.length > 0)
  ) {
    return {
      state: "attention",
      runId: thread.latestRunId || null,
      runStatus: "waiting",
      pendingSummary: "后台任务正在等待你的确认或补充信息。",
    };
  }

  const runs = Array.isArray(readResult.recentRuns) ? readResult.recentRuns : [];
  const latestRun =
    (thread.latestRunId ? runs.find((r) => r?.runId === thread.latestRunId) : null) ||
    runs.at(-1) ||
    null;
  if (!latestRun) {
    return { state: "idle" };
  }

  const runStatus = String(latestRun.status || "").trim().toLowerCase();
  if (RUNNING_STATUSES.has(runStatus)) {
    return { state: "running", runId: latestRun.runId || null, runStatus };
  }

  const items = Array.isArray(readResult.items) ? readResult.items : [];
  const assistantTexts = items
    .filter((item) => item?.type === "assistant_message" && typeof item?.text === "string" && item.text.trim())
    .map((item) => item.text.trim());
  const latestAssistantReply = assistantTexts.slice(-3).join("\n\n").slice(-6000);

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

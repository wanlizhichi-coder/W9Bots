/**
 * W9Bots Gateway — bot file cache, rolling gateway metrics, and abnormal-bot summary.
 *
 * Wave 2 / Slice M1 module split (keeps `server.mjs` slim):
 *  - createBotFileCache(): (filePath, mtimeMs, size) memoised read-only/write-through cache so the
 *    worker poller no longer re-reads + re-parses the whole bots directory twice every 15s and
 *    chat turns do not re-read JSON from disk on every lock acquisition.
 *  - createGatewayMetricsTracker(): rolling per-model window (last N requests) with TTFT / total
 *    latency p50/p95, upstream status-code + error counters, unfulfilled tool-intent count,
 *    SSE batcher flush stats, and dynamic tool-schema skip count. Exposed via /health and
 *    /api/v3/metrics (through the v3 `syncAndPerf` hooks).
 *  - collectAbnormalBotsSummary(): concise, redacted (no message bodies) summary of abnormal
 *    workers (`rolled_back` / `interrupted` / `attention` / `failed`) plus bots whose latest user
 *    message has had no reply for > 10 minutes while no stream is in flight.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import { redactSecretsText } from "./backgroundRuntime.mjs";

const DEFAULT_MAX_ENTRIES = 400;
const DEFAULT_MAX_SUMMARIES = 5000;
const DEFAULT_METRICS_WINDOW = 200;
const DEFAULT_STALLED_MS = 10 * 60 * 1000;
const ABNORMAL_WORKER_STATUSES = new Set(["rolled_back", "interrupted", "attention", "failed"]);

/**
 * CW-07: lightweight per-bot index entry derived once per parse/save. Holds only the abnormal
 * worker rows (never message bodies) plus the latest user-message marker, so `/health` and
 * `/api/v3/status` can build `abnormalBots` without `fs.readdirSync` or cloning full histories.
 */
function summarizeBotForIndex(value) {
  if (!value || typeof value !== "object" || typeof value.botKey !== "string" || !value.botKey) return null;
  const abnormalWorkers = [];
  for (const w of Array.isArray(value.dispatchedWorkers) ? value.dispatchedWorkers : []) {
    if (!w || typeof w !== "object") continue;
    const status = typeof w.status === "string" ? w.status.trim().toLowerCase() : "";
    if (!ABNORMAL_WORKER_STATUSES.has(status)) continue;
    abnormalWorkers.push({
      status: w.status,
      threadId: w.threadId,
      environmentId: w.environmentId,
      title: w.title,
      lastReportedAt: w.lastReportedAt,
      updatedAt: w.updatedAt,
      dispatchedAt: w.dispatchedAt,
    });
  }
  const messages = Array.isArray(value.messages) ? value.messages : [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i] && messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  let lastUser = null;
  let replied = false;
  if (lastUserIdx >= 0) {
    const m = messages[lastUserIdx];
    lastUser = {
      id: typeof m.id === "string" ? m.id : null,
      createdAt: typeof m.createdAt === "string" ? m.createdAt : null,
    };
    for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
      const role = messages[i]?.role;
      if (role === "assistant" || role === "event") {
        replied = true;
        break;
      }
    }
  }
  return { botKey: value.botKey, abnormalWorkers, lastUser, replied };
}

function cloneValue(value) {
  if (value === null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch {
      return value;
    }
  }
}

/**
 * In-memory cache keyed by absolute file path and validated against `(mtimeMs, size)`.
 * Every read returns a defensive clone so callers can mutate freely without corrupting the cache.
 */
export function createBotFileCache({ maxEntries = DEFAULT_MAX_ENTRIES, maxSummaries = DEFAULT_MAX_SUMMARIES } = {}) {
  const rawLimit = Number(maxEntries);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_MAX_ENTRIES;
  const rawSummaryLimit = Number(maxSummaries);
  const summaryLimit =
    Number.isFinite(rawSummaryLimit) && rawSummaryLimit > 0 ? Math.floor(rawSummaryLimit) : DEFAULT_MAX_SUMMARIES;
  const entries = new Map(); // filePath -> { mtimeMs, size, value, summary }
  // CW-07: lightweight bot index kept independently of the LRU value cache so abnormal-bot
  // snapshots never re-read disk or clone full message histories.
  const summaries = new Map(); // filePath -> { botKey, abnormalWorkers, lastUser, replied }
  let hits = 0;
  let misses = 0;

  function rememberSummary(filePath, summary) {
    summaries.delete(filePath);
    if (!summary) return;
    summaries.set(filePath, summary);
    while (summaries.size > summaryLimit) {
      const oldest = summaries.keys().next().value;
      if (oldest === undefined) break;
      summaries.delete(oldest);
    }
  }

  function forget(filePath) {
    entries.delete(filePath);
    summaries.delete(filePath);
  }

  function touch(filePath, entry) {
    entries.delete(filePath);
    entries.set(filePath, entry);
    while (entries.size > limit) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    if (entry && "summary" in entry) rememberSummary(filePath, entry.summary);
  }

  function isFresh(entry, st) {
    return Boolean(entry && st && entry.mtimeMs === st.mtimeMs && entry.size === st.size);
  }

  /** Sync cached read. Returns a parsed clone, or null when the file is missing / unparseable. */
  function readSync(filePath) {
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      forget(filePath);
      misses += 1;
      return null;
    }
    const cached = entries.get(filePath);
    if (isFresh(cached, st)) {
      hits += 1;
      touch(filePath, cached);
      return cloneValue(cached.value);
    }
    misses += 1;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      forget(filePath);
      return null;
    }
    if (!parsed || typeof parsed !== "object") {
      forget(filePath);
      return null;
    }
    touch(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: parsed, summary: summarizeBotForIndex(parsed) });
    return cloneValue(parsed);
  }

  /** Async cached read. Returns a parsed clone, or null when the file is missing / unparseable. */
  async function read(filePath) {
    let st;
    try {
      st = await fsp.stat(filePath);
    } catch {
      forget(filePath);
      misses += 1;
      return null;
    }
    const cached = entries.get(filePath);
    if (isFresh(cached, st)) {
      hits += 1;
      touch(filePath, cached);
      return cloneValue(cached.value);
    }
    misses += 1;
    let parsed;
    try {
      parsed = JSON.parse(await fsp.readFile(filePath, "utf8"));
    } catch {
      forget(filePath);
      return null;
    }
    if (!parsed || typeof parsed !== "object") {
      forget(filePath);
      return null;
    }
    touch(filePath, { mtimeMs: st.mtimeMs, size: st.size, value: parsed, summary: summarizeBotForIndex(parsed) });
    return cloneValue(parsed);
  }

  /** Write-through: bind a freshly saved record to the file's current (mtimeMs, size). */
  function setSync(filePath, value, meta = null) {
    if (!value || typeof value !== "object") return false;
    let st = meta;
    if (!st) {
      try {
        st = fs.statSync(filePath);
      } catch {
        forget(filePath);
        return false;
      }
    }
    if (!Number.isFinite(st?.mtimeMs) || !Number.isFinite(st?.size)) {
      forget(filePath);
      return false;
    }
    touch(filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      value: cloneValue(value),
      summary: summarizeBotForIndex(value),
    });
    return true;
  }

  async function set(filePath, value, meta = null) {
    if (!value || typeof value !== "object") return false;
    let st = meta;
    if (!st) {
      try {
        st = await fsp.stat(filePath);
      } catch {
        forget(filePath);
        return false;
      }
    }
    if (!Number.isFinite(st?.mtimeMs) || !Number.isFinite(st?.size)) {
      forget(filePath);
      return false;
    }
    touch(filePath, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      value: cloneValue(value),
      summary: summarizeBotForIndex(value),
    });
    return true;
  }

  function invalidate(filePath) {
    summaries.delete(filePath);
    return entries.delete(filePath);
  }

  function clear() {
    entries.clear();
    summaries.clear();
  }

  /**
   * CW-07 read-only metadata accessor: returns `{ mtimeMs, size, botKey }` for a cached file
   * without cloning the cached value. Returns null on a cache miss (never touches disk).
   */
  function peekMetadata(filePath) {
    const entry = entries.get(filePath);
    if (!entry) return null;
    return {
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      botKey: typeof entry.summary?.botKey === "string" ? entry.summary.botKey : null,
    };
  }

  /** CW-07: read-only lightweight index entries (no message bodies, no clones). */
  function listSummaries() {
    return [...summaries.values()];
  }

  function stats() {
    return { size: entries.size, hits, misses, maxEntries: limit };
  }

  function indexStats() {
    return { summaries: summaries.size, maxSummaries: summaryLimit };
  }

  function resetStats() {
    hits = 0;
    misses = 0;
  }

  return {
    read,
    readSync,
    set,
    setSync,
    invalidate,
    delete: invalidate,
    clear,
    stats,
    indexStats,
    resetStats,
    peekMetadata,
    listSummaries,
    has: (filePath) => entries.has(filePath),
    keys: () => [...entries.keys()],
  };
}

// ---------------------------------------------------------------------------
// Rolling gateway metrics
// ---------------------------------------------------------------------------

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function percentile(sortedAsc, p) {
  const n = sortedAsc.length;
  if (n === 0) return null;
  const rank = Math.ceil((p / 100) * n);
  const idx = Math.min(n - 1, Math.max(0, rank - 1));
  return Math.round(sortedAsc[idx] * 100) / 100;
}

function summarizeLatency(samples) {
  const ttft = [];
  const reasoningTtft = [];
  const total = [];
  let errors = 0;
  for (const s of samples) {
    if (!s.ok) errors += 1;
    if (typeof s.ttftMs === "number" && Number.isFinite(s.ttftMs) && s.ttftMs >= 0) ttft.push(s.ttftMs);
    if (
      typeof s.firstReasoningMs === "number" &&
      Number.isFinite(s.firstReasoningMs) &&
      s.firstReasoningMs >= 0
    ) {
      reasoningTtft.push(s.firstReasoningMs);
    }
    if (typeof s.totalMs === "number" && Number.isFinite(s.totalMs) && s.totalMs >= 0) total.push(s.totalMs);
  }
  ttft.sort((a, b) => a - b);
  reasoningTtft.sort((a, b) => a - b);
  total.sort((a, b) => a - b);
  return {
    samples: samples.length,
    errors,
    ttftP50Ms: percentile(ttft, 50),
    ttftP95Ms: percentile(ttft, 95),
    // W1: thought/reasoning first-token latency split from visible-content TTFT (`ttftMs`).
    reasoningTtftP50Ms: percentile(reasoningTtft, 50),
    reasoningTtftP95Ms: percentile(reasoningTtft, 95),
    totalP50Ms: percentile(total, 50),
    totalP95Ms: percentile(total, 95),
    ttft: { p50: percentile(ttft, 50), p95: percentile(ttft, 95) },
    reasoningTtft: { p50: percentile(reasoningTtft, 50), p95: percentile(reasoningTtft, 95), samples: reasoningTtft.length },
    total: { p50: percentile(total, 50), p95: percentile(total, 95) },
  };
}

/**
 * Rolling metrics tracker: per-model ring window of the last `windowSize` requests with TTFT and
 * total-latency percentiles, upstream status/error counters, and gateway-specific counters.
 */
export function createGatewayMetricsTracker({ windowSize = DEFAULT_METRICS_WINDOW, now = () => Date.now() } = {}) {
  const nowFn = typeof now === "function" ? now : () => Date.now();
  const rawSize = Number(windowSize);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : DEFAULT_METRICS_WINDOW;
  const startedAtMs = Number(nowFn()) || Date.now();
  const perModel = new Map();
  const globalWindow = [];
  const upstreamStatusCodes = Object.create(null);
  const counters = {
    requests: 0,
    errors: 0,
    upstreamErrors: 0,
    unfulfilledToolIntentCount: 0,
    sseBatchFlushes: 0,
    sseDeltasMerged: 0,
    sseFramesSaved: 0,
    dynamicToolSkips: 0,
  };

  function pushWindow(list, item) {
    list.push(item);
    if (list.length > size) list.splice(0, list.length - size);
  }

  function recordUpstreamStatus(statusCode) {
    const code = toFiniteNumber(statusCode);
    if (code === null) return;
    const key = String(Math.trunc(code));
    upstreamStatusCodes[key] = (upstreamStatusCodes[key] || 0) + 1;
    if (code >= 400 || code <= 0) counters.upstreamErrors += 1;
  }

  /**
   * Records one upstream model request. `ttftMs` is the time to the first visible content /
   * tool-call delta (optional; non-streaming calls omit it); `firstReasoningMs` is the time to
   * the first thought/reasoning delta (reasoning models only); `statusCode` is the upstream
   * HTTP status (or null when the request never got a response).
   */
  function recordRequest({
    model,
    ttftMs = null,
    firstReasoningMs = null,
    totalMs = null,
    statusCode = null,
    ok = true,
    error = null,
  } = {}) {
    const key = typeof model === "string" && model.trim() ? model.trim().slice(0, 120) : "unknown";
    const code = toFiniteNumber(statusCode);
    const entry = {
      ts: Number(nowFn()) || Date.now(),
      ttftMs: toFiniteNumber(ttftMs),
      firstReasoningMs: toFiniteNumber(firstReasoningMs),
      totalMs: toFiniteNumber(totalMs),
      statusCode: code === null ? null : Math.trunc(code),
      ok: ok !== false && !error,
    };
    let bucket = perModel.get(key);
    if (!bucket) {
      bucket = [];
      perModel.set(key, bucket);
    }
    pushWindow(bucket, entry);
    pushWindow(globalWindow, { ...entry, model: key });
    counters.requests += 1;
    if (!entry.ok) counters.errors += 1;
    if (entry.statusCode !== null) recordUpstreamStatus(entry.statusCode);
  }

  function recordUnfulfilledToolIntent() {
    counters.unfulfilledToolIntentCount += 1;
  }

  /** Accepts a batcher flush frame `{ mergedChunks }` or a plain merged-chunk count. */
  function recordSseBatchFlush(frame = 1) {
    let merged = 1;
    if (frame && typeof frame === "object") {
      merged = Math.max(1, Math.floor(Number(frame.mergedChunks) || 1));
    } else {
      merged = Math.max(1, Math.floor(Number(frame) || 1));
    }
    counters.sseBatchFlushes += 1;
    counters.sseDeltasMerged += merged;
    counters.sseFramesSaved += Math.max(0, merged - 1);
  }

  function recordDynamicToolSkip() {
    counters.dynamicToolSkips += 1;
  }

  function snapshot() {
    const models = {};
    for (const [model, samples] of perModel.entries()) {
      models[model] = summarizeLatency(samples);
    }
    const globalSummary = summarizeLatency(globalWindow);
    const currentMs = Number(nowFn()) || Date.now();
    return {
      generatedAtMs: currentMs,
      uptimeMs: Math.max(0, currentMs - startedAtMs),
      windowSize: size,
      totals: { ...counters },
      // Top-level aliases (stable contract for /health and /api/v3/metrics consumers).
      unfulfilledToolIntentCount: counters.unfulfilledToolIntentCount,
      sseBatchFlushes: counters.sseBatchFlushes,
      sseDeltasMerged: counters.sseDeltasMerged,
      sseFramesSaved: counters.sseFramesSaved,
      dynamicToolSkips: counters.dynamicToolSkips,
      upstreamStatusCodes: { ...upstreamStatusCodes },
      models,
      ttftP50Ms: globalSummary.ttftP50Ms,
      ttftP95Ms: globalSummary.ttftP95Ms,
      reasoningTtftP50Ms: globalSummary.reasoningTtftP50Ms,
      reasoningTtftP95Ms: globalSummary.reasoningTtftP95Ms,
      totalP50Ms: globalSummary.totalP50Ms,
      totalP95Ms: globalSummary.totalP95Ms,
      ttft: globalSummary.ttft,
      reasoningTtft: globalSummary.reasoningTtft,
      total: globalSummary.total,
      samples: globalSummary.samples,
    };
  }

  function reset() {
    perModel.clear();
    globalWindow.length = 0;
    for (const key of Object.keys(upstreamStatusCodes)) delete upstreamStatusCodes[key];
    for (const key of Object.keys(counters)) {
      if (key === "sseDeltasMerged" || key === "sseFramesSaved") continue;
      counters[key] = 0;
    }
    counters.sseDeltasMerged = 0;
    counters.sseFramesSaved = 0;
  }

  return {
    recordRequest,
    recordUpstreamStatus,
    recordUnfulfilledToolIntent,
    recordSseBatchFlush,
    recordDynamicToolSkip,
    snapshot,
    reset,
  };
}

// ---------------------------------------------------------------------------
// Abnormal bots summary
// ---------------------------------------------------------------------------

function toStreamingChecker(options) {
  const fn = typeof options?.isStreaming === "function" ? options.isStreaming : null;
  const activeStreams = options?.activeStreams;
  const collection =
    activeStreams instanceof Map || activeStreams instanceof Set ? activeStreams : null;
  return (botKey) => {
    if (fn) {
      try {
        if (fn(botKey)) return true;
      } catch {
        // ignore checker errors
      }
    }
    if (collection) {
      try {
        return collection.has(botKey);
      } catch {
        return false;
      }
    }
    return false;
  };
}

/**
 * Returns concise, redacted (no message bodies) abnormal-bot items:
 *  - `{ botKey, kind: "worker", status, threadId, environmentId, workerId, title, sinceMs, ageMs }`
 *    for tracked workers in `rolled_back` / `interrupted` / `attention` / `failed`;
 *  - `{ botKey, kind: "stalled", status: "no_reply", userMessageId, userMessageAt, sinceMs, ageMs }`
 *    when the bot's latest user message has had no assistant/event reply for longer than
 *    `stalledMs` (default 10 minutes) and no stream is in flight for that bot.
 */
export function collectAbnormalBotsSummary(bots, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const nowNum = Number(opts.nowMs);
  const nowMs = Number.isFinite(nowNum) ? nowNum : Date.now();
  const stalledRaw = Number(opts.stalledMs);
  const stalledMs = Number.isFinite(stalledRaw) && stalledRaw > 0 ? stalledRaw : DEFAULT_STALLED_MS;
  const maxRaw = Number(opts.maxItems);
  const maxItems = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 50;
  const isStreaming = toStreamingChecker(opts);
  const items = [];

  for (const bot of Array.isArray(bots) ? bots : []) {
    if (!bot || typeof bot !== "object") continue;
    const botKey = typeof bot.botKey === "string" ? bot.botKey.trim() : "";
    if (!botKey) continue;

    const workers = Array.isArray(bot.dispatchedWorkers) ? bot.dispatchedWorkers : [];
    for (const w of workers) {
      if (!w || typeof w !== "object") continue;
      const status = typeof w.status === "string" ? w.status.trim().toLowerCase() : "";
      if (!ABNORMAL_WORKER_STATUSES.has(status)) continue;
      const refMs = Date.parse(w.lastReportedAt || w.updatedAt || w.dispatchedAt || "");
      const envId = typeof w.environmentId === "string" ? w.environmentId : "";
      const threadId = typeof w.threadId === "string" ? w.threadId : "";
      items.push({
        botKey,
        kind: "worker",
        status,
        threadId: threadId || null,
        environmentId: envId || null,
        workerId: envId || threadId ? `${envId}:${threadId}` : null,
        title: redactSecretsText(String(w.title || "后台任务").trim()).slice(0, 80),
        ...(typeof w.lastReportedAt === "string" ? { lastReportedAt: w.lastReportedAt } : {}),
        sinceMs: Number.isFinite(refMs) ? refMs : null,
        ageMs: Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : null,
      });
    }

    const messages = Array.isArray(bot.messages) ? bot.messages : [];
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && messages[i].role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      let replied = false;
      for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
        const role = messages[i]?.role;
        if (role === "assistant" || role === "event") {
          replied = true;
          break;
        }
      }
      const userMsg = messages[lastUserIdx];
      const atMs = Date.parse(userMsg?.createdAt || "");
      if (!replied && Number.isFinite(atMs) && nowMs - atMs > stalledMs && !isStreaming(botKey)) {
        items.push({
          botKey,
          kind: "stalled",
          status: "no_reply",
          userMessageId: typeof userMsg?.id === "string" ? userMsg.id : null,
          userMessageAt: typeof userMsg?.createdAt === "string" ? userMsg.createdAt : null,
          sinceMs: atMs,
          ageMs: Math.max(0, nowMs - atMs),
        });
      }
    }
  }

  items.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
  return items.slice(0, maxItems);
}

/**
 * CW-07: build the abnormal-bot summary from the bot file cache's lightweight index.
 * No `fs.readdirSync`, no re-parsing, and no `structuredClone` of message histories.
 */
export function collectAbnormalBotsFromCache(cache, options = {}) {
  const summaries = cache && typeof cache.listSummaries === "function" ? cache.listSummaries() : [];
  const bots = [];
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    if (!summary || typeof summary.botKey !== "string" || !summary.botKey) continue;
    const messages = [];
    if (summary.lastUser) {
      messages.push({ role: "user", id: summary.lastUser.id, createdAt: summary.lastUser.createdAt });
      if (summary.replied) messages.push({ role: "assistant" });
    }
    bots.push({
      botKey: summary.botKey,
      dispatchedWorkers: Array.isArray(summary.abnormalWorkers) ? summary.abnormalWorkers : [],
      messages,
    });
  }
  return collectAbnormalBotsSummary(bots, options);
}

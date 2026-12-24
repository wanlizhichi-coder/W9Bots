/**
 * W9Bots Gateway v2.7 — Crash-Safe Proactive Report Retry Outbox
 * and Open Dispatched Worker Wait Summarizer.
 *
 * Zero external dependencies (Node.js 22+ ESM).
 */

import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

const OUTBOX_FILENAME = "report-outbox.json";
const OUTBOX_SCHEMA_VERSION = 1;

const DEFAULT_FIRST_RETRY_MS = 2000;
const DEFAULT_MAX_RETRY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 12;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_ERROR_LENGTH = 500;

const RUNNING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ATTENTION_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const RECENT_FAILED_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function normalizePositiveNumber(value, fallback, allowZero = false) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (allowZero ? value < 0 : value <= 0) return fallback;
  return value;
}

function normalizeIsoTimestamp(value, fallbackMs) {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  } else if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function extractDeliverFailureReason(result) {
  if (!result || typeof result !== "object") return "delivery returned ok:false";
  const candidate = result.error ?? result.message ?? result.reason;
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  if (candidate != null) {
    return String(candidate);
  }
  return "delivery returned ok:false";
}

function cloneItem(item) {
  return { ...item };
}

/**
 * Creates a crash-safe, atomically persisted retry outbox for proactive reports.
 */
export function createReportOutbox(options = {}) {
  if (!options || typeof options !== "object") {
    throw new TypeError("createReportOutbox requires an options object");
  }

  const dataDir = typeof options.dataDir === "string" ? options.dataDir.trim() : "";
  if (!dataDir) {
    throw new TypeError("createReportOutbox requires a non-empty dataDir");
  }

  const deliver = options.deliver;
  if (typeof deliver !== "function") {
    throw new TypeError("createReportOutbox requires a deliver function");
  }

  const logger = options.logger ?? console;
  const firstRetryMs = normalizePositiveNumber(options.firstRetryMs, DEFAULT_FIRST_RETRY_MS, true);
  const maxRetryMs = Math.max(
    firstRetryMs,
    normalizePositiveNumber(options.maxRetryMs, DEFAULT_MAX_RETRY_MS, true),
  );
  const maxAttempts = Math.max(
    1,
    Math.floor(normalizePositiveNumber(options.maxAttempts, DEFAULT_MAX_ATTEMPTS)),
  );
  const maxAgeMs = normalizePositiveNumber(options.maxAgeMs, DEFAULT_MAX_AGE_MS);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();

  const outboxPath = path.join(dataDir, OUTBOX_FILENAME);
  const items = new Map();
  const inFlight = new Set();

  let retryTimer = null;
  let disposed = false;
  let tempSeq = 0;
  let lockTail = Promise.resolve();

  function withLock(fn) {
    const run = lockTail.then(fn, fn);
    lockTail = run.catch(() => {});
    return run;
  }

  async function persistUnlocked() {
    await fsp.mkdir(dataDir, { recursive: true });
    tempSeq += 1;
    const rand = `${crypto.randomBytes(6).toString("hex")}-${tempSeq}`;
    const tmpPath = path.join(
      dataDir,
      `${OUTBOX_FILENAME}.${process.pid}.${Date.now()}.${rand}.tmp`,
    );
    const payload = {
      version: OUTBOX_SCHEMA_VERSION,
      updatedAt: new Date(nowFn()).toISOString(),
      entries: Array.from(items.values()),
    };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;

    try {
      await fsp.writeFile(tmpPath, serialized, "utf8");
      await fsp.rename(tmpPath, outboxPath);
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleTimer() {
    clearRetryTimer();
    if (disposed) return;

    let earliestNextAttemptAt = Infinity;
    for (const item of items.values()) {
      if (inFlight.has(item.reportId)) continue;
      const nextAt =
        typeof item.nextAttemptAt === "number" && Number.isFinite(item.nextAttemptAt)
          ? item.nextAttemptAt
          : nowFn();
      if (nextAt < earliestNextAttemptAt) {
        earliestNextAttemptAt = nextAt;
      }
    }

    if (!Number.isFinite(earliestNextAttemptAt)) return;

    const rawDelay = Math.max(0, earliestNextAttemptAt - nowFn());
    const delayMs = Math.min(rawDelay, MAX_TIMEOUT_MS);

    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed) return;
      processDue().catch((err) => {
        logger?.warn?.("[reportOutbox] scheduled processDue failed:", err?.message || err);
      });
    }, delayMs);
    retryTimer.unref?.();
  }

  async function enqueue(entry) {
    if (!entry || typeof entry !== "object") {
      throw new TypeError("enqueue requires an entry object");
    }

    const reportId = typeof entry.reportId === "string" ? entry.reportId.trim() : "";
    const botKey = typeof entry.botKey === "string" ? entry.botKey.trim() : "";
    if (!reportId) {
      throw new Error("enqueue requires a non-empty reportId");
    }
    if (!botKey) {
      throw new Error("enqueue requires a non-empty botKey");
    }

    return withLock(async () => {
      const now = nowFn();
      const nowIso = new Date(now).toISOString();
      const existing = items.get(reportId);

      if (existing) {
        if (!existing.botKey && botKey) existing.botKey = botKey;
        if (!existing.eventKind && typeof entry.eventKind === "string" && entry.eventKind.trim()) {
          existing.eventKind = entry.eventKind.trim();
        }
        if (existing.worker == null && entry.worker != null) {
          existing.worker = entry.worker;
        }
        if (existing.botContext == null && entry.botContext != null) {
          existing.botContext = entry.botContext;
        }
        existing.updatedAt = nowIso;
        await persistUnlocked();
        return cloneItem(existing);
      }

      const stored = {
        reportId,
        botKey,
        eventKind: typeof entry.eventKind === "string" ? entry.eventKind.trim() : "",
        worker: entry.worker ?? null,
        botContext: entry.botContext ?? null,
        createdAt: normalizeIsoTimestamp(entry.createdAt, now),
        updatedAt: nowIso,
        attempts: 0,
        nextAttemptAt: now,
        lastError: null,
      };

      items.set(reportId, stored);
      await persistUnlocked();
      return cloneItem(stored);
    });
  }

  async function markDelivered(reportId) {
    const id = typeof reportId === "string" ? reportId.trim() : "";
    if (!id) return false;

    return withLock(async () => {
      if (!items.has(id)) return false;
      items.delete(id);
      await persistUnlocked();
      scheduleTimer();
      return true;
    });
  }

  async function markFailed(reportId, errorMessage) {
    const id = typeof reportId === "string" ? reportId.trim() : "";
    if (!id) {
      return { dropped: false, missing: true };
    }

    return withLock(async () => {
      const item = items.get(id);
      if (!item) {
        return { dropped: false, missing: true };
      }

      const now = nowFn();
      item.attempts += 1;
      item.lastError = String(errorMessage || "unknown error").slice(0, MAX_ERROR_LENGTH);
      item.updatedAt = new Date(now).toISOString();

      const createdMs = Date.parse(item.createdAt);
      const ageMs = Number.isFinite(createdMs) ? now - createdMs : 0;

      if (item.attempts >= maxAttempts || ageMs >= maxAgeMs) {
        const reason = item.attempts >= maxAttempts ? "max_attempts" : "max_age";
        items.delete(id);
        logger?.warn?.(
          `[reportOutbox] dropping report ${id} (botKey=${item.botKey}, reason=${reason}, attempts=${item.attempts}, ageMs=${ageMs}, lastError=${item.lastError})`,
        );
        await persistUnlocked();
        scheduleTimer();
        return { dropped: true, reason };
      }

      const delayMs = Math.min(
        maxRetryMs,
        firstRetryMs * 2 ** Math.max(0, item.attempts - 1),
      );
      item.nextAttemptAt = now + delayMs;
      await persistUnlocked();
      scheduleTimer();

      return {
        dropped: false,
        attempts: item.attempts,
        nextAttemptAt: item.nextAttemptAt,
        delayMs,
      };
    });
  }

  async function processDue() {
    const startNow = nowFn();
    const candidates = [];

    for (const item of items.values()) {
      if (inFlight.has(item.reportId)) continue;
      const nextAt =
        typeof item.nextAttemptAt === "number" && Number.isFinite(item.nextAttemptAt)
          ? item.nextAttemptAt
          : 0;
      if (nextAt <= startNow) {
        candidates.push(item);
      }
    }

    candidates.sort((a, b) => {
      const diff = (a.nextAttemptAt ?? 0) - (b.nextAttemptAt ?? 0);
      if (diff !== 0) return diff;
      return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    });

    let attempted = 0;
    let delivered = 0;
    let failed = 0;
    let dropped = 0;

    for (const candidate of candidates) {
      const current = items.get(candidate.reportId);
      if (!current || inFlight.has(current.reportId)) continue;
      const nextAt =
        typeof current.nextAttemptAt === "number" && Number.isFinite(current.nextAttemptAt)
          ? current.nextAttemptAt
          : 0;
      if (nextAt > nowFn()) continue;

      inFlight.add(current.reportId);
      attempted += 1;

      try {
        let ok = false;
        let errMsg = "";

        try {
          const result = await deliver(cloneItem(current));
          if (result && typeof result === "object" && result.ok === false) {
            ok = false;
            errMsg = extractDeliverFailureReason(result);
          } else {
            ok = true;
          }
        } catch (err) {
          ok = false;
          errMsg = err?.message ? String(err.message) : String(err || "unknown error");
        }

        if (ok) {
          await markDelivered(current.reportId);
          delivered += 1;
        } else {
          const failRes = await markFailed(current.reportId, errMsg);
          failed += 1;
          if (failRes?.dropped) {
            dropped += 1;
          }
        }
      } finally {
        inFlight.delete(current.reportId);
      }
    }

    scheduleTimer();
    return { attempted, delivered, failed, dropped };
  }

  async function restore({ autoProcess = false } = {}) {
    const summary = await withLock(async () => {
      items.clear();
      let rawText;
      try {
        rawText = await fsp.readFile(outboxPath, "utf8");
      } catch (err) {
        if (err && err.code === "ENOENT") {
          return { restoredCount: 0, droppedCount: 0 };
        }
        throw err;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (err) {
        logger?.warn?.(
          `[reportOutbox] corrupt outbox JSON at ${outboxPath}; resetting cleanly:`,
          err?.message || err,
        );
        await persistUnlocked();
        return { restoredCount: 0, droppedCount: 0 };
      }

      const rawEntries = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray(parsed.entries)
          ? parsed.entries
          : null;

      if (!rawEntries) {
        logger?.warn?.(
          `[reportOutbox] invalid outbox payload structure at ${outboxPath}; resetting cleanly`,
        );
        await persistUnlocked();
        return { restoredCount: 0, droppedCount: 0 };
      }

      const now = nowFn();
      let restoredCount = 0;
      let droppedCount = 0;
      let dirty = false;

      for (const raw of rawEntries) {
        if (!raw || typeof raw !== "object") {
          droppedCount += 1;
          dirty = true;
          continue;
        }

        const reportId = typeof raw.reportId === "string" ? raw.reportId.trim() : "";
        const botKey = typeof raw.botKey === "string" ? raw.botKey.trim() : "";
        if (!reportId || !botKey) {
          droppedCount += 1;
          dirty = true;
          continue;
        }

        const attempts =
          Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0;
        const createdAt = normalizeIsoTimestamp(raw.createdAt, now);
        const createdMs = Date.parse(createdAt);
        const ageMs = Number.isFinite(createdMs) ? now - createdMs : 0;

        if (attempts >= maxAttempts || ageMs >= maxAgeMs) {
          const reason = attempts >= maxAttempts ? "max_attempts" : "max_age";
          logger?.warn?.(
            `[reportOutbox] dropping expired entry ${reportId} during restore (reason=${reason}, attempts=${attempts}, ageMs=${ageMs})`,
          );
          droppedCount += 1;
          dirty = true;
          continue;
        }

        const rawNext =
          typeof raw.nextAttemptAt === "number" && Number.isFinite(raw.nextAttemptAt)
            ? raw.nextAttemptAt
            : 0;
        const nextAttemptAt = Math.min(rawNext || now, now);

        const normalized = {
          reportId,
          botKey,
          eventKind: typeof raw.eventKind === "string" ? raw.eventKind.trim() : "",
          worker: raw.worker ?? null,
          botContext: raw.botContext ?? null,
          createdAt,
          updatedAt: normalizeIsoTimestamp(raw.updatedAt, now),
          attempts,
          nextAttemptAt,
          lastError:
            typeof raw.lastError === "string" && raw.lastError
              ? raw.lastError.slice(0, MAX_ERROR_LENGTH)
              : null,
        };

        items.set(reportId, normalized);
      }

      restoredCount = items.size;

      if (dirty) {
        await persistUnlocked();
      }

      return { restoredCount, droppedCount };
    });

    if (autoProcess === true) {
      await processDue();
    } else {
      scheduleTimer();
    }

    return summary;
  }

  function status() {
    const entries = [];
    for (const item of items.values()) {
      entries.push({
        reportId: item.reportId,
        botKey: item.botKey,
        eventKind: item.eventKind,
        attempts: item.attempts,
        nextAttemptAt: item.nextAttemptAt,
        lastError: item.lastError,
        createdAt: item.createdAt,
      });
    }
    return {
      pendingCount: items.size,
      inFlightCount: inFlight.size,
      entries,
    };
  }

  function dispose() {
    disposed = true;
    clearRetryTimer();
  }

  return {
    enqueue,
    markDelivered,
    markFailed,
    processDue,
    restore,
    status,
    dispose,
  };
}

function formatWorkerLine(entry) {
  const title = entry.title || "未命名任务";
  const envSuffix = entry.environmentId ? `, env: ${entry.environmentId}` : "";
  return `- ${title} (threadId: ${entry.threadId}${envSuffix})`;
}

/**
 * Pure helper summarizing active background dispatched workers waiting for completion,
 * user attention/approval, or recently failed.
 */
export function summarizeOpenWorkerWaits(dispatchedWorkers, nowMs = Date.now()) {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const running = [];
  const attention = [];
  const recentFailed = [];

  if (Array.isArray(dispatchedWorkers)) {
    for (const raw of dispatchedWorkers) {
      if (!raw || typeof raw !== "object") continue;
      const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
      if (!threadId) continue;

      const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
      const updatedTs = parseTimestampMs(raw.updatedAt);
      const refTs = Number.isFinite(updatedTs) ? updatedTs : parseTimestampMs(raw.dispatchedAt);
      const hasValidTs = Number.isFinite(refTs);
      const ageMs = hasValidTs ? Math.max(0, now - refTs) : NaN;

      const normalized = {
        ...raw,
        threadId,
        environmentId: typeof raw.environmentId === "string" ? raw.environmentId.trim() : "",
        title: typeof raw.title === "string" ? raw.title.trim() : "",
        status,
        ageMs: hasValidTs ? ageMs : null,
      };

      if (status === "attention") {
        if (!hasValidTs || ageMs <= ATTENTION_MAX_AGE_MS) {
          attention.push(normalized);
        }
      } else if (status === "dispatched") {
        if (hasValidTs && ageMs <= RUNNING_MAX_AGE_MS) {
          running.push(normalized);
        }
      } else if (status === "failed") {
        if (hasValidTs && ageMs <= RECENT_FAILED_MAX_AGE_MS) {
          recentFailed.push(normalized);
        }
      }
    }
  }

  const sortByNewest = (a, b) => {
    const aAge = a.ageMs ?? Number.MAX_SAFE_INTEGER;
    const bAge = b.ageMs ?? Number.MAX_SAFE_INTEGER;
    if (aAge !== bAge) return aAge - bAge;
    return a.threadId.localeCompare(b.threadId);
  };

  attention.sort(sortByNewest);
  running.sort(sortByNewest);
  recentFailed.sort(sortByNewest);

  const lines = [];
  if (attention.length > 0 || running.length > 0 || recentFailed.length > 0) {
    lines.push("[后台子线程状态摘要]");

    if (attention.length > 0) {
      lines.push(`等待用户回复/审批的子线程（${attention.length}个）：`);
      for (const item of attention) {
        lines.push(formatWorkerLine(item));
      }
      lines.push(
        "提示：如果用户在本对话中直接回复或确认上述事项，请使用 reply_to_worker 将用户答复转发给对应子线程。",
      );
    }

    if (running.length > 0) {
      lines.push(`运行中的后台子线程（${running.length}个）：`);
      for (const item of running) {
        lines.push(formatWorkerLine(item));
      }
    }

    if (recentFailed.length > 0) {
      lines.push(`近期失败的后台子线程（${recentFailed.length}个，2小时内）：`);
      for (const item of recentFailed) {
        lines.push(formatWorkerLine(item));
      }
    }
  }

  return {
    runningCount: running.length,
    attentionCount: attention.length,
    recentFailedCount: recentFailed.length,
    running,
    attention,
    recentFailed,
    promptBlock: lines.join("\n"),
  };
}

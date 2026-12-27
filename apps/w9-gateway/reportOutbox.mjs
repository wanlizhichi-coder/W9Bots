/**
 * W9Bots Gateway v2.7 — Crash-Safe Proactive Report Retry Outbox
 * and Open Dispatched Worker Wait Summarizer.
 *
 * Zero external dependencies (Node.js 22+ ESM).
 */

import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  acquireNonceFileLock,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  isStructuredSilentReport,
  shouldSuppressSilentReport,
} from "./backgroundRuntime.mjs";

const crypto = NodeCrypto;
const fsp = NodeFSP;
const path = NodePath;

export { isStructuredSilentReport, shouldSuppressSilentReport };

const OUTBOX_FILENAME = "report-outbox.json";
const OUTBOX_SCHEMA_VERSION = 1;

const DEFAULT_FIRST_RETRY_MS = 2000;
const DEFAULT_MAX_RETRY_MS = 60_000;
const DEFAULT_MAX_ATTEMPTS = 12;
const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_ERROR_LENGTH = 500;
// [B07-002] Bound the in-memory id bookkeeping so a long-lived gateway process
// cannot grow `knownDiskIds` / `removedIds` without limit.
const DEFAULT_MAX_TRACKED_IDS = 4096;

const RUNNING_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const ATTENTION_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const RECENT_FAILED_MAX_AGE_MS = 2 * 60 * 60 * 1000;

// Dispatched workers silent longer than this are explicitly flagged as likely-lost in the prompt.
export const STALE_WARN_AGE_MS = 2 * 60 * 60 * 1000;
export const STALE_WARN_LABEL = "【疑似失联/超2小时未回传】";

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
  return {
    ...item,
    worker: item.worker && typeof item.worker === "object" ? { ...item.worker } : {},
    botContext:
      item.botContext && typeof item.botContext === "object" ? { ...item.botContext } : {},
    stage: item.stage && typeof item.stage === "object" ? { ...item.stage } : {},
  };
}

function redactDeep(value, redact, seen = new Set()) {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactDeep(item, redact, seen));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, redact, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function normalizeObjectField(value, redact) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return redactDeep(value, redact);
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
  const redact = typeof options.redact === "function" ? options.redact : (s) => s;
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
  const maxTrackedIds = Math.max(
    1,
    Math.floor(normalizePositiveNumber(options.maxTrackedIds, DEFAULT_MAX_TRACKED_IDS)),
  );
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  // Injectable timers keep retry scheduling deterministic in tests (defaults to the real event loop).
  const setTimeoutFn =
    typeof options.setTimeoutFn === "function"
      ? options.setTimeoutFn
      : (fn, ms) => setTimeout(fn, ms);
  const clearTimeoutFn =
    typeof options.clearTimeoutFn === "function"
      ? options.clearTimeoutFn
      : (handle) => clearTimeout(handle);

  const outboxPath = path.join(dataDir, OUTBOX_FILENAME);
  const lockPath = path.join(dataDir, `${OUTBOX_FILENAME}.lock`);
  const lockOptions = {
    staleMs: normalizePositiveNumber(options.lockStaleMs, DEFAULT_LOCK_STALE_MS),
    timeoutMs: normalizePositiveNumber(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
    pollMinMs: normalizePositiveNumber(options.lockPollMinMs, undefined),
    pollMaxMs: normalizePositiveNumber(options.lockPollMaxMs, undefined),
  };
  const items = new Map();
  const inFlight = new Set();
  const deferredUntil = new Map();

  let retryTimer = null;
  let disposed = false;
  let tempSeq = 0;
  let lockTail = Promise.resolve();
  const knownDiskIds = new Set();
  const removedIds = new Set();

  /** [B07-002] Insertion-ordered bounded set: evicts the oldest id past `maxTrackedIds`. */
  function rememberBoundedId(set, id) {
    if (typeof id !== "string" || !id) return;
    if (set.has(id)) {
      set.delete(id);
      set.add(id);
      return;
    }
    set.add(id);
    while (set.size > maxTrackedIds) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  async function acquireFileLock() {
    await fsp.mkdir(dataDir, { recursive: true });
    try {
      return await acquireNonceFileLock(lockPath, lockOptions);
    } catch (error) {
      if (error?.code === "ELOCKTIMEOUT") {
        throw new Error(`Timed out acquiring report outbox lock at ${lockPath}`, { cause: error });
      }
      throw error;
    }
  }

  async function mergeDiskEntries() {
    let rawText;
    try {
      rawText = await fsp.readFile(outboxPath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    const rawEntries = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.entries)
        ? parsed.entries
        : [];
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== "object") continue;
      const id = typeof raw.reportId === "string" ? raw.reportId.trim() : "";
      if (!id) continue;
      // [B07-001] Never resurrect dirty entries (missing a valid botKey) from disk,
      // and never bring back entries this instance already delivered/dropped.
      const botKey = typeof raw.botKey === "string" ? raw.botKey.trim() : "";
      if (!botKey) continue;
      if (!knownDiskIds.has(id) && !removedIds.has(id) && !items.has(id)) {
        const now = nowFn();
        items.set(id, {
          reportId: id,
          botKey,
          eventKind: typeof raw.eventKind === "string" ? raw.eventKind.trim() : "",
          worker: normalizeObjectField(raw.worker, redact),
          botContext: normalizeObjectField(raw.botContext, redact),
          stage: normalizeObjectField(raw.stage, redact),
          createdAt: normalizeIsoTimestamp(raw.createdAt, now),
          updatedAt: normalizeIsoTimestamp(raw.updatedAt, now),
          attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
          nextAttemptAt:
            typeof raw.nextAttemptAt === "number" && Number.isFinite(raw.nextAttemptAt)
              ? raw.nextAttemptAt
              : now,
          lastError:
            typeof raw.lastError === "string"
              ? redact(raw.lastError).slice(0, MAX_ERROR_LENGTH)
              : null,
        });
      }
      rememberBoundedId(knownDiskIds, id);
    }
  }

  function effectiveNextAttemptAt(item, fallbackNow = 0) {
    const base =
      typeof item.nextAttemptAt === "number" && Number.isFinite(item.nextAttemptAt)
        ? item.nextAttemptAt
        : fallbackNow;
    const deferred = deferredUntil.get(item.reportId) ?? 0;
    return Math.max(base, deferred);
  }

  function computeDeferMs() {
    const base = firstRetryMs > 0 ? firstRetryMs : 250;
    return Math.max(250, Math.min(base, 2000));
  }

  function withLock(fn) {
    const run = lockTail.then(fn, fn);
    lockTail = run.catch(() => {});
    return run;
  }

  async function persistUnlocked() {
    const release = await acquireFileLock();
    try {
      await mergeDiskEntries();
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
        await fsp.writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
        await fsp.rename(tmpPath, outboxPath);
      } catch (err) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw err;
      }
    } finally {
      for (const id of items.keys()) rememberBoundedId(knownDiskIds, id);
      await release();
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleTimer() {
    clearRetryTimer();
    if (disposed) return;

    let earliestNextAttemptAt = Infinity;
    const now = nowFn();
    for (const item of items.values()) {
      if (inFlight.has(item.reportId)) continue;
      const nextAt = effectiveNextAttemptAt(item, now);
      if (nextAt < earliestNextAttemptAt) {
        earliestNextAttemptAt = nextAt;
      }
    }

    if (!Number.isFinite(earliestNextAttemptAt)) return;

    const rawDelay = Math.max(0, earliestNextAttemptAt - now);
    const delayMs = Math.min(rawDelay, MAX_TIMEOUT_MS);

    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      if (disposed) return;
      processDue().catch((err) => {
        logger?.warn?.("[reportOutbox] scheduled processDue failed:", err?.message || err);
      });
    }, delayMs);
    retryTimer?.unref?.();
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
        const prevSnapshot = {
          botKey: existing.botKey,
          eventKind: existing.eventKind,
          worker: existing.worker,
          botContext: existing.botContext,
          updatedAt: existing.updatedAt,
        };
        if (!existing.botKey && botKey) existing.botKey = botKey;
        if (!existing.eventKind && typeof entry.eventKind === "string" && entry.eventKind.trim()) {
          existing.eventKind = entry.eventKind.trim();
        }
        if (
          (!existing.worker || Object.keys(existing.worker).length === 0) &&
          entry.worker &&
          typeof entry.worker === "object" &&
          !Array.isArray(entry.worker)
        ) {
          existing.worker = normalizeObjectField(entry.worker, redact);
        }
        if (
          (!existing.botContext || Object.keys(existing.botContext).length === 0) &&
          entry.botContext &&
          typeof entry.botContext === "object" &&
          !Array.isArray(entry.botContext)
        ) {
          existing.botContext = normalizeObjectField(entry.botContext, redact);
        }
        existing.updatedAt = nowIso;
        try {
          await persistUnlocked();
        } catch (err) {
          Object.assign(existing, prevSnapshot);
          throw err;
        }
        return cloneItem(existing);
      }

      const stored = {
        reportId,
        botKey,
        eventKind: typeof entry.eventKind === "string" ? entry.eventKind.trim() : "",
        worker: normalizeObjectField(entry.worker, redact),
        botContext: normalizeObjectField(entry.botContext, redact),
        stage: normalizeObjectField(entry.stage, redact),
        createdAt: normalizeIsoTimestamp(entry.createdAt, now),
        updatedAt: nowIso,
        attempts: 0,
        nextAttemptAt: now,
        lastError: null,
      };

      items.set(reportId, stored);
      const wasRemoved = removedIds.delete(reportId);
      try {
        await persistUnlocked();
      } catch (err) {
        items.delete(reportId);
        if (wasRemoved) rememberBoundedId(removedIds, reportId);
        throw err;
      }
      return cloneItem(stored);
    });
  }

  async function updateStage(reportId, patch = {}) {
    const id = typeof reportId === "string" ? reportId.trim() : "";
    if (!id || !patch || typeof patch !== "object" || Array.isArray(patch)) return false;

    return withLock(async () => {
      const item = items.get(id);
      if (!item) return false;
      const previousStage = item.stage;
      const previousUpdatedAt = item.updatedAt;
      const safePatch = normalizeObjectField(patch, redact);
      item.stage = {
        ...(item.stage && typeof item.stage === "object" ? item.stage : {}),
        ...safePatch,
      };
      item.updatedAt = new Date(nowFn()).toISOString();
      try {
        await persistUnlocked();
      } catch (err) {
        item.stage = previousStage;
        item.updatedAt = previousUpdatedAt;
        throw err;
      }
      return true;
    });
  }

  async function markDelivered(reportId) {
    const id = typeof reportId === "string" ? reportId.trim() : "";
    if (!id) return false;

    return withLock(async () => {
      const prev = items.get(id);
      if (!prev) return false;
      items.delete(id);
      rememberBoundedId(removedIds, id);
      try {
        await persistUnlocked();
      } catch (err) {
        items.set(id, prev);
        // [B07-002] Roll back the tombstone too, otherwise a failed persist would
        // leave the still-pending entry marked as removed in memory.
        removedIds.delete(id);
        throw err;
      }
      deferredUntil.delete(id);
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

      const prevSnapshot = {
        attempts: item.attempts,
        lastError: item.lastError,
        updatedAt: item.updatedAt,
        nextAttemptAt: item.nextAttemptAt,
      };
      const now = nowFn();
      item.attempts += 1;
      item.lastError = redact(String(errorMessage || "unknown error")).slice(0, MAX_ERROR_LENGTH);
      item.updatedAt = new Date(now).toISOString();

      const createdMs = Date.parse(item.createdAt);
      const ageMs = Number.isFinite(createdMs) ? now - createdMs : 0;

      if (item.attempts >= maxAttempts || ageMs >= maxAgeMs) {
        const reason = item.attempts >= maxAttempts ? "max_attempts" : "max_age";
        items.delete(id);
        rememberBoundedId(removedIds, id);
        try {
          await persistUnlocked();
        } catch (err) {
          Object.assign(item, prevSnapshot);
          items.set(id, item);
          // [B07-002] Roll back the tombstone alongside the in-memory item.
          removedIds.delete(id);
          throw err;
        }
        logger?.warn?.(
          `[reportOutbox] dropping report ${id} (botKey=${item.botKey}, reason=${reason}, attempts=${item.attempts}, ageMs=${ageMs}, lastError=${item.lastError})`,
        );
        scheduleTimer();
        return { dropped: true, reason };
      }

      const delayMs = Math.min(maxRetryMs, firstRetryMs * 2 ** Math.max(0, item.attempts - 1));
      item.nextAttemptAt = now + delayMs;
      try {
        await persistUnlocked();
      } catch (err) {
        Object.assign(item, prevSnapshot);
        throw err;
      }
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
      const nextAt = effectiveNextAttemptAt(item, 0);
      if (nextAt <= startNow) {
        candidates.push(item);
      }
    }

    candidates.sort((a, b) => {
      const diff = effectiveNextAttemptAt(a, 0) - effectiveNextAttemptAt(b, 0);
      if (diff !== 0) return diff;
      return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    });

    let attempted = 0;
    let delivered = 0;
    let failed = 0;
    let dropped = 0;

    try {
      for (const candidate of candidates) {
        const current = items.get(candidate.reportId);
        if (!current || inFlight.has(current.reportId)) continue;
        const nextAt = effectiveNextAttemptAt(current, 0);
        if (nextAt > nowFn()) continue;

        inFlight.add(current.reportId);
        attempted += 1;

        try {
          let outcome = "ok";
          let errMsg = "";

          try {
            const result = await deliver(cloneItem(current));
            if (result && typeof result === "object" && result.skipped === true) {
              outcome = "skipped";
            } else if (result && typeof result === "object" && result.ok === false) {
              outcome = "failed";
              errMsg = extractDeliverFailureReason(result);
            } else {
              outcome = "ok";
            }
          } catch (err) {
            outcome = "failed";
            errMsg = err?.message ? String(err.message) : String(err || "unknown error");
          }

          if (outcome === "skipped") {
            // Entry is actively owned by an in-flight primary caller; defer in-memory only so timer never hot-spins.
            deferredUntil.set(current.reportId, nowFn() + computeDeferMs());
            continue;
          }
          try {
            if (outcome === "ok") {
              await markDelivered(current.reportId);
              delivered += 1;
            } else {
              const failRes = await markFailed(current.reportId, errMsg);
              failed += 1;
              if (failRes?.dropped) {
                deferredUntil.delete(current.reportId);
                dropped += 1;
              }
            }
          } catch (persistErr) {
            // Persistence rolled back; defer in-memory with bounded floor so finally scheduleTimer() never hot-spins.
            deferredUntil.set(current.reportId, nowFn() + computeDeferMs());
            logger?.warn?.(
              `[reportOutbox] outbox state persistence failed for ${current.reportId}:`,
              persistErr?.message || persistErr,
            );
          }
        } finally {
          inFlight.delete(current.reportId);
        }
      }
    } finally {
      scheduleTimer();
    }

    return { attempted, delivered, failed, dropped };
  }

  async function restore({ autoProcess = false } = {}) {
    const summary = await withLock(async () => {
      items.clear();
      deferredUntil.clear();
      knownDiskIds.clear();
      removedIds.clear();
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

        const attempts = Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0;
        const createdAt = normalizeIsoTimestamp(raw.createdAt, now);
        const createdMs = Date.parse(createdAt);
        const ageMs = Number.isFinite(createdMs) ? now - createdMs : 0;

        if (attempts >= maxAttempts || ageMs >= maxAgeMs) {
          const reason = attempts >= maxAttempts ? "max_attempts" : "max_age";
          logger?.warn?.(
            `[reportOutbox] dropping expired entry ${reportId} during restore (reason=${reason}, attempts=${attempts}, ageMs=${ageMs})`,
          );
          droppedCount += 1;
          removedIds.add(reportId);
          dirty = true;
          continue;
        }

        const rawNext =
          typeof raw.nextAttemptAt === "number" && Number.isFinite(raw.nextAttemptAt)
            ? raw.nextAttemptAt
            : 0;
        // Preserve future exponential-backoff schedules across restarts instead
        // of clamping them to `now` (which would cause a restart retry storm).
        const nextAttemptAt = Math.max(rawNext, now);

        const normalized = {
          reportId,
          botKey,
          eventKind: typeof raw.eventKind === "string" ? raw.eventKind.trim() : "",
          worker: normalizeObjectField(raw.worker, redact),
          botContext: normalizeObjectField(raw.botContext, redact),
          stage: normalizeObjectField(raw.stage, redact),
          createdAt,
          updatedAt: normalizeIsoTimestamp(raw.updatedAt, now),
          attempts,
          nextAttemptAt,
          lastError:
            typeof raw.lastError === "string" && raw.lastError
              ? redact(raw.lastError).slice(0, MAX_ERROR_LENGTH)
              : null,
        };

        if (
          JSON.stringify(raw.worker ?? {}) !== JSON.stringify(normalized.worker) ||
          JSON.stringify(raw.botContext ?? {}) !== JSON.stringify(normalized.botContext) ||
          JSON.stringify(raw.stage ?? {}) !== JSON.stringify(normalized.stage) ||
          (raw.lastError ?? null) !== normalized.lastError
        ) {
          dirty = true;
        }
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
      knownDiskIdCount: knownDiskIds.size,
      removedIdCount: removedIds.size,
      entries,
    };
  }

  function dispose() {
    disposed = true;
    clearRetryTimer();
    deferredUntil.clear();
  }

  return {
    enqueue,
    updateStage,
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
  const staleSuffix =
    entry.status === "dispatched" && entry.stale === true ? ` ${STALE_WARN_LABEL}` : "";
  return `- ${title} (threadId: ${entry.threadId}${envSuffix})${staleSuffix}`;
}

/**
 * Pure helper summarizing active background dispatched workers waiting for completion,
 * user attention/approval, or recently failed.
 */
export function summarizeOpenWorkerWaits(dispatchedWorkers, nowMs = Date.now(), maxRunningAgeMs) {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const rawMaxRunningAge =
    maxRunningAgeMs && typeof maxRunningAgeMs === "object"
      ? maxRunningAgeMs.maxRunningAgeMs
      : maxRunningAgeMs;
  const configuredRunningAge = Number(rawMaxRunningAge ?? process.env.W9_WORKER_POLL_MAX_AGE_MS);
  const runningMaxAgeMs =
    Number.isFinite(configuredRunningAge) && configuredRunningAge > 0
      ? configuredRunningAge
      : RUNNING_MAX_AGE_MS;
  const running = [];
  const attention = [];
  const recentFailed = [];
  const recentInterrupted = [];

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
        stale: status === "dispatched" && hasValidTs && ageMs > STALE_WARN_AGE_MS,
      };

      if (status === "attention") {
        if (!hasValidTs || ageMs <= ATTENTION_MAX_AGE_MS) {
          attention.push(normalized);
        }
      } else if (status === "dispatched") {
        if (hasValidTs && ageMs <= runningMaxAgeMs) {
          running.push(normalized);
        }
      } else if (status === "failed") {
        if (hasValidTs && ageMs <= RECENT_FAILED_MAX_AGE_MS) {
          recentFailed.push(normalized);
        }
      } else if (status === "interrupted") {
        if (hasValidTs && ageMs <= RECENT_FAILED_MAX_AGE_MS) {
          recentInterrupted.push(normalized);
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
  recentInterrupted.sort(sortByNewest);

  const lines = [];
  if (
    attention.length > 0 ||
    running.length > 0 ||
    recentFailed.length > 0 ||
    recentInterrupted.length > 0
  ) {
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

    if (recentInterrupted.length > 0) {
      lines.push(`近期中断的后台子线程（${recentInterrupted.length}个，2小时内）：`);
      for (const item of recentInterrupted) {
        lines.push(formatWorkerLine(item));
      }
    }
  }

  return {
    runningCount: running.length,
    attentionCount: attention.length,
    recentFailedCount: recentFailed.length,
    recentInterruptedCount: recentInterrupted.length,
    running,
    attention,
    recentFailed,
    recentInterrupted,
    promptBlock: lines.join("\n"),
  };
}

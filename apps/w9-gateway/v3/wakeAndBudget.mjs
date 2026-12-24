/**
 * W9Bots v3 Phase 1 — Wake Queue, 3-Layer Budget Hard-Stop, Signal-Coverage Watchdog,
 * Unified SQLite Routine Scheduler & Derived-Key Run-Scoped HS256 JWT.
 *
 * Zero external npm dependencies (Node.js v26 built-ins only).
 * Clean-room implementation inspired by Paperclip (MIT) and Agent-Orchestrator patterns.
 */

import crypto from "node:crypto";
import {
  PRINCIPAL_ROLES,
  SIGNAL_COVERAGE,
  TASK_STATUS,
  TASK_TERMINAL_STATUSES,
  W9Error,
  hmacSha256Base64Url,
  randomId,
  timingSafeEqualStr,
} from "./contracts.mjs";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "timed_out", "cancelled"]);
const SOURCE_RESOLVED_TASK_STATUSES = new Set([TASK_STATUS.COMPLETED, TASK_STATUS.CANCELLED]);
const REPORTING_BLOCKED_STATUSES = new Set(["terminated", "paused_budget"]);
const VALID_SCHEDULE_KINDS = new Set(["interval", "cron", "fixed_time", "webhook"]);
const VALID_CONCURRENCY_POLICIES = new Set([
  "skip_if_active",
  "coalesce_if_active",
  "always_enqueue",
]);

function getDb(store) {
  return store?.db ?? store;
}

function isSqliteUniqueConstraintError(err) {
  if (!err) return false;
  if (err.errcode === 2067 || err.errcode === 1555) return true;
  return String(err.message || "").includes("UNIQUE constraint failed");
}

function safeJsonParse(raw, fallback = {}) {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function mergeWakePayload(existingJson, incomingPayload) {
  const prev = safeJsonParse(existingJson, {});
  const next =
    incomingPayload && typeof incomingPayload === "object" && !Array.isArray(incomingPayload)
      ? incomingPayload
      : {};
  return JSON.stringify({ ...prev, ...next });
}

function startOfUtcDayMs(ts) {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function startOfUtcMonthMs(ts) {
  const d = new Date(ts);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

// ============================================================================
// 1. Zero-Dependency Run-Scoped HS256 JWT + Reporting Chain Validation
// ============================================================================

/**
 * Derive an instance- and bot-isolated signing key from the master secret:
 *   HMAC-SHA256(masterSecret, "jwt:" + instanceId + ":" + botId)
 */
export function deriveRunJwtKey(masterSecret, instanceId, botId) {
  const secretBuf = Buffer.isBuffer(masterSecret)
    ? masterSecret
    : Buffer.from(String(masterSecret ?? ""), "utf8");
  if (secretBuf.length === 0) {
    throw new W9Error("INVALID_JWT_SECRET", "masterSecret must be non-empty", 400);
  }
  const inst = String(instanceId ?? "").trim();
  const bot = String(botId ?? "").trim();
  if (!inst || !bot) {
    throw new W9Error("INVALID_JWT_PARAMS", "instanceId and botId are required", 400);
  }
  return crypto.createHmac("sha256", secretBuf).update(`jwt:${inst}:${bot}`).digest();
}

/**
 * Sign a run-scoped HS256 JWT using a derived key isolated by (instanceId, botId).
 */
export function signRunJwt({
  masterSecret,
  instanceId,
  botId,
  runId,
  scopes = ["bot:self"],
  ttlSec = 48 * 3600,
  nowSec,
} = {}) {
  const inst = String(instanceId ?? "").trim();
  const bot = String(botId ?? "").trim();
  const run = String(runId ?? "").trim();
  if (!inst || !bot || !run) {
    throw new W9Error(
      "INVALID_JWT_PARAMS",
      "instanceId, botId, and runId are required to sign a run JWT",
      400,
    );
  }
  const ttl = Number(ttlSec);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new W9Error("INVALID_JWT_PARAMS", "ttlSec must be a positive number", 400);
  }
  const iat = Number.isFinite(nowSec) ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  const exp = iat + Math.floor(ttl);

  const header = { alg: "HS256", typ: "JWT" };
  const claims = {
    sub: bot,
    bot_id: bot,
    run_id: run,
    instance_id: inst,
    role: PRINCIPAL_ROLES.BOT_RUN,
    scopes: Array.isArray(scopes) ? [...scopes] : ["bot:self"],
    iat,
    exp,
  };

  const headerB64 = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const derivedKey = deriveRunJwtKey(masterSecret, inst, bot);
  const signature = hmacSha256Base64Url(derivedKey, signingInput);

  return `${signingInput}.${signature}`;
}

/**
 * Verify a run-scoped HS256 JWT with constant-time signature comparison,
 * cross-instance cryptographic isolation, expiration checks, and optional run_id binding.
 */
export function verifyRunJwt({
  token,
  masterSecret,
  instanceId,
  expectedRunId = null,
  expectedBotId = null,
  nowSec,
} = {}) {
  if (typeof token !== "string" || !token) {
    throw new W9Error("INVALID_JWT_FORMAT", "JWT token must be a non-empty string", 401);
  }
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new W9Error("INVALID_JWT_FORMAT", "Malformed JWT structure", 401);
  }
  const [headerB64, payloadB64, sigB64] = parts;

  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    throw new W9Error("INVALID_JWT_FORMAT", "Failed to decode JWT JSON segments", 401);
  }

  if (!header || header.alg !== "HS256" || (header.typ && header.typ !== "JWT")) {
    throw new W9Error("INVALID_JWT_ALG", "Unsupported JWT algorithm or header", 401);
  }
  if (!claims || typeof claims !== "object") {
    throw new W9Error("INVALID_JWT_CLAIMS", "Invalid JWT claims object", 401);
  }

  const claimedBotId = String(claims.bot_id || claims.sub || "").trim();
  const claimedRunId = String(claims.run_id || "").trim();
  if (!claimedBotId || !claimedRunId) {
    throw new W9Error("INVALID_JWT_CLAIMS", "JWT missing required bot_id or run_id claim", 401);
  }

  const inst = String(instanceId ?? "").trim();
  if (!inst) {
    throw new W9Error("INVALID_JWT_PARAMS", "instanceId is required to verify a run JWT", 400);
  }

  const derivedKey = deriveRunJwtKey(masterSecret, inst, claimedBotId);
  const expectedSig = hmacSha256Base64Url(derivedKey, `${headerB64}.${payloadB64}`);
  if (!timingSafeEqualStr(expectedSig, sigB64)) {
    throw new W9Error(
      "INVALID_JWT_SIGNATURE",
      "JWT signature verification failed (invalid secret, instance, or bot scope)",
      401,
    );
  }

  if (claims.instance_id !== inst) {
    throw new W9Error(
      "INSTANCE_ID_MISMATCH",
      `JWT instance_id "${claims.instance_id}" does not match expected "${inst}"`,
      403,
    );
  }

  const now = Number.isFinite(nowSec) ? Math.floor(nowSec) : Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || now >= claims.exp) {
    throw new W9Error("JWT_EXPIRED", "JWT token has expired", 401);
  }
  if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf) && now < claims.nbf) {
    throw new W9Error("JWT_NOT_ACTIVE", "JWT token is not active yet", 401);
  }

  if (expectedBotId !== null && expectedBotId !== undefined && claimedBotId !== expectedBotId) {
    throw new W9Error(
      "BOT_ID_MISMATCH",
      `JWT bot_id "${claimedBotId}" does not match expected "${expectedBotId}"`,
      403,
    );
  }

  if (expectedRunId !== null && expectedRunId !== undefined && claimedRunId !== expectedRunId) {
    throw new W9Error(
      "RUN_ID_MISMATCH",
      `JWT run_id "${claimedRunId}" does not match expected "${expectedRunId}"`,
      403,
    );
  }

  return claims;
}

/**
 * Walk `v3_bots.reports_to` upward from `botId` and assert:
 * - starting bot exists
 * - no cycles (including self-reference)
 * - no broken references (missing upstream manager)
 * - no upstream manager is `terminated` or `paused_budget`
 */
export function assertReportingChainValid(store, botId) {
  const db = getDb(store);
  const id = String(botId ?? "").trim();
  if (!id) {
    throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
  }

  const getBotStmt = db.prepare("SELECT bot_id, reports_to, status FROM v3_bots WHERE bot_id = ?");
  const bot = getBotStmt.get(id);
  if (!bot) {
    throw new W9Error("BOT_NOT_FOUND", `Bot "${id}" not found`, 404, { botId: id });
  }

  const visited = new Set([bot.bot_id]);
  const chain = [bot.bot_id];
  let currentId = bot.reports_to ? String(bot.reports_to).trim() : "";

  while (currentId) {
    if (visited.has(currentId)) {
      throw new W9Error(
        "REPORTING_CHAIN_CYCLE",
        `Reporting chain cycle detected at "${currentId}"`,
        409,
        { botId: id, cycleAt: currentId, chain: [...chain, currentId] },
      );
    }

    const upstream = getBotStmt.get(currentId);
    if (!upstream) {
      throw new W9Error(
        "REPORTING_CHAIN_BROKEN",
        `Reporting chain broken: upstream bot "${currentId}" not found`,
        409,
        { botId: id, missingBotId: currentId, chain },
      );
    }

    if (REPORTING_BLOCKED_STATUSES.has(upstream.status)) {
      throw new W9Error(
        "REPORTING_CHAIN_UPSTREAM_INACTIVE",
        `Upstream bot "${upstream.bot_id}" is ${upstream.status}`,
        409,
        {
          botId: id,
          upstreamBotId: upstream.bot_id,
          upstreamStatus: upstream.status,
          chain: [...chain, upstream.bot_id],
        },
      );
    }

    visited.add(upstream.bot_id);
    chain.push(upstream.bot_id);
    currentId = upstream.reports_to ? String(upstream.reports_to).trim() : "";
  }

  return { valid: true, botId: bot.bot_id, chain };
}

// ============================================================================
// 2. Wake Queue Pure Admission Policy + Coalesce/Defer + CAS Drain
// ============================================================================

/**
 * Pure wake admission decision function (Paperclip pattern).
 *
 * Returns:
 * - "proceed"  : no conflicting active run (or active run belongs to a different agent)
 * - "coalesce" : same agent already has a queued (not yet started) run and coalescing is allowed
 * - "defer"    : same agent has a running run, or follow-up comment / non-coalesceable queued wake
 */
export function decideWakeAdmission({
  activeRunStatus = null,
  sameAgent = true,
  allowCoalesce = true,
  isFollowUpComment = false,
} = {}) {
  if (!activeRunStatus || !ACTIVE_RUN_STATUSES.has(activeRunStatus)) {
    return "proceed";
  }
  if (!sameAgent) {
    return "proceed";
  }
  if (activeRunStatus === "queued") {
    if (allowCoalesce && !isFollowUpComment) {
      return "coalesce";
    }
    return "defer";
  }
  // activeRunStatus === "running" && sameAgent
  return "defer";
}

export function createWakeQueue({ store, now = () => Date.now(), enforceReportingChain = true }) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createWakeQueue requires a valid v3 store", 500);
  }

  function enqueueWakeup({
    botId,
    taskId = null,
    reason = "manual",
    payload = {},
    idempotencyKey = null,
    allowCoalesce = true,
    isFollowUpComment = false,
    parentRunId = null,
  }) {
    const id = String(botId ?? "").trim();
    if (!id) {
      throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    }

    return store.withWriteTx((db) => {
      const ts = now();
      const bot = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(id);
      if (!bot) {
        throw new W9Error("BOT_NOT_FOUND", `Bot "${id}" not found`, 404, { botId: id });
      }
      if (bot.status !== "ready") {
        throw new W9Error(
          "BOT_NOT_READY",
          `Bot "${id}" is "${bot.status}" and cannot accept wakeups`,
          409,
          { botId: id, status: bot.status },
        );
      }
      if (enforceReportingChain) {
        assertReportingChainValid(store, id);
      }

      // 1. Idempotency check against active wakeup_requests
      if (idempotencyKey) {
        const existingIdem = db
          .prepare(
            `SELECT * FROM wakeup_requests
             WHERE idempotency_key = ? AND status IN ('queued', 'deferred', 'claimed')
             LIMIT 1`,
          )
          .get(idempotencyKey);
        if (existingIdem) {
          return {
            decision: "idempotent_hit",
            deduplicated: true,
            wakeup: existingIdem,
            runId: existingIdem.run_id ?? null,
          };
        }
      }

      // 2. Inspect active runs for this bot
      const maxConcurrent = Math.max(1, Number(bot.max_concurrent_runs) || 1);
      const activeRuns = db
        .prepare(
          `SELECT * FROM bot_runs
           WHERE bot_id = ? AND status IN ('queued', 'running')
           ORDER BY CASE status WHEN 'queued' THEN 0 ELSE 1 END, created_at_ms ASC`,
        )
        .all(id);

      let activeRunStatus = null;
      let queuedWakeTarget = null;

      if (activeRuns.length >= maxConcurrent) {
        // Prefer an existing queued wakeup for coalesce (prefer matching task_id)
        queuedWakeTarget =
          db
            .prepare(
              `SELECT * FROM wakeup_requests
               WHERE bot_id = ? AND status = 'queued' AND task_id IS ?
               ORDER BY requested_at_ms ASC LIMIT 1`,
            )
            .get(id, taskId) ||
          db
            .prepare(
              `SELECT * FROM wakeup_requests
               WHERE bot_id = ? AND status = 'queued'
               ORDER BY requested_at_ms ASC LIMIT 1`,
            )
            .get(id);

        if (queuedWakeTarget) {
          activeRunStatus = "queued";
        } else if (activeRuns.some((r) => r.status === "running")) {
          activeRunStatus = "running";
        } else {
          activeRunStatus = activeRuns[0].status;
        }
      } else if (taskId !== null && taskId !== undefined && allowCoalesce) {
        // Under concurrency limit, still coalesce duplicate queued wakeups for the exact same task
        queuedWakeTarget = db
          .prepare(
            `SELECT * FROM wakeup_requests
             WHERE bot_id = ? AND status = 'queued' AND task_id = ?
             ORDER BY requested_at_ms ASC LIMIT 1`,
          )
          .get(id, taskId);
        if (queuedWakeTarget) {
          activeRunStatus = "queued";
        }
      }

      let decision = decideWakeAdmission({
        activeRunStatus,
        sameAgent: true,
        allowCoalesce,
        isFollowUpComment,
      });

      // Coalesce requires an existing queued wakeup row; fall back to defer if absent
      if (decision === "coalesce" && !queuedWakeTarget) {
        decision = "defer";
      }

      if (decision === "coalesce") {
        const mergedPayloadJson = mergeWakePayload(queuedWakeTarget.payload_json, payload);
        db.prepare(
          `UPDATE wakeup_requests
           SET payload_json = ?, coalesced_count = coalesced_count + 1, updated_at_ms = ?
           WHERE wake_id = ? AND status = 'queued'`,
        ).run(mergedPayloadJson, ts, queuedWakeTarget.wake_id);

        const updated = db
          .prepare("SELECT * FROM wakeup_requests WHERE wake_id = ?")
          .get(queuedWakeTarget.wake_id);
        return {
          decision: "coalesce",
          deduplicated: false,
          wakeup: updated,
          runId: updated.run_id ?? null,
        };
      }

      if (decision === "defer") {
        const existingDeferred = db
          .prepare(
            `SELECT * FROM wakeup_requests
             WHERE bot_id = ? AND status = 'deferred' AND task_id IS ?
             ORDER BY requested_at_ms ASC LIMIT 1`,
          )
          .get(id, taskId);

        if (existingDeferred) {
          const mergedPayloadJson = mergeWakePayload(existingDeferred.payload_json, payload);
          db.prepare(
            `UPDATE wakeup_requests
             SET payload_json = ?, coalesced_count = coalesced_count + 1, updated_at_ms = ?
             WHERE wake_id = ? AND status = 'deferred'`,
          ).run(mergedPayloadJson, ts, existingDeferred.wake_id);

          const updated = db
            .prepare("SELECT * FROM wakeup_requests WHERE wake_id = ?")
            .get(existingDeferred.wake_id);
          return {
            decision: "defer",
            coalescedIntoDeferred: true,
            deduplicated: false,
            wakeup: updated,
            runId: null,
          };
        }

        const wakeId = randomId("wake");
        const payloadJson = JSON.stringify(payload ?? {});
        db.prepare(
          `INSERT INTO wakeup_requests
             (wake_id, bot_id, task_id, reason, status, coalesced_count, idempotency_key, run_id, payload_json, requested_at_ms, updated_at_ms)
           VALUES (?, ?, ?, ?, 'deferred', 0, ?, NULL, ?, ?, ?)`,
        ).run(wakeId, id, taskId, String(reason || "manual"), idempotencyKey, payloadJson, ts, ts);

        const created = db.prepare("SELECT * FROM wakeup_requests WHERE wake_id = ?").get(wakeId);
        return {
          decision: "defer",
          coalescedIntoDeferred: false,
          deduplicated: false,
          wakeup: created,
          runId: null,
        };
      }

      // decision === "proceed"
      const wakeId = randomId("wake");
      const runId = randomId("run");
      const payloadJson = JSON.stringify(payload ?? {});
      const signalCoverage = bot.signal_coverage || SIGNAL_COVERAGE.PARTIAL;

      db.prepare(
        `INSERT INTO bot_runs
           (run_id, bot_id, task_id, parent_run_id, status, attempt, signal_coverage, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, 'queued', 1, ?, ?, ?)`,
      ).run(runId, id, taskId, parentRunId, signalCoverage, ts, ts);

      db.prepare(
        `INSERT INTO wakeup_requests
           (wake_id, bot_id, task_id, reason, status, coalesced_count, idempotency_key, run_id, payload_json, requested_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`,
      ).run(wakeId, id, taskId, String(reason || "manual"), idempotencyKey, runId, payloadJson, ts, ts);

      const wakeup = db.prepare("SELECT * FROM wakeup_requests WHERE wake_id = ?").get(wakeId);
      const run = db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);

      return {
        decision: "proceed",
        deduplicated: false,
        wakeup,
        run,
        runId,
      };
    });
  }

  /**
   * Transition a queued run to `running` and its linked wakeup to `claimed`.
   */
  function markRunRunning(runId, { pid = null, pgid = null, signalCoverage = null } = {}) {
    return store.withWriteTx((db) => {
      const ts = now();
      const run = db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
      if (!run) {
        throw new W9Error("RUN_NOT_FOUND", `Run "${runId}" not found`, 404, { runId });
      }
      const coverage = signalCoverage || run.signal_coverage || SIGNAL_COVERAGE.PARTIAL;
      const res = db
        .prepare(
          `UPDATE bot_runs
           SET status = 'running',
               pid = COALESCE(?, pid),
               pgid = COALESCE(?, pgid),
               signal_coverage = ?,
               started_at_ms = COALESCE(started_at_ms, ?),
               last_output_at_ms = COALESCE(last_output_at_ms, ?),
               updated_at_ms = ?
           WHERE run_id = ? AND status = 'queued'`,
        )
        .run(pid, pgid, coverage, ts, ts, ts, runId);

      if (res.changes === 0) {
        throw new W9Error(
          "INVALID_RUN_TRANSITION",
          `Run "${runId}" is "${run.status}", expected "queued"`,
          409,
          { runId, status: run.status },
        );
      }

      db.prepare(
        `UPDATE wakeup_requests
         SET status = 'claimed', updated_at_ms = ?
         WHERE run_id = ? AND status = 'queued'`,
      ).run(ts, runId);

      return db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
    });
  }

  /**
   * Finalize `runId` and atomically CAS-promote at most one earliest `deferred` wakeup
   * for the same bot into a fresh `queued` Run, automatically skipping terminal tasks
   * or inactive/paused/terminated bots.
   */
  function releaseAndDrain(runId, { finalStatus = "succeeded", usage = null } = {}) {
    if (!TERMINAL_RUN_STATUSES.has(finalStatus)) {
      throw new W9Error(
        "INVALID_RUN_STATUS",
        `Invalid finalStatus "${finalStatus}"; expected one of ${[...TERMINAL_RUN_STATUSES].join(", ")}`,
        400,
      );
    }

    return store.withWriteTx((db) => {
      const ts = now();
      const run = db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
      if (!run) {
        throw new W9Error("RUN_NOT_FOUND", `Run "${runId}" not found`, 404, { runId });
      }

      const usageJson = usage !== null && usage !== undefined ? JSON.stringify(usage) : run.usage_json;
      db.prepare(
        `UPDATE bot_runs
         SET status = ?,
             reserved_cents = 0,
             usage_json = ?,
             finished_at_ms = COALESCE(finished_at_ms, ?),
             updated_at_ms = ?
         WHERE run_id = ? AND status IN ('queued', 'running', 'scheduled_retry')`,
      ).run(finalStatus, usageJson, ts, ts, runId);

      const wakeFinalStatus = finalStatus === "cancelled" ? "cancelled" : "completed";
      db.prepare(
        `UPDATE wakeup_requests
         SET status = ?, updated_at_ms = ?
         WHERE run_id = ? AND status IN ('queued', 'claimed')`,
      ).run(wakeFinalStatus, ts, runId);

      const releasedRun = db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId);
      const skipped = [];

      // Check bot eligibility before promoting deferred wakeups
      const bot = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(run.bot_id);
      if (!bot || bot.status !== "ready") {
        return {
          releasedRun,
          promoted: null,
          skipped,
          drainBlockedReason: bot ? `bot_${bot.status}` : "bot_not_found",
        };
      }

      if (enforceReportingChain) {
        try {
          assertReportingChainValid(store, bot.bot_id);
        } catch (err) {
          return {
            releasedRun,
            promoted: null,
            skipped,
            drainBlockedReason: err?.code || "reporting_chain_invalid",
          };
        }
      }

      // Check remaining active capacity
      const maxConcurrent = Math.max(1, Number(bot.max_concurrent_runs) || 1);
      const activeCount = db
        .prepare(
          "SELECT COUNT(*) AS c FROM bot_runs WHERE bot_id = ? AND status IN ('queued', 'running')",
        )
        .get(bot.bot_id).c;
      if (activeCount >= maxConcurrent) {
        return {
          releasedRun,
          promoted: null,
          skipped,
          drainBlockedReason: "concurrency_limit",
        };
      }

      // Scan deferred wakeups in FIFO order (requested_at_ms ASC) and CAS-promote at most 1
      const candidates = db
        .prepare(
          `SELECT * FROM wakeup_requests
           WHERE bot_id = ? AND status = 'deferred'
           ORDER BY requested_at_ms ASC, wake_id ASC`,
        )
        .all(bot.bot_id);

      let promoted = null;
      const getTaskStmt = db.prepare("SELECT task_id, status FROM v3_tasks WHERE task_id = ?");
      const cancelDeferredStmt = db.prepare(
        "UPDATE wakeup_requests SET status = 'cancelled', updated_at_ms = ? WHERE wake_id = ? AND status = 'deferred'",
      );
      const promoteCasStmt = db.prepare(
        "UPDATE wakeup_requests SET status = 'queued', run_id = ?, updated_at_ms = ? WHERE wake_id = ? AND status = 'deferred'",
      );

      for (const cand of candidates) {
        if (cand.task_id) {
          const task = getTaskStmt.get(cand.task_id);
          if (task && TASK_TERMINAL_STATUSES.has(task.status)) {
            cancelDeferredStmt.run(ts, cand.wake_id);
            skipped.push({
              wakeId: cand.wake_id,
              taskId: cand.task_id,
              reason: `task_terminal:${task.status}`,
            });
            continue;
          }
        }

        const newRunId = randomId("run");
        const casRes = promoteCasStmt.run(newRunId, ts, cand.wake_id);
        if (casRes.changes === 1) {
          const signalCoverage = bot.signal_coverage || SIGNAL_COVERAGE.PARTIAL;
          db.prepare(
            `INSERT INTO bot_runs
               (run_id, bot_id, task_id, parent_run_id, status, attempt, signal_coverage, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, NULL, 'queued', 1, ?, ?, ?)`,
          ).run(newRunId, bot.bot_id, cand.task_id, signalCoverage, ts, ts);

          const promotedWake = db
            .prepare("SELECT * FROM wakeup_requests WHERE wake_id = ?")
            .get(cand.wake_id);
          const promotedRun = db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(newRunId);
          promoted = {
            wakeId: cand.wake_id,
            runId: newRunId,
            wakeup: promotedWake,
            run: promotedRun,
          };
          break;
        }
      }

      return {
        releasedRun,
        promoted,
        skipped,
        drainBlockedReason: null,
      };
    });
  }

  function getRun(runId) {
    return store.db.prepare("SELECT * FROM bot_runs WHERE run_id = ?").get(runId) ?? null;
  }

  function listWakeups({ botId = null, status = null } = {}) {
    const clauses = [];
    const params = [];
    if (botId) {
      clauses.push("bot_id = ?");
      params.push(botId);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return store.db
      .prepare(`SELECT * FROM wakeup_requests ${where} ORDER BY requested_at_ms ASC, wake_id ASC`)
      .all(...params);
  }

  return {
    enqueueWakeup,
    markRunRunning,
    releaseAndDrain,
    getRun,
    listWakeups,
  };
}

// ============================================================================
// 3. Three-Layer Budget Hard-Stop Engine
// ============================================================================

export function createBudgetController({
  store,
  defaultUnpricedReserveCents = 25,
  now = () => Date.now(),
}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createBudgetController requires a valid v3 store", 500);
  }
  const fallbackReserve = Math.max(0, Math.ceil(Number(defaultUnpricedReserveCents) || 0));

  function readBudgetUsage(db, botId, ts, excludeRunId = null) {
    const dayStart = startOfUtcDayMs(ts);
    const monthStart = startOfUtcMonthMs(ts);

    const spentDaily = db
      .prepare(
        "SELECT COALESCE(SUM(cost_cents), 0) AS total FROM cost_events WHERE bot_id = ? AND created_at_ms >= ?",
      )
      .get(botId, dayStart).total;

    const spentMonthly = db
      .prepare(
        "SELECT COALESCE(SUM(cost_cents), 0) AS total FROM cost_events WHERE bot_id = ? AND created_at_ms >= ?",
      )
      .get(botId, monthStart).total;

    const activeReserved = excludeRunId
      ? db
          .prepare(
            "SELECT COALESCE(SUM(reserved_cents), 0) AS total FROM bot_runs WHERE bot_id = ? AND status IN ('queued', 'running') AND run_id != ?",
          )
          .get(botId, excludeRunId).total
      : db
          .prepare(
            "SELECT COALESCE(SUM(reserved_cents), 0) AS total FROM bot_runs WHERE bot_id = ? AND status IN ('queued', 'running')",
          )
          .get(botId).total;

    return { spentDaily, spentMonthly, activeReserved };
  }

  /**
   * Layer 1 (Pre-flight admission): Atomically check daily & monthly committed budgets
   * (`spent + sum(active reserved_cents) + thisReserve`) inside BEGIN IMMEDIATE.
   * Unpriced runs reserve `defaultUnpricedReserveCents` defensively.
   */
  function reserveBudget({ botId, runId = null, estimatedCents } = {}) {
    const id = String(botId ?? "").trim();
    if (!id) {
      throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    }

    return store.withWriteTx((db) => {
      const ts = now();
      const bot = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(id);
      if (!bot) {
        throw new W9Error("BOT_NOT_FOUND", `Bot "${id}" not found`, 404, { botId: id });
      }
      if (bot.status === "terminated") {
        return { allowed: false, reason: "bot_terminated", reservedCents: 0 };
      }
      if (bot.status === "paused_budget") {
        return { allowed: false, reason: "bot_paused_budget", reservedCents: 0 };
      }

      const numericEstimate = Number(estimatedCents);
      const isUnpriced =
        estimatedCents === undefined ||
        estimatedCents === null ||
        !Number.isFinite(numericEstimate) ||
        numericEstimate <= 0;
      const reserveCents = isUnpriced ? fallbackReserve : Math.ceil(numericEstimate);

      const { spentDaily, spentMonthly, activeReserved } = readBudgetUsage(db, id, ts, runId);
      const committedDaily = spentDaily + activeReserved + reserveCents;
      const committedMonthly = spentMonthly + activeReserved + reserveCents;

      if (bot.daily_budget_cents > 0 && committedDaily > bot.daily_budget_cents) {
        db.prepare("UPDATE v3_bots SET status = 'paused_budget', updated_at_ms = ? WHERE bot_id = ?").run(
          ts,
          id,
        );
        return {
          allowed: false,
          reason: "daily_budget_exceeded",
          reservedCents: 0,
          spentDaily,
          activeReserved,
          committedDaily,
          dailyBudgetCents: bot.daily_budget_cents,
        };
      }

      if (bot.monthly_budget_cents > 0 && committedMonthly > bot.monthly_budget_cents) {
        db.prepare("UPDATE v3_bots SET status = 'paused_budget', updated_at_ms = ? WHERE bot_id = ?").run(
          ts,
          id,
        );
        return {
          allowed: false,
          reason: "monthly_budget_exceeded",
          reservedCents: 0,
          spentMonthly,
          activeReserved,
          committedMonthly,
          monthlyBudgetCents: bot.monthly_budget_cents,
        };
      }

      if (runId) {
        db.prepare(
          "UPDATE bot_runs SET reserved_cents = ?, updated_at_ms = ? WHERE run_id = ?",
        ).run(reserveCents, ts, runId);
      }

      return {
        allowed: true,
        reason: null,
        reservedCents: reserveCents,
        unpricedFallbackUsed: isUnpriced,
        spentDaily,
        spentMonthly,
        activeReserved,
        committedDaily,
        committedMonthly,
        dailyBudgetCents: bot.daily_budget_cents,
        monthlyBudgetCents: bot.monthly_budget_cents,
      };
    });
  }

  /**
   * Layer 2 (Accounting & flag-only hard stop): Idempotently persist cost_events,
   * reconcile bot_runs.actual_cents & clear reserved_cents. If budget threshold is hit,
   * mark bot `paused_budget` and flag active runs with `cancel_requested_at_ms` +
   * `cancel_reason = "budget_hard_stop"` WITHOUT killing processes synchronously.
   */
  function recordCostAndCheckHardStop({
    botId,
    runId = null,
    provider = "",
    model = "",
    inputTokens = 0,
    outputTokens = 0,
    costCents = 0,
    idempotencyKey = null,
  } = {}) {
    const id = String(botId ?? "").trim();
    if (!id) {
      throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    }

    return store.withWriteTx((db) => {
      const ts = now();
      const bot = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(id);
      if (!bot) {
        throw new W9Error("BOT_NOT_FOUND", `Bot "${id}" not found`, 404, { botId: id });
      }

      const cents = Math.max(0, Math.round(Number(costCents) || 0));
      const inTok = Math.max(0, Math.round(Number(inputTokens) || 0));
      const outTok = Math.max(0, Math.round(Number(outputTokens) || 0));
      const costId = randomId("cost");

      const insertRes = db
        .prepare(
          `INSERT OR IGNORE INTO cost_events
             (cost_id, bot_id, run_id, provider, model, input_tokens, output_tokens, cost_cents, idempotency_key, created_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          costId,
          id,
          runId,
          String(provider || ""),
          String(model || ""),
          inTok,
          outTok,
          cents,
          idempotencyKey,
          ts,
        );

      if (insertRes.changes === 0) {
        const usage = readBudgetUsage(db, id, ts);
        return {
          recorded: false,
          deduplicated: true,
          costId: null,
          hardStopTriggered: bot.status === "paused_budget",
          hardStopReason: null,
          flaggedRunIds: [],
          spentDaily: usage.spentDaily,
          spentMonthly: usage.spentMonthly,
        };
      }

      if (runId) {
        db.prepare(
          `UPDATE bot_runs
           SET actual_cents = actual_cents + ?,
               reserved_cents = 0,
               updated_at_ms = ?
           WHERE run_id = ?`,
        ).run(cents, ts, runId);
      }

      const { spentDaily, spentMonthly } = readBudgetUsage(db, id, ts);
      const dailyHit = bot.daily_budget_cents > 0 && spentDaily >= bot.daily_budget_cents;
      const monthlyHit = bot.monthly_budget_cents > 0 && spentMonthly >= bot.monthly_budget_cents;

      if (dailyHit || monthlyHit) {
        db.prepare(
          "UPDATE v3_bots SET status = 'paused_budget', updated_at_ms = ? WHERE bot_id = ? AND status != 'terminated'",
        ).run(ts, id);

        const activeRuns = db
          .prepare("SELECT run_id FROM bot_runs WHERE bot_id = ? AND status IN ('queued', 'running')")
          .all(id);

        db.prepare(
          `UPDATE bot_runs
           SET cancel_requested_at_ms = COALESCE(cancel_requested_at_ms, ?),
               cancel_reason = COALESCE(cancel_reason, 'budget_hard_stop'),
               updated_at_ms = ?
           WHERE bot_id = ? AND status IN ('queued', 'running')`,
        ).run(ts, ts, id);

        return {
          recorded: true,
          deduplicated: false,
          costId,
          hardStopTriggered: true,
          hardStopReason: dailyHit ? "daily_budget_exceeded" : "monthly_budget_exceeded",
          flaggedRunIds: activeRuns.map((r) => r.run_id),
          spentDaily,
          spentMonthly,
        };
      }

      return {
        recorded: true,
        deduplicated: false,
        costId,
        hardStopTriggered: false,
        hardStopReason: null,
        flaggedRunIds: [],
        spentDaily,
        spentMonthly,
      };
    });
  }

  /**
   * Layer 3 (Async enforcement sweep): Scan runs flagged with `cancel_requested_at_ms`,
   * invoke `cancelExecutor(run)` outside DB transactions, then mark them `cancelled`.
   */
  async function runBudgetEnforcementSweep({ cancelExecutor } = {}) {
    const candidates = store.db
      .prepare(
        `SELECT * FROM bot_runs
         WHERE cancel_requested_at_ms IS NOT NULL AND status IN ('queued', 'running')
         ORDER BY cancel_requested_at_ms ASC, created_at_ms ASC`,
      )
      .all();

    const cancelledRunIds = [];
    const errors = [];

    for (const run of candidates) {
      try {
        if (typeof cancelExecutor === "function") {
          await cancelExecutor(run);
        }
        store.withWriteTx((db) => {
          const ts = now();
          db.prepare(
            `UPDATE bot_runs
             SET status = 'cancelled',
                 reserved_cents = 0,
                 finished_at_ms = COALESCE(finished_at_ms, ?),
                 updated_at_ms = ?
             WHERE run_id = ? AND status IN ('queued', 'running')`,
          ).run(ts, ts, run.run_id);

          db.prepare(
            `UPDATE wakeup_requests
             SET status = 'cancelled', updated_at_ms = ?
             WHERE run_id = ? AND status IN ('queued', 'claimed')`,
          ).run(ts, run.run_id);
        });
        cancelledRunIds.push(run.run_id);
      } catch (err) {
        errors.push({ runId: run.run_id, error: err?.message || String(err) });
      }
    }

    return {
      scanned: candidates.length,
      cancelledRunIds,
      errors,
    };
  }

  /**
   * Administrator raises daily/monthly budget ceilings and resumes bot to `ready`.
   */
  function raiseBudgetAndResume(botId, { dailyBudgetCents, monthlyBudgetCents } = {}) {
    const id = String(botId ?? "").trim();
    if (!id) {
      throw new W9Error("INVALID_BOT_ID", "botId is required", 400);
    }
    return store.withWriteTx((db) => {
      const ts = now();
      const bot = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(id);
      if (!bot) {
        throw new W9Error("BOT_NOT_FOUND", `Bot "${id}" not found`, 404, { botId: id });
      }
      if (bot.status === "terminated") {
        throw new W9Error("BOT_TERMINATED", `Cannot resume terminated bot "${id}"`, 409, {
          botId: id,
        });
      }

      const nextDaily =
        dailyBudgetCents !== undefined
          ? Math.max(0, Math.round(Number(dailyBudgetCents)))
          : bot.daily_budget_cents;
      const nextMonthly =
        monthlyBudgetCents !== undefined
          ? Math.max(0, Math.round(Number(monthlyBudgetCents)))
          : bot.monthly_budget_cents;

      if (!Number.isFinite(nextDaily) || !Number.isFinite(nextMonthly)) {
        throw new W9Error("INVALID_BUDGET", "Budget limits must be finite non-negative integers", 400);
      }

      db.prepare(
        `UPDATE v3_bots
         SET daily_budget_cents = ?,
             monthly_budget_cents = ?,
             status = 'ready',
             updated_at_ms = ?
         WHERE bot_id = ?`,
      ).run(nextDaily, nextMonthly, ts, id);

      const updated = db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(id);
      return {
        bot: updated,
        dailyBudgetCents: updated.daily_budget_cents,
        monthlyBudgetCents: updated.monthly_budget_cents,
        status: updated.status,
      };
    });
  }

  function getBudgetStatus(botId) {
    const bot = store.db.prepare("SELECT * FROM v3_bots WHERE bot_id = ?").get(botId);
    if (!bot) {
      throw new W9Error("BOT_NOT_FOUND", `Bot "${botId}" not found`, 404, { botId });
    }
    const usage = readBudgetUsage(store.db, botId, now());
    return {
      botId: bot.bot_id,
      status: bot.status,
      dailyBudgetCents: bot.daily_budget_cents,
      monthlyBudgetCents: bot.monthly_budget_cents,
      ...usage,
    };
  }

  return {
    reserveBudget,
    recordCostAndCheckHardStop,
    runBudgetEnforcementSweep,
    raiseBudgetAndResume,
    getBudgetStatus,
  };
}

// ============================================================================
// 4. Signal-Coverage-Graded Watchdog & Source-Resolved Terminal Fold
// ============================================================================

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createActiveRunWatchdog({
  store,
  softSilenceMs = 180_000,
  hardSilenceMs = 600_000,
  now = () => Date.now(),
}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createActiveRunWatchdog requires a valid v3 store", 500);
  }

  function recordOutput(runId, atMs = now()) {
    return store.withWriteTx((db) => {
      const ts = Number.isFinite(atMs) ? Math.floor(atMs) : now();
      const res = db
        .prepare(
          "UPDATE bot_runs SET last_output_at_ms = ?, updated_at_ms = ? WHERE run_id = ? AND status IN ('queued', 'running')",
        )
        .run(ts, ts, runId);
      if (res.changes === 0) {
        const exists = db.prepare("SELECT run_id FROM bot_runs WHERE run_id = ?").get(runId);
        if (!exists) {
          throw new W9Error("RUN_NOT_FOUND", `Run "${runId}" not found`, 404, { runId });
        }
      }
      return { runId, lastOutputAtMs: ts };
    });
  }

  function snoozeRun(runId, durationMs) {
    const dur = Number(durationMs);
    if (!Number.isFinite(dur) || dur <= 0) {
      throw new W9Error("INVALID_SNOOZE_DURATION", "durationMs must be a positive number", 400);
    }
    return store.withWriteTx((db) => {
      const ts = now();
      const snoozeUntilMs = ts + Math.floor(dur);
      const res = db
        .prepare(
          `UPDATE bot_runs
           SET snooze_until_ms = ?, updated_at_ms = ?
           WHERE run_id = ? AND status IN ('queued', 'running')`,
        )
        .run(snoozeUntilMs, ts, runId);

      if (res.changes === 0) {
        const exists = db.prepare("SELECT run_id, status FROM bot_runs WHERE run_id = ?").get(runId);
        if (!exists) {
          throw new W9Error("RUN_NOT_FOUND", `Run "${runId}" not found`, 404, { runId });
        }
        throw new W9Error(
          "INVALID_RUN_STATE",
          `Cannot snooze run "${runId}" in status "${exists.status}"`,
          409,
          { runId, status: exists.status },
        );
      }

      return { runId, snoozeUntilMs };
    });
  }

  /**
   * Sweep all `running` runs:
   * - Respect `snooze_until_ms`
   * - Silence clock = coalesce(last_output_at_ms, started_at_ms, created_at_ms)
   * - Only `signal_coverage === 'complete'` is eligible for hard timeout kill;
   *   `none` / `partial` only record observation metrics without killing.
   * - Source-Resolved Fold: if hard threshold reached and linked `v3_tasks` row is already
   *   `completed` or `cancelled` with `execution_run_id === run.run_id`, fold to `succeeded`
   *   and invoke `cleanupProcess(run)` instead of marking failure/timeout.
   */
  async function sweep({
    cleanupProcess,
    onSoftSilence,
    onTimedOut,
    maxRetryAttempts = 0,
    retryBackoffMs = 30_000,
  } = {}) {
    const ts = now();
    const runs = store.db
      .prepare("SELECT * FROM bot_runs WHERE status = 'running' ORDER BY created_at_ms ASC")
      .all();

    const report = {
      scanned: runs.length,
      snoozed: [],
      observedSilent: [],
      softWarned: [],
      foldedSucceeded: [],
      timedOut: [],
      scheduledRetry: [],
      errors: [],
    };

    const getTaskStmt = store.db.prepare(
      "SELECT task_id, status, execution_run_id FROM v3_tasks WHERE task_id = ?",
    );

    for (const run of runs) {
      const lastSignalAt = run.last_output_at_ms ?? run.started_at_ms ?? run.created_at_ms;
      const silentMs = Math.max(0, ts - lastSignalAt);

      if (run.snooze_until_ms != null && ts < run.snooze_until_ms) {
        report.snoozed.push({
          runId: run.run_id,
          botId: run.bot_id,
          snoozeUntilMs: run.snooze_until_ms,
          silentMs,
        });
        continue;
      }

      if (silentMs < softSilenceMs) {
        continue;
      }

      // Signal coverage grading: NEVER kill none/partial runs on silence
      if (run.signal_coverage !== SIGNAL_COVERAGE.COMPLETE) {
        const obs = {
          runId: run.run_id,
          botId: run.bot_id,
          signalCoverage: run.signal_coverage,
          silentMs,
          exceedsHard: silentMs >= hardSilenceMs,
        };
        report.observedSilent.push(obs);
        if (typeof onSoftSilence === "function") {
          try {
            await onSoftSilence({ run, silentMs, observeOnly: true });
          } catch (err) {
            report.errors.push({ runId: run.run_id, error: err?.message || String(err) });
          }
        }
        continue;
      }

      // Complete signal coverage: soft warning window
      if (silentMs < hardSilenceMs) {
        report.softWarned.push({ runId: run.run_id, botId: run.bot_id, silentMs });
        if (typeof onSoftSilence === "function") {
          try {
            await onSoftSilence({ run, silentMs, observeOnly: false });
          } catch (err) {
            report.errors.push({ runId: run.run_id, error: err?.message || String(err) });
          }
        }
        continue;
      }

      // Complete signal coverage >= hardSilenceMs: check Source-Resolved Fold first
      const linkedTask = run.task_id ? getTaskStmt.get(run.task_id) : null;
      const isSourceResolved = Boolean(
        linkedTask &&
          SOURCE_RESOLVED_TASK_STATUSES.has(linkedTask.status) &&
          linkedTask.execution_run_id === run.run_id,
      );

      if (isSourceResolved) {
        store.withWriteTx((db) => {
          const writeTs = now();
          db.prepare(
            `UPDATE bot_runs
             SET status = 'succeeded',
                 reserved_cents = 0,
                 finished_at_ms = COALESCE(finished_at_ms, ?),
                 updated_at_ms = ?
             WHERE run_id = ? AND status = 'running'`,
          ).run(writeTs, writeTs, run.run_id);

          db.prepare(
            `UPDATE wakeup_requests
             SET status = 'completed', updated_at_ms = ?
             WHERE run_id = ? AND status IN ('queued', 'claimed')`,
          ).run(writeTs, run.run_id);
        });

        if (typeof cleanupProcess === "function") {
          try {
            await cleanupProcess(run, {
              reason: "source_resolved_fold",
              taskId: linkedTask.task_id,
              taskStatus: linkedTask.status,
            });
          } catch (err) {
            report.errors.push({ runId: run.run_id, error: err?.message || String(err) });
          }
        }

        report.foldedSucceeded.push({
          runId: run.run_id,
          botId: run.bot_id,
          taskId: linkedTask.task_id,
          taskStatus: linkedTask.status,
          silentMs,
        });
        continue;
      }

      // Hard silence timeout (not source-resolved)
      let retryRunId = null;
      store.withWriteTx((db) => {
        const writeTs = now();
        db.prepare(
          `UPDATE bot_runs
           SET status = 'timed_out',
               reserved_cents = 0,
               cancel_reason = COALESCE(cancel_reason, 'watchdog_hard_silence'),
               finished_at_ms = COALESCE(finished_at_ms, ?),
               updated_at_ms = ?
           WHERE run_id = ? AND status = 'running'`,
        ).run(writeTs, writeTs, run.run_id);

        db.prepare(
          `UPDATE wakeup_requests
           SET status = 'completed', updated_at_ms = ?
           WHERE run_id = ? AND status IN ('queued', 'claimed')`,
        ).run(writeTs, run.run_id);

        if (maxRetryAttempts > 0 && run.attempt < maxRetryAttempts) {
          retryRunId = randomId("run");
          const retryNotBefore = writeTs + Math.max(0, Math.floor(retryBackoffMs));
          db.prepare(
            `INSERT INTO bot_runs
               (run_id, bot_id, task_id, parent_run_id, status, attempt, retry_not_before_ms, signal_coverage, created_at_ms, updated_at_ms)
             VALUES (?, ?, ?, ?, 'scheduled_retry', ?, ?, ?, ?, ?)`,
          ).run(
            retryRunId,
            run.bot_id,
            run.task_id,
            run.run_id,
            run.attempt + 1,
            retryNotBefore,
            run.signal_coverage,
            writeTs,
            writeTs,
          );
        }
      });

      if (typeof cleanupProcess === "function") {
        try {
          await cleanupProcess(run, { reason: "hard_silence_timeout", silentMs, retryRunId });
        } catch (err) {
          report.errors.push({ runId: run.run_id, error: err?.message || String(err) });
        }
      }

      if (typeof onTimedOut === "function") {
        try {
          await onTimedOut({ run, silentMs, retryRunId });
        } catch (err) {
          report.errors.push({ runId: run.run_id, error: err?.message || String(err) });
        }
      }

      const timeoutEntry = {
        runId: run.run_id,
        botId: run.bot_id,
        taskId: run.task_id,
        silentMs,
        retryRunId,
      };
      report.timedOut.push(timeoutEntry);
      if (retryRunId) {
        report.scheduledRetry.push(timeoutEntry);
      }
    }

    return report;
  }

  /**
   * On gateway boot, inspect `running` runs and reap orphans whose OS PID is no longer alive
   * (folding to `succeeded` if their linked task already reached a source-resolved terminal state).
   */
  function reapOrphanRunsOnBoot({ isPidAlive = defaultIsPidAlive, onReaped } = {}) {
    return store.withWriteTx((db) => {
      const ts = now();
      const running = db
        .prepare("SELECT * FROM bot_runs WHERE status = 'running' ORDER BY created_at_ms ASC")
        .all();

      const getTaskStmt = db.prepare(
        "SELECT task_id, status, execution_run_id FROM v3_tasks WHERE task_id = ?",
      );

      const reapedRunIds = [];
      const foldedRunIds = [];
      const aliveRunIds = [];

      for (const run of running) {
        const alive = run.pid != null ? Boolean(isPidAlive(run.pid, run)) : false;
        if (alive) {
          aliveRunIds.push(run.run_id);
          continue;
        }

        const linkedTask = run.task_id ? getTaskStmt.get(run.task_id) : null;
        const isSourceResolved = Boolean(
          linkedTask &&
            SOURCE_RESOLVED_TASK_STATUSES.has(linkedTask.status) &&
            linkedTask.execution_run_id === run.run_id,
        );

        if (isSourceResolved) {
          db.prepare(
            `UPDATE bot_runs
             SET status = 'succeeded',
                 reserved_cents = 0,
                 finished_at_ms = COALESCE(finished_at_ms, ?),
                 updated_at_ms = ?
             WHERE run_id = ? AND status = 'running'`,
          ).run(ts, ts, run.run_id);

          db.prepare(
            `UPDATE wakeup_requests
             SET status = 'completed', updated_at_ms = ?
             WHERE run_id = ? AND status IN ('queued', 'claimed')`,
          ).run(ts, run.run_id);

          foldedRunIds.push(run.run_id);
          if (typeof onReaped === "function") {
            onReaped({ run, outcome: "folded_succeeded" });
          }
        } else {
          db.prepare(
            `UPDATE bot_runs
             SET status = 'failed',
                 reserved_cents = 0,
                 cancel_reason = COALESCE(cancel_reason, 'orphan_reaped_on_boot'),
                 finished_at_ms = COALESCE(finished_at_ms, ?),
                 updated_at_ms = ?
             WHERE run_id = ? AND status = 'running'`,
          ).run(ts, ts, run.run_id);

          db.prepare(
            `UPDATE wakeup_requests
             SET status = 'cancelled', updated_at_ms = ?
             WHERE run_id = ? AND status IN ('queued', 'claimed')`,
          ).run(ts, run.run_id);

          reapedRunIds.push(run.run_id);
          if (typeof onReaped === "function") {
            onReaped({ run, outcome: "reaped_failed" });
          }
        }
      }

      return {
        scanned: running.length,
        reapedRunIds,
        foldedRunIds,
        aliveRunIds,
      };
    });
  }

  return {
    recordOutput,
    snoozeRun,
    sweep,
    reapOrphanRunsOnBoot,
  };
}

// ============================================================================
// 5. Unified SQLite Routine Scheduler
// ============================================================================

function parseCronField(field, min, max) {
  const allowed = new Set();
  const parts = String(field).split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new W9Error("INVALID_SCHEDULE_EXPR", `Empty cron field "${field}"`, 400);
    const [rangePart, stepStr] = part.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new W9Error("INVALID_SCHEDULE_EXPR", `Invalid cron step in "${field}"`, 400);
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          throw new W9Error("INVALID_SCHEDULE_EXPR", `Invalid cron range in "${field}"`, 400);
        }
        start = a;
        end = b;
      } else {
        const v = Number(rangePart);
        if (!Number.isInteger(v) || v < min || v > max) {
          throw new W9Error("INVALID_SCHEDULE_EXPR", `Invalid cron value in "${field}"`, 400);
        }
        start = v;
        end = stepStr !== undefined ? max : v;
      }
    }
    for (let v = start; v <= end; v += step) {
      allowed.add(v);
    }
  }
  return allowed;
}

/**
 * Compute the next execution timestamp (epoch ms) strictly after `fromMs`.
 * Supports:
 * - `interval`: seconds (e.g. "60", 300) or suffixed ("500ms", "30s", "5m", "1h", "1d")
 * - `fixed_time`: UTC "HH:MM" (or "HH:MM:SS"), optionally with offset "HH:MM+08:00"
 * - `cron`: 5-field UTC cron expression ("m h dom mon dow")
 * - `webhook`: returns null
 */
export function computeNextRunAtMs(scheduleKind, scheduleExpr, fromMs) {
  if (!VALID_SCHEDULE_KINDS.has(scheduleKind)) {
    throw new W9Error("INVALID_SCHEDULE_KIND", `Unsupported scheduleKind "${scheduleKind}"`, 400);
  }
  if (scheduleKind === "webhook") {
    return null;
  }

  const expr = String(scheduleExpr ?? "").trim();
  if (!expr) {
    throw new W9Error("INVALID_SCHEDULE_EXPR", "scheduleExpr must be non-empty", 400);
  }

  if (scheduleKind === "interval") {
    let intervalMs = NaN;
    if (/^\d+(?:\.\d+)?$/.test(expr)) {
      intervalMs = Number(expr) * 1000;
    } else {
      const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(expr);
      if (m) {
        const val = Number(m[1]);
        const unit = m[2].toLowerCase();
        const mult =
          unit === "ms"
            ? 1
            : unit === "s"
              ? 1000
              : unit === "m"
                ? 60_000
                : unit === "h"
                  ? 3_600_000
                  : 86_400_000;
        intervalMs = val * mult;
      }
    }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new W9Error(
        "INVALID_SCHEDULE_EXPR",
        `Invalid interval scheduleExpr "${scheduleExpr}"`,
        400,
      );
    }
    return fromMs + Math.round(intervalMs);
  }

  if (scheduleKind === "fixed_time") {
    const m = /^(\d{2}):(\d{2})(?::(\d{2}))?(?:Z|([+-])(\d{2}):?(\d{2}))?$/i.exec(expr);
    if (!m) {
      throw new W9Error(
        "INVALID_SCHEDULE_EXPR",
        `Invalid fixed_time "${scheduleExpr}"; expected HH:MM`,
        400,
      );
    }
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = m[3] ? Number(m[3]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
      throw new W9Error("INVALID_SCHEDULE_EXPR", `Out-of-range fixed_time "${scheduleExpr}"`, 400);
    }
    let offsetMs = 0;
    if (m[4]) {
      const sign = m[4] === "+" ? 1 : -1;
      const oh = Number(m[5]);
      const om = Number(m[6]);
      offsetMs = sign * (oh * 60 + om) * 60_000;
    }
    const localNow = fromMs + offsetMs;
    const d = new Date(localNow);
    let localCandidate = Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate(),
      hh,
      mm,
      ss,
      0,
    );
    if (localCandidate <= localNow) {
      localCandidate += 86_400_000;
    }
    return localCandidate - offsetMs;
  }

  // scheduleKind === "cron" (5-field UTC cron)
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) {
    throw new W9Error("INVALID_SCHEDULE_EXPR", `Cron expression must have 5 fields: "${expr}"`, 400);
  }
  const mins = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const doms = parseCronField(fields[2], 1, 31);
  const mons = parseCronField(fields[3], 1, 12);
  const dows = parseCronField(fields[4], 0, 6);

  // Start at the next whole minute strictly after fromMs
  let cursor = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const maxLimit = cursor + 366 * 86_400_000;
  while (cursor <= maxLimit) {
    const d = new Date(cursor);
    if (
      mons.has(d.getUTCMonth() + 1) &&
      doms.has(d.getUTCDate()) &&
      dows.has(d.getUTCDay()) &&
      hours.has(d.getUTCHours()) &&
      mins.has(d.getUTCMinutes())
    ) {
      return cursor;
    }
    cursor += 60_000;
  }
  throw new W9Error("INVALID_SCHEDULE_EXPR", `Cron expression never matches within 1 year: "${expr}"`, 400);
}

export function createRoutineScheduler({ store, wakeQueue, now = () => Date.now() }) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createRoutineScheduler requires a valid v3 store", 500);
  }
  if (!wakeQueue || typeof wakeQueue.enqueueWakeup !== "function") {
    throw new W9Error(
      "INVALID_WAKE_QUEUE",
      "createRoutineScheduler requires a valid wakeQueue instance",
      500,
    );
  }

  function upsertRoutine({
    routineId = randomId("rtn"),
    botId,
    title,
    prompt,
    scheduleKind = "interval",
    scheduleExpr,
    concurrencyPolicy = "skip_if_active",
    enabled = true,
    nextRunAtMs,
  }) {
    const id = String(routineId ?? "").trim();
    const bot = String(botId ?? "").trim();
    if (!id || !bot || !title || prompt === undefined || prompt === null) {
      throw new W9Error(
        "INVALID_ROUTINE_PARAMS",
        "routineId, botId, title, and prompt are required",
        400,
      );
    }
    if (!VALID_SCHEDULE_KINDS.has(scheduleKind)) {
      throw new W9Error("INVALID_SCHEDULE_KIND", `Invalid scheduleKind "${scheduleKind}"`, 400);
    }
    if (!VALID_CONCURRENCY_POLICIES.has(concurrencyPolicy)) {
      throw new W9Error(
        "INVALID_CONCURRENCY_POLICY",
        `Invalid concurrencyPolicy "${concurrencyPolicy}"`,
        400,
      );
    }

    return store.withWriteTx((db) => {
      const ts = now();
      const enabledInt = enabled ? 1 : 0;
      const computedNext =
        nextRunAtMs !== undefined
          ? nextRunAtMs
          : enabledInt
            ? computeNextRunAtMs(scheduleKind, scheduleExpr, ts)
            : null;

      // Validate schedule expression even if explicit nextRunAtMs was supplied
      if (nextRunAtMs !== undefined && scheduleKind !== "webhook") {
        computeNextRunAtMs(scheduleKind, scheduleExpr, ts);
      }

      db.prepare(
        `INSERT INTO v3_routines
           (routine_id, bot_id, title, prompt, schedule_kind, schedule_expr, concurrency_policy, enabled, next_run_at_ms, last_run_at_ms, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(routine_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           title = excluded.title,
           prompt = excluded.prompt,
           schedule_kind = excluded.schedule_kind,
           schedule_expr = excluded.schedule_expr,
           concurrency_policy = excluded.concurrency_policy,
           enabled = excluded.enabled,
           next_run_at_ms = excluded.next_run_at_ms,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(
        id,
        bot,
        String(title),
        String(prompt),
        scheduleKind,
        String(scheduleExpr ?? ""),
        concurrencyPolicy,
        enabledInt,
        computedNext,
        ts,
        ts,
      );

      return db.prepare("SELECT * FROM v3_routines WHERE routine_id = ?").get(id);
    });
  }

  function listRoutines({ botId = null, enabledOnly = false } = {}) {
    const clauses = [];
    const params = [];
    if (botId) {
      clauses.push("bot_id = ?");
      params.push(botId);
    }
    if (enabledOnly) {
      clauses.push("enabled = 1");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return store.db
      .prepare(`SELECT * FROM v3_routines ${where} ORDER BY created_at_ms ASC, routine_id ASC`)
      .all(...params);
  }

  function listRoutineRuns(routineId, { limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    return store.db
      .prepare(
        `SELECT * FROM v3_routine_runs
         WHERE routine_id = ?
         ORDER BY triggered_at_ms DESC, routine_run_id DESC
         LIMIT ?`,
      )
      .all(routineId, lim);
  }

  /**
   * Scan enabled due routines (`next_run_at_ms <= now`), enforce concurrency policies
   * natively via `v3_tasks`'s partial unique index `uq_open_routine_task`, record
   * `v3_routine_runs` history, enqueue via `wakeQueue`, and advance `next_run_at_ms`.
   */
  function tickDueRoutines() {
    const ts = now();
    const dueRoutines = store.db
      .prepare(
        `SELECT * FROM v3_routines
         WHERE enabled = 1 AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ?
         ORDER BY next_run_at_ms ASC, routine_id ASC`,
      )
      .all(ts);

    const results = [];

    for (const routine of dueRoutines) {
      const outcomeRecord = store.withWriteTx((db) => {
        const tickTs = now();
        const nextRunAtMs = computeNextRunAtMs(
          routine.schedule_kind,
          routine.schedule_expr,
          tickTs,
        );
        const routineRunId = randomId("rrun");
        const candidateTaskId = randomId("task");

        const insertTaskStmt = db.prepare(
          `INSERT INTO v3_tasks
             (task_id, kind, origin_kind, origin_id, title, spec, status, assignee, created_at_ms, updated_at_ms)
           VALUES (?, 'execution', ?, ?, ?, ?, 'planned', ?, ?, ?)`,
        );

        const advanceRoutine = () => {
          db.prepare(
            "UPDATE v3_routines SET last_run_at_ms = ?, next_run_at_ms = ?, updated_at_ms = ? WHERE routine_id = ?",
          ).run(tickTs, nextRunAtMs, tickTs, routine.routine_id);
        };

        const logRoutineRun = (taskId, outcome, reason) => {
          db.prepare(
            `INSERT INTO v3_routine_runs
               (routine_run_id, routine_id, task_id, outcome, reason, triggered_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(routineRunId, routine.routine_id, taskId, outcome, reason, tickTs);
        };

        // Attempt native unique-constrained insert into v3_tasks (origin_kind='routine', origin_id=routine_id)
        let insertedNewTask = false;
        let activeTaskConflict = false;
        try {
          insertTaskStmt.run(
            candidateTaskId,
            "routine",
            routine.routine_id,
            routine.title,
            routine.prompt,
            routine.bot_id,
            tickTs,
            tickTs,
          );
          insertedNewTask = true;
        } catch (err) {
          if (isSqliteUniqueConstraintError(err)) {
            activeTaskConflict = true;
          } else {
            throw err;
          }
        }

        // Case A: Conflict with existing open routine task (uq_open_routine_task fired)
        if (activeTaskConflict) {
          const existingTask = db
            .prepare(
              `SELECT task_id FROM v3_tasks
               WHERE origin_kind = 'routine' AND origin_id = ?
                 AND status IN ('planned', 'prepared', 'assigned', 'in_progress', 'submitted')
               LIMIT 1`,
            )
            .get(routine.routine_id);

          if (routine.concurrency_policy === "skip_if_active") {
            logRoutineRun(existingTask?.task_id ?? null, "skipped", "active_task_exists");
            advanceRoutine();
            return {
              routineId: routine.routine_id,
              routineRunId,
              outcome: "skipped",
              taskId: existingTask?.task_id ?? null,
              wakeResult: null,
              nextRunAtMs,
              reason: "active_task_exists",
            };
          }

          if (routine.concurrency_policy === "coalesce_if_active") {
            let wakeResult = null;
            try {
              wakeResult = wakeQueue.enqueueWakeup({
                botId: routine.bot_id,
                taskId: existingTask?.task_id ?? null,
                reason: "routine_coalesce",
                payload: {
                  routineId: routine.routine_id,
                  title: routine.title,
                  prompt: routine.prompt,
                  triggeredAtMs: tickTs,
                },
                allowCoalesce: true,
              });
            } catch (err) {
              logRoutineRun(existingTask?.task_id ?? null, "failed", err?.message || String(err));
              advanceRoutine();
              return {
                routineId: routine.routine_id,
                routineRunId,
                outcome: "failed",
                taskId: existingTask?.task_id ?? null,
                wakeResult: null,
                nextRunAtMs,
                reason: err?.message || String(err),
              };
            }

            logRoutineRun(existingTask?.task_id ?? null, "coalesced", "coalesced_into_active_task");
            advanceRoutine();
            return {
              routineId: routine.routine_id,
              routineRunId,
              outcome: "coalesced",
              taskId: existingTask?.task_id ?? null,
              wakeResult,
              nextRunAtMs,
              reason: "coalesced_into_active_task",
            };
          }

          // concurrency_policy === "always_enqueue": create an additional task row bypassing uq_open_routine_task
          let wakeResult = null;
          try {
            store.withWriteTx((innerDb) => {
              innerDb
                .prepare(
                  `INSERT INTO v3_tasks
                     (task_id, kind, origin_kind, origin_id, title, spec, status, assignee, created_at_ms, updated_at_ms)
                   VALUES (?, 'execution', 'routine_always', ?, ?, ?, 'planned', ?, ?, ?)`,
                )
                .run(
                  candidateTaskId,
                  routine.routine_id,
                  routine.title,
                  routine.prompt,
                  routine.bot_id,
                  tickTs,
                  tickTs,
                );

              wakeResult = wakeQueue.enqueueWakeup({
                botId: routine.bot_id,
                taskId: candidateTaskId,
                reason: "routine",
                payload: {
                  routineId: routine.routine_id,
                  title: routine.title,
                  prompt: routine.prompt,
                  triggeredAtMs: tickTs,
                },
                allowCoalesce: false,
              });
            });
          } catch (err) {
            logRoutineRun(null, "failed", err?.message || String(err));
            advanceRoutine();
            return {
              routineId: routine.routine_id,
              routineRunId,
              outcome: "failed",
              taskId: null,
              wakeResult: null,
              nextRunAtMs,
              reason: err?.message || String(err),
            };
          }

          logRoutineRun(candidateTaskId, "enqueued", "always_enqueue");
          advanceRoutine();
          return {
            routineId: routine.routine_id,
            routineRunId,
            outcome: "enqueued",
            taskId: candidateTaskId,
            wakeResult,
            nextRunAtMs,
            reason: "always_enqueue",
          };
        }

        // Case B: Fresh task inserted successfully under uq_open_routine_task
        let wakeResult = null;
        if (insertedNewTask) {
          try {
            wakeResult = wakeQueue.enqueueWakeup({
              botId: routine.bot_id,
              taskId: candidateTaskId,
              reason: "routine",
              payload: {
                routineId: routine.routine_id,
                title: routine.title,
                prompt: routine.prompt,
                triggeredAtMs: tickTs,
              },
              allowCoalesce: routine.concurrency_policy !== "always_enqueue",
            });
          } catch (err) {
            // Remove the freshly inserted task so it does not block subsequent ticks
            db.prepare("DELETE FROM v3_tasks WHERE task_id = ?").run(candidateTaskId);
            logRoutineRun(null, "failed", err?.message || String(err));
            advanceRoutine();
            return {
              routineId: routine.routine_id,
              routineRunId,
              outcome: "failed",
              taskId: null,
              wakeResult: null,
              nextRunAtMs,
              reason: err?.message || String(err),
            };
          }
        }

        logRoutineRun(candidateTaskId, "enqueued", "due");
        advanceRoutine();
        return {
          routineId: routine.routine_id,
          routineRunId,
          outcome: "enqueued",
          taskId: candidateTaskId,
          wakeResult,
          nextRunAtMs,
          reason: "due",
        };
      });

      results.push(outcomeRecord);
    }

    return {
      tickedAtMs: ts,
      dueCount: dueRoutines.length,
      results,
    };
  }

  return {
    upsertRoutine,
    listRoutines,
    listRoutineRuns,
    tickDueRoutines,
  };
}

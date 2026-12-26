/**
 * W9Bots v3 — Execution Lineage, One-Time Handoffs, 5-State CAS Approvals,
 * Audience Escalation & LangGraphJS-style Dual-Table Checkpointer with interrupt()/resume().
 *
 * Zero external dependencies (Node.js v26 built-ins only).
 * Clean-room implementation inspired by the OpenClaw (MIT) approval/lineage patterns
 * and LangGraphJS (MIT) dual-table checkpoint + interrupt/resume design.
 *
 * Tables reused from db.mjs:
 *   execution_lineage, lineage_handoffs, approvals, run_checkpoints, run_writes
 */

import {
  APPROVAL_STATUS,
  APPROVAL_DECISIONS,
  CHECKPOINT_CHANNELS,
  PRINCIPAL_ROLES,
  W9Error,
  canonicalJson,
  sha256Hex,
  randomId,
  timingSafeEqualStr,
} from "./contracts.mjs";

export const MAX_LINEAGE_DEPTH = 16;
export const MAX_AUDIENCE_SESSIONS = 64;
export const DEFAULT_HANDOFF_TTL_MS = 60_000;
export const DEFAULT_APPROVAL_TTL_MS = 600_000;

const APPROVAL_CARD_MARKER = "__w9ApprovalCard";
const VALID_DECISIONS = new Set(Object.values(APPROVAL_DECISIONS));
const SYSTEM_CHANNEL_CODES = new Set(Object.values(CHECKPOINT_CHANNELS));
const SYSTEM_CHANNEL_ALIASES = new Map([
  ["__error__", CHECKPOINT_CHANNELS.ERROR],
  ["__scheduled__", CHECKPOINT_CHANNELS.SCHEDULED],
  ["__interrupt__", CHECKPOINT_CHANNELS.INTERRUPT],
  ["__resume__", CHECKPOINT_CHANNELS.RESUME],
]);

// ---------------------------------------------------------------------------
// Shared validation / normalization helpers
// ---------------------------------------------------------------------------

function requireStore(store, fnName) {
  if (!store || !store.db || typeof store.db.prepare !== "function" || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_ARGUMENT", `${fnName} requires an openV3Database() store`, 400);
  }
}

function requireNonEmptyString(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new W9Error("INVALID_ARGUMENT", `${name} must be a non-empty string`, 400);
  }
  return value;
}

function requireNullableString(value, name) {
  if (value !== null && value !== undefined && typeof value !== "string") {
    throw new W9Error("INVALID_ARGUMENT", `${name} must be a string or null`, 400);
  }
  return value ?? null;
}

function requirePlainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new W9Error("INVALID_ARGUMENT", `${name} must be a plain object`, 400);
  }
  return value;
}

function requireInteger(value, name, { min = null } = {}) {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new W9Error("INVALID_ARGUMENT", `${name} must be an integer`, 400);
  }
  if (min !== null && value < min) {
    throw new W9Error("INVALID_ARGUMENT", `${name} must be >= ${min}`, 400);
  }
  return value;
}

function makeClock(now) {
  return () => {
    const v = Number(now());
    if (!Number.isFinite(v)) {
      throw new W9Error("INVALID_CLOCK", "now() must return a finite millisecond timestamp", 500);
    }
    return Math.trunc(v);
  };
}

function parseJsonSafe(text, fallback) {
  try {
    const v = JSON.parse(text);
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

/** Deterministic Unicode code-point comparison (not UTF-16 code units, not locale). */
export function compareCodePoints(a, b) {
  const ca = Array.from(String(a ?? ""));
  const cb = Array.from(String(b ?? ""));
  const n = Math.min(ca.length, cb.length);
  for (let i = 0; i < n; i++) {
    const pa = ca[i].codePointAt(0);
    const pb = cb[i].codePointAt(0);
    if (pa !== pb) return pa < pb ? -1 : 1;
  }
  if (ca.length === cb.length) return 0;
  return ca.length < cb.length ? -1 : 1;
}

// ---------------------------------------------------------------------------
// 1. Execution lineage tracker + one-time handoff tokens
// ---------------------------------------------------------------------------

function rowToLineage(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    instanceId: row.instance_id,
    botId: row.bot_id,
    sessionKey: row.session_key,
    claimId: row.claim_id,
    lifecycleGeneration: row.lifecycle_generation,
    parentRunId: row.parent_run_id,
    parentSessionKey: row.parent_session_key,
    relation: row.relation,
    depth: row.depth,
    toolPolicy: parseJsonSafe(row.tool_policy_json, {}),
    createdAtMs: row.created_at_ms,
  };
}

function rowToHandoff(row) {
  if (!row) return null;
  return {
    handoffToken: row.handoff_token,
    runId: row.run_id,
    botId: row.bot_id,
    sessionKey: row.session_key,
    instanceId: row.instance_id,
    claimId: row.claim_id,
    lifecycleGeneration: row.lifecycle_generation,
    spawnContext: parseJsonSafe(row.spawn_context_json, {}),
    expiresAtMs: row.expires_at_ms,
    consumedAtMs: row.consumed_at_ms,
  };
}

export function createLineageTracker({
  store,
  handoffTtlMs = DEFAULT_HANDOFF_TTL_MS,
  now = () => Date.now(),
} = {}) {
  requireStore(store, "createLineageTracker");
  const ttl = Number(handoffTtlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new W9Error("INVALID_ARGUMENT", "handoffTtlMs must be a positive number", 400);
  }
  const handoffTtl = Math.trunc(ttl);
  const db = store.db;
  const clock = makeClock(now);

  /**
   * Record a run in the execution lineage tree.
   * Depth is derived from parentRunId (max MAX_LINEAGE_DEPTH). When parentRunId is
   * supplied and parentSessionKey is omitted, the parent's session_key is inherited
   * so resolveAudienceSessions() can walk upward. relation defaults to "root" for
   * roots and "child" for runs with a parent.
   */
  function recordLineage(input = {}) {
    const {
      runId,
      instanceId,
      botId,
      sessionKey,
      claimId = null,
      lifecycleGeneration = 1,
      parentRunId = null,
      parentSessionKey = null,
      relation = "root",
      toolPolicy = {},
    } = input ?? {};
    requireNonEmptyString(runId, "runId");
    requireNonEmptyString(instanceId, "instanceId");
    requireNonEmptyString(botId, "botId");
    requireNonEmptyString(sessionKey, "sessionKey");
    requireNullableString(claimId, "claimId");
    const gen = requireInteger(lifecycleGeneration, "lifecycleGeneration", { min: 1 });
    if (parentRunId !== null && parentRunId !== undefined) {
      requireNonEmptyString(parentRunId, "parentRunId");
    }
    if (parentSessionKey !== null && parentSessionKey !== undefined) {
      requireNonEmptyString(parentSessionKey, "parentSessionKey");
    }
    if (typeof relation !== "string" || relation.trim() === "") {
      throw new W9Error("INVALID_ARGUMENT", "relation must be a non-empty string", 400);
    }
    const policyObj = toolPolicy === undefined || toolPolicy === null ? {} : toolPolicy;
    requirePlainObject(policyObj, "toolPolicy");
    const toolPolicyJson = JSON.stringify(policyObj);

    const effectiveParentRunId = parentRunId ?? null;

    return store.withWriteTx((tx) => {
      const existing = tx
        .prepare("SELECT run_id FROM execution_lineage WHERE run_id = ?")
        .get(runId);
      if (existing) {
        throw new W9Error("LINEAGE_ALREADY_EXISTS", `lineage for run ${runId} already exists`, 409);
      }

      let depth = 0;
      let resolvedParentSession = parentSessionKey ?? null;
      let resolvedRelation = relation;

      if (effectiveParentRunId !== null) {
        const parent = tx
          .prepare("SELECT run_id, session_key, depth FROM execution_lineage WHERE run_id = ?")
          .get(effectiveParentRunId);
        if (!parent) {
          throw new W9Error("LINEAGE_PARENT_NOT_FOUND", `parent run ${effectiveParentRunId} not found`, 404, {
            parentRunId: effectiveParentRunId,
          });
        }
        depth = parent.depth + 1;
        if (depth > MAX_LINEAGE_DEPTH) {
          throw new W9Error(
            "LINEAGE_DEPTH_EXCEEDED",
            `lineage depth ${depth} exceeds maximum ${MAX_LINEAGE_DEPTH}`,
            400,
            { depth, maxDepth: MAX_LINEAGE_DEPTH, parentRunId: effectiveParentRunId },
          );
        }
        if (resolvedParentSession === null) resolvedParentSession = parent.session_key;
        if (resolvedRelation === "root") resolvedRelation = "child";
      }

      const createdAtMs = clock();
      tx.prepare(
        `INSERT INTO execution_lineage
          (run_id, instance_id, bot_id, session_key, claim_id, lifecycle_generation,
           parent_run_id, parent_session_key, relation, depth, tool_policy_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        runId,
        instanceId,
        botId,
        sessionKey,
        claimId ?? null,
        gen,
        effectiveParentRunId,
        resolvedParentSession,
        resolvedRelation,
        depth,
        toolPolicyJson,
        createdAtMs,
      );

      return {
        runId,
        instanceId,
        botId,
        sessionKey,
        claimId: claimId ?? null,
        lifecycleGeneration: gen,
        parentRunId: effectiveParentRunId,
        parentSessionKey: resolvedParentSession,
        relation: resolvedRelation,
        depth,
        toolPolicy: policyObj,
        createdAtMs,
      };
    });
  }

  function getLineage(runId) {
    requireNonEmptyString(runId, "runId");
    return rowToLineage(db.prepare("SELECT * FROM execution_lineage WHERE run_id = ?").get(runId));
  }

  /**
   * Issue a short-lived, single-use handoff token bound to the spawn quadruple
   * (botId, sessionKey, instanceId, lifecycleGeneration). Default TTL 60s.
   */
  function createHandoff(input = {}) {
    const {
      runId,
      botId,
      sessionKey,
      instanceId,
      claimId = null,
      lifecycleGeneration = 1,
      spawnContext = {},
    } = input ?? {};
    requireNonEmptyString(runId, "runId");
    requireNonEmptyString(botId, "botId");
    requireNonEmptyString(sessionKey, "sessionKey");
    requireNonEmptyString(instanceId, "instanceId");
    requireNullableString(claimId, "claimId");
    const gen = requireInteger(lifecycleGeneration, "lifecycleGeneration", { min: 1 });
    const ctx = spawnContext === undefined || spawnContext === null ? {} : spawnContext;
    requirePlainObject(ctx, "spawnContext");

    const handoffToken = randomId("ho", 24);
    const issuedAtMs = clock();
    const expiresAtMs = issuedAtMs + handoffTtl;
    const spawnContextJson = JSON.stringify(ctx);

    store.withWriteTx((tx) => {
      tx.prepare(
        `INSERT INTO lineage_handoffs
          (handoff_token, run_id, bot_id, session_key, instance_id, claim_id,
           lifecycle_generation, spawn_context_json, expires_at_ms, consumed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        handoffToken,
        runId,
        botId,
        sessionKey,
        instanceId,
        claimId ?? null,
        gen,
        spawnContextJson,
        expiresAtMs,
      );
    });

    return {
      handoffToken,
      runId,
      botId,
      sessionKey,
      instanceId,
      claimId: claimId ?? null,
      lifecycleGeneration: gen,
      spawnContext: ctx,
      issuedAtMs,
      expiresAtMs,
      consumedAtMs: null,
    };
  }

  function getHandoff(handoffToken) {
    requireNonEmptyString(handoffToken, "handoffToken");
    return rowToHandoff(db.prepare("SELECT * FROM lineage_handoffs WHERE handoff_token = ?").get(handoffToken));
  }

  /**
   * Atomically validate + consume a handoff token inside BEGIN IMMEDIATE.
   * Token is valid only while now < expires_at_ms. Mismatches never consume the token.
   * Returns { ok: true, code: "HANDOFF_REDEEMED", handoff } on success, or
   * { ok: false, code: "HANDOFF_NOT_FOUND" | "HANDOFF_ALREADY_CONSUMED" | "HANDOFF_EXPIRED" | "HANDOFF_MISMATCH", handoff }.
   */
  function redeemHandoff(handoffToken, expectations = {}) {
    requireNonEmptyString(handoffToken, "handoffToken");
    if (expectations === null || typeof expectations !== "object") {
      throw new W9Error("INVALID_ARGUMENT", "expectations must be an object", 400);
    }
    const {
      expectedBotId,
      expectedSessionKey,
      expectedInstanceId,
      expectedGeneration,
    } = expectations;
    const nowMs = clock();

    return store.withWriteTx((tx) => {
      const row = tx
        .prepare("SELECT * FROM lineage_handoffs WHERE handoff_token = ?")
        .get(handoffToken);
      if (!row) {
        return { ok: false, code: "HANDOFF_NOT_FOUND", reason: "not_found", handoff: null };
      }
      if (row.consumed_at_ms !== null) {
        return {
          ok: false,
          code: "HANDOFF_ALREADY_CONSUMED",
          reason: "already_consumed",
          handoff: rowToHandoff(row),
        };
      }
      if (nowMs >= row.expires_at_ms) {
        return { ok: false, code: "HANDOFF_EXPIRED", reason: "expired", handoff: rowToHandoff(row) };
      }

      const mismatches = [];
      if (typeof expectedBotId !== "string" || expectedBotId !== row.bot_id) mismatches.push("botId");
      if (typeof expectedSessionKey !== "string" || expectedSessionKey !== row.session_key) {
        mismatches.push("sessionKey");
      }
      if (typeof expectedInstanceId !== "string" || expectedInstanceId !== row.instance_id) {
        mismatches.push("instanceId");
      }
      if (
        expectedGeneration === undefined ||
        expectedGeneration === null ||
        typeof expectedGeneration === "boolean" ||
        Number(expectedGeneration) !== row.lifecycle_generation
      ) {
        mismatches.push("generation");
      }
      if (mismatches.length > 0) {
        return { ok: false, code: "HANDOFF_MISMATCH", reason: "mismatch", fields: mismatches, handoff: null };
      }

      const upd = tx
        .prepare(
          "UPDATE lineage_handoffs SET consumed_at_ms = ? WHERE handoff_token = ? AND consumed_at_ms IS NULL",
        )
        .run(nowMs, handoffToken);
      if (upd.changes !== 1) {
        const fresh = tx
          .prepare("SELECT * FROM lineage_handoffs WHERE handoff_token = ?")
          .get(handoffToken);
        return {
          ok: false,
          code: "HANDOFF_ALREADY_CONSUMED",
          reason: "already_consumed",
          handoff: rowToHandoff(fresh),
        };
      }
      return {
        ok: true,
        code: "HANDOFF_REDEEMED",
        handoff: { ...rowToHandoff(row), consumedAtMs: nowMs },
      };
    });
  }

  /**
   * Walk execution_lineage upward via parent_session_key from sessionKey.
   * Returns [sessionKey, ...ancestors]: deduped, cycle-safe, capped at MAX_AUDIENCE_SESSIONS (64).
   * The first element is always the starting session itself.
   */
  function resolveAudienceSessions(sessionKey, { maxDepth = MAX_AUDIENCE_SESSIONS } = {}) {
    requireNonEmptyString(sessionKey, "sessionKey");
    let limit = Number(maxDepth);
    if (!Number.isFinite(limit)) limit = MAX_AUDIENCE_SESSIONS;
    limit = Math.max(1, Math.min(Math.trunc(limit), MAX_AUDIENCE_SESSIONS));

    const stmt = db.prepare(
      `SELECT parent_session_key FROM execution_lineage
       WHERE session_key = ? AND parent_session_key IS NOT NULL AND parent_session_key <> ''
       ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`,
    );

    const result = [sessionKey];
    const visited = new Set([sessionKey]);
    let current = sessionKey;
    while (result.length < limit) {
      const row = stmt.get(current);
      if (!row) break;
      const parent = row.parent_session_key;
      if (typeof parent !== "string" || parent === "" || visited.has(parent)) break;
      visited.add(parent);
      result.push(parent);
      current = parent;
    }
    return result;
  }

  return {
    recordLineage,
    getLineage,
    createHandoff,
    getHandoff,
    redeemHandoff,
    resolveAudienceSessions,
  };
}

// ---------------------------------------------------------------------------
// 2. 5-state CAS approval manager + audience escalation + subscriptions
// ---------------------------------------------------------------------------

function rowToApproval(row) {
  if (!row) return null;
  let presentation = {};
  let actionPayload = null;
  const parsed = parseJsonSafe(row.presentation_json, null);
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    parsed[APPROVAL_CARD_MARKER] === 1
  ) {
    presentation = parsed.presentation ?? {};
    actionPayload = parsed.actionPayload ?? null;
  } else {
    // Tolerate legacy/plain presentation_json rows written without the wrapper.
    presentation = parsed ?? {};
  }
  const allowedDecisions = parseJsonSafe(row.allowed_decisions_json, []);
  const audienceSessions = parseJsonSafe(row.audience_sessions_json, []);
  return {
    approvalId: row.approval_id,
    kind: row.kind,
    status: row.status,
    botKey: row.bot_key,
    sourceSessionKey: row.source_session_key,
    runId: row.run_id,
    taskId: row.task_id,
    requestBinding: row.request_binding,
    actionPayload,
    presentation,
    allowedDecisions: Array.isArray(allowedDecisions) ? allowedDecisions : [],
    audienceSessions: Array.isArray(audienceSessions) ? audienceSessions : [],
    runtimeEpoch: row.runtime_epoch,
    revision: row.revision,
    expiresAtMs: row.expires_at_ms,
    decision: row.decision,
    terminalReason: row.terminal_reason,
    resolvedBy: row.resolved_by,
    resolvedRole: row.resolved_role,
    resolvedAtMs: row.resolved_at_ms,
    consumedAtMs: row.consumed_at_ms,
    consumedBy: row.consumed_by,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function buildApprovalCard(approval) {
  return {
    type: "session.approval.card",
    approvalId: approval.approvalId,
    kind: approval.kind,
    status: approval.status,
    botKey: approval.botKey,
    sourceSessionKey: approval.sourceSessionKey,
    runId: approval.runId,
    taskId: approval.taskId,
    requestBinding: approval.requestBinding,
    actionPayload: approval.actionPayload,
    presentation: approval.presentation,
    allowedDecisions: approval.allowedDecisions,
    audienceSessions: approval.audienceSessions,
    runtimeEpoch: approval.runtimeEpoch,
    revision: approval.revision,
    expiresAtMs: approval.expiresAtMs,
    decision: approval.decision,
    terminalReason: approval.terminalReason,
    resolvedBy: approval.resolvedBy,
    resolvedRole: approval.resolvedRole,
    resolvedAtMs: approval.resolvedAtMs,
    consumedAtMs: approval.consumedAtMs,
    consumedBy: approval.consumedBy,
    createdAtMs: approval.createdAtMs,
    updatedAtMs: approval.updatedAtMs,
  };
}

function buildApprovalEvent(action, approval, sessionKey) {
  return {
    type: "session.approval",
    action,
    sessionKey,
    approvalId: approval.approvalId,
    revision: approval.revision,
    approval,
    card: buildApprovalCard(approval),
  };
}

function normalizeAllowedDecisions(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new W9Error("INVALID_ARGUMENT", "allowedDecisions must be a non-empty array", 400);
  }
  const out = [];
  for (const d of input) {
    if (typeof d !== "string" || !VALID_DECISIONS.has(d)) {
      throw new W9Error("INVALID_ARGUMENT", `unsupported decision in allowedDecisions: ${String(d)}`, 400);
    }
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

function dedupeSessions(list) {
  const out = [];
  for (const s of list) {
    if (typeof s !== "string" || s === "") continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function createApprovalManager({
  store,
  lineageTracker = null,
  defaultTtlMs = DEFAULT_APPROVAL_TTL_MS,
  maxPendingPerBot = 32,
  now = () => Date.now(),
} = {}) {
  requireStore(store, "createApprovalManager");
  const ttlDefault = Number(defaultTtlMs);
  if (!Number.isFinite(ttlDefault) || ttlDefault <= 0) {
    throw new W9Error("INVALID_ARGUMENT", "defaultTtlMs must be a positive number", 400);
  }
  const maxPending = requireInteger(maxPendingPerBot, "maxPendingPerBot", { min: 1 });
  const db = store.db;
  const clock = makeClock(now);

  /** sessionKey -> Set<{ listener, lastRevision: Map<approvalId, number> }> */
  const subscribers = new Map();

  function emit(approval, action) {
    if (!approval || subscribers.size === 0) return;
    const sessions = dedupeSessions([approval.sourceSessionKey, ...(approval.audienceSessions || [])]);
    for (const sessionKey of sessions) {
      const set = subscribers.get(sessionKey);
      if (!set || set.size === 0) continue;
      for (const sub of Array.from(set)) {
        const last = sub.lastRevision.get(approval.approvalId);
        if (last !== undefined && approval.revision <= last) continue;
        sub.lastRevision.set(approval.approvalId, approval.revision);
        try {
          sub.listener(buildApprovalEvent(action, approval, sessionKey));
        } catch {
          // A broken listener must never corrupt state transitions or other listeners.
        }
      }
    }
  }

  /** Expire stale pending approvals inside an existing write transaction. Returns expired approvals. */
  function expireStaleInTx(tx, nowMs) {
    const rows = tx
      .prepare(
        `SELECT * FROM approvals
         WHERE status = 'pending' AND expires_at_ms < ?
         ORDER BY created_at_ms ASC, approval_id ASC`,
      )
      .all(nowMs);
    const upd = tx.prepare(
      `UPDATE approvals
       SET status = 'expired', terminal_reason = 'ttl_expired',
           resolved_at_ms = ?, updated_at_ms = ?, revision = revision + 1
       WHERE approval_id = ? AND status = 'pending' AND revision = ?`,
    );
    const sel = tx.prepare("SELECT * FROM approvals WHERE approval_id = ?");
    const expired = [];
    for (const row of rows) {
      const r = upd.run(nowMs, nowMs, row.approval_id, row.revision);
      if (r.changes === 1) expired.push(rowToApproval(sel.get(row.approval_id)));
    }
    return expired;
  }

  function getApproval(approvalId) {
    requireNonEmptyString(approvalId, "approvalId");
    return rowToApproval(db.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
  }

  /**
   * Create a pending approval request.
   * requestBinding = sha256Hex(canonicalJson(actionPayload)) — deterministic, key-order independent.
   * audience_sessions_json = lineageTracker.resolveAudienceSessions(sourceSessionKey), always
   * containing sourceSessionKey.
   */
  function createApproval(input = {}) {
    const {
      kind,
      botKey,
      sourceSessionKey,
      runId = null,
      taskId = null,
      actionPayload = {},
      presentation = {},
      allowedDecisions = [APPROVAL_DECISIONS.ALLOW_ONCE, APPROVAL_DECISIONS.DENY],
      runtimeEpoch = 1,
      ttlMs = ttlDefault,
    } = input ?? {};
    requireNonEmptyString(kind, "kind");
    requireNonEmptyString(botKey, "botKey");
    requireNonEmptyString(sourceSessionKey, "sourceSessionKey");
    requireNullableString(runId, "runId");
    requireNullableString(taskId, "taskId");
    const decisions = normalizeAllowedDecisions(allowedDecisions);
    const epoch = requireInteger(runtimeEpoch, "runtimeEpoch", { min: 0 });
    const ttl = Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new W9Error("INVALID_ARGUMENT", "ttlMs must be a positive number", 400);
    }
    const payload = actionPayload === undefined ? {} : actionPayload;
    const presentationObj = presentation === undefined || presentation === null ? {} : presentation;
    if (typeof presentationObj !== "object") {
      throw new W9Error("INVALID_ARGUMENT", "presentation must be an object", 400);
    }
    let payloadJson;
    try {
      payloadJson = JSON.stringify(payload);
    } catch {
      throw new W9Error("INVALID_ARGUMENT", "actionPayload must be JSON-serializable", 400);
    }
    if (payloadJson === undefined) {
      throw new W9Error("INVALID_ARGUMENT", "actionPayload must be JSON-serializable", 400);
    }
    const requestBinding = sha256Hex(canonicalJson(payload));
    let presentationJson;
    try {
      presentationJson = JSON.stringify({
        [APPROVAL_CARD_MARKER]: 1,
        presentation: presentationObj,
        actionPayload: payload,
      });
    } catch {
      throw new W9Error("INVALID_ARGUMENT", "presentation/actionPayload must be JSON-serializable", 400);
    }

    let resolvedAudience = [sourceSessionKey];
    if (lineageTracker && typeof lineageTracker.resolveAudienceSessions === "function") {
      try {
        const walked = lineageTracker.resolveAudienceSessions(sourceSessionKey);
        if (Array.isArray(walked)) resolvedAudience = walked;
      } catch {
        resolvedAudience = [sourceSessionKey];
      }
    }
    const audience = dedupeSessions([sourceSessionKey, ...resolvedAudience]);
    if (audience.length === 0) audience.push(sourceSessionKey);

    const approvalId = randomId("apr", 12);
    const nowMs = clock();
    const expiresAtMs = nowMs + Math.trunc(ttl);

    const { approval, expired } = store.withWriteTx((tx) => {
      const expiredRows = expireStaleInTx(tx, nowMs);
      const pendingCount = tx
        .prepare("SELECT COUNT(*) AS c FROM approvals WHERE bot_key = ? AND status = 'pending'")
        .get(botKey).c;
      if (pendingCount >= maxPending) {
        throw new W9Error(
          "APPROVAL_LIMIT_EXCEEDED",
          `bot ${botKey} already has ${pendingCount} pending approvals (max ${maxPending})`,
          429,
          { botKey, pending: pendingCount, maxPendingPerBot: maxPending },
        );
      }
      tx.prepare(
        `INSERT INTO approvals
          (approval_id, kind, status, bot_key, source_session_key, run_id, task_id,
           request_binding, presentation_json, allowed_decisions_json, audience_sessions_json,
           runtime_epoch, revision, expires_at_ms, decision, terminal_reason, resolved_by,
           resolved_role, resolved_at_ms, consumed_at_ms, consumed_by, created_at_ms, updated_at_ms)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(
        approvalId,
        kind,
        botKey,
        sourceSessionKey,
        runId ?? null,
        taskId ?? null,
        requestBinding,
        presentationJson,
        JSON.stringify(decisions),
        JSON.stringify(audience),
        epoch,
        expiresAtMs,
        nowMs,
        nowMs,
      );
      const row = tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      return { approval: rowToApproval(row), expired: expiredRows };
    });

    for (const e of expired) emit(e, "expired");
    emit(approval, "created");
    return approval;
  }

  /**
   * Decide a pending approval via atomic CAS on (status='pending', revision).
   * Guard: resolvedRole === "env-worker" or resolvedBy === approval.bot_key => W9Error 403 FORBIDDEN_APPROVER.
   * Returns { outcome: "resolved" | "already_resolved" | "expired" | "conflict", approval, reason? }.
   */
  function decideApproval(input = {}) {
    const {
      approvalId,
      decision,
      resolvedBy,
      resolvedRole,
      expectedRequestBinding = null,
      expectedRuntimeEpoch = null,
      terminalReason = null,
    } = input ?? {};
    requireNonEmptyString(approvalId, "approvalId");
    requireNonEmptyString(resolvedBy, "resolvedBy");
    requireNonEmptyString(resolvedRole, "resolvedRole");
    if (typeof decision !== "string" || !VALID_DECISIONS.has(decision)) {
      throw new W9Error("INVALID_DECISION", `unsupported decision: ${String(decision)}`, 400);
    }
    if (terminalReason !== null && terminalReason !== undefined && typeof terminalReason !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "terminalReason must be a string or null", 400);
    }
    const roleNorm = resolvedRole.trim().toLowerCase();
    if (roleNorm === PRINCIPAL_ROLES.ENV_WORKER) {
      throw new W9Error("FORBIDDEN_APPROVER", "env-worker principals may not decide approvals", 403, {
        resolvedRole,
      });
    }
    const nowMs = clock();

    const { result, events } = store.withWriteTx((tx) => {
      const row = tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      if (!row) {
        throw new W9Error("APPROVAL_NOT_FOUND", `approval ${approvalId} not found`, 404);
      }
      // Self-approval guard: the requesting bot may never resolve its own approval.
      if (resolvedBy.trim() === row.bot_key) {
        throw new W9Error("FORBIDDEN_APPROVER", "a bot may not approve its own request", 403, {
          resolvedBy,
        });
      }
      const current = rowToApproval(row);

      if (row.status === APPROVAL_STATUS.EXPIRED) {
        return { result: { outcome: "expired", approval: current }, events: [] };
      }
      if (row.status !== APPROVAL_STATUS.PENDING) {
        return { result: { outcome: "already_resolved", approval: current }, events: [] };
      }

      // Expired while still pending: converge to expired atomically.
      if (nowMs > row.expires_at_ms) {
        const upd = tx
          .prepare(
            `UPDATE approvals
             SET status = 'expired', terminal_reason = 'ttl_expired',
                 resolved_at_ms = ?, updated_at_ms = ?, revision = revision + 1
             WHERE approval_id = ? AND status = 'pending' AND revision = ?`,
          )
          .run(nowMs, nowMs, approvalId, row.revision);
        const fresh = rowToApproval(tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
        if (upd.changes !== 1) {
          return { result: { outcome: "conflict", reason: "cas_failed", approval: fresh }, events: [] };
        }
        return { result: { outcome: "expired", approval: fresh }, events: [{ approval: fresh, action: "expired" }] };
      }

      const allowed = parseJsonSafe(row.allowed_decisions_json, []);
      if (!Array.isArray(allowed) || !allowed.includes(decision)) {
        return { result: { outcome: "conflict", reason: "decision_not_allowed", approval: current }, events: [] };
      }
      if (expectedRequestBinding !== null && expectedRequestBinding !== undefined) {
        if (
          typeof expectedRequestBinding !== "string" ||
          !timingSafeEqualStr(expectedRequestBinding, row.request_binding)
        ) {
          return {
            result: { outcome: "conflict", reason: "request_binding_mismatch", approval: current },
            events: [],
          };
        }
      }
      if (expectedRuntimeEpoch !== null && expectedRuntimeEpoch !== undefined) {
        if (
          typeof expectedRuntimeEpoch === "boolean" ||
          Number(expectedRuntimeEpoch) !== row.runtime_epoch
        ) {
          return {
            result: { outcome: "conflict", reason: "runtime_epoch_mismatch", approval: current },
            events: [],
          };
        }
      }

      const newStatus =
        decision === APPROVAL_DECISIONS.DENY ? APPROVAL_STATUS.DENIED : APPROVAL_STATUS.ALLOWED;
      const upd = tx
        .prepare(
          `UPDATE approvals
           SET status = ?, decision = ?, terminal_reason = ?, resolved_by = ?, resolved_role = ?,
               resolved_at_ms = ?, updated_at_ms = ?, revision = revision + 1
           WHERE approval_id = ? AND status = 'pending' AND revision = ?`,
        )
        .run(
          newStatus,
          decision,
          terminalReason ?? null,
          resolvedBy,
          resolvedRole,
          nowMs,
          nowMs,
          approvalId,
          row.revision,
        );
      const fresh = rowToApproval(tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
      if (upd.changes !== 1) {
        return { result: { outcome: "conflict", reason: "cas_failed", approval: fresh }, events: [] };
      }
      return { result: { outcome: "resolved", approval: fresh }, events: [{ approval: fresh, action: "resolved" }] };
    });

    for (const ev of events) emit(ev.approval, ev.action);
    return result;
  }

  /**
   * Single-use CAS consumption of an "allow-once" approval.
   * WHERE status='allowed' AND decision='allow-once' AND consumed_at_ms IS NULL AND request_binding=?
   *   AND expires_at_ms >= now
   * Returns { outcome: "consumed" | "already_consumed" | "expired" | "not_allowed" | "not_allow_once" | "conflict", approval }.
   */
  function consumeAllowOnce(approvalId, options = {}) {
    requireNonEmptyString(approvalId, "approvalId");
    if (options === null || typeof options !== "object") {
      throw new W9Error("INVALID_ARGUMENT", "options must be an object", 400);
    }
    const { consumedBy, expectedRequestBinding } = options;
    requireNonEmptyString(consumedBy, "consumedBy");
    if (typeof expectedRequestBinding !== "string" || expectedRequestBinding.length === 0) {
      throw new W9Error("INVALID_ARGUMENT", "expectedRequestBinding is required", 400);
    }
    const nowMs = clock();

    const { result, events } = store.withWriteTx((tx) => {
      const row = tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      if (!row) {
        throw new W9Error("APPROVAL_NOT_FOUND", `approval ${approvalId} not found`, 404);
      }
      const current = rowToApproval(row);
      if (row.status !== APPROVAL_STATUS.ALLOWED) {
        return {
          result: { outcome: "not_allowed", reason: `status:${row.status}`, approval: current },
          events: [],
        };
      }
      if (row.decision !== APPROVAL_DECISIONS.ALLOW_ONCE) {
        return {
          result: { outcome: "not_allow_once", reason: `decision:${row.decision}`, approval: current },
          events: [],
        };
      }
      if (!timingSafeEqualStr(expectedRequestBinding, row.request_binding)) {
        return {
          result: { outcome: "conflict", reason: "request_binding_mismatch", approval: current },
          events: [],
        };
      }
      if (row.consumed_at_ms !== null) {
        return { result: { outcome: "already_consumed", approval: current }, events: [] };
      }
      // [P1-3] An allowed approval past its TTL must never be consumable.
      if (row.expires_at_ms == null || Number(row.expires_at_ms) < nowMs) {
        return {
          result: { outcome: "expired", reason: "ttl_expired", approval: current },
          events: [],
        };
      }
      const upd = tx
        .prepare(
          `UPDATE approvals
           SET consumed_at_ms = ?, consumed_by = ?, updated_at_ms = ?, revision = revision + 1
           WHERE approval_id = ? AND status = 'allowed' AND decision = 'allow-once'
             AND consumed_at_ms IS NULL AND request_binding = ? AND expires_at_ms >= ?`,
        )
        .run(nowMs, consumedBy, nowMs, approvalId, row.request_binding, nowMs);
      const fresh = rowToApproval(tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
      if (upd.changes !== 1) {
        const outcome = fresh?.consumedAtMs != null
          ? "already_consumed"
          : fresh?.expiresAtMs != null && Number(fresh.expiresAtMs) < nowMs
            ? "expired"
            : "conflict";
        return {
          result: { outcome, ...(outcome === "expired" ? { reason: "ttl_expired" } : {}), approval: fresh },
          events: [],
        };
      }
      return { result: { outcome: "consumed", approval: fresh }, events: [{ approval: fresh, action: "consumed" }] };
    });

    for (const ev of events) emit(ev.approval, ev.action);
    return result;
  }

  /**
   * Cancel a pending approval. Stale pending approvals converge to expired instead.
   * Returns { outcome: "cancelled" | "already_resolved" | "expired", approval }.
   */
  function cancelApproval(approvalId, { reason = null } = {}) {
    requireNonEmptyString(approvalId, "approvalId");
    if (reason !== null && reason !== undefined && typeof reason !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "reason must be a string or null", 400);
    }
    const nowMs = clock();

    const { result, events } = store.withWriteTx((tx) => {
      const row = tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId);
      if (!row) {
        throw new W9Error("APPROVAL_NOT_FOUND", `approval ${approvalId} not found`, 404);
      }
      const current = rowToApproval(row);
      if (row.status === APPROVAL_STATUS.EXPIRED) {
        return { result: { outcome: "expired", approval: current }, events: [] };
      }
      if (row.status !== APPROVAL_STATUS.PENDING) {
        return { result: { outcome: "already_resolved", approval: current }, events: [] };
      }
      if (nowMs > row.expires_at_ms) {
        const upd = tx
          .prepare(
            `UPDATE approvals
             SET status = 'expired', terminal_reason = 'ttl_expired',
                 resolved_at_ms = ?, updated_at_ms = ?, revision = revision + 1
             WHERE approval_id = ? AND status = 'pending' AND revision = ?`,
          )
          .run(nowMs, nowMs, approvalId, row.revision);
        const fresh = rowToApproval(tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
        if (upd.changes !== 1) {
          return { result: { outcome: "conflict", reason: "cas_failed", approval: fresh }, events: [] };
        }
        return { result: { outcome: "expired", approval: fresh }, events: [{ approval: fresh, action: "expired" }] };
      }
      const upd = tx
        .prepare(
          `UPDATE approvals
           SET status = 'cancelled', terminal_reason = ?, resolved_at_ms = ?, updated_at_ms = ?,
               revision = revision + 1
           WHERE approval_id = ? AND status = 'pending' AND revision = ?`,
        )
        .run(reason ?? "cancelled", nowMs, nowMs, approvalId, row.revision);
      const fresh = rowToApproval(tx.prepare("SELECT * FROM approvals WHERE approval_id = ?").get(approvalId));
      if (upd.changes !== 1) {
        return { result: { outcome: "conflict", reason: "cas_failed", approval: fresh }, events: [] };
      }
      return { result: { outcome: "cancelled", approval: fresh }, events: [{ approval: fresh, action: "cancelled" }] };
    });

    for (const ev of events) emit(ev.approval, ev.action);
    return result;
  }

  /** Sweep all stale pending approvals to expired. Returns the list of newly expired approvals. */
  function expireStaleApprovals() {
    const nowMs = clock();
    const expired = store.withWriteTx((tx) => expireStaleInTx(tx, nowMs));
    for (const a of expired) emit(a, "expired");
    return expired;
  }

  /** Pending, unexpired approvals whose source OR audience contains sessionKey. */
  function listPendingForSession(sessionKey) {
    requireNonEmptyString(sessionKey, "sessionKey");
    const nowMs = clock();
    const rows = db
      .prepare(
        `SELECT * FROM approvals
         WHERE status = 'pending' AND expires_at_ms >= ?
         ORDER BY created_at_ms ASC, approval_id ASC`,
      )
      .all(nowMs);
    return rows
      .map(rowToApproval)
      .filter((a) => a.sourceSessionKey === sessionKey || a.audienceSessions.includes(sessionKey));
  }

  /**
   * Subscribe to session.approval card events for a session.
   * Immediately replays every pending card visible to the session (action: "replay"), then
   * pushes live increments in strictly increasing per-approval revision order.
   * Returns an unsubscribe() function.
   */
  function subscribeApprovals(sessionKey, listener, options = {}) {
    requireNonEmptyString(sessionKey, "sessionKey");
    if (typeof listener !== "function") {
      throw new W9Error("INVALID_ARGUMENT", "listener must be a function", 400);
    }
    const replayPending = options?.replay !== false;
    const sub = { listener, lastRevision: new Map() };
    let set = subscribers.get(sessionKey);
    if (!set) {
      set = new Set();
      subscribers.set(sessionKey, set);
    }
    set.add(sub);

    if (replayPending) {
      let pending = [];
      try {
        pending = listPendingForSession(sessionKey);
      } catch {
        pending = [];
      }
      for (const approval of pending) {
        sub.lastRevision.set(approval.approvalId, approval.revision);
        try {
          listener(buildApprovalEvent("replay", approval, sessionKey));
        } catch {
          // ignore listener failure during replay
        }
      }
    } else {
      // Seed revisions from the current pending snapshot so the first live
      // update is not dropped, while the caller delivers its own resync frame.
      try {
        for (const approval of listPendingForSession(sessionKey)) {
          sub.lastRevision.set(approval.approvalId, approval.revision);
        }
      } catch {
        // best-effort
      }
    }

    return function unsubscribe() {
      const current = subscribers.get(sessionKey);
      if (!current) return;
      current.delete(sub);
      if (current.size === 0) subscribers.delete(sessionKey);
    };
  }

  return {
    createApproval,
    getApproval,
    decideApproval,
    consumeAllowOnce,
    cancelApproval,
    expireStaleApprovals,
    listPendingForSession,
    subscribeApprovals,
  };
}

// ---------------------------------------------------------------------------
// 3. LangGraphJS-style dual-table checkpointer + interrupt()/resume()
// ---------------------------------------------------------------------------

/** Structured signal thrown by interruptRun() — analogous to LangGraph's GraphInterrupt. */
export class GraphInterruptSignal extends Error {
  constructor(payload = {}) {
    const promptText =
      typeof payload.prompt === "string" ? payload.prompt : JSON.stringify(payload.prompt ?? "");
    super(`Graph interrupted: ${promptText}`);
    this.name = "GraphInterruptSignal";
    this.code = "GRAPH_INTERRUPT";
    this.isGraphInterrupt = true;
    this.threadId = payload.threadId ?? null;
    this.checkpointNs = payload.checkpointNs ?? "";
    this.checkpointId = payload.checkpointId ?? null;
    this.taskId = payload.taskId ?? null;
    this.interruptId = payload.interruptId ?? null;
    this.prompt = payload.prompt ?? null;
    this.questions = payload.questions ?? [];
    this.approvalId = payload.approvalId ?? null;
    this.value = payload.value ?? null;
    this.payload = this.value;
  }

  toJSON() {
    return {
      type: "graph.interrupt",
      code: this.code,
      threadId: this.threadId,
      checkpointNs: this.checkpointNs,
      checkpointId: this.checkpointId,
      taskId: this.taskId,
      interruptId: this.interruptId,
      prompt: this.prompt,
      questions: this.questions,
      approvalId: this.approvalId,
    };
  }
}

export function isGraphInterruptSignal(err) {
  return (
    !!err &&
    typeof err === "object" &&
    (err instanceof GraphInterruptSignal ||
      (err.name === "GraphInterruptSignal" && err.code === "GRAPH_INTERRUPT"))
  );
}

function normalizeChannel(channel) {
  if (typeof channel === "number") {
    if (!Number.isInteger(channel) || !SYSTEM_CHANNEL_CODES.has(channel)) {
      throw new W9Error(
        "INVALID_CHANNEL",
        `unsupported numeric channel: ${String(channel)} (expected one of ${[...SYSTEM_CHANNEL_CODES].join(", ")})`,
        400,
      );
    }
    return { stored: String(channel), code: channel, system: true };
  }
  if (typeof channel === "string") {
    const s = channel.trim();
    if (s === "") {
      throw new W9Error("INVALID_CHANNEL", "channel must be a non-empty string or system channel code", 400);
    }
    if (SYSTEM_CHANNEL_ALIASES.has(s)) {
      const code = SYSTEM_CHANNEL_ALIASES.get(s);
      return { stored: String(code), code, system: true };
    }
    if (/^-\d+$/.test(s)) {
      const n = Number(s);
      if (SYSTEM_CHANNEL_CODES.has(n)) return { stored: String(n), code: n, system: true };
      throw new W9Error("INVALID_CHANNEL", `unsupported numeric channel: ${s}`, 400);
    }
    return { stored: s, code: null, system: false };
  }
  throw new W9Error("INVALID_CHANNEL", "channel must be a string or one of CHECKPOINT_CHANNELS", 400);
}

function rowToCheckpoint(row) {
  if (!row) return null;
  return {
    threadId: row.thread_id,
    checkpointNs: row.checkpoint_ns,
    checkpointId: row.checkpoint_id,
    parentCheckpointId: row.parent_checkpoint_id,
    step: row.step,
    state: parseJsonSafe(row.state_json, null),
    metadata: parseJsonSafe(row.metadata_json, {}),
    createdAtMs: row.created_at_ms,
  };
}

function rowToWrite(row) {
  const value = parseJsonSafe(row.value_json, null);
  const numeric = /^-\d+$/.test(row.channel) ? Number(row.channel) : null;
  return {
    threadId: row.thread_id,
    checkpointNs: row.checkpoint_ns,
    checkpointId: row.checkpoint_id,
    taskId: row.task_id,
    idx: row.idx,
    channel: row.channel,
    channelCode: numeric !== null && SYSTEM_CHANNEL_CODES.has(numeric) ? numeric : null,
    value,
    createdAtMs: row.created_at_ms,
  };
}

function rowRowid(row) {
  return Number(row._rowid ?? row.rowid ?? 0);
}

/** Compare two write rows by (created_at_ms, rowid) recency. */
function isRowNewer(a, b) {
  if (a.created_at_ms !== b.created_at_ms) return a.created_at_ms > b.created_at_ms;
  return rowRowid(a) > rowRowid(b);
}

function compareWrites(a, b) {
  const t = compareCodePoints(a.taskId, b.taskId);
  if (t !== 0) return t;
  if (a.idx !== b.idx) return a.idx < b.idx ? -1 : 1;
  return 0;
}

export function createRunCheckpointer({ store, now = () => Date.now() } = {}) {
  requireStore(store, "createRunCheckpointer");
  const db = store.db;
  const clock = makeClock(now);

  function saveCheckpoint(input = {}) {
    const {
      threadId,
      checkpointNs = "",
      checkpointId,
      parentCheckpointId = null,
      step = 0,
      state,
      metadata = {},
    } = input ?? {};
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    requireNonEmptyString(checkpointId, "checkpointId");
    requireNullableString(parentCheckpointId, "parentCheckpointId");
    const stepNo = requireInteger(step, "step", { min: 0 });
    if (state === undefined) {
      throw new W9Error("INVALID_ARGUMENT", "state is required", 400);
    }
    const meta = metadata === undefined || metadata === null ? {} : metadata;
    requirePlainObject(meta, "metadata");
    let stateJson;
    let metadataJson;
    try {
      stateJson = JSON.stringify(state);
      metadataJson = JSON.stringify(meta);
    } catch {
      throw new W9Error("INVALID_ARGUMENT", "state/metadata must be JSON-serializable", 400);
    }
    if (stateJson === undefined) {
      throw new W9Error("INVALID_ARGUMENT", "state must be JSON-serializable", 400);
    }
    const createdAtMs = clock();

    store.withWriteTx((tx) => {
      const existing = tx
        .prepare(
          "SELECT checkpoint_id FROM run_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
        )
        .get(threadId, checkpointNs, checkpointId);
      if (existing) {
        throw new W9Error(
          "CHECKPOINT_ALREADY_EXISTS",
          `checkpoint ${checkpointId} already exists for thread ${threadId}`,
          409,
        );
      }
      tx.prepare(
        `INSERT INTO run_checkpoints
          (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, step,
           state_json, metadata_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(threadId, checkpointNs, checkpointId, parentCheckpointId ?? null, stepNo, stateJson, metadataJson, createdAtMs);
    });

    return {
      threadId,
      checkpointNs,
      checkpointId,
      parentCheckpointId: parentCheckpointId ?? null,
      step: stepNo,
      state: JSON.parse(stateJson),
      metadata: JSON.parse(metadataJson),
      createdAtMs,
    };
  }

  function getCheckpoint(threadId, checkpointId, checkpointNs = "") {
    requireNonEmptyString(threadId, "threadId");
    requireNonEmptyString(checkpointId, "checkpointId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    return rowToCheckpoint(
      db
        .prepare(
          "SELECT * FROM run_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
        )
        .get(threadId, checkpointNs, checkpointId),
    );
  }

  /** Latest checkpoint = highest step, then newest insert (created_at_ms, rowid). */
  function getLatestCheckpoint(threadId, checkpointNs = "") {
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    return rowToCheckpoint(
      db
        .prepare(
          `SELECT * FROM run_checkpoints
           WHERE thread_id = ? AND checkpoint_ns = ?
           ORDER BY step DESC, created_at_ms DESC, rowid DESC LIMIT 1`,
        )
        .get(threadId, checkpointNs),
    );
  }

  function listCheckpoints(threadId, checkpointNs = "") {
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    return db
      .prepare(
        `SELECT * FROM run_checkpoints
         WHERE thread_id = ? AND checkpoint_ns = ?
         ORDER BY step ASC, created_at_ms ASC, rowid ASC`,
      )
      .all(threadId, checkpointNs)
      .map(rowToCheckpoint);
  }

  /**
   * Persist task writes for a checkpoint.
   *  - Negative system channels (ERROR -1, SCHEDULED -2, INTERRUPT -3, RESUME -4) use
   *    INSERT OR REPLACE at idx = channel code (unless an explicit idx is given), so a
   *    RESUME write supersedes a pending INTERRUPT state.
   *  - Regular channels use INSERT OR IGNORE so concurrent writers can never overwrite an
   *    existing (taskId, idx) slot; omitted idx auto-increments after the current max.
   * Returns the task's writes in deterministic (taskId, idx) order.
   */
  function putWrites(input = {}) {
    const { threadId, checkpointNs = "", checkpointId, taskId, writes } = input ?? {};
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    requireNonEmptyString(checkpointId, "checkpointId");
    requireNonEmptyString(taskId, "taskId");
    if (!Array.isArray(writes)) {
      throw new W9Error("INVALID_ARGUMENT", "writes must be an array", 400);
    }
    const nowMs = clock();

    store.withWriteTx((tx) => {
      const cp = tx
        .prepare(
          "SELECT checkpoint_id FROM run_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
        )
        .get(threadId, checkpointNs, checkpointId);
      if (!cp) {
        throw new W9Error("CHECKPOINT_NOT_FOUND", `checkpoint ${checkpointId} not found for thread ${threadId}`, 404);
      }
      const maxRow = tx
        .prepare(
          `SELECT COALESCE(MAX(idx), -1) AS max_idx FROM run_writes
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND task_id = ? AND idx >= 0`,
        )
        .get(threadId, checkpointNs, checkpointId, taskId);
      let nextAutoIdx = Number(maxRow.max_idx) + 1;
      const insertSystem = tx.prepare(
        `INSERT OR REPLACE INTO run_writes
          (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertRegular = tx.prepare(
        `INSERT OR IGNORE INTO run_writes
          (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const w of writes) {
        if (!w || typeof w !== "object" || Array.isArray(w)) {
          throw new W9Error("INVALID_ARGUMENT", "each write must be an object", 400);
        }
        const norm = normalizeChannel(w.channel);
        if (w.value === undefined) {
          throw new W9Error("INVALID_ARGUMENT", "write value is required", 400);
        }
        let valueJson;
        try {
          valueJson = JSON.stringify(w.value);
        } catch {
          throw new W9Error("INVALID_ARGUMENT", "write value must be JSON-serializable", 400);
        }
        if (valueJson === undefined) {
          throw new W9Error("INVALID_ARGUMENT", "write value must be JSON-serializable", 400);
        }
        if (norm.system) {
          const idx =
            w.idx === undefined || w.idx === null
              ? norm.code
              : requireInteger(w.idx, "write.idx");
          insertSystem.run(threadId, checkpointNs, checkpointId, taskId, idx, norm.stored, valueJson, nowMs);
        } else {
          let idx;
          if (w.idx === undefined || w.idx === null) {
            idx = nextAutoIdx;
            nextAutoIdx += 1;
          } else {
            idx = requireInteger(w.idx, "write.idx", { min: 0 });
          }
          insertRegular.run(threadId, checkpointNs, checkpointId, taskId, idx, norm.stored, valueJson, nowMs);
        }
      }
    });

    return getWrites(threadId, checkpointNs, checkpointId, { taskId });
  }

  /** All writes for a checkpoint, sorted deterministically by (taskId Unicode code points, idx). */
  function getWrites(threadId, checkpointNs = "", checkpointId, { taskId = null } = {}) {
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    requireNonEmptyString(checkpointId, "checkpointId");
    let rows;
    if (taskId !== null && taskId !== undefined) {
      requireNonEmptyString(taskId, "taskId");
      rows = db
        .prepare(
          `SELECT * FROM run_writes
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND task_id = ?`,
        )
        .all(threadId, checkpointNs, checkpointId, taskId);
    } else {
      rows = db
        .prepare("SELECT * FROM run_writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?")
        .all(threadId, checkpointNs, checkpointId);
    }
    return rows.map(rowToWrite).sort(compareWrites);
  }

  /**
   * Suspend graph execution: write the INTERRUPT (-3) system channel and throw a
   * structured GraphInterruptSignal. The checkpoint must already exist.
   */
  function interruptRun(input = {}) {
    const { threadId, checkpointNs = "", checkpointId, taskId, prompt, questions = [], approvalId = null } =
      input ?? {};
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    requireNonEmptyString(checkpointId, "checkpointId");
    requireNonEmptyString(taskId, "taskId");
    if (prompt === undefined || prompt === null) {
      throw new W9Error("INVALID_ARGUMENT", "prompt is required", 400);
    }
    if (!Array.isArray(questions)) {
      throw new W9Error("INVALID_ARGUMENT", "questions must be an array", 400);
    }
    requireNullableString(approvalId, "approvalId");

    const createdAtMs = clock();
    const interruptId = randomId("intr", 10);
    const payload = {
      type: "interrupt",
      interruptId,
      threadId,
      checkpointNs,
      checkpointId,
      taskId,
      prompt,
      questions,
      approvalId: approvalId ?? null,
      createdAtMs,
    };

    putWrites({
      threadId,
      checkpointNs,
      checkpointId,
      taskId,
      writes: [{ channel: CHECKPOINT_CHANNELS.INTERRUPT, value: payload }],
    });

    throw new GraphInterruptSignal({ ...payload, value: payload });
  }

  /**
   * Resume a suspended task: requires a pending INTERRUPT for (threadId, ns, checkpointId, taskId),
   * writes RESUME (-4) via INSERT OR REPLACE, supersedes the INTERRUPT row, and returns the
   * resume context for the Actor to re-enqueue continuation from checkpointStep.
   */
  function resumeRun(input = {}) {
    const { threadId, checkpointNs = "", checkpointId, taskId, resumePayload } = input ?? {};
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    requireNonEmptyString(checkpointId, "checkpointId");
    requireNonEmptyString(taskId, "taskId");
    if (resumePayload === undefined) {
      throw new W9Error("INVALID_ARGUMENT", "resumePayload is required", 400);
    }
    const resumedAtMs = clock();
    const resumeId = randomId("res", 10);

    const outcome = store.withWriteTx((tx) => {
      const cp = tx
        .prepare(
          "SELECT * FROM run_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?",
        )
        .get(threadId, checkpointNs, checkpointId);
      if (!cp) {
        throw new W9Error("CHECKPOINT_NOT_FOUND", `checkpoint ${checkpointId} not found for thread ${threadId}`, 404);
      }
      const interruptRow = tx
        .prepare(
          `SELECT rowid AS _rowid, * FROM run_writes
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND task_id = ? AND channel = ?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(threadId, checkpointNs, checkpointId, taskId, String(CHECKPOINT_CHANNELS.INTERRUPT));
      const resumeRow = tx
        .prepare(
          `SELECT rowid AS _rowid, * FROM run_writes
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND task_id = ? AND channel = ?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(threadId, checkpointNs, checkpointId, taskId, String(CHECKPOINT_CHANNELS.RESUME));

      if (!interruptRow) {
        if (resumeRow) {
          throw new W9Error("INTERRUPT_ALREADY_RESUMED", `task ${taskId} has already been resumed`, 409);
        }
        throw new W9Error(
          "NO_PENDING_INTERRUPT",
          `no pending interrupt for task ${taskId} at checkpoint ${checkpointId}`,
          409,
        );
      }
      if (resumeRow && isRowNewer(resumeRow, interruptRow)) {
        throw new W9Error("INTERRUPT_ALREADY_RESUMED", `task ${taskId} has already been resumed`, 409);
      }

      const interrupt = rowToWrite(interruptRow).value;
      const resumeValue = {
        type: "resume",
        resumeId,
        threadId,
        checkpointNs,
        checkpointId,
        taskId,
        interruptId: interrupt?.interruptId ?? null,
        prompt: interrupt?.prompt ?? null,
        questions: interrupt?.questions ?? [],
        approvalId: interrupt?.approvalId ?? null,
        resumePayload,
        resumedAtMs,
      };
      tx.prepare(
        `INSERT OR REPLACE INTO run_writes
          (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        threadId,
        checkpointNs,
        checkpointId,
        taskId,
        CHECKPOINT_CHANNELS.RESUME,
        String(CHECKPOINT_CHANNELS.RESUME),
        JSON.stringify(resumeValue),
        resumedAtMs,
      );
      // RESUME supersedes the pending INTERRUPT in the same atomic step.
      tx.prepare(
        `DELETE FROM run_writes
         WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND task_id = ? AND channel = ?`,
      ).run(threadId, checkpointNs, checkpointId, taskId, String(CHECKPOINT_CHANNELS.INTERRUPT));

      return { interrupt, resumeValue, step: cp.step };
    });

    return {
      threadId,
      checkpointNs,
      checkpointId,
      taskId,
      checkpointStep: outcome.step,
      interruptId: outcome.resumeValue.interruptId,
      prompt: outcome.resumeValue.prompt,
      questions: outcome.resumeValue.questions,
      approvalId: outcome.resumeValue.approvalId,
      resumeId,
      resumePayload,
      resumedAtMs,
      channel: CHECKPOINT_CHANNELS.RESUME,
      interrupt: outcome.interrupt,
      resumeWrite: outcome.resumeValue,
    };
  }

  /**
   * Returns the pending INTERRUPT of the thread's latest checkpoint (with pending: true),
   * or null when the thread is not suspended. A RESUME written after the INTERRUPT supersedes it;
   * a newer INTERRUPT re-suspends the thread.
   */
  function getPendingInterrupt(threadId, checkpointNs = "") {
    requireNonEmptyString(threadId, "threadId");
    if (typeof checkpointNs !== "string") {
      throw new W9Error("INVALID_ARGUMENT", "checkpointNs must be a string", 400);
    }
    const latest = getLatestCheckpoint(threadId, checkpointNs);
    if (!latest) return null;
    const rows = db
      .prepare(
        `SELECT rowid AS _rowid, * FROM run_writes
         WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND channel IN (?, ?)
         ORDER BY task_id ASC, idx ASC, rowid ASC`,
      )
      .all(
        threadId,
        checkpointNs,
        latest.checkpointId,
        String(CHECKPOINT_CHANNELS.INTERRUPT),
        String(CHECKPOINT_CHANNELS.RESUME),
      );
    const byTask = new Map();
    for (const row of rows) {
      let entry = byTask.get(row.task_id);
      if (!entry) {
        entry = { interrupt: null, resume: null };
        byTask.set(row.task_id, entry);
      }
      if (row.channel === String(CHECKPOINT_CHANNELS.INTERRUPT)) {
        if (!entry.interrupt || isRowNewer(row, entry.interrupt)) entry.interrupt = row;
      } else if (!entry.resume || isRowNewer(row, entry.resume)) {
        entry.resume = row;
      }
    }
    let best = null;
    for (const [taskId, entry] of byTask) {
      if (!entry.interrupt) continue;
      if (entry.resume && isRowNewer(entry.resume, entry.interrupt)) continue;
      if (!best || isRowNewer(entry.interrupt, best.row)) best = { row: entry.interrupt, taskId };
    }
    if (!best) return null;
    const w = rowToWrite(best.row);
    const v = w.value && typeof w.value === "object" ? w.value : {};
    return {
      pending: true,
      threadId,
      checkpointNs,
      checkpointId: latest.checkpointId,
      checkpointStep: latest.step,
      taskId: best.taskId,
      interruptId: v.interruptId ?? null,
      prompt: v.prompt ?? null,
      questions: Array.isArray(v.questions) ? v.questions : [],
      approvalId: v.approvalId ?? null,
      value: v,
      createdAtMs: w.createdAtMs,
    };
  }

  return {
    saveCheckpoint,
    getCheckpoint,
    getLatestCheckpoint,
    listCheckpoints,
    putWrites,
    getWrites,
    interruptRun,
    resumeRun,
    getPendingInterrupt,
  };
}

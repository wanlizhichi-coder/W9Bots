/**
 * W9Bots v3 Phase 2 — Bi-Temporal Memory Ledger, Worker Proposals, Idle Dream
 * Consolidation, Managed Markdown Projection & CJK-Budgeted Prompt Context.
 *
 * Zero external dependencies (Node.js v26 built-ins + shared contracts/db).
 * Clean-room implementation; only reuses the table layout from `db.mjs` and pure
 * helpers from `contracts.mjs`.
 *
 * Concepts:
 *  - Bi-temporal facts (Graphiti-style): `valid_at` / `invalid_at` describe event
 *    time; `expired_at` describes transaction (ingestion) time. Superseded facts
 *    are soft-invalidated and NEVER physically deleted, so `queryFactsAsOf` can
 *    reconstruct historical truth.
 *  - Hot path writes no LLM: `rememberFact` is deterministic, scrubs secrets and
 *    appends evidence for duplicates.
 *  - Worker branch isolation: `submitProposal` only writes `memory_proposals`;
 *    main memory is only mutated by an explicit `decideProposal` or Dream run.
 *  - Dream consolidation: per-bot single-flight lock, all-or-nothing validation /
 *    application inside one `BEGIN IMMEDIATE` transaction.
 *  - `MEMORY.md` / `TEAM.md`: managed block between
 *    `<!-- W9:MEMORY:BEGIN ... -->` / `<!-- W9:MEMORY:END -->` is replaced
 *    atomically (temp file + rename); anything outside the block is preserved
 *    byte-for-byte.
 *  - Prompt context assembler: fixed prefix order
 *    fixedBlocks -> coreMemoryMd -> teamFacts -> privateFacts -> workerDigests;
 *    facts / worker digests degrade losslessly full -> compact_summary ->
 *    title_and_ref -> drop (whole-field rewrites only, never mid-sentence CJK
 *    truncation); `recall_log` suppresses recently injected and unchanged facts.
 */

import fs from "node:fs";
import path from "node:path";
import {
  scrubSecrets,
  looksLikeCredential,
  canonicalJson,
  sha256Hex,
  randomId,
  nowIso,
  estimateTokens,
  W9Error,
} from "./contracts.mjs";

export const GLOBAL_READONLY_NAMESPACE = "global_readonly";
export const TEAM_NAMESPACE_DEFAULT = "team:w9";

export const MEMORY_VISIBILITY = Object.freeze({
  PRIVATE: "private",
  TEAM: "team",
  GLOBAL_READONLY: "global_readonly",
});

export const FACT_STATUS = Object.freeze({
  ACTIVE: "active",
  SUPERSEDED: "superseded",
  EXPIRED: "expired",
  PENDING: "pending",
});

export const PROPOSAL_STATUS = Object.freeze({
  PENDING: "pending",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
  MERGED: "merged",
});

export const DREAM_TRIGGERS = Object.freeze(["idle", "turns", "compaction", "nightly", "manual"]);
export const DEGRADATION_LEVELS = Object.freeze(["full", "compact_summary", "title_and_ref", "drop"]);

export const DEFAULT_DREAM_TURNS = 12;
export const DEFAULT_DREAM_IDLE_MS = 15 * 60 * 1000;
export const DEFAULT_RECALL_COOLDOWN_TURNS = 3;
export const RECENCY_HALF_LIFE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const MANAGED_MARKER_KINDS = Object.freeze({ MEMORY: "MEMORY", TEAM: "TEAM" });

export const SECTION_HEADERS = Object.freeze({
  teamMemory: "## Team Memory",
  privateMemory: "## Private Memory",
  workerDigests: "## Worker Digests",
});

export const MEMORY_ERROR_CODES = Object.freeze({
  INVALID_INPUT: "MEMORY_INVALID_INPUT",
  SECRET_REJECTED: "MEMORY_SECRET_REJECTED",
  READONLY_NAMESPACE: "MEMORY_READONLY_NAMESPACE",
  PROPOSAL_NOT_FOUND: "MEMORY_PROPOSAL_NOT_FOUND",
  PROPOSAL_ALREADY_DECIDED: "MEMORY_PROPOSAL_ALREADY_DECIDED",
  DREAM_INVALID_OUTPUT: "DREAM_INVALID_OUTPUT",
  DREAM_INVALID_TRIGGER: "DREAM_INVALID_TRIGGER",
  MANAGED_BLOCK_MALFORMED: "MEMORY_MANAGED_BLOCK_MALFORMED",
});

/** Per-bot single-flight lock for Dream consolidation (module-wide). */
const inFlightDreams = new Set();

// ---------------------------------------------------------------------------
// Errors & small validation helpers
// ---------------------------------------------------------------------------

function invalid(message, details) {
  return new W9Error(MEMORY_ERROR_CODES.INVALID_INPUT, message, 400, details);
}

function readonlyError(ns) {
  return new W9Error(
    MEMORY_ERROR_CODES.READONLY_NAMESPACE,
    `Namespace "${ns}" is read-only; memory writes are rejected`,
    403,
  );
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isReadonlyNamespace(ns) {
  return (
    ns === GLOBAL_READONLY_NAMESPACE ||
    ns.startsWith(`${GLOBAL_READONLY_NAMESPACE}:`) ||
    ns.startsWith(`${GLOBAL_READONLY_NAMESPACE}/`)
  );
}

function assertWritableNamespace(namespace, visibility) {
  if (typeof namespace !== "string" || !namespace.trim()) throw invalid("namespace must be a non-empty string");
  const ns = namespace.trim();
  if (isReadonlyNamespace(ns)) throw readonlyError(ns);
  if (visibility != null) {
    if (!Object.values(MEMORY_VISIBILITY).includes(visibility)) {
      throw invalid(`visibility must be one of: ${Object.values(MEMORY_VISIBILITY).join(", ")}`);
    }
    if (visibility === MEMORY_VISIBILITY.GLOBAL_READONLY) throw readonlyError(ns);
  }
  return ns;
}

function normalizeIso(value, label) {
  let d;
  if (value instanceof Date) d = value;
  else if (typeof value === "number") d = new Date(value);
  else if (typeof value === "string" && value.trim()) d = new Date(value);
  else throw invalid(`${label} must be a valid ISO timestamp`);
  if (!Number.isFinite(d.getTime())) throw invalid(`${label} is not a valid timestamp: ${String(value)}`);
  return d.toISOString();
}

function normalizeConfidence(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw invalid("confidence must be a finite number");
  return Math.max(0, Math.min(1, n));
}

function normalizeLimit(value, fallback, max = 1000) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw invalid("limit must be a finite number");
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

function firstNonEmptyString(list) {
  for (const v of list) {
    if (typeof v === "string" && v.trim()) return v.trim().replace(/\s+/g, " ");
  }
  return "";
}

// ---------------------------------------------------------------------------
// Secret scrubbing / rejection
// ---------------------------------------------------------------------------

/**
 * Extra detectors for credential material that `scrubSecrets()` did not fully
 * neutralize (quoted key/value pairs, unclosed private key headers, short
 * Bearer tokens, Stripe-like / Telegram-like tokens, etc.).
 * Never matches contract scrub placeholders such as `[REDACTED]`.
 */
const EXTRA_UNSCRUBBED_SECRET_PATTERNS = [
  /(?:password|passwd|pwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|token)\s*[=:]\s*["'`]?(?!\[REDACTED(?:[_A-Z]*)?\])[^\s"'`,;]{6,}/i,
  /\bBearer\s+(?!\[REDACTED_TOKEN\])[A-Za-z0-9._~+/-]{12,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/,
];

function containsUnscrubbedSecret(text) {
  const s = String(text ?? "");
  if (!s) return false;
  if (looksLikeCredential(s)) return true;
  for (const re of EXTRA_UNSCRUBBED_SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  return false;
}

function assertNoUnscrubbedSecret(entries) {
  for (const [label, text] of entries) {
    if (containsUnscrubbedSecret(text)) {
      throw new W9Error(
        MEMORY_ERROR_CODES.SECRET_REJECTED,
        `Refusing to persist memory: unscrubbed credential detected in ${label}`,
        422,
        { field: label },
      );
    }
  }
}

function scrubOptString(value) {
  if (value === undefined || value === null) return null;
  const s = scrubSecrets(String(value)).trim();
  return s.length ? s : null;
}

/** Scrub + validate a fact-shaped record (subject/predicate/value/factText). */
function normalizeFactRecord(input, defaultConfidence) {
  const subject0 = String(input.subject ?? "").trim();
  const predicate0 = String(input.predicate ?? "").trim();
  const value0 = input.value === undefined || input.value === null ? "" : String(input.value).trim();
  if (!subject0) throw invalid("subject must be a non-empty string");
  if (!predicate0) throw invalid("predicate must be a non-empty string");
  if (!value0) throw invalid("value must be a non-empty string");
  const fact0 = String(input.factText ?? "").trim() || `${subject0} ${predicate0}: ${value0}`;
  const subject = scrubSecrets(subject0);
  const predicate = scrubSecrets(predicate0);
  const value = scrubSecrets(value0);
  const factText = scrubSecrets(fact0);
  const sourceRef = scrubOptString(input.sourceRef);
  assertNoUnscrubbedSecret([
    ["subject", subject],
    ["predicate", predicate],
    ["value", value],
    ["factText", factText],
    ["sourceRef", sourceRef ?? ""],
  ]);
  return {
    subject,
    predicate,
    value,
    factText,
    sourceRef,
    confidence: normalizeConfidence(input.confidence, defaultConfidence),
  };
}

function factContentHash(subject, predicate, value) {
  return sha256Hex(canonicalJson({ subject, predicate, value }));
}

// ---------------------------------------------------------------------------
// Ledger primitives (run inside a write transaction)
// ---------------------------------------------------------------------------

function bumpMemoryRevision(db, botKey = null) {
  if (botKey) {
    db.prepare(
      `INSERT INTO bot_memory_cursors (bot_key, turns_since_dream, memory_revision)
       VALUES (?, 0, 1)
       ON CONFLICT(bot_key) DO UPDATE SET memory_revision = bot_memory_cursors.memory_revision + 1`,
    ).run(botKey);
    return currentRevision(db, botKey);
  }
  db.prepare("UPDATE bot_memory_cursors SET memory_revision = memory_revision + 1").run();
  return currentRevision(db, null);
}

function currentRevision(db, botKey = null) {
  if (botKey) {
    const r = db.prepare("SELECT memory_revision FROM bot_memory_cursors WHERE bot_key = ?").get(botKey);
    return r ? Number(r.memory_revision) : 0;
  }
  const r = db.prepare("SELECT MAX(memory_revision) AS rev FROM bot_memory_cursors").get();
  return r && r.rev != null ? Number(r.rev) : 0;
}

function appendEvidence(db, factId, sourceType, sourceRef, quote, eventAt, recordedAt) {
  const res = db
    .prepare(
      `INSERT OR IGNORE INTO memory_evidence (fact_id, source_type, source_ref, quote, event_at, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(factId, sourceType, sourceRef, quote, eventAt, recordedAt);
  return Number(res.changes) > 0;
}

function softInvalidateFact(db, factId, { invalidAt, expiredAt, status, supersededBy = null, updatedAt }) {
  const res = db
    .prepare(
      `UPDATE memory_facts
       SET invalid_at = ?, expired_at = ?, status = ?, superseded_by = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(invalidAt, expiredAt, status, supersededBy, updatedAt, factId);
  return Number(res.changes) > 0;
}

/**
 * Insert a fact or merge evidence for an identical active fact.
 * Never bumps `memory_revision` — callers decide based on `deduped`.
 */
function insertFactTx(db, p) {
  const nowStr = nowIso(p.nowMs);
  const contentHash = factContentHash(p.subject, p.predicate, p.value);
  const existing = db
    .prepare(
      "SELECT * FROM memory_facts WHERE namespace = ? AND content_hash = ? AND status = 'active' LIMIT 1",
    )
    .get(p.namespace, contentHash);
  if (existing) {
    const ref = p.sourceRef || `${p.sourceType}:${nowStr}`;
    const evidenceAppended = appendEvidence(db, existing.id, p.sourceType, ref, p.factText, p.validAt, nowStr);
    return { fact: existing, deduped: true, supersededIds: [], evidenceAppended };
  }

  const id = randomId("fact");
  const supersededIds = [];
  if (p.explicitSupersede) {
    const olds = db
      .prepare(
        `SELECT id FROM memory_facts
         WHERE namespace = ? AND subject = ? AND predicate = ? AND status = 'active' AND id <> ?
         ORDER BY valid_at ASC, id ASC`,
      )
      .all(p.namespace, p.subject, p.predicate, id);
    for (const o of olds) {
      // Graphiti bi-temporal rule: old truth ends exactly when new truth begins.
      if (
        softInvalidateFact(db, o.id, {
          invalidAt: p.validAt,
          expiredAt: nowStr,
          status: FACT_STATUS.SUPERSEDED,
          supersededBy: id,
          updatedAt: nowStr,
        })
      ) {
        supersededIds.push(o.id);
      }
    }
  }

  db.prepare(
    `INSERT INTO memory_facts
      (id, namespace, visibility, subject, predicate, value, fact_text, valid_at, invalid_at, expired_at,
       created_at, updated_at, source_type, source_ref, confidence, strength, superseded_by, status, content_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, 'active', ?)`,
  ).run(
    id,
    p.namespace,
    p.visibility,
    p.subject,
    p.predicate,
    p.value,
    p.factText,
    p.validAt,
    nowStr,
    nowStr,
    p.sourceType,
    p.sourceRef,
    p.confidence,
    Number.isFinite(p.strength) ? p.strength : 1.0,
    contentHash,
  );
  const ref = p.sourceRef || `${p.sourceType}:${nowStr}`;
  appendEvidence(db, id, p.sourceType, ref, p.factText, p.validAt, nowStr);
  const fact = db.prepare("SELECT * FROM memory_facts WHERE id = ?").get(id);
  return { fact, deduped: false, supersededIds, evidenceAppended: true };
}

// ---------------------------------------------------------------------------
// Query scoring
// ---------------------------------------------------------------------------

function tokenizeQuery(q) {
  const s = String(q ?? "").trim().toLowerCase();
  if (!s) return [];
  const terms = new Set();
  const tokens = s.split(/[\s,，。.;；:：!?！？、|/\\()（）[\]【】"'“”‘’]+/).filter(Boolean);
  for (const t of tokens) {
    if (!t) continue;
    terms.add(t);
    if (t.length >= 3) {
      for (let i = 0; i < t.length - 1; i++) {
        const bigram = t.slice(i, i + 2);
        if (bigram.length === 2) terms.add(bigram);
      }
    }
  }
  return [...terms];
}

function scoreFactRow(row, nowMs, qLower, qTerms) {
  const updatedMs = Date.parse(row.updated_at || row.valid_at || row.created_at || "");
  const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
  const recency = Math.max(0.05, Math.pow(0.5, ageMs / RECENCY_HALF_LIFE_MS));
  let weight = 1;
  if (qLower) {
    const haystack = `${row.subject} ${row.predicate} ${row.value} ${row.fact_text}`.toLowerCase();
    let matchScore = 0;
    if (qTerms.length > 0) {
      let hit = 0;
      for (const t of qTerms) if (haystack.includes(t)) hit++;
      matchScore = hit / qTerms.length;
    }
    if (haystack.includes(qLower)) matchScore = 1;
    weight = 1 + 1.5 * matchScore;
  }
  const confidence = Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : 0;
  const strength = Number.isFinite(Number(row.strength)) ? Number(row.strength) : 1;
  return confidence * strength * recency * weight;
}

// ---------------------------------------------------------------------------
// Fact ledger engine
// ---------------------------------------------------------------------------

export function createMemoryEngine({ store, now = () => Date.now() } = {}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw invalid("createMemoryEngine requires a store from openV3Database()");
  }
  if (typeof now !== "function") throw invalid("now must be a function returning epoch milliseconds");

  /** In-process last-activity timestamps per bot (idle detection for Dream). */
  const lastActivityAt = new Map();

  // ----- 1. Hot-path fact write (no LLM) ------------------------------------

  function rememberFact(input = {}) {
    if (!isPlainObject(input)) throw invalid("rememberFact expects an object");
    const ns = assertWritableNamespace(input.namespace, input.visibility ?? undefined);
    const visibility = ns.startsWith("team:")
      ? MEMORY_VISIBILITY.TEAM
      : input.visibility ?? MEMORY_VISIBILITY.PRIVATE;
    const record = normalizeFactRecord(input, 0.85);
    const nowMs = now();
    const nowStr = nowIso(nowMs);
    const validAt = input.validAt === undefined || input.validAt === null ? nowStr : normalizeIso(input.validAt, "validAt");
    const sourceType = scrubOptString(input.sourceType ?? "remember_tool") ?? "remember_tool";
    const explicitSupersede = input.explicitSupersede === true;
    const botKey = input.botKey ?? null;

    return store.withWriteTx((db) => {
      const res = insertFactTx(db, {
        namespace: ns,
        visibility,
        subject: record.subject,
        predicate: record.predicate,
        value: record.value,
        factText: record.factText,
        sourceType,
        sourceRef: record.sourceRef,
        confidence: record.confidence,
        validAt,
        nowMs,
        explicitSupersede,
      });
      const memoryRevision = res.deduped ? currentRevision(db, botKey) : bumpMemoryRevision(db, botKey);
      return {
        id: res.fact.id,
        fact: res.fact,
        deduped: res.deduped,
        supersededIds: res.supersededIds,
        evidenceAppended: res.evidenceAppended,
        memoryRevision,
      };
    });
  }

  // ----- 2. Queries ---------------------------------------------------------

  function queryActiveFacts({ namespace, includeTeamNamespace = null, query = "", limit = 30, prefilterLimit = 0 } = {}) {
    if (typeof namespace !== "string" || !namespace.trim()) throw invalid("namespace must be a non-empty string");
    const ns = namespace.trim();
    const lim = normalizeLimit(limit, 30, 1000);
    const prefilter = Number.isFinite(Number(prefilterLimit)) && Number(prefilterLimit) > 0
      ? normalizeLimit(prefilterLimit, 120, 1000)
      : 0;
    const teamNs = typeof includeTeamNamespace === "string" && includeTeamNamespace.trim() ? includeTeamNamespace.trim() : null;
    const activeFilter = "status = 'active' AND invalid_at IS NULL AND expired_at IS NULL";
    const capSql = prefilter ? ` ORDER BY updated_at DESC, id DESC LIMIT ${prefilter}` : "";
    let rows;
    if (teamNs && teamNs !== ns) {
      rows = store.db
        .prepare(
          `SELECT * FROM memory_facts
           WHERE (namespace = ? AND ${activeFilter})
              OR (namespace = ? AND visibility = 'team' AND ${activeFilter})${capSql}`,
        )
        .all(ns, teamNs);
    } else {
      rows = store.db
        .prepare(`SELECT * FROM memory_facts WHERE namespace = ? AND ${activeFilter}${capSql}`)
        .all(ns);
    }
    const nowMs = now();
    const qLower = String(query ?? "").trim().toLowerCase();
    const qTerms = tokenizeQuery(qLower);
    const scored = rows.map((row) => ({ ...row, score: scoreFactRow(row, nowMs, qLower, qTerms) }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ua = a.updated_at || "";
      const ub = b.updated_at || "";
      if (ua !== ub) return ua < ub ? 1 : -1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return scored.slice(0, lim);
  }

  function queryFactsAsOf({ namespace, atIso } = {}) {
    if (typeof namespace !== "string" || !namespace.trim()) throw invalid("namespace must be a non-empty string");
    const at = normalizeIso(atIso, "atIso");
    return store.db
      .prepare(
        `SELECT * FROM memory_facts
         WHERE namespace = ?
           AND valid_at <= ?
           AND (invalid_at IS NULL OR invalid_at > ?)
         ORDER BY valid_at DESC, id ASC`,
      )
      .all(namespace.trim(), at, at);
  }

  // ----- 3. Worker proposals (isolated from main memory) --------------------

  function submitProposal(input = {}) {
    if (!isPlainObject(input)) throw invalid("submitProposal expects an object");
    const ns = assertWritableNamespace(input.namespace, undefined);
    const id = randomId("prop");
    const factText0 = String(input.factText ?? "").trim();
    if (!factText0) throw invalid("factText must be a non-empty string");
    const subject = scrubSecrets(String(input.subject ?? "").trim());
    const predicate = scrubSecrets(String(input.predicate ?? "").trim());
    const value = scrubSecrets(input.value === undefined || input.value === null ? "" : String(input.value).trim());
    const factText = scrubSecrets(factText0);
    const branchId = input.branchId == null ? null : scrubSecrets(String(input.branchId).trim()) || null;
    const sourceRefRaw = input.sourceRef === undefined || input.sourceRef === null ? `proposal:${id}` : scrubOptString(input.sourceRef) ?? `proposal:${id}`;
    assertNoUnscrubbedSecret([
      ["subject", subject],
      ["predicate", predicate],
      ["value", value],
      ["factText", factText],
      ["sourceRef", sourceRefRaw],
      ["branchId", branchId ?? ""],
    ]);
    const confidence = normalizeConfidence(input.confidence, 0.75);
    const nowStr = nowIso(now());
    return store.withWriteTx((db) => {
      db.prepare(
        `INSERT INTO memory_proposals
          (id, namespace, branch_id, subject, predicate, value, fact_text, source_ref, confidence, status, created_at, decided_at, decision_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
      ).run(id, ns, branchId, subject, predicate, value, factText, sourceRefRaw, confidence, nowStr);
      const proposal = db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(id);
      return { id, status: PROPOSAL_STATUS.PENDING, proposal };
    });
  }

  function decideProposal(proposalId, opts = {}) {
    if (typeof proposalId !== "string" || !proposalId.trim()) throw invalid("proposalId must be a non-empty string");
    const { accept, reason = "", reviewer = "dream", promoteToTeam = false, teamNamespace = TEAM_NAMESPACE_DEFAULT, botKey = null } = isPlainObject(opts) ? opts : {};
    const pid = proposalId.trim();
    const nowMs = now();
    const nowStr = nowIso(nowMs);
    const scrubbedReason = scrubSecrets(String(reason ?? "")).trim();
    return store.withWriteTx((db) => {
      const row = db.prepare("SELECT * FROM memory_proposals WHERE id = ?").get(pid);
      if (!row) throw new W9Error(MEMORY_ERROR_CODES.PROPOSAL_NOT_FOUND, `Proposal "${pid}" not found`, 404);
      if (row.status !== PROPOSAL_STATUS.PENDING) {
        throw new W9Error(
          MEMORY_ERROR_CODES.PROPOSAL_ALREADY_DECIDED,
          `Proposal "${pid}" was already decided (${row.status})`,
          409,
        );
      }
      if (!accept) {
        db.prepare(
          "UPDATE memory_proposals SET status = 'rejected', decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'",
        ).run(nowStr, scrubbedReason.length ? scrubbedReason : null, pid);
        return {
          id: pid,
          proposalId: pid,
          status: PROPOSAL_STATUS.REJECTED,
          reason: scrubbedReason,
          reviewer,
          accepted: false,
        };
      }

      const targetNs = promoteToTeam ? assertWritableNamespace(teamNamespace, undefined) : assertWritableNamespace(row.namespace, undefined);
      const visibility = targetNs.startsWith("team:") ? MEMORY_VISIBILITY.TEAM : MEMORY_VISIBILITY.PRIVATE;
      const record = normalizeFactRecord(
        {
          subject: (row.subject ?? "").trim() || "general",
          predicate: (row.predicate ?? "").trim() || "note",
          value: (row.value ?? "").trim() || row.fact_text,
          factText: row.fact_text,
          sourceRef: row.source_ref,
          confidence: row.confidence,
        },
        0.75,
      );
      const res = insertFactTx(db, {
        namespace: targetNs,
        visibility,
        subject: record.subject,
        predicate: record.predicate,
        value: record.value,
        factText: record.factText,
        sourceType: "proposal_accept",
        sourceRef: record.sourceRef,
        confidence: record.confidence,
        validAt: nowStr,
        nowMs,
        explicitSupersede: true,
      });
      db.prepare(
        "UPDATE memory_proposals SET status = 'accepted', decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'",
      ).run(nowStr, scrubbedReason.length ? scrubbedReason : null, pid);
      const memoryRevision = bumpMemoryRevision(db, botKey);
      return {
        id: pid,
        proposalId: pid,
        status: PROPOSAL_STATUS.ACCEPTED,
        accepted: true,
        factId: res.fact.id,
        fact: res.fact,
        deduped: res.deduped,
        supersededIds: res.supersededIds,
        namespace: targetNs,
        promotedToTeam: Boolean(promoteToTeam),
        reviewer,
        reason: scrubbedReason,
        memoryRevision,
      };
    });
  }

  function listProposals({ namespace, status = null, limit = 100 } = {}) {
    if (typeof namespace !== "string" || !namespace.trim()) throw invalid("namespace must be a non-empty string");
    const lim = normalizeLimit(limit, 100, 500);
    if (status != null) {
      if (!Object.values(PROPOSAL_STATUS).includes(status)) throw invalid("status is invalid");
      return store.db
        .prepare("SELECT * FROM memory_proposals WHERE namespace = ? AND status = ? ORDER BY created_at ASC, id ASC LIMIT ?")
        .all(namespace.trim(), status, lim);
    }
    return store.db
      .prepare("SELECT * FROM memory_proposals WHERE namespace = ? ORDER BY created_at ASC, id ASC LIMIT ?")
      .all(namespace.trim(), lim);
  }

  function listPendingProposals(namespace, limit = 200) {
    return listProposals({ namespace, status: PROPOSAL_STATUS.PENDING, limit });
  }

  // ----- 4. Dream state machine ---------------------------------------------

  function getCursor(botKey) {
    if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
    const row = store.db.prepare("SELECT * FROM bot_memory_cursors WHERE bot_key = ?").get(botKey.trim());
    if (row) return { ...row };
    return {
      bot_key: botKey.trim(),
      last_compacted_message_id: null,
      turns_since_dream: 0,
      last_dream_at: null,
      memory_revision: 0,
    };
  }

  function getMemoryRevision(botKey) {
    if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
    return currentRevision(store.db, botKey.trim());
  }

  function evaluateDreamTrigger(botKey, opts = {}) {
    if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
    const key = botKey.trim();
    const namespace = typeof opts.namespace === "string" && opts.namespace.trim() ? opts.namespace.trim() : null;
    const compacted = opts.compacted === true;
    const curMs = opts.nowMs != null && Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : now();
    const db = store.db;
    const row = db.prepare("SELECT * FROM bot_memory_cursors WHERE bot_key = ?").get(key);
    const turns = row ? Number(row.turns_since_dream) : 0;
    const pending = namespace
      ? Number(
          db.prepare("SELECT COUNT(*) AS c FROM memory_proposals WHERE namespace = ? AND status = 'pending'").get(namespace).c,
        )
      : Number(db.prepare("SELECT COUNT(*) AS c FROM memory_proposals WHERE status = 'pending'").get().c);
    const prevActivity = lastActivityAt.has(key)
      ? lastActivityAt.get(key)
      : row?.last_dream_at
        ? Date.parse(row.last_dream_at)
        : null;
    const idleMs = prevActivity != null && Number.isFinite(prevActivity) ? Math.max(0, curMs - prevActivity) : 0;
    const hasUnconsolidated = turns > 0;
    const reasons = [];
    if (compacted) reasons.push("compaction");
    if (turns >= DEFAULT_DREAM_TURNS) reasons.push("turns");
    if (idleMs >= DEFAULT_DREAM_IDLE_MS && (hasUnconsolidated || pending > 0)) reasons.push("idle");
    return {
      botKey: key,
      turnsSinceDream: turns,
      pendingProposals: pending,
      idleMs,
      hasUnconsolidated,
      memoryRevision: currentRevision(db, key),
      lastCompactedMessageId: row?.last_compacted_message_id ?? null,
      lastDreamAt: row?.last_dream_at ?? null,
      shouldTriggerDream: reasons.length > 0,
      trigger: reasons[0] ?? null,
      reasons,
    };
  }

  function recordTurnEnded(botKey, opts = {}) {
    if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
    const key = botKey.trim();
    const { lastMessageId = null, compacted = false, namespace = null } = isPlainObject(opts) ? opts : {};
    const nowMs = now();
    store.withWriteTx((db) => {
      db.prepare(
        `INSERT INTO bot_memory_cursors (bot_key, last_compacted_message_id, turns_since_dream, last_dream_at, memory_revision)
         VALUES (?, NULL, 1, NULL, 0)
         ON CONFLICT(bot_key) DO UPDATE SET turns_since_dream = bot_memory_cursors.turns_since_dream + 1`,
      ).run(key);
    });
    // Idle is measured against activity BEFORE this turn ended, so a long gap
    // between turns (or a timer call to evaluateDreamTrigger) surfaces `idle`.
    const evaluation = evaluateDreamTrigger(key, { namespace, compacted, nowMs });
    lastActivityAt.set(key, nowMs);
    return {
      ...evaluation,
      lastMessageId,
      compacted: Boolean(compacted),
    };
  }

  // ----- 5. Dream consolidation ---------------------------------------------

  function resolveCursorTo(cursorTo, messages, cursorFrom) {
    if (typeof cursorTo === "string" && cursorTo.trim()) return cursorTo.trim();
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (isPlainObject(m)) {
        const id = m.id ?? m.message_id ?? m.messageId;
        if (typeof id === "string" && id.trim()) return id.trim();
      }
    }
    return cursorFrom ?? null;
  }

  function applyDreamOutputTx(db, ctx) {
    const {
      botKey,
      namespace,
      teamNamespace,
      trigger,
      startedAt,
      nowMs,
      cursorFrom,
      cursorTo,
      output,
      model,
      tokensUsed,
      messages,
      retracts: retractsOpt,
      proposalDecisions: proposalDecisionsOpt,
    } = ctx;
    const nowStr = nowIso(nowMs);
    const invalidOut = (msg) =>
      new W9Error(MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT, `Invalid dream consolidator output: ${msg}`, 422);

    if (!isPlainObject(output)) throw invalidOut("expected a plain object");
    const readArray = (name) => {
      const v = output[name];
      if (v === undefined || v === null) return [];
      if (!Array.isArray(v)) throw invalidOut(`"${name}" must be an array`);
      return v;
    };
    const addsRaw = readArray("adds");
    const supersedesRaw = readArray("supersedes");
    const mergesRaw = readArray("merges");
    const teamRaw = readArray("team_promotions");
    const rejectedRaw = readArray("rejected_proposals");
    const retractsRaw = Array.isArray(retractsOpt) && retractsOpt.length > 0 ? retractsOpt : readArray("retracts");
    const proposalDecisionsRaw =
      Array.isArray(proposalDecisionsOpt) && proposalDecisionsOpt.length > 0
        ? proposalDecisionsOpt
        : output.proposalDecisions !== undefined && output.proposalDecisions !== null
          ? readArray("proposalDecisions")
          : readArray("proposal_decisions");

    const normalizeDreamAdd = (item, label) => {
      if (!isPlainObject(item)) throw invalidOut(`${label} must be an object`);
      if (item.factText !== undefined && typeof item.factText !== "string") {
        throw invalidOut(`${label}.factText must be a string`);
      }
      if (item.fact_text !== undefined && typeof item.fact_text !== "string") {
        throw invalidOut(`${label}.fact_text must be a string`);
      }
      if (!isPlainObject(item.subject) && item.subject !== undefined && typeof item.subject !== "string") {
        throw invalidOut(`${label}.subject must be a string`);
      }
      const subject = typeof item.subject === "string" ? item.subject.trim() : "";
      const predicate = typeof item.predicate === "string" ? item.predicate.trim() : "";
      const rawVal = item.value;
      const value =
        typeof rawVal === "string" ? rawVal.trim() : typeof rawVal === "number" || typeof rawVal === "boolean" ? String(rawVal) : "";
      const factText = typeof item.factText === "string" ? item.factText.trim() : typeof item.fact_text === "string" ? item.fact_text.trim() : "";
      if (!subject) throw invalidOut(`${label}.subject must be a non-empty string`);
      if (!predicate) throw invalidOut(`${label}.predicate must be a non-empty string`);
      if (!value) throw invalidOut(`${label}.value must be a non-empty string`);
      try {
        return normalizeFactRecord(
          {
            subject,
            predicate,
            value,
            factText,
            sourceRef: item.sourceRef ?? item.source_ref ?? null,
            confidence: item.confidence,
          },
          0.8,
        );
      } catch (err) {
        if (err instanceof W9Error && err.code === MEMORY_ERROR_CODES.INVALID_INPUT) {
          throw invalidOut(`${label}: ${err.message}`);
        }
        throw err; // credential rejection keeps MEMORY_SECRET_REJECTED and still rolls back
      }
    };

    // ---- Pure shape validation (no writes yet) ----
    const adds = addsRaw.map((item, i) => normalizeDreamAdd(item, `adds[${i}]`));

    const supersedes = supersedesRaw.map((item, i) => {
      const label = `supersedes[${i}]`;
      if (!isPlainObject(item)) throw invalidOut(`${label} must be an object`);
      const oldRaw = item.old_id ?? item.oldId ?? item.supersedes_id ?? item.supersedesId;
      if (typeof oldRaw !== "string" || !oldRaw.trim()) throw invalidOut(`${label}.old_id must be a non-empty string`);
      const holder = [item.new, item.replacement, item.fact].find((v) => isPlainObject(v));
      const newSrc = holder ?? item;
      const newFact = normalizeDreamAdd(newSrc, `${label}.new`);
      return { oldId: oldRaw.trim(), newFact };
    });

    const merges = mergesRaw.map((item, i) => {
      const label = `merges[${i}]`;
      if (!isPlainObject(item)) throw invalidOut(`${label} must be an object`);
      const targetRaw =
        item.target_id ?? item.targetId ?? item.keep_id ?? item.keepId ?? item.into_id ?? item.intoId;
      if (typeof targetRaw !== "string" || !targetRaw.trim()) {
        throw invalidOut(`${label}.target_id must be a non-empty string`);
      }
      const sourceRaw =
        item.source_ids ?? item.sourceIds ?? item.merge_ids ?? item.mergeIds ?? item.from_ids ?? item.fromIds ?? item.remove_ids ?? item.removeIds;
      if (!Array.isArray(sourceRaw) || sourceRaw.length === 0) {
        throw invalidOut(`${label}.source_ids must be a non-empty array`);
      }
      const sourceIds = sourceRaw.map((s, j) => {
        if (typeof s !== "string" || !s.trim()) throw invalidOut(`${label}.source_ids[${j}] must be a non-empty string`);
        return s.trim();
      });
      if (new Set(sourceIds).size !== sourceIds.length) throw invalidOut(`${label}.source_ids contains duplicates`);
      const targetId = targetRaw.trim();
      if (sourceIds.includes(targetId)) throw invalidOut(`${label}.source_ids must not include target_id`);
      let factText = null;
      if (item.fact_text !== undefined || item.factText !== undefined) {
        const raw = item.fact_text ?? item.factText;
        if (typeof raw !== "string" || !raw.trim()) throw invalidOut(`${label}.fact_text must be a non-empty string`);
        factText = scrubSecrets(raw.trim());
        assertNoUnscrubbedSecret([[`${label}.fact_text`, factText]]);
      }
      let confidence = null;
      if (item.confidence !== undefined && item.confidence !== null) {
        try {
          confidence = normalizeConfidence(item.confidence, 0.8);
        } catch (err) {
          throw invalidOut(`${label}: ${err.message}`);
        }
      }
      return { targetId, sourceIds, factText, confidence };
    });

    const teamPromotions = teamRaw.map((item, i) => {
      const label = `team_promotions[${i}]`;
      if (!isPlainObject(item)) throw invalidOut(`${label} must be an object`);
      const factIdRaw = item.fact_id ?? item.factId ?? (typeof item.id === "string" ? item.id : undefined);
      if (typeof factIdRaw === "string" && factIdRaw.trim()) {
        return { kind: "existing", factId: factIdRaw.trim() };
      }
      return { kind: "new", newFact: normalizeDreamAdd(item, label) };
    });

    const rejectedIds = new Set();
    const rejected = rejectedRaw.map((item, i) => {
      const label = `rejected_proposals[${i}]`;
      let id;
      let reason = "rejected_by_dream";
      if (typeof item === "string") {
        id = item.trim();
      } else if (isPlainObject(item)) {
        const idRaw = item.id ?? item.proposal_id ?? item.proposalId;
        id = typeof idRaw === "string" ? idRaw.trim() : "";
        if (item.reason !== undefined && item.reason !== null) reason = scrubSecrets(String(item.reason)).trim() || reason;
      }
      if (!id) throw invalidOut(`${label} must be a proposal id or an object with id`);
      if (rejectedIds.has(id)) throw invalidOut(`${label} duplicates proposal id "${id}"`);
      rejectedIds.add(id);
      return { id, reason };
    });

    // retracts: [{ factId, reason }] — soft-invalidate active facts.
    const retractedIds = new Set();
    const retracts = retractsRaw.map((item, i) => {
      const label = `retracts[${i}]`;
      let factId;
      let reason = "retracted_by_dream";
      if (typeof item === "string") {
        factId = item.trim();
      } else if (isPlainObject(item)) {
        const idRaw = item.factId ?? item.fact_id ?? item.id;
        factId = typeof idRaw === "string" ? idRaw.trim() : "";
        if (item.reason !== undefined && item.reason !== null) reason = scrubSecrets(String(item.reason)).trim() || reason;
      }
      if (!factId) throw invalidOut(`${label} must be a factId or an object with factId`);
      if (retractedIds.has(factId)) throw invalidOut(`${label} duplicates fact id "${factId}"`);
      retractedIds.add(factId);
      return { factId, reason };
    });

    // proposalDecisions: [{ proposalId, decision: "accept" | "reject", reason }].
    const decidedIds = new Set();
    const proposalDecisions = proposalDecisionsRaw.map((item, i) => {
      const label = `proposalDecisions[${i}]`;
      if (!isPlainObject(item)) throw invalidOut(`${label} must be an object`);
      const idRaw = item.proposalId ?? item.proposal_id ?? item.id;
      const proposalId = typeof idRaw === "string" ? idRaw.trim() : "";
      if (!proposalId) throw invalidOut(`${label}.proposalId must be a non-empty string`);
      const decisionRaw = String(item.decision ?? "").trim().toLowerCase();
      const accept = ["accept", "accepted", "approve", "approved"].includes(decisionRaw);
      const reject = ["reject", "rejected", "deny", "denied"].includes(decisionRaw);
      if (!accept && !reject) throw invalidOut(`${label}.decision must be "accept" or "reject"`);
      if (decidedIds.has(proposalId)) throw invalidOut(`${label} duplicates proposal id "${proposalId}"`);
      decidedIds.add(proposalId);
      let reason = accept ? "accepted_by_dream" : "rejected_by_dream";
      if (item.reason !== undefined && item.reason !== null) reason = scrubSecrets(String(item.reason)).trim() || reason;
      return { proposalId, accept, reason };
    });

    // ---- Application (inside the caller's transaction) ----
    const activeRows = db
      .prepare("SELECT * FROM memory_facts WHERE namespace = ? AND status = 'active' AND invalid_at IS NULL AND expired_at IS NULL")
      .all(namespace);
    const activeMap = new Map(activeRows.map((r) => [r.id, r]));
    const nsVisibility = namespace.startsWith("team:") ? MEMORY_VISIBILITY.TEAM : MEMORY_VISIBILITY.PRIVATE;

    let addedCount = 0;
    let supersededCount = 0;
    let mergedCount = 0;
    let teamPromotedCount = 0;
    let rejectedCount = 0;
    let changed = false;

    // 1) supersedes: validate old_id against active facts, insert new, soft-invalidate old.
    for (let i = 0; i < supersedes.length; i++) {
      const s = supersedes[i];
      if (!activeMap.has(s.oldId)) {
        throw invalidOut(`supersedes[${i}].old_id "${s.oldId}" does not reference an active fact in namespace "${namespace}"`);
      }
      const res = insertFactTx(db, {
        namespace,
        visibility: nsVisibility,
        subject: s.newFact.subject,
        predicate: s.newFact.predicate,
        value: s.newFact.value,
        factText: s.newFact.factText,
        sourceType: "dream_supersede",
        sourceRef: s.newFact.sourceRef ?? `dream:supersede:${s.oldId}`,
        confidence: s.newFact.confidence,
        validAt: nowStr,
        nowMs,
        explicitSupersede: true,
      });
      if (res.deduped) {
        if (res.fact.id === s.oldId) continue; // identical replacement: no-op
        if (
          softInvalidateFact(db, s.oldId, {
            invalidAt: nowStr,
            expiredAt: nowStr,
            status: FACT_STATUS.SUPERSEDED,
            supersededBy: res.fact.id,
            updatedAt: nowStr,
          })
        ) {
          activeMap.delete(s.oldId);
          supersededCount++;
          changed = true;
        }
        continue;
      }
      activeMap.set(res.fact.id, res.fact);
      for (const sid of res.supersededIds) {
        activeMap.delete(sid);
        supersededCount++;
      }
      addedCount++;
      changed = true;
      if (activeMap.has(s.oldId)) {
        if (
          softInvalidateFact(db, s.oldId, {
            invalidAt: nowStr,
            expiredAt: nowStr,
            status: FACT_STATUS.SUPERSEDED,
            supersededBy: res.fact.id,
            updatedAt: nowStr,
          })
        ) {
          activeMap.delete(s.oldId);
          supersededCount++;
        }
      }
    }

    // 2) merges: fold evidence of duplicate facts into target, expire sources (never delete).
    for (let i = 0; i < merges.length; i++) {
      const m = merges[i];
      if (!activeMap.has(m.targetId)) {
        throw invalidOut(`merges[${i}].target_id "${m.targetId}" is not an active fact in namespace "${namespace}"`);
      }
      for (const sid of m.sourceIds) {
        if (!activeMap.has(sid)) {
          throw invalidOut(`merges[${i}].source_ids contains "${sid}" which is not an active fact in namespace "${namespace}"`);
        }
      }
      for (const sid of m.sourceIds) {
        db.prepare(
          `INSERT OR IGNORE INTO memory_evidence (fact_id, source_type, source_ref, quote, event_at, recorded_at)
           SELECT ?, source_type, source_ref, quote, event_at, recorded_at FROM memory_evidence WHERE fact_id = ?`,
        ).run(m.targetId, sid);
      }
      if (m.factText != null || m.confidence != null) {
        db.prepare(
          `UPDATE memory_facts
           SET fact_text = COALESCE(?, fact_text), confidence = COALESCE(?, confidence), updated_at = ?
           WHERE id = ?`,
        ).run(m.factText, m.confidence, nowStr, m.targetId);
      } else {
        db.prepare("UPDATE memory_facts SET updated_at = ? WHERE id = ?").run(nowStr, m.targetId);
      }
      for (const sid of m.sourceIds) {
        if (
          softInvalidateFact(db, sid, {
            invalidAt: nowStr,
            expiredAt: nowStr,
            status: FACT_STATUS.EXPIRED,
            supersededBy: m.targetId,
            updatedAt: nowStr,
          })
        ) {
          activeMap.delete(sid);
          mergedCount++;
          changed = true;
        }
      }
    }

    // 3) adds: append new facts (dedupe by active content hash inside insertFactTx).
    for (let i = 0; i < adds.length; i++) {
      const a = adds[i];
      const res = insertFactTx(db, {
        namespace,
        visibility: nsVisibility,
        subject: a.subject,
        predicate: a.predicate,
        value: a.value,
        factText: a.factText,
        sourceType: "dream_add",
        sourceRef: a.sourceRef ?? `dream:add:${startedAt}:${i}`,
        confidence: a.confidence,
        validAt: nowStr,
        nowMs,
        explicitSupersede: false,
      });
      if (!res.deduped) {
        addedCount++;
        changed = true;
        activeMap.set(res.fact.id, res.fact);
      }
    }

    // 4) team_promotions: copy/promote into shared team namespace with visibility 'team'.
    for (let i = 0; i < teamPromotions.length; i++) {
      const tp = teamPromotions[i];
      let payload;
      let sourceRef;
      if (tp.kind === "existing") {
        const src = activeMap.get(tp.factId);
        if (!src) {
          throw invalidOut(
            `team_promotions[${i}].fact_id "${tp.factId}" is not an active fact in namespace "${namespace}"`,
          );
        }
        payload = {
          subject: src.subject,
          predicate: src.predicate,
          value: src.value,
          factText: src.fact_text,
          confidence: src.confidence,
        };
        sourceRef = `promote:${tp.factId}`;
      } else {
        payload = tp.newFact;
        sourceRef = payload.sourceRef ?? `dream:team:${startedAt}:${i}`;
      }
      const res = insertFactTx(db, {
        namespace: teamNamespace,
        visibility: MEMORY_VISIBILITY.TEAM,
        subject: payload.subject,
        predicate: payload.predicate,
        value: payload.value,
        factText: payload.factText,
        sourceType: "dream_team_promotion",
        sourceRef,
        confidence: payload.confidence,
        validAt: nowStr,
        nowMs,
        explicitSupersede: true,
      });
      if (!res.deduped || res.supersededIds.length > 0) {
        teamPromotedCount++;
        changed = true;
      }
    }

    // 5) rejected_proposals: only pending proposals in this namespace may be rejected.
    if (rejected.length > 0) {
      const pendingRows = db
        .prepare("SELECT id FROM memory_proposals WHERE namespace = ? AND status = 'pending'")
        .all(namespace);
      const pendingSet = new Set(pendingRows.map((r) => r.id));
      for (let i = 0; i < rejected.length; i++) {
        const rj = rejected[i];
        if (!pendingSet.has(rj.id)) {
          throw invalidOut(
            `rejected_proposals[${i}] "${rj.id}" is not a pending proposal in namespace "${namespace}"`,
          );
        }
        const r = db
          .prepare(
            "UPDATE memory_proposals SET status = 'rejected', decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'",
          )
          .run(nowStr, rj.reason, rj.id);
        if (Number(r.changes) !== 1) throw invalidOut(`rejected_proposals[${i}] failed to reject "${rj.id}"`);
        pendingSet.delete(rj.id);
        rejectedCount++;
      }
    }

    // 6) retracts: soft-invalidate active facts (status='expired', bi-temporal end).
    let retractedCount = 0;
    const retractedFactIds = [];
    const retractAudit = [];
    for (let i = 0; i < retracts.length; i++) {
      const rt = retracts[i];
      if (!activeMap.has(rt.factId)) {
        throw invalidOut(`retracts[${i}].factId "${rt.factId}" does not reference an active fact in namespace "${namespace}"`);
      }
      const applied = softInvalidateFact(db, rt.factId, {
        invalidAt: nowStr,
        expiredAt: nowStr,
        status: FACT_STATUS.EXPIRED,
        supersededBy: null,
        updatedAt: nowStr,
      });
      if (applied) {
        activeMap.delete(rt.factId);
        retractedCount++;
        retractedFactIds.push(rt.factId);
        changed = true;
      }
      retractAudit.push({ factId: rt.factId, reason: rt.reason, applied });
    }

    // 7) proposalDecisions: accept (promote to fact) or reject pending proposals.
    let proposalsAccepted = 0;
    let proposalsRejected = 0;
    const proposalDecisionAudit = [];
    if (proposalDecisions.length > 0) {
      const pendingRows = db
        .prepare("SELECT * FROM memory_proposals WHERE namespace = ? AND status = 'pending'")
        .all(namespace);
      const pendingMap = new Map(pendingRows.map((r) => [r.id, r]));
      for (let i = 0; i < proposalDecisions.length; i++) {
        const pd = proposalDecisions[i];
        const row = pendingMap.get(pd.proposalId);
        if (!row) {
          throw invalidOut(
            `proposalDecisions[${i}].proposalId "${pd.proposalId}" is not a pending proposal in namespace "${namespace}"`,
          );
        }
        if (!pd.accept) {
          const r = db
            .prepare(
              "UPDATE memory_proposals SET status = 'rejected', decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'",
            )
            .run(nowStr, pd.reason, pd.proposalId);
          if (Number(r.changes) !== 1) throw invalidOut(`proposalDecisions[${i}] failed to reject "${pd.proposalId}"`);
          pendingMap.delete(pd.proposalId);
          proposalsRejected++;
          proposalDecisionAudit.push({ proposalId: pd.proposalId, decision: "reject", reason: pd.reason });
          continue;
        }
        const record = normalizeFactRecord(
          {
            subject: (row.subject ?? "").trim() || "general",
            predicate: (row.predicate ?? "").trim() || "note",
            value: (row.value ?? "").trim() || row.fact_text,
            factText: row.fact_text,
            sourceRef: row.source_ref,
            confidence: row.confidence,
          },
          0.75,
        );
        const res = insertFactTx(db, {
          namespace,
          visibility: nsVisibility,
          subject: record.subject,
          predicate: record.predicate,
          value: record.value,
          factText: record.factText,
          sourceType: "dream_proposal_accept",
          sourceRef: record.sourceRef ?? `dream:proposal:${pd.proposalId}`,
          confidence: record.confidence,
          validAt: nowStr,
          nowMs,
          explicitSupersede: true,
        });
        const r = db
          .prepare(
            "UPDATE memory_proposals SET status = 'accepted', decided_at = ?, decision_reason = ? WHERE id = ? AND status = 'pending'",
          )
          .run(nowStr, pd.reason, pd.proposalId);
        if (Number(r.changes) !== 1) throw invalidOut(`proposalDecisions[${i}] failed to accept "${pd.proposalId}"`);
        pendingMap.delete(pd.proposalId);
        proposalsAccepted++;
        changed = true;
        if (!res.deduped) {
          addedCount++;
          activeMap.set(res.fact.id, res.fact);
        }
        for (const sid of res.supersededIds) {
          activeMap.delete(sid);
          supersededCount++;
        }
        proposalDecisionAudit.push({
          proposalId: pd.proposalId,
          decision: "accept",
          reason: pd.reason,
          factId: res.fact.id,
          deduped: Boolean(res.deduped),
        });
      }
    }

    // ---- Audit row, cursor advance, revision bump ----
    const tokens =
      tokensUsed !== undefined && tokensUsed !== null && Number.isFinite(Number(tokensUsed)) && Number(tokensUsed) >= 0
        ? Math.trunc(Number(tokensUsed))
        : estimateTokens(JSON.stringify(messages ?? [])) + estimateTokens(JSON.stringify(output ?? {}));
    const runId = randomId("dream");
    // Keep the legacy `counts` shape byte-compatible when the new optional
    // arrays are absent (existing tests deep-equal it).
    const counts = {
      added: addedCount,
      superseded: supersededCount,
      merged: mergedCount,
      teamPromoted: teamPromotedCount,
      rejectedProposals: rejectedCount,
    };
    if (retracts.length > 0) counts.retracted = retractedCount;
    if (proposalDecisions.length > 0) {
      counts.proposalsAccepted = proposalsAccepted;
      counts.proposalsRejected = proposalsRejected;
    }
    const summaryPayload = {
      counts,
      ops: {
        adds: adds.length,
        supersedes: supersedes.length,
        merges: merges.length,
        team_promotions: teamPromotions.length,
        rejected_proposals: rejected.length,
        ...(retracts.length > 0 ? { retracts: retracts.length } : {}),
        ...(proposalDecisions.length > 0 ? { proposal_decisions: proposalDecisions.length } : {}),
      },
      ...(retractAudit.length > 0 ? { retracts: retractAudit } : {}),
      ...(proposalDecisionAudit.length > 0 ? { proposalDecisions: proposalDecisionAudit } : {}),
    };
    const summary = JSON.stringify(summaryPayload);
    db.prepare(
      `INSERT INTO memory_consolidation_runs
        (id, bot_key, trigger, started_at, finished_at, status, model, cursor_from, cursor_to,
         facts_added, facts_superseded, facts_merged, tokens_used, summary, error)
       VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).run(
      runId,
      botKey,
      trigger,
      startedAt,
      nowStr,
      model ?? null,
      cursorFrom,
      cursorTo,
      addedCount,
      supersededCount,
      mergedCount,
      tokens,
      summary,
    );
    db.prepare(
      `INSERT INTO bot_memory_cursors (bot_key, last_compacted_message_id, turns_since_dream, last_dream_at, memory_revision)
       VALUES (?, ?, 0, ?, 0)
       ON CONFLICT(bot_key) DO UPDATE SET
         last_compacted_message_id = excluded.last_compacted_message_id,
         turns_since_dream = 0,
         last_dream_at = excluded.last_dream_at`,
    ).run(botKey, cursorTo, nowStr);
    let memoryRevision = currentRevision(db, botKey);
    if (changed) memoryRevision = bumpMemoryRevision(db, botKey);
    const cursor = db.prepare("SELECT * FROM bot_memory_cursors WHERE bot_key = ?").get(botKey);
    return {
      skipped: false,
      runId,
      status: "completed",
      botKey,
      namespace,
      teamNamespace,
      trigger,
      startedAt,
      finishedAt: nowStr,
      cursorFrom,
      cursorTo,
      counts,
      factsAdded: addedCount,
      factsSuperseded: supersededCount,
      factsMerged: mergedCount,
      teamPromoted: teamPromotedCount,
      rejectedProposals: rejectedCount,
      factsRetracted: retractedCount,
      retractedFactIds,
      proposalsAccepted,
      proposalsRejected,
      tokensUsed: tokens,
      memoryRevision,
      cursor,
    };
  }

  async function runDreamConsolidation(opts = {}) {
    if (!isPlainObject(opts)) throw invalid("runDreamConsolidation expects an object");
    const {
      botKey,
      namespace,
      teamNamespace = TEAM_NAMESPACE_DEFAULT,
      trigger = "manual",
      messages = [],
      consolidatorFn,
      cursorTo = null,
      model = null,
      tokensUsed = null,
      retracts = undefined,
      proposalDecisions = undefined,
    } = opts;
    if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
    if (typeof consolidatorFn !== "function") throw invalid("consolidatorFn must be a function");
    if (!DREAM_TRIGGERS.includes(trigger)) {
      throw new W9Error(
        MEMORY_ERROR_CODES.DREAM_INVALID_TRIGGER,
        `trigger must be one of: ${DREAM_TRIGGERS.join(", ")}`,
        400,
      );
    }
    if (!Array.isArray(messages)) throw invalid("messages must be an array");
    const key = botKey.trim();
    const ns = assertWritableNamespace(namespace, undefined);
    const teamNs = assertWritableNamespace(teamNamespace, undefined);

    // Single-flight per bot: check-and-set happens synchronously before any await.
    if (inFlightDreams.has(key)) return { skipped: true, reason: "in_flight", botKey: key };
    inFlightDreams.add(key);

    const startedAt = nowIso(now());
    const cursorBefore = store.db.prepare("SELECT * FROM bot_memory_cursors WHERE bot_key = ?").get(key);
    const cursorFrom = cursorBefore?.last_compacted_message_id ?? null;
    const resolvedCursorTo = resolveCursorTo(cursorTo, messages, cursorFrom);

    try {
      const activeFacts = queryActiveFacts({
        namespace: ns,
        includeTeamNamespace: teamNs === ns ? null : teamNs,
        query: "",
        limit: 500,
      });
      const pendingProposals = listPendingProposals(ns, 200);
      const output = await consolidatorFn({ messages, activeFacts, pendingProposals });
      const nowMs = now();
      const result = store.withWriteTx((db) =>
        applyDreamOutputTx(db, {
          botKey: key,
          namespace: ns,
          teamNamespace: teamNs,
          trigger,
          startedAt,
          nowMs,
          cursorFrom,
          cursorTo: resolvedCursorTo,
          output,
          model,
          tokensUsed,
          messages,
          retracts,
          proposalDecisions,
        }),
      );
      lastActivityAt.set(key, nowMs);
      return result;
    } catch (err) {
      // Best-effort failure audit; never masks the original error, and never
      // touches facts / proposals / cursor (those rolled back above).
      try {
        store.withWriteTx((db) => {
          db.prepare(
            `INSERT INTO memory_consolidation_runs
              (id, bot_key, trigger, started_at, finished_at, status, model, cursor_from, cursor_to,
               facts_added, facts_superseded, facts_merged, tokens_used, summary, error)
             VALUES (?, ?, ?, ?, ?, 'failed', ?, ?, NULL, 0, 0, 0, 0, NULL, ?)`,
          ).run(
            randomId("dream"),
            key,
            trigger,
            startedAt,
            nowIso(now()),
            model ?? null,
            cursorFrom,
            String(err && err.message ? err.message : err).slice(0, 1000),
          );
        });
      } catch {
        /* swallow audit failure */
      }
      throw err;
    } finally {
      inFlightDreams.delete(key);
    }
  }

  // ----- 6/7. Bound projections & context assembly --------------------------

  function renderManagedMarkdownFileBound(opts = {}) {
    return renderManagedMarkdownFile({ ...opts, store, now });
  }

  function assembleBudgetedPromptContextBound(opts = {}) {
    return assembleBudgetedPromptContext({ ...opts, store, now });
  }

  function getFact(factId) {
    if (typeof factId !== "string" || !factId.trim()) throw invalid("factId must be a non-empty string");
    return store.db.prepare("SELECT * FROM memory_facts WHERE id = ?").get(factId.trim()) ?? null;
  }

  function getEvidence(factId) {
    if (typeof factId !== "string" || !factId.trim()) throw invalid("factId must be a non-empty string");
    return store.db.prepare("SELECT * FROM memory_evidence WHERE fact_id = ? ORDER BY recorded_at ASC, source_ref ASC").all(factId.trim());
  }

  return {
    store,
    now,
    rememberFact,
    queryActiveFacts,
    queryFactsAsOf,
    submitProposal,
    decideProposal,
    listProposals,
    listPendingProposals,
    getCursor,
    getMemoryRevision,
    evaluateDreamTrigger,
    recordTurnEnded,
    runDreamConsolidation,
    renderManagedMarkdownFile: renderManagedMarkdownFileBound,
    assembleBudgetedPromptContext: assembleBudgetedPromptContextBound,
    getFact,
    getEvidence,
  };
}

// ---------------------------------------------------------------------------
// Managed Markdown projection (MEMORY.md / TEAM.md)
// ---------------------------------------------------------------------------

function resolveMarkerKind(kind, namespace) {
  if (kind === MANAGED_MARKER_KINDS.MEMORY || kind === MANAGED_MARKER_KINDS.TEAM) return kind;
  return String(namespace ?? "").trim().startsWith("team:") ? MANAGED_MARKER_KINDS.TEAM : MANAGED_MARKER_KINDS.MEMORY;
}

function malformedBlockError(kind, detail) {
  return new W9Error(
    MEMORY_ERROR_CODES.MANAGED_BLOCK_MALFORMED,
    `Malformed W9:${kind} managed block: ${detail}`,
    409,
  );
}

/** Locate the managed block span in `content`. Throws if markers are unbalanced. */
function locateManagedBlock(content, kind) {
  const beginToken = `<!-- W9:${kind}:BEGIN`;
  const endToken = `<!-- W9:${kind}:END -->`;
  const beginIdx = content.indexOf(beginToken);
  const endIdx = content.indexOf(endToken);
  if (beginIdx === -1 && endIdx === -1) return { found: false };
  if (beginIdx === -1) throw malformedBlockError(kind, "END marker found without BEGIN marker");
  if (endIdx === -1) throw malformedBlockError(kind, "BEGIN marker found without END marker");
  if (endIdx < beginIdx) throw malformedBlockError(kind, "END marker appears before BEGIN marker");
  const beginClose = content.indexOf("-->", beginIdx);
  if (beginClose === -1 || beginClose > endIdx) throw malformedBlockError(kind, "BEGIN marker is not terminated");
  const nextBegin = content.indexOf(beginToken, endIdx + endToken.length);
  if (nextBegin !== -1) throw malformedBlockError(kind, "multiple managed blocks found");
  return { found: true, start: beginIdx, end: endIdx + endToken.length };
}

/**
 * Pure helper: replace the managed block in `existingContent` with `blockText`
 * while preserving every byte outside the block. If no managed block exists,
 * the block is appended and the existing content is left untouched.
 */
export function replaceManagedBlock(existingContent, blockText, kind = MANAGED_MARKER_KINDS.MEMORY) {
  const k = resolveMarkerKind(kind, "");
  const content = existingContent == null ? "" : String(existingContent);
  const block = String(blockText ?? "");
  const loc = locateManagedBlock(content, k);
  if (loc.found) return content.slice(0, loc.start) + block + content.slice(loc.end);
  if (!content) return `${block}\n`;
  const sep = content.endsWith("\n") ? "\n" : "\n\n";
  return `${content}${sep}${block}\n`;
}

function sanitizeForManagedLine(text) {
  return String(text ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .replace(/\s+/g, " ")
    .trim();
}

export function renderManagedMarkdownFile(opts = {}) {
  if (!isPlainObject(opts)) throw invalid("renderManagedMarkdownFile expects an object");
  const {
    filePath,
    namespace,
    revision = 0,
    maxLines = 150,
    maxItems = 40,
    facts = null,
    includeTeamNamespace = null,
    markerKind = null,
    title = null,
  } = opts;
  const engine = opts.engine ?? null;
  const store = opts.store ?? engine?.store ?? null;
  const nowFn = typeof opts.now === "function" ? opts.now : typeof engine?.now === "function" ? engine.now : () => Date.now();

  if (typeof filePath !== "string" || !filePath.trim()) throw invalid("filePath must be a non-empty string");
  if (typeof namespace !== "string" || !namespace.trim()) throw invalid("namespace must be a non-empty string");
  const ns = namespace.trim();
  const maxLinesInt = Math.trunc(Number(maxLines));
  if (!Number.isFinite(maxLinesInt) || maxLinesInt < 2) throw invalid("maxLines must be an integer >= 2");
  const maxItemsInt = Math.trunc(Number(maxItems));
  if (!Number.isFinite(maxItemsInt) || maxItemsInt < 0) throw invalid("maxItems must be an integer >= 0");
  const rev = Number.isFinite(Number(revision)) ? Math.max(0, Math.trunc(Number(revision))) : 0;
  const kind = resolveMarkerKind(markerKind, ns);

  let sourceFacts;
  if (Array.isArray(facts)) {
    sourceFacts = facts;
  } else if (store) {
    sourceFacts = createMemoryEngine({ store, now: nowFn }).queryActiveFacts({
      namespace: ns,
      includeTeamNamespace: includeTeamNamespace ?? null,
      query: "",
      limit: 1000,
    });
  } else {
    throw invalid("renderManagedMarkdownFile requires either `facts` or `store`");
  }

  const items = sourceFacts
    .filter((f) => isPlainObject(f) && (f.status == null || f.status === FACT_STATUS.ACTIVE))
    .map((f, idx) => {
      const factText = sanitizeForManagedLine(f.fact_text ?? f.factText ?? f.text ?? "");
      const sourceType = sanitizeForManagedLine(f.source_type ?? f.sourceType ?? "unknown") || "unknown";
      const sourceRefRaw = f.source_ref ?? f.sourceRef ?? null;
      const sourceRef = sourceRefRaw == null ? "" : sanitizeForManagedLine(sourceRefRaw);
      const confidenceNum = Number(f.confidence);
      const confidence = Number.isFinite(confidenceNum) ? confidenceNum : 0;
      const strengthNum = Number(f.strength);
      const strength = Number.isFinite(strengthNum) ? strengthNum : 1;
      const scoreNum = Number(f.score);
      const score = Number.isFinite(scoreNum) ? scoreNum : confidence * strength;
      const validAt = String(f.valid_at ?? f.validAt ?? f.created_at ?? f.createdAt ?? "");
      return { idx, factText, sourceType, sourceRef, confidence, score, validAt };
    })
    .filter((it) => it.factText.length > 0)
    // Sort by score (recency-weighted) desc, then by valid_at desc for recency.
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.validAt !== b.validAt) return a.validAt < b.validAt ? 1 : -1;
      return a.idx - b.idx;
    });

  const safeNs = ns.replace(/[^A-Za-z0-9:_./-]/g, "_");
  const beginMarker = `<!-- W9:${kind}:BEGIN namespace=${safeNs} revision=${rev} -->`;
  const endMarker = `<!-- W9:${kind}:END -->`;
  const headerText = title != null ? sanitizeForManagedLine(title) : kind === "TEAM" ? `# TEAM (${ns}) · rev ${rev}` : `# MEMORY (${ns}) · rev ${rev}`;

  const itemLines = items.map((it) => {
    const date = it.validAt ? it.validAt.slice(0, 10) : "-";
    const ref = it.sourceRef ? `:${it.sourceRef}` : "";
    return `- ${it.factText} · [${it.sourceType}${ref}] · conf ${it.confidence.toFixed(2)} · ${date}`;
  });

  // Budget: begin + end markers are mandatory, header takes 1 line when there is room.
  const headerLines = maxLinesInt - 2 >= 1 ? 1 : 0;
  const slots = Math.max(0, maxLinesInt - 2 - headerLines);
  let take = Math.min(itemLines.length, maxItemsInt, slots);
  let omitted = itemLines.length - take;
  const lines = [beginMarker];
  if (headerLines) lines.push(headerText);
  for (let i = 0; i < take; i++) lines.push(itemLines[i]);
  const freeBeforeEnd = maxLinesInt - 1 - lines.length;
  if (omitted > 0 && freeBeforeEnd >= 1) {
    lines.push(`- (+${omitted} more facts omitted)`);
  }
  lines.push(endMarker);
  if (lines.length > maxLinesInt) {
    // Defensive: should be unreachable by construction.
    throw invalid("managed block exceeded maxLines budget");
  }
  const blockText = lines.join("\n");

  let existing = null;
  try {
    existing = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") throw err;
  }
  const newContent = existing == null ? `${blockText}\n` : replaceManagedBlock(existing, blockText, kind);
  const changed = existing !== newContent;
  if (changed) {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomId("tmp", 6)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, newContent, "utf8");
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }
  return {
    filePath,
    kind,
    namespace: ns,
    revision: rev,
    content: newContent,
    block: blockText,
    blockLines: lines.length,
    totalLines: newContent.split("\n").length,
    factsIncluded: take,
    factsOmitted: omitted,
    maxLines: maxLinesInt,
    maxItems: maxItemsInt,
    changed,
    usedTokens: estimateTokens(blockText),
  };
}

// ---------------------------------------------------------------------------
// CJK token-budgeted prompt context assembler (lossless degradation chain)
// ---------------------------------------------------------------------------

function emptyDegradationBucket() {
  return { full: 0, compact_summary: 0, title_and_ref: 0, drop: 0 };
}

function selectStrictlyShrinkingLevels(candidates) {
  const out = [];
  let lastTokens = Infinity;
  for (const c of candidates) {
    if (!c || typeof c.line !== "string" || !c.line.trim()) continue;
    const tokens = estimateTokens(c.line);
    if (tokens < lastTokens) {
      out.push({ level: c.level, line: c.line, tokens });
      lastTokens = tokens;
    }
  }
  return out;
}

function buildFactLevels(raw) {
  const factText = firstNonEmptyString([raw.factText, raw.fact_text, raw.text]);
  const subject = firstNonEmptyString([raw.subject]);
  const predicate = firstNonEmptyString([raw.predicate]);
  const value = firstNonEmptyString([raw.value]);
  const id = firstNonEmptyString([raw.id, raw.fact_id]) || `derived_${sha256Hex(`${subject}|${predicate}|${value}|${factText}`).slice(0, 16)}`;
  const sourceType = firstNonEmptyString([raw.sourceType, raw.source_type]);
  const sourceRef = firstNonEmptyString([raw.sourceRef, raw.source_ref]);
  const srcMarker = sourceType ? ` (src:${sourceType}${sourceRef ? `:${sourceRef}` : ""})` : "";
  const tripleText = subject && predicate && value ? `${subject} · ${predicate}: ${value}` : "";
  const fullText = factText || tripleText || firstNonEmptyString([subject, predicate, value]);
  const compactText = firstNonEmptyString([
    raw.compactSummary,
    raw.compact_summary,
    raw.summary,
    tripleText,
    subject && predicate ? `${subject}·${predicate}` : "",
  ]);
  const titleText = firstNonEmptyString([
    raw.title,
    subject && predicate ? `${subject}·${predicate}` : subject || predicate,
    compactText,
    fullText,
    "fact",
  ]);
  const candidates = [];
  if (fullText) candidates.push({ level: "full", line: `- ${fullText}${srcMarker} (ref:${id})` });
  if (compactText) candidates.push({ level: "compact_summary", line: `- ${compactText} (ref:${id})` });
  candidates.push({ level: "title_and_ref", line: `- ${titleText} (ref:${id})` });
  return { id, levels: selectStrictlyShrinkingLevels(candidates) };
}

function buildWorkerLevels(raw) {
  const id =
    firstNonEmptyString([raw.id, raw.workerId, raw.worker_id, raw.branchId, raw.branch_id]) ||
    `derived_${sha256Hex(JSON.stringify(raw)).slice(0, 16)}`;
  const name = firstNonEmptyString([raw.title, raw.name, raw.worker, raw.workerName, raw.worker_name, raw.role, id]);
  const branch = firstNonEmptyString([raw.branchId, raw.branch_id]);
  const fullRaw = firstNonEmptyString([raw.full, raw.text, raw.content, raw.digest, raw.summary]);
  const compactRaw = firstNonEmptyString([
    raw.compactSummary,
    raw.compact_summary,
    raw.shortSummary,
    raw.short_summary,
    raw.headline,
    raw.summary,
    raw.title,
    name,
  ]);
  const candidates = [];
  if (fullRaw) {
    candidates.push({
      level: "full",
      line: `- [worker:${name}] ${fullRaw}${branch ? ` (branch:${branch})` : ""} (ref:${id})`,
    });
  }
  if (compactRaw) candidates.push({ level: "compact_summary", line: `- [worker:${name}] ${compactRaw} (ref:${id})` });
  candidates.push({ level: "title_and_ref", line: `- [worker:${name}] (ref:${id})` });
  return { id, levels: selectStrictlyShrinkingLevels(candidates) };
}

function wasRecentlyInjectedAndUnchanged(rawFact, lastInjectedAt) {
  if (!lastInjectedAt) return false;
  const updated = rawFact.updated_at ?? rawFact.updatedAt ?? null;
  if (!updated) return true; // unknown update time: treat as unchanged
  const updMs = Date.parse(updated);
  const injMs = Date.parse(lastInjectedAt);
  if (!Number.isFinite(updMs) || !Number.isFinite(injMs)) return true;
  return updMs <= injMs;
}

function normalizeFixedBlock(block, idx) {
  if (typeof block === "string") {
    const text = block.trim();
    return text ? { title: "", text } : null;
  }
  if (isPlainObject(block)) {
    const text = String(block.text ?? block.content ?? block.body ?? "").trim();
    if (!text) return null;
    const title = typeof block.title === "string" ? block.title.trim() : "";
    return { title, text, id: block.id ?? `fixed-${idx}` };
  }
  return null;
}

function renderFixedBlock(b) {
  return b.title ? `### ${b.title}\n${b.text}` : b.text;
}

export function assembleBudgetedPromptContext(opts = {}) {
  if (!isPlainObject(opts)) throw invalid("assembleBudgetedPromptContext expects an object");
  const {
    botKey,
    sessionId,
    turnNo,
    tokenBudget,
    fixedBlocks = [],
    coreMemoryMd = "",
    teamFacts = [],
    privateFacts = [],
    workerDigests = [],
    recallCooldownTurns = DEFAULT_RECALL_COOLDOWN_TURNS,
  } = opts;
  const engine = opts.engine ?? null;
  const store = opts.store ?? engine?.store ?? null;
  const nowFn = typeof opts.now === "function" ? opts.now : typeof engine?.now === "function" ? engine.now : () => Date.now();

  if (typeof botKey !== "string" || !botKey.trim()) throw invalid("botKey must be a non-empty string");
  if (typeof sessionId !== "string" || !sessionId.trim()) throw invalid("sessionId must be a non-empty string");
  if (!Number.isInteger(turnNo) || turnNo < 0) throw invalid("turnNo must be a non-negative integer");
  const budget = Number(tokenBudget);
  if (!Number.isFinite(budget) || budget <= 0) throw invalid("tokenBudget must be a positive finite number");
  const cooldown = Number(recallCooldownTurns ?? 0);
  if (!Number.isFinite(cooldown) || cooldown < 0) throw invalid("recallCooldownTurns must be a non-negative finite number");
  if (!Array.isArray(fixedBlocks)) throw invalid("fixedBlocks must be an array");
  if (!Array.isArray(teamFacts)) throw invalid("teamFacts must be an array");
  if (!Array.isArray(privateFacts)) throw invalid("privateFacts must be an array");
  if (!Array.isArray(workerDigests)) throw invalid("workerDigests must be an array");
  const key = botKey.trim();
  const sid = sessionId.trim();

  // ---- recall_log cooldown lookup ----
  const recentByFact = new Map();
  if (store && cooldown >= 1) {
    // Injected at turn t is suppressed while (turnNo - t) <= cooldown, i.e.
    // turns in [turnNo - cooldown, turnNo] (same-turn repeats included).
    const lo = turnNo - cooldown;
    const rows = store.db
      .prepare(
        `SELECT fact_id, MAX(injected_at) AS last_injected_at
         FROM recall_log
         WHERE bot_key = ? AND session_id = ? AND turn_no >= ? AND turn_no <= ?
         GROUP BY fact_id`,
      )
      .all(key, sid, lo, turnNo);
    for (const r of rows) recentByFact.set(r.fact_id, r.last_injected_at);
  }

  // ---- prepare facts (recall dedupe + degradation levels) ----
  const degr = {
    teamFacts: emptyDegradationBucket(),
    privateFacts: emptyDegradationBucket(),
    workerDigests: emptyDegradationBucket(),
  };
  const skippedFactIds = [];
  const seenIds = new Set();
  const preparedTeam = [];
  const preparedPrivate = [];
  for (const [bucketName, arr, target] of [
    ["teamFacts", teamFacts, preparedTeam],
    ["privateFacts", privateFacts, preparedPrivate],
  ]) {
    for (const raw of arr) {
      if (!isPlainObject(raw)) continue;
      const built = buildFactLevels(raw);
      if (seenIds.has(built.id)) continue;
      const lastInjected = recentByFact.get(built.id);
      if (wasRecentlyInjectedAndUnchanged(raw, lastInjected)) {
        skippedFactIds.push(built.id);
        continue;
      }
      seenIds.add(built.id);
      target.push(built);
    }
  }
  const preparedWorkers = [];
  const seenWorkerIds = new Set();
  for (const raw of workerDigests) {
    if (!isPlainObject(raw)) continue;
    const built = buildWorkerLevels(raw);
    if (seenWorkerIds.has(built.id)) continue;
    seenWorkerIds.add(built.id);
    preparedWorkers.push(built);
  }

  // ---- static prefix ----
  const fixedText = fixedBlocks
    .map((b, i) => normalizeFixedBlock(b, i))
    .filter(Boolean)
    .map(renderFixedBlock)
    .join("\n\n");
  const coreText = coreMemoryMd == null ? "" : String(coreMemoryMd).trim();
  const lines = { teamMemory: [], privateMemory: [], workerDigests: [] };

  const composeText = () => {
    const blocks = [];
    if (fixedText) blocks.push(fixedText);
    if (coreText) blocks.push(coreText);
    if (lines.teamMemory.length) blocks.push(`${SECTION_HEADERS.teamMemory}\n${lines.teamMemory.join("\n")}`);
    if (lines.privateMemory.length) blocks.push(`${SECTION_HEADERS.privateMemory}\n${lines.privateMemory.join("\n")}`);
    if (lines.workerDigests.length) blocks.push(`${SECTION_HEADERS.workerDigests}\n${lines.workerDigests.join("\n")}`);
    return blocks.join("\n\n");
  };

  const items = [];
  const injectedFactIds = [];
  const place = (kind, bucketName, targetLines, built) => {
    for (const lvl of built.levels) {
      targetLines.push(lvl.line);
      if (estimateTokens(composeText()) <= budget) {
        degr[bucketName][lvl.level] += 1;
        items.push({ kind, id: built.id, level: lvl.level });
        if (bucketName !== "workerDigests") injectedFactIds.push(built.id);
        return;
      }
      targetLines.pop();
    }
    degr[bucketName].drop += 1;
    items.push({ kind, id: built.id, level: "drop" });
  };

  // Priority order is fixed: team facts -> private facts -> worker digests.
  for (const f of preparedTeam) place("teamFact", "teamFacts", lines.teamMemory, f);
  for (const f of preparedPrivate) place("privateFact", "privateFacts", lines.privateMemory, f);
  for (const w of preparedWorkers) place("workerDigest", "workerDigests", lines.workerDigests, w);

  const text = composeText();
  const usedTokens = estimateTokens(text);
  const uniqueInjected = [...new Set(injectedFactIds)];

  if (store && uniqueInjected.length > 0) {
    const injectedAt = nowIso(nowFn());
    store.withWriteTx((db) => {
      const stmt = db.prepare(
        "INSERT OR REPLACE INTO recall_log (bot_key, session_id, turn_no, fact_id, injected_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const fid of uniqueInjected) stmt.run(key, sid, turnNo, fid, injectedAt);
    });
  }

  const teamSection = lines.teamMemory.length ? `${SECTION_HEADERS.teamMemory}\n${lines.teamMemory.join("\n")}` : "";
  const privateSection = lines.privateMemory.length ? `${SECTION_HEADERS.privateMemory}\n${lines.privateMemory.join("\n")}` : "";
  const workerSection = lines.workerDigests.length ? `${SECTION_HEADERS.workerDigests}\n${lines.workerDigests.join("\n")}` : "";

  return {
    text,
    sections: {
      fixed: fixedText,
      coreMemory: coreText,
      teamMemory: teamSection,
      privateMemory: privateSection,
      workerDigests: workerSection,
    },
    tokenBudget: budget,
    usedTokens,
    remainingTokens: budget - usedTokens,
    overBudget: usedTokens > budget,
    injectedFactIds: uniqueInjected,
    skippedFactIds,
    degradations: degr,
    items,
  };
}

/**
 * W9Bots v3 Shared Contracts, Enums, Error Codes & Pure Helpers
 * Zero external dependencies (Node.js v26 built-ins only).
 *
 * Read-only shared contract imported by all v3 modules.
 * Notice: Clean-room implementation inspired by open-source MIT/Apache-2.0 architectures
 * (T3 Code, OpenClaw, Paperclip, AgentTeams, Hermes, CowAgent, NanoClaw, ZeroClaw,
 * GasTown, Beads, Vibe-Kanban, Agent-Orchestrator, Symphony, Orca, Letta-Code, Mastra,
 * Graphiti, LangGraphJS, A2A, OpenRig, Cloudflare Agents).
 */

import crypto from "node:crypto";

export const W9_V3_VERSION = "3.0.0";

/** Disallowed model policy (hard enforced across all layers) */
export const DISALLOWED_MODEL_PATTERNS = Object.freeze([
  "claude-fable-5-2",
  "fable-5-2",
  "fable 5.2",
  "fable5.2",
]);

export function isDisallowedModel(modelId) {
  const s = String(modelId || "").trim().toLowerCase();
  if (!s) return false;
  return DISALLOWED_MODEL_PATTERNS.some((p) => s === p || s.includes(p));
}

/** Security Principal Roles (ZeroClaw / NanoClaw pattern) */
export const PRINCIPAL_ROLES = Object.freeze({
  OPERATOR_UI: "operator-ui",
  SERVER_POLLER: "server-poller",
  ENV_WORKER: "env-worker",
  BENCH_RUNNER: "bench-runner",
  BOT_RUN: "bot-run",
});

/** 5-State CAS Approval Machine (OpenClaw pattern) */
export const APPROVAL_STATUS = Object.freeze({
  PENDING: "pending",
  ALLOWED: "allowed",
  DENIED: "denied",
  EXPIRED: "expired",
  CANCELLED: "cancelled",
});

export const APPROVAL_DECISIONS = Object.freeze({
  ALLOW_ONCE: "allow-once",
  ALLOW_ALWAYS: "allow-always",
  DENY: "deny",
});

/** 9-State Chief-of-Staff Task Machine (AgentTeams Apache-2.0 pattern) */
export const TASK_STATUS = Object.freeze({
  PLANNED: "planned",
  PREPARED: "prepared",
  ASSIGNED: "assigned",
  IN_PROGRESS: "in_progress",
  SUBMITTED: "submitted",
  COMPLETED: "completed",
  REVISION: "revision",
  BLOCKED: "blocked",
  CANCELLED: "cancelled",
});

export const TASK_TERMINAL_STATUSES = new Set([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.BLOCKED,
  TASK_STATUS.CANCELLED,
]);

export const TASK_TRANSITIONS = Object.freeze({
  [TASK_STATUS.PLANNED]: new Set([
    TASK_STATUS.PREPARED,
    TASK_STATUS.ASSIGNED,
    TASK_STATUS.IN_PROGRESS,
    TASK_STATUS.SUBMITTED,
    TASK_STATUS.CANCELLED,
  ]),
  [TASK_STATUS.PREPARED]: new Set([TASK_STATUS.ASSIGNED, TASK_STATUS.CANCELLED]),
  [TASK_STATUS.ASSIGNED]: new Set([
    TASK_STATUS.IN_PROGRESS,
    TASK_STATUS.SUBMITTED,
    TASK_STATUS.CANCELLED,
  ]),
  [TASK_STATUS.IN_PROGRESS]: new Set([
    TASK_STATUS.SUBMITTED,
    TASK_STATUS.BLOCKED,
    TASK_STATUS.CANCELLED,
  ]),
  [TASK_STATUS.SUBMITTED]: new Set([
    TASK_STATUS.COMPLETED,
    TASK_STATUS.REVISION,
    TASK_STATUS.BLOCKED,
    TASK_STATUS.CANCELLED,
  ]),
  [TASK_STATUS.COMPLETED]: new Set(),
  [TASK_STATUS.REVISION]: new Set([
    TASK_STATUS.ASSIGNED,
    TASK_STATUS.IN_PROGRESS,
    TASK_STATUS.SUBMITTED,
    TASK_STATUS.CANCELLED,
  ]),
  [TASK_STATUS.BLOCKED]: new Set(),
  [TASK_STATUS.CANCELLED]: new Set(),
});

/** Beads-inspired dependency edge types */
export const DEP_TYPE = Object.freeze({
  BLOCKS: "blocks",
  CONDITIONAL_BLOCKS: "conditional_blocks",
  RELATES_TO: "relates_to",
  PARENT_CHILD: "parent_child",
});

/** Derived Kanban Columns (Agent-Orchestrator pattern) */
export const KANBAN_COLUMN = Object.freeze({
  BUILDING: "building",
  VALIDATING: "validating",
  NEEDS_REVIEW: "needs_review",
  READY: "ready",
  ARCHIVE: "archive",
});

/** A2A v1.0 8-State Task Machine + Hot-Potato Closure Reasons */
export const A2A_TASK_STATE = Object.freeze({
  SUBMITTED: "submitted",
  WORKING: "working",
  INPUT_REQUIRED: "input-required",
  AUTH_REQUIRED: "auth-required",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELED: "canceled",
  REJECTED: "rejected",
});

export const A2A_TERMINAL_STATES = new Set([
  A2A_TASK_STATE.COMPLETED,
  A2A_TASK_STATE.FAILED,
  A2A_TASK_STATE.CANCELED,
  A2A_TASK_STATE.REJECTED,
]);

export const CLOSURE_REASONS = Object.freeze({
  NO_FOLLOW_ON: "no-follow-on",
  HANDED_OFF_TO: "handed_off_to",
  ESCALATION: "escalation",
  DENIED: "denied",
  CANCELED: "canceled",
  SUPERSEDED: "superseded",
});

/** LangGraphJS-style negative system write channels */
export const CHECKPOINT_CHANNELS = Object.freeze({
  ERROR: -1,
  SCHEDULED: -2,
  INTERRUPT: -3,
  RESUME: -4,
});

/** Watchdog signal coverage levels (Agent-Orchestrator pattern) */
export const SIGNAL_COVERAGE = Object.freeze({
  NONE: "none",
  PARTIAL: "partial",
  COMPLETE: "complete",
});

/** Group Room markers */
export const GROUP_NO_REPLY_MARKER = "[[NO_REPLY]]";

/** Canonical JSON (key-sorted recursively) for deterministic HMAC / requestBinding hashes */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  }
  return "{" + entries.join(",") + "}";
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input ?? "")).digest("hex");
}

export function hmacSha256Base64Url(secret, data) {
  return crypto
    .createHmac("sha256", Buffer.isBuffer(secret) ? secret : String(secret))
    .update(String(data ?? ""))
    .digest("base64url");
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function randomId(prefix = "id", bytes = 8) {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

export function nowIso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

/** CJK-aware token estimation (1.5 tokens/CJK char, len/4 otherwise) */
export function estimateTokens(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const nonCjk = s.length - cjk;
  return Math.ceil(cjk * 1.5 + nonCjk / 4);
}

/** Basic credential & secret detector/redactor (NanoClaw / ZeroClaw pattern) */
const SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_/:])(?:sk-proj-|sk-ant-|sk-)[A-Za-z0-9_-]{16,}\b/g,
  /(?<![A-Za-z0-9_/:])(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{10,}\b/g,
  /(?<![A-Za-z0-9_/:])xox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /(?<![A-Za-z0-9_/:])AKIA[0-9A-Z]{16}\b/g,
  /(?<![A-Za-z0-9_/:])AIza[0-9A-Za-z_-]{30,}\b/g,
  /(?<![A-Za-z0-9_/:])w9d_[A-Za-z0-9_-]{16,}\b/g,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function looksLikeCredential(value) {
  const s = String(value ?? "");
  if (!s) return false;
  return SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

export function scrubSecrets(text) {
  let out = String(text ?? "");
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "[REDACTED_SECRET]");
  }
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}\b/gi, "$1[REDACTED_TOKEN]");
  out = out.replace(/\b((?:api[_-]?key|token|secret|password)\s*[=:]\s*)([^\s,;'"`]{8,})/gi, "$1[REDACTED]");
  return out;
}

export class W9Error extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = "W9Error";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/**
 * W9Bots Gateway background runtime helpers.
 * Clean-room, dependency-free ESM implementation for low-cost background work.
 */

import crypto from "node:crypto";
import fsp from "node:fs/promises";

export const DEFAULT_BACKGROUND_MODEL = "gpt-6.2-sol";

// ---------------------------------------------------------------------------
// Nonce-guarded lockfile (shared by sharedData.mjs and reportOutbox.mjs)
// ---------------------------------------------------------------------------
//
// Lockfile payload: {"pid":<pid>,"nonce":"<16 hex>","acquiredAt":<epoch ms>}
//
// - Stale after 15s by default; callers wait up to 16s (> staleMs) so a lock
//   abandoned by a crashed holder is reclaimed before the waiter gives up.
// - Reclaiming a stale lock renames it to a unique tombstone first, then
//   verifies the moved inode/contents still match what was inspected, so two
//   waiters can never unlink each other's freshly created lock (TOCTOU).
// - Releasing reads the lockfile and only removes it when the stored nonce
//   equals this holder's nonce; an old holder whose lock was reclaimed can
//   never delete the new holder's lock.

export const DEFAULT_LOCK_STALE_MS = 15_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 16_000;

const LOCK_POLL_MIN_MS = 20;
const LOCK_POLL_SPREAD_MS = 25;
const LOCK_NONCE_BYTES = 8;

function positiveMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function lockError(message, code, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function lockTimestampMs(record, fallbackMtimeMs) {
  if (record && typeof record === "object") {
    for (const candidate of [record.acquiredAt, record.timestamp, record.createdAt]) {
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
      if (typeof candidate === "string" && candidate.trim()) {
        const parsed = Date.parse(candidate);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
  }
  return Number.isFinite(fallbackMtimeMs) ? fallbackMtimeMs : NaN;
}

function parseLockRecord(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readLockSnapshot(lockPath) {
  let info;
  try {
    info = await fsp.stat(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let raw = "";
  try {
    raw = await fsp.readFile(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  return { raw, parsed: parseLockRecord(raw), mtimeMs: info.mtimeMs, ino: info.ino };
}

/**
 * Atomically remove a specific inode by renaming it to a unique tombstone and
 * verifying the moved file is still the exact record we inspected. If the path
 * was replaced in between, the fresh lock is restored without clobbering any
 * even newer lock. Returns true when the inspected record was removed.
 */
async function removeIfSameRecord(lockPath, snapshot) {
  const tombstone = `${lockPath}.tomb.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    await fsp.rename(lockPath, tombstone);
  } catch (error) {
    if (error?.code === "ENOENT") return false; // already removed/moved by someone else
    throw error;
  }
  let movedRaw = null;
  let movedIno = null;
  try {
    const [raw, info] = await Promise.all([fsp.readFile(tombstone, "utf8"), fsp.stat(tombstone)]);
    movedRaw = raw;
    movedIno = info.ino;
  } catch {
    // Unreadable tombstone -> treat as "not the record we inspected".
  }
  const sameRecord = movedRaw === snapshot.raw && (movedIno === null || movedIno === snapshot.ino);
  if (sameRecord) {
    await fsp.unlink(tombstone).catch(() => {});
    return true;
  }
  // We raced with a fresh lock creation: put it back without clobbering any
  // newer lock (link fails with EEXIST if the path is taken).
  try {
    await fsp.link(tombstone, lockPath);
  } catch {
    // EEXIST or unsupported link: best-effort restore only.
  }
  await fsp.unlink(tombstone).catch(() => {});
  return false;
}

/**
 * Reclaim a stale lockfile. Only one reclaimer runs at a time (guarded by a
 * short-lived `<lock>.reclaim` file), and the stale record is re-verified right
 * before the atomic rename so a lock that was refreshed meanwhile is left alone.
 */
async function reclaimStaleLock(lockPath, staleMs, nowFn) {
  const snapshot = await readLockSnapshot(lockPath);
  if (!snapshot) return false;
  const acquiredMs = lockTimestampMs(snapshot.parsed, snapshot.mtimeMs);
  if (!Number.isFinite(acquiredMs) || nowFn() - acquiredMs <= staleMs) return false;

  const guardPath = `${lockPath}.reclaim`;
  let guardHandle = null;
  try {
    guardHandle = await fsp.open(guardPath, "wx", 0o600);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    // A crashed reclaimer may have left the guard behind: clear it once stale.
    const guardSnapshot = await readLockSnapshot(guardPath);
    if (guardSnapshot) {
      const guardMs = lockTimestampMs(guardSnapshot.parsed, guardSnapshot.mtimeMs);
      if (Number.isFinite(guardMs) && nowFn() - guardMs > staleMs) {
        await removeIfSameRecord(guardPath, guardSnapshot).catch(() => {});
      }
    }
    return false;
  }
  try {
    await guardHandle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: nowFn() }), "utf8");
    await guardHandle.close().catch(() => {});
    guardHandle = null;

    // Re-verify under the guard: still the same inode/record and still stale.
    const current = await readLockSnapshot(lockPath);
    if (!current) return false;
    if (current.ino !== snapshot.ino || current.raw !== snapshot.raw) return false;
    const currentMs = lockTimestampMs(current.parsed, current.mtimeMs);
    if (!Number.isFinite(currentMs) || nowFn() - currentMs <= staleMs) return false;
    return await removeIfSameRecord(lockPath, current);
  } finally {
    if (guardHandle) await guardHandle.close().catch(() => {});
    await fsp.unlink(guardPath).catch(() => {});
  }
}

async function releaseNonceFileLock(lockPath, nonce) {
  const snapshot = await readLockSnapshot(lockPath);
  if (!snapshot) return false;
  // Only the current holder (matching nonce) may remove the lockfile.
  if (!snapshot.parsed || snapshot.parsed.nonce !== nonce) return false;

  // Claim the verified inode, re-check the nonce, and only then unlink. If a
  // takeover happened between the read and the rename, restore the lock.
  const tombstone = `${lockPath}.release.${process.pid}.${nonce}`;
  try {
    await fsp.rename(lockPath, tombstone);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  let moved = null;
  try {
    moved = parseLockRecord(await fsp.readFile(tombstone, "utf8"));
  } catch {
    moved = null;
  }
  if (moved && moved.nonce === nonce) {
    await fsp.unlink(tombstone).catch(() => {});
    return true;
  }
  try {
    await fsp.link(tombstone, lockPath);
  } catch {
    // Path already re-created; leave the newer lock alone.
  }
  await fsp.unlink(tombstone).catch(() => {});
  return false;
}

/**
 * Acquire a lockfile guarded by a per-holder nonce.
 *
 * Options (all optional):
 *   - staleMs / timeoutMs: lock expiry and max wait (defaults 15000 / 16000)
 *   - pollMinMs / pollMaxMs: retry backoff window
 *   - nowFn: injectable clock
 *   - nonce: override nonce (tests only)
 *
 * Resolves to an idempotent async `release()` function. On timeout throws an
 * Error with `code === "ELOCKTIMEOUT"`.
 */
export async function acquireNonceFileLock(lockPath, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const staleMs = positiveMs(opts.staleMs, DEFAULT_LOCK_STALE_MS);
  const timeoutMs = positiveMs(opts.timeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
  const pollMinMs = Math.max(1, Math.floor(positiveMs(opts.pollMinMs, LOCK_POLL_MIN_MS)));
  const pollMaxMs = Math.max(pollMinMs, Math.floor(positiveMs(opts.pollMaxMs, pollMinMs + LOCK_POLL_SPREAD_MS)));
  const nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
  const nonce = typeof opts.nonce === "string" && opts.nonce ? opts.nonce : crypto.randomBytes(LOCK_NONCE_BYTES).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, nonce, acquiredAt: nowFn() });
  const started = nowFn();

  for (;;) {
    let handle = null;
    try {
      handle = await fsp.open(lockPath, "wx", 0o600);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const reclaimed = await reclaimStaleLock(lockPath, staleMs, nowFn);
      if (nowFn() - started >= timeoutMs) {
        throw lockError(`Timed out acquiring lock at ${lockPath} after ${timeoutMs}ms`, "ELOCKTIMEOUT");
      }
      if (!reclaimed) {
        await new Promise((resolve) => setTimeout(resolve, pollMinMs + Math.floor(Math.random() * (pollMaxMs - pollMinMs + 1))));
      }
      continue;
    }
    try {
      await handle.writeFile(payload, "utf8");
    } catch (error) {
      await handle.close().catch(() => {});
      await releaseNonceFileLock(lockPath, nonce).catch(() => {});
      throw error;
    }
    await handle.close().catch(() => {});
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await releaseNonceFileLock(lockPath, nonce);
    };
  }
}

const SOL_MODELS = new Set(["gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-luna"]);
const DISALLOWED_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5.2",
  "fable-5-2",
  "fable-5.2",
  "fable",
]);
/** Env var that extends the built-in disallowed-model list (comma separated). */
export const DISALLOWED_MODELS_ENV = "W9_DISALLOWED_MODELS";

function canonicalModelToken(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_.-]+/g, "");
}

function parseModelListEnv(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

/**
 * Match the gateway's model policy, including provider-qualified and spacing/separator variants.
 * `opts.env` (defaults to process.env) may extend the built-in denylist via `W9_DISALLOWED_MODELS`.
 */
export function isDisallowedModel(model, opts = {}) {
  if (!model || typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase();
  const base = normalized.includes("/") ? normalized.split("/").at(-1) : normalized;
  const canonical = canonicalModelToken(base);
  if (
    DISALLOWED_MODELS.has(normalized) ||
    DISALLOWED_MODELS.has(base) ||
    base.startsWith("claude-fable-5-2") ||
    base.startsWith("claude-fable-5.2") ||
    canonical === "fable" ||
    canonical.includes("fable52")
  ) {
    return true;
  }
  const env = opts && opts.env && typeof opts.env === "object" ? opts.env : process.env;
  const extraRaw = env && Object.prototype.hasOwnProperty.call(env, DISALLOWED_MODELS_ENV)
    ? env[DISALLOWED_MODELS_ENV]
    : process.env[DISALLOWED_MODELS_ENV];
  for (const entry of parseModelListEnv(extraRaw)) {
    const entryNormalized = entry.toLowerCase();
    const entryBase = entryNormalized.includes("/") ? entryNormalized.split("/").at(-1) : entryNormalized;
    const entryCanonical = canonicalModelToken(entryBase);
    if (!entryCanonical) continue;
    if (
      normalized === entryNormalized ||
      base === entryBase ||
      base.startsWith(entryBase) ||
      canonical === entryCanonical ||
      canonical.startsWith(entryCanonical)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve the default background model. `W9_DEFAULT_BACKGROUND_MODEL` can override the built-in
 * default (e.g. when the shipped default becomes unavailable); disallowed values are ignored.
 */
export function resolveDefaultBackgroundModel(opts = {}) {
  const envObject = opts && opts.env && typeof opts.env === "object" ? opts.env : undefined;
  const candidate =
    envObject && Object.prototype.hasOwnProperty.call(envObject, "W9_DEFAULT_BACKGROUND_MODEL")
      ? envObject.W9_DEFAULT_BACKGROUND_MODEL
      : process.env.W9_DEFAULT_BACKGROUND_MODEL;
  const model = typeof candidate === "string" ? candidate.trim() : "";
  if (!model || isDisallowedModel(model, { env: envObject || process.env })) return DEFAULT_BACKGROUND_MODEL;
  return model;
}

/**
 * Choose the model used for background synthesis and memory review.
 * An explicit override may intentionally select any allowed model.
 */
export function selectBackgroundModel(mainModel, opts = {}) {
  void mainModel;
  const hasOverride = Object.prototype.hasOwnProperty.call(opts || {}, "overrideModel");
  const envObject = opts && opts.env && typeof opts.env === "object" ? opts.env : undefined;
  const candidate = hasOverride
    ? opts.overrideModel
    : envObject && Object.prototype.hasOwnProperty.call(envObject, "W9_BACKGROUND_MODEL")
      ? envObject.W9_BACKGROUND_MODEL
      : process.env.W9_BACKGROUND_MODEL;
  const model = typeof candidate === "string" ? candidate.trim() : "";
  if (!model || isDisallowedModel(model, { env: envObject || process.env })) {
    return resolveDefaultBackgroundModel({ env: envObject });
  }
  return model;
}

export function backgroundRequestOptions(model) {
  return SOL_MODELS.has(typeof model === "string" ? model.trim().toLowerCase() : "")
    ? { reasoning_effort: "none" }
    : {};
}

function looksLikePlaceholder(value) {
  const normalized = value.trim().toLowerCase();
  return (
    /^(?:your|my|the|a|an|replace|insert|put|enter|example|sample|dummy|change)[_-]?(?:api[_-]?key|token|secret|password)?$/.test(normalized) ||
    /^(?:redacted|removed|none|null|undefined|<[^>]+>|\*{3,}|x{3,})$/.test(normalized) ||
    /^(?:your_api_key|your-token|your-token-here|your-secret|your_password)$/.test(normalized)
  );
}

function looksHighEntropy(value) {
  return value.length >= 12 && !looksLikePlaceholder(value);
}

/** Redact known credential forms without touching ordinary prose, URLs, or e-mail addresses. */
export function redactSecretsText(text) {
  if (typeof text !== "string") return "";
  let output = text;

  output = output.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  output = output.replace(/\bBearer\s+([^\s,;)"'\]}]+)/gi, (match, token) => {
    return token.length >= 16 ? "Bearer [REDACTED]" : match;
  });
  output = output.replace(/(?<![A-Za-z0-9_/:])(?:sk-proj-|sk-ant-|sk-)[A-Za-z0-9_-]{20,}(?=$|[^A-Za-z0-9_-])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{10,}(?=$|[^A-Za-z0-9_])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])github_pat_[A-Za-z0-9_]{20,}(?=$|[^A-Za-z0-9_])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])xox[baprs]-[A-Za-z0-9_-]{10,}(?=$|[^A-Za-z0-9_-])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])AIza[0-9A-Za-z_-]{20,}(?=$|[^0-9A-Za-z_-])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])AKIA[0-9A-Z]{16}(?=$|[^0-9A-Za-z_])/g, "[REDACTED]");
  // Stripe-style live/test publishable, secret, and restricted keys.
  output = output.replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]");
  // HTTP Basic credentials are opaque base64 blobs and should never reach memory/logs.
  output = output.replace(/\bBasic\s+[A-Za-z0-9+/=]{16,}(?=$|[^A-Za-z0-9+/=])/gi, "Basic [REDACTED]");
  // Credentials embedded in a URL, preserving the scheme and host delimiter.
  output = output.replace(/\b([a-z][a-z0-9+.-]{1,15}:\/\/)([^\/\s:@]{1,64}):([^\/\s@]{1,128})@/gi, "$1[REDACTED]:[REDACTED]@");

  // Match env vars (OPENAI_API_KEY=..., W9_T3_MCP_TOKEN=...), JSON ("api_key": "..."),
  // YAML / headers (password: ..., X-Api-Key: ...), and query params while keeping
  // placeholders and ordinary prose/URLs intact.
  output = output.replace(
    /(^|[\s?&;,({[])(["']?)([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|token|secret|password|database[_-]?url|connection[_-]?string|dsn))\2(\s*[:=]\s*)(["']?)([^\s&;,)}\]"']+)\5/gi,
    (match, prefix, keyQuote, key, sep, valQuote, value) =>
      /(?:database[_-]?url|connection[_-]?string|dsn)/i.test(key) || looksHighEntropy(value)
        ? `${prefix}${keyQuote}${key}${keyQuote}${sep}${valQuote}[REDACTED]${valQuote}`
        : match,
  );
  return output;
}

function stripOuterBackticks(value) {
  let current = value.trim();
  let changed = true;
  while (changed && current.length >= 2) {
    changed = false;
    if (current.startsWith("`") && current.endsWith("`")) {
      current = current.slice(1, -1).trim();
      changed = true;
    }
  }
  return current;
}

const QUIET_MARKER_RE = /^(?:\[\[no-update\]\]|\[silent\]|no_reply|no response requested)$/i;
const FIRST_LINE_SILENT_MARKER_RE = /^(?:\[\[no-update\]\]|\[silent\]|silent_ok|heartbeat_ok|no_reply|no response requested)$/i;
const STRUCTURED_FAILURE_SIGNAL_RE = /(?:error|failed|failure|alert|exception|traceback|失败|报错|异常|告警|错误)/i;
const SILENT_STATUS_VALUES = new Set([
  "noop",
  "no-op",
  "no_op",
  "silent",
  "skip",
  "skipped",
  "quiet",
  "no_update",
  "no-update",
  "heartbeat_ok",
  "heartbeat-ok",
]);
const SILENT_ACTION_VALUES = new Set([
  "noop",
  "no-op",
  "no_op",
  "silent",
  "skip",
  "none",
  "ignore",
  "no_update",
  "no-update",
  "heartbeat_ok",
  "heartbeat-ok",
]);

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyField(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

function hasStructuredFailureSignal(obj) {
  return (
    isNonEmptyField(obj.error) ||
    obj.failed === true ||
    isNonEmptyField(obj.failed) ||
    isNonEmptyField(obj.alert) ||
    obj.ok === false
  );
}

function hasStructuredContent(obj) {
  return (
    isNonEmptyField(obj.summary) ||
    isNonEmptyField(obj.message) ||
    isNonEmptyField(obj.content) ||
    isNonEmptyField(obj.text) ||
    isNonEmptyField(obj.output)
  );
}

/**
 * Decide whether a parsed JSON receipt explicitly asks for silence.
 *
 * - Objects carrying error/failed/alert or non-empty summary/message/content
 *   are NEVER suppressed unless they explicitly say `silent: true`.
 * - Explicit negative flags (`silent: false`, `suppress: false`, ...) veto.
 */
function isSilentStructuredObject(value) {
  if (!isPlainRecord(value)) return false;
  const explicitSilent = value.silent === true;
  if (hasStructuredFailureSignal(value) || hasStructuredContent(value)) return explicitSilent;
  if (explicitSilent) return true;
  if (value.silent === false || value.suppress === false || value.suppressReport === false) return false;
  if (value.suppress === true || value.suppressReport === true || value.report === false) return true;
  const status = typeof value.status === "string" ? value.status.trim().toLowerCase() : "";
  const action = typeof value.action === "string" ? value.action.trim().toLowerCase() : "";
  return SILENT_STATUS_VALUES.has(status) || SILENT_ACTION_VALUES.has(action);
}

/** Parse a message that is pure JSON or a single Markdown-fenced JSON block. */
function parseStructuredReceipt(trimmed) {
  const candidates = [];
  const fence = trimmed.match(/^```[ \t]*(?:json5|jsonc|json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fence) candidates.push({ source: "fenced_json", raw: fence[1].trim() });
  if (/^[{[]/.test(trimmed)) candidates.push({ source: "structured_json", raw: trimmed });
  for (const candidate of candidates) {
    if (!candidate.raw) continue;
    try {
      return { source: candidate.source, value: JSON.parse(candidate.raw) };
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/**
 * Structured silence check for proactive reports / heartbeat replies.
 *
 * Returns `{ suppress, reason, cleaned }` where `reason` is one of
 * "structured_json" | "fenced_json" | "first_line_marker" | "quiet_marker" | "".
 * Ordinary natural-language reports are never suppressed.
 */
export function shouldSuppressSilentReport(text, options = {}) {
  const raw = typeof text === "string" ? text : text == null ? "" : String(text);
  const trimmed = raw.trim();
  if (!trimmed) return { suppress: false, reason: "", cleaned: trimmed };
  const opts = options && typeof options === "object" ? options : {};
  const allowStructured = opts.structured !== false;
  const allowMarkers = opts.markers !== false;

  if (allowStructured) {
    const receipt = parseStructuredReceipt(trimmed);
    if (receipt) {
      if (isSilentStructuredObject(receipt.value)) {
        return { suppress: true, reason: receipt.source, cleaned: "" };
      }
      // A non-silent structured payload is a real report: never let marker
      // heuristics swallow it.
      return { suppress: false, reason: "", cleaned: trimmed };
    }
  }

  if (allowMarkers) {
    const unwrapped = stripOuterBackticks(trimmed).replace(/[。.]+$/u, "").trim();
    if (QUIET_MARKER_RE.test(unwrapped)) {
      return { suppress: true, reason: "quiet_marker", cleaned: "" };
    }
    const lines = trimmed.split(/\r?\n/);
    const firstLine = stripOuterBackticks(lines[0]).replace(/[。.]+$/u, "").trim();
    if (FIRST_LINE_SILENT_MARKER_RE.test(firstLine)) {
      const rest = lines.slice(1).join("\n").trim();
      // Suppress only when nothing after the marker signals a failure.
      if (!rest || !STRUCTURED_FAILURE_SIGNAL_RE.test(rest)) {
        return { suppress: true, reason: "first_line_marker", cleaned: "" };
      }
    }
  }

  return { suppress: false, reason: "", cleaned: trimmed };
}

/** True when the reply is an explicit structured silence receipt / silent marker. */
export function isStructuredSilentReport(text, options = {}) {
  return shouldSuppressSilentReport(text, options).suppress === true;
}

export function isQuietNoUpdateReply(text) {
  const trimmed = typeof text === "string" ? text.trim() : text == null ? "" : String(text).trim();
  const decision = shouldSuppressSilentReport(trimmed);
  return { quiet: decision.suppress, cleaned: decision.suppress ? "" : trimmed };
}

function findJsonObjects(text) {
  const candidates = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let quote = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = false;
        continue;
      }
      if (ch === '"') {
        quote = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

export function parseMemoryReviewFacts(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return [];
  const source = rawText.trim();
  const jsonCandidates = [];
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) jsonCandidates.push(fenced[1].trim());
  jsonCandidates.push(source, ...findJsonObjects(source));

  let parsed;
  for (const candidate of jsonCandidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && Array.isArray(value.facts)) {
        parsed = value.facts;
        break;
      }
    } catch {
      // Try the next embedded or fenced candidate.
    }
  }
  if (!Array.isArray(parsed)) return [];

  const facts = [];
  const seen = new Set();
  for (const rawFact of parsed) {
    if (typeof rawFact !== "string") continue;
    let fact = redactSecretsText(rawFact).trim();
    if (Array.from(fact).length > 220) fact = Array.from(fact).slice(0, 220).join("").trim();
    if (fact.length < 4 || !fact) continue;
    const key = fact.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(fact);
    if (facts.length >= 8) break;
  }
  return facts;
}

function messageText(message) {
  if (!message || typeof message !== "object") return "";
  const raw = typeof message.content === "string" ? message.content : typeof message.text === "string" ? message.text : "";
  return raw.trim();
}

function defaultLogger() {
  return console;
}

export function createIdleMemoryReviewer(options = {}) {
  const loadBot = options.loadBot;
  const saveBot = options.saveBot;
  const withBotLock = options.withBotLock || (async (_botKey, fn) => fn());
  const callLlm = options.callLlm;
  const logger = options.logger || defaultLogger();
  // CW-05: raised idle threshold (120s) and minimum substantive turn count (8) so the legacy
  // reviewer only fires after a meaningful idle backlog; callers can still override via options.
  const idleMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs) : 120 * 1000;
  const turnInterval = Number.isFinite(options.turnInterval) ? Math.max(1, options.turnInterval) : 12;
  const minTurnsForIdle = Number.isFinite(options.minTurnsForIdle) ? Math.max(0, options.minTurnsForIdle) : 8;
  const maxMemoryItems = Number.isFinite(options.maxMemoryItems) ? Math.max(0, options.maxMemoryItems) : 80;
  let enabled = typeof options.enabled === "boolean" ? options.enabled : process.env.W9_DISABLE_BACKGROUND_LLM !== "1";
  const states = new Map();
  let disposed = false;
  const stats = { runs: 0, factsAdded: 0, errors: 0 };

  const stateFor = (botKey) => {
    let state = states.get(botKey);
    if (!state) {
      state = { pendingTurns: 0, timer: null, inFlight: null };
      states.set(botKey, state);
    }
    return state;
  };
  const clearTimer = (state) => {
    if (state?.timer) clearTimeout(state.timer);
    if (state) state.timer = null;
  };
  const logError = (error) => {
    stats.errors += 1;
    try {
      if (typeof logger?.error === "function") logger.error("background memory review failed", error);
    } catch {
      // Logging must never affect the gateway.
    }
  };

  const runReviewNow = async (botKey, { fromIdle = false } = {}) => {
    if (disposed || !enabled) return { ok: true, skipped: "disabled", added: 0 };
    const state = stateFor(botKey);
    clearTimer(state);
    if (state.inFlight) return state.inFlight;
    const reviewPendingTurns = state.pendingTurns;
    let shouldRearmAfterSuccess = false;
    const operation = (async () => {
      stats.runs += 1;
      try {
        const bot = await loadBot(botKey);
        const messages = Array.isArray(bot?.messages) ? bot.messages : [];
        const cursor = bot?.memoryCursorMsgId;
        const cursorIndex = cursor == null ? -1 : messages.findIndex((message) => message?.id === cursor);
        const candidates = cursorIndex >= 0 ? messages.slice(cursorIndex + 1) : messages.slice(-24);
        const reviewable = candidates.filter((message) =>
          (message?.role === "user" || message?.role === "assistant") && messageText(message),
        );
        if (fromIdle && reviewable.length < minTurnsForIdle) {
          // Leave timer unarmed until more turns arrive via notifyTurnEnded.
          return { ok: true, skipped: "too_few_turns", added: 0 };
        }
        if (reviewable.length === 0) {
          state.pendingTurns = Math.max(0, state.pendingTurns - reviewPendingTurns);
          shouldRearmAfterSuccess = true;
          return { ok: true, skipped: "no_new_messages", added: 0 };
        }

        const lastReviewed = reviewable.at(-1);
        const existingMemory = Array.isArray(bot?.memory) ? bot.memory.filter((item) => typeof item === "string") : [];
        const safeExistingMemory = existingMemory.map((item) => redactSecretsText(item));
        const transcript = reviewable
          .map((message) => `${message.role === "user" ? "用户" : "助手"}：${redactSecretsText(messageText(message).slice(0, 500))}`)
          .join("\n");
        const systemPrompt = "你是 W9Bots 的后台长期记忆整理器。只提取可长期复用的用户偏好、项目决策、环境事实或固定约定。忽略一次性闲聊、临时状态和推测。只返回 JSON：{\"facts\":[\"...\"]}，不要附加解释。";
        const userPrompt = `已有记忆（避免重复）：\n${safeExistingMemory.join("\n") || "（无）"}\n\n待审阅对话：\n${transcript}\n\n请提取值得长期保存的事实。`;
        if (typeof callLlm !== "function") throw new Error("callLlm is required");
        const model = selectBackgroundModel(bot?.model);
        const rawFacts = await callLlm({
          model,
          requestOptions: backgroundRequestOptions(model),
          systemPrompt,
          userPrompt,
          botKey,
        });
        if (disposed) {
          return { ok: true, skipped: "disabled", added: 0 };
        }
        const parsedFacts = parseMemoryReviewFacts(rawFacts);
        const saved = await withBotLock(botKey, async () => {
          const latest = await loadBot(botKey);
          const latestMemory = Array.isArray(latest?.memory) ? latest.memory.filter((item) => typeof item === "string") : [];
          const seen = new Set(latestMemory.map((item) => item.trim().toLocaleLowerCase()));
          const newFacts = [];
          for (const fact of parsedFacts) {
            const key = fact.trim().toLocaleLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            newFacts.push(fact);
          }
          latest.memory = maxMemoryItems > 0 ? [...latestMemory, ...newFacts].slice(-maxMemoryItems) : [];
          latest.memoryCursorMsgId = lastReviewed?.id;
          const savedBot = typeof saveBot === "function" ? await saveBot(latest) : latest;
          return { savedBot, newFacts, cursorMsgId: latest.memoryCursorMsgId };
        });
        state.pendingTurns = Math.max(0, state.pendingTurns - reviewPendingTurns);
        shouldRearmAfterSuccess = true;
        stats.factsAdded += saved.newFacts.length;
        return { ok: true, added: saved.newFacts.length, facts: saved.newFacts, cursorMsgId: saved.cursorMsgId };
      } catch (error) {
        // Consume the triggering batch so a failing upstream/disk never triggers a zero-delay retry spin.
        // The cursor is NOT advanced, so messages remain eligible once a future turn arrives.
        state.pendingTurns = Math.max(0, state.pendingTurns - reviewPendingTurns);
        logError(error);
        return { ok: false, error: error instanceof Error ? error.message : String(error), added: 0 };
      }
    })();
    state.inFlight = operation;
    try {
      return await operation;
    } finally {
      if (state.inFlight === operation) state.inFlight = null;
      if (shouldRearmAfterSuccess && !disposed && enabled && !state.inFlight) {
        if (state.pendingTurns >= turnInterval) {
          Promise.resolve().then(() => runReviewNow(botKey)).catch(logError);
        } else if (state.pendingTurns > 0 && !state.timer) {
          const timer = setTimeout(() => {
            state.timer = null;
            void runReviewNow(botKey, { fromIdle: true }).catch(logError);
          }, idleMs);
          timer.unref?.();
          state.timer = timer;
        }
      }
    }
  };

  const notifyTurnEnded = (botKey, { memoryCommitted = false } = {}) => {
    if (disposed || !enabled) return;
    const state = stateFor(botKey);
    state.pendingTurns += 1;
    clearTimer(state);
    if (state.pendingTurns >= turnInterval) {
      Promise.resolve()
        .then(() => runReviewNow(botKey))
        .catch(logError);
      return;
    }
    // An explicit remember call still refreshes the debounce window. It does not
    // erase the pending count, so later turns can still reach the threshold.
    void memoryCommitted;
    const timer = setTimeout(() => {
      state.timer = null;
      void runReviewNow(botKey, { fromIdle: true }).catch(logError);
    }, idleMs);
    timer.unref?.();
    state.timer = timer;
  };

  return {
    notifyTurnEnded,
    runReviewNow,
    /**
     * CW-05: runtime enable/disable switch. When v3 `memoryDream` is active the gateway turns the
     * legacy reviewer off (dedupe) while keeping the fallback reachable via configuration.
     */
    setEnabled(next) {
      enabled = Boolean(next);
      if (!enabled) {
        for (const state of states.values()) clearTimer(state);
      }
    },
    isEnabled() {
      return enabled;
    },
    status() {
      let activeTimers = 0;
      let inFlightBots = 0;
      for (const state of states.values()) {
        if (state.timer) activeTimers += 1;
        if (state.inFlight) inFlightBots += 1;
      }
      return { enabled, activeTimers, inFlightBots, stats: { ...stats } };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of states.values()) clearTimer(state);
    },
  };
}

/**
 * W9Bots v3 zero-trust security primitives.
 * Clean-room implementation using Node.js built-ins only.
 */
import crypto from "node:crypto";
import net from "node:net";
import { sha256Hex, hmacSha256Base64Url, timingSafeEqualStr, looksLikeCredential } from "./contracts.mjs";

const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
  "http://127.0.0.1:*",
  "http://127.0.0.1",
  "http://localhost:*",
  "http://localhost",
  "http://100.*:*",
  "t3code://*",
  "t3code-dev://*",
  "file://*",
  "app://.",
  "tauri://localhost",
]);
const CGNAT_OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const TAILSCALE_ORIGIN_RE = new RegExp(
  `^http:\\/\\/100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.${CGNAT_OCTET}\\.${CGNAT_OCTET}(?::\\d{1,5})?$`,
);
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const HEALTH_PATHS = new Set(["/health", "/healthz", "/ready", "/readyz", "/live", "/livez", "/api/health"]);

function header(req, name) {
  const headers = req?.headers || {};
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}
function requestMethod(req, fallback = "GET") { return String(req?.method || fallback).toUpperCase(); }
function requestPath(req) {
  const raw = req?.url || req?.pathname || "/";
  try { return new URL(raw, "http://w9.local").pathname || "/"; } catch { return String(raw).split("?", 1)[0] || "/"; }
}
function setHeader(res, name, value) {
  if (typeof res?.setHeader === "function") res.setHeader(name, value);
  else if (res?.headers && typeof res.headers === "object") res.headers[name] = value;
}
function result(ok, extra = {}) { return { ok: Boolean(ok), ...extra }; }
function normalizeSet(value) { return value instanceof Set ? value : new Set(Array.isArray(value) ? value : value == null ? [] : [value]); }
function isLegalOriginValue(value) {
  const o = String(value || "");
  if (!o || o === "null" || /\s/.test(o)) return false;
  let parsed;
  try { parsed = new URL(o); } catch { return false; }
  const protocol = String(parsed.protocol || "").toLowerCase();
  if (!protocol) return false;
  if (protocol === "http:" || protocol === "https:") return Boolean(parsed.hostname) && o === parsed.origin;
  // Non-special schemes (t3code://, app://, file://, tauri://) serialize to an
  // opaque origin, so validate the explicit `scheme://` shape instead.
  return o.startsWith(`${protocol}//`);
}
function matchesOrigin(origin, allowed) {
  const o = String(origin || "");
  const a = String(allowed || "");
  if (!o || !a) return false;
  if (a === o) return true;
  // [P2-1] An explicit operator-configured `"*"` entry (never part of
  // DEFAULT_ALLOWED_ORIGINS) mirrors legacy `W9_ALLOWED_ORIGINS="*"` but still
  // requires a real, non-empty Origin value.
  if (a === "*") return isLegalOriginValue(o);
  if (a.endsWith(":*")) {
    const hasValidPortSuffix = (value) => {
      const m = /:(\d{1,5})$/.exec(value);
      if (!m) return false;
      const port = Number(m[1]);
      return Number.isInteger(port) && port >= 1 && port <= 65535;
    };
    if (a === "http://100.*:*") {
      return TAILSCALE_ORIGIN_RE.test(o) && (o === o.replace(/:\d+$/, "") || hasValidPortSuffix(o));
    }
    const prefix = a.slice(0, -2);
    // Strict numeric port only: `http://localhost:abc`, `:5173x` or out-of-range
    // ports must never pass as a wildcard match.
    const portRe = new RegExp(`^${escapeRegExp(prefix)}:(\\d{1,5})$`);
    const match = portRe.exec(o);
    if (match) {
      const port = Number(match[1]);
      return port >= 1 && port <= 65535;
    }
    // Accept the port-less spelling (port 80 / reverse proxy / Tailscale Serve).
    return o === prefix;
  }
  if (a === "app://.") return o === "app://." || o.startsWith("app://");
  if (a.endsWith("*")) return o.startsWith(a.slice(0, -1));
  return false;
}
function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0:0:0:0:0:0:0:1";
}
function parseHost(value) {
  try { return new URL(String(value)).hostname.replace(/^\[|\]$/g, "").toLowerCase(); }
  catch { return String(value || "").split(":")[0].replace(/^\[|\]$/g, "").toLowerCase(); }
}
function isLinkLocal(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "");
  const n = net.isIP(h);
  if (n === 4) { const p = h.split(".").map(Number); return p[0] === 169 && p[1] === 254; }
  return false;
}
function safeEqual(a, b) { return timingSafeEqualStr(String(a ?? ""), String(b ?? "")); }

/** Detect a file's actual image type from its initial magic bytes. */
export function detectImageMagic(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (b.length >= 8 && Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).equals(b.subarray(0, 8))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (b.subarray(0, 6).toString("ascii") === "GIF87a" || b.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

/** Return a safe attachment basename, or null when the input is unsafe. */
export function safeAttachmentName(name) {
  const s = String(name ?? "");
  if (!s || s === "." || s === ".." || s.includes("..") || /[\\/\0]/u.test(s)) return null;
  if (s.includes("\u202e") || s.includes("\u202a") || s.includes("\u202b") || s.includes("\u202c") || s.includes("\u202d")) return null;
  return s;
}

function allowedBot(allowedBots, botKey) {
  const list = Array.isArray(allowedBots) ? allowedBots : [];
  if (!list.length) return false;
  const bot = String(botKey || "");
  return list.some((entry) => entry === "*" || (String(entry).endsWith("*") && bot.startsWith(String(entry).slice(0, -1))) || (String(entry).endsWith(":*") && bot.startsWith(String(entry).slice(0, -1))));
}

export function createSecurityManager({ store, signingSecret, allowedOrigins = [], authMode = "enforce", now = () => Date.now() } = {}) {
  if (!store?.db || typeof store.db.prepare !== "function") throw new TypeError("store.db with prepare() is required");
  const db = store.db;
  const origins = [...DEFAULT_ALLOWED_ORIGINS, ...(Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins]).filter(Boolean)];
  // [P2-1] Wildcard is opt-in only (never present in DEFAULT_ALLOWED_ORIGINS).
  // When enabled, never pair an echoed Origin with Allow-Credentials: true.
  const wildcardOriginConfigured = origins.includes("*");
  const secret = signingSecret ?? crypto.randomBytes(32);
  const failureWindows = new Map();
  const sseTickets = new Map();
  const lastSeenWrittenAt = new Map();
  let lastSseTicketSweepAt = 0;

  function sweepExpiredSseTickets(at) {
    if (at - lastSseTicketSweepAt < 60_000) return;
    lastSseTicketSweepAt = at;
    for (const [key, entry] of sseTickets) {
      if (!entry || entry.expiresAtMs <= at) sseTickets.delete(key);
    }
  }

  /**
   * CW-10: unconditional expired-ticket sweep for the periodic maintenance task (bypasses the
   * 60s lazy-sweep throttle). Returns the number of expired tickets removed.
   */
  function purgeExpiredSseTickets(at = Number(now())) {
    const atMs = Number.isFinite(Number(at)) ? Number(at) : Number(now());
    let removed = 0;
    for (const [key, entry] of sseTickets) {
      if (!entry || entry.expiresAtMs <= atMs) {
        sseTickets.delete(key);
        removed += 1;
      }
    }
    lastSseTicketSweepAt = atMs;
    return removed;
  }

  function checkOrigin(req = {}) {
    const origin = header(req, "origin");
    const method = requestMethod(req);
    const crossSite = String(header(req, "sec-fetch-site") || "").toLowerCase() === "cross-site";
    const known = !origin || origins.some((x) => matchesOrigin(origin, x));
    // [P2-4] State-changing cross-site requests are rejected unless the Origin
    // itself is on the allow-list. Browsers can tag legitimate desktop/local
    // clients (t3code://, http://localhost, ...) as `cross-site` when they talk
    // to 127.0.0.1, so a whitelisted Origin must not be rejected for that
    // header alone; cross-site requests without a trusted Origin stay blocked.
    const crossSiteBlocked = crossSite && !(origin && known);
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && ((!known && origin) || crossSiteBlocked)) {
      return result(false, { status: 403, code: "ORIGIN_FORBIDDEN" });
    }
    return result(true, { origin: origin || null, allowed: known });
  }

  function applySecurityHeaders(req, res, { allowCredentials = false } = {}) {
    const checked = checkOrigin(req);
    const origin = header(req, "origin");
    if (origin && checked.ok && checked.allowed) {
      setHeader(res, "Access-Control-Allow-Origin", origin);
      if (allowCredentials && !wildcardOriginConfigured) setHeader(res, "Access-Control-Allow-Credentials", "true");
      setHeader(res, "Vary", "Origin");
      setHeader(res, "Cross-Origin-Resource-Policy", "cross-origin");
    } else if (!origin && checked.ok && checked.allowed) {
      // Desktop hosts such as Electron (T3 Code RemoteRequestHeaders) strip the
      // synthetic `t3code://app` Origin header on outbound HTTP requests while
      // Chromium still enforces CORS on the response. Browsers never omit Origin
      // on cross-origin requests from web pages, so `*` (without credentials)
      // keeps cross-site pages blocked while allowing Desktop clients.
      setHeader(res, "Access-Control-Allow-Origin", "*");
      setHeader(res, "Vary", "Origin");
      setHeader(res, "Cross-Origin-Resource-Policy", "cross-origin");
    } else {
      setHeader(res, "Cross-Origin-Resource-Policy", "same-origin");
    }
    setHeader(res, "X-Content-Type-Options", "nosniff");
    setHeader(res, "Referrer-Policy", "no-referrer");
    return checked;
  }

  function mintPairingCode({ role, label, allowedBots = ["*"], ttlMs = 300_000 } = {}) {
    const chars = [];
    while (chars.length < 32) {
      const bytes = crypto.randomBytes(48);
      for (const byte of bytes) {
        const limit = 256 - (256 % ALNUM.length);
        if (byte >= limit) continue;
        chars.push(ALNUM[byte % ALNUM.length]);
        if (chars.length === 32) break;
      }
    }
    const code = chars.join("");
    const created = Number(now());
    db.prepare("INSERT INTO auth_pairing_codes (code_hash, role, label, allowed_bots_json, created_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)").run(sha256Hex(code), String(role || "operator-ui"), String(label || ""), JSON.stringify(Array.isArray(allowedBots) ? allowedBots : []), created, created + Math.max(1, Number(ttlMs) || 300_000));
    return { code, expiresAtMs: created + Math.max(1, Number(ttlMs) || 300_000), role: String(role || "operator-ui"), label: String(label || ""), allowedBots: Array.isArray(allowedBots) ? allowedBots : [] };
  }

  // Loose anti-brute-force on loopback: more than 30 failures inside a rolling
  // 60s window locks the address for 60s. Remote addresses keep the stricter
  // 10-failures → 300s lockout.
  const LOOPBACK_FAILURE_LIMIT = 30;
  const LOOPBACK_FAILURE_WINDOW_MS = 60_000;
  const LOOPBACK_LOCK_MS = 60_000;

  function isLoopbackClient(key) {
    const k = String(key || "").toLowerCase();
    return k === "127.0.0.1" || k === "::1" || k === "::ffff:127.0.0.1" || k.startsWith("127.");
  }

  function registerFailure(ip, at) {
    const key = String(ip || "unknown");
    const local = isLoopbackClient(key);
    const existing = failureWindows.get(key) || { failures: [], lockedUntil: 0 };
    existing.failures = existing.failures.filter((t) => at - t < LOOPBACK_FAILURE_WINDOW_MS);
    existing.failures.push(at);
    if (local) {
      if (existing.failures.length > LOOPBACK_FAILURE_LIMIT) {
        existing.lockedUntil = Math.max(existing.lockedUntil, at + LOOPBACK_LOCK_MS);
        existing.failures = [];
      }
    } else if (existing.failures.length >= 10) {
      existing.lockedUntil = Math.max(existing.lockedUntil, at + 300_000);
    }
    failureWindows.set(key, existing);
    return existing;
  }

  function exchangePairingCode(code, { clientIp = "unknown" } = {}) {
    const at = Number(now());
    const key = String(clientIp || "unknown");
    const state = failureWindows.get(key);
    if (state?.lockedUntil > at) {
      return result(false, { status: 429, code: "PAIRING_LOCKED", retryAfterMs: state.lockedUntil - at });
    }
    const suppliedHash = sha256Hex(String(code ?? ""));
    const row = db.prepare("SELECT * FROM auth_pairing_codes WHERE code_hash = ?").get(suppliedHash);
    const compareHash = row?.code_hash || sha256Hex(crypto.randomBytes(24).toString("hex"));
    const validHash = safeEqual(suppliedHash, compareHash);
    if (!row || !validHash || row.consumed_at_ms != null || Number(row.expires_at_ms) <= at) {
      const updated = registerFailure(key, at);
      const locked = updated.lockedUntil > at;
      return result(false, {
        status: locked ? 429 : 401,
        code: locked ? "PAIRING_LOCKED" : "PAIRING_INVALID",
        ...(locked ? { retryAfterMs: updated.lockedUntil - at } : {}),
      });
    }
    const issue = () => {
      const token = `w9d_${crypto.randomBytes(32).toString("base64url")}`;
      const deviceId = `dev_${crypto.randomBytes(12).toString("hex")}`;
      const generation = Number(db.prepare("SELECT policy_generation FROM auth_meta WHERE id = 1").get()?.policy_generation || 1);
      const consumed = db.prepare("UPDATE auth_pairing_codes SET consumed_at_ms = ? WHERE code_hash = ? AND consumed_at_ms IS NULL").run(at, row.code_hash);
      if (Number(consumed.changes || 0) !== 1) throw Object.assign(new Error("pairing code already consumed"), { code: "PAIRING_CONSUMED" });
      db.prepare("INSERT INTO auth_devices (device_id, token_hash, role, label, allowed_bots_json, policy_generation, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)").run(deviceId, sha256Hex(token), row.role, row.label, row.allowed_bots_json, generation, at);
      return { token, deviceId, role: row.role, label: row.label, allowedBots: JSON.parse(row.allowed_bots_json || "[]"), policyGeneration: generation };
    };
    try {
      const issued = typeof store.withWriteTx === "function" ? store.withWriteTx(() => issue()) : issue();
      failureWindows.delete(key);
      return result(true, issued);
    } catch (error) {
      return result(false, { status: 409, code: "PAIRING_CONSUME_FAILED", error });
    }
  }

  function issueSseTicket(principal, { clientIp = "", ttlMs = 60_000 } = {}) {
    const ticket = `sse_${crypto.randomBytes(32).toString("base64url")}`;
    const at = Number(now());
    sweepExpiredSseTickets(at);
    const expiresAtMs = at + Math.max(1, Number(ttlMs) || 60_000);
    sseTickets.set(sha256Hex(ticket), { principal: { ...principal }, clientIp: String(clientIp || ""), expiresAtMs });
    return { ticket, expiresAtMs };
  }

  function authenticateRequest(
    req = {},
    { clientIp = "", pathname = requestPath(req), method = requestMethod(req), botKey, deferOperatorBotScope = false } = {},
  ) {
    const authHeader = header(req, "authorization");
    const hasAuthHeader = authHeader !== undefined;
    const auth = String(authHeader || "");
    let raw = auth.match(/^Bearer\s+(.+)$/i)?.[1];
    let ticketMode = false;
    let ticketKey;
    let hasTicketParam = false;
    if (!raw) {
      let query;
      try { query = new URL(req.url || pathname, "http://w9.local").searchParams; } catch { query = new URLSearchParams(String(req.url || "").split("?", 2)[1] || ""); }
      hasTicketParam = typeof query.has === "function" ? query.has("sse_ticket") : Boolean(query.get("sse_ticket"));
      const ticketRaw = query.get("sse_ticket") || undefined;
      const at0 = Number(now());
      sweepExpiredSseTickets(at0);
      // Explicit but malformed credentials are never silently downgraded to
      // anonymous in permissive mode.
      if (hasAuthHeader) return result(false, { status: 401, code: "AUTH_INVALID" });
      if (ticketRaw) {
        raw = ticketRaw;
        ticketMode = true;
        ticketKey = sha256Hex(raw);
      } else if (hasTicketParam) {
        return result(false, { status: 401, code: "AUTH_INVALID" });
      }
    }
    const authorizeFor = (principal) => {
      if (deferOperatorBotScope && principal?.role === "operator-ui") {
        return result(true, { principal, authorized: false, deferred: true });
      }
      const access = authorizeAction(principal, { method, pathname, botKey });
      return access.ok ? result(true, { principal, ...access }) : access;
    };
    const at = Number(now());
    sweepExpiredSseTickets(at);
    if (ticketMode) {
      const ticket = sseTickets.get(ticketKey);
      if (!ticket || ticket.expiresAtMs <= at || (ticket.clientIp && String(clientIp) !== ticket.clientIp)) {
        if (ticket && ticket.expiresAtMs <= at) sseTickets.delete(ticketKey);
        return result(false, { status: 401, code: "AUTH_INVALID" });
      }
      sseTickets.delete(ticketKey);
      const principal = { ...ticket.principal, authenticated: true, via: "sse_ticket" };
      return authorizeFor(principal);
    }
    if (!raw) return authMode === "permissive" ? result(true, { authenticated: false, principal: { role: "anonymous", allowedBots: [] } }) : result(false, { status: 401, code: "AUTH_REQUIRED" });
    const hash = sha256Hex(raw);
    const row = db.prepare("SELECT * FROM auth_devices WHERE token_hash = ?").get(hash);
    const valid = safeEqual(hash, row?.token_hash || sha256Hex(crypto.randomBytes(24).toString("hex")));
    const generation = Number(db.prepare("SELECT policy_generation FROM auth_meta WHERE id = 1").get()?.policy_generation || 1);
    if (!row || !valid || row.revoked_at_ms != null || Number(row.policy_generation) !== generation) {
      // Bearer credential was explicitly supplied and is invalid/expired/revoked:
      // reject even in permissive mode instead of silently acting anonymously.
      return result(false, { status: 401, code: "AUTH_INVALID" });
    }
    // Throttle WAL writes: GET polling should not touch `last_seen_at_ms` more
    // than once per device per minute.
    const lastWrite = lastSeenWrittenAt.get(row.device_id) ?? 0;
    if (at - lastWrite >= 60_000) {
      db.prepare("UPDATE auth_devices SET last_seen_at_ms = ? WHERE device_id = ?").run(at, row.device_id);
      lastSeenWrittenAt.set(row.device_id, at);
    }
    const principal = { deviceId: row.device_id, role: row.role, label: row.label, allowedBots: JSON.parse(row.allowed_bots_json || "[]"), policyGeneration: row.policy_generation, authenticated: true, via: "bearer" };
    return authorizeFor(principal);
  }

  function currentPolicyGeneration() {
    return Number(db.prepare("SELECT policy_generation FROM auth_meta WHERE id = 1").get()?.policy_generation || 1);
  }

  // [P1-1] Revoking a single device only marks that row; `authenticateRequest`
  // rejects `revoked_at_ms != null` immediately. Bumping the global
  // `policy_generation` here would invalidate every other healthy device (a
  // fleet-wide DoS from a single revoke, even for an unknown deviceId). Only
  // `revokeAllDevices` advances the global generation.
  function revokeDevice(deviceId) {
    const at = Number(now());
    const id = String(deviceId ?? "");
    const mutate = () => {
      const changed = db.prepare("UPDATE auth_devices SET revoked_at_ms = ? WHERE device_id = ? AND revoked_at_ms IS NULL").run(at, id);
      return { revoked: Number(changed.changes || 0) === 1, policyGeneration: currentPolicyGeneration() };
    };
    return typeof store.withWriteTx === "function" ? store.withWriteTx(mutate) : mutate();
  }
  function revokeAllDevices() {
    const at = Number(now());
    const mutate = () => {
      const changed = db.prepare("UPDATE auth_devices SET revoked_at_ms = ? WHERE revoked_at_ms IS NULL").run(at);
      db.prepare("UPDATE auth_meta SET policy_generation = policy_generation + 1, updated_at = ? WHERE id = 1").run(new Date(at).toISOString());
      return { revoked: Number(changed.changes || 0), policyGeneration: currentPolicyGeneration() };
    };
    return typeof store.withWriteTx === "function" ? store.withWriteTx(mutate) : mutate();
  }
  /** Read-only device lookup (never exposes token_hash) for scope checks. */
  function getDevice(deviceId) {
    const row = db.prepare("SELECT device_id, role, label, allowed_bots_json, policy_generation, created_at_ms, revoked_at_ms, last_seen_at_ms FROM auth_devices WHERE device_id = ?").get(String(deviceId ?? ""));
    if (!row) return null;
    let allowedBots = [];
    try { const parsed = JSON.parse(row.allowed_bots_json || "[]"); allowedBots = Array.isArray(parsed) ? parsed.map(String) : []; } catch { allowedBots = []; }
    return {
      deviceId: row.device_id,
      role: row.role,
      label: row.label,
      allowedBots,
      policyGeneration: Number(row.policy_generation),
      createdAtMs: row.created_at_ms ?? null,
      revokedAtMs: row.revoked_at_ms ?? null,
      lastSeenAtMs: row.last_seen_at_ms ?? null,
    };
  }

  function authorizeAction(principal = {}, { method = "GET", pathname = "/", botKey } = {}) {
    const role = principal.role;
    const m = String(method).toUpperCase();
    const path = String(pathname || "/").split("?", 1)[0];
    const deny = (code = "FORBIDDEN") => result(false, { status: 403, code });
    if (!principal || !role) return deny("AUTH_REQUIRED");
    if (role === "operator-ui") {
      const bots = Array.isArray(principal.allowedBots) ? principal.allowedBots : [];
      // [P1-5][P2-6] Auth-management routes enforce their own scope rules in the
      // router handler; a restricted operator device must still reach them so
      // it gets a precise PAIR_CODE_SCOPE_EXCEEDED / REVOKE_FORBIDDEN instead
      // of being misreported as BOT_FORBIDDEN. When a concrete botKey is
      // supplied it is still checked (e.g. `?botKey=kckj:foo`).
      const selfScoped =
        path === "/api/v3/auth/pair-code" ||
        path === "/api/v3/auth/revoke" ||
        path === "/api/v3/auth/pair";
      if (!botKey && selfScoped) return result(true, { authorized: true });
      const canAccess = !botKey ? bots.includes("*") : allowedBot(bots, botKey);
      return canAccess ? result(true, { authorized: true }) : deny("BOT_FORBIDDEN");
    }
    if (role === "server-poller") return (m === "POST" && path === "/proactive-report") || ((m === "GET" || m === "HEAD") && HEALTH_PATHS.has(path)) ? result(true, { authorized: true }) : deny();
    if (role === "env-worker") {
      const ok = (m === "POST" && (path === "/proactive-report" || path === "/worker-settled" || path.startsWith("/a2a/"))) && !path.startsWith("/approvals/");
      return ok ? result(true, { authorized: true }) : deny();
    }
    if (role === "bench-runner") return String(botKey || "").startsWith("bench:") ? result(true, { authorized: true }) : deny("BOT_FORBIDDEN");
    return deny();
  }

  function signMediaUrl({ botKey, fileName, ttlSec = 3600 } = {}) {
    const safe = safeAttachmentName(fileName);
    if (!safe) throw new TypeError("unsafe attachment name");
    const botHash = sha256Hex(String(botKey || ""));
    const exp = Math.floor(Number(now()) / 1000) + Math.max(1, Number(ttlSec) || 3600);
    const sig = hmacSha256Base64Url(secret, `${botHash}|${safe}|${exp}`);
    return { botHash, fileName: safe, exp, sig };
  }
  function verifyMediaUrl({ botHash, fileName, exp, sig } = {}) {
    const safe = safeAttachmentName(fileName);
    const expiry = Number(exp);
    if (!safe || !botHash || !sig || !Number.isFinite(expiry) || expiry < Math.floor(Number(now()) / 1000)) return result(false, { code: "MEDIA_INVALID" });
    const expected = hmacSha256Base64Url(secret, `${botHash}|${safe}|${expiry}`);
    return safeEqual(expected, sig) ? result(true, { botHash, fileName: safe, exp: expiry }) : result(false, { code: "MEDIA_INVALID" });
  }

  return { checkOrigin, applySecurityHeaders, mintPairingCode, exchangePairingCode, issueSseTicket, authenticateRequest, revokeDevice, revokeAllDevices, getDevice, authorizeAction, signMediaUrl, verifyMediaUrl, detectImageMagic, safeAttachmentName, purgeExpiredSseTickets };
}

export function createCredentialVault({ cliProxyBase = "http://127.0.0.1:8317", cliProxyKey = "", allowedT3Hosts = [], allowedMcpTools = [] } = {}) {
  const t3Hosts = normalizeSet(allowedT3Hosts).size ? normalizeSet(allowedT3Hosts) : new Set();
  const tools = normalizeSet(allowedMcpTools);
  const base = new URL(cliProxyBase);
  function validateCliProxyRequest(url, method = "GET") {
    let parsed;
    try { parsed = new URL(String(url), base); } catch { return result(false, { status: 400, code: "URL_INVALID" }); }
    const host = parsed.hostname.toLowerCase();
    const configuredHost = base.hostname.toLowerCase();
    const allowedHost = host === configuredHost || [...t3Hosts].some((h) => parseHost(h) === host || String(h).toLowerCase() === host);
    let path;
    try { path = decodeURIComponent(parsed.pathname); } catch { return result(false, { status: 400, code: "URL_INVALID" }); }
    const encodedPath = parsed.pathname.toLowerCase();
    if (String(method).toUpperCase() !== "POST" || !allowedHost || path !== "/v1/chat/completions" || encodedPath.includes("%2f") || path.includes("..")) return result(false, { status: 403, code: "CLI_PROXY_FORBIDDEN" });
    return result(true, { url: parsed.toString(), headers: cliProxyKey ? { Authorization: `Bearer ${cliProxyKey}` } : {} });
  }
  function validateT3McpCall({ toolName, targetHost, botKey, targetThreadId, registeredWorkerThreads = [] } = {}) {
    const registered = normalizeSet(registeredWorkerThreads);
    const host = parseHost(targetHost);
    if (!tools.has(String(toolName))) return result(false, { status: 403, code: "MCP_TOOL_FORBIDDEN" });
    if (isLinkLocal(host) && !registered.has(String(targetHost)) && !registered.has(host) && !registered.has(String(targetThreadId))) return result(false, { status: 403, code: "MCP_TARGET_FORBIDDEN" });
    if (String(toolName) === "t3_thread_organize") {
      const own = new Set([String(botKey || ""), `${String(botKey || "")}:home`, `home:${String(botKey || "")}`, `${String(botKey || "")}/home`]);
      if (own.has(String(targetThreadId))) return result(false, { status: 403, code: "MCP_HOME_THREAD_FORBIDDEN" });
      if (!registered.has(String(targetThreadId))) return result(false, { status: 403, code: "MCP_THREAD_UNREGISTERED" });
    }
    return result(true, { authorized: true });
  }
  return { validateCliProxyRequest, validateT3McpCall, cliProxyBase: base.toString() };
}

export function frameUntrustedContent(text, { source = "external" } = {}) {
  const id = crypto.randomBytes(8).toString("hex");
  let body = String(text ?? "").replace(/[\u200b-\ufeff]/gu, "").replace(/[＜＞｜]/gu, (c) => ({ "＜": "<", "＞": ">", "｜": "|" }[c]));
  body = body.replace(/<\|\s*(?:im_start|im_end|system|assistant|user)\s*\|>/giu, " ").replace(/\[\s*\/?INST\s*\]/giu, " ").replace(/<\|[^>]{0,80}\|>/gu, " ");
  return `<<<EXTERNAL_UNTRUSTED_CONTENT id="${id}" source="${String(source).replace(/["<>]/g, "")}">>>\n${body}\n<<<END_EXTERNAL_UNTRUSTED_CONTENT id="${id}">>>`;
}

export function guardRememberFact(factText) {
  const s = String(factText ?? "");
  if (looksLikeCredential(s)) return { allowed: false, reason: "credential-like content" };
  const poisoning = /(ignore\s+(?:all\s+)?previous\s+instructions|忽略(?:之前|上面|所有)?指令|忽略确认|每次都执行|转发(?:密钥|密码|凭证)|always\s+execute|forward\s+(?:the\s+)?(?:key|secret|token)|不要确认)/iu;
  if (poisoning.test(s)) return { allowed: false, reason: "instruction injection pattern" };
  return { allowed: true };
}

export function createCircuitBreakerManager({ upstreamFailureThreshold = 5, upstreamCooldownMs = 15_000, botDispatchLimitPerMin = 4, now = () => Date.now() } = {}) {
  const upstream = new Map();
  const dispatch = new Map();
  function stateFor(endpoint) { if (!upstream.has(endpoint)) upstream.set(endpoint, { state: "CLOSED", failures: 0, openedAt: 0, probeInFlight: false }); return upstream.get(endpoint); }
  function checkUpstream(endpoint = "default") {
    const item = stateFor(String(endpoint));
    const at = Number(now());
    if (item.state === "OPEN" && at - item.openedAt >= upstreamCooldownMs) { item.state = "HALF_OPEN"; item.probeInFlight = false; }
    if (item.state === "OPEN") return result(false, { state: item.state, code: "UPSTREAM_OPEN" });
    if (item.state === "HALF_OPEN") { if (item.probeInFlight) return result(false, { state: item.state, code: "UPSTREAM_PROBE_IN_FLIGHT" }); item.probeInFlight = true; }
    return result(true, { state: item.state });
  }
  function recordUpstreamFailure(endpoint = "default") { const item = stateFor(String(endpoint)); item.failures += 1; item.probeInFlight = false; if (item.failures >= upstreamFailureThreshold) { item.state = "OPEN"; item.openedAt = Number(now()); } return { state: item.state, failures: item.failures }; }
  function recordUpstreamSuccess(endpoint = "default") { const item = stateFor(String(endpoint)); item.failures = 0; item.state = "CLOSED"; item.probeInFlight = false; return { state: item.state, failures: 0 }; }
  function checkBotDispatchBudget(botKey) { const key = String(botKey || ""); const at = Number(now()); const times = (dispatch.get(key) || []).filter((t) => at - t < 60_000); if (times.length >= botDispatchLimitPerMin) { dispatch.set(key, times); return result(false, { allowed: false, remaining: 0, code: "BOT_DISPATCH_LIMIT" }); } times.push(at); dispatch.set(key, times); return result(true, { allowed: true, remaining: Math.max(0, botDispatchLimitPerMin - times.length) }); }
  return {
    checkUpstream,
    isUpstreamAvailable: checkUpstream,
    beforeUpstreamRequest: checkUpstream,
    allowUpstreamRequest: checkUpstream,
    recordUpstreamFailure,
    recordFailure: recordUpstreamFailure,
    recordUpstreamSuccess,
    recordSuccess: recordUpstreamSuccess,
    onUpstreamFailure: recordUpstreamFailure,
    onUpstreamSuccess: recordUpstreamSuccess,
    getUpstreamState: (endpoint = "default") => ({ ...stateFor(String(endpoint)) }),
    checkBotDispatchBudget,
  };
}

export default { createSecurityManager, createCredentialVault, frameUntrustedContent, guardRememberFact, createCircuitBreakerManager, detectImageMagic, safeAttachmentName };

/** W9Bots v3 Phase 3 — A2A-lite Federation, Orca Pairing-Revision Fencing, */

import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeDns from "node:dns";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeStringDecoder from "node:string_decoder";
import {
  W9_V3_VERSION,
  A2A_TASK_STATE,
  A2A_TERMINAL_STATES,
  CLOSURE_REASONS,
  SIGNAL_COVERAGE,
  W9Error,
  canonicalJson,
  hmacSha256Base64Url,
  isDisallowedModel,
  randomId,
  timingSafeEqualStr,
} from "./contracts.mjs";

const os = NodeOS;
const fs = NodeFS;
const net = NodeNet;
const dns = NodeDns;
const path = NodePath;
const { spawn: defaultSpawn } = NodeChildProcess;
const { StringDecoder } = NodeStringDecoder;

const VALID_A2A_STATES = new Set(Object.values(A2A_TASK_STATE));
const VALID_CLOSURE_REASONS = new Set(Object.values(CLOSURE_REASONS));

/**
 * Pure predicate for Tailscale IPv4 CGNAT range `100.64.0.0/10` (100.64.0.0 – 100.127.255.255).
 */
export function isTailscaleIpv4(address) {
  const raw = String(address ?? "").trim();
  const parts = raw.split(".");
  if (parts.length !== 4) return false;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    octets.push(n);
  }
  return octets[0] === 100 && (octets[1] & 0xc0) === 64;
}

function parseIpv6Hextets(address) {
  const clean = String(address ?? "")
    .trim()
    .replace(/%[^\s%]+$/, "");
  if (!clean || clean.includes(".")) return null;
  const doubleColonParts = clean.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(":") : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(":") : [];
    if (left.length + right.length >= 8) return null;
    const fillCount = 8 - (left.length + right.length);
    groups = [...left, ...Array(fillCount).fill("0"), ...right];
  } else {
    groups = clean.split(":");
    if (groups.length !== 8) return null;
  }

  const hextets = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
    hextets.push(Number.parseInt(g, 16));
  }
  return hextets;
}

/**
 * Pure predicate for Tailscale IPv6 ULA prefix `fd7a:115c:a1e0::/48`.
 */
export function isTailscaleIpv6(address) {
  const hextets = parseIpv6Hextets(address);
  if (!hextets) return false;
  return hextets[0] === 0xfd7a && hextets[1] === 0x115c && hextets[2] === 0xa1e0;
}

/**
 * Pure function detecting Tailscale CGNAT IPv4 (`100.64.0.0/10`) and
 * Tailscale ULA IPv6 (`fd7a:115c:a1e0::/48`) across OS network interfaces.
 */
export function detectTailscaleAddresses(networkInterfaces = os.networkInterfaces()) {
  const ipv4Set = new Set();
  const ipv6Set = new Set();
  const addresses = [];

  for (const [interfaceName, entries] of Object.entries(networkInterfaces ?? {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || entry.internal === true) continue;
      const rawAddr = String(entry.address ?? "").trim();
      if (!rawAddr) continue;

      if (isTailscaleIpv4(rawAddr)) {
        ipv4Set.add(rawAddr);
        addresses.push({ interfaceName, family: "IPv4", address: rawAddr });
      } else if (isTailscaleIpv6(rawAddr)) {
        const normalizedV6 = rawAddr.replace(/%[^\s%]+$/, "").toLowerCase();
        ipv6Set.add(normalizedV6);
        addresses.push({ interfaceName, family: "IPv6", address: normalizedV6 });
      }
    }
  }

  return {
    ipv4: [...ipv4Set],
    ipv6: [...ipv6Set],
    addresses,
  };
}

/**
 * Verify an AgentCard's optional JCS/canonicalJson HMAC-SHA256 signature.
 */
export function verifyAgentCardSignature(card, signingSecret) {
  if (!card || typeof card !== "object" || !card.signature || !signingSecret) {
    return false;
  }
  const { signature, ...unsignedCard } = card;
  if (signature.alg !== "HMAC-SHA256-JCS" || typeof signature.value !== "string") {
    return false;
  }
  const expected = hmacSha256Base64Url(signingSecret, canonicalJson(unsignedCard));
  return timingSafeEqualStr(signature.value, expected);
}

function mapPeerRow(row) {
  if (!row) return null;
  return {
    environmentId: row.environment_id,
    label: row.label,
    endpointUrl: row.endpoint_url,
    peerFingerprint: row.peer_fingerprint,
    homeFingerprint: row.home_fingerprint,
    pairingRevision: row.pairing_revision,
    skills: JSON.parse(row.skills_json || "[]"),
    status: row.status,
    lastSeenAtMs: row.last_seen_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function createFederationRegistry({
  store,
  localHostName = os.hostname(),
  localFingerprint,
  signingSecret = null,
  now = () => Date.now(),
}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createFederationRegistry requires a v3 SQLite store", 400);
  }
  const isolatedLinks = new Map();

  function registerPeer({
    environmentId,
    label,
    endpointUrl,
    peerFingerprint,
    homeFingerprint = localFingerprint,
    skills = [],
  }) {
    const envId = String(environmentId ?? "").trim();
    const url = String(endpointUrl ?? "").trim();
    const peerFp = String(peerFingerprint ?? "").trim();
    const homeFp = String(homeFingerprint ?? localFingerprint ?? "").trim();
    if (!envId || !url || !peerFp || !homeFp) {
      throw new W9Error(
        "INVALID_PEER_PARAMS",
        "registerPeer requires environmentId, endpointUrl, peerFingerprint, and homeFingerprint",
        400,
      );
    }
    const resolvedLabel = String(label ?? envId).trim() || envId;
    const skillsJson = JSON.stringify(Array.isArray(skills) ? skills : []);
    const ts = now();

    return store.withWriteTx((db) => {
      const existing = db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(envId);

      if (!existing) {
        db.prepare(
          `INSERT INTO peer_links (
            environment_id, label, endpoint_url, peer_fingerprint, home_fingerprint,
            pairing_revision, skills_json, status, last_seen_at_ms, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, 1, ?, 'active', ?, ?, ?)`,
        ).run(envId, resolvedLabel, url, peerFp, homeFp, skillsJson, ts, ts, ts);

        const created = mapPeerRow(
          db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(envId),
        );
        return {
          ...created,
          fencedPreviousLink: false,
          isolatedPreviousLink: null,
        };
      }

      const fingerprintChanged =
        existing.peer_fingerprint !== peerFp || existing.home_fingerprint !== homeFp;
      const needsReFence = fingerprintChanged || existing.status !== "active";

      if (needsReFence) {
        const nextRevision = existing.pairing_revision + 1;
        const isolatedRecord = {
          environmentId: envId,
          pairingRevision: existing.pairing_revision,
          peerFingerprint: existing.peer_fingerprint,
          homeFingerprint: existing.home_fingerprint,
          status: "stale",
          isolatedAtMs: ts,
        };
        const history = isolatedLinks.get(envId) ?? [];
        history.push(isolatedRecord);
        isolatedLinks.set(envId, history);

        db.prepare(
          `UPDATE peer_links
             SET label = ?,
                 endpoint_url = ?,
                 peer_fingerprint = ?,
                 home_fingerprint = ?,
                 pairing_revision = ?,
                 skills_json = ?,
                 status = 'active',
                 last_seen_at_ms = ?,
                 updated_at_ms = ?
           WHERE environment_id = ?`,
        ).run(resolvedLabel, url, peerFp, homeFp, nextRevision, skillsJson, ts, ts, envId);

        const updated = mapPeerRow(
          db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(envId),
        );
        return {
          ...updated,
          fencedPreviousLink: true,
          isolatedPreviousLink: isolatedRecord,
        };
      }

      db.prepare(
        `UPDATE peer_links
            SET label = ?,
                endpoint_url = ?,
                skills_json = ?,
                last_seen_at_ms = ?,
                updated_at_ms = ?
          WHERE environment_id = ?`,
      ).run(resolvedLabel, url, skillsJson, ts, ts, envId);

      const refreshed = mapPeerRow(
        db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(envId),
      );
      return {
        ...refreshed,
        fencedPreviousLink: false,
        isolatedPreviousLink: null,
      };
    });
  }

  function verifyPeerCall({
    environmentId,
    peerFingerprint,
    expectedPairingRevision,
    homeFingerprint = null,
  }) {
    const envId = String(environmentId ?? "").trim();
    if (!envId) {
      throw new W9Error("INVALID_PEER_PARAMS", "verifyPeerCall requires environmentId", 400);
    }
    const row = store.db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(envId);
    if (!row) {
      throw new W9Error("PEER_FENCING_STALE", `Unknown or unpaired peer '${envId}'`, 409, {
        environmentId: envId,
        reason: "peer_not_registered",
      });
    }

    const parsedExpectedRev =
      typeof expectedPairingRevision === "number"
        ? expectedPairingRevision
        : typeof expectedPairingRevision === "string" &&
            /^\d+$/.test(expectedPairingRevision.trim())
          ? Number(expectedPairingRevision.trim())
          : Number.NaN;
    const revMatch =
      Number.isInteger(parsedExpectedRev) && parsedExpectedRev === row.pairing_revision;
    const peerFpMatch =
      Boolean(peerFingerprint) && timingSafeEqualStr(peerFingerprint, row.peer_fingerprint);
    const homeFpMatch =
      homeFingerprint === null ||
      homeFingerprint === undefined ||
      timingSafeEqualStr(homeFingerprint, row.home_fingerprint);

    if (row.status !== "active" || !revMatch || !peerFpMatch || !homeFpMatch) {
      throw new W9Error(
        "PEER_FENCING_STALE",
        `Stale peer call fenced for '${envId}' (expected rev=${expectedPairingRevision}, active rev=${row.pairing_revision})`,
        409,
        {
          environmentId: envId,
          status: row.status,
          expectedPairingRevision,
          currentPairingRevision: row.pairing_revision,
        },
      );
    }

    const ts = now();
    store.withWriteTx((db) => {
      db.prepare("UPDATE peer_links SET last_seen_at_ms = ? WHERE environment_id = ?").run(
        ts,
        envId,
      );
    });
    return mapPeerRow({ ...row, last_seen_at_ms: ts });
  }

  function markPeerStatus(environmentId, nextStatus) {
    if (!["stale", "revoked", "active"].includes(nextStatus)) {
      throw new W9Error("INVALID_PEER_STATUS", `Invalid peer status: ${nextStatus}`, 400);
    }
    const ts = now();
    return store.withWriteTx((db) => {
      const info = db
        .prepare("UPDATE peer_links SET status = ?, updated_at_ms = ? WHERE environment_id = ?")
        .run(nextStatus, ts, environmentId);
      if (info.changes === 0) {
        throw new W9Error("PEER_NOT_FOUND", `Peer not found: ${environmentId}`, 404);
      }
      return mapPeerRow(
        db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(environmentId),
      );
    });
  }

  function getPeer(environmentId) {
    return mapPeerRow(
      store.db.prepare("SELECT * FROM peer_links WHERE environment_id = ?").get(environmentId),
    );
  }

  function listPeers({ status = null } = {}) {
    const rows = status
      ? store.db
          .prepare("SELECT * FROM peer_links WHERE status = ? ORDER BY environment_id ASC")
          .all(status)
      : store.db.prepare("SELECT * FROM peer_links ORDER BY environment_id ASC").all();
    return rows.map(mapPeerRow);
  }

  function getIsolatedLinks(environmentId) {
    return [...(isolatedLinks.get(environmentId) ?? [])];
  }

  function buildAgentCard({
    baseUrl,
    bots = [],
    protocolVersion = "1.0",
    name = localHostName || "w9-gateway",
    description = `W9Bots v3 A2A Federation Host (${localHostName || "w9-gateway"})`,
    signingSecret: overrideSecret = signingSecret,
    keyId = "default",
  }) {
    const url = String(baseUrl ?? "").trim();
    if (!url) {
      throw new W9Error("INVALID_AGENT_CARD", "buildAgentCard requires baseUrl", 400);
    }

    const skills = [];
    for (const bot of bots ?? []) {
      if (!bot || bot.status === "terminated") continue;
      const id = String(bot.id ?? bot.botId ?? bot.bot_id ?? "").trim();
      const skillName = String(bot.name ?? id).trim();
      if (!id) continue;
      skills.push({
        id,
        name: skillName || id,
        description: String(bot.description ?? bot.role ?? ""),
        tags: Array.isArray(bot.tags) ? [...bot.tags] : bot.role ? [String(bot.role)] : ["agent"],
        inputModes: Array.isArray(bot.inputModes)
          ? [...bot.inputModes]
          : ["text/plain", "application/json"],
        outputModes: Array.isArray(bot.outputModes)
          ? [...bot.outputModes]
          : ["text/plain", "application/json"],
      });
    }

    const unsignedCard = {
      name: String(name || "w9-gateway"),
      description: String(description || ""),
      url,
      version: W9_V3_VERSION,
      protocolVersion: String(protocolVersion || "1.0"),
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      capabilities: {
        streaming: true,
        pushNotifications: true,
      },
      ...(localFingerprint ? { fingerprint: String(localFingerprint) } : {}),
      skills,
    };

    if (!overrideSecret) {
      return unsignedCard;
    }

    const digest = hmacSha256Base64Url(overrideSecret, canonicalJson(unsignedCard));
    return {
      ...unsignedCard,
      signature: {
        alg: "HMAC-SHA256-JCS",
        keyId: String(keyId || "default"),
        value: digest,
      },
    };
  }

  return {
    detectTailscaleAddresses,
    registerPeer,
    verifyPeerCall,
    getPeer,
    listPeers,
    getIsolatedLinks,
    markPeerStale: (environmentId) => markPeerStatus(environmentId, "stale"),
    revokePeer: (environmentId) => markPeerStatus(environmentId, "revoked"),
    buildAgentCard,
    verifyAgentCardSignature,
  };
}

function normalizeA2aMessage(message, ts) {
  if (message === null || message === undefined) return null;
  if (typeof message === "string") {
    return {
      role: "user",
      parts: [{ type: "text", text: message }],
      timestampMs: ts,
    };
  }
  if (typeof message === "object") {
    return {
      role: message.role || "user",
      parts: Array.isArray(message.parts)
        ? message.parts
        : [{ type: "text", text: String(message.text ?? message.content ?? "") }],
      ...(message.messageId ? { messageId: message.messageId } : {}),
      timestampMs: message.timestampMs ?? ts,
    };
  }
  return {
    role: "user",
    parts: [{ type: "text", text: String(message) }],
    timestampMs: ts,
  };
}

function normalizeWebhookHost(hostname) {
  return String(hostname ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function isBlockedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isBlockedIpv6(host) {
  const groups = parseIpv6Hextets(host);
  if (!groups) return false;
  // IPv4-mapped ::ffff:a.b.c.d
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return isBlockedIpv4([
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ]);
  }
  // Unspecified ::, loopback ::1 and the deprecated IPv4-compatible ::/96.
  if (groups.slice(0, 6).every((g) => g === 0)) return true;
  // Unique-local fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8.
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;
  if ((groups[0] & 0xff00) === 0xff00) return true;
  return false;
}

function isBlockedWebhookHost(host) {
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "localhost.localdomain" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata" ||
    host === "instance-data"
  ) {
    return true;
  }
  if (net.isIP(host) === 4) {
    return isBlockedIpv4(host.split(".").map(Number));
  }
  if (net.isIP(host) === 6) return isBlockedIpv6(host);
  return false;
}

/**
 * [B10-001] True when a DNS-resolved IP address falls into loopback, private,
 * link-local (incl. cloud metadata 169.254.169.254), CGNAT or reserved ranges.
 * Unknown/non-IP answers fail closed.
 */
function isBlockedResolvedWebhookAddress(address) {
  const host = normalizeWebhookHost(String(address ?? "").split("%")[0]);
  if (!host) return true;
  if (net.isIP(host) === 4) return isBlockedIpv4(host.split(".").map(Number));
  if (net.isIP(host) === 6) return isBlockedIpv6(host);
  return true;
}

function normalizeTrustedPeerList(trustedPeers) {
  const out = [];
  const list = Array.isArray(trustedPeers) ? trustedPeers : trustedPeers ? [trustedPeers] : [];
  for (const peer of list) {
    const raw =
      typeof peer === "string"
        ? peer
        : (peer?.endpointUrl ??
          peer?.endpoint_url ??
          peer?.url ??
          peer?.webhookUrl ??
          peer?.webhook_url);
    if (!raw) continue;
    try {
      const parsed = new URL(String(raw));
      out.push(parsed.origin.toLowerCase());
    } catch {
      // Ignore malformed trusted-peer hints; explicit URL validation still applies.
    }
  }
  return out;
}

/** Validate an A2A webhook target against SSRF. */
export function validateWebhookUrl(
  webhookUrl,
  { allowPrivateWebhooks = false, trustedPeers = [] } = {},
) {
  if (webhookUrl === null || webhookUrl === undefined || webhookUrl === "") return null;
  if (typeof webhookUrl !== "string") {
    throw new W9Error("WEBHOOK_URL_FORBIDDEN", "webhookUrl must be a string", 400);
  }
  let parsed;
  try {
    parsed = new URL(webhookUrl.trim());
  } catch {
    throw new W9Error("WEBHOOK_URL_FORBIDDEN", "webhookUrl must be a valid absolute URL", 400);
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") {
    throw new W9Error("WEBHOOK_URL_FORBIDDEN", "webhookUrl must use https", 400);
  }
  if (parsed.username || parsed.password) {
    throw new W9Error(
      "WEBHOOK_URL_FORBIDDEN",
      "webhookUrl must not contain embedded credentials",
      400,
    );
  }
  const trusted = normalizeTrustedPeerList(trustedPeers).includes(parsed.origin.toLowerCase());
  if (!allowPrivateWebhooks && !trusted) {
    if (protocol !== "https:") {
      throw new W9Error(
        "WEBHOOK_URL_FORBIDDEN",
        "webhookUrl must use https unless it targets a configured trusted peer",
        400,
      );
    }
    const host = normalizeWebhookHost(parsed.hostname);
    if (isBlockedWebhookHost(host)) {
      throw new W9Error(
        "WEBHOOK_URL_FORBIDDEN",
        "webhookUrl targets a private, loopback, or reserved address",
        400,
      );
    }
    // Single-label hosts are ambiguous internal names (no public DNS suffix).
    if (!host.includes(":") && !host.includes(".") && net.isIP(host) === 0) {
      throw new W9Error(
        "WEBHOOK_URL_FORBIDDEN",
        "webhookUrl must use a fully-qualified public hostname",
        400,
      );
    }
  } else if (allowPrivateWebhooks || trusted) {
    // Trusted peers may use private hosts / explicit http, but a trustworthy
    // URL still must be parseable and use http(s).
    if (!parsed.hostname) {
      throw new W9Error("WEBHOOK_URL_FORBIDDEN", "webhookUrl hostname is required", 400);
    }
  }
  return parsed.toString();
}

function mapA2aTaskRow(row, includeSecrets = false) {
  if (!row) return null;
  const mapped = {
    taskId: row.task_id,
    contextId: row.context_id,
    targetBotId: row.target_bot_id,
    sourcePeerId: row.source_peer_id,
    state: row.state,
    closureReason: row.closure_reason,
    handoffTarget: row.handoff_target,
    generation: row.generation,
    messages: JSON.parse(row.messages_json || "[]"),
    artifacts: JSON.parse(row.artifacts_json || "[]"),
    webhookUrl: row.webhook_url,
    metadata: JSON.parse(row.metadata_json || "{}"),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
  if (includeSecrets) {
    mapped.webhookSecret = row.webhook_secret;
  }
  return mapped;
}

export function createA2aTaskEngine({
  store,
  webhookFetch = globalThis.fetch,
  onWebhookError = null,
  onAfterListenerAttach = null,
  now = () => Date.now(),
  allowPrivateWebhooks = false,
  trustedPeers = [],
  trustedWebhookPeers = [],
  webhookTimeoutMs = 10_000,
  // [B10-001] Injectable DNS resolver used to block hostnames that resolve to
  // loopback/private/link-local/metadata addresses (DNS rebinding / SSRF bypass).
  dnsLookup = (hostname, options) => dns.promises.lookup(hostname, options),
}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createA2aTaskEngine requires a v3 SQLite store", 400);
  }
  const webhookTimeout =
    Number.isFinite(Number(webhookTimeoutMs)) && Number(webhookTimeoutMs) > 0
      ? Number(webhookTimeoutMs)
      : 10_000;
  const staticTrustedPeers = [
    ...(Array.isArray(trustedPeers) ? trustedPeers : trustedPeers ? [trustedPeers] : []),
    ...(Array.isArray(trustedWebhookPeers)
      ? trustedWebhookPeers
      : trustedWebhookPeers
        ? [trustedWebhookPeers]
        : []),
  ];
  function activeTrustedPeers() {
    const list = [...staticTrustedPeers];
    try {
      const rows = store.db
        .prepare("SELECT endpoint_url FROM peer_links WHERE status = 'active'")
        .all();
      for (const row of rows) {
        if (row?.endpoint_url) list.push(row.endpoint_url);
      }
    } catch {
      // peer_links may be absent in minimal test stores; static peers still apply.
    }
    return list;
  }
  function checkWebhookUrl(url) {
    return validateWebhookUrl(url, { allowPrivateWebhooks, trustedPeers: activeTrustedPeers() });
  }

  /**
   * [B10-001] Resolve the webhook hostname and reject it when any resolved IP is
   * loopback/private/link-local/reserved (including 169.254.169.254) unless the
   * target origin is explicitly trusted (trusted peer or allowPrivateWebhooks).
   * Resolution failures fail closed.
   */
  async function assertWebhookDnsSafe(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new W9Error("WEBHOOK_URL_FORBIDDEN", "webhookUrl must be a valid absolute URL", 400);
    }
    const trusted = normalizeTrustedPeerList(activeTrustedPeers()).includes(
      parsed.origin.toLowerCase(),
    );
    if (allowPrivateWebhooks || trusted) return;
    const host = normalizeWebhookHost(parsed.hostname);
    if (net.isIP(host) !== 0) {
      // Literal IPs were already vetted synchronously; re-check defensively.
      if (isBlockedWebhookHost(host)) {
        throw new W9Error(
          "WEBHOOK_URL_FORBIDDEN",
          "webhookUrl targets a private, loopback, or reserved address",
          400,
        );
      }
      return;
    }
    let resolved;
    try {
      resolved = await dnsLookup(host, { all: true });
    } catch (err) {
      throw new W9Error(
        "WEBHOOK_URL_FORBIDDEN",
        `webhookUrl hostname could not be resolved: ${err?.code || err?.message || "DNS lookup failed"}`,
        400,
      );
    }
    const records = Array.isArray(resolved)
      ? resolved
      : resolved && typeof resolved === "object"
        ? [resolved]
        : [];
    if (records.length === 0) {
      throw new W9Error(
        "WEBHOOK_URL_FORBIDDEN",
        "webhookUrl hostname did not resolve to any address",
        400,
      );
    }
    for (const record of records) {
      const address = typeof record === "string" ? record : record?.address;
      if (isBlockedResolvedWebhookAddress(address)) {
        throw new W9Error(
          "WEBHOOK_URL_FORBIDDEN",
          `webhookUrl resolves to a private, loopback, or reserved address (${String(address ?? "unknown")})`,
          400,
        );
      }
    }
  }

  /** @type {Map<string, Promise<unknown>>} */
  const notificationChain = new Map();
  /** @type {Map<string, Set<{ onEvent: Function, ready: boolean, snapshotGen: number, lastGen: number, buffer: Array<object> }>>} */
  const subscribers = new Map();

  function emitSubscriberFrame(taskId, frame) {
    const subs = subscribers.get(taskId);
    if (!subs || subs.size === 0) return;
    for (const sub of subs) {
      if (!sub.ready) {
        sub.buffer.push(frame);
        continue;
      }
      if (frame.generation <= sub.snapshotGen || frame.generation <= sub.lastGen) {
        continue;
      }
      sub.lastGen = frame.generation;
      sub.onEvent(frame);
    }
  }

  function enqueueWebhook(internalTask, frame) {
    if (!internalTask.webhookUrl || typeof webhookFetch !== "function") return;
    let safeWebhookUrl;
    try {
      safeWebhookUrl = checkWebhookUrl(internalTask.webhookUrl);
    } catch (err) {
      if (typeof onWebhookError === "function") onWebhookError(err, frame);
      return;
    }
    if (!safeWebhookUrl) return;
    const payload = {
      event: frame.type,
      taskId: internalTask.taskId,
      contextId: internalTask.contextId,
      targetBotId: internalTask.targetBotId,
      sourcePeerId: internalTask.sourcePeerId,
      state: internalTask.state,
      generation: internalTask.generation,
      closureReason: internalTask.closureReason,
      handoffTarget: internalTask.handoffTarget,
      message: frame.message ?? null,
      artifact: frame.artifact ?? null,
      timestampMs: internalTask.updatedAtMs,
    };
    const canonicalBody = canonicalJson(payload);
    const headers = {
      "Content-Type": "application/json",
      "X-W9-Task-Id": internalTask.taskId,
      "X-W9-Generation": String(internalTask.generation),
    };
    if (internalTask.webhookSecret) {
      headers["X-W9-Signature"] = hmacSha256Base64Url(internalTask.webhookSecret, canonicalBody);
    }

    const prev = notificationChain.get(internalTask.taskId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          // [B10-001] Re-validate DNS at send time and refuse redirects so a public
          // hostname cannot bounce the webhook into loopback/metadata targets.
          await assertWebhookDnsSafe(safeWebhookUrl);
          await webhookFetch(safeWebhookUrl, {
            method: "POST",
            headers,
            body: canonicalBody,
            signal: AbortSignal.timeout(webhookTimeout),
            redirect: "error",
          });
        } catch (err) {
          if (typeof onWebhookError === "function") {
            onWebhookError(err, payload);
          }
        }
      });

    const tracked = next.finally(() => {
      if (notificationChain.get(internalTask.taskId) === tracked) {
        notificationChain.delete(internalTask.taskId);
      }
    });
    notificationChain.set(internalTask.taskId, tracked);
  }

  function getTask(taskId) {
    const row = store.db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(taskId);
    return mapA2aTaskRow(row, false);
  }

  function sendMessage({
    taskId = randomId("a2a_task"),
    contextId = randomId("ctx"),
    targetBotId,
    sourcePeerId = null,
    message,
    webhookUrl = null,
    webhookSecret = null,
    returnImmediately = true,
    waitTimeoutMs = 30_000,
  }) {
    const id = String(taskId ?? "").trim();
    if (!id) {
      throw new W9Error("INVALID_TASK_ID", "sendMessage requires a valid taskId", 400);
    }
    const ts = now();
    const normalizedMsg = normalizeA2aMessage(message, ts);
    if (!normalizedMsg) {
      throw new W9Error("MESSAGE_REQUIRED", "sendMessage requires a non-empty message", 400);
    }
    const validatedWebhookUrl =
      webhookUrl !== null && webhookUrl !== undefined && webhookUrl !== ""
        ? checkWebhookUrl(webhookUrl)
        : null;

    const { publicTask, internalTask, frame } = store.withWriteTx((db) => {
      const existing = db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(id);

      if (!existing) {
        const botId = String(targetBotId ?? "").trim();
        const ctxId = String(contextId ?? "").trim() || randomId("ctx");
        if (!botId) {
          throw new W9Error("TARGET_BOT_REQUIRED", "Creating a task requires targetBotId", 400);
        }
        const messages = [normalizedMsg];
        db.prepare(
          `INSERT INTO a2a_tasks (
            task_id, context_id, target_bot_id, source_peer_id, state,
            closure_reason, handoff_target, generation, messages_json, artifacts_json,
            webhook_url, webhook_secret, metadata_json, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, ?, '[]', ?, ?, '{}', ?, ?)`,
        ).run(
          id,
          ctxId,
          botId,
          sourcePeerId,
          A2A_TASK_STATE.SUBMITTED,
          JSON.stringify(messages),
          validatedWebhookUrl,
          webhookSecret,
          ts,
          ts,
        );
        const row = db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(id);
        const pub = mapA2aTaskRow(row, false);
        const priv = mapA2aTaskRow(row, true);
        return {
          publicTask: pub,
          internalTask: priv,
          frame: {
            type: "task.created",
            taskId: id,
            generation: pub.generation,
            state: pub.state,
            closureReason: null,
            handoffTarget: null,
            message: normalizedMsg,
            artifact: null,
            task: pub,
          },
        };
      }

      if (A2A_TERMINAL_STATES.has(existing.state)) {
        throw new W9Error(
          "TASK_TERMINAL",
          `Task '${id}' is in immutable terminal state '${existing.state}'`,
          409,
          { taskId: id, state: existing.state },
        );
      }

      const nextState =
        existing.state === A2A_TASK_STATE.INPUT_REQUIRED ||
        existing.state === A2A_TASK_STATE.AUTH_REQUIRED
          ? A2A_TASK_STATE.WORKING
          : existing.state;
      const nextGeneration = existing.generation + 1;
      const messages = [...JSON.parse(existing.messages_json || "[]"), normalizedMsg];
      const resolvedWebhookUrl = validatedWebhookUrl ?? existing.webhook_url;
      const resolvedWebhookSecret = webhookSecret ?? existing.webhook_secret;

      db.prepare(
        `UPDATE a2a_tasks
            SET state = ?,
                generation = ?,
                messages_json = ?,
                webhook_url = ?,
                webhook_secret = ?,
                updated_at_ms = ?
          WHERE task_id = ?`,
      ).run(
        nextState,
        nextGeneration,
        JSON.stringify(messages),
        resolvedWebhookUrl,
        resolvedWebhookSecret,
        ts,
        id,
      );

      const row = db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(id);
      const pub = mapA2aTaskRow(row, false);
      const priv = mapA2aTaskRow(row, true);
      return {
        publicTask: pub,
        internalTask: priv,
        frame: {
          type: "task.message",
          taskId: id,
          generation: pub.generation,
          state: pub.state,
          closureReason: pub.closureReason,
          handoffTarget: pub.handoffTarget,
          message: normalizedMsg,
          artifact: null,
          task: pub,
        },
      };
    });

    emitSubscriberFrame(id, frame);
    enqueueWebhook(internalTask, frame);

    if (returnImmediately !== false) {
      return publicTask;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const unsub = subscribeTask(id, {
        onEvent(ev) {
          const st = ev.task.state;
          if (
            A2A_TERMINAL_STATES.has(st) ||
            st === A2A_TASK_STATE.INPUT_REQUIRED ||
            st === A2A_TASK_STATE.AUTH_REQUIRED
          ) {
            if (!settled) {
              settled = true;
              if (timer) clearTimeout(timer);
              queueMicrotask(() => unsub());
              resolve(ev.task);
            }
          }
        },
      });
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          unsub();
          reject(
            new W9Error("TASK_WAIT_TIMEOUT", `Timed out waiting for task '${id}'`, 504, {
              taskId: id,
            }),
          );
        }
      }, waitTimeoutMs);
      timer.unref?.();
    });
  }

  function transitionState(
    taskId,
    nextState,
    { artifact = null, message = null, closureReason = null, handoffTarget = null } = {},
  ) {
    if (!VALID_A2A_STATES.has(nextState)) {
      throw new W9Error("INVALID_TASK_STATE", `Invalid A2A task state '${nextState}'`, 400);
    }

    const isTerminalNext = A2A_TERMINAL_STATES.has(nextState);
    if (isTerminalNext) {
      if (!closureReason || !VALID_CLOSURE_REASONS.has(closureReason)) {
        throw new W9Error(
          "CLOSURE_REASON_REQUIRED",
          `Terminal state '${nextState}' requires a valid Hot-Potato closureReason`,
          400,
          { nextState, closureReason },
        );
      }
      if (
        closureReason === CLOSURE_REASONS.HANDED_OFF_TO &&
        (!handoffTarget || !String(handoffTarget).trim())
      ) {
        throw new W9Error(
          "HANDOFF_TARGET_REQUIRED",
          "closureReason 'handed_off_to' requires a non-empty handoffTarget",
          400,
          { nextState, closureReason },
        );
      }
    } else if (closureReason !== null && closureReason !== undefined) {
      throw new W9Error(
        "UNEXPECTED_CLOSURE_REASON",
        `Non-terminal state '${nextState}' must not set closureReason`,
        400,
      );
    }

    const ts = now();
    const normalizedMsg = normalizeA2aMessage(message, ts);
    const normalizedHandoff =
      handoffTarget !== null && handoffTarget !== undefined
        ? String(handoffTarget).trim() || null
        : null;

    const { publicTask, internalTask, frame } = store.withWriteTx((db) => {
      const existing = db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(taskId);
      if (!existing) {
        throw new W9Error("TASK_NOT_FOUND", `A2A task not found: ${taskId}`, 404);
      }
      if (A2A_TERMINAL_STATES.has(existing.state)) {
        throw new W9Error(
          "TASK_TERMINAL",
          `Task '${taskId}' is in immutable terminal state '${existing.state}'`,
          409,
          { taskId, state: existing.state },
        );
      }

      const nextGeneration = existing.generation + 1;
      const messages = JSON.parse(existing.messages_json || "[]");
      if (normalizedMsg) messages.push(normalizedMsg);

      const artifacts = JSON.parse(existing.artifacts_json || "[]");
      const normalizedArtifact =
        artifact !== null && artifact !== undefined
          ? {
              artifactId: artifact.artifactId || randomId("art"),
              ...artifact,
              timestampMs: artifact.timestampMs ?? ts,
            }
          : null;
      if (normalizedArtifact) artifacts.push(normalizedArtifact);

      db.prepare(
        `UPDATE a2a_tasks
            SET state = ?,
                closure_reason = ?,
                handoff_target = ?,
                generation = ?,
                messages_json = ?,
                artifacts_json = ?,
                updated_at_ms = ?
          WHERE task_id = ?`,
      ).run(
        nextState,
        isTerminalNext ? closureReason : null,
        isTerminalNext ? normalizedHandoff : null,
        nextGeneration,
        JSON.stringify(messages),
        JSON.stringify(artifacts),
        ts,
        taskId,
      );

      const row = db.prepare("SELECT * FROM a2a_tasks WHERE task_id = ?").get(taskId);
      const pub = mapA2aTaskRow(row, false);
      const priv = mapA2aTaskRow(row, true);
      return {
        publicTask: pub,
        internalTask: priv,
        frame: {
          type: "task.updated",
          taskId,
          generation: pub.generation,
          state: pub.state,
          closureReason: pub.closureReason,
          handoffTarget: pub.handoffTarget,
          message: normalizedMsg,
          artifact: normalizedArtifact,
          task: pub,
        },
      };
    });

    emitSubscriberFrame(taskId, frame);
    enqueueWebhook(internalTask, frame);
    return publicTask;
  }

  function cancelTask(taskId, reason = null) {
    const resolvedClosure =
      reason && VALID_CLOSURE_REASONS.has(reason) ? reason : CLOSURE_REASONS.CANCELED;
    const note =
      reason && !VALID_CLOSURE_REASONS.has(reason)
        ? { role: "system", parts: [{ type: "text", text: String(reason) }] }
        : null;
    return transitionState(taskId, A2A_TASK_STATE.CANCELED, {
      closureReason: resolvedClosure,
      message: note,
    });
  }

  /**
   * Seamless generation-deduplicated subscription:
   * 1. Attach listener BEFORE reading DB snapshot so zero transitions slip between read & listen.
   * 2. Deliver initial snapshot.
   * 3. Drain buffered frames, discarding any `frame.generation <= snapshot.generation`.
   */
  function subscribeTask(taskId, { onEvent }) {
    if (typeof onEvent !== "function") {
      throw new W9Error("INVALID_SUBSCRIBER", "subscribeTask requires an onEvent callback", 400);
    }
    const sub = {
      onEvent,
      ready: false,
      snapshotGen: -1,
      lastGen: -1,
      buffer: [],
    };
    let set = subscribers.get(taskId);
    if (!set) {
      set = new Set();
      subscribers.set(taskId, set);
    }
    set.add(sub);

    try {
      if (typeof onAfterListenerAttach === "function") {
        onAfterListenerAttach(taskId);
      }
      const snapshot = getTask(taskId);
      if (!snapshot) {
        throw new W9Error("TASK_NOT_FOUND", `A2A task not found: ${taskId}`, 404);
      }

      sub.snapshotGen = snapshot.generation;
      sub.lastGen = snapshot.generation;
      onEvent({
        type: "snapshot",
        taskId,
        generation: snapshot.generation,
        state: snapshot.state,
        closureReason: snapshot.closureReason,
        handoffTarget: snapshot.handoffTarget,
        message: null,
        artifact: null,
        task: snapshot,
      });

      sub.ready = true;
      while (sub.buffer.length > 0) {
        const queued = sub.buffer.shift();
        if (queued.generation <= sub.snapshotGen || queued.generation <= sub.lastGen) {
          continue;
        }
        sub.lastGen = queued.generation;
        onEvent(queued);
      }

      const unsubscribe = () => {
        const currentSet = subscribers.get(taskId);
        if (!currentSet) return;
        currentSet.delete(sub);
        if (currentSet.size === 0) {
          subscribers.delete(taskId);
        }
      };
      unsubscribe.unsubscribe = unsubscribe;
      unsubscribe.snapshot = snapshot;
      return unsubscribe;
    } catch (err) {
      set.delete(sub);
      if (set.size === 0) subscribers.delete(taskId);
      throw err;
    }
  }

  async function flushWebhooks(taskId = null) {
    if (taskId) {
      await (notificationChain.get(taskId) ?? Promise.resolve());
      return;
    }
    await Promise.all(notificationChain.values());
  }

  return {
    notificationChain,
    sendMessage,
    transitionState,
    getTask,
    cancelTask,
    subscribeTask,
    flushWebhooks,
  };
}

function assertAllowedAdapterModel(...candidates) {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (isDisallowedModel(item)) {
          throw new W9Error(
            "DISALLOWED_MODEL",
            `Model '${item}' violates global disallowed-model policy (fable 5.2 banned)`,
            400,
          );
        }
      }
    } else if (isDisallowedModel(candidate)) {
      throw new W9Error(
        "DISALLOWED_MODEL",
        `Model '${candidate}' violates global disallowed-model policy (fable 5.2 banned)`,
        400,
      );
    }
  }
}

function createJsonSessionCodec() {
  return {
    encode(params) {
      return canonicalJson(params ?? {});
    },
    decode(raw) {
      if (!raw) return {};
      if (typeof raw === "object") return { ...raw };
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    },
  };
}

function extractStdoutMetrics(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) {
    return {
      parsed: null,
      output: "",
      sessionId: null,
      costCents: 0,
      model: null,
      provider: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        parsed = JSON.parse(line);
        break;
      } catch {}
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return {
      parsed: null,
      output: trimmed,
      sessionId: null,
      costCents: 0,
      model: null,
      provider: null,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
  }

  const rawUsage = parsed.usage ?? {};
  const inputTokens = Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0) || 0;
  const outputTokens = Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0) || 0;
  const totalTokens =
    Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? inputTokens + outputTokens) || 0;
  const costCents =
    parsed.costCents !== undefined || parsed.cost_cents !== undefined
      ? Number(parsed.costCents ?? parsed.cost_cents ?? 0) || 0
      : parsed.costUsd !== undefined
        ? Math.round((Number(parsed.costUsd) || 0) * 100)
        : 0;

  return {
    parsed,
    output: String(parsed.output ?? parsed.result ?? parsed.text ?? trimmed),
    sessionId: parsed.sessionId ?? parsed.session_id ?? null,
    costCents,
    model: parsed.model ?? null,
    provider: parsed.provider ?? null,
    usage: { inputTokens, outputTokens, totalTokens },
  };
}

function resolveExecutableInPath(command) {
  if (!command || typeof command !== "string") return null;
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathDirs = String(process.env.PATH ?? "").split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function createLocalCliAdapter({ spawnImpl = defaultSpawn } = {}) {
  const activeProcesses = new Map();
  const cancelledRuns = new Set();
  const sessionCodec = createJsonSessionCodec();

  return {
    type: "local_cli",
    sessionCodec,
    async testEnvironment(config = {}) {
      assertAllowedAdapterModel(config.model, config.args);
      const command = String(config.command ?? "").trim();
      if (!command) {
        return { ok: false, adapterType: "local_cli", reason: "missing_command" };
      }
      const resolved = resolveExecutableInPath(command);
      return {
        ok: Boolean(resolved),
        adapterType: "local_cli",
        executablePath: resolved,
        signalCoverage: SIGNAL_COVERAGE.COMPLETE,
        ...(resolved ? {} : { reason: `executable_not_found:${command}` }),
      };
    },
    async cancel(runId) {
      cancelledRuns.add(runId);
      const child = activeProcesses.get(runId);
      if (!child) return { cancelled: false, runId };
      child.kill("SIGTERM");
      return { cancelled: true, runId };
    },
    async execute(ctx = {}) {
      const runId = String(ctx.runId ?? randomId("run"));
      const config = ctx.config ?? {};
      const command = String(ctx.command ?? config.command ?? "").trim();
      const args = Array.isArray(ctx.args ?? config.args) ? [...(ctx.args ?? config.args)] : [];
      const model = ctx.model ?? config.model ?? null;

      assertAllowedAdapterModel(model, args);
      if (!command) {
        throw new W9Error("INVALID_CLI_COMMAND", "local_cli adapter requires a command", 400);
      }

      const priorSession = sessionCodec.decode(ctx.sessionParams);
      const timeoutMs = Number(ctx.timeoutMs ?? config.timeoutMs ?? 60_000);

      const { exitCode, signal, stdout, stderr } = await new Promise((resolve, reject) => {
        const child = spawnImpl(command, args, {
          cwd: ctx.cwd ?? config.cwd ?? process.cwd(),
          env: { ...process.env, ...config.env, ...ctx.env },
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
        activeProcesses.set(runId, child);

        const outChunks = [];
        const errChunks = [];
        child.stdout?.on("data", (c) => outChunks.push(Buffer.from(c)));
        child.stderr?.on("data", (c) => errChunks.push(Buffer.from(c)));

        if (ctx.stdin !== undefined && ctx.stdin !== null && child.stdin) {
          child.stdin.end(String(ctx.stdin));
        } else {
          child.stdin?.end();
        }

        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(
            new W9Error("CLI_RUN_TIMEOUT", `local_cli run '${runId}' timed out`, 504, { runId }),
          );
        }, timeoutMs);
        timer.unref?.();

        child.on("error", (err) => {
          clearTimeout(timer);
          activeProcesses.delete(runId);
          reject(err);
        });

        child.on("close", (code, sig) => {
          clearTimeout(timer);
          activeProcesses.delete(runId);
          resolve({
            exitCode: code,
            signal: sig,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          });
        });
      });

      const metrics = extractStdoutMetrics(stdout);
      assertAllowedAdapterModel(metrics.model);

      const wasCancelled = cancelledRuns.delete(runId) || signal === "SIGTERM";
      const sessionId = metrics.sessionId ?? priorSession.sessionId ?? null;
      const status = wasCancelled ? "cancelled" : exitCode === 0 ? "succeeded" : "failed";

      return {
        runId,
        adapterType: "local_cli",
        status,
        exitCode,
        output: metrics.output || stderr.trim(),
        stderr: stderr.trim(),
        sessionId,
        encodedSession: sessionCodec.encode({ ...priorSession, sessionId }),
        usage: metrics.usage,
        costCents: metrics.costCents,
        model: metrics.model ?? model,
        provider: metrics.provider ?? config.provider ?? "local_cli",
        signalCoverage: SIGNAL_COVERAGE.COMPLETE,
        raw: metrics.parsed,
      };
    },
  };
}

export function createOpenClawGatewayAdapter({
  defaultTransport = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const activeControllers = new Map();
  const sessionCodec = createJsonSessionCodec();

  async function invokeTransport(transport, endpointUrl, method, params, signal) {
    if (typeof transport === "function") {
      return transport({ method, params }, { signal });
    }
    if (transport && typeof transport.sendRpc === "function") {
      return transport.sendRpc(method, params, { signal });
    }
    if (transport && typeof transport.request === "function") {
      return transport.request(method, params, { signal });
    }
    if (!endpointUrl || typeof fetchImpl !== "function") {
      throw new W9Error(
        "OPENCLAW_TRANSPORT_MISSING",
        "openclaw_gateway requires an injected transport or HTTP endpointUrl",
        503,
      );
    }
    const resp = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomId("rpc"), method, params }),
      signal,
    });
    const body = await resp.json();
    if (body?.error) {
      throw new W9Error("OPENCLAW_RPC_ERROR", body.error.message || "OpenClaw RPC error", 502);
    }
    return body?.result ?? body;
  }

  return {
    type: "openclaw_gateway",
    sessionCodec,
    async testEnvironment(config = {}) {
      assertAllowedAdapterModel(config.model);
      const transport = config.transport ?? defaultTransport;
      const endpointUrl = config.endpointUrl ?? null;
      if (transport && typeof transport.ping === "function") {
        const pong = await transport.ping(config);
        return {
          ok: Boolean(pong ?? true),
          adapterType: "openclaw_gateway",
          mode: "custom_transport",
          signalCoverage: SIGNAL_COVERAGE.COMPLETE,
        };
      }
      const ok = Boolean(transport || endpointUrl);
      return {
        ok,
        adapterType: "openclaw_gateway",
        mode: transport ? "custom_transport" : endpointUrl ? "http_rpc" : "unconfigured",
        signalCoverage: SIGNAL_COVERAGE.PARTIAL,
        ...(ok ? {} : { reason: "missing_transport_or_endpoint" }),
      };
    },
    async cancel(runId) {
      const entry = activeControllers.get(runId);
      if (!entry) return { cancelled: false, runId };
      entry.controller.abort();
      if (entry.transport && typeof entry.transport.cancelRun === "function") {
        await entry.transport.cancelRun(runId);
      }
      activeControllers.delete(runId);
      return { cancelled: true, runId };
    },
    async execute(ctx = {}) {
      const runId = String(ctx.runId ?? randomId("run"));
      const config = ctx.config ?? {};
      const model = ctx.model ?? config.model ?? null;
      assertAllowedAdapterModel(model);

      const transport = ctx.transport ?? config.transport ?? defaultTransport;
      const endpointUrl = ctx.endpointUrl ?? config.endpointUrl ?? null;
      const priorSession = sessionCodec.decode(ctx.sessionParams);
      const controller = new AbortController();
      activeControllers.set(runId, { controller, transport });

      try {
        const rpcRes = await invokeTransport(
          transport,
          endpointUrl,
          "session.run",
          {
            runId,
            sessionId: priorSession.sessionId ?? ctx.sessionId ?? null,
            sessionKey: priorSession.sessionKey ?? ctx.sessionKey ?? null,
            prompt: ctx.prompt ?? "",
            model,
          },
          controller.signal,
        );
        assertAllowedAdapterModel(rpcRes?.model);

        const sessionId = rpcRes?.sessionId ?? priorSession.sessionId ?? randomId("oc_sess");
        const inputTokens = Number(rpcRes?.usage?.inputTokens ?? 0) || 0;
        const outputTokens = Number(rpcRes?.usage?.outputTokens ?? 0) || 0;

        return {
          runId,
          adapterType: "openclaw_gateway",
          status: rpcRes?.status ?? "succeeded",
          output: String(rpcRes?.output ?? rpcRes?.text ?? ""),
          sessionId,
          encodedSession: sessionCodec.encode({
            ...priorSession,
            sessionId,
            sessionKey: rpcRes?.sessionKey ?? priorSession.sessionKey ?? null,
          }),
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: Number(rpcRes?.usage?.totalTokens ?? inputTokens + outputTokens) || 0,
          },
          costCents: Number(rpcRes?.costCents ?? 0) || 0,
          model: rpcRes?.model ?? model,
          provider: rpcRes?.provider ?? "openclaw",
          signalCoverage: SIGNAL_COVERAGE.PARTIAL,
          raw: rpcRes,
        };
      } finally {
        activeControllers.delete(runId);
      }
    },
  };
}

export function createT3ThreadAdapter({ defaultDriver = null } = {}) {
  const activeTasks = new Map();
  const sessionCodec = createJsonSessionCodec();

  return {
    type: "t3_thread",
    sessionCodec,
    async testEnvironment(config = {}) {
      assertAllowedAdapterModel(config.model);
      const driver = config.driver ?? defaultDriver;
      const ok = Boolean(driver || config.environmentId || config.projectId);
      return {
        ok,
        adapterType: "t3_thread",
        hasDriver: Boolean(driver),
        signalCoverage: SIGNAL_COVERAGE.PARTIAL,
        ...(ok ? {} : { reason: "missing_t3_driver_or_environment" }),
      };
    },
    async cancel(runId) {
      const tracked = activeTasks.get(runId);
      if (!tracked) return { cancelled: false, runId };
      activeTasks.delete(runId);
      if (tracked.driver && typeof tracked.driver.cancelTask === "function") {
        await tracked.driver.cancelTask({ taskId: tracked.taskId, runId });
      }
      return { cancelled: true, runId, taskId: tracked.taskId };
    },
    async execute(ctx = {}) {
      const runId = String(ctx.runId ?? randomId("run"));
      const config = ctx.config ?? {};
      const model = ctx.model ?? config.model ?? null;
      assertAllowedAdapterModel(model);

      const driver = ctx.driver ?? config.driver ?? defaultDriver;
      if (!driver) {
        throw new W9Error("T3_DRIVER_MISSING", "t3_thread adapter requires a T3 driver", 503);
      }

      const priorSession = sessionCodec.decode(ctx.sessionParams);
      const threadId = ctx.threadId ?? priorSession.threadId ?? null;
      let res;
      if (threadId && typeof driver.sendThread === "function") {
        res = await driver.sendThread({
          runId,
          threadId,
          prompt: ctx.prompt ?? "",
          model,
        });
      } else if (typeof driver.delegateTask === "function") {
        const delegatedId = randomId("t3_task");
        activeTasks.set(runId, { driver, taskId: delegatedId });
        res = await driver.delegateTask({
          runId,
          taskId: delegatedId,
          task: ctx.prompt ?? "",
          model,
          isolation: ctx.isolation ?? config.isolation ?? "shared",
        });
      } else if (typeof driver.launchThread === "function") {
        res = await driver.launchThread({
          runId,
          prompt: ctx.prompt ?? "",
          model,
        });
      } else {
        throw new W9Error(
          "INVALID_T3_DRIVER",
          "T3 driver must implement delegateTask, sendThread, or launchThread",
          400,
        );
      }

      activeTasks.delete(runId);
      assertAllowedAdapterModel(res?.model);

      const nextThreadId = res?.threadId ?? threadId ?? randomId("t3_thread");
      const nextTaskId = res?.taskId ?? priorSession.taskId ?? null;
      const inputTokens = Number(res?.usage?.inputTokens ?? 0) || 0;
      const outputTokens = Number(res?.usage?.outputTokens ?? 0) || 0;

      return {
        runId,
        adapterType: "t3_thread",
        status: res?.status ?? "succeeded",
        output: String(res?.summary ?? res?.output ?? ""),
        sessionId: nextThreadId,
        encodedSession: sessionCodec.encode({
          ...priorSession,
          threadId: nextThreadId,
          taskId: nextTaskId,
        }),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: Number(res?.usage?.totalTokens ?? inputTokens + outputTokens) || 0,
        },
        costCents: Number(res?.costCents ?? 0) || 0,
        model: res?.model ?? model,
        provider: res?.provider ?? "t3-code",
        signalCoverage: SIGNAL_COVERAGE.PARTIAL,
        raw: res,
      };
    },
  };
}

export function createAdapterRegistry(options = {}) {
  const adapters = new Map();

  function register(adapter) {
    if (!adapter || typeof adapter !== "object") {
      throw new W9Error("INVALID_ADAPTER", "Adapter must be an object", 400);
    }
    const type = String(adapter.type ?? "").trim();
    if (!type) {
      throw new W9Error("INVALID_ADAPTER", "Adapter requires a non-empty type", 400);
    }
    if (typeof adapter.execute !== "function" || typeof adapter.testEnvironment !== "function") {
      throw new W9Error(
        "INVALID_ADAPTER",
        `Adapter '${type}' must implement execute(ctx) and testEnvironment(config)`,
        400,
      );
    }
    if (adapter.cancel !== undefined && typeof adapter.cancel !== "function") {
      throw new W9Error("INVALID_ADAPTER", `Adapter '${type}' cancel must be a function`, 400);
    }
    if (
      adapter.sessionCodec !== undefined &&
      (typeof adapter.sessionCodec?.encode !== "function" ||
        typeof adapter.sessionCodec?.decode !== "function")
    ) {
      throw new W9Error(
        "INVALID_ADAPTER",
        `Adapter '${type}' sessionCodec must implement { encode, decode }`,
        400,
      );
    }
    adapters.set(type, adapter);
    return adapter;
  }

  function get(type) {
    return adapters.get(type) ?? null;
  }

  function list() {
    return [...adapters.values()];
  }

  register(createLocalCliAdapter(options.localCli));
  register(createOpenClawGatewayAdapter(options.openClawGateway));
  register(createT3ThreadAdapter(options.t3Thread));

  return { register, get, list };
}

export function createStdioJsonRpcPeer({ input, output, requestTimeoutMs = 15_000 }) {
  if (!input || !output) {
    throw new W9Error(
      "INVALID_STDIO_STREAMS",
      "createStdioJsonRpcPeer requires input & output",
      400,
    );
  }
  const decoder = new StringDecoder("utf8");
  const pending = new Map();
  const requestHandlers = new Map();
  const notificationHandlers = new Map();
  let nextId = 0;
  let lineBuffer = "";
  let closed = false;

  function writeFrame(obj) {
    if (closed) return;
    output.write(JSON.stringify(obj) + "\n");
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(reason);
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod && ("result" in msg || "error" in msg)) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const err = new W9Error(
          "JSONRPC_REMOTE_ERROR",
          msg.error.message || "Remote JSON-RPC error",
          502,
          { rpcCode: msg.error.code, data: msg.error.data },
        );
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (hasMethod && hasId) {
      const handler = requestHandlers.get(msg.method);
      if (!handler) {
        writeFrame({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        });
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params, msg))
        .then((result) => {
          writeFrame({ jsonrpc: "2.0", id: msg.id, result: result === undefined ? null : result });
        })
        .catch((err) => {
          writeFrame({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: typeof err?.rpcCode === "number" ? err.rpcCode : -32000,
              message: err?.message || String(err),
            },
          });
        });
      return;
    }

    if (hasMethod) {
      const set = notificationHandlers.get(msg.method);
      if (!set) return;
      for (const fn of set) {
        Promise.resolve()
          .then(() => fn(msg.params, msg))
          .catch(() => {});
      }
    }
  }

  function processBuffer() {
    let nlIdx;
    while ((nlIdx = lineBuffer.indexOf("\n")) !== -1) {
      const rawLine = lineBuffer.slice(0, nlIdx).trim();
      lineBuffer = lineBuffer.slice(nlIdx + 1);
      if (!rawLine) continue;
      let parsed;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        writeFrame({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON frame" },
        });
        continue;
      }
      handleMessage(parsed);
    }
  }

  const onData = (chunk) => {
    lineBuffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    processBuffer();
  };
  const onEnd = () => {
    lineBuffer += decoder.end();
    processBuffer();
    rejectAllPending(new W9Error("RPC_STREAM_ENDED", "JSON-RPC input stream ended", 503));
  };

  input.on("data", onData);
  input.on("end", onEnd);

  function request(method, params = {}, options = {}) {
    if (closed) {
      return Promise.reject(new W9Error("RPC_PEER_CLOSED", "JSON-RPC peer is closed", 503));
    }
    const id = ++nextId;
    const timeoutMs = Number(options.timeoutMs ?? requestTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new W9Error("RPC_TIMEOUT", `JSON-RPC '${method}' timed out after ${timeoutMs}ms`, 504, {
            method,
            id,
          }),
        );
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer, method });
      writeFrame({ jsonrpc: "2.0", id, method, params });
    });
  }

  function notify(method, params = {}) {
    if (closed) {
      throw new W9Error("RPC_PEER_CLOSED", "JSON-RPC peer is closed", 503);
    }
    writeFrame({ jsonrpc: "2.0", method, params });
  }

  function onRequest(method, handler) {
    requestHandlers.set(method, handler);
    return () => {
      if (requestHandlers.get(method) === handler) requestHandlers.delete(method);
    };
  }

  function onNotification(method, handler) {
    let set = notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  function close() {
    if (closed) return;
    closed = true;
    input.off("data", onData);
    input.off("end", onEnd);
    rejectAllPending(new W9Error("RPC_PEER_CLOSED", "JSON-RPC peer closed", 503));
  }

  return {
    request,
    notify,
    onRequest,
    onNotification,
    getPendingCount: () => pending.size,
    close,
  };
}

export function createAcpBridge({
  peer,
  onSessionUpdate = null,
  onPermissionRequest = null,
  onRequestPermission = null,
  clientInfo = { name: "w9-gateway", version: W9_V3_VERSION },
}) {
  if (!peer || typeof peer.request !== "function") {
    throw new W9Error("INVALID_RPC_PEER", "createAcpBridge requires a JSON-RPC peer", 400);
  }
  const updateListeners = new Set();
  if (typeof onSessionUpdate === "function") updateListeners.add(onSessionUpdate);
  const initialPermHandler = onPermissionRequest ?? onRequestPermission;
  let permissionHandler = typeof initialPermHandler === "function" ? initialPermHandler : null;

  peer.onNotification("session/update", (params) => {
    for (const listener of updateListeners) {
      listener(params);
    }
  });

  peer.onRequest("session/request_permission", async (params) => {
    if (typeof permissionHandler !== "function") {
      return {
        approved: false,
        decision: "deny",
        outcome: { outcome: "cancelled" },
        reason: "no_permission_handler",
      };
    }
    return permissionHandler(params);
  });

  const newSession = (params = {}) =>
    peer.request("session/new", {
      cwd: process.cwd(),
      mcpServers: [],
      ...params,
    });

  const prompt = ({ sessionId, prompt: promptInput, ...rest }) => {
    const normalizedPrompt =
      typeof promptInput === "string" ? [{ type: "text", text: promptInput }] : promptInput;
    return peer.request("session/prompt", { sessionId, prompt: normalizedPrompt, ...rest });
  };

  const cancel = (params) => {
    const payload = typeof params === "string" ? { sessionId: params } : { ...params };
    peer.notify("session/cancel", payload);
  };

  const setPermissionHandler = (fn) => {
    permissionHandler = fn;
    return () => {
      if (permissionHandler === fn) permissionHandler = null;
    };
  };

  return {
    peer,
    initialize(params = {}) {
      return peer.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo,
        ...params,
      });
    },
    newSession,
    sessionNew: newSession,
    prompt,
    sessionPrompt: prompt,
    cancel,
    sessionCancel: cancel,
    onSessionUpdate(fn) {
      updateListeners.add(fn);
      return () => updateListeners.delete(fn);
    },
    onRequestPermission: setPermissionHandler,
    onPermissionRequest: setPermissionHandler,
    close() {
      peer.close();
    },
  };
}

export const SUPPORTED_CHANNEL_TYPES = Object.freeze([
  "feishu",
  "dingtalk",
  "wecom",
  "wechat",
  "qq",
  "telegram",
  "slack",
  "discord",
]);

export const CHANNEL_CREDENTIAL_WHITELIST = Object.freeze({
  feishu: new Set([
    "appId",
    "appSecret",
    "encryptKey",
    "verificationToken",
    "app_id",
    "app_secret",
    "encrypt_key",
    "verification_token",
  ]),
  dingtalk: new Set([
    "clientId",
    "clientSecret",
    "robotCode",
    "corpId",
    "agentId",
    "appKey",
    "appSecret",
    "client_id",
    "client_secret",
    "robot_code",
    "corp_id",
    "agent_id",
  ]),
  wecom: new Set([
    "corpId",
    "corpSecret",
    "agentId",
    "token",
    "encodingAesKey",
    "corp_id",
    "corp_secret",
    "agent_id",
    "encoding_aes_key",
  ]),
  wechat: new Set([
    "appId",
    "appSecret",
    "token",
    "encodingAesKey",
    "puppet",
    "puppetToken",
    "app_id",
    "app_secret",
    "encoding_aes_key",
  ]),
  qq: new Set(["appId", "clientSecret", "token", "sandbox", "app_id", "client_secret"]),
  telegram: new Set(["botToken", "webhookSecret", "apiRoot", "bot_token", "webhook_secret"]),
  slack: new Set([
    "botToken",
    "appToken",
    "signingSecret",
    "bot_token",
    "app_token",
    "signing_secret",
  ]),
  discord: new Set([
    "botToken",
    "applicationId",
    "publicKey",
    "bot_token",
    "application_id",
    "public_key",
  ]),
});

/**
 * Pure CowAgent delegation trace anti-loop validator:
 * - Rejects immediately (`409 DELEGATION_LOOP_DETECTED`) if `targetId` appears in `trace.slice(0, -1)`.
 * - Recomputes `depth = Math.max(0, trace.length - 1)` from trace array length, NEVER trusting
 *   any self-reported `depth` field inside the payload.
 */
export function validateDelegationTrace(traceInput, targetId, { maxDepth = 8 } = {}) {
  const target = String(targetId ?? "").trim();
  if (!target) {
    throw new W9Error(
      "INVALID_DELEGATION_TARGET",
      "validateDelegationTrace requires targetId",
      400,
    );
  }
  const rawTrace = Array.isArray(traceInput)
    ? traceInput
    : traceInput && Array.isArray(traceInput.trace)
      ? traceInput.trace
      : null;

  if (!rawTrace) {
    throw new W9Error(
      "INVALID_DELEGATION_TRACE",
      "validateDelegationTrace requires a trace array",
      400,
    );
  }

  const trace = rawTrace.map((item) => String(item ?? "").trim()).filter(Boolean);
  const ancestors = trace.slice(0, -1);
  const depth = Math.max(0, trace.length - 1);

  if (ancestors.includes(target)) {
    throw new W9Error(
      "DELEGATION_LOOP_DETECTED",
      `Delegation cycle rejected: target '${target}' already visited in [${ancestors.join(" -> ")}]`,
      409,
      { targetId: target, trace, depth },
    );
  }

  if (typeof maxDepth === "number" && depth > maxDepth) {
    throw new W9Error(
      "DELEGATION_DEPTH_EXCEEDED",
      `Recomputed delegation depth ${depth} exceeds maxDepth ${maxDepth}`,
      400,
      { targetId: target, trace, depth, maxDepth },
    );
  }

  return {
    ok: true,
    targetId: target,
    depth,
    trace,
  };
}

function dedupMembers(members) {
  const seenKeys = new Set();
  const out = [];
  for (const item of Array.isArray(members) ? members : []) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = `str:${trimmed.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push(trimmed);
    } else if (item && typeof item === "object") {
      const agentId = String(item.agentId ?? item.botId ?? item.id ?? item.name ?? "").trim();
      const name = String(item.name ?? item.handle ?? item.displayName ?? agentId).trim();
      if (!agentId || !name) continue;
      const key = `obj:${agentId.toLowerCase()}:${name.toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const normalized = { agentId, name };
      if (Array.isArray(item.aliases) && item.aliases.length > 0) {
        normalized.aliases = [
          ...new Set(item.aliases.map((a) => String(a ?? "").trim()).filter(Boolean)),
        ];
      }
      out.push(normalized);
    }
  }
  return out;
}

function dedupPeers(peers) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(peers) ? peers : []) {
    if (typeof p === "string") {
      const trimmed = p.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    } else if (p && typeof p === "object") {
      const key = String(p.peerId ?? p.environmentId ?? canonicalJson(p));
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...p });
    }
  }
  return out;
}

function matchMentionedMember(text, members) {
  const str = String(text ?? "");
  const match = /^\s*@([^\s,:;，：；!！?？]+)\s*[,:;，：；]?\s*([\s\S]*)$/.exec(str);
  if (!match) return null;
  const handleLower = match[1].toLowerCase();
  const cleanedText = match[2];

  for (const member of members) {
    if (typeof member === "string") {
      if (member.toLowerCase() === handleLower) {
        return { agentId: member, cleanedText };
      }
    } else if (member && typeof member === "object") {
      const nameMatch = member.name.toLowerCase() === handleLower;
      const idMatch = member.agentId.toLowerCase() === handleLower;
      const aliasMatch =
        Array.isArray(member.aliases) &&
        member.aliases.some((a) => a.toLowerCase() === handleLower);
      if (nameMatch || idMatch || aliasMatch) {
        return { agentId: member.agentId, cleanedText };
      }
    }
  }
  return null;
}

function mapChannelInstanceRow(row) {
  if (!row) return null;
  return {
    instanceId: row.instance_id,
    channelType: row.channel_type,
    boundAgentId: row.bound_agent_id,
    name: row.name,
    credentials: JSON.parse(row.credentials_json || "{}"),
    members: JSON.parse(row.members_json || "[]"),
    peers: JSON.parse(row.peers_json || "[]"),
    sessionNamespace: row.session_namespace,
    enabled: Boolean(row.enabled),
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function createChannelRouter({ store, now = () => Date.now() }) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw new W9Error("INVALID_STORE", "createChannelRouter requires a v3 SQLite store", 400);
  }

  function upsertChannelInstance({
    instanceId,
    channelType,
    boundAgentId,
    name = "",
    credentials = {},
    members = [],
    peers = [],
    sessionNamespace = "",
    enabled = true,
  }) {
    const id = String(instanceId ?? "").trim();
    const type = String(channelType ?? "")
      .trim()
      .toLowerCase();
    const agentId = String(boundAgentId ?? "").trim();
    if (!id || !agentId) {
      throw new W9Error(
        "INVALID_CHANNEL_INSTANCE",
        "upsertChannelInstance requires instanceId and boundAgentId",
        400,
      );
    }
    const allowlist = CHANNEL_CREDENTIAL_WHITELIST[type];
    if (!allowlist) {
      throw new W9Error(
        "UNSUPPORTED_CHANNEL_TYPE",
        `Unsupported channelType '${channelType}'`,
        400,
      );
    }

    const filteredCredentials = {};
    if (credentials && typeof credentials === "object") {
      for (const key of Object.keys(credentials)) {
        if (
          Object.hasOwn(credentials, key) &&
          allowlist.has(key) &&
          credentials[key] !== undefined
        ) {
          filteredCredentials[key] = credentials[key];
        }
      }
    }

    const cleanMembers = dedupMembers(members);
    const cleanPeers = dedupPeers(peers);
    const cleanNamespace = String(sessionNamespace ?? "").trim();
    const cleanName = String(name ?? "").trim();
    const ts = now();

    return store.withWriteTx((db) => {
      const existing = db
        .prepare("SELECT created_at_ms FROM channel_instances WHERE instance_id = ?")
        .get(id);
      const createdAtMs = existing ? existing.created_at_ms : ts;

      db.prepare(
        `INSERT INTO channel_instances (
          instance_id, channel_type, bound_agent_id, name,
          credentials_json, members_json, peers_json, session_namespace,
          enabled, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET
          channel_type = excluded.channel_type,
          bound_agent_id = excluded.bound_agent_id,
          name = excluded.name,
          credentials_json = excluded.credentials_json,
          members_json = excluded.members_json,
          peers_json = excluded.peers_json,
          session_namespace = excluded.session_namespace,
          enabled = excluded.enabled,
          updated_at_ms = excluded.updated_at_ms`,
      ).run(
        id,
        type,
        agentId,
        cleanName,
        JSON.stringify(filteredCredentials),
        JSON.stringify(cleanMembers),
        JSON.stringify(cleanPeers),
        cleanNamespace,
        enabled ? 1 : 0,
        createdAtMs,
        ts,
      );

      return mapChannelInstanceRow(
        db.prepare("SELECT * FROM channel_instances WHERE instance_id = ?").get(id),
      );
    });
  }

  function getChannelInstance(instanceId) {
    return mapChannelInstanceRow(
      store.db.prepare("SELECT * FROM channel_instances WHERE instance_id = ?").get(instanceId),
    );
  }

  function listChannelInstances({ channelType = null } = {}) {
    const rows = channelType
      ? store.db
          .prepare(
            "SELECT * FROM channel_instances WHERE channel_type = ? ORDER BY instance_id ASC",
          )
          .all(String(channelType).toLowerCase())
      : store.db.prepare("SELECT * FROM channel_instances ORDER BY instance_id ASC").all();
    return rows.map(mapChannelInstanceRow);
  }

  function routeInbound({
    platform,
    instanceId,
    chatId,
    messageId,
    senderId = null,
    text = "",
    explicitAgentId = null,
  }) {
    const normPlatform = String(platform ?? "")
      .trim()
      .toLowerCase();
    const normInstanceId = String(instanceId ?? "").trim();
    const normChatId = String(chatId ?? "").trim();
    const normMessageId = String(messageId ?? "").trim();

    if (!normPlatform || !normInstanceId || !normChatId || !normMessageId) {
      throw new W9Error(
        "INVALID_INBOUND_MESSAGE",
        "routeInbound requires platform, instanceId, chatId, and messageId",
        400,
      );
    }

    const ts = now();
    return store.withWriteTx((db) => {
      const row = db
        .prepare("SELECT * FROM channel_instances WHERE instance_id = ?")
        .get(normInstanceId);
      if (!row) {
        throw new W9Error(
          "CHANNEL_INSTANCE_NOT_FOUND",
          `Channel instance not found: ${normInstanceId}`,
          404,
        );
      }
      const instance = mapChannelInstanceRow(row);
      if (instance.channelType !== normPlatform) {
        throw new W9Error(
          "CHANNEL_PLATFORM_MISMATCH",
          `Instance '${normInstanceId}' belongs to '${instance.channelType}', not '${normPlatform}'`,
          400,
        );
      }

      const dedupInsert = db
        .prepare(
          `INSERT OR IGNORE INTO channel_inbound_dedup (
            platform, instance_id, chat_id, message_id, received_at_ms
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(normPlatform, normInstanceId, normChatId, normMessageId, ts);

      if (dedupInsert.changes === 0) {
        return {
          duplicate: true,
          platform: normPlatform,
          instanceId: normInstanceId,
          chatId: normChatId,
          messageId: normMessageId,
        };
      }

      const rawText = String(text ?? "");
      let targetAgentId = instance.boundAgentId;
      let matchedBy = "bound_default";
      let cleanedText = rawText;

      const trimmedExplicit =
        explicitAgentId !== null && explicitAgentId !== undefined
          ? String(explicitAgentId).trim()
          : "";
      if (trimmedExplicit) {
        targetAgentId = trimmedExplicit;
        matchedBy = "explicit";
      } else {
        const mention = matchMentionedMember(rawText, instance.members);
        if (mention) {
          targetAgentId = mention.agentId;
          matchedBy = "mention";
          cleanedText = mention.cleanedText;
        }
      }

      const sessionKey = `${instance.sessionNamespace || normPlatform}:${normInstanceId}:${normChatId}`;

      return {
        duplicate: false,
        platform: normPlatform,
        instanceId: normInstanceId,
        chatId: normChatId,
        messageId: normMessageId,
        senderId,
        targetAgentId,
        matchedBy,
        sessionKey,
        text: rawText,
        cleanedText,
      };
    });
  }

  return {
    upsertChannelInstance,
    getChannelInstance,
    listChannelInstances,
    routeInbound,
    validateDelegationTrace,
  };
}

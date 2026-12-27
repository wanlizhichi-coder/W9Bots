/**
 * W9Bots v3 Frontend Communication & Real-Time Sync Client
 *
 * Implements:
 * - Happy Eyeballs parallel gateway health racing with winner caching
 * - Bearer token lifecycle management
 * - Synchronous 0ms SWR cache with LRU eviction, HTTP 304 & afterSeq delta merging
 * - Resumable fetch-based SSE client with Authorization: Bearer + Last-Event-ID + resync callback
 * - Approvals, Group Rooms, Kanban / TaskDock, and Memory v3 TypeScript APIs
 */

// ============================================================================
// Frozen Contract Types
// ============================================================================

export interface V3ApprovalCard {
  approvalId: string;
  kind: string;
  status: "pending" | "allowed" | "denied" | "expired" | "cancelled";
  botKey: string;
  sourceSessionKey: string;
  runId: string | null;
  taskId: string | null;
  requestBinding: string;
  presentation: {
    title?: string;
    summary?: string;
    command?: string;
    host?: string;
    riskLevel?: "low" | "medium" | "high";
    details?: Record<string, unknown>;
  };
  allowedDecisions: string[];
  audienceSessions: string[];
  runtimeEpoch: number;
  revision: number;
  expiresAtMs: number;
  decision: string | null;
  resolvedBy: string | null;
  resolvedAtMs: number | null;
}

export interface V3GroupMember {
  roomId: string;
  memberId: string;
  hostId: string;
  threadId: string;
  botId: string;
  displayName: string;
  handle: string;
  roleSnapshot: string;
  powerLevel: number;
  status: "active" | "muted" | "removed";
  lastDeliveredSeq: number;
}

export interface V3GroupMessage {
  roomId: string;
  seq: number;
  messageId: string;
  senderType: "human" | "agent" | "system";
  senderMemberId: string | null;
  senderName: string;
  content: string;
  mentionedMemberIds: string[];
  replyToSeq: number | null;
  hopCount: number;
  humanEpoch: number;
  isNotifyOnly: boolean;
  createdAtMs: number;
}

export interface V3RoomWakeupOutcome {
  memberId: string;
  status: string;
  reason?: string | undefined;
  atMs?: number | undefined;
}

export interface V3GroupRoom {
  roomId: string;
  title: string;
  leaderMemberId: string | null;
  unmentionedPolicy: "none" | "last_speaker" | "all" | "leader";
  allowAgentMentions: boolean;
  maxAgentHops: number;
  relayPaused: boolean;
  relayPauseReason: string | null;
  humanEpoch: number;
  rosterVersion: number;
  memoryVersion: number;
  memoryMd: string;
  lastSeq: number;
  members: V3GroupMember[];
  activeWakeups?: ReadonlyArray<string> | undefined;
  recentWakeupOutcomes?: ReadonlyArray<V3RoomWakeupOutcome> | undefined;
}

export interface V3TaskItem {
  taskId: string;
  title: string;
  spec: string;
  status: string;
  decisionStatus: string;
  stallCount: number;
  assignee: string | null;
  assigneeBotId?: string | null | undefined;
  priority: number;
  rowVersion: number;
  submissionId: string | null;
  prChecks: Array<{ prId: string; state: string; ci: string; review: string }>;
  createdAtMs: number;
  updatedAtMs: number;
  pendingApprovalId?: string | null | undefined;
  allowedApprovalId?: string | null | undefined;
  originKind?: string | null | undefined;
  originId?: string | null | undefined;
  roomId?: string | null | undefined;
}

export interface V3KanbanBoard {
  building: V3TaskItem[];
  validating: V3TaskItem[];
  needs_review: V3TaskItem[];
  ready: V3TaskItem[];
  archive: V3TaskItem[];
}

export interface V3DockTask {
  id: string;
  title: string;
  groupLabel: string;
  status: "pending" | "running" | "success" | "error" | "cancelled";
  progress?: number;
  hasResult?: boolean;
  completedAtMs?: number;
  threadUrl?: string;
  error?: string;
}

export interface V3DeltaSyncResult {
  notModified: boolean;
  etag: string | null;
  latestSeq: number;
  messages: unknown[];
  updatedMessages: unknown[];
}

// ============================================================================
// Auxiliary & Memory Types
// ============================================================================

export interface V3MemoryFact {
  factId: string;
  namespace: string;
  content: string;
  status: string;
  confidence: number;
  visibility: string;
  updatedAtMs: number;
}

export interface V3MemoryProposal {
  proposalId: string;
  namespace: string;
  factText: string;
  status: string;
  proposedBy: string;
  createdAtMs: number;
}

export interface V3RequestOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface V3SseEvent {
  id?: string;
  event: string;
  data: unknown;
}

export interface V3ResumableSseOptions {
  onEvent: (ev: V3SseEvent) => void;
  onOpen?: (() => void) | undefined;
  onResync?: ((info: unknown) => void) | undefined;
  onError?: ((err: unknown) => void) | undefined;
  initialLastEventId?: string | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
  baseUrl?: string | undefined;
  initialBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  readIdleTimeoutMs?: number | undefined;
}

export interface V3SwrCacheEntry<T> {
  data: T;
  etag: string | null;
  latestSeq: number;
  updatedAtMs: number;
}

export interface V3SwrSetInput<T> {
  data: T;
  etag?: string | null;
  latestSeq?: number;
}

export interface V3SwrDeltaInput<T = unknown> {
  notModified?: boolean;
  etag?: string | null;
  latestSeq?: number;
  messages?: unknown[];
  updatedMessages?: unknown[];
  data?: T;
  merge?: (prev: T, delta: V3DeltaSyncResult) => T;
}

export interface V3SwrCache<T> {
  get(key: string): V3SwrCacheEntry<T> | undefined;
  set(key: string, value: V3SwrSetInput<T>): V3SwrCacheEntry<T>;
  mergeDelta(key: string, delta: V3SwrDeltaInput<T>): V3SwrCacheEntry<T> | undefined;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  size(): number;
  keys(): string[];
}

export interface V3PostRoomMessageResult {
  message: V3GroupMessage;
  seq: number;
  messageId: string;
  wakeTargets?: ReadonlyArray<string>;
  wakeupsQueued?: ReadonlyArray<unknown>;
  relayPaused: boolean;
}

export class V3GatewayError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(message: string, status = 500, code = "GATEWAY_ERROR", details?: unknown) {
    super(message);
    this.name = "V3GatewayError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// ============================================================================
// Environment & Storage Helpers
// ============================================================================

const GATEWAY_OVERRIDE_KEY = "w9bots:gateway-url";
const V3_AUTH_TOKEN_KEY = "w9bots:v3-auth-token";
const DEFAULT_GATEWAY_URL = "http://127.0.0.1:8319";
const DEFAULT_RACE_CACHE_TTL_MS = 30_000;
const AUTO_DISMISS_DELAY_MS = 3_000;

function readImportMetaEnv(
  key: "VITE_W9_GATEWAY_URL" | "VITE_W9_GATEWAY_URLS" | "VITE_W9_GATEWAY_TOKEN",
): string {
  // Exact unparenthesized `import.meta.env.VITE_*` member expressions so Vite /
  // Rolldown statically inlines build-time env vars into production bundles,
  // while `try/catch` keeps Node.js ESM tests (where import.meta.env is undefined) safe.
  try {
    let val: unknown;
    if (key === "VITE_W9_GATEWAY_URL") {
      val = import.meta.env.VITE_W9_GATEWAY_URL as string | undefined;
    } else if (key === "VITE_W9_GATEWAY_URLS") {
      val = import.meta.env.VITE_W9_GATEWAY_URLS as string | undefined;
    } else if (key === "VITE_W9_GATEWAY_TOKEN") {
      val = import.meta.env.VITE_W9_GATEWAY_TOKEN as string | undefined;
    }
    return typeof val === "string" ? val.trim() : "";
  } catch {
    return "";
  }
}

function getStorageSafe(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore storage access errors (private mode / sandbox / SSR)
  }
  return null;
}

function normalizeBaseUrl(raw: string): string {
  return String(raw ?? "").trim().replace(/\/+$/, "");
}

// ============================================================================
// Token Management
// ============================================================================

let memoryAuthToken: string | null = null;
let authTokenExplicitlySet = false;

export function getV3AuthToken(): string | null {
  if (memoryAuthToken !== null) {
    return memoryAuthToken;
  }
  if (authTokenExplicitlySet) {
    return null;
  }
  const storage = getStorageSafe();
  if (storage) {
    try {
      const stored = storage.getItem(V3_AUTH_TOKEN_KEY)?.trim();
      if (stored) {
        memoryAuthToken = stored;
        return stored;
      }
    } catch {
      // ignore
    }
  }
  const envToken = readImportMetaEnv("VITE_W9_GATEWAY_TOKEN");
  return envToken || null;
}

export function setV3AuthToken(token: string | null): void {
  const normalized = typeof token === "string" ? token.trim() : "";
  memoryAuthToken = normalized || null;
  authTokenExplicitlySet = true;
  const storage = getStorageSafe();
  if (storage) {
    try {
      if (memoryAuthToken) {
        storage.setItem(V3_AUTH_TOKEN_KEY, memoryAuthToken);
      } else {
        storage.removeItem(V3_AUTH_TOKEN_KEY);
      }
    } catch {
      // ignore
    }
  }
}

function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = getV3AuthToken();
  if (token && !headers.Authorization && !headers.authorization) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

// ============================================================================
// Happy Eyeballs Parallel Gateway Racing & Route Caching
// ============================================================================

interface GatewayRaceCacheEntry {
  url: string;
  expiresAtMs: number;
}

let cachedDefaultGatewayUrl: GatewayRaceCacheEntry | null = null;
const raceCacheByFetch = new WeakMap<typeof fetch, Map<string, GatewayRaceCacheEntry>>();

function getRaceCacheMap(fetchFn: typeof fetch): Map<string, GatewayRaceCacheEntry> {
  let map = raceCacheByFetch.get(fetchFn);
  if (!map) {
    map = new Map();
    raceCacheByFetch.set(fetchFn, map);
  }
  return map;
}

export function resetV3GatewayCache(): void {
  cachedDefaultGatewayUrl = null;
  const defaultFetch = globalThis.fetch;
  if (typeof defaultFetch === "function") {
    raceCacheByFetch.delete(defaultFetch);
  }
}

export function getCandidateGatewayUrls(): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const add = (raw: string | null | undefined) => {
    const normalized = normalizeBaseUrl(raw ?? "");
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      list.push(normalized);
    }
  };

  const storage = getStorageSafe();
  if (storage) {
    try {
      add(storage.getItem(GATEWAY_OVERRIDE_KEY));
    } catch {
      // ignore
    }
  }

  if (cachedDefaultGatewayUrl && cachedDefaultGatewayUrl.expiresAtMs > Date.now()) {
    add(cachedDefaultGatewayUrl.url);
  }

  add(readImportMetaEnv("VITE_W9_GATEWAY_URL"));
  const multiEnv = readImportMetaEnv("VITE_W9_GATEWAY_URLS");
  if (multiEnv) {
    for (const part of multiEnv.split(",")) {
      add(part);
    }
  }
  add(DEFAULT_GATEWAY_URL);
  return list;
}

/**
 * Happy Eyeballs parallel health-check race across candidate gateway URLs.
 * Launches all `/health` probes simultaneously, immediately selects the first
 * 2xx responder, aborts all slower in-flight probes, and caches the winner.
 */
export async function raceFastestGatewayUrl(
  candidates: readonly string[],
  opts?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<string> {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const clean = normalizeBaseUrl(raw);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  if (normalized.length === 0) {
    throw new V3GatewayError("No gateway URL candidates provided", 0, "NO_CANDIDATES");
  }

  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new V3GatewayError("Fetch implementation is unavailable", 0, "FETCH_UNAVAILABLE");
  }

  const cacheKey = normalized.join("|");
  const cacheMap = getRaceCacheMap(fetchImpl);
  const nowMs = Date.now();
  const cached = cacheMap.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.url;
  }

  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 2500;

  const controllers = normalized.map(() => new AbortController());
  const timers: Array<ReturnType<typeof globalThis.setTimeout>> = [];
  let settled = false;

  const abortAllExcept = (winnerIndex: number) => {
    for (let i = 0; i < controllers.length; i++) {
      if (i !== winnerIndex && !controllers[i]!.signal.aborted) {
        controllers[i]!.abort();
      }
    }
  };

  const clearAllTimers = () => {
    for (const t of timers) {
      globalThis.clearTimeout(t);
    }
    timers.length = 0;
  };

  const probeCandidate = async (base: string, index: number): Promise<string> => {
    const ctrl = controllers[index]!;
    const timer = globalThis.setTimeout(() => {
      if (!ctrl.signal.aborted) ctrl.abort();
    }, timeoutMs);
    timers.push(timer);

    try {
      const response = await fetchImpl(`${base}/health`, {
        method: "GET",
        headers: buildAuthHeaders(),
        signal: ctrl.signal,
      });
      globalThis.clearTimeout(timer);
      if (!response.ok) {
        throw new Error(`Health check HTTP ${response.status} for ${base}`);
      }
      if (!settled) {
        settled = true;
        abortAllExcept(index);
        clearAllTimers();
      }
      return base;
    } catch (err) {
      globalThis.clearTimeout(timer);
      throw err instanceof Error ? err : new Error(String(err));
    }
  };

  try {
    const winner = await Promise.any(normalized.map((base, i) => probeCandidate(base, i)));
    const entry: GatewayRaceCacheEntry = {
      url: winner,
      expiresAtMs: Date.now() + DEFAULT_RACE_CACHE_TTL_MS,
    };
    cacheMap.set(cacheKey, entry);
    if (!opts?.fetchImpl || opts.fetchImpl === globalThis.fetch) {
      cachedDefaultGatewayUrl = entry;
    }
    return winner;
  } catch (err) {
    clearAllTimers();
    const reasons =
      err instanceof AggregateError
        ? err.errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")
        : err instanceof Error
          ? err.message
          : String(err);
    throw new V3GatewayError(
      `All gateway candidates failed health check: ${reasons}`,
      0,
      "GATEWAY_UNREACHABLE",
      err,
    );
  }
}

export async function resolveV3GatewayBaseUrl(opts?: V3RequestOptions): Promise<string> {
  if (opts?.baseUrl) {
    return normalizeBaseUrl(opts.baseUrl);
  }
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  if (
    fetchImpl === globalThis.fetch &&
    cachedDefaultGatewayUrl &&
    cachedDefaultGatewayUrl.expiresAtMs > Date.now()
  ) {
    return cachedDefaultGatewayUrl.url;
  }
  const candidates = getCandidateGatewayUrls();
  if (candidates.length === 1) {
    return candidates[0]!;
  }
  return raceFastestGatewayUrl(candidates, {
    fetchImpl,
    ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
}

// ============================================================================
// Core HTTP Request Helper
// ============================================================================

async function v3Request(
  path: string,
  init: RequestInit = {},
  opts?: V3RequestOptions,
): Promise<Response> {
  const fetchImpl = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new V3GatewayError("Fetch implementation is unavailable", 0, "FETCH_UNAVAILABLE");
  }

  const isAbsolute = path.startsWith("http://") || path.startsWith("https://");
  const baseUrl = isAbsolute ? "" : await resolveV3GatewayBaseUrl(opts);
  const fullUrl = isAbsolute ? path : `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

  const mergedHeaders = buildAuthHeaders(
    init.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Array.isArray(init.headers)
        ? Object.fromEntries(init.headers)
        : (init.headers as Record<string, string> | undefined),
  );

  const parentSignal = opts?.signal ?? init.signal ?? undefined;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 10_000;

  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = globalThis.setTimeout(() => {
    if (!ctrl.signal.aborted) ctrl.abort();
  }, timeoutMs);

  try {
    return await fetchImpl(fullUrl, {
      ...init,
      headers: mergedHeaders,
      signal: ctrl.signal,
    });
  } catch (err) {
    if (!isAbsolute && !opts?.baseUrl && fetchImpl === globalThis.fetch) {
      cachedDefaultGatewayUrl = null;
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}

async function throwV3ResponseError(response: Response): Promise<never> {
  let message = `Gateway HTTP ${response.status}`;
  let code = `HTTP_${response.status}`;
  let details: unknown = undefined;
  try {
    const text = await response.text();
    if (text) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.error === "string") message = parsed.error;
        else if (typeof parsed.message === "string") message = parsed.message;
        if (typeof parsed.code === "string") code = parsed.code;
        details = parsed;
      } catch {
        message = text;
      }
    }
  } catch {
    // ignore body read error
  }
  throw new V3GatewayError(message, response.status, code, details);
}

function buildJsonRequestInit(init: RequestInit): RequestInit {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)
      ? (init.headers as Record<string, string>)
      : {}),
  };
  if (init.body !== undefined && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json";
  }
  return { ...init, headers };
}

async function v3Json<T>(
  path: string,
  init: RequestInit = {},
  opts?: V3RequestOptions,
): Promise<T> {
  const response = await v3Request(path, buildJsonRequestInit(init), opts);
  if (!response.ok) {
    await throwV3ResponseError(response);
  }

  return (await response.json()) as T;
}

/** Like `v3Json`, but tolerates `204 No Content` / empty bodies (used by DELETE / PATCH). */
async function v3JsonMaybeEmpty<T>(
  path: string,
  init: RequestInit = {},
  opts?: V3RequestOptions,
): Promise<T | null> {
  const response = await v3Request(path, buildJsonRequestInit(init), opts);
  if (!response.ok) {
    await throwV3ResponseError(response);
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    return null;
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// ============================================================================
// SWR 0ms Cache with LRU Eviction & Delta / HTTP 304 Merging
// ============================================================================

function getMessageIdentity(item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  if (typeof rec.id === "string" && rec.id) return `id:${rec.id}`;
  if (typeof rec.id === "number" && Number.isFinite(rec.id)) return `id:${rec.id}`;
  if (typeof rec.messageId === "string" && rec.messageId) return `mid:${rec.messageId}`;
  if (typeof rec.message_id === "string" && rec.message_id) return `mid:${rec.message_id}`;
  if (typeof rec.seq === "number" && Number.isFinite(rec.seq)) return `seq:${rec.seq}`;
  return null;
}

function getNumericSeq(item: unknown): number | null {
  if (!item || typeof item !== "object") return null;
  const seq = (item as Record<string, unknown>).seq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : null;
}

function mergeMessageArrays(
  existing: readonly unknown[],
  appended: readonly unknown[],
  updated: readonly unknown[],
): { items: unknown[]; maxSeq: number } {
  const result: unknown[] = [];
  const indexByKey = new Map<string, number>();
  let maxSeq = 0;

  const trackSeq = (item: unknown) => {
    const seq = getNumericSeq(item);
    if (seq !== null && seq > maxSeq) maxSeq = seq;
  };

  for (const item of existing) {
    const key = getMessageIdentity(item);
    if (key) indexByKey.set(key, result.length);
    result.push(item);
    trackSeq(item);
  }

  const upsert = (item: unknown, shallowMerge: boolean) => {
    trackSeq(item);
    const key = getMessageIdentity(item);
    if (key && indexByKey.has(key)) {
      const idx = indexByKey.get(key)!;
      const prev = result[idx];
      if (
        shallowMerge &&
        prev &&
        typeof prev === "object" &&
        !Array.isArray(prev) &&
        item &&
        typeof item === "object" &&
        !Array.isArray(item)
      ) {
        result[idx] = { ...(prev as Record<string, unknown>), ...(item as Record<string, unknown>) };
      } else {
        result[idx] = item;
      }
      return;
    }
    if (key) indexByKey.set(key, result.length);
    result.push(item);
  };

  for (const item of updated) {
    upsert(item, true);
  }
  for (const item of appended) {
    upsert(item, false);
  }

  if (result.length > 1 && result.every((item) => getNumericSeq(item) !== null)) {
    result.sort((a, b) => (getNumericSeq(a) ?? 0) - (getNumericSeq(b) ?? 0));
  }

  return { items: result, maxSeq };
}

export function createBotSwrCache<T>(opts?: {
  maxEntries?: number;
  merge?: (prev: T, delta: V3DeltaSyncResult) => T;
}): V3SwrCache<T> {
  const maxEntries =
    typeof opts?.maxEntries === "number" && Number.isFinite(opts.maxEntries) && opts.maxEntries >= 1
      ? Math.floor(opts.maxEntries)
      : 64;

  const store = new Map<string, V3SwrCacheEntry<T>>();

  const touch = (key: string, entry: V3SwrCacheEntry<T>) => {
    store.delete(key);
    store.set(key, entry);
    while (store.size > maxEntries) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  };

  const get = (key: string): V3SwrCacheEntry<T> | undefined => {
    const existing = store.get(key);
    if (!existing) return undefined;
    touch(key, existing);
    return existing;
  };

  const set = (key: string, value: V3SwrSetInput<T>): V3SwrCacheEntry<T> => {
    const entry: V3SwrCacheEntry<T> = {
      data: value.data,
      etag: value.etag ?? null,
      latestSeq:
        typeof value.latestSeq === "number" && Number.isFinite(value.latestSeq)
          ? value.latestSeq
          : 0,
      updatedAtMs: Date.now(),
    };
    touch(key, entry);
    return entry;
  };

  const mergeDelta = (key: string, delta: V3SwrDeltaInput<T>): V3SwrCacheEntry<T> | undefined => {
    const existing = store.get(key);
    const normalizedDelta: V3DeltaSyncResult = {
      notModified: Boolean(delta.notModified),
      etag: delta.etag ?? null,
      latestSeq:
        typeof delta.latestSeq === "number" && Number.isFinite(delta.latestSeq)
          ? delta.latestSeq
          : 0,
      messages: Array.isArray(delta.messages) ? delta.messages : [],
      updatedMessages: Array.isArray(delta.updatedMessages) ? delta.updatedMessages : [],
    };

    if (normalizedDelta.notModified) {
      if (!existing) return undefined;
      const updatedEntry: V3SwrCacheEntry<T> = {
        data: existing.data,
        etag: normalizedDelta.etag ?? existing.etag,
        latestSeq: Math.max(existing.latestSeq, normalizedDelta.latestSeq),
        updatedAtMs: Date.now(),
      };
      touch(key, updatedEntry);
      return updatedEntry;
    }

    const customMerge = delta.merge ?? opts?.merge;
    if (existing && customMerge) {
      const nextData = customMerge(existing.data, normalizedDelta);
      const nextEntry: V3SwrCacheEntry<T> = {
        data: nextData,
        etag: normalizedDelta.etag ?? existing.etag,
        latestSeq: Math.max(existing.latestSeq, normalizedDelta.latestSeq),
        updatedAtMs: Date.now(),
      };
      touch(key, nextEntry);
      return nextEntry;
    }

    if (delta.data !== undefined) {
      const nextEntry: V3SwrCacheEntry<T> = {
        data: delta.data,
        etag: normalizedDelta.etag ?? existing?.etag ?? null,
        latestSeq: Math.max(existing?.latestSeq ?? 0, normalizedDelta.latestSeq),
        updatedAtMs: Date.now(),
      };
      touch(key, nextEntry);
      return nextEntry;
    }

    if (!existing) {
      const merged = mergeMessageArrays([], normalizedDelta.messages, normalizedDelta.updatedMessages);
      const nextEntry: V3SwrCacheEntry<T> = {
        data: merged.items as unknown as T,
        etag: normalizedDelta.etag,
        latestSeq: Math.max(normalizedDelta.latestSeq, merged.maxSeq),
        updatedAtMs: Date.now(),
      };
      touch(key, nextEntry);
      return nextEntry;
    }

    if (Array.isArray(existing.data)) {
      const merged = mergeMessageArrays(
        existing.data,
        normalizedDelta.messages,
        normalizedDelta.updatedMessages,
      );
      const nextEntry: V3SwrCacheEntry<T> = {
        data: merged.items as unknown as T,
        etag: normalizedDelta.etag ?? existing.etag,
        latestSeq: Math.max(existing.latestSeq, normalizedDelta.latestSeq, merged.maxSeq),
        updatedAtMs: Date.now(),
      };
      touch(key, nextEntry);
      return nextEntry;
    }

    if (
      existing.data &&
      typeof existing.data === "object" &&
      Array.isArray((existing.data as Record<string, unknown>).messages)
    ) {
      const prevObj = existing.data as Record<string, unknown>;
      const merged = mergeMessageArrays(
        prevObj.messages as unknown[],
        normalizedDelta.messages,
        normalizedDelta.updatedMessages,
      );
      const nextSeq = Math.max(existing.latestSeq, normalizedDelta.latestSeq, merged.maxSeq);
      const nextObj: Record<string, unknown> = {
        ...prevObj,
        messages: merged.items,
      };
      if ("latestSeq" in prevObj) nextObj.latestSeq = nextSeq;
      if ("lastSeq" in prevObj) nextObj.lastSeq = nextSeq;

      const nextEntry: V3SwrCacheEntry<T> = {
        data: nextObj as unknown as T,
        etag: normalizedDelta.etag ?? existing.etag,
        latestSeq: nextSeq,
        updatedAtMs: Date.now(),
      };
      touch(key, nextEntry);
      return nextEntry;
    }

    const fallbackEntry: V3SwrCacheEntry<T> = {
      data: existing.data,
      etag: normalizedDelta.etag ?? existing.etag,
      latestSeq: Math.max(existing.latestSeq, normalizedDelta.latestSeq),
      updatedAtMs: Date.now(),
    };
    touch(key, fallbackEntry);
    return fallbackEntry;
  };

  return {
    get,
    set,
    mergeDelta,
    has: (key: string) => store.has(key),
    delete: (key: string) => store.delete(key),
    clear: () => store.clear(),
    size: () => store.size,
    keys: () => Array.from(store.keys()),
  };
}

// ============================================================================
// Incremental Bot Messages Sync (afterSeq / updatedSinceMs / ETag 304)
// ============================================================================

export async function fetchIncrementalBotMessages(
  botKey: string,
  opts?: {
    afterSeq?: number;
    updatedSinceMs?: number;
    etag?: string | null;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
): Promise<V3DeltaSyncResult> {
  const params = new URLSearchParams();
  if (typeof opts?.afterSeq === "number" && Number.isFinite(opts.afterSeq)) {
    params.set("afterSeq", String(opts.afterSeq));
  }
  if (typeof opts?.updatedSinceMs === "number" && Number.isFinite(opts.updatedSinceMs)) {
    params.set("updatedSinceMs", String(opts.updatedSinceMs));
  }

  const qs = params.toString();
  const path = `/api/bots/${encodeURIComponent(botKey)}/messages${qs ? `?${qs}` : ""}`;

  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts?.etag) {
    headers["If-None-Match"] = opts.etag;
  }

  const response = await v3Request(path, { method: "GET", headers }, opts);
  const responseEtag = response.headers.get("etag") ?? null;

  if (response.status === 304) {
    return {
      notModified: true,
      etag: responseEtag ?? opts?.etag ?? null,
      latestSeq: opts?.afterSeq ?? 0,
      messages: [],
      updatedMessages: [],
    };
  }

  if (!response.ok) {
    throw new V3GatewayError(
      `Incremental bot messages HTTP ${response.status}`,
      response.status,
      `HTTP_${response.status}`,
    );
  }

  const body = (await response.json()) as Record<string, unknown>;
  const rawMessages = Array.isArray(body.messages)
    ? body.messages
    : body.bot && typeof body.bot === "object" && Array.isArray((body.bot as Record<string, unknown>).messages)
      ? ((body.bot as Record<string, unknown>).messages as unknown[])
      : [];
  const rawUpdated = Array.isArray(body.updatedMessages)
    ? body.updatedMessages
    : Array.isArray(body.updated_messages)
      ? (body.updated_messages as unknown[])
      : [];

  let computedSeq = opts?.afterSeq ?? 0;
  for (const item of [...rawMessages, ...rawUpdated]) {
    const seq = getNumericSeq(item);
    if (seq !== null && seq > computedSeq) computedSeq = seq;
  }

  const explicitSeq =
    typeof body.latestSeq === "number" && Number.isFinite(body.latestSeq)
      ? body.latestSeq
      : typeof body.latest_seq === "number" && Number.isFinite(body.latest_seq)
        ? body.latest_seq
        : typeof body.lastSeq === "number" && Number.isFinite(body.lastSeq)
          ? body.lastSeq
          : computedSeq;

  return {
    notModified: false,
    etag: responseEtag ?? (typeof body.etag === "string" ? body.etag : null),
    latestSeq: Math.max(explicitSeq, computedSeq),
    messages: rawMessages,
    updatedMessages: rawUpdated,
  };
}

// ============================================================================
// Resumable Fetch-Based SSE Client (Bearer Auth + Last-Event-ID + Resync)
// ============================================================================

const V3_SSE_READ_IDLE_TIMEOUT_MS = 65_000;
const V3_SSE_VISIBILITY_STALE_MS = 30_000;

async function readV3ChunkWithIdleTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<ReadableStreamReadResult<T>> {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let timedOut = false;
  try {
    return await new Promise<ReadableStreamReadResult<T>>((resolve, reject) => {
      timer = globalThis.setTimeout(() => {
        timedOut = true;
        try {
          onTimeout();
        } catch {
          // ignore abort callback error
        }
        reject(
          new V3GatewayError(
            `SSE read idle timeout after ${timeoutMs}ms`,
            0,
            "SSE_READ_IDLE_TIMEOUT",
          ),
        );
      }, timeoutMs);
      reader.read().then(
        (result) => {
          if (!timedOut) resolve(result);
        },
        (err) => {
          if (!timedOut) reject(err);
        },
      );
    });
  } finally {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
    }
  }
}

export function subscribeResumableSse(
  path: string,
  opts: V3ResumableSseOptions,
): () => void {
  const internalCtrl = new AbortController();
  const externalSignal = opts.signal;

  if (externalSignal?.aborted) {
    internalCtrl.abort();
    return () => {};
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const initialBackoffMs =
    typeof opts.initialBackoffMs === "number" && opts.initialBackoffMs >= 0
      ? opts.initialBackoffMs
      : 250;
  const maxBackoffMs =
    typeof opts.maxBackoffMs === "number" && opts.maxBackoffMs >= initialBackoffMs
      ? opts.maxBackoffMs
      : 10_000;
  const readIdleTimeoutMs =
    typeof opts.readIdleTimeoutMs === "number" &&
    Number.isFinite(opts.readIdleTimeoutMs) &&
    opts.readIdleTimeoutMs > 0
      ? opts.readIdleTimeoutMs
      : V3_SSE_READ_IDLE_TIMEOUT_MS;

  let activeAttemptCtrl: AbortController | null = null;
  let wakeSleep: (() => void) | null = null;
  let backoffMs = initialBackoffMs;
  let immediateReconnect = false;
  let lastByteAtMs = Date.now();
  let wasHidden =
    typeof document !== "undefined" && document.visibilityState === "hidden";

  const triggerWakeReconnect = () => {
    if (internalCtrl.signal.aborted) return;
    backoffMs = initialBackoffMs;
    immediateReconnect = true;
    if (activeAttemptCtrl && !activeAttemptCtrl.signal.aborted) {
      activeAttemptCtrl.abort();
    }
    if (wakeSleep) {
      const wake = wakeSleep;
      wakeSleep = null;
      wake();
    }
  };

  const onOnline = () => {
    triggerWakeReconnect();
  };

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      wasHidden = true;
      return;
    }
    if (document.visibilityState === "visible") {
      const resumedFromHidden = wasHidden;
      wasHidden = false;
      if (resumedFromHidden && Date.now() - lastByteAtMs > V3_SSE_VISIBILITY_STALE_MS) {
        triggerWakeReconnect();
      }
    }
  };

  let listenersCleanedUp = false;
  const cleanupEnvListeners = () => {
    if (listenersCleanedUp) return;
    listenersCleanedUp = true;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("online", onOnline);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", onOnline);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const onExternalAbort = () => internalCtrl.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  internalCtrl.signal.addEventListener(
    "abort",
    () => {
      cleanupEnvListeners();
      if (activeAttemptCtrl && !activeAttemptCtrl.signal.aborted) {
        activeAttemptCtrl.abort();
      }
      if (wakeSleep) {
        const wake = wakeSleep;
        wakeSleep = null;
        wake();
      }
    },
    { once: true },
  );

  const unsubscribe = () => {
    cleanupEnvListeners();
    if (!internalCtrl.signal.aborted) {
      internalCtrl.abort();
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  void (async () => {
    let lastEventId: string | undefined = opts.initialLastEventId || undefined;
    let serverRetryMs: number | null = null;

    const isAbsolute = path.startsWith("http://") || path.startsWith("https://");

    try {
      while (!internalCtrl.signal.aborted) {
        let receivedFrame = false;
        immediateReconnect = false;
        const attemptCtrl = new AbortController();
        activeAttemptCtrl = attemptCtrl;
        const onLoopAbort = () => {
          if (!attemptCtrl.signal.aborted) attemptCtrl.abort();
        };
        if (internalCtrl.signal.aborted) {
          attemptCtrl.abort();
        } else {
          internalCtrl.signal.addEventListener("abort", onLoopAbort, { once: true });
        }

        try {
          if (typeof fetchImpl !== "function") {
            throw new V3GatewayError("Fetch implementation is unavailable", 0, "FETCH_UNAVAILABLE");
          }

          const baseUrl = isAbsolute
            ? ""
            : await resolveV3GatewayBaseUrl({
                fetchImpl,
                ...(opts.baseUrl === undefined ? {} : { baseUrl: opts.baseUrl }),
              });
          const fullUrl = isAbsolute ? path : `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

          const headers = buildAuthHeaders({
            Accept: "text/event-stream",
            "Cache-Control": "no-cache",
          });
          if (lastEventId) {
            headers["Last-Event-ID"] = lastEventId;
          }

          const response = await fetchImpl(fullUrl, {
            method: "GET",
            headers,
            signal: attemptCtrl.signal,
          });

          if (!response.ok || !response.body) {
            throw new V3GatewayError(
              `SSE HTTP ${response.status}`,
              response.status,
              `SSE_HTTP_${response.status}`,
            );
          }

          backoffMs = initialBackoffMs;
          lastByteAtMs = Date.now();
          try {
            opts.onOpen?.();
          } catch {
            // isolate callback failure
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();

          let buffer = "";
          let currentEvent = "message";
          let currentId: string | undefined = undefined;
          let dataLines: string[] = [];

          const dispatchFrame = () => {
            const eventName = currentEvent || "message";
            const frameId = currentId;
            const hasData = dataLines.length > 0;
            const rawData = dataLines.join("\n");

            currentEvent = "message";
            currentId = undefined;
            dataLines = [];

            if (!hasData && eventName === "message") {
              return;
            }

            receivedFrame = true;
            if (frameId !== undefined && frameId !== "" && eventName !== "resync") {
              lastEventId = frameId;
            }

            let parsedData: unknown = rawData;
            if (rawData.length > 0) {
              try {
                parsedData = JSON.parse(rawData);
              } catch {
                parsedData = rawData;
              }
            }

            if (eventName === "resync") {
              try {
                opts.onResync?.(parsedData);
              } catch {
                // isolate callback failure
              }
              return;
            }

            try {
              opts.onEvent({
                ...(frameId !== undefined && frameId !== "" ? { id: frameId } : {}),
                event: eventName,
                data: parsedData,
              });
            } catch {
              // isolate callback failure
            }
          };

          const processLine = (rawLine: string) => {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
            if (line === "") {
              dispatchFrame();
              return;
            }
            if (line.startsWith(":")) {
              return;
            }
            const colonIdx = line.indexOf(":");
            const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
            let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
            if (value.startsWith(" ")) {
              value = value.slice(1);
            }

            if (field === "event") {
              currentEvent = value.trim() || "message";
            } else if (field === "data") {
              dataLines.push(value);
            } else if (field === "id") {
              if (!value.includes("\0")) {
                currentId = value;
              }
            } else if (field === "retry") {
              const parsed = Number.parseInt(value, 10);
              if (Number.isFinite(parsed) && parsed >= 0) {
                serverRetryMs = parsed;
              }
            }
          };

          try {
            while (!internalCtrl.signal.aborted && !attemptCtrl.signal.aborted) {
              const { value, done } = await readV3ChunkWithIdleTimeout(
                reader,
                readIdleTimeoutMs,
                () => {
                  if (!attemptCtrl.signal.aborted) attemptCtrl.abort();
                  void reader.cancel().catch(() => {});
                },
              );
              if (done) {
                const tail = decoder.decode();
                if (tail) buffer += tail;
                if (buffer.length > 0) {
                  for (const line of buffer.split(/\r\n|\n|\r/)) {
                    processLine(line);
                  }
                  buffer = "";
                }
                if (dataLines.length > 0 || currentEvent !== "message") {
                  dispatchFrame();
                }
                break;
              }

              lastByteAtMs = Date.now();
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split(/\r\n|\n|\r/);
              buffer = lines.pop() ?? "";
              for (const line of lines) {
                processLine(line);
                if (internalCtrl.signal.aborted || attemptCtrl.signal.aborted) break;
              }
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // ignore
            }
          }
        } catch (err) {
          if (internalCtrl.signal.aborted) break;
          if (!isAbsolute && !opts.baseUrl) {
            cachedDefaultGatewayUrl = null;
            if (fetchImpl === globalThis.fetch) {
              raceCacheByFetch.delete(fetchImpl);
            }
          }
          if (err instanceof V3GatewayError && (err.status === 401 || err.status === 403)) {
            try {
              opts.onError?.(err);
            } catch {
              // isolate error callback
            }
            break;
          }
          if (!immediateReconnect) {
            try {
              opts.onError?.(err);
            } catch {
              // isolate error callback
            }
          }
        } finally {
          internalCtrl.signal.removeEventListener("abort", onLoopAbort);
          if (activeAttemptCtrl === attemptCtrl) {
            activeAttemptCtrl = null;
          }
        }

        if (internalCtrl.signal.aborted) break;
        if (immediateReconnect) continue;

        const delay = serverRetryMs !== null ? serverRetryMs : backoffMs;
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              globalThis.clearTimeout(timer);
              internalCtrl.signal.removeEventListener("abort", finish);
              if (wakeSleep === finish) wakeSleep = null;
              resolve();
            };
            const timer = globalThis.setTimeout(finish, delay);
            wakeSleep = finish;
            internalCtrl.signal.addEventListener("abort", finish, { once: true });
          });
        }
        if (internalCtrl.signal.aborted) break;
        if (immediateReconnect) continue;

        if (receivedFrame) {
          backoffMs = initialBackoffMs;
        } else {
          backoffMs = Math.min(maxBackoffMs, Math.max(initialBackoffMs, Math.round(backoffMs * 2)));
        }
      }
    } finally {
      cleanupEnvListeners();
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return unsubscribe;
}

// ============================================================================
// Payload Normalizers (camelCase / snake_case Resilient)
// ============================================================================

function safeParseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return (value as T) ?? fallback;
  try {
    const parsed = JSON.parse(value) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : value == null ? fallback : String(value);
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asStringArray(value: unknown): string[] {
  const raw = typeof value === "string" ? safeParseJson<unknown[]>(value, []) : value;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item));
}

function normalizeApprovalCard(raw: unknown): V3ApprovalCard {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawPres = safeParseJson<Record<string, unknown>>(
    r.presentation ?? r.presentation_json ?? {},
    {},
  );
  const riskRaw = rawPres.riskLevel ?? rawPres.risk_level;
  const riskLevel =
    riskRaw === "low" || riskRaw === "medium" || riskRaw === "high" ? riskRaw : undefined;

  const statusRaw = asString(r.status, "pending");
  const status: V3ApprovalCard["status"] =
    statusRaw === "allowed" ||
    statusRaw === "denied" ||
    statusRaw === "expired" ||
    statusRaw === "cancelled"
      ? statusRaw
      : "pending";

  return {
    approvalId: asString(r.approvalId ?? r.approval_id),
    kind: asString(r.kind),
    status,
    botKey: asString(r.botKey ?? r.bot_key),
    sourceSessionKey: asString(r.sourceSessionKey ?? r.source_session_key),
    runId: asNullableString(r.runId ?? r.run_id),
    taskId: asNullableString(r.taskId ?? r.task_id),
    requestBinding: asString(r.requestBinding ?? r.request_binding),
    presentation: {
      ...(typeof rawPres.title === "string" ? { title: rawPres.title } : {}),
      ...(typeof rawPres.summary === "string" ? { summary: rawPres.summary } : {}),
      ...(typeof rawPres.command === "string" ? { command: rawPres.command } : {}),
      ...(typeof rawPres.host === "string" ? { host: rawPres.host } : {}),
      ...(riskLevel ? { riskLevel } : {}),
      ...(rawPres.details && typeof rawPres.details === "object" && !Array.isArray(rawPres.details)
        ? { details: rawPres.details as Record<string, unknown> }
        : {}),
    },
    allowedDecisions: asStringArray(r.allowedDecisions ?? r.allowed_decisions_json),
    audienceSessions: asStringArray(r.audienceSessions ?? r.audience_sessions_json),
    runtimeEpoch: asNumber(r.runtimeEpoch ?? r.runtime_epoch, 1),
    revision: asNumber(r.revision, 1),
    expiresAtMs: asNumber(r.expiresAtMs ?? r.expires_at_ms, 0),
    decision: asNullableString(r.decision),
    resolvedBy: asNullableString(r.resolvedBy ?? r.resolved_by),
    resolvedAtMs: asNullableNumber(r.resolvedAtMs ?? r.resolved_at_ms),
  };
}

function normalizeGroupMember(raw: unknown): V3GroupMember {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const statusRaw = asString(r.status, "active");
  const status: V3GroupMember["status"] =
    statusRaw === "muted" || statusRaw === "removed" ? statusRaw : "active";

  return {
    roomId: asString(r.roomId ?? r.room_id),
    memberId: asString(r.memberId ?? r.member_id),
    hostId: asString(r.hostId ?? r.host_id, "local"),
    threadId: asString(r.threadId ?? r.thread_id),
    botId: asString(r.botId ?? r.bot_id),
    displayName: asString(r.displayName ?? r.display_name),
    handle: asString(r.handle),
    roleSnapshot: asString(r.roleSnapshot ?? r.role_snapshot),
    powerLevel: asNumber(r.powerLevel ?? r.power_level, 0),
    status,
    lastDeliveredSeq: asNumber(r.lastDeliveredSeq ?? r.last_delivered_seq, 0),
  };
}

function normalizeGroupMessage(raw: unknown): V3GroupMessage {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const senderRaw = asString(r.senderType ?? r.sender_type, "human");
  const senderType: V3GroupMessage["senderType"] =
    senderRaw === "agent" || senderRaw === "system" ? senderRaw : "human";

  return {
    roomId: asString(r.roomId ?? r.room_id),
    seq: asNumber(r.seq, 0),
    messageId: asString(r.messageId ?? r.message_id),
    senderType,
    senderMemberId: asNullableString(r.senderMemberId ?? r.sender_member_id),
    senderName: asString(r.senderName ?? r.sender_name),
    content: asString(r.content),
    mentionedMemberIds: asStringArray(r.mentionedMemberIds ?? r.mentioned_member_ids_json),
    replyToSeq: asNullableNumber(r.replyToSeq ?? r.reply_to_seq),
    hopCount: asNumber(r.hopCount ?? r.hop_count, 0),
    humanEpoch: asNumber(r.humanEpoch ?? r.human_epoch, 1),
    isNotifyOnly: Boolean(r.isNotifyOnly ?? r.notifyOnly ?? r.is_notify_only),
    createdAtMs: asNumber(r.createdAtMs ?? r.created_at_ms, 0),
  };
}

function normalizeActiveWakeups(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    let memberId = "";
    if (typeof item === "string") {
      memberId = item.trim();
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      memberId = asString(rec.memberId ?? rec.member_id).trim();
    }
    if (memberId && !seen.has(memberId)) {
      seen.add(memberId);
      out.push(memberId);
    }
  }
  return out;
}

function normalizeRecentWakeupOutcomes(raw: unknown): V3RoomWakeupOutcome[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: V3RoomWakeupOutcome[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const memberId = asString(rec.memberId ?? rec.member_id).trim();
    const status = asString(rec.status).trim();
    if (!memberId || !status) continue;
    const reasonRaw = rec.reason ?? rec.error;
    const reason = typeof reasonRaw === "string" && reasonRaw.trim() ? reasonRaw.trim() : undefined;
    const atMs = asNullableNumber(rec.atMs ?? rec.at_ms ?? rec.updatedAtMs ?? rec.updated_at_ms);
    out.push({
      memberId,
      status,
      ...(reason !== undefined ? { reason } : {}),
      ...(atMs !== null ? { atMs } : {}),
    });
  }
  return out;
}

function normalizeGroupRoom(raw: unknown, fallbackMembers?: unknown[]): V3GroupRoom {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const policyRaw = asString(r.unmentionedPolicy ?? r.unmentioned_policy, "none");
  const unmentionedPolicy: V3GroupRoom["unmentionedPolicy"] =
    policyRaw === "last_speaker" || policyRaw === "all" || policyRaw === "leader"
      ? policyRaw
      : "none";

  const rawMembers = Array.isArray(r.members)
    ? r.members
    : Array.isArray(fallbackMembers)
      ? fallbackMembers
      : [];

  const activeWakeups = normalizeActiveWakeups(r.activeWakeups ?? r.active_wakeups);
  const recentWakeupOutcomes = normalizeRecentWakeupOutcomes(
    r.recentWakeupOutcomes ?? r.recent_wakeup_outcomes,
  );

  return {
    roomId: asString(r.roomId ?? r.room_id),
    title: asString(r.title),
    leaderMemberId: asNullableString(r.leaderMemberId ?? r.leader_member_id),
    unmentionedPolicy,
    allowAgentMentions: Boolean(r.allowAgentMentions ?? r.allow_agent_mentions ?? true),
    maxAgentHops: asNumber(r.maxAgentHops ?? r.max_agent_hops, 4),
    relayPaused: Boolean(r.relayPaused ?? r.relay_paused),
    relayPauseReason: asNullableString(r.relayPauseReason ?? r.relay_pause_reason),
    humanEpoch: asNumber(r.humanEpoch ?? r.human_epoch, 1),
    rosterVersion: asNumber(r.rosterVersion ?? r.roster_version, 1),
    memoryVersion: asNumber(r.memoryVersion ?? r.memory_version, 1),
    memoryMd: asString(r.memoryMd ?? r.memory_md),
    lastSeq: asNumber(r.lastSeq ?? r.last_seq, 0),
    members: rawMembers.map(normalizeGroupMember),
    ...(activeWakeups !== undefined ? { activeWakeups } : {}),
    ...(recentWakeupOutcomes !== undefined ? { recentWakeupOutcomes } : {}),
  };
}

function normalizeTaskItem(raw: unknown): V3TaskItem {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawPrChecks = safeParseJson<unknown[]>(r.prChecks ?? r.pr_checks_json ?? [], []);
  const prChecks = Array.isArray(rawPrChecks)
    ? rawPrChecks.map((entry) => {
        const p = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
        return {
          prId: asString(p.prId ?? p.pr_id ?? p.id),
          state: asString(p.state),
          ci: asString(p.ci),
          review: asString(p.review),
        };
      })
    : [];

  const assignee = asNullableString(r.assignee ?? r.assigneeBotId ?? r.assignee_bot_id);
  const assigneeBotId = asNullableString(r.assigneeBotId ?? r.assignee_bot_id ?? r.assignee);

  return {
    taskId: asString(r.taskId ?? r.task_id),
    title: asString(r.title),
    spec: asString(r.spec ?? r.description),
    status: asString(r.status),
    decisionStatus: asString(r.decisionStatus ?? r.decision_status, "none"),
    stallCount: asNumber(r.stallCount ?? r.stall_count, 0),
    assignee,
    assigneeBotId,
    priority: asNumber(r.priority, 0),
    rowVersion: asNumber(r.rowVersion ?? r.row_version, 1),
    submissionId: asNullableString(r.submissionId ?? r.submission_id),
    prChecks,
    createdAtMs: asNumber(r.createdAtMs ?? r.created_at_ms, 0),
    updatedAtMs: asNumber(r.updatedAtMs ?? r.updated_at_ms, 0),
    pendingApprovalId: asNullableString(r.pendingApprovalId ?? r.pending_approval_id),
    allowedApprovalId: asNullableString(r.allowedApprovalId ?? r.allowed_approval_id),
    originKind: asNullableString(r.originKind ?? r.origin_kind),
    originId: asNullableString(r.originId ?? r.origin_id),
    roomId: asNullableString(r.roomId ?? r.room_id),
  };
}

function normalizeKanbanBoard(raw: unknown): V3KanbanBoard {
  const root = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const b = (root.board && typeof root.board === "object" ? root.board : root) as Record<
    string,
    unknown
  >;
  const list = (v: unknown) => (Array.isArray(v) ? v.map(normalizeTaskItem) : []);
  return {
    building: list(b.building),
    validating: list(b.validating),
    needs_review: list(b.needs_review ?? b.needsReview),
    ready: list(b.ready),
    archive: list(b.archive),
  };
}

// ============================================================================
// Approvals API
// ============================================================================

export async function listPendingApprovals(
  sessionKey?: string,
  opts?: V3RequestOptions,
): Promise<V3ApprovalCard[]> {
  const params = new URLSearchParams({ status: "pending" });
  if (sessionKey) {
    params.set("sessionKey", sessionKey);
  }
  const data = await v3Json<unknown>(`/api/v3/approvals?${params.toString()}`, { method: "GET" }, opts);
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Array.isArray((data as Record<string, unknown>).approvals)
        ? ((data as Record<string, unknown>).approvals as unknown[])
        : Array.isArray((data as Record<string, unknown>).items)
          ? ((data as Record<string, unknown>).items as unknown[])
          : []
      : [];
  return rawList.map(normalizeApprovalCard);
}

export async function createV3Approval(input: { kind: string; botKey: string; sourceSessionKey: string; taskId?: string; actionPayload?: Record<string, unknown>; presentation?: Record<string, unknown>; ttlMs?: number }, opts?: V3RequestOptions): Promise<V3ApprovalCard> {
  const data = await v3Json<unknown>("/api/v3/approvals", { method: "POST", body: JSON.stringify(input) }, opts);
  const payload = data && typeof data === "object" && "approval" in (data as Record<string, unknown>) ? (data as Record<string, unknown>).approval : data;
  return normalizeApprovalCard(payload);
}

/**
 * High-level approval request used by the Mission board.
 *
 * Wire contract (gateway `POST /api/v3/approvals` → `approvals.createApproval`):
 *   - `kind`, `botKey`, `sourceSessionKey` MUST be non-empty strings (400 otherwise);
 *   - `taskId` is a nullable string; `actionPayload` and `presentation` MUST be plain objects
 *     (they are JSON-serialized and `actionPayload` is hashed into the request binding);
 *   - `ttlMs` (if given) MUST be a positive number;
 *   - `allowedDecisions` defaults to `[allow-once, deny]` server-side.
 *
 * Rich UI fields (`actionType`, `targetId`, `summary`, `riskLevel`) are folded into
 * `actionPayload` / `presentation` so the gateway never sees unexpected top-level shapes
 * and no request is rejected with 400.
 */
export async function requestV3Approval(
  input: {
    kind: string;
    botKey: string;
    sourceSessionKey: string;
    actionType?: string;
    targetId?: string;
    taskId?: string | null;
    summary?: string;
    riskLevel?: string;
    actionPayload?: Record<string, unknown>;
    presentation?: Record<string, unknown>;
    ttlMs?: number;
  },
  opts?: V3RequestOptions,
): Promise<V3ApprovalCard> {
  const kind = input.kind.trim();
  const botKey = input.botKey.trim();
  const sourceSessionKey = input.sourceSessionKey.trim();
  if (!kind || !botKey || !sourceSessionKey) {
    throw new V3GatewayError(
      "kind, botKey and sourceSessionKey are required",
      0,
      "INVALID_ARGUMENT",
    );
  }
  const taskId = typeof input.taskId === "string" && input.taskId.trim() ? input.taskId.trim() : null;
  const actionType = input.actionType?.trim();
  const targetId = input.targetId?.trim();
  const actionPayload: Record<string, unknown> = {
    ...(actionType ? { actionType } : {}),
    ...(targetId ? { targetId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(input.actionPayload ?? {}),
  };
  const presentation: Record<string, unknown> = {
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.riskLevel ? { riskLevel: input.riskLevel } : {}),
    ...(input.presentation ?? {}),
  };
  return createV3Approval(
    {
      kind,
      botKey,
      sourceSessionKey,
      ...(taskId ? { taskId } : {}),
      actionPayload,
      presentation,
      ...(typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? { ttlMs: input.ttlMs }
        : {}),
    },
    opts,
  );
}

function normalizeApprovalResyncPayload(info: unknown): unknown {
  if (Array.isArray(info)) {
    return info.map(normalizeApprovalCard);
  }
  if (info && typeof info === "object") {
    const rec = info as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...rec };
    if (Array.isArray(rec.pending)) copy.pending = rec.pending.map(normalizeApprovalCard);
    if (Array.isArray(rec.approvals)) copy.approvals = rec.approvals.map(normalizeApprovalCard);
    if (Array.isArray(rec.cards)) copy.cards = rec.cards.map(normalizeApprovalCard);
    if (Array.isArray(rec.items)) copy.items = rec.items.map(normalizeApprovalCard);
    return copy;
  }
  return info;
}

export async function decideV3Approval(
  approvalId: string,
  body: {
    decision: string;
    resolvedBy?: string | undefined;
    resolvedRole?: string | undefined;
    expectedRequestBinding?: string | undefined;
  },
  opts?: V3RequestOptions,
): Promise<V3ApprovalCard> {
  try {
    const data = await v3Json<unknown>(
      `/api/v3/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
      opts,
    );
    const payload =
      data && typeof data === "object" && "approval" in (data as Record<string, unknown>)
        ? (data as Record<string, unknown>).approval
        : data;
    return normalizeApprovalCard(payload);
  } catch (err) {
    if (
      err instanceof V3GatewayError &&
      (err.status === 409 || err.status === 410) &&
      err.details &&
      typeof err.details === "object"
    ) {
      const detailsRec = err.details as Record<string, unknown>;
      if (detailsRec.approval && typeof detailsRec.approval === "object") {
        err.details = {
          ...detailsRec,
          approval: normalizeApprovalCard(detailsRec.approval),
        };
      }
    }
    throw err;
  }
}

export function subscribeApprovalCards(
  sessionKey: string,
  onEvent: (ev: { action: string; approval: V3ApprovalCard }) => void,
  opts?: {
    onOpen?: (() => void) | undefined;
    onResync?: ((info: unknown) => void) | undefined;
    onError?: ((err: unknown) => void) | undefined;
    initialLastEventId?: string | undefined;
    signal?: AbortSignal | undefined;
    fetchImpl?: typeof fetch | undefined;
    baseUrl?: string | undefined;
  },
): () => void {
  const qs = sessionKey ? `?sessionKey=${encodeURIComponent(sessionKey)}` : "";
  return subscribeResumableSse(`/api/v3/approvals/stream${qs}`, {
    ...(opts?.onOpen ? { onOpen: opts.onOpen } : {}),
    ...(opts?.onResync
      ? {
          onResync: (info: unknown) => {
            opts.onResync?.(normalizeApprovalResyncPayload(info));
          },
        }
      : {}),
    ...(opts?.onError ? { onError: opts.onError } : {}),
    ...(opts?.initialLastEventId !== undefined ? { initialLastEventId: opts.initialLastEventId } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts?.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts?.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
    onEvent: (ev) => {
      if (!ev.data || typeof ev.data !== "object") return;
      const rec = ev.data as Record<string, unknown>;
      const nested =
        rec.payload && typeof rec.payload === "object"
          ? (rec.payload as Record<string, unknown>)
          : rec;
      const rawApproval = nested.approval ?? rec.approval ?? (nested.approvalId || nested.approval_id ? nested : null);
      if (!rawApproval) return;
      const action = asString(nested.action ?? rec.action ?? ev.event, "updated");
      onEvent({
        action,
        approval: normalizeApprovalCard(rawApproval),
      });
    },
  });
}

// ============================================================================
// Group Rooms API
// ============================================================================

export async function listV3Rooms(opts?: V3RequestOptions): Promise<V3GroupRoom[]> {
  const data = await v3Json<unknown>("/api/v3/rooms", { method: "GET" }, opts);
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Array.isArray((data as Record<string, unknown>).rooms)
        ? ((data as Record<string, unknown>).rooms as unknown[])
        : Array.isArray((data as Record<string, unknown>).items)
          ? ((data as Record<string, unknown>).items as unknown[])
          : []
      : [];
  return rawList.map((item) => normalizeGroupRoom(item));
}

export async function getV3Room(
  roomId: string,
  opts?: V3RequestOptions,
): Promise<V3GroupRoom> {
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}`,
    { method: "GET" },
    opts,
  );
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    const rawRoom = "room" in rec ? rec.room : data;
    const roomObj = rawRoom && typeof rawRoom === "object" ? (rawRoom as Record<string, unknown>) : {};
    const base = normalizeGroupRoom(rawRoom, Array.isArray(rec.members) ? rec.members : undefined);
    const activeWakeups =
      normalizeActiveWakeups(rec.activeWakeups ?? rec.active_wakeups) ??
      normalizeActiveWakeups(roomObj.activeWakeups ?? roomObj.active_wakeups);
    const recentWakeupOutcomes =
      normalizeRecentWakeupOutcomes(rec.recentWakeupOutcomes ?? rec.recent_wakeup_outcomes) ??
      normalizeRecentWakeupOutcomes(roomObj.recentWakeupOutcomes ?? roomObj.recent_wakeup_outcomes);
    return {
      ...base,
      ...(activeWakeups !== undefined ? { activeWakeups } : {}),
      ...(recentWakeupOutcomes !== undefined ? { recentWakeupOutcomes } : {}),
    };
  }
  return normalizeGroupRoom(data);
}

export async function createV3Room(
  body: {
    title: string;
    unmentionedPolicy?: string;
    maxAgentHops?: number;
    allowAgentMentions?: boolean;
    leaderMemberId?: string | null;
    memoryMd?: string;
  },
  opts?: V3RequestOptions,
): Promise<V3GroupRoom> {
  const data = await v3Json<unknown>(
    "/api/v3/rooms",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    opts,
  );
  if (data && typeof data === "object" && "room" in (data as Record<string, unknown>)) {
    const rec = data as Record<string, unknown>;
    return normalizeGroupRoom(rec.room, Array.isArray(rec.members) ? rec.members : undefined);
  }
  return normalizeGroupRoom(data);
}

export async function addV3RoomMember(
  roomId: string,
  input: {
    memberId: string;
    botId: string;
    threadId: string;
    displayName: string;
    handle: string;
    hostId?: string;
    roleSnapshot?: string;
  },
  opts?: V3RequestOptions,
): Promise<V3GroupMember> {
  // Gateway `groupRooms.addMember` requires non-empty memberId + threadId + botId
  // (throws TypeError → 400 INVALID_ARGUMENT otherwise), so guard before the network call.
  if (!input.memberId.trim() || !input.threadId.trim() || !input.botId.trim()) {
    throw new V3GatewayError(
      "memberId, threadId and botId are required",
      0,
      "INVALID_ARGUMENT",
    );
  }
  const payload = {
    memberId: input.memberId.trim(),
    botId: input.botId.trim(),
    threadId: input.threadId.trim(),
    displayName: input.displayName,
    handle: input.handle,
    ...(input.hostId ? { hostId: input.hostId } : {}),
    ...(input.roleSnapshot ? { roleSnapshot: input.roleSnapshot } : {}),
  };
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/members`,
    { method: "POST", body: JSON.stringify(payload) },
    opts,
  );
  const rec = data && typeof data === "object" && "member" in (data as Record<string, unknown>) ? (data as Record<string, unknown>).member : data;
  return normalizeGroupMember(rec);
}

export async function listV3RoomMessages(
  roomId: string,
  afterSeq?: number,
  opts?: V3RequestOptions,
): Promise<V3GroupMessage[]> {
  const qs =
    typeof afterSeq === "number" && Number.isFinite(afterSeq)
      ? `?afterSeq=${encodeURIComponent(String(afterSeq))}`
      : "";
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/messages${qs}`,
    { method: "GET" },
    opts,
  );
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object"
      ? Array.isArray((data as Record<string, unknown>).messages)
        ? ((data as Record<string, unknown>).messages as unknown[])
        : Array.isArray((data as Record<string, unknown>).items)
          ? ((data as Record<string, unknown>).items as unknown[])
          : []
      : [];
  return rawList.map(normalizeGroupMessage);
}

export async function postV3RoomMessage(
  roomId: string,
  body: {
    senderType: "human" | "agent";
    senderName: string;
    content: string;
    replyToSeq?: number | null;
    senderMemberId?: string | null;
  },
  opts?: V3RequestOptions,
): Promise<V3PostRoomMessageResult> {
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    opts,
  );
  const rec = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const message = normalizeGroupMessage(rec.message ?? rec);
  const rawWakeups = rec.wakeupsQueued ?? rec.wakeups_queued;
  const wakeTargets = asStringArray(rec.wakeTargets ?? rec.wake_targets);
  return {
    message,
    seq: asNumber(rec.seq, message.seq),
    messageId: asString(rec.messageId ?? rec.message_id, message.messageId),
    ...(wakeTargets.length > 0 ? { wakeTargets } : {}),
    ...(Array.isArray(rawWakeups) ? { wakeupsQueued: rawWakeups as ReadonlyArray<unknown> } : {}),
    relayPaused: Boolean(rec.relayPaused ?? rec.relay_paused),
  };
}

/** Remove (soft-delete) a member from a group room. `DELETE /api/v3/rooms/:roomId/members/:memberId`. */
export async function removeV3RoomMember(
  roomId: string,
  memberId: string,
  opts?: V3RequestOptions,
): Promise<{ removed: boolean; roomId: string; memberId: string }> {
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}`,
    { method: "DELETE" },
    opts,
  );
  const rec = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const rawRemoved = rec.removed ?? rec.deleted ?? rec.ok;
  return {
    removed: rawRemoved === undefined ? true : Boolean(rawRemoved),
    roomId: asString(rec.roomId ?? rec.room_id, roomId),
    memberId: asString(rec.memberId ?? rec.member_id, memberId),
  };
}

/** Update lightweight room settings. `PATCH /api/v3/rooms/:roomId`. */
export async function updateV3Room(
  roomId: string,
  patch: {
    title?: string | undefined;
    replyPolicy?: string | undefined;
    unmentionedPolicy?: V3GroupRoom["unmentionedPolicy"] | undefined;
    maxAgentHops?: number | undefined;
    leaderMemberId?: string | null | undefined;
    allowAgentMentions?: boolean | undefined;
  },
  opts?: V3RequestOptions,
): Promise<V3GroupRoom> {
  const body: Record<string, unknown> = {};
  if (typeof patch.title === "string") body.title = patch.title;
  if (typeof patch.replyPolicy === "string") body.replyPolicy = patch.replyPolicy;
  if (typeof patch.unmentionedPolicy === "string") {
    body.unmentionedPolicy = patch.unmentionedPolicy;
    if (body.replyPolicy === undefined) body.replyPolicy = patch.unmentionedPolicy;
  }
  if (typeof patch.maxAgentHops === "number" && Number.isFinite(patch.maxAgentHops)) {
    body.maxAgentHops = patch.maxAgentHops;
  }
  if (patch.leaderMemberId !== undefined) {
    body.leaderMemberId = patch.leaderMemberId;
  }
  if (typeof patch.allowAgentMentions === "boolean") {
    body.allowAgentMentions = patch.allowAgentMentions;
  }
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}`,
    { method: "PATCH", body: JSON.stringify(body) },
    opts,
  );
  const rec = (data && typeof data === "object" ? data : null) as Record<string, unknown> | null;
  const payload = rec && "room" in rec ? rec.room : data;
  return normalizeGroupRoom(
    payload ?? { roomId, ...body },
    rec && Array.isArray(rec.members) ? rec.members : undefined,
  );
}

/** Archive / delete a group room. `DELETE /api/v3/rooms/:roomId`. */
export async function deleteV3Room(
  roomId: string,
  opts?: V3RequestOptions,
): Promise<{ deleted: boolean; archived: boolean; roomId: string }> {
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}`,
    { method: "DELETE" },
    opts,
  );
  const rec = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const archived = rec.archived === true;
  const rawDeleted = rec.deleted ?? rec.removed ?? rec.ok;
  return {
    deleted: archived ? true : rawDeleted === undefined ? true : Boolean(rawDeleted),
    archived,
    roomId: asString(rec.roomId ?? rec.room_id, roomId),
  };
}

export async function updateV3RoomMemory(
  roomId: string,
  body: { expectedVersion: number; memoryMd: string },
  opts?: V3RequestOptions,
): Promise<V3GroupRoom> {
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/memory`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "room" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).room
      : data;
  return normalizeGroupRoom(payload);
}

export async function stopV3RoomRelay(
  roomId: string,
  opts?: V3RequestOptions,
): Promise<V3GroupRoom> {
  const data = await v3Json<unknown>(
    `/api/v3/rooms/${encodeURIComponent(roomId)}/stop-relay`,
    { method: "POST" },
    opts,
  );
  const payload =
    data && typeof data === "object" && "room" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).room
      : data;
  return normalizeGroupRoom(payload);
}

// ============================================================================
// Kanban & TaskDock API
// ============================================================================

export async function fetchV3KanbanBoard(opts?: V3RequestOptions): Promise<V3KanbanBoard> {
  const data = await v3Json<unknown>("/api/v3/kanban", { method: "GET" }, opts);
  return normalizeKanbanBoard(data);
}

export async function createV3Task(
  input: {
    title: string;
    description?: string | undefined;
    assigneeBotId?: string | undefined;
    priority?: number | undefined;
    roomId?: string | undefined;
    originKind?: string | undefined;
    originId?: string | undefined;
  },
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const title = input.title.trim();
  if (!title) {
    throw new V3GatewayError("title is required", 400, "TITLE_REQUIRED");
  }
  const description = input.description?.trim();
  const assigneeBotId = input.assigneeBotId?.trim();
  const roomId = input.roomId?.trim();
  const originKind = input.originKind?.trim();
  const originId = input.originId?.trim();
  const payloadBody: Record<string, unknown> = {
    title,
    ...(description ? { spec: description, description } : {}),
    ...(assigneeBotId ? { assigneeBotId, assignee: assigneeBotId } : {}),
    ...(typeof input.priority === "number" && Number.isFinite(input.priority)
      ? { priority: input.priority }
      : {}),
    ...(roomId ? { roomId } : {}),
    ...(originKind ? { originKind } : {}),
    ...(originId ? { originId } : {}),
  };
  const data = await v3Json<unknown>(
    "/api/v3/tasks",
    {
      method: "POST",
      body: JSON.stringify(payloadBody),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload);
}

/** Submit a task for review so the gateway records a valid `submission_id`. `POST /api/v3/tasks/:taskId/submit`. */
export async function submitV3Task(
  taskId: string,
  body: {
    workerId?: string | undefined;
    expectedRowVersion?: number | undefined;
    submissionId?: string | undefined;
    summary?: string | undefined;
    deliverables?: readonly unknown[] | undefined;
    conclusions?: readonly unknown[] | undefined;
  } = {},
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const submissionId =
    typeof body.submissionId === "string" && body.submissionId.trim()
      ? body.submissionId.trim()
      : `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const summary =
    typeof body.summary === "string" && body.summary.trim()
      ? body.summary.trim()
      : "Submitted for review";
  const payloadBody: Record<string, unknown> = {
    submissionId,
    summary,
    ...(typeof body.workerId === "string" && body.workerId.trim()
      ? { workerId: body.workerId.trim() }
      : {}),
    ...(typeof body.expectedRowVersion === "number" && Number.isFinite(body.expectedRowVersion)
      ? { expectedRowVersion: body.expectedRowVersion }
      : {}),
    ...(Array.isArray(body.deliverables) ? { deliverables: body.deliverables } : {}),
    ...(Array.isArray(body.conclusions) ? { conclusions: body.conclusions } : {}),
  };
  const data = await v3Json<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}/submit`,
    {
      method: "POST",
      body: JSON.stringify(payloadBody),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload);
}

export async function claimV3Task(
  taskId: string,
  workerId: string,
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const data = await v3Json<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}/claim`,
    {
      method: "POST",
      body: JSON.stringify({ workerId }),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload);
}

export async function reviewV3Task(
  taskId: string,
  body: {
    reviewerId: string;
    reviewerRole: string;
    submissionId: string;
    approve: boolean;
    reason?: string;
  },
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const data = await v3Json<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}/review`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload);
}

/** Edit a task's title / spec / priority / assignee. `PATCH /api/v3/tasks/:taskId`. */
export async function updateV3Task(
  taskId: string,
  patch: { title?: string; spec?: string; priority?: number; assignee?: string | null },
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const body: Record<string, unknown> = {};
  if (typeof patch.title === "string") body.title = patch.title;
  if (typeof patch.spec === "string") body.spec = patch.spec;
  if (typeof patch.priority === "number" && Number.isFinite(patch.priority)) {
    body.priority = patch.priority;
  }
  if (patch.assignee !== undefined) body.assignee = patch.assignee;
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}`,
    { method: "PATCH", body: JSON.stringify(body) },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload ?? { taskId, ...body });
}

/** Explicit state-machine transition. `POST /api/v3/tasks/:taskId/transition`. */
export async function transitionV3Task(
  taskId: string,
  input: { toStatus: string; actor?: string; reason?: string },
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const toStatus = input.toStatus.trim();
  if (!toStatus) {
    throw new V3GatewayError("toStatus is required", 400, "INVALID_ARGUMENT");
  }
  const body: Record<string, unknown> = { toStatus, status: toStatus };
  if (typeof input.actor === "string" && input.actor.trim()) {
    body.actor = input.actor.trim();
  }
  if (typeof input.reason === "string" && input.reason.trim()) {
    const reason = input.reason.trim();
    body.reason = reason;
    body.note = reason;
  }
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}/transition`,
    { method: "POST", body: JSON.stringify(body) },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload ?? { taskId, status: toStatus });
}

/** Cancel / archive (delete) a task. `DELETE /api/v3/tasks/:taskId`. */
export async function deleteV3Task(
  taskId: string,
  opts?: V3RequestOptions,
): Promise<{ deleted: boolean; taskId: string }> {
  const data = await v3JsonMaybeEmpty<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}`,
    { method: "DELETE" },
    opts,
  );
  const rec = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const rawDeleted = rec.deleted ?? rec.removed ?? rec.ok;
  return {
    deleted: rawDeleted === undefined ? true : Boolean(rawDeleted),
    taskId: asString(rec.taskId ?? rec.task_id, taskId),
  };
}

export async function unfreezeV3Task(
  taskId: string,
  body: {
    humanActor: { id: string; role: string };
    approvalId: string;
  },
  opts?: V3RequestOptions,
): Promise<V3TaskItem> {
  const data = await v3Json<unknown>(
    `/api/v3/tasks/${encodeURIComponent(taskId)}/unfreeze`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    opts,
  );
  const payload =
    data && typeof data === "object" && "task" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).task
      : data;
  return normalizeTaskItem(payload);
}

/**
 * Pure TaskDock auto-dismiss predicate:
 * - Successful task without result (`status === "success"` and `!hasResult` and no error):
 *   auto-dismisses once >= 3000ms have elapsed since `completedAtMs`.
 * - Tasks with a result (`hasResult === true`), failed/cancelled/in-flight tasks, or tasks
 *   missing `completedAtMs`: always retained (`false`).
 */
export function shouldAutoDismissDockTask(task: V3DockTask, nowMs?: number): boolean {
  if (!task || task.status !== "success") return false;
  if (task.hasResult === true) return false;
  if (typeof task.error === "string" && task.error.trim().length > 0) return false;
  if (typeof task.completedAtMs !== "number" || !Number.isFinite(task.completedAtMs)) {
    return false;
  }
  const current =
    typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  return current - task.completedAtMs >= AUTO_DISMISS_DELAY_MS;
}

/**
 * Computes the earliest timestamp (`completedAtMs + AUTO_DISMISS_DELAY_MS`) at which
 * any currently-visible auto-dismissable success task will expire, or `null` when
 * no task is awaiting auto-dismissal (allowing callers to schedule zero idle timers).
 */
export function getNextDockAutoDismissAtMs(
  tasks: readonly V3DockTask[],
  visibleAsOfMs: number,
): number | null {
  let earliestDismissAt: number | null = null;
  for (const task of tasks) {
    if (!task || task.status !== "success") continue;
    if (task.hasResult === true) continue;
    if (typeof task.error === "string" && task.error.trim().length > 0) continue;
    if (typeof task.completedAtMs !== "number" || !Number.isFinite(task.completedAtMs)) {
      continue;
    }
    if (shouldAutoDismissDockTask(task, visibleAsOfMs)) continue;
    const dismissAt = task.completedAtMs + AUTO_DISMISS_DELAY_MS;
    if (earliestDismissAt === null || dismissAt < earliestDismissAt) {
      earliestDismissAt = dismissAt;
    }
  }
  return earliestDismissAt;
}

// ============================================================================
// Memory & Dream API
// ============================================================================

export async function listV3MemoryFacts(
  namespace: string,
  opts?: V3RequestOptions,
): Promise<V3MemoryFact[]> {
  const qs = `?namespace=${encodeURIComponent(namespace)}`;
  const data = await v3Json<unknown>(`/api/v3/memory/facts${qs}`, { method: "GET" }, opts);
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).facts)
      ? ((data as Record<string, unknown>).facts as unknown[])
      : [];
  return rawList.map((raw) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      factId: asString(r.factId ?? r.fact_id),
      namespace: asString(r.namespace, namespace),
      content: asString(r.content ?? r.fact_text),
      status: asString(r.status, "active"),
      confidence: asNumber(r.confidence, 1),
      visibility: asString(r.visibility, "private"),
      updatedAtMs: asNumber(r.updatedAtMs ?? r.updated_at_ms, 0),
    };
  });
}

export async function listV3MemoryProposals(
  namespace?: string,
  opts?: V3RequestOptions,
): Promise<V3MemoryProposal[]> {
  const qs = namespace ? `?namespace=${encodeURIComponent(namespace)}` : "";
  const data = await v3Json<unknown>(`/api/v3/memory/proposals${qs}`, { method: "GET" }, opts);
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as Record<string, unknown>).proposals)
      ? ((data as Record<string, unknown>).proposals as unknown[])
      : [];
  return rawList.map((raw) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    return {
      proposalId: asString(r.proposalId ?? r.proposal_id),
      namespace: asString(r.namespace),
      factText: asString(r.factText ?? r.fact_text),
      status: asString(r.status, "pending"),
      proposedBy: asString(r.proposedBy ?? r.proposed_by),
      createdAtMs: asNumber(r.createdAtMs ?? r.created_at_ms, 0),
    };
  });
}

export async function decideV3MemoryProposal(
  proposalId: string,
  body: { approve: boolean; reviewerId?: string; reason?: string },
  opts?: V3RequestOptions,
): Promise<V3MemoryProposal> {
  const data = await v3Json<unknown>(
    `/api/v3/memory/proposals/${encodeURIComponent(proposalId)}/decide`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    opts,
  );
  const r = (
    data && typeof data === "object" && "proposal" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).proposal
      : data
  ) as Record<string, unknown>;
  return {
    proposalId: asString(r?.proposalId ?? r?.proposal_id, proposalId),
    namespace: asString(r?.namespace),
    factText: asString(r?.factText ?? r?.fact_text),
    status: asString(r?.status),
    proposedBy: asString(r?.proposedBy ?? r?.proposed_by),
    createdAtMs: asNumber(r?.createdAtMs ?? r?.created_at_ms, 0),
  };
}

export async function triggerV3MemoryDream(
  botKey: string,
  opts?: V3RequestOptions,
): Promise<{ ok: boolean; trigger: string; summary?: unknown }> {
  return v3Json<{ ok: boolean; trigger: string; summary?: unknown }>(
    `/api/v3/memory/dream`,
    {
      method: "POST",
      body: JSON.stringify({ botKey, trigger: "manual" }),
    },
    opts,
  );
}

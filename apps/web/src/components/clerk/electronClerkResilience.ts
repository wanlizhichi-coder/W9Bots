import { buildClerkUIScriptAttributes, clerkUIScriptUrl } from "@clerk/react/internal";

const CACHE_KEY_PREFIX = "w9:t3connect:clerk-snapshot:v1:";
const CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_FUTURE_SKEW_MS = 60 * 1000;
const PLACEHOLDER_CLIENT_IDS = new Set(["client_init", "client_DUMMY_ID"]);

const CLERK_RECOVERY_DELAYS_MS = [1_500, 3_000, 5_000, 10_000, 15_000] as const;
const CLERK_DEGRADED_RECOVERY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000] as const;
const CLERK_LOADING_WATCHDOG_MS = 10_000;
const CLERK_UI_SCRIPT_TIMEOUT_MS = 15_000;

export interface CachedClerkResources {
  readonly environment: Record<string, unknown>;
  readonly client: Record<string, unknown>;
}

interface StoredClerkSnapshot {
  readonly version: 1;
  readonly publishableKey: string;
  readonly tokenFingerprint: string;
  readonly savedAt: number;
  readonly environment: Record<string, unknown>;
  readonly client: Record<string, unknown>;
}

export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ClerkStatusLike = "loading" | "ready" | "degraded" | "error";

export interface RecoverableClerkLike {
  readonly status?: string;
  readonly loaded?: boolean;
  readonly client?: {
    readonly id?: string | null;
    readonly __internal_toSnapshot?: () => unknown;
  } | null;
  readonly environment?: {
    readonly __internal_toSnapshot?: () => unknown;
  } | null;
  readonly user?: { readonly id?: string } | null;
  on?: (
    event: string,
    listener: (payload: unknown) => void,
    options?: { notify?: boolean },
  ) => void;
  off?: (event: string, listener: (payload: unknown) => void) => void;
  __internal_reloadInitialResources?: () => Promise<void>;
}

function defaultStorage(): SnapshotStorage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function cacheKey(publishableKey: string): string {
  return `${CACHE_KEY_PREFIX}${publishableKey}`;
}

/** Non-reversible fingerprint so cached snapshots stay bound to the current Electron client JWT without storing the JWT. */
export function fingerprintToken(token: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${token.length}:${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function isRealClerkClientId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !PLACEHOLDER_CLIENT_IDS.has(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasActiveSignedInSession(client: Record<string, unknown>): boolean {
  const sessions = client.sessions;
  if (!Array.isArray(sessions)) return false;
  return sessions.some((session) => {
    if (!isRecord(session)) return false;
    const status = session.status;
    if (status !== "active" && status !== "pending") return false;
    const user = session.user;
    return isRecord(user) && typeof user.id === "string" && user.id.length > 0;
  });
}

/** Strip short-lived session JWTs before persisting the structural client snapshot. */
export function sanitizeClientSnapshot(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw) || !isRealClerkClientId(raw.id)) return null;
  const rawSessions = Array.isArray(raw.sessions) ? raw.sessions : [];
  const sessions = rawSessions.map((session) =>
    isRecord(session) ? { ...session, last_active_token: null } : session,
  );
  const sanitized: Record<string, unknown> = {
    ...raw,
    sessions,
  };
  return hasActiveSignedInSession(sanitized) ? sanitized : null;
}

export function clearCachedClerkResources(
  publishableKey: string,
  storage: SnapshotStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.removeItem(cacheKey(publishableKey));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export function saveCachedClerkResources(input: {
  readonly publishableKey: string;
  readonly token: string | null;
  readonly environment: unknown;
  readonly client: unknown;
  readonly now?: number;
  readonly storage?: SnapshotStorage | null;
}): boolean {
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  if (!storage) return false;
  if (!input.token) {
    clearCachedClerkResources(input.publishableKey, storage);
    return false;
  }
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk client snapshot object, not a T3 environment RPC client
  const sanitizedClient = sanitizeClientSnapshot(input.client);
  if (!sanitizedClient || !isRecord(input.environment)) {
    return false;
  }
  const payload: StoredClerkSnapshot = {
    version: 1,
    publishableKey: input.publishableKey,
    tokenFingerprint: fingerprintToken(input.token),
    savedAt: input.now ?? Date.now(),
    environment: input.environment,
    client: sanitizedClient,
  };
  try {
    storage.setItem(cacheKey(input.publishableKey), JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function loadCachedClerkResources(input: {
  readonly publishableKey: string;
  readonly token: string | null;
  readonly now?: number;
  readonly storage?: SnapshotStorage | null;
}): CachedClerkResources | null {
  const storage = input.storage === undefined ? defaultStorage() : input.storage;
  if (!storage) return null;
  if (!input.token) {
    clearCachedClerkResources(input.publishableKey, storage);
    return null;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(cacheKey(input.publishableKey));
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) {
      clearCachedClerkResources(input.publishableKey, storage);
      return null;
    }
    const now = input.now ?? Date.now();
    const savedAt = typeof parsed.savedAt === "number" ? parsed.savedAt : Number.NaN;
    if (
      parsed.publishableKey !== input.publishableKey ||
      parsed.tokenFingerprint !== fingerprintToken(input.token) ||
      !Number.isFinite(savedAt) ||
      now - savedAt > CACHE_MAX_AGE_MS ||
      savedAt - now > CACHE_FUTURE_SKEW_MS
    ) {
      clearCachedClerkResources(input.publishableKey, storage);
      return null;
    }
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk client snapshot object, not a T3 environment RPC client
    const sanitizedClient = sanitizeClientSnapshot(parsed.client);
    if (!sanitizedClient || !isRecord(parsed.environment)) {
      clearCachedClerkResources(input.publishableKey, storage);
      return null;
    }
    return {
      environment: parsed.environment,
      client: sanitizedClient,
    };
  } catch {
    clearCachedClerkResources(input.publishableKey, storage);
    return null;
  }
}

function computeBackoffDelay(
  attempt: number,
  ladder: readonly number[] = CLERK_RECOVERY_DELAYS_MS,
): number {
  if (ladder.length === 0) return 1_500;
  const index = Math.max(0, Math.min(attempt, ladder.length - 1));
  return ladder[index]!;
}

export function persistClerkSnapshotIfEligible(input: {
  readonly clerk: RecoverableClerkLike;
  readonly publishableKey: string;
  readonly token: string | null;
  readonly storage?: SnapshotStorage | null;
}): void {
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk SDK client state, not a T3 environment RPC client
  const clientId = input.clerk.client?.id;
  if (!isRealClerkClientId(clientId)) return;
  if (!input.clerk.user?.id) {
    clearCachedClerkResources(input.publishableKey, input.storage);
    return;
  }
  const environmentSnapshot = input.clerk.environment?.__internal_toSnapshot?.();
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk SDK client state, not a T3 environment RPC client
  const clientSnapshot = input.clerk.client?.__internal_toSnapshot?.();
  if (environmentSnapshot && clientSnapshot) {
    saveCachedClerkResources({
      publishableKey: input.publishableKey,
      token: input.token,
      environment: environmentSnapshot,
      client: clientSnapshot,
      ...(input.storage !== undefined ? { storage: input.storage } : {}),
    });
  }
}

export interface ClerkRecoveryController {
  readonly triggerNow: () => void;
  readonly dispose: () => void;
}

export interface ClerkRecoveryEventSource {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  readonly visibilityState?: string;
}

export function startClerkRecoveryLoop(input: {
  readonly clerk: RecoverableClerkLike;
  readonly onLiveSync?: () => void;
  readonly eventWindow?: ClerkRecoveryEventSource | null;
  readonly eventDocument?: ClerkRecoveryEventSource | null;
  readonly errorDelaysMs?: readonly number[];
  readonly degradedDelaysMs?: readonly number[];
  readonly loadingWatchdogMs?: number;
}): ClerkRecoveryController {
  const { clerk } = input;
  const errorDelaysMs = input.errorDelaysMs ?? CLERK_RECOVERY_DELAYS_MS;
  const degradedDelaysMs = input.degradedDelaysMs ?? CLERK_DEGRADED_RECOVERY_DELAYS_MS;
  const loadingWatchdogMs = input.loadingWatchdogMs ?? CLERK_LOADING_WATCHDOG_MS;
  const win =
    input.eventWindow !== undefined
      ? input.eventWindow
      : typeof window !== "undefined"
        ? window
        : null;
  const doc =
    input.eventDocument !== undefined
      ? input.eventDocument
      : typeof document !== "undefined"
        ? document
        : null;

  let disposed = false;
  let inFlight = false;
  let liveSynced = clerk.status === "ready";
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const needsRecovery = (): boolean => {
    if (disposed || liveSynced) return false;
    return clerk.status === "error" || clerk.status === "degraded" || clerk.status === "loading";
  };

  const scheduleNext = () => {
    clearTimer();
    if (!needsRecovery() || inFlight) return;
    if (clerk.status === "loading") {
      timer = setTimeout(() => {
        timer = null;
        if (!disposed && !liveSynced && clerk.status === "loading") {
          void runReload();
        }
      }, loadingWatchdogMs);
      return;
    }
    const ladder = clerk.status === "degraded" ? degradedDelaysMs : errorDelaysMs;
    const delayMs = computeBackoffDelay(attempt, ladder);
    timer = setTimeout(() => {
      timer = null;
      void runReload();
    }, delayMs);
  };

  const runReload = async () => {
    if (disposed || inFlight || liveSynced) return;
    if (typeof clerk.__internal_reloadInitialResources !== "function") return;
    clearTimer();
    inFlight = true;
    try {
      await clerk.__internal_reloadInitialResources();
      if (disposed) return;
      liveSynced = true;
      attempt = 0;
      input.onLiveSync?.();
    } catch {
      if (disposed) return;
      attempt += 1;
      scheduleNext();
    } finally {
      inFlight = false;
      if (!disposed && !liveSynced && timer === null && needsRecovery()) {
        scheduleNext();
      }
    }
  };

  const triggerNow = () => {
    if (disposed || liveSynced) return;
    if (clerk.status === "error" || clerk.status === "degraded") {
      attempt = 0;
      void runReload();
    } else if (clerk.status === "loading") {
      scheduleNext();
    }
  };

  const onStatus = (status: unknown) => {
    if (disposed) return;
    if (status === "ready") {
      liveSynced = true;
      attempt = 0;
      clearTimer();
      input.onLiveSync?.();
      return;
    }
    if (status === "error" || status === "degraded") {
      liveSynced = false;
      scheduleNext();
    } else if (status === "loading") {
      scheduleNext();
    }
  };

  const onOnline = () => {
    triggerNow();
  };

  const onFocus = () => {
    triggerNow();
  };

  const onVisibilityChange = () => {
    if (doc?.visibilityState === "visible") {
      triggerNow();
    }
  };

  clerk.on?.("status", onStatus, { notify: true });
  win?.addEventListener("online", onOnline);
  win?.addEventListener("focus", onFocus);
  doc?.addEventListener("visibilitychange", onVisibilityChange);

  if (clerk.status === "ready") {
    liveSynced = true;
    input.onLiveSync?.();
  } else {
    scheduleNext();
  }

  return {
    triggerNow,
    dispose() {
      disposed = true;
      clearTimer();
      clerk.off?.("status", onStatus);
      win?.removeEventListener("online", onOnline);
      win?.removeEventListener("focus", onFocus);
      doc?.removeEventListener("visibilitychange", onVisibilityChange);
    },
  };
}

export interface ClerkUIScriptOptions {
  readonly publishableKey: string;
  readonly proxyUrl?: string;
  readonly domain?: string;
  readonly nonce?: string;
  readonly __internal_clerkUIUrl?: string;
  readonly __internal_clerkUIVersion?: string;
}

type ClerkUIConstructor = new (...args: never[]) => unknown;

function readGlobalClerkUICtor(): ClerkUIConstructor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { __internal_ClerkUICtor?: ClerkUIConstructor })
    .__internal_ClerkUICtor;
  return typeof ctor === "function" ? ctor : null;
}

function loadClerkUIScriptOnce(
  options: ClerkUIScriptOptions,
  timeoutMs: number,
): Promise<ClerkUIConstructor> {
  const existingCtor = readGlobalClerkUICtor();
  if (existingCtor) return Promise.resolve(existingCtor);
  if (typeof document === "undefined") {
    return Promise.reject(new Error("Clerk UI cannot load without a DOM."));
  }

  const scriptUrl = clerkUIScriptUrl(options);
  const attributes = buildClerkUIScriptAttributes(options);

  // Remove any previously failed/stalled Clerk UI script tag before retrying.
  for (const stale of Array.from(document.querySelectorAll("script[data-clerk-ui-script]"))) {
    stale.remove();
  }

  return new Promise<ClerkUIConstructor>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = scriptUrl;
    script.async = true;
    script.crossOrigin = "anonymous";
    script.setAttribute("data-clerk-ui-script", "");
    for (const [key, value] of Object.entries(attributes)) {
      if (value) script.setAttribute(key, value);
    }

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      script.onload = null;
      script.onerror = null;
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => {
        script.remove();
        reject(new Error("Timed out loading Clerk UI script."));
      });
    }, timeoutMs);

    script.onload = () => {
      finish(() => {
        const ctor = readGlobalClerkUICtor();
        if (ctor) {
          resolve(ctor);
        } else {
          script.remove();
          reject(new Error("Clerk UI script loaded without registering constructor."));
        }
      });
    };

    script.onerror = () => {
      finish(() => {
        script.remove();
        reject(new Error("Failed to load Clerk UI script from CDN."));
      });
    };

    (document.head ?? document.documentElement).appendChild(script);
  });
}

/**
 * Loads Clerk's UI bundle in the background without ever rejecting.
 * Because ElectronManagedAuthShell initializes Clerk in headless mode, Clerk's session/auth
 * starts immediately without waiting for this 150KB CDN bundle; if the CDN hiccups, retries
 * automatically in the background (and immediately on online/focus) until UI modals are ready.
 */
export function createRetryableClerkUIPromise(input: {
  readonly options: ClerkUIScriptOptions;
  readonly loadOnce?: () => Promise<ClerkUIConstructor>;
  readonly delaysMs?: readonly number[];
  readonly timeoutMs?: number;
  readonly eventWindow?: ClerkRecoveryEventSource | null;
}): Promise<ClerkUIConstructor> {
  const delaysMs = input.delaysMs ?? CLERK_RECOVERY_DELAYS_MS;
  const timeoutMs = input.timeoutMs ?? CLERK_UI_SCRIPT_TIMEOUT_MS;
  const loadOnce = input.loadOnce ?? (() => loadClerkUIScriptOnce(input.options, timeoutMs));
  const win =
    input.eventWindow !== undefined
      ? input.eventWindow
      : typeof window !== "undefined"
        ? window
        : null;

  return new Promise<ClerkUIConstructor>((resolve) => {
    let attempt = 0;

    const waitForRetryOrWake = (delayMs: number) =>
      new Promise<void>((wake) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          win?.removeEventListener("online", finish);
          win?.removeEventListener("focus", finish);
          wake();
        };
        const timer = setTimeout(finish, delayMs);
        win?.addEventListener("online", finish);
        win?.addEventListener("focus", finish);
      });

    const loop = async () => {
      for (;;) {
        try {
          const ctor = await loadOnce();
          resolve(ctor);
          return;
        } catch {
          const delayMs = computeBackoffDelay(attempt, delaysMs);
          attempt += 1;
          await waitForRetryOrWake(delayMs);
        }
      }
    };

    void loop();
  });
}

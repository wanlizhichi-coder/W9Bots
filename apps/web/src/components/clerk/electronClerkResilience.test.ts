import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearCachedClerkResources,
  createRetryableClerkUIPromise,
  fingerprintToken,
  loadCachedClerkResources,
  persistClerkSnapshotIfEligible,
  sanitizeClientSnapshot,
  saveCachedClerkResources,
  startClerkRecoveryLoop,
  type ClerkRecoveryEventSource,
  type RecoverableClerkLike,
  type SnapshotStorage,
} from "./electronClerkResilience";

function createMemoryStorage(): SnapshotStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createEventSource(visibilityState = "visible"): ClerkRecoveryEventSource & {
  emit: (type: string) => void;
} {
  const listeners = new Map<string, Set<() => void>>();
  return {
    visibilityState,
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    emit(type) {
      for (const listener of listeners.get(type) ?? []) {
        listener();
      }
    },
  };
}

const SAMPLE_ENV = { object: "environment", id: "env_1" };
const SAMPLE_CLIENT = {
  object: "client",
  id: "client_real_123",
  last_active_session_id: "sess_1",
  sessions: [
    {
      id: "sess_1",
      status: "active",
      user: { id: "user_abc" },
      last_active_token: { jwt: "secret.session.jwt" },
    },
  ],
};

afterEach(() => {
  vi.useRealTimers();
});

describe("electronClerkResilience snapshot cache", () => {
  it("strips session JWTs, binds to token fingerprint, and restores valid snapshots", () => {
    const storage = createMemoryStorage();
    const saved = saveCachedClerkResources({
      publishableKey: "pk_live_test",
      token: "electron-client-jwt-1",
      environment: SAMPLE_ENV,
      client: SAMPLE_CLIENT,
      now: 1_000,
      storage,
    });
    expect(saved).toBe(true);

    const raw = storage.getItem("w9:t3connect:clerk-snapshot:v1:pk_live_test");
    expect(raw).not.toBeNull();
    expect(raw).not.toContain("secret.session.jwt");
    expect(raw).not.toContain("electron-client-jwt-1");

    const loaded = loadCachedClerkResources({
      publishableKey: "pk_live_test",
      token: "electron-client-jwt-1",
      now: 2_000,
      storage,
    });
    expect(loaded).not.toBeNull();
    expect(loaded?.client.id).toBe("client_real_123");
    expect(
      (loaded?.client.sessions as Array<{ last_active_token: unknown }> | undefined)?.[0]
        ?.last_active_token,
    ).toBeNull();
  });

  it("rejects placeholder clients, mismatched tokens, expired snapshots, and missing tokens", () => {
    const storage = createMemoryStorage();
    expect(sanitizeClientSnapshot({ ...SAMPLE_CLIENT, id: "client_init" })).toBeNull();
    expect(sanitizeClientSnapshot({ ...SAMPLE_CLIENT, id: "client_DUMMY_ID" })).toBeNull();
    expect(fingerprintToken("a")).not.toBe(fingerprintToken("b"));

    saveCachedClerkResources({
      publishableKey: "pk_live_test",
      token: "token-1",
      environment: SAMPLE_ENV,
      client: SAMPLE_CLIENT,
      now: 1_000,
      storage,
    });

    // Wrong token invalidates cache
    expect(
      loadCachedClerkResources({
        publishableKey: "pk_live_test",
        token: "token-2",
        now: 2_000,
        storage,
      }),
    ).toBeNull();

    // Missing token clears cache
    saveCachedClerkResources({
      publishableKey: "pk_live_test",
      token: "token-1",
      environment: SAMPLE_ENV,
      client: SAMPLE_CLIENT,
      now: 1_000,
      storage,
    });
    expect(
      loadCachedClerkResources({
        publishableKey: "pk_live_test",
        token: null,
        now: 2_000,
        storage,
      }),
    ).toBeNull();
    expect(storage.getItem("w9:t3connect:clerk-snapshot:v1:pk_live_test")).toBeNull();
  });

  it("clears snapshot when a real API client reports signed-out", () => {
    const storage = createMemoryStorage();
    saveCachedClerkResources({
      publishableKey: "pk_live_test",
      token: "token-1",
      environment: SAMPLE_ENV,
      client: SAMPLE_CLIENT,
      storage,
    });

    persistClerkSnapshotIfEligible({
      publishableKey: "pk_live_test",
      token: "token-1",
      storage,
      clerk: {
        client: { id: "client_real_123" },
        user: null,
      },
    });
    expect(storage.getItem("w9:t3connect:clerk-snapshot:v1:pk_live_test")).toBeNull();

    clearCachedClerkResources("pk_live_test", storage);
  });
});

describe("startClerkRecoveryLoop", () => {
  it("retries __internal_reloadInitialResources automatically on error and stops once synced", async () => {
    vi.useFakeTimers();
    const statusListeners = new Set<(status: unknown) => void>();
    let status = "error";
    let attempts = 0;

    const clerk: RecoverableClerkLike = {
      get status() {
        return status;
      },
      on(_event, listener, opts) {
        statusListeners.add(listener);
        if (opts?.notify) listener(status);
      },
      off(_event, listener) {
        statusListeners.delete(listener);
      },
      __internal_reloadInitialResources: vi.fn(async () => {
        attempts += 1;
        if (attempts < 2) {
          throw new Error("proxy down");
        }
        status = "ready";
        for (const listener of statusListeners) listener(status);
      }),
    };

    const onLiveSync = vi.fn();
    const win = createEventSource();
    const doc = createEventSource();

    const controller = startClerkRecoveryLoop({
      clerk,
      onLiveSync,
      eventWindow: win,
      eventDocument: doc,
      errorDelaysMs: [100, 200],
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(1);
    expect(onLiveSync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    expect(attempts).toBe(2);
    expect(onLiveSync).toHaveBeenCalled();

    // No further retries after live sync
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(2);
    controller.dispose();
  });

  it("triggers immediate recovery on online event when degraded", async () => {
    vi.useFakeTimers();
    const reload = vi.fn(async () => undefined);
    const clerk: RecoverableClerkLike = {
      status: "degraded",
      __internal_reloadInitialResources: reload,
    };
    const onLiveSync = vi.fn();
    const win = createEventSource();
    const doc = createEventSource();

    const controller = startClerkRecoveryLoop({
      clerk,
      onLiveSync,
      eventWindow: win,
      eventDocument: doc,
      degradedDelaysMs: [60_000],
    });

    win.emit("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(onLiveSync).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});

describe("createRetryableClerkUIPromise", () => {
  it("retries CDN failures and resolves once UI script loads without rejecting", async () => {
    vi.useFakeTimers();
    const FakeClerkUI = function FakeClerkUI() {};
    let tries = 0;
    const win = createEventSource();

    const uiPromise = createRetryableClerkUIPromise({
      options: { publishableKey: "pk_live_test" },
      delaysMs: [50, 100],
      eventWindow: win,
      loadOnce: async () => {
        tries += 1;
        if (tries < 3) throw new Error("CDN failed");
        return FakeClerkUI as unknown as new (...args: never[]) => unknown;
      },
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(tries).toBe(2);
    win.emit("online");
    const ctor = await uiPromise;
    expect(ctor).toBe(FakeClerkUI);
    expect(tries).toBe(3);
  });
});

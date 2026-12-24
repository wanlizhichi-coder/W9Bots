import { Clerk } from "@clerk/clerk-js";
import { passkeys, type PasskeySupport } from "@clerk/electron/passkeys";
import { InternalClerkProvider } from "@clerk/react/internal";
import { useEffect, type ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { registerClerkRetryHandler } from "./clerkLoadFailure";
import {
  clearCachedClerkResources,
  createRetryableClerkUIPromise,
  loadCachedClerkResources,
  persistClerkSnapshotIfEligible,
  startClerkRecoveryLoop,
  type RecoverableClerkLike,
} from "./electronClerkResilience";

const CLERK_CLIENT_JWT_KEY = "__clerk_client_jwt";
const ELECTRON_SDK_VERSION = "0.1.28";
const VIRTUAL_ROUTER_BASE_PATH = "CLERK-ROUTER/VIRTUAL";
const ALLOWED_PROTOCOLS = ["http:", "https:", "wails:", "chrome-extension:"];

interface ElectronClerkBridge {
  readonly tokenCache?: {
    getToken: (key: string) => Promise<string | null>;
    saveToken: (key: string, token: string) => Promise<void>;
  };
  readonly oauthTransport?: {
    getRedirectUrl: () => string;
    open: (url: string) => Promise<void> | void;
  };
}

function getElectronClerkBridge(): ElectronClerkBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { __clerk_internal_electron?: ElectronClerkBridge })
    .__clerk_internal_electron;
}

async function readElectronClientJwt(): Promise<string | null> {
  try {
    return (await getElectronClerkBridge()?.tokenCache?.getToken(CLERK_CLIENT_JWT_KEY)) ?? null;
  } catch {
    return null;
  }
}

type ClerkInstance = InstanceType<typeof Clerk>;

interface CachedElectronClerk {
  readonly publishableKey: string;
  readonly instance: ClerkInstance;
  readonly uiPromise: Promise<unknown>;
}

let cachedElectronClerk: CachedElectronClerk | null = null;

function attachPasskeys(clerk: ClerkInstance, support: PasskeySupport): void {
  const internal = clerk as unknown as Record<string, unknown>;
  internal.__internal_createPublicCredentials = support.create;
  internal.__internal_getPublicCredentials = support.get;
  internal.__internal_isWebAuthnSupported = support.isSupported;
  internal.__internal_isWebAuthnAutofillSupported = support.isAutoFillSupported;
  internal.__internal_isWebAuthnPlatformAuthenticatorSupported =
    support.isPlatformAuthenticatorSupported;
}

function getOrCreateResilientElectronClerk(publishableKey: string): CachedElectronClerk {
  if (cachedElectronClerk?.publishableKey === publishableKey) {
    attachPasskeys(cachedElectronClerk.instance, passkeys);
    return cachedElectronClerk;
  }

  const clerk = new Clerk(publishableKey);
  attachPasskeys(clerk, passkeys);

  // Wiring __internal_getCachedResources switches clerk-js #tv to { fetchMaxTries: 1, timeLimited: true }
  // (7s AbortController timeout instead of an unbounded hang) and provides instant degraded hydration
  // from the sanitized structural snapshot when the proxy/network hiccups at launch or Cmd+R.
  (clerk as unknown as Record<string, unknown>).__internal_getCachedResources = async () => {
    const token = await readElectronClientJwt();
    const cached = loadCachedClerkResources({ publishableKey, token });
    if (!cached) {
      throw new Error("No cached Clerk resources available.");
    }
    return cached;
  };

  clerk.__internal_onBeforeRequest(async (request) => {
    request.credentials = "omit";
    request.url?.searchParams.append("_is_native", "1");
    request.url?.searchParams.append("_electron_sdk_version", ELECTRON_SDK_VERSION);
    const token = await readElectronClientJwt();
    if (token) {
      const headers = new Headers(request.headers);
      headers.set("Authorization", `Bearer ${token}`);
      request.headers = headers;
    }
  });

  clerk.__internal_onAfterResponse(async (_request, response) => {
    const authorization = response?.headers?.get("Authorization");
    if (!authorization) return;
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : authorization;
    if (!token) {
      clearCachedClerkResources(publishableKey);
      return;
    }
    await getElectronClerkBridge()?.tokenCache?.saveToken(CLERK_CLIENT_JWT_KEY, token);
    persistClerkSnapshotIfEligible({
      clerk: clerk as unknown as RecoverableClerkLike,
      publishableKey,
      token,
    });
  });

  const uiPromise = createRetryableClerkUIPromise({
    options: { publishableKey },
  });

  cachedElectronClerk = {
    publishableKey,
    instance: clerk,
    uiPromise,
  };
  return cachedElectronClerk;
}

function createOAuthTransport() {
  const bridge = getElectronClerkBridge()?.oauthTransport;
  if (!bridge) return undefined;
  return {
    getRedirectUrl: () => bridge.getRedirectUrl(),
    open: (url: URL) => bridge.open(url.href),
  };
}

function createRouterHandlers() {
  const wrap =
    () =>
    (to: string, metadata?: { windowNavigate?: (dest: string) => void }) => {
      if (to.includes(VIRTUAL_ROUTER_BASE_PATH)) return;
      metadata?.windowNavigate?.(to);
    };
  return {
    routerPush: wrap(),
    routerReplace: wrap(),
  };
}

function defaultAllowedRedirectProtocols(): string[] | undefined {
  const protocol = typeof window !== "undefined" ? window.location?.protocol : undefined;
  if (!protocol || ALLOWED_PROTOCOLS.includes(protocol) || protocol === "file:") return undefined;
  return [protocol];
}

function ElectronClerkLifecycle({
  clerk,
  publishableKey,
}: {
  readonly clerk: ClerkInstance;
  readonly publishableKey: string;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages Clerk snapshot cache & auto-recovery watchdog for the provider's lifetime
  useEffect(() => {
    const recoverable = clerk as unknown as RecoverableClerkLike;
    const persistSnapshot = () => {
      void readElectronClientJwt().then((token) => {
        persistClerkSnapshotIfEligible({
          clerk: recoverable,
          publishableKey,
          token,
        });
      });
    };

    const unsubscribeResources = clerk.addListener(() => {
      persistSnapshot();
    });

    const recovery = startClerkRecoveryLoop({
      clerk: recoverable,
      onLiveSync: persistSnapshot,
    });

    const unregisterManualRetry = registerClerkRetryHandler(() => {
      if (clerk.status === "error" || clerk.status === "degraded") {
        recovery.triggerNow();
        return true;
      }
      return false;
    });

    return () => {
      unregisterManualRetry();
      recovery.dispose();
      unsubscribeResources();
    };
  }, [clerk, publishableKey]);

  return null;
}

/**
 * Resilient desktop Clerk shell:
 * - Runs IsomorphicClerk in headless mode so session startup never blocks on the 150KB Clerk UI CDN script
 *   and IsomorphicClerk automatically wires replayWhenLoadIsFinished() on transient startup failures.
 * - Bounds initial FAPI fetch with a 7s AbortController timeout + sanitized local snapshot fallback.
 * - Automatically retries failed/degraded initial resource loads and CDN UI loads without requiring Cmd+R.
 */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  const { instance: clerk, uiPromise } = getOrCreateResilientElectronClerk(publishableKey);
  const oauthTransport = createOAuthTransport();
  const routerHandlers = createRouterHandlers();

  return (
    <InternalClerkProvider
      appearance={clerkAppearance}
      {...routerHandlers}
      sdkMetadata={{ name: "@clerk/electron", version: ELECTRON_SDK_VERSION }}
      Clerk={clerk}
      __internal_oauthTransport={oauthTransport}
      allowedRedirectProtocols={defaultAllowedRedirectProtocols()}
      publishableKey={publishableKey}
      standardBrowser={false}
      experimental={{ runtimeEnvironment: "headless", rethrowOfflineNetworkErrors: true }}
      ui={{ ClerkUI: uiPromise as never }}
    >
      <ElectronClerkLifecycle clerk={clerk} publishableKey={publishableKey} />
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </InternalClerkProvider>
  );
}

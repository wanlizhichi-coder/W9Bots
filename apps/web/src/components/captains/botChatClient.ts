export interface FastBotModelOption {
  readonly id: string;
  readonly label: string;
  readonly tag: string;
  readonly supportsTools: boolean;
}

export const DEFAULT_FAST_BOT_MODELS: ReadonlyArray<FastBotModelOption> = [
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tag: "推荐 · 秒回", supportsTools: true },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", tag: "极速", supportsTools: true },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", tag: "轻量", supportsTools: true },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", tag: "自然对话", supportsTools: true },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash Lite", tag: "超轻", supportsTools: true },
];

export interface BotChatImage {
  readonly id: string;
  readonly url: string;
  readonly fileName?: string;
  readonly mimeType: string;
  readonly name?: string;
}

export interface BotChatOutgoingImage {
  readonly dataUrl: string;
  readonly mimeType: string;
  readonly name?: string;
}

export interface BotChatAction {
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly status?: "pending" | "dispatched" | "done" | "error";
  readonly linkedThreadId?: string;
  readonly linkedEnvironmentId?: string;
  readonly linkedTitle?: string;
  readonly note?: string;
}

export interface BotChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "event";
  readonly content: string;
  readonly createdAt: string;
  readonly model?: string;
  readonly ttftMs?: number | null;
  readonly totalMs?: number | null;
  readonly interrupted?: boolean;
  readonly images?: ReadonlyArray<BotChatImage>;
  readonly actions?: ReadonlyArray<BotChatAction>;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface BotDispatchedWorkerRecord {
  readonly threadId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly sourceAction: "dispatch_task" | "delegate_to_home_thread" | string;
  readonly status: string;
  readonly dispatchedAt: string;
  readonly updatedAt: string;
  readonly lastReportId?: string | null;
  readonly lastRunId?: string | null;
  readonly lastSettledAt?: string | null;
  readonly lastSettledReportId?: string | null;
  readonly lastSettledRunId?: string | null;
}

export interface BotChatRecord {
  readonly botKey: string;
  readonly name: string;
  readonly role: string;
  readonly model: string;
  readonly memory: ReadonlyArray<string>;
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly reportedIds?: ReadonlyArray<string>;
  readonly dispatchedWorkers?: ReadonlyArray<BotDispatchedWorkerRecord>;
  readonly settledReportIds?: ReadonlyArray<string>;
  readonly memoryCursorMsgId?: string | null;
  readonly workerDigests?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly updatedAt: string;
}

export interface BotChatOpenBrowserTab {
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
}

export interface BotChatOpenBrowserContext {
  readonly panelSide: string;
  readonly url: string;
  readonly title: string;
  readonly selection?: string;
  readonly text?: string;
  readonly imageAlts?: ReadonlyArray<string>;
  readonly openTabs?: ReadonlyArray<BotChatOpenBrowserTab>;
}

export interface BotChatContextPayload {
  readonly name: string;
  readonly role: string;
  readonly machine: string;
  readonly projectTitle: string;
  readonly jobSummary?: string;
  readonly recentHomeDigest?: string;
  readonly openBrowser?: BotChatOpenBrowserContext;
  readonly workers: ReadonlyArray<{
    readonly threadId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly status: string;
    readonly updatedAt?: string;
    readonly latestOutput?: string;
    readonly snippet?: string;
  }>;
}

export interface BotProactiveReportPayload {
  readonly reportId: string;
  readonly eventKind: "completed" | "attention" | "failed" | "interrupted";
  readonly worker: {
    readonly threadId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly runId?: string;
    readonly runStatus?: string;
    readonly isRunning?: boolean;
    readonly hasPendingRequests?: boolean;
    readonly latestAssistantReply?: string;
    readonly latestError?: string;
    readonly pendingSummary?: string;
    readonly recentToolsSummary?: string;
  };
  readonly botContext?: {
    readonly name?: string;
    readonly role?: string;
  };
}

export interface BotAutoSettleResult {
  readonly attempted: boolean;
  readonly settled: boolean;
  readonly skippedReason?: string | null;
  readonly via?: string | null;
  readonly routeMode?: string | null;
  readonly sequence?: number | null;
  readonly error?: string | null;
  readonly clientFallbackAllowed?: boolean;
}

export interface BotProactiveReportResult {
  readonly ok: boolean;
  readonly deduplicated: boolean;
  readonly synthesized?: boolean;
  readonly quiet?: boolean;
  readonly message?: BotChatMessage | null;
  readonly bot?: BotChatRecord;
  readonly autoSettle?: BotAutoSettleResult;
}

export interface GatewayBotUpdatedEvent {
  readonly botKey: string;
  readonly kind: "proactive-report" | "chat" | "messages";
  readonly eventKind?: "completed" | "attention" | "failed" | "interrupted";
  readonly quiet?: boolean;
  readonly message?: BotChatMessage | null;
  readonly workerTitle?: string;
}

const GATEWAY_OVERRIDE_KEY = "w9bots:gateway-url";
const ENV_GATEWAY_URL =
  typeof import.meta !== "undefined" &&
  typeof (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_W9_GATEWAY_URL ===
    "string"
    ? (import.meta as { env?: Record<string, string | undefined> }).env!.VITE_W9_GATEWAY_URL!.trim().replace(/\/+$/, "")
    : "";
const DEFAULT_GATEWAY_URLS: readonly string[] = ENV_GATEWAY_URL
  ? [ENV_GATEWAY_URL, "http://127.0.0.1:8319"]
  : ["http://127.0.0.1:8319"];

let resolvedBaseUrl: string | null = null;

export function resolveGatewayMediaUrl(url: string): string {
  if (!url) return "";
  if (url.startsWith("data:") || url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  const base = resolvedBaseUrl ?? DEFAULT_GATEWAY_URLS[0];
  return `${base}${url.startsWith("/") ? url : `/${url}`}`;
}

function candidateBaseUrls(): string[] {
  const list: string[] = [];
  try {
    const custom = window.localStorage.getItem(GATEWAY_OVERRIDE_KEY)?.trim();
    if (custom) list.push(custom.replace(/\/+$/, ""));
  } catch {
    // ignore
  }
  if (resolvedBaseUrl && !list.includes(resolvedBaseUrl)) list.push(resolvedBaseUrl);
  for (const url of DEFAULT_GATEWAY_URLS) {
    if (!list.includes(url)) list.push(url);
  }
  return list;
}

async function fetchWithFallback(
  path: string,
  init: RequestInit = {},
  timeoutMs = 5000,
): Promise<{ response: Response; baseUrl: string }> {
  const candidates = candidateBaseUrls();
  let lastError: unknown = null;
  for (const base of candidates) {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort();
    init.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = timeoutMs > 0 ? window.setTimeout(() => ctrl.abort(), timeoutMs) : 0;
    try {
      const response = await fetch(`${base}${path}`, { ...init, signal: ctrl.signal });
      if (timer) window.clearTimeout(timer);
      init.signal?.removeEventListener("abort", onParentAbort);
      resolvedBaseUrl = base;
      return { response, baseUrl: base };
    } catch (err) {
      if (timer) window.clearTimeout(timer);
      init.signal?.removeEventListener("abort", onParentAbort);
      if (init.signal?.aborted) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("快聊网关不可达");
}

export async function fetchBotChatState(botKey: string): Promise<{
  bot: BotChatRecord;
  models: ReadonlyArray<FastBotModelOption>;
  baseUrl: string;
}> {
  const { response, baseUrl } = await fetchWithFallback(
    `/api/bots/${encodeURIComponent(botKey)}`,
    { method: "GET" },
    4500,
  );
  if (!response.ok) throw new Error(`Gateway HTTP ${response.status}`);
  const data = (await response.json()) as {
    bot: BotChatRecord;
    models?: ReadonlyArray<FastBotModelOption>;
  };
  return {
    bot: data.bot,
    models: data.models && data.models.length > 0 ? data.models : DEFAULT_FAST_BOT_MODELS,
    baseUrl,
  };
}

export async function updateBotChatSettings(
  botKey: string,
  patch: {
    model?: string;
    memory?: ReadonlyArray<string>;
    addMemory?: string;
    name?: string;
    role?: string;
  },
): Promise<BotChatRecord> {
  const { response } = await fetchWithFallback(
    `/api/bots/${encodeURIComponent(botKey)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
    5000,
  );
  if (!response.ok) throw new Error(`Gateway HTTP ${response.status}`);
  const data = (await response.json()) as { bot: BotChatRecord };
  return data.bot;
}

export async function appendBotChatEvent(
  botKey: string,
  payload:
    | {
        id?: string;
        role?: "event" | "assistant" | "user";
        content: string;
        images?: ReadonlyArray<BotChatOutgoingImage>;
        actions?: ReadonlyArray<BotChatAction>;
        meta?: Readonly<Record<string, unknown>>;
      }
    | { messageId: string; actionUpdate: Partial<BotChatAction> & { id: string } },
): Promise<BotChatRecord | null> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/messages`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      6000,
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { bot: BotChatRecord };
    return data.bot;
  } catch {
    return null;
  }
}

export async function postBotProactiveReport(
  botKey: string,
  payload: BotProactiveReportPayload,
): Promise<BotProactiveReportResult | null> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/proactive-report`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      18000,
    );
    if (!response.ok) return null;
    return (await response.json()) as BotProactiveReportResult;
  } catch {
    return null;
  }
}

export async function confirmBotWorkerSettled(
  botKey: string,
  payload: {
    readonly reportId?: string;
    readonly threadId: string;
    readonly environmentId: string;
    readonly runId?: string;
  },
): Promise<boolean> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/worker-settled`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      5000,
    );
    return response.ok;
  } catch {
    return false;
  }
}

export async function clearBotChatHistory(botKey: string): Promise<BotChatRecord> {
  const { response } = await fetchWithFallback(
    `/api/bots/${encodeURIComponent(botKey)}/messages`,
    { method: "DELETE" },
    5000,
  );
  if (!response.ok) throw new Error(`Gateway HTTP ${response.status}`);
  const data = (await response.json()) as { bot: BotChatRecord };
  return data.bot;
}

// Shared singleton SSE connection to Gateway /api/events for live cross-Mac & proactive Bot updates
type GatewayEventListener = (event: GatewayBotUpdatedEvent) => void;
const gatewayEventListeners = new Set<GatewayEventListener>();
let sseLoopAbort: AbortController | null = null;
let sseLoopRunning = false;

function startGatewayEventLoop(): void {
  if (sseLoopRunning || gatewayEventListeners.size === 0) return;
  sseLoopRunning = true;
  const ctrl = new AbortController();
  sseLoopAbort = ctrl;

  void (async () => {
    let backoffMs = 1500;
    while (!ctrl.signal.aborted && gatewayEventListeners.size > 0) {
      try {
        const { response } = await fetchWithFallback(
          "/api/events",
          { method: "GET", signal: ctrl.signal },
          0,
        );
        if (!response.ok || !response.body) {
          throw new Error(`SSE HTTP ${response.status}`);
        }
        backoffMs = 1500;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let currentEvent = "message";

        try {
          while (!ctrl.signal.aborted && gatewayEventListeners.size > 0) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              const line = rawLine.trimEnd();
              if (line === "") {
                currentEvent = "message";
                continue;
              }
              if (line.startsWith(":")) continue;
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
                continue;
              }
              if (!line.startsWith("data:")) continue;
              if (currentEvent !== "bot_updated") continue;
              const rawData = line.slice(5).trim();
              if (!rawData) continue;
              try {
                const parsed = JSON.parse(rawData) as GatewayBotUpdatedEvent;
                if (parsed && typeof parsed.botKey === "string") {
                  for (const fn of gatewayEventListeners) {
                    try {
                      fn(parsed);
                    } catch {
                      // isolate listener failure
                    }
                  }
                }
              } catch {
                // ignore malformed frame
              }
            }
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
        }
      } catch {
        // reconnect with backoff unless aborted
      }
      if (ctrl.signal.aborted || gatewayEventListeners.size === 0) break;
      await new Promise<void>((resolve) => {
        const t = window.setTimeout(resolve, backoffMs);
        ctrl.signal.addEventListener(
          "abort",
          () => {
            window.clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
      backoffMs = Math.min(10000, Math.round(backoffMs * 1.8));
    }
    sseLoopRunning = false;
    if (sseLoopAbort === ctrl) sseLoopAbort = null;
  })();
}

export function subscribeGatewayEvents(listener: GatewayEventListener): () => void {
  gatewayEventListeners.add(listener);
  startGatewayEventLoop();
  return () => {
    gatewayEventListeners.delete(listener);
    if (gatewayEventListeners.size === 0 && sseLoopAbort) {
      sseLoopAbort.abort();
      sseLoopAbort = null;
    }
  };
}

export interface StreamBotChatCallbacks {
  readonly onMeta?: (meta: {
    userMessageId: string;
    assistantMessageId: string;
    model: string;
    userImages?: ReadonlyArray<BotChatImage>;
  }) => void;
  readonly onDelta: (text: string) => void;
  readonly onStatus?: (status: { readonly phase: string; readonly toolName?: string }) => void;
  readonly onAction?: (action: BotChatAction) => void;
  readonly onDone?: (done: {
    message: BotChatMessage;
    memoryAdded: ReadonlyArray<string>;
    ttftMs: number | null;
    totalMs: number;
    interrupted: boolean;
  }) => void;
  readonly onError?: (message: string) => void;
}

export async function streamBotChat(
  input: {
    readonly botKey: string;
    readonly messageId: string;
    readonly text: string;
    readonly images?: ReadonlyArray<BotChatOutgoingImage>;
    readonly contextImages?: ReadonlyArray<BotChatOutgoingImage>;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly botContext: BotChatContextPayload;
    readonly signal?: AbortSignal;
  },
  callbacks: StreamBotChatCallbacks,
): Promise<void> {
  const { response } = await fetchWithFallback(
    `/api/bots/${encodeURIComponent(input.botKey)}/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messageId: input.messageId,
        text: input.text,
        ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
        ...(input.contextImages && input.contextImages.length > 0
          ? { contextImages: input.contextImages }
          : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
        botContext: input.botContext,
      }),
      ...(input.signal ? { signal: input.signal } : {}),
    },
    0,
  );

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => `HTTP ${response.status}`);
    throw new Error(errText || `Gateway HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";

  const dispatchLine = (rawLine: string) => {
    const line = rawLine.trimEnd();
    if (line === "") {
      currentEvent = "message";
      return;
    }
    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim();
      return;
    }
    if (!line.startsWith("data:")) return;
    const rawData = line.slice(5).trim();
    if (!rawData) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return;
    }
    if (currentEvent === "meta") {
      callbacks.onMeta?.(
        parsed as {
          userMessageId: string;
          assistantMessageId: string;
          model: string;
          userImages?: ReadonlyArray<BotChatImage>;
        },
      );
    } else if (currentEvent === "delta") {
      const txt = (parsed as { text?: string }).text;
      if (txt) callbacks.onDelta(txt);
    } else if (currentEvent === "status") {
      callbacks.onStatus?.(parsed as { phase: string; toolName?: string });
    } else if (currentEvent === "action") {
      callbacks.onAction?.(parsed as BotChatAction);
    } else if (currentEvent === "done") {
      callbacks.onDone?.(
        parsed as {
          message: BotChatMessage;
          memoryAdded: ReadonlyArray<string>;
          ttftMs: number | null;
          totalMs: number;
          interrupted: boolean;
        },
      );
    } else if (currentEvent === "error") {
      callbacks.onError?.((parsed as { error?: string }).error || "回复中断");
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) dispatchLine(line);
    }
    if (buffer.trim()) dispatchLine(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

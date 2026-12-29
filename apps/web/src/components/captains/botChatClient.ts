/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
export interface FastBotModelOption {
  readonly id: string;
  readonly label: string;
  readonly tag: string;
  readonly supportsTools: boolean;
}

export const DEFAULT_FAST_BOT_MODELS: ReadonlyArray<FastBotModelOption> = [
  { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", tag: "旗舰 · 强推理", supportsTools: true },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", tag: "推荐 · 秒回", supportsTools: true },
  { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", tag: "极速", supportsTools: true },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", tag: "轻量", supportsTools: true },
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", tag: "旗舰 · 深度", supportsTools: true },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", tag: "自然对话", supportsTools: true },
  { id: "gemini-4-neon", label: "Gemini 4 Neon", tag: "多模态 · 强推理", supportsTools: true },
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

export type BotChatActionStatus =
  | "pending"
  | "dispatched"
  | "running"
  | "attention"
  | "done"
  | "error"
  | "timeout"
  | "cancelled";

export interface BotChatAction {
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly status?: BotChatActionStatus;
  readonly linkedThreadId?: string;
  readonly linkedEnvironmentId?: string;
  readonly linkedTitle?: string;
  readonly note?: string;
  readonly subagentId?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly targetMachine?: string;
  readonly projectName?: string;
  readonly cwd?: string;
  readonly durationMs?: number;
  readonly finishedAt?: string;
}

export interface BotSubagentRecord {
  readonly subagentId: string;
  readonly botKey: string;
  readonly title: string;
  readonly brief: string;
  readonly status: string;
  readonly agent: string;
  readonly model: string;
  readonly targetMachine: string;
  readonly environmentId?: string;
  readonly projectName?: string;
  readonly cwd: string;
  readonly readOnly: boolean;
  readonly timeoutSec: number;
  readonly sourceMessageId?: string;
  readonly sourceActionId?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly durationMs?: number;
  readonly exitCode?: number | null;
  readonly summary?: string;
  readonly outputPreview?: string;
  readonly error?: string;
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
  readonly subagents?: ReadonlyArray<BotSubagentRecord>;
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
  readonly environmentId?: string;
  readonly projectPath?: string;
  readonly availableProjects?: ReadonlyArray<{
    readonly title: string;
    readonly workspaceRoot: string;
    readonly environmentId: string;
    readonly machine: string;
  }>;
  readonly subagents?: ReadonlyArray<BotSubagentRecord>;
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

export interface BotChatActionPatchEvent {
  readonly messageId: string;
  readonly actionId: string;
  readonly patch: Partial<BotChatAction>;
}

export interface GatewayBotUpdatedEvent {
  readonly botKey: string;
  readonly kind:
    | "proactive-report"
    | "chat"
    | "messages"
    | "subagent-updated"
    | "reconnected"
    | "read"
    | "stream-status";
  readonly eventKind?:
    | "completed"
    | "attention"
    | "failed"
    | "interrupted"
    | "timeout"
    | "cancelled";
  readonly quiet?: boolean;
  readonly streaming?: boolean;
  readonly message?: BotChatMessage | null;
  readonly workerTitle?: string;
  readonly source?: "worker" | "subagent";
  readonly subagentId?: string;
  readonly subagent?: BotSubagentRecord;
  readonly actionPatch?: BotChatActionPatchEvent;
}

export interface BotUnreadSummaryEntry {
  readonly botKey: string;
  readonly unread: boolean;
  readonly isStreaming: boolean;
  readonly latestMessageId?: string | null;
  readonly latestMessageRole?: string | null;
  readonly latestMessageAt?: string | null;
  readonly lastReadMessageId?: string | null;
  readonly lastReadAt?: string | null;
  readonly updatedAt?: string | null;
}

export interface GatewayPreferences {
  readonly botOrder?: ReadonlyArray<string>;
  readonly updatedAt?: string;
}

const GATEWAY_OVERRIDE_KEY = "w9bots:gateway-url";
const ENV_GATEWAY_URLS_RAW =
  typeof import.meta !== "undefined"
    ? (
        (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_W9_GATEWAY_URLS ||
        (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_W9_GATEWAY_URL ||
        ""
      ).trim()
    : "";
const DEFAULT_GATEWAY_URLS: readonly string[] = (() => {
  const list = ENV_GATEWAY_URLS_RAW
    ? ENV_GATEWAY_URLS_RAW.split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter(Boolean)
    : [];
  if (!list.includes("http://127.0.0.1:8319")) list.push("http://127.0.0.1:8319");
  return list;
})();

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
    // For streaming requests (timeoutMs <= 0), bind directly to init.signal so caller
    // abort/interrupt propagates cleanly through body reads after response headers arrive.
    if (timeoutMs <= 0) {
      try {
        const response = await fetch(`${base}${path}`, init);
        resolvedBaseUrl = base;
        return { response, baseUrl: base };
      } catch (err) {
        if (init.signal?.aborted) throw err;
        lastError = err;
        continue;
      }
    }
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort();
    init.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = globalThis.setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const response = await fetch(`${base}${path}`, { ...init, signal: ctrl.signal });
      globalThis.clearTimeout(timer);
      init.signal?.removeEventListener("abort", onParentAbort);
      resolvedBaseUrl = base;
      return { response, baseUrl: base };
    } catch (err) {
      globalThis.clearTimeout(timer);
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
    providerInstanceId?: string;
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

async function appendBotChatEvent(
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

export async function persistBotActionPatchWithRetry(
  botKey: string,
  payload: { messageId: string; actionUpdate: Partial<BotChatAction> & { id: string } },
  delays: ReadonlyArray<number> = [400, 1200, 2500],
): Promise<boolean> {
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    try {
      const bot = await appendBotChatEvent(botKey, payload);
      if (bot) return true;
    } catch {
      /* retry below */
    }
    if (attempt < delays.length - 1) {
      await new Promise((resolve) => globalThis.setTimeout(resolve, delays[attempt]));
    }
  }
  return false;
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

export async function fetchBotSubagents(botKey: string): Promise<{
  subagents: ReadonlyArray<BotSubagentRecord>;
  activeCount: number;
}> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/subagents`,
      { method: "GET" },
      5000,
    );
    if (!response.ok) return { subagents: [], activeCount: 0 };
    const data = (await response.json()) as {
      subagents?: ReadonlyArray<BotSubagentRecord>;
      activeCount?: number;
    };
    const subagents = Array.isArray(data.subagents) ? data.subagents : [];
    const activeCount =
      typeof data.activeCount === "number"
        ? data.activeCount
        : subagents.filter((item) => item.status === "starting" || item.status === "running")
            .length;
    return { subagents, activeCount };
  } catch {
    return { subagents: [], activeCount: 0 };
  }
}

export async function spawnBotSubagent(
  botKey: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; subagent?: BotSubagentRecord; error?: string }> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/subagents`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
      18000,
    );
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      subagent?: BotSubagentRecord;
      error?: string;
    };
    if (!response.ok || data.ok === false) {
      return {
        ok: false,
        error:
          typeof data.error === "string" && data.error.trim()
            ? data.error
            : `Gateway HTTP ${response.status}`,
      };
    }
    return {
      ok: true,
      ...(data.subagent ? { subagent: data.subagent } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "后台子代理启动失败",
    };
  }
}

export async function cancelBotSubagent(
  botKey: string,
  subagentId: string,
): Promise<{ ok: boolean; cancelled: boolean; subagent?: BotSubagentRecord | null }> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/subagents/${encodeURIComponent(subagentId)}/cancel`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      8000,
    );
    if (!response.ok) return { ok: false, cancelled: false };
    const data = (await response.json().catch(() => ({}))) as {
      ok?: boolean;
      cancelled?: boolean;
      subagent?: BotSubagentRecord | null;
    };
    return {
      ok: data.ok !== false,
      cancelled: data.cancelled === true,
      ...(data.subagent !== undefined ? { subagent: data.subagent } : {}),
    };
  } catch {
    return { ok: false, cancelled: false };
  }
}

export async function cancelBotChatStream(botKey: string): Promise<boolean> {
  try {
    const { response } = await fetchWithFallback(`/api/bots/${encodeURIComponent(botKey)}/cancel`, {
      method: "POST",
    });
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

export async function claimBotPendingAction(botKey: string, actionId: string): Promise<boolean> {
  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(botKey)}/actions/${encodeURIComponent(actionId)}/claim`,
      { method: "POST" },
    );
    // Contract: POST /api/bots/:botKey/actions/:actionId/claim answers 2xx `{ ok, claimed }`.
    // Any non-2xx response (including 404/405 from a Gateway without the route) means the
    // caller could NOT prove exclusive ownership, so never dispatch — fail closed.
    if (!response.ok) return false;
    const data = (await response.json().catch(() => null)) as {
      ok?: unknown;
      claimed?: unknown;
    } | null;
    if (!data || data.ok === false) return false;
    return data.claimed === true;
  } catch {
    return false;
  }
}

/**
 * Display model for a Bot action chip/card. Pure so both `BotChatView.tsx` and unit tests
 * consume the exact same wording and linkability rules.
 */
export type BotActionChipTone =
  | "pending"
  | "dispatched"
  | "attention"
  | "error"
  | "done"
  | "cancelled";

export interface BotActionChipView {
  readonly label: string;
  readonly statusText: string;
  readonly tone: BotActionChipTone;
  /** Whether the chip may navigate to `linkedThreadId` / `linkedEnvironmentId`. */
  readonly clickable: boolean;
}

export const DELEGATE_HOME_DISPATCHED_TEXT =
  "已交由本 Bot 常驻主线程调度 T3 原生子智能体（可在右侧「子智能体」面板查看进度）";
export const DELEGATE_HOME_ATTENTION_FALLBACK = "主线程正在等待确认，请先在 T3 处理确认框";
export const DELEGATE_HOME_ERROR_FALLBACK = "派发到主线程失败";

export function describeBotActionChip(action: BotChatAction): BotActionChipView {
  const titleArg = typeof action.args?.title === "string" ? action.args.title.trim() : "";
  const linkedTitle = typeof action.linkedTitle === "string" ? action.linkedTitle.trim() : "";
  const safeTitle = (linkedTitle || titleArg || "后台任务").replace(/[[\]()]/g, "");
  const note = typeof action.note === "string" ? action.note.trim() : "";
  const status = action.status ?? "pending";

  if (action.name === "delegate_to_home_thread") {
    // Gateway dispatches `delegate_to_home_thread` onto the Bot's OWN resident home thread and
    // marks the action `dispatched` with `linkedThreadId === home thread`. Linking there would
    // bounce the user back to the current thread, so this action is NEVER clickable.
    if (status === "dispatched" || status === "running" || status === "done") {
      return {
        label: safeTitle,
        statusText: DELEGATE_HOME_DISPATCHED_TEXT,
        tone: "dispatched",
        clickable: false,
      };
    }
    if (status === "attention") {
      return {
        label: safeTitle,
        statusText: note || DELEGATE_HOME_ATTENTION_FALLBACK,
        tone: "attention",
        clickable: false,
      };
    }
    if (status === "error") {
      return {
        label: safeTitle,
        statusText: note || DELEGATE_HOME_ERROR_FALLBACK,
        tone: "error",
        clickable: false,
      };
    }
    if (status === "cancelled") {
      return {
        label: safeTitle,
        statusText: note || "已取消派发",
        tone: "cancelled",
        clickable: false,
      };
    }
    return {
      label: safeTitle,
      statusText: "正在交由主线程派发…",
      tone: "pending",
      clickable: false,
    };
  }

  const canOpen = Boolean(action.linkedThreadId && action.linkedEnvironmentId);
  if (status === "error") {
    return { label: safeTitle, statusText: note || "派发失败", tone: "error", clickable: false };
  }
  if (status === "attention") {
    return {
      label: safeTitle,
      statusText: note || "正在等待确认，请先在 T3 处理确认框",
      tone: "attention",
      clickable: canOpen,
    };
  }
  if (status === "dispatched" || status === "running") {
    return { label: safeTitle, statusText: "后台运行中", tone: "dispatched", clickable: canOpen };
  }
  if (status === "done") {
    return { label: safeTitle, statusText: note || "已完成", tone: "done", clickable: canOpen };
  }
  if (status === "cancelled") {
    return { label: safeTitle, statusText: note || "已取消", tone: "cancelled", clickable: false };
  }
  return { label: safeTitle, statusText: "派发中…", tone: "pending", clickable: canOpen };
}

export async function markBotChatRead(
  botKey: string,
  lastReadMessageId?: string,
): Promise<boolean> {
  try {
    const body = lastReadMessageId ? JSON.stringify({ lastReadMessageId }) : undefined;
    const { response } = await fetchWithFallback(`/api/bots/${encodeURIComponent(botKey)}/read`, {
      method: "POST",
      ...(body ? { body, headers: { "Content-Type": "application/json" } } : {}),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function fetchBotsUnreadSummary(): Promise<ReadonlyArray<BotUnreadSummaryEntry> | null> {
  try {
    const { response } = await fetchWithFallback(
      "/api/bots/unread-summary",
      { method: "GET" },
      5000,
    );
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as { bots?: unknown } | null;
    if (!data || !Array.isArray(data.bots)) return null;
    const entries: BotUnreadSummaryEntry[] = [];
    for (const raw of data.bots) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const botKey = typeof rec.botKey === "string" ? rec.botKey.trim() : "";
      if (!botKey) continue;
      const latestMessageId =
        typeof rec.latestMessageId === "string"
          ? rec.latestMessageId
          : rec.latestMessageId === null
            ? null
            : undefined;
      const latestMessageRole =
        typeof rec.latestMessageRole === "string"
          ? rec.latestMessageRole
          : rec.latestMessageRole === null
            ? null
            : undefined;
      const latestMessageAt =
        typeof rec.latestMessageAt === "string"
          ? rec.latestMessageAt
          : rec.latestMessageAt === null
            ? null
            : undefined;
      const lastReadMessageId =
        typeof rec.lastReadMessageId === "string"
          ? rec.lastReadMessageId
          : rec.lastReadMessageId === null
            ? null
            : undefined;
      const lastReadAt =
        typeof rec.lastReadAt === "string"
          ? rec.lastReadAt
          : rec.lastReadAt === null
            ? null
            : undefined;
      const rawUpdatedAt =
        typeof rec.updatedAt === "string"
          ? rec.updatedAt
          : rec.updatedAt === null
            ? null
            : undefined;
      const resolvedLatestMessageAt = latestMessageAt ?? rawUpdatedAt;
      const resolvedUpdatedAt = rawUpdatedAt ?? latestMessageAt;
      entries.push({
        botKey,
        unread: rec.unread === true,
        isStreaming: rec.isStreaming === true || rec.streaming === true,
        ...(latestMessageId !== undefined ? { latestMessageId } : {}),
        ...(latestMessageRole !== undefined ? { latestMessageRole } : {}),
        ...(resolvedLatestMessageAt !== undefined
          ? { latestMessageAt: resolvedLatestMessageAt }
          : {}),
        ...(lastReadMessageId !== undefined ? { lastReadMessageId } : {}),
        ...(lastReadAt !== undefined ? { lastReadAt } : {}),
        ...(resolvedUpdatedAt !== undefined ? { updatedAt: resolvedUpdatedAt } : {}),
      });
    }
    return entries;
  } catch {
    return null;
  }
}

export async function fetchGatewayPreferences(): Promise<GatewayPreferences | null> {
  try {
    const { response } = await fetchWithFallback("/api/preferences", { method: "GET" }, 4500);
    if (!response.ok) return null;
    const raw = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return null;
    const container =
      raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)
        ? (raw.preferences as Record<string, unknown>)
        : raw;
    const botOrder = Array.isArray(container.botOrder)
      ? container.botOrder.filter(
          (item): item is string => typeof item === "string" && item.trim().length > 0,
        )
      : undefined;
    const updatedAt =
      typeof container.updatedAt === "string"
        ? container.updatedAt
        : typeof raw.updatedAt === "string"
          ? raw.updatedAt
          : undefined;
    return {
      ...(botOrder !== undefined ? { botOrder } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export async function saveGatewayPreferences(prefs: GatewayPreferences): Promise<boolean> {
  try {
    const { response } = await fetchWithFallback(
      "/api/preferences",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(prefs),
      },
      4500,
    );
    return response.ok;
  } catch {
    return false;
  }
}

const SSE_EVENTS_READ_IDLE_TIMEOUT_MS = 65_000;
const SSE_VISIBILITY_STALE_MS = 30_000;
const STREAM_BOT_CHAT_IDLE_TIMEOUT_MS = 95_000;

async function readChunkWithIdleTimeout<T>(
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
        reject(new Error(`SSE read idle timeout after ${timeoutMs}ms`));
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

// Shared singleton SSE connection to Gateway /api/events for live cross-Mac & proactive Bot updates
type GatewayEventListener = (event: GatewayBotUpdatedEvent) => void;
const gatewayEventListeners = new Set<GatewayEventListener>();
let sseLoopAbort: AbortController | null = null;
let sseLoopRunning = false;

/**
 * Automated browsers (Playwright/Chromium test runs) report `navigator.webdriver === true`.
 * Opening a real SSE connection to the production Gateway from component tests would leak
 * live events/toasts into the test DOM, so the event loop stays idle there.
 */
export function isAutomatedBrowser(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.webdriver === true;
  } catch {
    return false;
  }
}

function startGatewayEventLoop(): void {
  if (sseLoopRunning || gatewayEventListeners.size === 0) return;
  if (isAutomatedBrowser()) return;
  sseLoopRunning = true;
  const ctrl = new AbortController();
  sseLoopAbort = ctrl;

  let activeAttemptCtrl: AbortController | null = null;
  let wakeSleep: (() => void) | null = null;
  let backoffMs = 1500;
  let immediateReconnect = false;
  let lastByteAtMs = Date.now();
  let wasHidden = typeof document !== "undefined" && document.visibilityState === "hidden";

  const triggerWakeReconnect = () => {
    if (ctrl.signal.aborted) return;
    backoffMs = 1500;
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
      if (resumedFromHidden && Date.now() - lastByteAtMs > SSE_VISIBILITY_STALE_MS) {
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
  ctrl.signal.addEventListener(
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

  void (async () => {
    let hasConnectedOnce = false;
    try {
      while (!ctrl.signal.aborted && gatewayEventListeners.size > 0) {
        immediateReconnect = false;
        const attemptCtrl = new AbortController();
        activeAttemptCtrl = attemptCtrl;
        const onLoopAbort = () => {
          if (!attemptCtrl.signal.aborted) attemptCtrl.abort();
        };
        if (ctrl.signal.aborted) {
          attemptCtrl.abort();
        } else {
          ctrl.signal.addEventListener("abort", onLoopAbort, { once: true });
        }

        try {
          const { response } = await fetchWithFallback(
            "/api/events",
            { method: "GET", signal: attemptCtrl.signal },
            0,
          );
          if (!response.ok || !response.body) {
            throw new Error(`SSE HTTP ${response.status}`);
          }
          backoffMs = 1500;
          lastByteAtMs = Date.now();
          if (hasConnectedOnce) {
            const reconnected: GatewayBotUpdatedEvent = { botKey: "*", kind: "reconnected" };
            for (const fn of gatewayEventListeners) {
              try {
                fn(reconnected);
              } catch {
                /* isolate listener failure */
              }
            }
          }
          hasConnectedOnce = true;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let currentEvent = "message";

          try {
            while (
              !ctrl.signal.aborted &&
              !attemptCtrl.signal.aborted &&
              gatewayEventListeners.size > 0
            ) {
              const { value, done } = await readChunkWithIdleTimeout(
                reader,
                SSE_EVENTS_READ_IDLE_TIMEOUT_MS,
                () => {
                  if (!attemptCtrl.signal.aborted) attemptCtrl.abort();
                  void reader.cancel().catch(() => {});
                },
              );
              if (done) break;
              lastByteAtMs = Date.now();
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
        } finally {
          ctrl.signal.removeEventListener("abort", onLoopAbort);
          if (activeAttemptCtrl === attemptCtrl) {
            activeAttemptCtrl = null;
          }
        }

        if (ctrl.signal.aborted || gatewayEventListeners.size === 0) break;
        if (immediateReconnect) continue;

        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            globalThis.clearTimeout(t);
            ctrl.signal.removeEventListener("abort", finish);
            if (wakeSleep === finish) wakeSleep = null;
            resolve();
          };
          const t = globalThis.setTimeout(finish, backoffMs);
          wakeSleep = finish;
          ctrl.signal.addEventListener("abort", finish, { once: true });
        });
        if (!immediateReconnect) {
          backoffMs = Math.min(10000, Math.round(backoffMs * 1.8));
        }
      }
    } finally {
      cleanupEnvListeners();
      if (sseLoopAbort === ctrl) {
        sseLoopAbort = null;
        sseLoopRunning = false;
      }
      if (gatewayEventListeners.size > 0 && !sseLoopRunning) {
        startGatewayEventLoop();
      }
    }
  })();
}

export function subscribeGatewayEvents(listener: GatewayEventListener): () => void {
  gatewayEventListeners.add(listener);
  startGatewayEventLoop();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    gatewayEventListeners.delete(listener);
    if (gatewayEventListeners.size === 0 && sseLoopAbort) {
      const prev = sseLoopAbort;
      sseLoopAbort = null;
      sseLoopRunning = false;
      if (!prev.signal.aborted) prev.abort();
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
    readonly assistantMessageId?: string;
    readonly text: string;
    readonly images?: ReadonlyArray<BotChatOutgoingImage>;
    readonly contextImages?: ReadonlyArray<BotChatOutgoingImage>;
    readonly model?: string;
    readonly providerInstanceId?: string;
    readonly reasoningEffort?: string;
    readonly botContext: BotChatContextPayload;
    readonly signal?: AbortSignal;
  },
  callbacks: StreamBotChatCallbacks,
): Promise<void> {
  const streamCtrl = new AbortController();
  const onParentAbort = () => {
    if (!streamCtrl.signal.aborted) streamCtrl.abort();
  };
  if (input.signal) {
    if (input.signal.aborted) {
      streamCtrl.abort();
    } else {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  try {
    const { response } = await fetchWithFallback(
      `/api/bots/${encodeURIComponent(input.botKey)}/chat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageId: input.messageId,
          ...(input.assistantMessageId ? { assistantMessageId: input.assistantMessageId } : {}),
          text: input.text,
          ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
          ...(input.contextImages && input.contextImages.length > 0
            ? { contextImages: input.contextImages }
            : {}),
          ...(input.model ? { model: input.model } : {}),
          ...(input.providerInstanceId ? { providerInstanceId: input.providerInstanceId } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          botContext: input.botContext,
        }),
        signal: streamCtrl.signal,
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
        const { value, done } = await readChunkWithIdleTimeout(
          reader,
          STREAM_BOT_CHAT_IDLE_TIMEOUT_MS,
          () => {
            if (!streamCtrl.signal.aborted) streamCtrl.abort();
            void reader.cancel().catch(() => {});
          },
        );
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
  } finally {
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}

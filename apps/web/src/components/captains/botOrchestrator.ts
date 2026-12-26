import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect, useRef } from "react";
import { create } from "zustand";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { toastManager } from "../ui/toast";
import {
  type BotChatAction,
  type BotChatActionPatchEvent,
  type BotChatMessage,
  type BotProactiveReportPayload,
  type BotProactiveReportResult,
  type BotSubagentRecord,
  type BotUnreadSummaryEntry,
  confirmBotWorkerSettled,
  DELEGATE_HOME_ATTENTION_FALLBACK,
  DELEGATE_HOME_DISPATCHED_TEXT,
  DELEGATE_HOME_ERROR_FALLBACK,
  fetchBotsUnreadSummary,
  type GatewayBotUpdatedEvent,
  isAutomatedBrowser,
  postBotProactiveReport,
  subscribeGatewayEvents,
  markBotChatRead,
} from "./botChatClient";
import { captainGroupId, parseCaptainGroupName, previewText, threadKeyOf } from "./captains.logic";

type Thread = EnvironmentThreadShell;

export type NormalizedWorkerStatus =
  | "working"
  | "attention"
  | "failed"
  | "interrupted"
  | "completed"
  | "idle";

export interface WorkerDigest {
  readonly latestAssistantReply: string;
  readonly latestError: string;
  readonly pendingSummary: string;
  readonly recentToolsSummary: string;
  readonly updatedAt: string;
}

const REPORTED_STORAGE_KEY = "w9bots:reported-worker-ids:v1";
const MAX_LOCAL_REPORTED_IDS = 250;
const CATCHUP_WINDOW_MS = 60 * 60 * 1000;
const MAX_DIGEST_CACHE = 120;

const workerDigestCache = new Map<string, WorkerDigest>();
const inFlightLocalReports = new Set<string>();
const lastReportedReadKeyByBot = new Map<string, string>();
const readReportInFlight = new Set<string>();

/** Report the currently visible Bot's read watermark once per message state. */
export async function reportBotChatReadIfNeeded(
  botKey: string,
  latestMessageId?: string,
): Promise<boolean> {
  const store = useBotOrchestratorStore.getState();
  const readKey = latestMessageId?.trim() ?? "";
  const alreadyReported = lastReportedReadKeyByBot.get(botKey) === readKey;
  const hadUnread = store.unreadBotKeys.includes(botKey);
  if (!readKey && !hadUnread && !alreadyReported) return true;
  if (readReportInFlight.has(`${botKey}:${readKey}`)) return true;
  if (alreadyReported && !hadUnread) {
    store.markBotRead(botKey);
    return true;
  }
  lastReportedReadKeyByBot.set(botKey, readKey);
  const inFlightKey = `${botKey}:${readKey}`;
  readReportInFlight.add(inFlightKey);
  const ok = await markBotChatRead(botKey, latestMessageId);
  readReportInFlight.delete(inFlightKey);
  if (ok) {
    store.markBotRead(botKey);
    return true;
  }
  if (!hadUnread) lastReportedReadKeyByBot.delete(botKey);
  return false;
}

function readReportedLocalIds(): string[] {
  try {
    const raw = window.localStorage.getItem(REPORTED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rememberReportedLocalId(reportId: string): void {
  try {
    const list = readReportedLocalIds();
    if (list.includes(reportId)) return;
    list.push(reportId);
    window.localStorage.setItem(
      REPORTED_STORAGE_KEY,
      JSON.stringify(list.slice(-MAX_LOCAL_REPORTED_IDS)),
    );
  } catch {
    // ignore storage quota errors
  }
}

function hasReportedLocally(reportId: string): boolean {
  return inFlightLocalReports.has(reportId) || readReportedLocalIds().includes(reportId);
}

export function normalizeWorkerStatus(thread: Thread): NormalizedWorkerStatus {
  const s = resolveThreadListStatus(thread);
  if (
    s === "working" ||
    s === "preparing" ||
    s === "waiting" ||
    s === "connecting" ||
    s === "reconnecting" ||
    s === "offline"
  ) {
    return "working";
  }
  if (s === "approval" || s === "input" || s === "action" || s === "request") {
    return "attention";
  }
  if (s === "failed" || s === "limited") return "failed";

  const latestRunStatus = thread.latestRun?.status;
  if (
    latestRunStatus === "preparing" ||
    latestRunStatus === "queued" ||
    latestRunStatus === "starting" ||
    latestRunStatus === "running" ||
    latestRunStatus === "waiting"
  ) {
    return "working";
  }
  if (latestRunStatus === "failed") return "failed";
  if (
    latestRunStatus === "interrupted" ||
    latestRunStatus === "cancelled" ||
    latestRunStatus === "rolled_back"
  ) {
    return "interrupted";
  }
  if (latestRunStatus === "completed") return "completed";
  return "idle";
}

export function hasRunningChildSubagents(thread: Thread, allThreads: ReadonlyArray<Thread>): boolean {
  return allThreads.some((child) =>
    child.id !== thread.id &&
    child.archivedAt === null &&
    child.deletedAt === null &&
    child.lineage?.parentThreadId === thread.id &&
    normalizeWorkerStatus(child) === "working",
  );
}

function pendingRequestFallbackLabel(thread: Thread): string {
  if (thread.hasPendingApprovals) return "后台任务正在等待你的审批确认。";
  if (thread.hasPendingUserInput) return "后台任务正在等待你回答补充问题。";
  if (thread.hasActionableProposedPlan) return "后台任务已生成执行方案，等待你确认。";
  if (thread.pendingSubagentRequest) return "后台子代理正在等待你的确认。";
  return "";
}

function readStringField(obj: Record<string, unknown>, keys: ReadonlyArray<string>): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function extractDigestFromProjection(
  thread: Thread,
  projection: OrchestrationV2ThreadProjection,
): WorkerDigest {
  const assistantChunks: string[] = [];
  const pendingChunks: string[] = [];
  const toolSummaries: string[] = [];
  const errorChunks: string[] = [];

  const latestRunId = thread.latestRun?.runId ?? projection.runs.at(-1)?.id ?? null;

  for (const row of projection.visibleTurnItems) {
    const item = row.item as unknown as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "";
    const itemRunId = typeof item.runId === "string" ? item.runId : null;

    if (itemType === "assistant_message") {
      const txt = typeof item.text === "string" ? item.text.trim() : "";
      if (txt) {
        assistantChunks.push(txt);
      }
    } else if (itemType === "approval_request" || itemType === "user_input_request") {
      const status = typeof item.status === "string" ? item.status : "";
      if (status === "pending" || status === "waiting" || status === "running" || !status) {
        const desc = readStringField(item, [
          "prompt",
          "question",
          "description",
          "command",
          "title",
          "reason",
          "detail",
        ]);
        if (desc) pendingChunks.push(desc);
        if (Array.isArray(item.questions)) {
          for (const q of item.questions.slice(0, 3)) {
            if (q && typeof q === "object") {
              const qTxt = readStringField(q as Record<string, unknown>, [
                "question",
                "prompt",
                "header",
                "label",
              ]);
              if (qTxt) pendingChunks.push(qTxt);
            }
          }
        }
      }
    } else if (itemType === "tool_call") {
      if (!latestRunId || !itemRunId || itemRunId === latestRunId) {
        const label = readStringField(item, ["title", "toolName", "name", "command", "summary"]);
        if (label) toolSummaries.push(label.slice(0, 80));
      }
    } else if (itemType === "notification") {
      const level = typeof item.level === "string" ? item.level : "";
      if (level === "error" || level === "warning") {
        const msg = readStringField(item, ["detail", "message", "title"]);
        if (msg) errorChunks.push(msg);
      }
    }
  }

  let latestAssistantReply = assistantChunks.slice(-3).join("\n\n").trim();
  if (latestAssistantReply.length > 6000) {
    latestAssistantReply = latestAssistantReply.slice(-6000);
  }

  const latestError = (thread.runtime?.lastError?.trim() || errorChunks.at(-1) || "").slice(
    0,
    1500,
  );
  const pendingSummary = (
    pendingChunks.slice(-3).join("\n") || pendingRequestFallbackLabel(thread)
  ).slice(0, 1500);
  const recentToolsSummary = toolSummaries.slice(-6).join("；").slice(0, 800);

  return {
    latestAssistantReply,
    latestError,
    pendingSummary,
    recentToolsSummary,
    updatedAt: thread.updatedAt,
  };
}

function buildShellFallbackDigest(thread: Thread): WorkerDigest {
  return {
    latestAssistantReply: "",
    latestError: (thread.runtime?.lastError ?? "").trim().slice(0, 1500),
    pendingSummary: pendingRequestFallbackLabel(thread),
    recentToolsSummary: "",
    updatedAt: thread.updatedAt,
  };
}

function cacheKeyFor(thread: Thread): string {
  return `${threadKeyOf(thread)}::${thread.updatedAt}`;
}

function storeDigest(key: string, digest: WorkerDigest): void {
  if (workerDigestCache.size >= MAX_DIGEST_CACHE) {
    const oldest = workerDigestCache.keys().next().value;
    if (oldest) workerDigestCache.delete(oldest);
  }
  workerDigestCache.set(key, digest);
}

/**
 * Fetches full worker thread output on demand across local or remote Macs by subscribing
 * momentarily to `environmentThreadDetails.stateAtom(ref)` and immediately unsubscribing
 * once live projection data arrives. Falls back gracefully to shell summary on timeout.
 */
export async function fetchWorkerThreadDigest(
  thread: Thread,
  timeoutMs = 4500,
): Promise<WorkerDigest> {
  const key = cacheKeyFor(thread);
  const cached = workerDigestCache.get(key);
  if (cached) return cached;

  const fallback = buildShellFallbackDigest(thread);
  const ref = scopeThreadRef(thread.environmentId, thread.id);
  const atom = environmentThreadDetails.stateAtom(ref);

  return new Promise<WorkerDigest>((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let timer = 0;

    const finish = (digest: WorkerDigest) => {
      if (settled) return;
      settled = true;
      if (timer) window.clearTimeout(timer);
      try {
        unsubscribe?.();
      } catch {
        // ignore
      }
      if (
        digest.latestAssistantReply ||
        digest.latestError ||
        digest.pendingSummary ||
        digest.recentToolsSummary
      ) {
        storeDigest(key, digest);
      }
      resolve(digest);
    };

    timer = window.setTimeout(() => {
      finish(fallback);
    }, timeoutMs);

    try {
      unsubscribe = appAtomRegistry.subscribe(
        atom,
        (state) => {
          if (settled) return;
          if (state.status === "deleted") {
            finish(fallback);
            return;
          }
          if (state.status === "live" && Option.isSome(state.data)) {
            const digest = extractDigestFromProjection(thread, state.data.value);
            finish(digest);
          }
        },
        { immediate: true },
      );
    } catch {
      finish(fallback);
    }
  });
}

/**
 * Zero-latency synchronous reader for a worker's latest output, combining cached full
 * projection digest with shell-level runtime error & approval flags.
 */
export function readWorkerContextSnippet(thread: Thread): string {
  const status = normalizeWorkerStatus(thread);
  const cached = workerDigestCache.get(cacheKeyFor(thread));
  if (cached) {
    if (status === "attention" && cached.pendingSummary) {
      return `[待确认] ${cached.pendingSummary}`;
    }
    if (status === "failed" && cached.latestError) {
      return `[报错] ${cached.latestError}`;
    }
    if (cached.latestAssistantReply) return cached.latestAssistantReply;
    if (cached.recentToolsSummary) return `[执行记录] ${cached.recentToolsSummary}`;
  }

  if (status === "attention") {
    const label = pendingRequestFallbackLabel(thread);
    if (label) return `[待确认] ${label}`;
  }
  if (status === "failed" && thread.runtime?.lastError?.trim()) {
    return `[报错] ${thread.runtime.lastError.trim()}`;
  }
  return "";
}

/**
 * Warms the digest cache for the top recent workers, strictly bounded by `budgetMs`
 * so fast-chat TTFT is never penalized.
 */
export async function prefetchWorkersDigest(
  workers: ReadonlyArray<Thread>,
  budgetMs = 800,
): Promise<void> {
  const targets = workers.slice(0, 5).filter((w) => !workerDigestCache.has(cacheKeyFor(w)));
  if (targets.length === 0) return;

  await Promise.race([
    Promise.allSettled(targets.map((w) => fetchWorkerThreadDigest(w, budgetMs))),
    new Promise<void>((resolve) => window.setTimeout(resolve, budgetMs)),
  ]);
}

export const REMOTE_STREAMING_TTL_MS = 90_000;
const LATEST_PREVIEW_MAX_CHARS = 120;

const sseUnreadTouchedAtByBotKey = new Map<string, number>();
const sseStreamingTouchedAtByBotKey = new Map<string, number>();
const remoteStreamingTtlTimers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();

function omitRecordKey<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): Record<string, T> {
  if (!(key in record)) return { ...record };
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (k !== key) next[k] = v;
  }
  return next;
}

function clearRemoteStreamingTimer(botKey: string): void {
  const timer = remoteStreamingTtlTimers.get(botKey);
  if (timer !== undefined) {
    globalThis.clearTimeout(timer);
    remoteStreamingTtlTimers.delete(botKey);
  }
}

function scheduleRemoteStreamingExpiry(botKey: string, sinceMs: number, nowMs: number): void {
  clearRemoteStreamingTimer(botKey);
  const remainingMs = Math.max(0, REMOTE_STREAMING_TTL_MS - (nowMs - sinceMs));
  const timer = globalThis.setTimeout(() => {
    remoteStreamingTtlTimers.delete(botKey);
    useBotOrchestratorStore.getState().pruneExpiredRemoteStreaming(Date.now());
  }, remainingMs);
  remoteStreamingTtlTimers.set(botKey, timer);
}

/** Extracts a concise single-line preview from a single fast-chat message. */
export function extractBotMessagePreview(message: BotChatMessage | null | undefined): string | null {
  if (!message) return null;
  if (message.meta?.quiet === true) return null;
  const cleaned = previewText(message.content ?? "").slice(0, LATEST_PREVIEW_MAX_CHARS).trim();
  if (cleaned) return cleaned;
  if (message.images && message.images.length > 0) return "[图片]";
  return null;
}

/** Picks the newest non-empty fast-chat message preview for a Bot (for CaptainCard hover). */
export function extractBotLatestPreview(
  messages: ReadonlyArray<BotChatMessage>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = extractBotMessagePreview(messages[i]);
    if (candidate) return candidate;
  }
  return null;
}

interface BotOrchestratorState {
  readonly unreadBotKeys: ReadonlyArray<string>;
  readonly remoteStreamingByBotKey: Readonly<Record<string, boolean>>;
  readonly remoteStreamingSinceByBotKey: Readonly<Record<string, number>>;
  readonly sseTouchedAtByBotKey: Readonly<Record<string, number>>;
  readonly latestPreviewByBotKey: Readonly<Record<string, string>>;
  readonly incomingByBotKey: Readonly<Record<string, ReadonlyArray<BotChatMessage>>>;
  readonly revisionByBotKey: Readonly<Record<string, number>>;
  readonly actionPatchesByBotKey: Readonly<
    Record<string, ReadonlyArray<BotChatActionPatchEvent>>
  >;
  readonly subagentsByBotKey: Readonly<Record<string, ReadonlyArray<BotSubagentRecord>>>;
  readonly markBotUnread: (botKey: string) => void;
  readonly markBotRead: (botKey: string) => void;
  readonly setBotRemoteStreaming: (botKey: string, streaming: boolean) => void;
  readonly pruneExpiredRemoteStreaming: (nowMs?: number) => void;
  readonly syncUnreadSummary: (
    entries: ReadonlyArray<BotUnreadSummaryEntry>,
    activeRouteKey: string | null,
    requestedAtMs?: number,
  ) => void;
  readonly setBotLatestPreview: (botKey: string, preview: string | null) => void;
  readonly pushIncomingMessage: (botKey: string, message: BotChatMessage) => void;
  readonly clearIncomingMessages: (botKey: string) => void;
  readonly bumpBotRevision: (botKey: string) => void;
  readonly applyActionPatch: (botKey: string, patch: BotChatActionPatchEvent) => void;
  readonly clearActionPatches: (botKey: string) => void;
  readonly mergeSubagent: (botKey: string, subagent: BotSubagentRecord) => void;
  readonly setSubagents: (
    botKey: string,
    subagents: ReadonlyArray<BotSubagentRecord>,
  ) => void;
}

export const useBotOrchestratorStore = create<BotOrchestratorState>((set) => ({
  unreadBotKeys: [],
  remoteStreamingByBotKey: {},
  remoteStreamingSinceByBotKey: {},
  sseTouchedAtByBotKey: {},
  latestPreviewByBotKey: {},
  incomingByBotKey: {},
  revisionByBotKey: {},
  actionPatchesByBotKey: {},
  subagentsByBotKey: {},
  markBotUnread: (botKey) =>
    set((state) => {
      if (!botKey) return state;
      const nowMs = Date.now();
      sseUnreadTouchedAtByBotKey.set(botKey, nowMs);
      const nextTouched =
        state.sseTouchedAtByBotKey[botKey] === nowMs
          ? state.sseTouchedAtByBotKey
          : { ...state.sseTouchedAtByBotKey, [botKey]: nowMs };
      const alreadyUnread = state.unreadBotKeys.includes(botKey);
      if (alreadyUnread && nextTouched === state.sseTouchedAtByBotKey) return state;
      return {
        ...(alreadyUnread ? {} : { unreadBotKeys: [...state.unreadBotKeys, botKey] }),
        ...(nextTouched === state.sseTouchedAtByBotKey
          ? {}
          : { sseTouchedAtByBotKey: nextTouched }),
      };
    }),
  markBotRead: (botKey) =>
    set((state) => {
      if (!botKey) return state;
      const nowMs = Date.now();
      sseUnreadTouchedAtByBotKey.set(botKey, nowMs);
      const nextTouched =
        state.sseTouchedAtByBotKey[botKey] === nowMs
          ? state.sseTouchedAtByBotKey
          : { ...state.sseTouchedAtByBotKey, [botKey]: nowMs };
      const hadUnread = state.unreadBotKeys.includes(botKey);
      if (!hadUnread && nextTouched === state.sseTouchedAtByBotKey) return state;
      return {
        ...(hadUnread ? { unreadBotKeys: state.unreadBotKeys.filter((k) => k !== botKey) } : {}),
        ...(nextTouched === state.sseTouchedAtByBotKey
          ? {}
          : { sseTouchedAtByBotKey: nextTouched }),
      };
    }),
  setBotRemoteStreaming: (botKey, streaming) =>
    set((state) => {
      if (!botKey) return state;
      const normalized = Boolean(streaming);
      const nowMs = Date.now();
      sseStreamingTouchedAtByBotKey.set(botKey, nowMs);
      const nextTouched =
        state.sseTouchedAtByBotKey[botKey] === nowMs
          ? state.sseTouchedAtByBotKey
          : { ...state.sseTouchedAtByBotKey, [botKey]: nowMs };

      if (normalized) {
        scheduleRemoteStreamingExpiry(botKey, nowMs, nowMs);
        const streamingUnchanged = state.remoteStreamingByBotKey[botKey] === true;
        const sinceUnchanged = state.remoteStreamingSinceByBotKey[botKey] === nowMs;
        if (streamingUnchanged && sinceUnchanged && nextTouched === state.sseTouchedAtByBotKey) {
          return state;
        }
        return {
          ...(streamingUnchanged
            ? {}
            : {
                remoteStreamingByBotKey: {
                  ...state.remoteStreamingByBotKey,
                  [botKey]: true,
                },
              }),
          ...(sinceUnchanged
            ? {}
            : {
                remoteStreamingSinceByBotKey: {
                  ...state.remoteStreamingSinceByBotKey,
                  [botKey]: nowMs,
                },
              }),
          ...(nextTouched === state.sseTouchedAtByBotKey
            ? {}
            : { sseTouchedAtByBotKey: nextTouched }),
        };
      }

      clearRemoteStreamingTimer(botKey);
      const hadSince = botKey in state.remoteStreamingSinceByBotKey;
      const shouldSetFalse =
        botKey in state.remoteStreamingByBotKey && state.remoteStreamingByBotKey[botKey] !== false;
      if (!shouldSetFalse && !hadSince && nextTouched === state.sseTouchedAtByBotKey) {
        return state;
      }
      return {
        ...(shouldSetFalse
          ? {
              remoteStreamingByBotKey: {
                ...state.remoteStreamingByBotKey,
                [botKey]: false,
              },
            }
          : {}),
        ...(hadSince
          ? {
              remoteStreamingSinceByBotKey: omitRecordKey(
                state.remoteStreamingSinceByBotKey,
                botKey,
              ),
            }
          : {}),
        ...(nextTouched === state.sseTouchedAtByBotKey
          ? {}
          : { sseTouchedAtByBotKey: nextTouched }),
      };
    }),
  pruneExpiredRemoteStreaming: (nowMs = Date.now()) =>
    set((state) => {
      if (!Number.isFinite(nowMs)) return state;
      let expiredAny = false;
      const nextStreaming: Record<string, boolean> = { ...state.remoteStreamingByBotKey };
      const nextSince: Record<string, number> = { ...state.remoteStreamingSinceByBotKey };
      for (const [key, isStreaming] of Object.entries(state.remoteStreamingByBotKey)) {
        if (!isStreaming) continue;
        const since = state.remoteStreamingSinceByBotKey[key];
        if (typeof since === "number" && nowMs - since >= REMOTE_STREAMING_TTL_MS) {
          nextStreaming[key] = false;
          delete nextSince[key];
          clearRemoteStreamingTimer(key);
          expiredAny = true;
        }
      }
      if (!expiredAny) return state;
      return {
        remoteStreamingByBotKey: nextStreaming,
        remoteStreamingSinceByBotKey: nextSince,
      };
    }),
  syncUnreadSummary: (entries, activeRouteKey, requestedAtMs) =>
    set((state) => {
      const nowMs = Date.now();
      const hasCutoff = typeof requestedAtMs === "number" && Number.isFinite(requestedAtMs);
      const isUnreadProtected = (key: string): boolean => {
        if (!hasCutoff) return false;
        const unreadTouched = sseUnreadTouchedAtByBotKey.get(key);
        const streamingTouched = sseStreamingTouchedAtByBotKey.get(key);
        if (unreadTouched !== undefined || streamingTouched !== undefined) {
          return (unreadTouched ?? 0) > requestedAtMs;
        }
        return (state.sseTouchedAtByBotKey[key] ?? 0) > requestedAtMs;
      };
      const isStreamingProtected = (key: string): boolean => {
        if (!hasCutoff) return false;
        const unreadTouched = sseUnreadTouchedAtByBotKey.get(key);
        const streamingTouched = sseStreamingTouchedAtByBotKey.get(key);
        if (unreadTouched !== undefined || streamingTouched !== undefined) {
          return (streamingTouched ?? 0) > requestedAtMs;
        }
        return (state.sseTouchedAtByBotKey[key] ?? 0) > requestedAtMs;
      };

      const nextUnread: string[] = [];
      const seenUnread = new Set<string>();
      const nextRemoteStreaming: Record<string, boolean> = {};
      const nextRemoteStreamingSince: Record<string, number> = {};
      const seenEntryKeys = new Set<string>();

      for (const entry of entries) {
        const key = entry?.botKey?.trim();
        if (!key) continue;
        const firstSight = !seenEntryKeys.has(key);
        seenEntryKeys.add(key);

        if (key !== activeRouteKey && !seenUnread.has(key)) {
          const unreadValue = isUnreadProtected(key)
            ? state.unreadBotKeys.includes(key)
            : entry.unread === true;
          if (unreadValue) {
            seenUnread.add(key);
            nextUnread.push(key);
          }
        }

        if (firstSight) {
          if (isStreamingProtected(key)) {
            if (state.remoteStreamingByBotKey[key] === true) {
              const existingSince = state.remoteStreamingSinceByBotKey[key] ?? nowMs;
              if (nowMs - existingSince < REMOTE_STREAMING_TTL_MS) {
                nextRemoteStreaming[key] = true;
                nextRemoteStreamingSince[key] = existingSince;
              }
            }
          } else if (entry.isStreaming) {
            const existingSince = state.remoteStreamingSinceByBotKey[key];
            const validExisting =
              state.remoteStreamingByBotKey[key] === true &&
              typeof existingSince === "number" &&
              nowMs - existingSince < REMOTE_STREAMING_TTL_MS;
            const since = validExisting ? existingSince : nowMs;
            nextRemoteStreaming[key] = true;
            nextRemoteStreamingSince[key] = since;
            if (!validExisting) {
              scheduleRemoteStreamingExpiry(key, since, nowMs);
            }
          }
        }
      }

      // Preserve protected bots touched by SSE after `requestedAtMs` even if absent from GET snapshot.
      if (hasCutoff) {
        for (const key of state.unreadBotKeys) {
          if (key === activeRouteKey || seenUnread.has(key)) continue;
          if (isUnreadProtected(key)) {
            seenUnread.add(key);
            nextUnread.push(key);
          }
        }
        for (const [key, isStreaming] of Object.entries(state.remoteStreamingByBotKey)) {
          if (!isStreaming || key in nextRemoteStreaming) continue;
          if (isStreamingProtected(key)) {
            const existingSince = state.remoteStreamingSinceByBotKey[key] ?? nowMs;
            if (nowMs - existingSince < REMOTE_STREAMING_TTL_MS) {
              nextRemoteStreaming[key] = true;
              nextRemoteStreamingSince[key] = existingSince;
            }
          }
        }
      }

      // Cancel timers for any bot no longer actively streaming.
      for (const key of [...remoteStreamingTtlTimers.keys()]) {
        if (nextRemoteStreaming[key] !== true) {
          clearRemoteStreamingTimer(key);
        }
      }

      const unreadSame =
        nextUnread.length === state.unreadBotKeys.length &&
        nextUnread.every((k, idx) => state.unreadBotKeys[idx] === k);
      const streamingSame = shallowEqualRecord(
        state.remoteStreamingByBotKey,
        nextRemoteStreaming,
      );
      const sinceSame = shallowEqualRecord(
        state.remoteStreamingSinceByBotKey,
        nextRemoteStreamingSince,
      );
      if (unreadSame && streamingSame && sinceSame) return state;
      return {
        ...(unreadSame ? {} : { unreadBotKeys: nextUnread }),
        ...(streamingSame ? {} : { remoteStreamingByBotKey: nextRemoteStreaming }),
        ...(sinceSame ? {} : { remoteStreamingSinceByBotKey: nextRemoteStreamingSince }),
      };
    }),
  setBotLatestPreview: (botKey, preview) =>
    set((state) => {
      if (!botKey) return state;
      const cleaned =
        typeof preview === "string"
          ? previewText(preview).slice(0, LATEST_PREVIEW_MAX_CHARS).trim()
          : "";
      if (!cleaned) {
        if (!(botKey in state.latestPreviewByBotKey)) return state;
        return {
          latestPreviewByBotKey: omitRecordKey(state.latestPreviewByBotKey, botKey),
        };
      }
      if (state.latestPreviewByBotKey[botKey] === cleaned) return state;
      return {
        latestPreviewByBotKey: {
          ...state.latestPreviewByBotKey,
          [botKey]: cleaned,
        },
      };
    }),
  pushIncomingMessage: (botKey, message) =>
    set((state) => {
      const prev = state.incomingByBotKey[botKey] ?? [];
      const reportId =
        typeof message.meta?.reportId === "string" ? message.meta.reportId : undefined;
      if (
        prev.some(
          (m) =>
            m.id === message.id ||
            (reportId !== undefined && m.meta?.reportId === reportId),
        )
      ) {
        return state;
      }
      const nextPreview = extractBotMessagePreview(message);
      const shouldUpdatePreview =
        nextPreview !== null && state.latestPreviewByBotKey[botKey] !== nextPreview;
      return {
        incomingByBotKey: {
          ...state.incomingByBotKey,
          [botKey]: [...prev.slice(-39), message],
        },
        revisionByBotKey: {
          ...state.revisionByBotKey,
          [botKey]: (state.revisionByBotKey[botKey] ?? 0) + 1,
        },
        ...(shouldUpdatePreview
          ? {
              latestPreviewByBotKey: {
                ...state.latestPreviewByBotKey,
                [botKey]: nextPreview,
              },
            }
          : {}),
      };
    }),
  clearIncomingMessages: (botKey) =>
    set((state) => {
      if (!(botKey in state.incomingByBotKey)) return state;
      const nextIncoming = { ...state.incomingByBotKey };
      delete nextIncoming[botKey];
      return { incomingByBotKey: nextIncoming };
    }),
  bumpBotRevision: (botKey) =>
    set((state) => ({
      revisionByBotKey: {
        ...state.revisionByBotKey,
        [botKey]: (state.revisionByBotKey[botKey] ?? 0) + 1,
      },
    })),
  applyActionPatch: (botKey, patch) =>
    set((state) => {
      if (!botKey || !patch || !patch.messageId || !patch.actionId) return state;
      const prev = state.actionPatchesByBotKey[botKey] ?? [];
      const idx = prev.findIndex(
        (item) => item.messageId === patch.messageId && item.actionId === patch.actionId,
      );
      if (idx >= 0) {
        const existing = prev[idx]!;
        const mergedPatch = mergePartialActionMonotonic(
          existing.patch ?? {},
          patch.patch ?? {},
        );
        if (shallowEqualRecord(existing.patch ?? {}, mergedPatch)) return state;
        const nextList = [
          ...prev.slice(0, idx),
          { messageId: existing.messageId, actionId: existing.actionId, patch: mergedPatch },
          ...prev.slice(idx + 1),
        ];
        return {
          actionPatchesByBotKey: { ...state.actionPatchesByBotKey, [botKey]: nextList },
        };
      }
      const cleanedPatch = cleanPartialAction(patch.patch ?? {});
      const nextList = [
        ...prev.slice(-99),
        { messageId: patch.messageId, actionId: patch.actionId, patch: cleanedPatch },
      ];
      return {
        actionPatchesByBotKey: { ...state.actionPatchesByBotKey, [botKey]: nextList },
      };
    }),
  clearActionPatches: (botKey) =>
    set((state) => {
      if (!botKey || !(botKey in state.actionPatchesByBotKey)) return state;
      const next = { ...state.actionPatchesByBotKey };
      delete next[botKey];
      return { actionPatchesByBotKey: next };
    }),
  mergeSubagent: (botKey, subagent) =>
    set((state) => {
      if (!botKey || !subagent || !subagent.subagentId) return state;
      const prev = state.subagentsByBotKey[botKey] ?? [];
      const merged = mergeSubagentRecords(prev, subagent);
      return {
        subagentsByBotKey: { ...state.subagentsByBotKey, [botKey]: merged },
      };
    }),
  setSubagents: (botKey, subagents) =>
    set((state) => {
      if (!botKey) return state;
      const prev = state.subagentsByBotKey[botKey] ?? [];
      const merged = mergeSubagentRecords(prev, subagents);
      return {
        subagentsByBotKey: { ...state.subagentsByBotKey, [botKey]: merged },
      };
    }),
}));

function buildReportId(worker: Thread, eventKind: "completed" | "attention" | "failed"): string {
  const token =
    eventKind === "attention"
      ? (worker.pendingUserInputAt ?? worker.latestRun?.runId ?? worker.updatedAt)
      : (worker.latestRun?.runId ?? worker.updatedAt);
  return `worker-report:${worker.id}:${token}:${eventKind}`;
}

export interface ProactiveGatewayEventDecision {
  readonly shouldPushMessage: boolean;
  readonly shouldNotify: boolean;
  readonly shouldBumpRevision: boolean;
  readonly shouldMarkUnread: boolean;
}

/**
 * Pure classification of a Gateway `bot_updated` SSE event.
 *
 * Quiet proactive events (`ev.quiet === true`) are persisted server-side as worker digests
 * and must NEVER push a chat bubble, mark the Dock unread, or raise a toast; they only
 * bump the store revision counter for lightweight subscriber observability.
 */
export function classifyProactiveGatewayEvent(
  ev: GatewayBotUpdatedEvent,
  activeRouteKey: string | null,
): ProactiveGatewayEventDecision {
  // Synthetic connection-recovery signal emitted by the SSE loop (botKey: "*").
  // It must never push a chat bubble, mark a Bot unread, or raise a toast; the global
  // orchestrator handles it separately by bumping revisions for every home Bot.
  if (ev.kind === "read") {
    return { shouldPushMessage: false, shouldNotify: false, shouldBumpRevision: false, shouldMarkUnread: false };
  }
  if (ev.kind === "stream-status") {
    return { shouldPushMessage: false, shouldNotify: false, shouldBumpRevision: false, shouldMarkUnread: false };
  }
  if (ev.kind === "reconnected") {
    return { shouldPushMessage: false, shouldNotify: false, shouldBumpRevision: false, shouldMarkUnread: false };
  }
  if (ev.quiet === true) {
    return { shouldPushMessage: false, shouldNotify: false, shouldBumpRevision: true, shouldMarkUnread: false };
  }
  const hasMessage = Boolean(ev.message);
  const shouldNotify = ev.kind === "proactive-report" && ev.botKey !== activeRouteKey;
  const shouldMarkUnread =
    shouldNotify ||
    (ev.kind === "chat" &&
      ev.message?.role === "assistant" &&
      ev.botKey !== activeRouteKey);
  return {
    shouldPushMessage: hasMessage,
    shouldNotify,
    shouldBumpRevision: !hasMessage,
    shouldMarkUnread,
  };
}

/** Bot chat actions that are executed client-side (T3 RPC / Gateway subagent spawn). */
export const EXECUTABLE_BOT_ACTION_NAMES: ReadonlyArray<string> = [
  "dispatch_task",
  "delegate_to_home_thread",
  "message_worker",
  "reply_to_worker",
];

/**
 * Only pending executable actions newer than this window may be re-dispatched after a
 * page refresh / reconnect. Older `pending` history is never auto-replayed.
 */
export const PENDING_ACTION_COMPENSATION_MAX_AGE_MS = 5 * 60 * 1000;

export interface CompensatablePendingAction {
  readonly messageId: string;
  readonly action: BotChatAction;
}

/**
 * Pure filter selecting pending executable actions that are safe to compensate after
 * `reload()` (page refresh / SSE reconnect).
 *
 * Rules:
 * - Only `status === "pending"` actions whose name is in `EXECUTABLE_BOT_ACTION_NAMES`
 *   (skips `dispatched` / `running` / `done` / `error` / `timeout` / `cancelled`, and
 *   non-client actions such as `spawn_subagent`, `remember`, `search_history`, ...).
 * - Only messages created within `maxAgeMs` (default 5 minutes) before `nowMs`; stale
 *   history older than the window is skipped. Messages with an unparseable `createdAt`
 *   are skipped. Timestamps slightly in the future (clock skew) are treated as fresh.
 * - Skips action ids already present in `executedActionIds` and de-duplicates repeated
 *   action ids across messages.
 *
 * Results are ordered chronologically (oldest first) so earlier actions dispatch first.
 */
export function pickCompensatablePendingActions(
  messages: ReadonlyArray<BotChatMessage>,
  executedActionIds: ReadonlySet<string>,
  nowMs: number,
  maxAgeMs: number = PENDING_ACTION_COMPENSATION_MAX_AGE_MS,
): CompensatablePendingAction[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  if (!Number.isFinite(nowMs)) return [];
  const limit = Number.isFinite(maxAgeMs)
    ? Math.max(0, maxAgeMs)
    : PENDING_ACTION_COMPENSATION_MAX_AGE_MS;
  const executable = new Set(EXECUTABLE_BOT_ACTION_NAMES);
  const seenActionIds = new Set<string>();
  const candidates: Array<{
    readonly createdAtMs: number;
    readonly order: number;
    readonly message: BotChatMessage;
  }> = [];

  messages.forEach((message, order) => {
    if (!message || !Array.isArray(message.actions) || message.actions.length === 0) return;
    if (message.interrupted === true) return;
    const createdMs = Date.parse(message.createdAt);
    if (!Number.isFinite(createdMs)) return;
    if (nowMs - createdMs > limit) return;
    candidates.push({ createdAtMs: createdMs, order, message });
  });

  candidates.sort((a, b) => a.createdAtMs - b.createdAtMs || a.order - b.order);

  const picked: CompensatablePendingAction[] = [];
  for (const { message } of candidates) {
    for (const action of message.actions ?? []) {
      if (!action || typeof action.id !== "string" || action.id.length === 0) continue;
      if (action.status !== "pending") continue;
      if (!executable.has(action.name)) continue;
      if (executedActionIds.has(action.id) || seenActionIds.has(action.id)) continue;
      seenActionIds.add(action.id);
      picked.push({ messageId: message.id, action });
    }
  }

  return picked;
}

/**
 * Bumps the revision counter for every active Bloom Bot home thread after the Gateway SSE
 * stream reconnects, so any open Bot chat performs one silent `reload()` to catch up on
 * events missed while disconnected.
 */
export function bumpRevisionsOnGatewayReconnect(
  threads: ReadonlyArray<Thread>,
): ReadonlyArray<string> {
  const store = useBotOrchestratorStore.getState();
  const bumped: string[] = [];
  for (const bot of threads) {
    if (!bot || bot.archivedAt !== null || bot.deletedAt !== null) continue;
    if (bot.group?.id !== captainGroupId(bot.id)) continue;
    const botKey = threadKeyOf(bot);
    store.bumpBotRevision(botKey);
    bumped.push(botKey);
  }
  return bumped;
}

const HIDDEN_ACTION_NAMES = new Set([
  "remember",
  "search_history",
  "query_shared_data",
  "write_shared_data",
]);

const ACTION_STATUS_RANK: Readonly<Record<string, number>> = {
  pending: 0,
  dispatched: 1,
  // `attention` is non-terminal (the user may still resolve the T3 confirmation prompt):
  // it ranks alongside `dispatched` so either state may replace the other but neither can
  // downgrade a terminal status.
  attention: 1,
  running: 2,
  done: 3,
  error: 3,
  timeout: 3,
  cancelled: 3,
};

export function actionStatusRank(status: string | undefined): number {
  if (!status) return -1;
  return ACTION_STATUS_RANK[status] ?? -1;
}

export function isTerminalActionStatus(status: string | undefined): boolean {
  return actionStatusRank(status) >= 3;
}

const TERMINAL_SUBAGENT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "timeout",
  "cancelled",
  // Legacy/historical spellings emitted by older Gateway versions or persisted records.
  "done",
  "error",
]);

export function isTerminalSubagentStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_SUBAGENT_STATUSES.has(status);
}

function subagentStatusRank(status: string | undefined): number {
  if (isTerminalSubagentStatus(status)) return 2;
  if (status === "running") return 1;
  if (status === "starting") return 0;
  return -1;
}

function cleanPartialAction(patch: Partial<BotChatAction>): Partial<BotChatAction> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned as Partial<BotChatAction>;
}

function shallowEqualRecord(a: object, b: object): boolean {
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (aRecord[key] !== bRecord[key]) return false;
  }
  return true;
}

function mergePartialActionMonotonic(
  base: Partial<BotChatAction>,
  patch: Partial<BotChatAction>,
): Partial<BotChatAction> {
  const baseRecord: Record<string, unknown> = { ...base };
  const patchRecord: Record<string, unknown> = { ...cleanPartialAction(patch) };
  const keepBaseStatus =
    patch.status === undefined ||
    actionStatusRank(patch.status) < actionStatusRank(base.status);
  const nextStatus = keepBaseStatus ? base.status : patch.status;
  delete baseRecord.status;
  delete patchRecord.status;
  return {
    ...(baseRecord as unknown as Partial<BotChatAction>),
    ...(patchRecord as unknown as Partial<BotChatAction>),
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
  };
}

/**
 * Monotonically merges an action patch into an existing action.
 *
 * Terminal states (`done` / `error` / `timeout` / `cancelled`) can never be downgraded by a
 * late, out-of-order `pending` / `dispatched` / `running` update, while non-status metadata
 * (notes, linked thread ids, subagent info, duration) is still merged.
 */
export function mergeActionPatchMonotonic(
  base: BotChatAction,
  patch: Partial<BotChatAction>,
): BotChatAction {
  const cleaned = cleanPartialAction(patch);
  const nextStatus =
    patch.status !== undefined && actionStatusRank(patch.status) >= actionStatusRank(base.status)
      ? patch.status
      : base.status;
  const merged: BotChatAction = {
    ...base,
    ...cleaned,
    ...(nextStatus !== undefined ? { status: nextStatus } : {}),
  };
  return merged;
}

export function mergeBotActionPatches(
  actions: ReadonlyArray<BotChatAction>,
  patches: ReadonlyArray<BotChatActionPatchEvent> | undefined,
  messageId?: string,
): BotChatAction[] {
  if (!patches || patches.length === 0) return [...actions];
  const relevant = patches.filter(
    (patch) =>
      Boolean(patch) &&
      typeof patch.actionId === "string" &&
      patch.actionId.length > 0 &&
      (messageId === undefined || patch.messageId === messageId),
  );
  if (relevant.length === 0) return [...actions];
  let changed = false;
  const merged = actions.map((action) => {
    let current = action;
    for (const patch of relevant) {
      if (patch.actionId !== action.id) continue;
      const next = mergeActionPatchMonotonic(current, patch.patch ?? {});
      if (!shallowEqualRecord(current, next)) {
        current = next;
        changed = true;
      }
    }
    return current;
  });
  return changed ? merged : [...actions];
}

/**
 * Reconciles locally projected actions with the authoritative `done.message.actions` returned
 * by Gateway, then applies any live SSE action patches without ever regressing a terminal state.
 */
export function mergeBotMessageActionsOnDone(
  existingActions: ReadonlyArray<BotChatAction> | undefined,
  doneActions: ReadonlyArray<BotChatAction> | undefined,
  patches: ReadonlyArray<BotChatActionPatchEvent> = [],
): BotChatAction[] {
  const existing = existingActions ?? [];
  const done = doneActions ?? [];
  const existingById = new Map(existing.map((action) => [action.id, action]));
  const seen = new Set<string>();
  const merged: BotChatAction[] = [];

  for (const action of done) {
    if (!action?.id || seen.has(action.id)) continue;
    seen.add(action.id);
    const prev = existingById.get(action.id);
    merged.push(prev ? mergeActionPatchMonotonic(prev, action) : action);
  }
  for (const action of existing) {
    if (!action?.id || seen.has(action.id)) continue;
    seen.add(action.id);
    merged.push(action);
  }
  return mergeBotActionPatches(merged, patches);
}

function cleanSubagentRecord(record: BotSubagentRecord): BotSubagentRecord {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned as unknown as BotSubagentRecord;
}

function mergeSubagentPair(
  existing: BotSubagentRecord,
  incoming: BotSubagentRecord,
): BotSubagentRecord {
  const existingRank = subagentStatusRank(existing.status);
  const incomingRank = subagentStatusRank(incoming.status);
  const existingTime = existing.updatedAt || existing.startedAt || "";
  const incomingTime = incoming.updatedAt || incoming.startedAt || "";
  const incomingWins =
    incomingRank > existingRank || (incomingRank === existingRank && incomingTime >= existingTime);
  const cleanedIncoming = cleanSubagentRecord(incoming);
  if (incomingWins) {
    return { ...existing, ...cleanedIncoming };
  }
  // Stale incoming (e.g. late `starting` / `running` after a terminal state) must never
  // overwrite status or newer fields; only backfill fields the existing record lacks.
  const filled: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(cleanedIncoming)) {
    if (value !== undefined && (filled[key] === undefined || filled[key] === null)) {
      filled[key] = value;
    }
  }
  return filled as unknown as BotSubagentRecord;
}

export function mergeSubagentRecords(
  current: ReadonlyArray<BotSubagentRecord>,
  incoming?: BotSubagentRecord | ReadonlyArray<BotSubagentRecord> | null,
): ReadonlyArray<BotSubagentRecord> {
  const list: ReadonlyArray<BotSubagentRecord> = Array.isArray(incoming)
    ? incoming
    : incoming
      ? [incoming as BotSubagentRecord]
      : [];
  if (list.length === 0) return [...current];
  const byId = new Map<string, BotSubagentRecord>();
  for (const item of current) {
    if (item?.subagentId) byId.set(item.subagentId, item);
  }
  for (const item of list) {
    if (!item?.subagentId) continue;
    const existing = byId.get(item.subagentId);
    byId.set(item.subagentId, existing ? mergeSubagentPair(existing, item) : item);
  }
  return [...byId.values()].toSorted((a, b) => {
    const bTime = b.updatedAt || b.startedAt || "";
    const aTime = a.updatedAt || a.startedAt || "";
    return bTime.localeCompare(aTime);
  });
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    const rounded = Math.round(totalSec * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded.toFixed(0)}s` : `${rounded.toFixed(1)}s`;
  }
  const wholeSec = Math.round(totalSec);
  const mins = Math.floor(wholeSec / 60);
  const secs = wholeSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function buildNativeThreadLink(
  envId: string | undefined,
  threadId: string | undefined,
): string | null {
  if (!envId || !threadId) return null;
  return `t3-thread://v2/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`;
}

function formatSpawnSubagentActionLine(action: BotChatAction): string {
  const rawTitle =
    action.linkedTitle ||
    (typeof action.args.title === "string" && action.args.title.trim()) ||
    "后台子任务";
  const safeTitle = rawTitle.replace(/[[\]()]/g, "");
  const status = action.status ?? "pending";
  const metaParts = [action.targetMachine, action.projectName, action.agent, action.model].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  const metaSuffix = metaParts.length > 0 ? `（${metaParts.join(" · ")}）` : "";
  const duration = formatDurationMs(action.durationMs);
  const durationSuffix = duration ? `（用时 ${duration}）` : "";
  const note = typeof action.note === "string" ? action.note.trim() : "";

  if (status === "dispatched") {
    return `> 🚀 后台子代理已启动：**${safeTitle}**${metaSuffix}（完成后会自动回传结果）`;
  }
  if (status === "running") {
    return `> 🏃 后台子代理运行中：**${safeTitle}**${metaSuffix}${durationSuffix}…`;
  }
  if (status === "done") {
    return `> ✅ 后台子代理已完成：**${safeTitle}**${metaSuffix}${durationSuffix}`;
  }
  if (status === "timeout") {
    return `> ⏱️ 后台子代理已超时：**${safeTitle}**${durationSuffix}${note ? `：${note}` : ""}`;
  }
  if (status === "cancelled") {
    return `> 🚫 后台子代理已取消：**${safeTitle}**`;
  }
  if (status === "error") {
    return `> ⚠️ 后台子代理启动失败：${note || safeTitle}`;
  }
  return `> ⏳ 正在准备后台子代理：**${safeTitle}**${metaSuffix}…`;
}

export function formatBotMessageMarkdown(msg: BotChatMessage): string {
  if (msg.role === "event") {
    const status = typeof msg.meta?.status === "string" ? msg.meta.status : "";
    const prefix =
      status === "failed"
        ? "⚠️ "
        : status === "timeout"
          ? "⏱️ "
          : status === "cancelled"
            ? "🚫 "
            : "✅ ";
    const href = buildNativeThreadLink(
      typeof msg.meta?.environmentId === "string" ? msg.meta.environmentId : undefined,
      typeof msg.meta?.threadId === "string" ? msg.meta.threadId : undefined,
    );
    return href ? `> ${prefix}[${msg.content} →](${href})` : `> ${prefix}${msg.content}`;
  }

  let text = msg.content;
  const visibleActions = (msg.actions ?? []).filter((a) => !HIDDEN_ACTION_NAMES.has(a.name));
  if (visibleActions.length > 0) {
    const lines = visibleActions.map((action) => {
      if (action.name === "spawn_subagent") {
        return formatSpawnSubagentActionLine(action);
      }
      const rawTitle =
        action.linkedTitle ||
        (typeof action.args.title === "string" && action.args.title.trim()) ||
        "后台任务";
      const safeTitle = rawTitle.replace(/[[\]()]/g, "");
      if (action.name === "delegate_to_home_thread") {
        // Gateway-owned action: NEVER emit a t3-thread:// link here. `linkedThreadId` points
        // at this Bot's own resident home thread, so a link would only jump back to itself.
        const note = typeof action.note === "string" ? action.note.trim() : "";
        if (
          action.status === "dispatched" ||
          action.status === "running" ||
          action.status === "done"
        ) {
          return `> ✅ ${DELEGATE_HOME_DISPATCHED_TEXT}`;
        }
        if (action.status === "attention") {
          return `> ⚠️ ${note || DELEGATE_HOME_ATTENTION_FALLBACK}`;
        }
        if (action.status === "error") {
          return `> ❌ ${note || DELEGATE_HOME_ERROR_FALLBACK}`;
        }
        if (action.status === "cancelled") {
          return `> 🚫 ${note || "已取消派发"}`;
        }
        return `> ⏳ 正在交由本 Bot 常驻主线程派发：**${safeTitle}**…`;
      }
      if (action.name === "reply_to_worker") {
        if (action.status === "dispatched") {
          const href = buildNativeThreadLink(action.linkedEnvironmentId, action.linkedThreadId);
          if (href) {
            return `> 💬 已转达回复给后台任务：[${safeTitle} →](${href})（继续执行中）`;
          }
          return `> 💬 已转达回复给后台任务：**${safeTitle}**（继续执行中）`;
        }
        if (action.status === "error") {
          return `> ⚠️ 转达回复失败：${action.note || safeTitle}`;
        }
        return `> ⏳ 正在转达回复给后台任务：**${safeTitle}**…`;
      }
      if (action.status === "dispatched") {
        const href = buildNativeThreadLink(action.linkedEnvironmentId, action.linkedThreadId);
        if (href) {
          return `> ⚡ 后台执行中：[${safeTitle} →](${href})（完成后会自动回传结果）`;
        }
        return `> ⚡ 后台执行中：**${safeTitle}**（完成后会自动回传结果）`;
      }
      if (action.status === "error") {
        return `> ⚠️ 后台任务派发失败：${action.note || safeTitle}`;
      }
      return `> ⏳ 正在派发后台任务：**${safeTitle}**…`;
    });
    const suffix = lines.join("\n");
    text = text.trim() ? `${text}\n\n${suffix}` : suffix;
  }
  return text;
}

export interface AvailableProjectSource {
  readonly title?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly environmentId?: string | null | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly isScratch?: boolean | null | undefined;
}

export interface EnvironmentLabelSource {
  readonly environmentId: string;
  readonly label?: string | null | undefined;
}

export interface AvailableProjectPayload {
  readonly title: string;
  readonly workspaceRoot: string;
  readonly environmentId: string;
  readonly machine: string;
}

const MAX_AVAILABLE_PROJECTS = 40;

export function buildAvailableProjectsPayload(
  projects: ReadonlyArray<AvailableProjectSource>,
  environments: ReadonlyArray<EnvironmentLabelSource>,
  maxCount = MAX_AVAILABLE_PROJECTS,
): AvailableProjectPayload[] {
  const machineByEnvId = new Map<string, string>();
  for (const env of environments) {
    if (!env?.environmentId) continue;
    const label = typeof env.label === "string" ? env.label.trim() : "";
    if (label) machineByEnvId.set(env.environmentId, label);
  }
  const limit = Math.max(0, Math.floor(Number.isFinite(maxCount) ? maxCount : MAX_AVAILABLE_PROJECTS));
  const out: AvailableProjectPayload[] = [];
  const seen = new Set<string>();
  for (const project of projects) {
    if (out.length >= limit) break;
    if (!project) continue;
    if (project.archivedAt !== undefined && project.archivedAt !== null) continue;
    if (project.isScratch === true) continue;
    const workspaceRoot =
      typeof project.workspaceRoot === "string" ? project.workspaceRoot.trim() : "";
    if (!workspaceRoot) continue;
    const environmentId =
      typeof project.environmentId === "string" ? project.environmentId.trim() : "";
    if (!environmentId) continue;
    const title =
      typeof project.title === "string" && project.title.trim() ? project.title.trim() : workspaceRoot;
    const dedupeKey = `${environmentId}::${workspaceRoot}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      title,
      workspaceRoot,
      environmentId,
      machine: machineByEnvId.get(environmentId) ?? environmentId,
    });
  }
  return out;
}

/**
 * Applies a Gateway SSE event's payload (`message`, `actionPatch`, `subagent`) into the shared
 * orchestrator store. Quiet events never push chat bubbles.
 */
export function ingestGatewayEventIntoStore(event: GatewayBotUpdatedEvent): void {
  if (!event || typeof event.botKey !== "string" || !event.botKey) return;
  const store = useBotOrchestratorStore.getState();
  // Cross-Mac read-marker sync: another Mac read a Bot chat. Clear that Bot's unread badge
  // silently — never push a bubble, never bump revision (no history reload).
  if (event.kind === "read") {
    store.markBotRead(event.botKey);
    return;
  }
  if (event.kind === "stream-status") {
    store.setBotRemoteStreaming(event.botKey, event.streaming === true);
    return;
  }
  if (event.quiet !== true && event.message) {
    store.pushIncomingMessage(event.botKey, event.message);
  }
  if (event.actionPatch && event.actionPatch.messageId && event.actionPatch.actionId) {
    store.applyActionPatch(event.botKey, event.actionPatch);
  }
  if (event.subagent && event.subagent.subagentId) {
    store.mergeSubagent(event.botKey, event.subagent);
  }
}

/**
 * Applies a Gateway `/api/events` `bot_updated` frame to the shared orchestrator store and
 * raises a clickable toast ONLY for off-screen proactive reports. Pure store/DOM-free apart
 * from `toastManager.add`, so unit tests can spy on toasts and assert that `kind: "read"`
 * clears the unread badge without creating any toast or revision bump.
 */
export function applyGatewayEventToOrchestrator(
  ev: GatewayBotUpdatedEvent,
  ctx: {
    readonly activeRouteKey: string | null;
    readonly threads: ReadonlyArray<Thread>;
    readonly onOpen: (ref: ScopedThreadRef) => void;
  },
): void {
  const store = useBotOrchestratorStore.getState();
  if (ev.kind === "reconnected") {
    bumpRevisionsOnGatewayReconnect(ctx.threads);
    return;
  }
  if (ev.kind === "read") {
    if (ev.botKey) store.markBotRead(ev.botKey);
    return;
  }
  if (ev.kind === "stream-status") {
    if (ev.botKey) store.setBotRemoteStreaming(ev.botKey, ev.streaming === true);
    return;
  }
  const decision = classifyProactiveGatewayEvent(ev, ctx.activeRouteKey);
  if (decision.shouldPushMessage && ev.message) {
    store.pushIncomingMessage(ev.botKey, ev.message);
  }
  if (decision.shouldBumpRevision) {
    store.bumpBotRevision(ev.botKey);
  }

  if (decision.shouldMarkUnread) {
    store.markBotUnread(ev.botKey);
  }

  if (!decision.shouldNotify) return;
  const botThread = ctx.threads.find((t) => threadKeyOf(t) === ev.botKey);
  const botName = botThread?.title ?? "Bot";
  const workerTitle = ev.workerTitle ? `「${ev.workerTitle}」` : "后台任务";
  const isSubagent = ev.source === "subagent";
  const subject = isSubagent ? `子代理${workerTitle}` : workerTitle;
  const title =
    ev.eventKind === "attention"
      ? `${botName} 需要你确认${subject}`
      : ev.eventKind === "failed"
        ? `${botName} 的${subject}出错了`
        : ev.eventKind === "interrupted"
          ? `${botName} 的${subject}已中断`
          : ev.eventKind === "timeout"
            ? `${botName} 的${subject}超时了`
            : ev.eventKind === "cancelled"
              ? `${botName} 的${subject}已取消`
              : isSubagent
                ? `${botName} 的${subject}完成了`
                : `${botName} 汇报了${workerTitle}的结果`;
  const description = ev.message?.content
    ? stripMarkdownLinksForToast(ev.message.content)
    : undefined;
  const toastType =
    ev.eventKind === "failed"
      ? "error"
      : ev.eventKind === "attention" ||
          ev.eventKind === "interrupted" ||
          ev.eventKind === "timeout"
        ? "warning"
        : ev.eventKind === "cancelled"
          ? "info"
          : "success";

  const toastId = toastManager.add({
    type: toastType,
    title,
    ...(description ? { description } : {}),
    ...(botThread
      ? {
          actionProps: {
            children: "去看看",
            onClick: () => {
              toastManager.close(toastId);
              ctx.onOpen(scopeThreadRef(botThread.environmentId, botThread.id));
            },
          },
        }
      : {}),
  });
}

export interface GatewayEventsSubscriptionBridge {
  readonly acquire: (listener?: (event: GatewayBotUpdatedEvent) => void) => () => void;
  readonly getRefCount: () => number;
  readonly dispose: () => void;
}

/**
 * Reference-counted bridge over Gateway `/api/events` SSE. Multiple consumers share exactly one
 * underlying subscription (which always ingests events into the orchestrator store) and the
 * upstream connection is only released once every consumer has unsubscribed.
 */
export function createGatewayEventsSubscriptionBridge(options?: {
  readonly subscribe?: (listener: (event: GatewayBotUpdatedEvent) => void) => () => void;
  readonly ingest?: (event: GatewayBotUpdatedEvent) => void;
}): GatewayEventsSubscriptionBridge {
  const subscribeFn = options?.subscribe ?? subscribeGatewayEvents;
  const ingestFn = options?.ingest ?? ingestGatewayEventIntoStore;
  let refCount = 0;
  let upstreamUnsubscribe: (() => void) | null = null;
  const listeners = new Set<(event: GatewayBotUpdatedEvent) => void>();

  const handleEvent = (event: GatewayBotUpdatedEvent) => {
    try {
      ingestFn(event);
    } catch {
      // isolate store ingestion failures
    }
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // isolate listener failures
      }
    }
  };

  const acquire = (listener?: (event: GatewayBotUpdatedEvent) => void) => {
    refCount += 1;
    if (listener) listeners.add(listener);
    if (refCount === 1) {
      upstreamUnsubscribe = subscribeFn(handleEvent);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (listener) listeners.delete(listener);
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0) {
        const unsubscribe = upstreamUnsubscribe;
        upstreamUnsubscribe = null;
        try {
          unsubscribe?.();
        } catch {
          // ignore upstream unsubscribe errors
        }
      }
    };
  };

  const dispose = () => {
    refCount = 0;
    listeners.clear();
    const unsubscribe = upstreamUnsubscribe;
    upstreamUnsubscribe = null;
    try {
      unsubscribe?.();
    } catch {
      // ignore upstream unsubscribe errors
    }
  };

  return { acquire, getRefCount: () => refCount, dispose };
}

const sharedGatewayEventsBridge = createGatewayEventsSubscriptionBridge();

export function acquireGatewayEventsSubscription(
  listener?: (event: GatewayBotUpdatedEvent) => void,
): () => void {
  return sharedGatewayEventsBridge.acquire(listener);
}

export interface ClientSettleCommandTarget {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId };
}

export interface ClientSettleCommandResult {
  readonly _tag: "Success" | "Failure";
}

/**
 * Posts a proactive worker report to Gateway and, ONLY when Gateway confirms persistence
 * AND explicitly authorizes client-side fallback auto-settlement (for eligible completed
 * background workers when Gateway lacks server-side T3 MCP credentials), dispatches
 * T3 Code's `thread.settle` command routed to `worker.environmentId`.
 *
 * Fault-isolated: settlement failures log an error and never fail or roll back reporting.
 */
export async function reportAndAutoSettleWorker(input: {
  readonly botKey: string;
  readonly reportId: string;
  readonly eventKind: "completed" | "attention" | "failed";
  readonly worker: Thread;
  readonly digest: WorkerDigest;
  readonly botContext: { readonly name: string; readonly role: string };
  readonly postReport?: (
    botKey: string,
    payload: BotProactiveReportPayload,
  ) => Promise<BotProactiveReportResult | null>;
  readonly settleThread?: (
    target: ClientSettleCommandTarget,
  ) => Promise<ClientSettleCommandResult>;
  readonly confirmSettled?: (
    botKey: string,
    payload: {
      readonly reportId?: string;
      readonly threadId: string;
      readonly environmentId: string;
      readonly runId?: string;
    },
  ) => Promise<boolean>;
  readonly logger?: Pick<Console, "error">;
}): Promise<{
  readonly result: BotProactiveReportResult | null;
  readonly clientSettled: boolean;
}> {
  const postReport = input.postReport ?? postBotProactiveReport;
  const confirmSettled = input.confirmSettled ?? confirmBotWorkerSettled;
  const logger = input.logger ?? console;
  const { botKey, reportId, eventKind, worker, digest, botContext } = input;
  const runId = worker.latestRun?.runId;
  const runStatus = worker.latestRun?.status;

  const result = await postReport(botKey, {
    reportId,
    eventKind,
    worker: {
      threadId: worker.id,
      environmentId: worker.environmentId,
      title: worker.title,
      ...(runId ? { runId } : {}),
      ...(runStatus ? { runStatus } : {}),
      isRunning: normalizeWorkerStatus(worker) === "working",
      hasPendingRequests:
        worker.hasPendingApprovals ||
        worker.hasPendingUserInput ||
        worker.pendingSubagentRequest !== null,
      latestAssistantReply: digest.latestAssistantReply,
      latestError: digest.latestError,
      pendingSummary: digest.pendingSummary,
      recentToolsSummary: digest.recentToolsSummary,
    },
    botContext,
  });

  if (!result?.ok) {
    return { result, clientSettled: false };
  }

  const shouldClientSettle =
    eventKind === "completed" &&
    runStatus === "completed" &&
    result.autoSettle?.settled !== true &&
    result.autoSettle?.clientFallbackAllowed === true &&
    worker.settledOverride !== "settled" &&
    worker.group?.id !== captainGroupId(worker.id) &&
    typeof input.settleThread === "function";

  if (!shouldClientSettle) {
    return { result, clientSettled: false };
  }

  try {
    const settleRes = await input.settleThread!({
      environmentId: worker.environmentId,
      input: { threadId: worker.id },
    });
    if (settleRes._tag === "Success") {
      await confirmSettled(botKey, {
        reportId,
        threadId: worker.id,
        environmentId: worker.environmentId,
        ...(runId ? { runId } : {}),
      }).catch(() => {});
      return { result, clientSettled: true };
    }
    logger.error(
      `[W9Bots Orchestrator] auto-settle RPC failed for ${worker.environmentId}:${worker.id} (reportId=${reportId})`,
    );
  } catch (err) {
    logger.error(
      `[W9Bots Orchestrator] auto-settle threw for ${worker.environmentId}:${worker.id} (reportId=${reportId}):`,
      err,
    );
  }
  return { result, clientSettled: false };
}

function stripMarkdownLinksForToast(text: string): string {
  return previewText(text.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")).slice(0, 120);
}

/**
 * Global always-on Bot orchestrator mounted ONCE in BloomBotDock (which persists in the
 * sidebar regardless of which thread or Bot the user is currently viewing).
 *
 * Responsibilities:
 * 1. Watches ALL Bloom Bots' background worker threads across every connected Mac.
 * 2. On completion / failure / pending approval, fetches the worker's real final output
 *    on demand and POSTs to Gateway `/proactive-report` (deduplicated across all 3 Macs).
 * 3. Subscribes to Gateway `/api/events` SSE so proactive Bot replies appear live in open
 *    ChatViews without reload, and raises unread Dock badges + clickable toasts for off-screen Bots.
 */
export function useGlobalBotOrchestrator(params: {
  readonly threads: ReadonlyArray<Thread>;
  readonly routeThreadKey: string | null;
  readonly onOpen: (ref: ScopedThreadRef) => void;
}): void {
  const { threads, routeThreadKey, onOpen } = params;
  const routeKeyRef = useRef<string | null>(routeThreadKey);
  routeKeyRef.current = routeThreadKey;

  const threadsRef = useRef<ReadonlyArray<Thread>>(threads);
  threadsRef.current = threads;

  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  const initializedRef = useRef(false);
  const prevWorkerStatusRef = useRef<Map<string, NormalizedWorkerStatus>>(new Map());
  const settleThread = useOrchestrationCommand(threadEnvironment.settle, { reportFailure: false });
  const settleThreadRef = useRef(settleThread);
  settleThreadRef.current = settleThread;

  // Clear unread indicator whenever user navigates to a Bot
  useEffect(() => {
    if (!routeThreadKey) return;
    const latest = useBotOrchestratorStore.getState().incomingByBotKey[routeThreadKey]?.at(-1)?.id;
    void reportBotChatReadIfNeeded(routeThreadKey, latest);
  }, [routeThreadKey]);

  useEffect(() => {
    const reportVisibleBot = () => {
      if (!routeKeyRef.current) return;
      const latest = useBotOrchestratorStore.getState().incomingByBotKey[routeKeyRef.current]?.at(-1)?.id;
      void reportBotChatReadIfNeeded(routeKeyRef.current, latest);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") reportVisibleBot();
    };
    window.addEventListener("focus", reportVisibleBot);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", reportVisibleBot);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Subscribe to global Gateway SSE push bus FIRST (so no SSE frame is missed before snapshot)
  // and then hydrate off-screen unread badges + cross-Mac streaming state with race protection.
  useEffect(() => {
    let disposed = false;
    const syncSummary = () => {
      if (disposed || isAutomatedBrowser()) return;
      const requestedAtMs = Date.now();
      void fetchBotsUnreadSummary()
        .then((entries) => {
          if (disposed || !entries) return;
          useBotOrchestratorStore
            .getState()
            .syncUnreadSummary(entries, routeKeyRef.current, requestedAtMs);
        })
        .catch(() => {});
    };

    const handleEvent = (ev: GatewayBotUpdatedEvent) => {
      applyGatewayEventToOrchestrator(ev, {
        activeRouteKey: routeKeyRef.current,
        threads: threadsRef.current,
        onOpen: (ref) => onOpenRef.current(ref),
      });
      if (ev.kind === "reconnected") {
        syncSummary();
      }
    };

    const release = acquireGatewayEventsSubscription(handleEvent);
    syncSummary();
    return () => {
      disposed = true;
      release();
    };
  }, []);

  // Watch all Bots' worker transitions across all environments
  useEffect(() => {
    const botByGroupId = new Map<string, Thread>();
    for (const t of threads) {
      if (t.archivedAt === null && t.deletedAt === null && t.group?.id === captainGroupId(t.id)) {
        botByGroupId.set(t.group.id, t);
      }
    }
    if (botByGroupId.size === 0) return;

    const triggerReport = async (
      bot: Thread,
      worker: Thread,
      eventKind: "completed" | "attention" | "failed",
    ) => {
      const reportId = buildReportId(worker, eventKind);
      if (hasReportedLocally(reportId)) return;
      inFlightLocalReports.add(reportId);
      const botKey = threadKeyOf(bot);
      const role = bot.group ? parseCaptainGroupName(bot.group.name).role : "";

      try {
        // Brief settle beat on completion so live projection catches the final assistant message
        if (eventKind === "completed") {
          await new Promise<void>((r) => window.setTimeout(r, 260));
        }
        const digest = await fetchWorkerThreadDigest(worker, 4500);
        const { result } = await reportAndAutoSettleWorker({
          botKey,
          reportId,
          eventKind,
          worker,
          digest,
          botContext: {
            name: bot.title,
            role: role || "个人助手",
          },
          settleThread: settleThreadRef.current,
        });
        if (result?.ok) {
          rememberReportedLocalId(reportId);
          if (result.message && !result.deduplicated && !result.quiet) {
            useBotOrchestratorStore.getState().pushIncomingMessage(botKey, result.message);
          }
        }
      } finally {
        inFlightLocalReports.delete(reportId);
      }
    };

    const prevMap = prevWorkerStatusRef.current;
    const nextMap = new Map<string, NormalizedWorkerStatus>();
    const isInitial = !initializedRef.current;
    const nowMs = Date.now();

    for (const candidate of threads) {
      if (candidate.archivedAt !== null || candidate.deletedAt !== null) continue;
      const gid = candidate.group?.id;
      if (!gid) continue;
      const ownerBot = botByGroupId.get(gid);
      if (!ownerBot || ownerBot.id === candidate.id) continue;

      const wKey = threadKeyOf(candidate);
      const currStatus =
        normalizeWorkerStatus(candidate) === "completed" && hasRunningChildSubagents(candidate, threads)
          ? "working"
          : normalizeWorkerStatus(candidate);
      nextMap.set(wKey, currStatus);

      if (isInitial) {
        // Catch up recently finished / attention workers (<= 10 min) missed during app reload
        const updatedMs = Date.parse(candidate.updatedAt);
        const isRecent = Number.isFinite(updatedMs) && nowMs - updatedMs <= CATCHUP_WINDOW_MS;
        if (
          isRecent &&
          candidate.latestRun !== null &&
          (currStatus === "completed" || currStatus === "failed" || currStatus === "attention")
        ) {
          void triggerReport(ownerBot, candidate, currStatus);
        }
        continue;
      }

      const prevStatus = prevMap.get(wKey);
      if (prevStatus === "working" && (currStatus === "completed" || currStatus === "failed")) {
        void triggerReport(ownerBot, candidate, currStatus);
      } else if (prevStatus !== "attention" && currStatus === "attention") {
        void triggerReport(ownerBot, candidate, "attention");
      }
    }

    prevWorkerStatusRef.current = nextMap;
    initializedRef.current = true;
  }, [threads]);
}

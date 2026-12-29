/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ModelSelection,
} from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";

import { newMessageId, newThreadId } from "~/lib/utils";
import type { ComposerImageAttachment } from "../../composerDraftStore";
import type { TimelineEntry } from "../../session-logic";
import {
  useProjects,
  useThreadVisibleTurnItems,
  useVisibleThreadShells,
} from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import type { ChatAttachment, ChatMessage, Thread } from "../../types";
import { toastManager } from "../ui/toast";
import {
  cancelBotChatStream,
  persistBotActionPatchWithRetry,
  type BotChatAction,
  type BotChatActionPatchEvent,
  type BotChatContextPayload,
  type BotChatImage,
  type BotChatMessage,
  type BotChatOutgoingImage,
  type BotSubagentRecord,
  clearBotChatHistory,
  claimBotPendingAction,
  DEFAULT_FAST_BOT_MODELS,
  type FastBotModelOption,
  fetchBotChatState,
  fetchBotSubagents,
  resolveGatewayMediaUrl,
  spawnBotSubagent,
  streamBotChat,
  updateBotChatSettings,
} from "./botChatClient";
import {
  acquireGatewayEventsSubscription,
  buildAvailableProjectsPayload,
  EXECUTABLE_BOT_ACTION_NAMES,
  extractBotLatestPreview,
  extractBotMessagePreview,
  formatBotMessageMarkdown,
  mergeActionPatchMonotonic,
  mergeBotActionPatches,
  mergeBotMessageActionsOnDone,
  mergeSubagentRecords,
  pickCompensatablePendingActions,
  prefetchWorkersDigest,
  reportBotChatReadIfNeeded,
  readWorkerContextSnippet,
  useBotOrchestratorStore,
} from "./botOrchestrator";
import {
  getCachedLiveBrowserContext,
  type LiveOpenBrowserContextResult,
  readLiveOpenBrowserContext,
  warmLiveBrowserContextCache,
} from "./botPreviewContext";
import { lookOf, parseCaptainGroupName, previewText, threadKeyOf } from "./captains.logic";
import { isDisallowedBotModel } from "./defaultModel";
import { LOOK_COLORS } from "./sprites";

const DEFAULT_BOT_MODEL = "gpt-6.2-sol";
const BOT_STATE_SWR_CACHE_LIMIT = 24;
const PREFLIGHT_CONTEXT_BUDGET_MS = 80;

interface BotStateSwrEntry {
  readonly messages: ReadonlyArray<BotChatMessage>;
  readonly memory: ReadonlyArray<string>;
  readonly models: ReadonlyArray<FastBotModelOption>;
  readonly selectedModel: string;
  readonly subagents: ReadonlyArray<BotSubagentRecord>;
  readonly updatedAt: number;
}

/** Module-level LRU SWR cache (up to 24 Bots) for 0ms instant Bot switching without blank flash. */
const botStateSwrCache = new Map<string, BotStateSwrEntry>();

function peekBotStateSwrCache(botKey: string | null): BotStateSwrEntry | null {
  if (!botKey) return null;
  return botStateSwrCache.get(botKey) ?? null;
}

function touchBotStateSwrCache(botKey: string | null): boolean {
  if (!botKey) return false;
  const hit = botStateSwrCache.get(botKey);
  if (!hit) return false;
  botStateSwrCache.delete(botKey);
  botStateSwrCache.set(botKey, hit);
  return true;
}

function writeBotStateSwrCache(
  botKey: string,
  patch: Partial<Omit<BotStateSwrEntry, "updatedAt">>,
): void {
  if (!botKey) return;
  const prev = botStateSwrCache.get(botKey);
  const next: BotStateSwrEntry = {
    messages: patch.messages ?? prev?.messages ?? [],
    memory: patch.memory ?? prev?.memory ?? [],
    models: patch.models ?? prev?.models ?? DEFAULT_FAST_BOT_MODELS,
    selectedModel: patch.selectedModel ?? prev?.selectedModel ?? DEFAULT_BOT_MODEL,
    subagents: patch.subagents ?? prev?.subagents ?? [],
    updatedAt: Date.now(),
  };
  if (botStateSwrCache.has(botKey)) {
    botStateSwrCache.delete(botKey);
  } else if (botStateSwrCache.size >= BOT_STATE_SWR_CACHE_LIMIT) {
    const oldestKey = botStateSwrCache.keys().next().value;
    if (oldestKey !== undefined) botStateSwrCache.delete(oldestKey);
  }
  botStateSwrCache.set(botKey, next);
}

interface FailedBotChatInput {
  readonly text: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly model?: string;
  readonly modelSelection?: ModelSelection;
  readonly reasoningEffort?: string;
}

export interface BotWorkerInfo {
  readonly thread: Thread;
  readonly status: string;
  readonly label: string;
  readonly running: boolean;
}

export interface BotDirectChatController {
  readonly enabled: boolean;
  readonly botKey: string | null;
  readonly accentHex: string;
  readonly gatewayState: "loading" | "online" | "offline";
  readonly gatewayError: string | null;
  readonly models: ReadonlyArray<FastBotModelOption>;
  readonly selectedModel: string;
  readonly setSelectedModel: (modelId: string, providerInstanceId?: string) => void;
  readonly memory: ReadonlyArray<string>;
  readonly addMemoryFact: (fact: string) => Promise<void>;
  readonly removeMemoryFact: (index: number) => Promise<void>;
  readonly clearHistory: () => Promise<void>;
  readonly reload: (options?: { readonly silent?: boolean }) => Promise<void>;
  readonly workers: ReadonlyArray<BotWorkerInfo>;
  readonly runningWorkerCount: number;
  readonly subagents: ReadonlyArray<BotSubagentRecord>;
  readonly runningSubagentCount: number;
  readonly isStreaming: boolean;
  readonly awaitingFirstToken: boolean;
  readonly dispatchingToolName: string | null;
  readonly canRetryLastFailed: boolean;
  readonly retryLastFailed: () => Promise<void>;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly sendFromNativeComposer: (input: {
    readonly text: string;
    readonly images: ReadonlyArray<ComposerImageAttachment>;
    readonly model?: string;
    readonly modelSelection?: ModelSelection;
    readonly reasoningEffort?: string;
  }) => Promise<void>;
  readonly interrupt: () => void;
}

function resolveWorkerStatusInfo(thread: Thread): {
  status: string;
  label: string;
  running: boolean;
} {
  const s = resolveThreadListStatus(thread);
  if (s === "working" || s === "preparing" || s === "waiting") {
    return { status: "working", label: "运行中", running: true };
  }
  if (s === "approval" || s === "input" || s === "action" || s === "request") {
    return { status: "attention", label: "待确认", running: true };
  }
  if (s === "failed") return { status: "failed", label: "失败", running: false };
  return { status: "completed", label: "已完成", running: false };
}

function safeHeavyModel(thread: Thread): ModelSelection {
  if (!isDisallowedBotModel(thread.modelSelection.model)) {
    return thread.modelSelection;
  }
  return { instanceId: thread.modelSelection.instanceId, model: DEFAULT_BOT_MODEL };
}

function cleanWorkerTitle(raw: string, fallback: string): string {
  const stripped = raw
    .split(/[\n。！？!?]/u)[0]!
    .replace(
      /^(?:在当前\s*Bot\s*的工具链中执行[：:]\s*|请帮我|帮我|麻烦帮我|请你|请|后台执行[：:]\s*)/iu,
      "",
    )
    .trim();
  const base = stripped || raw.trim() || fallback;
  return base.slice(0, 28);
}

const WORKER_RETURN_FOOTER =
  "\n\n---\n[回传要求] 完成后请在最后一条回复中用简明中文直接给出最终结论、关键数据/改动路径或阻塞原因；系统会自动将你的结论回传给主 Bot 并推送给用户。";

function appendReturnRequirement(text: string): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("[回传要求]")) return trimmed;
  return `${trimmed}${WORKER_RETURN_FOOTER}`;
}

function mergeActionPatchesIntoMessages(
  messages: ReadonlyArray<BotChatMessage>,
  patches: ReadonlyArray<BotChatActionPatchEvent> | undefined,
): BotChatMessage[] {
  if (!patches || patches.length === 0) return messages as BotChatMessage[];
  let changed = false;
  const next = messages.map((msg) => {
    if (!msg.actions || msg.actions.length === 0) return msg;
    const relevant = patches.filter((patch) => patch.messageId === msg.id);
    if (relevant.length === 0) return msg;
    const mergedActions = mergeBotActionPatches(msg.actions, relevant);
    const same =
      mergedActions.length === msg.actions.length &&
      mergedActions.every((action, idx) => action === msg.actions![idx]);
    if (same) return msg;
    changed = true;
    return { ...msg, actions: mergedActions };
  });
  return changed ? next : (messages as BotChatMessage[]);
}

function mergeIncomingBotMessages(
  current: ReadonlyArray<BotChatMessage>,
  incoming: ReadonlyArray<BotChatMessage>,
): BotChatMessage[] {
  if (incoming.length === 0) return [...current];
  let changed = false;
  const merged = [...current];
  const existingIds = new Set(merged.map((m) => m.id));
  const existingReportIds = new Set(
    merged
      .map((m) => (typeof m.meta?.reportId === "string" ? m.meta.reportId : null))
      .filter((x): x is string => x !== null),
  );

  for (const msg of incoming) {
    const reportId = typeof msg.meta?.reportId === "string" ? msg.meta.reportId : null;
    if (existingIds.has(msg.id)) continue;
    if (reportId && existingReportIds.has(reportId)) continue;
    merged.push(msg);
    existingIds.add(msg.id);
    if (reportId) existingReportIds.add(reportId);
    changed = true;
  }

  if (!changed) return [...current];
  merged.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return merged;
}

function hydrateSwrMessages(
  botKey: string,
  cachedMessages: ReadonlyArray<BotChatMessage>,
): BotChatMessage[] {
  const storeState = useBotOrchestratorStore.getState();
  const queued = storeState.incomingByBotKey[botKey] ?? [];
  const patches = storeState.actionPatchesByBotKey[botKey];
  const merged = mergeIncomingBotMessages(cachedMessages, queued);
  return mergeActionPatchesIntoMessages(merged, patches);
}

function hydrateSwrSubagents(
  botKey: string,
  cachedSubagents: ReadonlyArray<BotSubagentRecord>,
): ReadonlyArray<BotSubagentRecord> {
  const storeSubs = useBotOrchestratorStore.getState().subagentsByBotKey[botKey];
  if (!storeSubs || storeSubs.length === 0) return [...cachedSubagents];
  return mergeSubagentRecords(cachedSubagents, storeSubs);
}

/** Downscales oversized screenshots to max 1600px so paste & vision stay sub-2s. */
async function readComposerImageOptimized(
  image: ComposerImageAttachment,
): Promise<BotChatOutgoingImage | null> {
  const file = image.file;
  if (!file || !file.type.startsWith("image/")) return null;
  const rawDataUrl = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
  if (!rawDataUrl) return null;

  if (file.type === "image/gif" || file.size < 450 * 1024) {
    return {
      dataUrl: rawDataUrl,
      mimeType: file.type,
      name: image.name || file.name || "image.png",
    };
  }

  const optimized = await new Promise<{ dataUrl: string; mimeType: string }>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1600;
      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve({ dataUrl: rawDataUrl, mimeType: file.type });
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      const outMime = file.type === "image/png" && scale === 1 ? "image/png" : "image/jpeg";
      const outUrl =
        outMime === "image/jpeg"
          ? canvas.toDataURL("image/jpeg", 0.88)
          : canvas.toDataURL("image/png");
      resolve(
        outUrl.length < rawDataUrl.length
          ? { dataUrl: outUrl, mimeType: outMime }
          : { dataUrl: rawDataUrl, mimeType: file.type },
      );
    };
    img.onerror = () => resolve({ dataUrl: rawDataUrl, mimeType: file.type });
    img.src = rawDataUrl;
  });

  return {
    dataUrl: optimized.dataUrl,
    mimeType: optimized.mimeType,
    name: image.name || file.name || "screenshot.jpg",
  };
}

function toTimelineAttachments(images: ReadonlyArray<BotChatImage> | undefined): ChatAttachment[] {
  if (!images || images.length === 0) return [];
  return images.map((img, idx) => ({
    type: "image" as const,
    id: (img.id || `bot-img-${idx}`) as ChatAttachmentId,
    name: img.name || img.fileName || "image.png",
    mimeType: img.mimeType || "image/png",
    sizeBytes: 1,
    previewUrl: resolveGatewayMediaUrl(img.url),
  }));
}

/** Direct CLIProxyAPI streaming engine mounted inside T3 Code's native ChatView */
export function useBotDirectChat(params: {
  readonly enabled: boolean;
  readonly thread: Thread | null;
}): BotDirectChatController {
  const { enabled, thread } = params;
  const active = enabled && thread !== null;
  const botKey = active ? threadKeyOf(thread) : null;
  const group = active ? thread.group : null;
  const role = group ? parseCaptainGroupName(group.name).role : "";
  const accentHex = (() => {
    if (!group) return "#7c6bf2";
    const look = lookOf(group);
    if (look.color === "gray") return "#7c6bf2";
    return LOOK_COLORS[look.color] ?? "#7c6bf2";
  })();

  const environments = useEnvironments().environments;
  const projects = useProjects();
  const allShells = useVisibleThreadShells(active);
  const homeRef = active ? scopeThreadRef(thread.environmentId, thread.id) : null;
  const homeTurnItems = useThreadVisibleTurnItems(homeRef);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const incomingMessages = useBotOrchestratorStore((s) =>
    botKey ? s.incomingByBotKey[botKey] : undefined,
  );
  const storeActionPatches = useBotOrchestratorStore((s) =>
    botKey ? s.actionPatchesByBotKey[botKey] : undefined,
  );
  const storeSubagents = useBotOrchestratorStore((s) =>
    botKey ? s.subagentsByBotKey[botKey] : undefined,
  );
  const botRevision = useBotOrchestratorStore((state) =>
    botKey ? (state.revisionByBotKey[botKey] ?? 0) : 0,
  );

  const machineLabel = active
    ? (environments.find((e) => e.environmentId === thread.environmentId)?.label ?? "本机")
    : "本机";

  const project = active
    ? (projects.find(
        (p) => p.id === thread.projectId && p.environmentId === thread.environmentId,
      ) ?? null)
    : null;

  const workers: ReadonlyArray<BotWorkerInfo> =
    !active || !group
      ? []
      : allShells
          .filter(
            (candidate) =>
              candidate.id !== thread.id &&
              candidate.archivedAt === null &&
              candidate.deletedAt === null &&
              candidate.group?.id === group.id,
          )
          .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((w) => ({
            thread: w,
            ...resolveWorkerStatusInfo(w),
          }));

  const runningWorkerCount = workers.filter((w) => w.running).length;

  // Extract original Bot job prompt + recent native T3 conversation turns so the Bot
  // seamlessly remembers prior native chats when continuing via direct CLIProxyAPI.
  const { jobSummary, recentHomeDigest } = (() => {
    if (!active) return { jobSummary: "", recentHomeDigest: "" };
    let firstUser = "";
    const recentTurns: string[] = [];
    for (const entry of homeTurnItems) {
      if (entry.item.type === "user_message" && entry.item.text.trim()) {
        const cleaned = entry.item.text.trim();
        if (!firstUser) {
          firstUser = cleaned.slice(0, 1400);
        }
        recentTurns.push(`用户：${previewText(cleaned).slice(0, 320)}`);
      } else if (entry.item.type === "assistant_message" && entry.item.text.trim()) {
        recentTurns.push(`你：${previewText(entry.item.text).slice(0, 360)}`);
      }
    }
    return {
      jobSummary: firstUser,
      recentHomeDigest: recentTurns.slice(-14).join("\n").slice(-3600),
    };
  })();

  const initialSwr = peekBotStateSwrCache(botKey);
  const [renderedBotKey, setRenderedBotKey] = useState<string | null>(botKey);
  const [messages, setMessages] = useState<BotChatMessage[]>(() =>
    botKey && initialSwr ? hydrateSwrMessages(botKey, initialSwr.messages) : [],
  );
  const [subagents, setSubagentsState] = useState<ReadonlyArray<BotSubagentRecord>>(() =>
    botKey && initialSwr ? hydrateSwrSubagents(botKey, initialSwr.subagents) : [],
  );
  const [memory, setMemory] = useState<string[]>(() => (initialSwr ? [...initialSwr.memory] : []));
  const [models, setModels] = useState<ReadonlyArray<FastBotModelOption>>(() =>
    initialSwr ? initialSwr.models : DEFAULT_FAST_BOT_MODELS,
  );
  const [selectedModel, setSelectedModelState] = useState<string>(() =>
    initialSwr ? initialSwr.selectedModel : DEFAULT_BOT_MODEL,
  );
  const [gatewayState, setGatewayState] = useState<"loading" | "online" | "offline">(() =>
    !botKey || initialSwr ? "online" : "loading",
  );
  const [gatewayError, setGatewayError] = useState<string | null>(null);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [dispatchingToolName, setDispatchingToolName] = useState<string | null>(null);
  const [lastFailedInput, setLastFailedInput] = useState<FailedBotChatInput | null>(null);

  // Synchronous SWR hydration on Bot switch so returning to a previously visited Bot renders
  // in 0ms with zero blank-screen flicker while background silent reload refreshes state.
  if (renderedBotKey !== botKey) {
    setRenderedBotKey(botKey);
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    setLastFailedInput(null);
    setGatewayError(null);
    if (!botKey) {
      setMessages([]);
      setSubagentsState([]);
      setMemory([]);
      setGatewayState("online");
    } else {
      const swrHit = peekBotStateSwrCache(botKey);
      if (swrHit) {
        setMessages(hydrateSwrMessages(botKey, swrHit.messages));
        setSubagentsState(hydrateSwrSubagents(botKey, swrHit.subagents));
        setMemory([...swrHit.memory]);
        setModels(swrHit.models);
        setSelectedModelState(swrHit.selectedModel);
        setGatewayState("online");
      } else {
        setMessages([]);
        setSubagentsState([]);
        setMemory([]);
        setModels(DEFAULT_FAST_BOT_MODELS);
        setSelectedModelState(DEFAULT_BOT_MODEL);
        setGatewayState("loading");
      }
    }
  }

  const abortRef = useRef<AbortController | null>(null);
  const sendGenRef = useRef(0);
  const modelUpdateGenRef = useRef(0);
  const selectedModelRef = useRef<string>(selectedModel);
  const memoryRef = useRef<string[]>(memory);
  const pendingPreflightRef = useRef<{
    readonly sendGen: number;
    readonly userMsgId: string;
    readonly assistantMsgId: string;
  } | null>(null);
  const activeStreamRef = useRef<{
    readonly tempId: string;
    currentId: string;
  } | null>(null);
  const pendingDeltaRef = useRef<{
    readonly botKey: string;
    readonly sendGen: number;
    readonly tempAstId: string;
    targetId: string;
    buffer: string;
    rafId: number | null;
  } | null>(null);
  const lastFailedInputRef = useRef<FailedBotChatInput | null>(null);
  const executedActionIdsRef = useRef<Set<string>>(new Set());
  const activeBotKeyRef = useRef<string | null>(botKey);
  const lastPickedModelSelectionRef = useRef<ModelSelection | null>(null);
  const scheduleExecutableActionRef = useRef<
    ((messageId: string, action: BotChatAction) => void) | null
  >(null);
  const reloadRef = useRef<((options?: { readonly silent?: boolean }) => Promise<void>) | null>(
    null,
  );
  const pendingReloadRef = useRef(false);
  const lastRevisionRef = useRef<{ readonly botKey: string | null; readonly revision: number }>({
    botKey,
    revision: botRevision,
  });

  const cancelPendingDeltaRaf = useStableCallback(() => {
    const pending = pendingDeltaRef.current;
    if (pending && pending.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pending.rafId);
    }
    pendingDeltaRef.current = null;
  });

  const flushPendingDelta = useStableCallback(() => {
    const pending = pendingDeltaRef.current;
    if (!pending) return;
    if (pending.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pending.rafId);
      pending.rafId = null;
    }
    const chunk = pending.buffer;
    pending.buffer = "";
    if (!chunk) return;
    if (pending.sendGen !== sendGenRef.current || activeBotKeyRef.current !== pending.botKey) {
      return;
    }
    const { botKey: targetBotKey, tempAstId: flushTempId, targetId } = pending;
    setMessages((curr) => {
      const next = curr.map((m) =>
        m.id === targetId || m.id === flushTempId
          ? { ...m, id: targetId, content: m.content + chunk }
          : m,
      );
      writeBotStateSwrCache(targetBotKey, { messages: next });
      return next;
    });
  });

  const reload = useStableCallback(async (options?: { readonly silent?: boolean }) => {
    if (!botKey) return;
    const silent = options?.silent === true;
    const reloadSendGen = sendGenRef.current;
    if (!silent) {
      setGatewayState("loading");
      setGatewayError(null);
    }
    try {
      const [{ bot, models: serverModels }, subagentRes] = await Promise.all([
        fetchBotChatState(botKey),
        fetchBotSubagents(botKey).catch(() => ({
          subagents: [] as ReadonlyArray<BotSubagentRecord>,
          activeCount: 0,
        })),
      ]);
      if (activeBotKeyRef.current !== botKey) return;
      // Never overwrite an active stream or newly initiated send with an earlier silent reload.
      if (silent && (abortRef.current !== null || sendGenRef.current !== reloadSendGen)) {
        pendingReloadRef.current = true;
        return;
      }
      const store = useBotOrchestratorStore.getState();
      const queued = store.incomingByBotKey[botKey] ?? [];
      const patches = store.actionPatchesByBotKey[botKey];
      const mergedMessages = mergeActionPatchesIntoMessages(
        mergeIncomingBotMessages(bot.messages, queued),
        patches,
      );
      setMessages(mergedMessages);
      for (const message of bot.messages) {
        for (const action of message.actions ?? []) {
          if (action.status && action.status !== "pending")
            executedActionIdsRef.current.add(action.id);
        }
      }
      const fetchedSubagents = mergeSubagentRecords(
        mergeSubagentRecords([], bot.subagents ?? []),
        subagentRes.subagents,
      );
      store.setSubagents(botKey, fetchedSubagents);
      const nextSubagents =
        useBotOrchestratorStore.getState().subagentsByBotKey[botKey] ?? fetchedSubagents;
      setSubagentsState(nextSubagents);
      const nextMemory = [...bot.memory];
      setMemory(nextMemory);
      setModels(serverModels);
      const nextModel =
        bot.model && !isDisallowedBotModel(bot.model) ? bot.model : DEFAULT_BOT_MODEL;
      selectedModelRef.current = nextModel;
      setSelectedModelState(nextModel);
      setGatewayState("online");
      setGatewayError(null);
      writeBotStateSwrCache(botKey, {
        messages: mergedMessages,
        memory: nextMemory,
        models: serverModels,
        selectedModel: nextModel,
        subagents: nextSubagents,
      });
      store.setBotLatestPreview(botKey, extractBotLatestPreview(mergedMessages));
      void reportBotChatReadIfNeeded(botKey, mergedMessages.at(-1)?.id);

      // Compensate ONLY recent pending executable actions (<= 5 minutes old) that were
      // never attempted in this session. Stale `pending` history from earlier days must
      // never be re-dispatched just because the page reloaded or SSE reconnected.
      const compensatable = pickCompensatablePendingActions(
        bot.messages,
        executedActionIdsRef.current,
        Date.now(),
      );
      const schedule = scheduleExecutableActionRef.current;
      if (schedule) {
        for (const entry of compensatable) {
          schedule(entry.messageId, entry.action);
        }
      }
    } catch (err) {
      if (activeBotKeyRef.current !== botKey) return;
      // Silent background refreshes keep the last known online state instead of flickering offline.
      if (silent) return;
      setGatewayState("offline");
      setGatewayError(
        err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
      );
    }
  });

  const [prevBotKeyForReset, setPrevBotKeyForReset] = useState(botKey);
  if (botKey !== prevBotKeyForReset) {
    setPrevBotKeyForReset(botKey);
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    setLastFailedInput(null);
    if (!botKey) {
      setMessages([]);
      setSubagentsState([]);
      setMemory([]);
      setGatewayState("online");
      setGatewayError(null);
    } else if (!touchBotStateSwrCache(botKey)) {
      setMessages([]);
      setSubagentsState([]);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts in-flight stream/RAF and triggers Gateway reload on bot switch
  useEffect(() => {
    ++sendGenRef.current;
    cancelPendingDeltaRaf();
    pendingPreflightRef.current = null;
    activeStreamRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    pendingReloadRef.current = false;
    // Keep the revision baseline in sync on Bot switch so the revision effect below does not
    // fire a redundant reload on top of the initial load in this effect.
    lastRevisionRef.current = {
      botKey,
      revision: botKey ? (useBotOrchestratorStore.getState().revisionByBotKey[botKey] ?? 0) : 0,
    };
    if (!botKey) {
      return;
    }
    const hasSwrHit = touchBotStateSwrCache(botKey);
    let activeEffect = true;
    queueMicrotask(() => {
      if (!activeEffect) return;
      if (hasSwrHit) {
        void reload({ silent: true });
      } else {
        void reload();
      }
    });
    return () => {
      activeEffect = false;
      ++sendGenRef.current;
      cancelPendingDeltaRaf();
      pendingPreflightRef.current = null;
      activeStreamRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [botKey, cancelPendingDeltaRaf, reload]);

  // Share the singleton Gateway SSE stream while a Bot view is active so live subagent
  // updates, action patches and cross-Mac messages land in the orchestrator store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- acquires singleton Gateway SSE subscription while bot view is active
  useEffect(() => {
    if (!active || !botKey) return;
    return acquireGatewayEventsSubscription();
  }, [active, botKey]);

  // Silently warm the live preview browser context cache when opening/focusing a Bot
  // so sending a message hits cache in 0ms instead of blocking on DOM/screenshot IPC.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- warms live browser preview context cache on focus and visibilitychange
  useEffect(() => {
    if (!active || !homeRef) return;
    const warm = () => {
      void warmLiveBrowserContextCache(homeRef).catch(() => {});
    };
    warm();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        warm();
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", warm);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", warm);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [active, homeRef]);

  // Live zero-flicker merge of proactive worker reports & cross-Mac messages pushed via SSE
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- merges incoming Gateway SSE messages into local transcript and reports read receipt
  useEffect(() => {
    if (!botKey || !incomingMessages || incomingMessages.length === 0) return;
    let activeEffect = true;
    queueMicrotask(() => {
      if (!activeEffect) return;
      setMessages((curr) => {
        const next = mergeIncomingBotMessages(curr, incomingMessages);
        if (next !== curr) {
          writeBotStateSwrCache(botKey, { messages: next });
        }
        return next;
      });
    });
    const latestId = incomingMessages.at(-1)?.id;
    if (
      latestId &&
      activeBotKeyRef.current === botKey &&
      (typeof document === "undefined" || document.visibilityState !== "hidden")
    ) {
      void reportBotChatReadIfNeeded(botKey, latestId);
    }
    return () => {
      activeEffect = false;
    };
  }, [botKey, incomingMessages]);

  // Live monotonic merge of SSE action patches into already-loaded assistant messages
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- merges live Gateway SSE action patches into loaded assistant messages
  useEffect(() => {
    if (!botKey || !storeActionPatches || storeActionPatches.length === 0) return;
    let activeEffect = true;
    queueMicrotask(() => {
      if (!activeEffect) return;
      setMessages((curr) => {
        const next = mergeActionPatchesIntoMessages(curr, storeActionPatches);
        if (next !== curr) {
          writeBotStateSwrCache(botKey, { messages: next });
        }
        return next;
      });
    });
    return () => {
      activeEffect = false;
    };
  }, [botKey, storeActionPatches]);

  // Live monotonic merge of SSE / reload subagent records
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- merges live Gateway SSE subagent records into local state and SWR cache
  useEffect(() => {
    if (!botKey || !storeSubagents || storeSubagents.length === 0) return;
    let activeEffect = true;
    queueMicrotask(() => {
      if (!activeEffect) return;
      setSubagentsState((curr) => {
        const next = mergeSubagentRecords(curr, storeSubagents);
        writeBotStateSwrCache(botKey, { subagents: next });
        return next;
      });
    });
    return () => {
      activeEffect = false;
    };
  }, [botKey, storeSubagents]);

  // Proactively warm recent worker digests in the background when viewing a Bot so
  // status inquiries ("它现在如何？") hit cache in 0ms without blocking send.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prefetches worker thread digests in background when active bot has workers
  useEffect(() => {
    if (!active || workers.length === 0) return;
    void prefetchWorkersDigest(
      workers.slice(0, 5).map((w) => w.thread),
      2500,
    ).catch(() => {});
  }, [active, workers]);

  const setSelectedModel = useStableCallback((modelId: string, providerInstanceId?: string) => {
    if (!botKey || !modelId || isDisallowedBotModel(modelId)) return;
    const targetBotKey = botKey;
    const prevModel = selectedModelRef.current;
    const cleanProvider = providerInstanceId?.trim() || "";
    if (modelId === prevModel && !cleanProvider) return;
    const updateGen = ++modelUpdateGenRef.current;
    selectedModelRef.current = modelId;
    setSelectedModelState(modelId);
    writeBotStateSwrCache(targetBotKey, { selectedModel: modelId });
    void updateBotChatSettings(targetBotKey, {
      model: modelId,
      ...(cleanProvider ? { providerInstanceId: cleanProvider } : {}),
    }).catch((err) => {
      const detail =
        err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线";
      if (activeBotKeyRef.current === targetBotKey && modelUpdateGenRef.current === updateGen) {
        selectedModelRef.current = prevModel;
        setSelectedModelState(prevModel);
      }
      const cached = peekBotStateSwrCache(targetBotKey);
      if (!cached || cached.selectedModel === modelId) {
        writeBotStateSwrCache(targetBotKey, { selectedModel: prevModel });
      }
      toastManager.add({
        type: "error",
        title: "切换模型失败，已恢复原模型",
        description: detail,
      });
    });
  });

  const addMemoryFact = useStableCallback(async (fact: string) => {
    const cleaned = fact.trim();
    if (!botKey || !cleaned) return;
    const targetBotKey = botKey;
    const updated = await updateBotChatSettings(targetBotKey, { addMemory: cleaned });
    const nextMemory = [...updated.memory];
    writeBotStateSwrCache(targetBotKey, { memory: nextMemory });
    if (activeBotKeyRef.current === targetBotKey) {
      setMemory(nextMemory);
    }
  });

  const removeMemoryFact = useStableCallback(async (index: number) => {
    if (!botKey) return;
    const targetBotKey = botKey;
    const prevMemory = memoryRef.current;
    const next = prevMemory.filter((_, i) => i !== index);
    setMemory(next);
    writeBotStateSwrCache(targetBotKey, { memory: next });
    try {
      await updateBotChatSettings(targetBotKey, { memory: next });
    } catch (err) {
      if (activeBotKeyRef.current === targetBotKey) {
        setMemory(prevMemory);
      }
      writeBotStateSwrCache(targetBotKey, { memory: prevMemory });
      toastManager.add({
        type: "error",
        title: "删除记忆失败，已恢复",
        description:
          err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
      });
    }
  });

  const clearHistory = useStableCallback(async () => {
    if (!botKey) return;
    const targetBotKey = botKey;
    ++sendGenRef.current;
    cancelPendingDeltaRaf();
    pendingPreflightRef.current = null;
    activeStreamRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    setLastFailedInput(null);
    await clearBotChatHistory(targetBotKey);
    const store = useBotOrchestratorStore.getState();
    store.clearIncomingMessages(targetBotKey);
    store.clearActionPatches(targetBotKey);
    store.setBotLatestPreview(targetBotKey, null);
    writeBotStateSwrCache(targetBotKey, { messages: [] });
    if (activeBotKeyRef.current === targetBotKey) {
      setMessages([]);
    }
  });

  const interrupt = useStableCallback(() => {
    const preflight = pendingPreflightRef.current;
    const activeStream = activeStreamRef.current;
    if (!preflight) {
      flushPendingDelta();
    }
    ++sendGenRef.current;
    cancelPendingDeltaRaf();
    pendingPreflightRef.current = null;
    activeStreamRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    if (preflight) {
      setMessages((curr) => {
        const next = curr.filter(
          (m) => m.id !== preflight.userMsgId && m.id !== preflight.assistantMsgId,
        );
        if (botKey) writeBotStateSwrCache(botKey, { messages: next });
        return next;
      });
    } else if (activeStream) {
      setMessages((curr) => {
        const next = curr.filter(
          (m) =>
            !(
              (m.id === activeStream.tempId || m.id === activeStream.currentId) &&
              m.role === "assistant" &&
              !m.content.trim() &&
              !m.actions?.length
            ),
        );
        if (botKey) writeBotStateSwrCache(botKey, { messages: next });
        return next;
      });
    }
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    if (botKey && !preflight) {
      void cancelBotChatStream(botKey);
    }
    if (pendingReloadRef.current) {
      pendingReloadRef.current = false;
      void reloadRef.current?.({ silent: true });
    }
  });

  // Execute T3 background worker dispatch actions returned by the direct CLIProxyAPI brain
  const executeBotAction = async (assistantMsgId: string, action: BotChatAction) => {
    if (!botKey || !thread) return;
    const targetBotKey = botKey;
    const isCurrentBot = () => activeBotKeyRef.current === targetBotKey;
    const patchAction = (patch: Partial<BotChatAction>) => {
      const patchEvent: BotChatActionPatchEvent = {
        messageId: assistantMsgId,
        actionId: action.id,
        patch,
      };
      useBotOrchestratorStore.getState().applyActionPatch(targetBotKey, patchEvent);
      if (isCurrentBot()) {
        setMessages((curr) => {
          const next = curr.map((m) =>
            m.id !== assistantMsgId
              ? m
              : {
                  ...m,
                  actions: (m.actions ?? []).map((a) =>
                    a.id === action.id ? mergeActionPatchMonotonic(a, patch) : a,
                  ),
                },
          );
          writeBotStateSwrCache(targetBotKey, { messages: next });
          return next;
        });
      }
      void persistBotActionPatchWithRetry(targetBotKey, {
        messageId: assistantMsgId,
        actionUpdate: { id: action.id, ...patch },
      }).then((ok) => {
        if (!ok) console.warn("[W9Bots] action patch persistence failed", action.id);
      });
    };

    if (action.name === "remember") {
      const fact = typeof action.args.fact === "string" ? action.args.fact.trim() : "";
      if (fact) {
        if (isCurrentBot()) {
          setMemory((curr) => {
            const next = curr.includes(fact) ? curr : [...curr, fact];
            writeBotStateSwrCache(targetBotKey, { memory: next });
            return next;
          });
        } else {
          const cachedMem = peekBotStateSwrCache(targetBotKey)?.memory ?? [];
          if (!cachedMem.includes(fact)) {
            writeBotStateSwrCache(targetBotKey, { memory: [...cachedMem, fact] });
          }
        }
        patchAction({ status: "done", note: fact });
      }
      return;
    }

    // Server-executed internal tools (history lookup, shared data) need no client RPC.
    if (
      action.name === "search_history" ||
      action.name === "query_shared_data" ||
      action.name === "write_shared_data"
    ) {
      return;
    }

    if (action.name === "spawn_subagent") {
      // Gateway-managed subagent: the server already spawned it and streams SSE updates.
      // Never create a T3 thread or spawn a second subagent here.
      if (action.subagentId || (action.status !== undefined && action.status !== "pending")) {
        return;
      }
      const title =
        (typeof action.args.title === "string" && action.args.title.trim()) ||
        (typeof action.args.task === "string" && action.args.task.trim()) ||
        "后台子任务";
      const brief =
        (typeof action.args.brief === "string" && action.args.brief.trim()) ||
        (typeof action.args.task === "string" && action.args.task.trim()) ||
        title;
      const storeSubagentList =
        useBotOrchestratorStore.getState().subagentsByBotKey[targetBotKey] ?? [];
      const spawnContext: BotChatContextPayload = {
        name: thread.title,
        role: role || "个人助手",
        machine: machineLabel,
        projectTitle: project?.isScratch ? "独立工作区" : (project?.title ?? "独立工作区"),
        environmentId: thread.environmentId,
        ...(project?.workspaceRoot ? { projectPath: project.workspaceRoot } : {}),
        availableProjects: buildAvailableProjectsPayload(projects, environments),
        ...(storeSubagentList.length > 0 ? { subagents: storeSubagentList.slice(0, 40) } : {}),
        workers: [],
      };
      const res = await spawnBotSubagent(targetBotKey, {
        title,
        brief,
        ...(typeof action.args.projectName === "string" && action.args.projectName.trim()
          ? { projectName: action.args.projectName.trim() }
          : {}),
        ...(typeof action.args.targetMachine === "string" && action.args.targetMachine.trim()
          ? { targetMachine: action.args.targetMachine.trim() }
          : {}),
        ...(typeof action.args.agent === "string" && action.args.agent.trim()
          ? { agent: action.args.agent.trim() }
          : {}),
        ...(typeof action.args.model === "string" && action.args.model.trim()
          ? { model: action.args.model.trim() }
          : {}),
        ...(action.args.readOnly === true ? { readOnly: true } : {}),
        ...(typeof action.args.timeoutSec === "number" && Number.isFinite(action.args.timeoutSec)
          ? { timeoutSec: action.args.timeoutSec }
          : {}),
        ...(typeof action.args.cwd === "string" && action.args.cwd.trim()
          ? { cwd: action.args.cwd.trim() }
          : {}),
        sourceMessageId: assistantMsgId,
        sourceActionId: action.id,
        botContext: spawnContext,
      });
      if (res.ok) {
        const subagent = res.subagent;
        if (subagent) {
          useBotOrchestratorStore.getState().mergeSubagent(targetBotKey, subagent);
          const mergedSubs = useBotOrchestratorStore.getState().subagentsByBotKey[targetBotKey] ?? [
            subagent,
          ];
          writeBotStateSwrCache(targetBotKey, { subagents: mergedSubs });
          if (isCurrentBot()) {
            setSubagentsState((curr) => mergeSubagentRecords(curr, subagent));
          }
        }
        patchAction({
          status: "dispatched",
          ...(subagent
            ? {
                subagentId: subagent.subagentId,
                agent: subagent.agent,
                model: subagent.model,
                targetMachine: subagent.targetMachine,
                projectName: subagent.projectName,
                cwd: subagent.cwd,
              }
            : {}),
        });
      } else {
        patchAction({ status: "error", note: res.error || "后台子代理启动失败" });
      }
      return;
    }

    if (action.name === "dispatch_task") {
      const title = cleanWorkerTitle(String(action.args.title || ""), "后台任务");
      const brief = appendReturnRequirement(String(action.args.brief || title));
      const targetMachineHint =
        typeof action.args.targetMachine === "string"
          ? action.args.targetMachine.trim().toLowerCase()
          : "";
      const projectNameHint =
        typeof action.args.projectName === "string"
          ? action.args.projectName.trim().toLowerCase()
          : "";

      let targetEnvId: EnvironmentId = thread.environmentId;
      if (targetMachineHint) {
        const matchedEnv = environments.find(
          (e) =>
            e.connection.phase === "connected" && e.label.toLowerCase().includes(targetMachineHint),
        );
        if (matchedEnv) targetEnvId = matchedEnv.environmentId;
      }

      let targetProjectId = thread.projectId;
      if (projectNameHint || targetEnvId !== thread.environmentId) {
        const envProjects = projects.filter(
          (p) => p.environmentId === targetEnvId && p.archivedAt == null,
        );
        const matchedProject = projectNameHint
          ? envProjects.find((p) => p.title.toLowerCase().includes(projectNameHint))
          : (envProjects.find((p) => p.title === project?.title) ??
            envProjects.find((p) => p.isScratch) ??
            envProjects[0]);
        if (matchedProject) targetProjectId = matchedProject.id;
      }

      const workerThreadId = newThreadId();
      const pickedSel = lastPickedModelSelectionRef.current;
      const heavyModel =
        pickedSel && !isDisallowedBotModel(pickedSel.model) ? pickedSel : safeHeavyModel(thread);
      const res = await startTurn({
        environmentId: targetEnvId,
        input: {
          threadId: workerThreadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: brief,
            attachments: [],
          },
          modelSelection: heavyModel,
          runtimeMode: thread.runtimeMode,
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: targetProjectId,
              title,
              modelSelection: heavyModel,
              runtimeMode: thread.runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
              ...(thread.group ? { group: thread.group } : {}),
            },
          },
        },
      });

      if (res._tag === "Success") {
        patchAction({
          status: "dispatched",
          linkedThreadId: workerThreadId,
          linkedEnvironmentId: targetEnvId,
          linkedTitle: title,
        });
      } else {
        patchAction({ status: "error", note: "派发后台线程失败，请检查目标机器连接" });
      }
      return;
    }

    if (action.name === "message_worker") {
      const targetId = String(action.args.threadId || "").trim();
      const text = appendReturnRequirement(String(action.args.message || ""));
      const worker = workers.find((w) => w.thread.id === targetId)?.thread;
      if (!worker || !text) {
        patchAction({ status: "error", note: "未找到对应后台线程" });
        return;
      }
      const res = await startTurn({
        environmentId: worker.environmentId,
        input: {
          threadId: worker.id,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          modelSelection: safeHeavyModel(worker),
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
        },
      });
      if (res._tag === "Success") {
        patchAction({
          status: "dispatched",
          linkedThreadId: worker.id,
          linkedEnvironmentId: worker.environmentId,
          linkedTitle: worker.title,
        });
      } else {
        patchAction({ status: "error", note: "发送补充指令失败" });
      }
      return;
    }

    if (action.name === "reply_to_worker") {
      const targetId = String(action.args.threadId || "").trim();
      const rawReply = String(action.args.reply || action.args.message || "").trim();
      let worker = targetId ? workers.find((w) => w.thread.id === targetId)?.thread : undefined;
      if (!worker) {
        const attentionWorkers = workers.filter((w) => w.status === "attention");
        if (attentionWorkers.length === 1) worker = attentionWorkers[0]!.thread;
      }
      if (!worker || !rawReply) {
        patchAction({
          status: "error",
          note: !rawReply ? "回复内容为空" : "未找到对应的待确认后台线程",
        });
        return;
      }
      const text = appendReturnRequirement(`[用户从主对话回复确认]\n${rawReply}`);
      const res = await startTurn({
        environmentId: worker.environmentId,
        input: {
          threadId: worker.id,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          modelSelection: safeHeavyModel(worker),
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
        },
      });
      if (res._tag === "Success") {
        patchAction({
          status: "dispatched",
          linkedThreadId: worker.id,
          linkedEnvironmentId: worker.environmentId,
          linkedTitle: worker.title,
        });
      } else {
        patchAction({ status: "error", note: "转达回复给后台线程失败" });
      }
      return;
    }

    if (action.name === "delegate_to_home_thread") {
      const rawInstruction = String(action.args.instruction || "").trim();
      if (!rawInstruction) return;
      const instruction = appendReturnRequirement(rawInstruction);
      const pickedSel = lastPickedModelSelectionRef.current;
      const heavyModel =
        pickedSel && !isDisallowedBotModel(pickedSel.model) ? pickedSel : safeHeavyModel(thread);
      const res = await startTurn({
        environmentId: thread.environmentId,
        input: {
          threadId: thread.id,
          message: { messageId: newMessageId(), role: "user", text: instruction, attachments: [] },
          modelSelection: heavyModel,
          runtimeMode: thread.runtimeMode,
          interactionMode: "default",
        },
      });
      if (res._tag === "Success") {
        patchAction({
          status: "dispatched",
          linkedThreadId: thread.id,
          linkedEnvironmentId: thread.environmentId,
          linkedTitle: thread.title,
        });
      } else {
        patchAction({ status: "error", note: "启动后台线程失败" });
      }
    }
  };

  const scheduleExecutableAction = (messageId: string, action: BotChatAction) => {
    if (
      !EXECUTABLE_BOT_ACTION_NAMES.includes(action.name) ||
      action.status !== "pending" ||
      executedActionIdsRef.current.has(action.id)
    ) {
      return;
    }
    const targetBotKey = botKey;
    executedActionIdsRef.current.add(action.id);
    void (async () => {
      if (!targetBotKey || !(await claimBotPendingAction(targetBotKey, action.id))) {
        void reloadRef.current?.({ silent: true });
        return;
      }
      await executeBotAction(messageId, action);
    })().catch((error) => {
      console.warn("[W9Bots] executable action failed", action.id, error);
    });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors latest chat refs for async SSE, stream, and action callbacks
  useLayoutEffect(() => {
    selectedModelRef.current = selectedModel;
    memoryRef.current = memory;
    lastFailedInputRef.current = lastFailedInput;
    activeBotKeyRef.current = botKey;
    reloadRef.current = reload;
    scheduleExecutableActionRef.current = scheduleExecutableAction;
  });

  // Revision bumps come from Gateway SSE (proactive messages, quiet events, reconnects).
  // Reload silently, and never clobber an in-flight stream: defer the catch-up reload until
  // the stream settles. `reload()` never bumps revisions itself, so this cannot loop.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads bot history from Gateway when SSE revision counter advances
  useEffect(() => {
    if (!active || !botKey) return;
    const prev = lastRevisionRef.current;
    if (prev.botKey === botKey && prev.revision === botRevision) return;
    lastRevisionRef.current = { botKey, revision: botRevision };
    // Bot switches are already loaded by the botKey effect above.
    if (prev.botKey !== botKey) return;
    if (abortRef.current) {
      pendingReloadRef.current = true;
      return;
    }
    void reload({ silent: true });
  }, [active, botKey, botRevision, reload]);

  // Execute pending executable actions carried by fresh SSE messages. The 5-minute window
  // matches reload() compensation so stale queued history is never re-dispatched.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers Gateway compensation check for orphaned pending tool actions
  useEffect(() => {
    if (!botKey || !incomingMessages) return;
    const compensatable = pickCompensatablePendingActions(
      incomingMessages,
      executedActionIdsRef.current,
      Date.now(),
    );
    for (const entry of compensatable) {
      scheduleExecutableAction(entry.messageId, entry.action);
    }
  }, [botKey, incomingMessages, scheduleExecutableAction]);

  const sendFromNativeComposer = useStableCallback(
    async (input: {
      readonly text: string;
      readonly images: ReadonlyArray<ComposerImageAttachment>;
      readonly model?: string;
      readonly modelSelection?: ModelSelection;
      readonly reasoningEffort?: string;
    }) => {
      if (!botKey || !thread) return;
      const sendBotKey = botKey;
      cancelPendingDeltaRaf();
      const sendGen = ++sendGenRef.current;
      const prevPreflight = pendingPreflightRef.current;
      pendingPreflightRef.current = null;
      const prevStream = activeStreamRef.current;
      activeStreamRef.current = null;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const staleEmptyAssistantIds = new Set<string>();
      if (prevPreflight) staleEmptyAssistantIds.add(prevPreflight.assistantMsgId);
      if (prevStream) {
        staleEmptyAssistantIds.add(prevStream.tempId);
        staleEmptyAssistantIds.add(prevStream.currentId);
      }
      if (staleEmptyAssistantIds.size > 0) {
        setMessages((curr) => {
          const next = curr.filter(
            (m) =>
              !(
                staleEmptyAssistantIds.has(m.id) &&
                m.role === "assistant" &&
                !m.content.trim() &&
                !m.actions?.length
              ),
          );
          writeBotStateSwrCache(sendBotKey, { messages: next });
          return next;
        });
      }
      const isCurrentSend = () =>
        sendGen === sendGenRef.current && activeBotKeyRef.current === sendBotKey;
      const text = input.text.trim();
      const outgoingImages: BotChatOutgoingImage[] =
        input.images.length > 0
          ? (await Promise.all(input.images.slice(0, 6).map(readComposerImageOptimized))).filter(
              (x): x is BotChatOutgoingImage => x !== null,
            )
          : [];
      if (!isCurrentSend()) return;
      if (!text && outgoingImages.length === 0) {
        if (abortRef.current === ctrl) abortRef.current = null;
        return;
      }

      const pickedModel = input.model?.trim() || input.modelSelection?.model?.trim() || "";
      const effectiveModel = pickedModel || selectedModel;
      if (isDisallowedBotModel(effectiveModel)) {
        if (!isCurrentSend()) return;
        const nowIso = new Date().toISOString();
        setMessages((curr) => {
          const next: BotChatMessage[] = [
            ...curr,
            {
              id: `evt_blocked_${Date.now()}`,
              role: "assistant",
              content:
                "⚠️ 模型 `fable 5.2` 已被全局规则禁用，请在输入框模型菜单改选其他模型后再发送。",
              createdAt: nowIso,
            },
          ];
          writeBotStateSwrCache(sendBotKey, { messages: next });
          return next;
        });
        if (abortRef.current === ctrl) abortRef.current = null;
        return;
      }
      if (pickedModel && pickedModel !== selectedModel) {
        selectedModelRef.current = pickedModel;
        setSelectedModelState(pickedModel);
        writeBotStateSwrCache(sendBotKey, { selectedModel: pickedModel });
      }
      if (input.modelSelection) {
        lastPickedModelSelectionRef.current = input.modelSelection;
      }

      const retryPayload: FailedBotChatInput = {
        text: input.text,
        images: [...input.images],
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
        ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      };
      setLastFailedInput(null);

      const userMsgId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const tempAstId = `ast_pending_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();

      const optimisticImages: BotChatImage[] = outgoingImages.map((img, i) => ({
        id: `img_${Date.now()}_${i}`,
        url: img.dataUrl,
        mimeType: img.mimeType,
        ...(img.name ? { name: img.name } : {}),
      }));

      pendingPreflightRef.current = { sendGen, userMsgId, assistantMsgId: tempAstId };
      activeStreamRef.current = { tempId: tempAstId, currentId: tempAstId };
      setMessages((curr) => {
        const next: BotChatMessage[] = [
          ...curr,
          {
            id: userMsgId,
            role: "user",
            content: text,
            createdAt: nowIso,
            ...(optimisticImages.length > 0 ? { images: optimisticImages } : {}),
          },
          {
            id: tempAstId,
            role: "assistant",
            content: "",
            createdAt: nowIso,
            model: effectiveModel,
          },
        ];
        writeBotStateSwrCache(sendBotKey, { messages: next, selectedModel: effectiveModel });
        return next;
      });
      setStreamingMsgId(tempAstId);
      setDispatchingToolName(null);

      let activeAstId = tempAstId;
      const threadRef = scopeThreadRef(thread.environmentId, thread.id);
      const workerThreads = workers.slice(0, 5).map((w) => w.thread);
      const cachedBrowser = getCachedLiveBrowserContext(threadRef, text);
      let liveBrowser: LiveOpenBrowserContextResult;
      if (cachedBrowser !== null) {
        // 0ms synchronous cache hit; refresh uncached worker digests in background for next turn.
        liveBrowser = cachedBrowser;
        if (workerThreads.length > 0) {
          void prefetchWorkersDigest(workerThreads, 650).catch(() => {});
        }
      } else {
        // Cache miss: enforce a strict <= 80ms preflight budget so /chat dispatches immediately;
        // unfinished prefetches keep running in the background to populate caches for next turn.
        const browserPromise = readLiveOpenBrowserContext(threadRef, text).catch(
          (): LiveOpenBrowserContextResult => ({ openBrowser: undefined, contextImages: [] }),
        );
        const digestPromise =
          workerThreads.length > 0
            ? prefetchWorkersDigest(workerThreads, 650).catch(() => {})
            : Promise.resolve();
        const PREFLIGHT_TIMEOUT = Symbol("preflight-timeout");
        let preflightTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
        const raceResult = await Promise.race([
          Promise.all([browserPromise, digestPromise]),
          new Promise<typeof PREFLIGHT_TIMEOUT>((resolve) => {
            preflightTimer = globalThis.setTimeout(
              () => resolve(PREFLIGHT_TIMEOUT),
              PREFLIGHT_CONTEXT_BUDGET_MS,
            );
          }),
        ]);
        if (preflightTimer !== null) {
          globalThis.clearTimeout(preflightTimer);
        }
        if (raceResult === PREFLIGHT_TIMEOUT) {
          liveBrowser = getCachedLiveBrowserContext(threadRef, text) ?? {
            openBrowser: undefined,
            contextImages: [],
          };
        } else {
          liveBrowser = raceResult[0];
        }
      }
      if (!isCurrentSend()) return;
      if (pendingPreflightRef.current?.sendGen === sendGen) {
        pendingPreflightRef.current = null;
      }

      const contextSubagents =
        useBotOrchestratorStore.getState().subagentsByBotKey[sendBotKey] ?? subagents;
      const botContext: BotChatContextPayload = {
        name: thread.title,
        role: role || "个人助手",
        machine: machineLabel,
        projectTitle: project?.isScratch ? "独立工作区" : (project?.title ?? "独立工作区"),
        environmentId: thread.environmentId,
        ...(project?.workspaceRoot ? { projectPath: project.workspaceRoot } : {}),
        availableProjects: buildAvailableProjectsPayload(projects, environments),
        ...(contextSubagents.length > 0 ? { subagents: contextSubagents.slice(0, 40) } : {}),
        jobSummary,
        recentHomeDigest,
        ...(liveBrowser.openBrowser ? { openBrowser: liveBrowser.openBrowser } : {}),
        workers: workers.slice(0, 10).map((w) => {
          const snippet = readWorkerContextSnippet(w.thread).slice(0, 700);
          return {
            threadId: w.thread.id,
            environmentId: w.thread.environmentId,
            title: w.thread.title,
            status: w.status,
            updatedAt: w.thread.updatedAt,
            ...(snippet ? { latestOutput: snippet } : {}),
          };
        }),
      };

      await (async () => {
        try {
          await streamBotChat(
            {
              botKey: sendBotKey,
              messageId: userMsgId,
              assistantMessageId: tempAstId,
              text,
              ...(outgoingImages.length > 0 ? { images: outgoingImages } : {}),
              ...(liveBrowser.contextImages.length > 0
                ? { contextImages: liveBrowser.contextImages }
                : {}),
              model: effectiveModel,
              ...(input.modelSelection?.instanceId
                ? { providerInstanceId: input.modelSelection.instanceId }
                : {}),
              ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
              botContext,
              signal: ctrl.signal,
            },
            {
              onMeta: (meta) => {
                if (!isCurrentSend()) return;
                flushPendingDelta();
                const prevId = activeAstId;
                const nextId = meta.assistantMessageId;
                activeAstId = nextId;
                if (activeStreamRef.current?.tempId === tempAstId) {
                  activeStreamRef.current.currentId = nextId;
                }
                if (pendingDeltaRef.current?.sendGen === sendGen) {
                  pendingDeltaRef.current.targetId = nextId;
                }
                setMessages((curr) => {
                  const next = curr.map((m) => {
                    if (m.id === userMsgId && meta.userImages && meta.userImages.length > 0) {
                      return { ...m, images: meta.userImages };
                    }
                    if (m.id === prevId || m.id === nextId) {
                      return { ...m, id: nextId, model: meta.model };
                    }
                    return m;
                  });
                  writeBotStateSwrCache(sendBotKey, { messages: next });
                  return next;
                });
                setStreamingMsgId((curr) =>
                  curr === prevId || curr === tempAstId ? nextId : curr,
                );
              },
              onStatus: (status) => {
                if (!isCurrentSend()) return;
                if (status.phase === "dispatching") {
                  setDispatchingToolName(status.toolName || "spawn_subagent");
                } else if (status.phase === "thinking_tool") {
                  // Tool is running server-side; keep the typing dots sleek instead of a dispatch label.
                  setDispatchingToolName(null);
                }
              },
              onDelta: (delta) => {
                if (!isCurrentSend() || !delta) return;
                setDispatchingToolName((curr) => (curr === null ? curr : null));
                const existing = pendingDeltaRef.current;
                if (existing && existing.sendGen === sendGen && existing.botKey === sendBotKey) {
                  existing.targetId = activeAstId;
                  existing.buffer += delta;
                } else {
                  pendingDeltaRef.current = {
                    botKey: sendBotKey,
                    sendGen,
                    tempAstId,
                    targetId: activeAstId,
                    buffer: delta,
                    rafId: null,
                  };
                }
                const entry = pendingDeltaRef.current!;
                if (typeof requestAnimationFrame !== "function") {
                  flushPendingDelta();
                  return;
                }
                if (entry.rafId === null) {
                  entry.rafId = requestAnimationFrame(() => {
                    if (pendingDeltaRef.current === entry) {
                      entry.rafId = null;
                    }
                    flushPendingDelta();
                  });
                }
              },
              onAction: (action) => {
                if (!isCurrentSend()) return;
                flushPendingDelta();
                const targetId = activeAstId;
                // Read patches straight from the store (same as `onDone`) so an SSE `actionPatch`
                // that arrived before `event: action` is folded in even if the stream terminates
                // before `onDone` ever fires — otherwise the action could stay stuck in `running`.
                const latestPatches =
                  useBotOrchestratorStore.getState().actionPatchesByBotKey[sendBotKey] ?? [];
                const mergedAction = mergeBotActionPatches([action], latestPatches)[0] ?? action;
                setDispatchingToolName(null);
                setMessages((curr) => {
                  const next = curr.map((m) => {
                    if (m.id !== targetId && m.id !== tempAstId) return m;
                    const prevActions = m.actions ?? [];
                    const existing = prevActions.find((a) => a.id === mergedAction.id);
                    const nextActions = existing
                      ? prevActions.map((a) =>
                          a.id === mergedAction.id ? mergeActionPatchMonotonic(a, mergedAction) : a,
                        )
                      : [...prevActions, mergedAction];
                    return { ...m, id: targetId, actions: nextActions };
                  });
                  writeBotStateSwrCache(sendBotKey, { messages: next });
                  return next;
                });
                scheduleExecutableAction(targetId, mergedAction);
              },
              onDone: (done) => {
                if (!isCurrentSend()) return;
                flushPendingDelta();
                cancelPendingDeltaRaf();
                const targetId = activeAstId;
                const latestPatches =
                  useBotOrchestratorStore.getState().actionPatchesByBotKey[sendBotKey] ?? [];
                setDispatchingToolName(null);
                setGatewayState("online");
                setGatewayError(null);
                setLastFailedInput(null);
                if (done.memoryAdded.length > 0) {
                  setMemory((curr) => {
                    const merged = [...curr];
                    for (const fact of done.memoryAdded) {
                      if (!merged.includes(fact)) merged.push(fact);
                    }
                    writeBotStateSwrCache(sendBotKey, { memory: merged });
                    return merged;
                  });
                }
                setMessages((curr) => {
                  const next = curr.map((m) => {
                    if (m.id !== targetId && m.id !== tempAstId) return m;
                    const relevantPatches = latestPatches.filter(
                      (patch) =>
                        patch.messageId === targetId || patch.messageId === done.message.id,
                    );
                    const mergedActions = mergeBotMessageActionsOnDone(
                      m.actions,
                      done.message.actions,
                      relevantPatches,
                    );
                    return {
                      ...m,
                      id: targetId,
                      content: done.message.content || m.content,
                      ttftMs: done.ttftMs,
                      totalMs: done.totalMs,
                      interrupted: done.interrupted,
                      ...(mergedActions.length > 0 ? { actions: mergedActions } : {}),
                    };
                  });
                  writeBotStateSwrCache(sendBotKey, { messages: next });
                  const preview =
                    extractBotMessagePreview(done.message) ?? extractBotLatestPreview(next);
                  if (preview) {
                    useBotOrchestratorStore.getState().setBotLatestPreview(sendBotKey, preview);
                  }
                  return next;
                });
                for (const action of done.message.actions ?? []) {
                  scheduleExecutableAction(targetId, action);
                }
              },
              onError: (errMsg) => {
                if (!isCurrentSend()) return;
                flushPendingDelta();
                cancelPendingDeltaRaf();
                const targetId = activeAstId;
                setDispatchingToolName(null);
                setLastFailedInput(retryPayload);
                setMessages((curr) => {
                  const next = curr.map((m) =>
                    m.id === targetId || m.id === tempAstId
                      ? { ...m, id: targetId, content: m.content || `⚠️ ${errMsg}` }
                      : m,
                  );
                  writeBotStateSwrCache(sendBotKey, { messages: next });
                  return next;
                });
              },
            },
          );
        } catch (err) {
          if (isCurrentSend() && !ctrl.signal.aborted) {
            flushPendingDelta();
            cancelPendingDeltaRaf();
            const targetId = activeAstId;
            const rawMsg = err instanceof Error && err.message.trim() ? err.message.trim() : "";
            const msg = rawMsg || "对话服务已离线";
            const displayError =
              msg === "对话服务已离线" ? "⚠️ 对话服务已离线" : `⚠️ 对话服务已离线：${msg}`;
            setGatewayState("offline");
            setGatewayError(msg);
            setLastFailedInput(retryPayload);
            setMessages((curr) => {
              const next = curr.map((m) =>
                m.id === targetId || m.id === tempAstId
                  ? { ...m, id: targetId, content: m.content || displayError }
                  : m,
              );
              writeBotStateSwrCache(sendBotKey, { messages: next });
              return next;
            });
          }
        }
      })().finally(() => {
        if (pendingDeltaRef.current?.sendGen === sendGen) {
          cancelPendingDeltaRaf();
        }
        if (abortRef.current === ctrl) abortRef.current = null;
        if (pendingPreflightRef.current?.sendGen === sendGen) {
          pendingPreflightRef.current = null;
        }
        if (activeStreamRef.current?.tempId === tempAstId) {
          activeStreamRef.current = null;
        }
        if (!isCurrentSend()) return;
        const finalId = activeAstId;
        if (ctrl.signal.aborted) {
          setMessages((curr) => {
            const next = curr.filter(
              (m) =>
                !(
                  (m.id === finalId || m.id === tempAstId) &&
                  !m.content.trim() &&
                  !m.actions?.length
                ),
            );
            writeBotStateSwrCache(sendBotKey, { messages: next });
            return next;
          });
        }
        setStreamingMsgId(null);
        setDispatchingToolName(null);
        if (pendingReloadRef.current) {
          pendingReloadRef.current = false;
          void reloadRef.current?.({ silent: true });
        }
      });
    },
  );

  // Convert BotChatMessage[] to native T3 TimelineEntry[] so MessagesTimeline renders natively!
  const { timelineEntries, awaitingFirstToken } = (() => {
    if (!active) {
      return { timelineEntries: [] as ReadonlyArray<TimelineEntry>, awaitingFirstToken: false };
    }
    let waitingFirst = false;
    const entries: TimelineEntry[] = [];
    for (const msg of messages) {
      const isStreamingThis = streamingMsgId !== null && streamingMsgId === msg.id;
      const formattedText = formatBotMessageMarkdown(msg);
      const attachments = toTimelineAttachments(msg.images);

      // Keep empty streaming assistant bubble in timeline so AssistantTimelineRow renders the 3-dot typing bubble seamlessly
      if (isStreamingThis && !formattedText.trim() && attachments.length === 0) {
        waitingFirst = true;
      }

      const chatMessage: ChatMessage = {
        id: msg.id as MessageId,
        role: msg.role === "user" ? "user" : "assistant",
        text: formattedText,
        ...(attachments.length > 0 ? { attachments } : {}),
        runId: null,
        streaming: isStreamingThis,
        createdAt: msg.createdAt,
        updatedAt: msg.createdAt,
      };
      entries.push({
        id: msg.id,
        kind: "message",
        createdAt: msg.createdAt,
        message: chatMessage,
      });
    }
    return { timelineEntries: entries, awaitingFirstToken: waitingFirst };
  })();

  const retryLastFailed = useStableCallback(async () => {
    const failed = lastFailedInputRef.current;
    if (!failed || !botKey || !thread) return;
    setLastFailedInput(null);
    await sendFromNativeComposer(failed);
  });

  const runningSubagentCount = subagents.filter(
    (item) => item.status === "starting" || item.status === "running",
  ).length;

  return {
    enabled: active,
    botKey,
    accentHex,
    gatewayState,
    gatewayError,
    models,
    selectedModel,
    setSelectedModel,
    memory,
    addMemoryFact,
    removeMemoryFact,
    clearHistory,
    reload,
    workers,
    runningWorkerCount,
    subagents,
    runningSubagentCount,
    isStreaming: streamingMsgId !== null,
    awaitingFirstToken,
    dispatchingToolName,
    canRetryLastFailed: lastFailedInput !== null,
    retryLastFailed,
    timelineEntries,
    sendFromNativeComposer,
    interrupt,
  };
}

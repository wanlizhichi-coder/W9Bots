import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type {
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ModelSelection,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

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
import {
  appendBotChatEvent,
  type BotChatAction,
  type BotChatContextPayload,
  type BotChatImage,
  type BotChatMessage,
  type BotChatOutgoingImage,
  clearBotChatHistory,
  DEFAULT_FAST_BOT_MODELS,
  type FastBotModelOption,
  fetchBotChatState,
  resolveGatewayMediaUrl,
  streamBotChat,
  updateBotChatSettings,
} from "./botChatClient";
import {
  prefetchWorkersDigest,
  readWorkerContextSnippet,
  useBotOrchestratorStore,
} from "./botOrchestrator";
import { readLiveOpenBrowserContext } from "./botPreviewContext";
import { lookOf, parseCaptainGroupName, previewText, threadKeyOf } from "./captains.logic";
import { isDisallowedBotModel } from "./defaultModel";
import { LOOK_COLORS } from "./sprites";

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
  readonly setSelectedModel: (modelId: string) => void;
  readonly memory: ReadonlyArray<string>;
  readonly addMemoryFact: (fact: string) => Promise<void>;
  readonly removeMemoryFact: (index: number) => Promise<void>;
  readonly clearHistory: () => Promise<void>;
  readonly reload: () => Promise<void>;
  readonly workers: ReadonlyArray<BotWorkerInfo>;
  readonly runningWorkerCount: number;
  readonly isStreaming: boolean;
  readonly awaitingFirstToken: boolean;
  readonly dispatchingToolName: string | null;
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

export function resolveWorkerStatusInfo(thread: Thread): {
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
  return { instanceId: thread.modelSelection.instanceId, model: "gpt-6.3-astra" };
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

function buildNativeThreadLink(envId: string | undefined, threadId: string | undefined): string | null {
  if (!envId || !threadId) return null;
  return `t3-thread://v2/${encodeURIComponent(envId)}/${encodeURIComponent(threadId)}`;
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

const HIDDEN_ACTION_NAMES = new Set([
  "remember",
  "search_history",
  "query_shared_data",
  "write_shared_data",
]);

function formatBotMessageMarkdown(msg: BotChatMessage): string {
  if (msg.role === "event") {
    const status = typeof msg.meta?.status === "string" ? msg.meta.status : "";
    const prefix = status === "failed" ? "⚠️ " : "✅ ";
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
      const rawTitle =
        action.linkedTitle ||
        (typeof action.args.title === "string" && action.args.title.trim()) ||
        "后台任务";
      const safeTitle = rawTitle.replace(/[[\]()]/g, "");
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

/**
 * Direct CLIProxyAPI streaming engine mounted inside T3 Code's native ChatView
 * whenever viewing a Bot home thread.
 *
 * Keeps 100% of native ChatView (ChatHeader, MessagesTimeline, ChatComposer,
 * right panels, Cmd+F, image zoom, citations, copy) while routing messages
 * directly through the W9Bots Fast Chat Gateway (:8319 -> CLIProxyAPI :8317) for
 * ~1.2s TTFT replies, multimodal vision, live SSE proactive worker reporting,
 * and non-blocking continuous chat.
 */
export function useBotDirectChat(params: {
  readonly enabled: boolean;
  readonly thread: Thread | null;
}): BotDirectChatController {
  const { enabled, thread } = params;
  const active = enabled && thread !== null;
  const botKey = active ? threadKeyOf(thread) : null;
  const group = active ? thread.group : null;
  const role = useMemo(() => (group ? parseCaptainGroupName(group.name).role : ""), [group]);
  const accentHex = useMemo(() => {
    if (!group) return "#7c6bf2";
    const look = lookOf(group);
    if (look.color === "gray") return "#7c6bf2";
    return LOOK_COLORS[look.color] ?? "#7c6bf2";
  }, [group]);

  const environments = useEnvironments().environments;
  const projects = useProjects();
  const allShells = useVisibleThreadShells(active);
  const homeRef = useMemo(
    () => (active ? scopeThreadRef(thread.environmentId, thread.id) : null),
    [active, thread?.environmentId, thread?.id],
  );
  const homeTurnItems = useThreadVisibleTurnItems(homeRef);
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const incomingMessages = useBotOrchestratorStore((s) =>
    botKey ? s.incomingByBotKey[botKey] : undefined,
  );

  const machineLabel = useMemo(() => {
    if (!active) return "本机";
    return environments.find((e) => e.environmentId === thread.environmentId)?.label ?? "本机";
  }, [active, environments, thread?.environmentId]);

  const project = useMemo(() => {
    if (!active) return null;
    return (
      projects.find((p) => p.id === thread.projectId && p.environmentId === thread.environmentId) ??
      null
    );
  }, [active, projects, thread?.environmentId, thread?.projectId]);

  const workers = useMemo<ReadonlyArray<BotWorkerInfo>>(() => {
    if (!active || !group) return [];
    return allShells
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
  }, [active, allShells, group, thread?.id]);

  const runningWorkerCount = useMemo(
    () => workers.filter((w) => w.running).length,
    [workers],
  );

  // Extract original Bot job prompt + recent native T3 conversation turns so the Bot
  // seamlessly remembers prior native chats when continuing via direct CLIProxyAPI.
  const { jobSummary, recentHomeDigest } = useMemo(() => {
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
  }, [active, homeTurnItems]);

  const [messages, setMessages] = useState<BotChatMessage[]>([]);
  const [memory, setMemory] = useState<string[]>([]);
  const [models, setModels] = useState<ReadonlyArray<FastBotModelOption>>(DEFAULT_FAST_BOT_MODELS);
  const [selectedModel, setSelectedModelState] = useState<string>("gpt-6.2-sol");
  const [gatewayState, setGatewayState] = useState<"loading" | "online" | "offline">("loading");
  const [gatewayError, setGatewayError] = useState<string | null>(null);
  const [streamingMsgId, setStreamingMsgId] = useState<string | null>(null);
  const [dispatchingToolName, setDispatchingToolName] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const activeBotKeyRef = useRef<string | null>(botKey);
  const lastPickedModelSelectionRef = useRef<ModelSelection | null>(null);
  activeBotKeyRef.current = botKey;

  const reload = useCallback(async () => {
    if (!botKey) return;
    setGatewayState("loading");
    setGatewayError(null);
    try {
      const { bot, models: serverModels } = await fetchBotChatState(botKey);
      if (activeBotKeyRef.current !== botKey) return;
      const queued = useBotOrchestratorStore.getState().incomingByBotKey[botKey] ?? [];
      setMessages(mergeIncomingBotMessages(bot.messages, queued));
      setMemory([...bot.memory]);
      setModels(serverModels);
      setSelectedModelState(
        bot.model && !isDisallowedBotModel(bot.model) ? bot.model : "gpt-6.2-sol",
      );
      setGatewayState("online");
    } catch (err) {
      if (activeBotKeyRef.current !== botKey) return;
      setGatewayState("offline");
      setGatewayError(err instanceof Error ? err.message : "CLIProxyAPI 网关未响应");
    }
  }, [botKey]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    if (!botKey) {
      setMessages([]);
      setMemory([]);
      setGatewayState("online");
      setGatewayError(null);
      return;
    }
    setMessages([]);
    void reload();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [botKey, reload]);

  // Live zero-flicker merge of proactive worker reports & cross-Mac messages pushed via SSE
  useEffect(() => {
    if (!botKey || !incomingMessages || incomingMessages.length === 0) return;
    setMessages((curr) => mergeIncomingBotMessages(curr, incomingMessages));
  }, [botKey, incomingMessages]);

  // Proactively warm recent worker digests in the background when viewing a Bot so
  // status inquiries ("它现在如何？") hit cache in 0ms without blocking send.
  useEffect(() => {
    if (!active || workers.length === 0) return;
    void prefetchWorkersDigest(
      workers.slice(0, 5).map((w) => w.thread),
      2500,
    ).catch(() => {});
  }, [active, workers]);

  const setSelectedModel = useCallback(
    (modelId: string) => {
      if (!botKey || !modelId || isDisallowedBotModel(modelId)) return;
      setSelectedModelState(modelId);
      void updateBotChatSettings(botKey, { model: modelId }).catch(() => {});
    },
    [botKey],
  );

  const addMemoryFact = useCallback(
    async (fact: string) => {
      const cleaned = fact.trim();
      if (!botKey || !cleaned) return;
      const updated = await updateBotChatSettings(botKey, { addMemory: cleaned });
      if (activeBotKeyRef.current === botKey) {
        setMemory([...updated.memory]);
      }
    },
    [botKey],
  );

  const removeMemoryFact = useCallback(
    async (index: number) => {
      if (!botKey) return;
      const next = memory.filter((_, i) => i !== index);
      setMemory(next);
      await updateBotChatSettings(botKey, { memory: next }).catch(() => {});
    },
    [botKey, memory],
  );

  const clearHistory = useCallback(async () => {
    if (!botKey) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingMsgId(null);
    setDispatchingToolName(null);
    await clearBotChatHistory(botKey);
    if (activeBotKeyRef.current === botKey) {
      setMessages([]);
    }
  }, [botKey]);

  const interrupt = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingMsgId(null);
    setDispatchingToolName(null);
  }, []);

  // Execute T3 background worker dispatch actions returned by the direct CLIProxyAPI brain
  const executeBotAction = useCallback(
    async (assistantMsgId: string, action: BotChatAction) => {
      if (!botKey || !thread) return;
      const patchAction = (patch: Partial<BotChatAction>) => {
        setMessages((curr) =>
          curr.map((m) =>
            m.id !== assistantMsgId
              ? m
              : {
                  ...m,
                  actions: (m.actions ?? []).map((a) =>
                    a.id === action.id ? { ...a, ...patch } : a,
                  ),
                },
          ),
        );
        void appendBotChatEvent(botKey, {
          messageId: assistantMsgId,
          actionUpdate: { id: action.id, ...patch },
        });
      };

      if (action.name === "remember") {
        const fact = typeof action.args.fact === "string" ? action.args.fact.trim() : "";
        if (fact) {
          setMemory((curr) => (curr.includes(fact) ? curr : [...curr, fact]));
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
              e.connection.phase === "connected" &&
              e.label.toLowerCase().includes(targetMachineHint),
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
          pickedSel && !isDisallowedBotModel(pickedSel.model)
            ? pickedSel
            : safeHeavyModel(thread);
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
        let worker = workers.find((w) => w.thread.id === targetId)?.thread;
        if (!targetId) {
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
        const workerThreadId = newThreadId();
        const title = cleanWorkerTitle(rawInstruction, `${thread.title} 后台任务`);
        const pickedSel = lastPickedModelSelectionRef.current;
        const heavyModel =
          pickedSel && !isDisallowedBotModel(pickedSel.model)
            ? pickedSel
            : safeHeavyModel(thread);
        const res = await startTurn({
          environmentId: thread.environmentId,
          input: {
            threadId: workerThreadId,
            message: { messageId: newMessageId(), role: "user", text: instruction, attachments: [] },
            modelSelection: heavyModel,
            runtimeMode: thread.runtimeMode,
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: thread.projectId,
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
            linkedEnvironmentId: thread.environmentId,
            linkedTitle: title,
          });
        } else {
          patchAction({ status: "error", note: "启动后台线程失败" });
        }
      }
    },
    [botKey, environments, project?.title, projects, startTurn, thread, workers],
  );

  const sendFromNativeComposer = useCallback(
    async (input: {
      readonly text: string;
      readonly images: ReadonlyArray<ComposerImageAttachment>;
      readonly model?: string;
      readonly modelSelection?: ModelSelection;
      readonly reasoningEffort?: string;
    }) => {
      if (!botKey || !thread) return;
      const text = input.text.trim();
      const outgoingImages = (
        await Promise.all(input.images.slice(0, 6).map(readComposerImageOptimized))
      ).filter((x): x is BotChatOutgoingImage => x !== null);
      if (!text && outgoingImages.length === 0) return;

      const pickedModel = input.model?.trim() || input.modelSelection?.model?.trim() || "";
      const effectiveModel = pickedModel || selectedModel;
      if (isDisallowedBotModel(effectiveModel)) {
        const nowIso = new Date().toISOString();
        setMessages((curr) => [
          ...curr,
          {
            id: `evt_blocked_${Date.now()}`,
            role: "assistant",
            content: "⚠️ 模型 `fable 5.2` 已被全局规则禁用，请在输入框底部改选其他模型后再发送。",
            createdAt: nowIso,
          },
        ]);
        return;
      }
      if (pickedModel && pickedModel !== selectedModel) {
        setSelectedModelState(pickedModel);
      }
      if (input.modelSelection) {
        lastPickedModelSelectionRef.current = input.modelSelection;
      }

      // Interrupt any active stream cleanly — never block continuous chatting
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }

      const userMsgId = `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const tempAstId = `ast_pending_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const nowIso = new Date().toISOString();

      const optimisticImages: BotChatImage[] = outgoingImages.map((img, i) => ({
        id: `img_${Date.now()}_${i}`,
        url: img.dataUrl,
        mimeType: img.mimeType,
        ...(img.name ? { name: img.name } : {}),
      }));

      setMessages((curr) => [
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
      ]);
      setStreamingMsgId(tempAstId);
      setDispatchingToolName(null);

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      let activeAstId = tempAstId;
      const [liveBrowser] = await Promise.all([
        readLiveOpenBrowserContext(scopeThreadRef(thread.environmentId, thread.id), text).catch(
          () => ({ openBrowser: undefined, contextImages: [] as const }),
        ),
        prefetchWorkersDigest(
          workers.slice(0, 5).map((w) => w.thread),
          650,
        ).catch(() => {}),
      ]);

      const botContext: BotChatContextPayload = {
        name: thread.title,
        role: role || "个人助手",
        machine: machineLabel,
        projectTitle: project?.isScratch ? "独立工作区" : (project?.title ?? "独立工作区"),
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

      try {
        await streamBotChat(
          {
            botKey,
            messageId: userMsgId,
            text,
            ...(outgoingImages.length > 0 ? { images: outgoingImages } : {}),
            ...(liveBrowser.contextImages.length > 0
              ? { contextImages: liveBrowser.contextImages }
              : {}),
            model: effectiveModel,
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            botContext,
            signal: ctrl.signal,
          },
          {
            onMeta: (meta) => {
              const prevId = activeAstId;
              const nextId = meta.assistantMessageId;
              activeAstId = nextId;
              setMessages((curr) =>
                curr.map((m) => {
                  if (m.id === userMsgId && meta.userImages && meta.userImages.length > 0) {
                    return { ...m, images: meta.userImages };
                  }
                  if (m.id === prevId || m.id === nextId) {
                    return { ...m, id: nextId, model: meta.model };
                  }
                  return m;
                }),
              );
              setStreamingMsgId((curr) => (curr === prevId || curr === tempAstId ? nextId : curr));
            },
            onStatus: (status) => {
              if (status.phase === "dispatching") {
                setDispatchingToolName(status.toolName || "dispatch_task");
              } else if (status.phase === "thinking_tool") {
                // Tool is running server-side; keep the typing dots sleek instead of a dispatch label.
                setDispatchingToolName(null);
              }
            },
            onDelta: (delta) => {
              const targetId = activeAstId;
              setDispatchingToolName(null);
              setMessages((curr) =>
                curr.map((m) =>
                  m.id === targetId || m.id === tempAstId
                    ? { ...m, id: targetId, content: m.content + delta }
                    : m,
                ),
              );
            },
            onAction: (action) => {
              const targetId = activeAstId;
              setDispatchingToolName(null);
              setMessages((curr) =>
                curr.map((m) =>
                  m.id === targetId || m.id === tempAstId
                    ? { ...m, id: targetId, actions: [...(m.actions ?? []), action] }
                    : m,
                ),
              );
              void executeBotAction(targetId, action);
            },
            onDone: (done) => {
              const targetId = activeAstId;
              setDispatchingToolName(null);
              setGatewayState("online");
              setGatewayError(null);
              if (done.memoryAdded.length > 0) {
                setMemory((curr) => {
                  const merged = [...curr];
                  for (const fact of done.memoryAdded) {
                    if (!merged.includes(fact)) merged.push(fact);
                  }
                  return merged;
                });
              }
              setMessages((curr) =>
                curr.map((m) =>
                  m.id === targetId || m.id === tempAstId
                    ? {
                        ...m,
                        id: targetId,
                        content: done.message.content || m.content,
                        ttftMs: done.ttftMs,
                        totalMs: done.totalMs,
                        interrupted: done.interrupted,
                      }
                    : m,
                ),
              );
            },
            onError: (errMsg) => {
              const targetId = activeAstId;
              setDispatchingToolName(null);
              setMessages((curr) =>
                curr.map((m) =>
                  m.id === targetId || m.id === tempAstId
                    ? { ...m, id: targetId, content: m.content || `⚠️ ${errMsg}` }
                    : m,
                ),
              );
            },
          },
        );
      } catch (err) {
        if (!ctrl.signal.aborted) {
          const targetId = activeAstId;
          const msg = err instanceof Error ? err.message : "连接 CLIProxyAPI 网关失败";
          setGatewayState("offline");
          setGatewayError(msg);
          setMessages((curr) =>
            curr.map((m) =>
              m.id === targetId || m.id === tempAstId
                ? { ...m, id: targetId, content: m.content || `⚠️ 连接失败：${msg}` }
                : m,
            ),
          );
        }
      } finally {
        const finalId = activeAstId;
        if (ctrl.signal.aborted) {
          setMessages((curr) =>
            curr.filter(
              (m) =>
                !(
                  (m.id === finalId || m.id === tempAstId) &&
                  !m.content.trim() &&
                  !(m.actions?.length)
                ),
            ),
          );
        }
        if (abortRef.current === ctrl) {
          abortRef.current = null;
          setStreamingMsgId(null);
          setDispatchingToolName(null);
        }
      }
    },
    [
      botKey,
      executeBotAction,
      jobSummary,
      machineLabel,
      project?.isScratch,
      project?.title,
      recentHomeDigest,
      role,
      selectedModel,
      thread,
      workers,
    ],
  );

  // Convert BotChatMessage[] to native T3 TimelineEntry[] so MessagesTimeline renders natively!
  const { timelineEntries, awaitingFirstToken } = useMemo(() => {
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
  }, [active, messages, streamingMsgId]);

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
    isStreaming: streamingMsgId !== null,
    awaitingFirstToken,
    dispatchingToolName,
    timelineEntries,
    sendFromNativeComposer,
    interrupt,
  };
}

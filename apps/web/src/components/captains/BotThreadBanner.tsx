import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  BrainIcon,
  LayersIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import { ApprovalBannerTray } from "./ApprovalBannerCard";
import { cancelBotSubagent } from "./botChatClient";
import { formatDurationMs, useBotOrchestratorStore } from "./botOrchestrator";
import {
  lookOf,
  parseCaptainGroupName,
  threadKeyOf,
  threadPresence,
  urgentPresence,
} from "./captains.logic";
import { PixelAvatar } from "./PixelAvatar";
import type { BotDirectChatController } from "./useBotDirectChat";

type Thread = EnvironmentThreadShell;
type BannerDrawerKind = "memory" | "tasks" | null;

export interface BotThreadBannerProps {
  readonly thread: Thread;
  readonly directChat: BotDirectChatController;
  readonly onJumpToSource?: ((sessionKey: string) => void) | undefined;
}

/**
 * Permanently pinned ChatGPT-Bots-style centered Bloom Avatar Hero mounted at the top
 * of T3 Code's native ChatView when viewing a Bot home thread.
 */
export function BotThreadBanner(props: BotThreadBannerProps) {
  const { thread, directChat, onJumpToSource } = props;
  const navigate = useNavigate();

  const [openDrawer, setOpenDrawer] = useState<BannerDrawerKind>(null);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [addingMemory, setAddingMemory] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);
  const [cancellingSubagentIds, setCancellingSubagentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const group = thread.group;
  const look = useMemo(
    () => (group ? lookOf(group) : { name: "compass", color: "indigo" as const }),
    [group],
  );
  const role = useMemo(() => (group ? parseCaptainGroupName(group.name).role : ""), [group]);

  const remoteStreaming = useBotOrchestratorStore((state) =>
    directChat.botKey ? state.remoteStreamingByBotKey[directChat.botKey] === true : false,
  );
  const isRemoteStreamingOnly = remoteStreaming && !directChat.isStreaming;

  const modelOptions = useMemo(() => {
    if (
      !directChat.selectedModel ||
      directChat.models.some((model) => model.id === directChat.selectedModel)
    ) {
      return directChat.models;
    }
    return [
      {
        id: directChat.selectedModel,
        label: directChat.selectedModel,
        tag: "",
        supportsTools: true,
      },
      ...directChat.models,
    ];
  }, [directChat.models, directChat.selectedModel]);

  const { workers, subagents, dispatchingToolName } = directChat;

  const activeWorkers = useMemo(() => workers.filter((w) => w.running), [workers]);
  const attentionWorkerCount = useMemo(
    () => activeWorkers.filter((w) => w.status === "attention").length,
    [activeWorkers],
  );
  const activeSubagents = useMemo(
    () => subagents.filter((s) => s.status === "starting" || s.status === "running"),
    [subagents],
  );
  const activeTaskCount = activeWorkers.length + activeSubagents.length;
  const isDispatching = Boolean(dispatchingToolName);

  // Reset transient drawer & inline confirm states whenever the user switches Bots.
  useEffect(() => {
    setOpenDrawer(null);
    setMemoryDraft("");
    setConfirmClear(false);
    setCancellingSubagentIds(new Set());
  }, [directChat.botKey]);

  // Auto-collapse the tasks drawer if all active background tasks finish.
  useEffect(() => {
    if (openDrawer === "tasks" && activeTaskCount === 0 && !isDispatching) {
      setOpenDrawer(null);
    }
  }, [activeTaskCount, isDispatching, openDrawer]);

  // Close open drawer on Escape for frictionless keyboard interruption.
  useEffect(() => {
    if (openDrawer === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenDrawer(null);
        setConfirmClear(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openDrawer]);

  // Live 1s elapsed timer ONLY while the tasks drawer is open and active subagents are visible.
  useEffect(() => {
    if (openDrawer !== "tasks" || activeSubagents.length === 0) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeSubagents.length, openDrawer]);

  const toggleDrawer = useCallback((kind: Exclude<BannerDrawerKind, null>) => {
    setConfirmClear(false);
    setOpenDrawer((curr) => (curr === kind ? null : kind));
  }, []);

  const handleOpenWorker = useCallback(
    (worker: Thread) => {
      setOpenDrawer(null);
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(worker.environmentId, worker.id)),
      });
    },
    [navigate],
  );

  const handleAddMemory = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const fact = memoryDraft.trim();
      if (!fact || addingMemory) return;
      setAddingMemory(true);
      try {
        await directChat.addMemoryFact(fact);
        setMemoryDraft("");
      } catch (err) {
        toastManager.add({
          type: "error",
          title: "添加记忆失败",
          description:
            err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
        });
      } finally {
        setAddingMemory(false);
      }
    },
    [addingMemory, directChat, memoryDraft],
  );

  const handleConfirmClearHistory = useCallback(async () => {
    if (clearingHistory) return;
    setClearingHistory(true);
    try {
      await directChat.clearHistory();
      setConfirmClear(false);
      setOpenDrawer(null);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "清空对话失败",
        description:
          err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
      });
    } finally {
      setClearingHistory(false);
    }
  }, [clearingHistory, directChat]);

  const handleCancelSubagent = useCallback(
    async (subagentId: string) => {
      const botKey = directChat.botKey;
      if (!botKey || cancellingSubagentIds.has(subagentId)) return;
      setCancellingSubagentIds((prev) => {
        const next = new Set(prev);
        next.add(subagentId);
        return next;
      });
      try {
        const res = await cancelBotSubagent(botKey, subagentId);
        if (res.ok) {
          if (res.subagent) {
            useBotOrchestratorStore.getState().mergeSubagent(botKey, res.subagent);
          }
          void directChat.reload({ silent: true });
        } else {
          toastManager.add({
            type: "error",
            title: "取消后台任务失败",
            description: "任务可能已结束或服务暂不可用",
          });
        }
      } finally {
        setCancellingSubagentIds((prev) => {
          if (!prev.has(subagentId)) return prev;
          const next = new Set(prev);
          next.delete(subagentId);
          return next;
        });
      }
    },
    [cancellingSubagentIds, directChat],
  );

  const presence = urgentPresence([
    ...(attentionWorkerCount > 0 ? (["attention"] as const) : []),
    ...(directChat.isStreaming || isRemoteStreamingOnly || activeSubagents.length > 0
      ? (["working"] as const)
      : []),
    ...workers
      .map((w) => threadPresence(w.thread, w.thread.lastVisitedAt ?? undefined))
      .filter((p) => p !== "unread"),
  ]);
  const mood = presence === "working" || presence === "attention" ? presence : "awake";
  const approvalSessionKey = directChat.botKey ?? thread.id;

  return (
    <div
      data-w9-bot-banner="true"
      className="relative z-20 shrink-0 border-border/60 border-b bg-background/95 backdrop-blur-sm select-none"
    >
      <div className="relative mx-auto flex max-w-3xl flex-col items-center justify-center gap-1 px-4 pt-2 pb-3 text-center">
        <PixelAvatar look={look} mood={mood} className="size-14 shrink-0" />
        <div className="min-w-0 max-w-md space-y-0.5">
          <h2 className="truncate font-semibold text-base tracking-tight text-foreground" dir="auto">
            {thread.title}
          </h2>
          {role ? (
            <p className="truncate text-muted-foreground text-xs" dir="auto">
              {role}
            </p>
          ) : null}
        </div>

        <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
          {modelOptions.length > 0 ? (
            <select
              aria-label="快聊模型"
              title="当前 Bot 快聊模型"
              value={directChat.selectedModel}
              onChange={(event) => directChat.setSelectedModel(event.target.value)}
              className="h-6 max-w-[14rem] cursor-pointer rounded-full border border-border/70 bg-muted/40 px-2.5 text-[11px] font-medium text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            >
              {modelOptions.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.tag ? `${model.label} · ${model.tag}` : model.label}
                </option>
              ))}
            </select>
          ) : null}

          {isRemoteStreamingOnly ? (
            <span
              data-w9-remote-streaming="true"
              className="inline-flex h-6 items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 text-[11px] font-medium text-sky-700 dark:text-sky-300"
            >
              <LoaderCircleIcon className="size-3 animate-spin" />
              <span>另一台设备正在回复中…</span>
            </span>
          ) : null}

          {directChat.canRetryLastFailed ? (
            <button
              type="button"
              data-w9-retry-last-failed="true"
              onClick={() => void directChat.retryLastFailed()}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/15 dark:text-amber-300"
            >
              <RotateCwIcon className="size-3" />
              <span>重发上一条</span>
            </button>
          ) : null}

          {directChat.gatewayState === "offline" ? (
            <button
              type="button"
              data-w9-gateway-offline="true"
              onClick={() => void directChat.reload()}
              title={directChat.gatewayError ?? "对话服务已离线"}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-red-500/35 bg-red-500/10 px-2.5 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-500/15 dark:text-red-400"
            >
              <RefreshCwIcon className="size-3" />
              <span>对话服务已离线 · 点击重连</span>
            </button>
          ) : null}

          {isDispatching && activeTaskCount === 0 ? (
            <span
              data-w9-dispatching-pill="true"
              className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-[11px] font-medium text-muted-foreground"
            >
              <LoaderCircleIcon className="size-3 animate-spin" />
              <span>正在派发任务…</span>
            </span>
          ) : null}

          {activeTaskCount > 0 ? (
            <button
              type="button"
              data-w9-tasks-toggle="true"
              aria-expanded={openDrawer === "tasks"}
              onClick={() => toggleDrawer("tasks")}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                attentionWorkerCount > 0
                  ? openDrawer === "tasks"
                    ? "border-amber-500/50 bg-amber-500/20 text-amber-800 dark:text-amber-200"
                    : "border-amber-500/35 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
                  : openDrawer === "tasks"
                    ? "border-foreground/25 bg-accent text-foreground"
                    : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  attentionWorkerCount > 0
                    ? "animate-pulse bg-amber-500"
                    : "animate-pulse bg-emerald-500",
                )}
              />
              <span>
                {attentionWorkerCount > 0
                  ? `${attentionWorkerCount} 待确认`
                  : `后台 ${activeTaskCount} 运行中`}
              </span>
            </button>
          ) : null}

          {isDispatching && activeTaskCount > 0 ? (
            <span
              data-w9-dispatching-pill="true"
              className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-[11px] font-medium text-muted-foreground"
            >
              <LoaderCircleIcon className="size-3 animate-spin" />
              <span>正在派发任务…</span>
            </span>
          ) : null}

          <button
            type="button"
            data-w9-memory-toggle="true"
            aria-expanded={openDrawer === "memory"}
            onClick={() => toggleDrawer("memory")}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-[11px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              openDrawer === "memory"
                ? "border-foreground/25 bg-accent text-foreground"
                : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            <BrainIcon className="size-3" />
            <span>记忆 ({directChat.memory.length})</span>
          </button>
        </div>
      </div>

      {openDrawer === "tasks" && activeTaskCount > 0 ? (
        <div
          data-w9-tasks-drawer="true"
          className="border-border/50 border-t bg-muted/25 px-4 py-2.5 select-text"
        >
          <div className="mx-auto max-w-3xl space-y-1.5">
            {activeWorkers.map((worker) => {
              const isAttention = worker.status === "attention";
              return (
                <button
                  key={threadKeyOf(worker.thread)}
                  type="button"
                  onClick={() => handleOpenWorker(worker.thread)}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      isAttention ? "animate-pulse bg-amber-500" : "animate-pulse bg-emerald-500",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground" dir="auto">
                    {worker.thread.title}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded-full px-1.5 py-0.5 text-[11px] font-medium",
                      isAttention
                        ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                        : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                    )}
                  >
                    {isAttention ? "待确认" : "运行中"}
                  </span>
                  <ArrowUpRightIcon className="size-3 shrink-0 text-muted-foreground" />
                </button>
              );
            })}

            {activeSubagents.map((sub) => {
              const startedMs = Date.parse(sub.startedAt);
              const elapsedMs =
                typeof sub.durationMs === "number" && Number.isFinite(sub.durationMs)
                  ? sub.durationMs
                  : Number.isFinite(startedMs)
                    ? Math.max(0, nowMs - startedMs)
                    : undefined;
              const elapsedText = formatDurationMs(elapsedMs);
              const isCancelling = cancellingSubagentIds.has(sub.subagentId);
              return (
                <div
                  key={sub.subagentId}
                  className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs"
                >
                  <LayersIcon className="size-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <span className="min-w-0 flex-1 truncate text-foreground" dir="auto">
                    {sub.title}
                  </span>
                  {elapsedText ? (
                    <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                      {elapsedText}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    disabled={isCancelling}
                    onClick={() => void handleCancelSubagent(sub.subagentId)}
                    className="inline-flex h-5 shrink-0 cursor-pointer items-center rounded-md border border-border/70 px-2 text-[11px] text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isCancelling ? "取消中…" : "取消"}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {openDrawer === "memory" ? (
        <div
          data-w9-memory-drawer="true"
          className="border-border/50 border-t bg-muted/25 px-4 py-2.5 select-text"
        >
          <div className="mx-auto max-w-3xl space-y-2">
            <form onSubmit={(event) => void handleAddMemory(event)} className="flex items-center gap-1.5">
              <input
                type="text"
                value={memoryDraft}
                onChange={(event) => setMemoryDraft(event.target.value)}
                placeholder="添加一条记忆…"
                aria-label="新增记忆"
                className="h-7 min-w-0 flex-1 rounded-lg border border-border/70 bg-background px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-foreground/30"
              />
              <button
                type="submit"
                disabled={!memoryDraft.trim() || addingMemory}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-foreground px-2.5 font-medium text-background text-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <PlusIcon className="size-3" />
                <span>{addingMemory ? "添加中…" : "添加"}</span>
              </button>
            </form>

            {directChat.memory.length > 0 ? (
              <ul className="max-h-44 space-y-1 overflow-y-auto">
                {directChat.memory.map((fact, idx) => (
                  <li
                    key={`${idx}-${fact.slice(0, 20)}`}
                    className="group flex items-start justify-between gap-2 rounded-lg px-2 py-1 text-xs transition-colors hover:bg-background/70"
                  >
                    <span className="min-w-0 flex-1 break-words text-foreground/90" dir="auto">
                      {fact}
                    </span>
                    <button
                      type="button"
                      aria-label="删除记忆"
                      title="删除这条记忆"
                      onClick={() => void directChat.removeMemoryFact(idx)}
                      className="mt-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-1 text-muted-foreground text-xs">还没有记忆</p>
            )}

            <div className="flex items-center justify-between gap-2 border-border/50 border-t pt-2">
              <span className="text-[11px] text-muted-foreground">
                {directChat.memory.length > 0 ? `共 ${directChat.memory.length} 条` : ""}
              </span>
              {confirmClear ? (
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="text-muted-foreground">确认清空全部快聊记录？</span>
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => void handleConfirmClearHistory()}
                    className="h-6 cursor-pointer rounded-md bg-destructive px-2 font-medium text-destructive-foreground text-[11px] transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {clearingHistory ? "清空中…" : "确认清空"}
                  </button>
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => setConfirmClear(false)}
                    className="h-6 cursor-pointer rounded-md border border-border/70 px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-w9-clear-history-trigger="true"
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2Icon className="size-3" />
                  <span>清空对话</span>
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      <ApprovalBannerTray
        sessionKey={approvalSessionKey}
        className="mx-auto w-full max-w-3xl px-4 pb-2.5"
        onJumpToSource={onJumpToSource}
        onDecided={() => {
          void directChat.reload({ silent: true });
        }}
      />
    </div>
  );
}

/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  LayersIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  RotateCwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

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

export interface BotThreadBannerProps {
  readonly thread: Thread;
  readonly directChat: BotDirectChatController;
  readonly onJumpToSource?: ((sessionKey: string) => void) | undefined;
}

/**
 * Clean centered Bloom Avatar Hero mounted at the top of T3 Code's native ChatView
 * when viewing a Bot home thread. Model selection & Memory live in the native
 * bottom composer; this hero only surfaces transient live status, active background
 * tasks, and pending human approvals when needed.
 */
export function BotThreadBanner(props: BotThreadBannerProps) {
  const { thread, directChat, onJumpToSource } = props;
  const navigate = useNavigate();

  const [tasksOpen, setTasksOpen] = useState(false);
  const [cancellingSubagentIds, setCancellingSubagentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const group = thread.group;
  const look = group ? lookOf(group) : { name: "compass", color: "indigo" as const };
  const role = group ? parseCaptainGroupName(group.name).role : "";

  const remoteStreaming = useBotOrchestratorStore((state) =>
    directChat.botKey ? state.remoteStreamingByBotKey[directChat.botKey] === true : false,
  );
  const isRemoteStreamingOnly = remoteStreaming && !directChat.isStreaming;

  const { workers, subagents, dispatchingToolName, awaitingFirstToken } = directChat;

  const activeWorkers = workers.filter((w) => w.running);
  const attentionWorkerCount = activeWorkers.filter((w) => w.status === "attention").length;
  const activeSubagents = subagents.filter(
    (s) => s.status === "starting" || s.status === "running",
  );
  const activeTaskCount = activeWorkers.length + activeSubagents.length;
  const isDispatching = Boolean(dispatchingToolName);
  const isThinking = awaitingFirstToken && !isDispatching;

  // Reset transient drawer state when switching Bots or when all background tasks finish.
  const [prevBotKey, setPrevBotKey] = useState(directChat.botKey);
  if (prevBotKey !== directChat.botKey) {
    setPrevBotKey(directChat.botKey);
    setTasksOpen(false);
    setCancellingSubagentIds(new Set());
  }
  const effectiveTasksOpen = tasksOpen && (activeTaskCount > 0 || isDispatching);
  if (tasksOpen && !effectiveTasksOpen) {
    setTasksOpen(false);
  }

  // Close tasks drawer on Escape.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers window Escape listener while the tasks drawer is open
  useEffect(() => {
    if (!tasksOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setTasksOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tasksOpen]);

  // Live 1s elapsed timer ONLY while the tasks drawer is open and active subagents are visible.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a 1s interval ticker for active subagent elapsed durations
  useEffect(() => {
    if (!tasksOpen || activeSubagents.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeSubagents.length, tasksOpen]);

  const handleOpenWorker = (worker: Thread) => {
    setTasksOpen(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(worker.environmentId, worker.id)),
    });
  };

  const handleCancelSubagent = async (subagentId: string) => {
    const botKey = directChat.botKey;
    if (!botKey || cancellingSubagentIds.has(subagentId)) return;
    setCancellingSubagentIds((prev) => {
      const next = new Set(prev);
      next.add(subagentId);
      return next;
    });
    await (async () => {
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
    })().finally(() => {
      setCancellingSubagentIds((prev) => {
        if (!prev.has(subagentId)) return prev;
        const next = new Set(prev);
        next.delete(subagentId);
        return next;
      });
    });
  };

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
  const approvalSessionKey = directChat.botKey ?? threadKeyOf(thread);

  const hasStatusPills =
    isRemoteStreamingOnly ||
    directChat.canRetryLastFailed ||
    directChat.gatewayState === "offline" ||
    isDispatching ||
    isThinking ||
    activeTaskCount > 0;

  return (
    <div
      data-w9-bot-banner="true"
      className="relative z-20 shrink-0 border-border/60 border-b bg-background/95 backdrop-blur-sm select-none"
    >
      <div className="relative mx-auto flex max-w-3xl flex-col items-center justify-center gap-1 px-4 pt-2 pb-2.5 text-center">
        <PixelAvatar look={look} mood={mood} className="size-14 shrink-0" />
        <div className="min-w-0 max-w-md space-y-0.5">
          <h2
            className="truncate font-semibold text-base tracking-tight text-foreground"
            dir="auto"
          >
            {thread.title}
          </h2>
          {role ? (
            <p className="truncate text-muted-foreground text-xs" dir="auto">
              {role}
            </p>
          ) : null}
        </div>

        {hasStatusPills ? (
          <div className="mt-1 flex flex-wrap items-center justify-center gap-1.5">
            {isRemoteStreamingOnly ? (
              <span
                data-w9-remote-streaming="true"
                className="inline-flex h-6 items-center gap-1 rounded-full border border-info/30 bg-info/10 px-2.5 text-2xs font-medium text-info-foreground "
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
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-warning/35 bg-warning/10 px-2.5 text-2xs font-medium text-warning-foreground transition-colors hover:bg-warning/15 "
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
                aria-label={directChat.gatewayError ?? "对话服务已离线"}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full border border-destructive/35 bg-destructive/10 px-2.5 text-2xs font-medium text-destructive-foreground transition-colors hover:bg-destructive/15 "
              >
                <RefreshCwIcon className="size-3" />
                <span>对话服务已离线 · 点击重连</span>
              </button>
            ) : null}

            {isDispatching && activeTaskCount === 0 ? (
              <span
                data-w9-dispatching-pill="true"
                className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-2xs font-medium text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3 animate-spin" />
                <span>正在派发任务…</span>
              </span>
            ) : isThinking && activeTaskCount === 0 ? (
              <span
                data-w9-thinking-pill="true"
                className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-2xs font-medium text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3 animate-spin" />
                <span>思考中…</span>
              </span>
            ) : null}

            {activeTaskCount > 0 ? (
              <button
                type="button"
                data-w9-tasks-toggle="true"
                aria-expanded={tasksOpen}
                onClick={() => setTasksOpen((curr) => !curr)}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-2xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  attentionWorkerCount > 0
                    ? tasksOpen
                      ? "border-warning/50 bg-warning/20 text-warning-foreground "
                      : "border-warning/35 bg-warning/10 text-warning-foreground hover:bg-warning/15 "
                    : tasksOpen
                      ? "border-foreground/25 bg-accent text-foreground"
                      : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    attentionWorkerCount > 0
                      ? "animate-pulse bg-warning"
                      : "animate-pulse bg-success",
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
                className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-2xs font-medium text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3 animate-spin" />
                <span>正在派发任务…</span>
              </span>
            ) : isThinking && activeTaskCount > 0 ? (
              <span
                data-w9-thinking-pill="true"
                className="inline-flex h-6 items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-2.5 text-2xs font-medium text-muted-foreground"
              >
                <LoaderCircleIcon className="size-3 animate-spin" />
                <span>思考中…</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {tasksOpen && activeTaskCount > 0 ? (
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
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      isAttention ? "animate-pulse bg-warning" : "animate-pulse bg-success",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground" dir="auto">
                    {worker.thread.title}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-medium",
                      isAttention
                        ? "bg-warning/15 text-warning-foreground "
                        : "bg-success/10 text-success-foreground ",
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
                  <LayersIcon className="size-3 shrink-0 text-success-foreground " />
                  <span className="min-w-0 flex-1 truncate text-foreground" dir="auto">
                    {sub.title}
                  </span>
                  {elapsedText ? (
                    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                      {elapsedText}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    disabled={isCancelling}
                    onClick={() => void handleCancelSubagent(sub.subagentId)}
                    className="inline-flex h-5 shrink-0 cursor-pointer items-center rounded-md border border-border/70 px-2 text-2xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isCancelling ? "取消中…" : "取消"}
                  </button>
                </div>
              );
            })}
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

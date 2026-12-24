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
  type BotChatMessage,
  type BotProactiveReportPayload,
  type BotProactiveReportResult,
  confirmBotWorkerSettled,
  type GatewayBotUpdatedEvent,
  postBotProactiveReport,
  subscribeGatewayEvents,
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
const CATCHUP_WINDOW_MS = 10 * 60 * 1000;
const MAX_DIGEST_CACHE = 120;

const workerDigestCache = new Map<string, WorkerDigest>();
const inFlightLocalReports = new Set<string>();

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

interface BotOrchestratorState {
  readonly unreadBotKeys: ReadonlyArray<string>;
  readonly incomingByBotKey: Readonly<Record<string, ReadonlyArray<BotChatMessage>>>;
  readonly revisionByBotKey: Readonly<Record<string, number>>;
  readonly markBotUnread: (botKey: string) => void;
  readonly markBotRead: (botKey: string) => void;
  readonly pushIncomingMessage: (botKey: string, message: BotChatMessage) => void;
  readonly bumpBotRevision: (botKey: string) => void;
}

export const useBotOrchestratorStore = create<BotOrchestratorState>((set) => ({
  unreadBotKeys: [],
  incomingByBotKey: {},
  revisionByBotKey: {},
  markBotUnread: (botKey) =>
    set((state) =>
      state.unreadBotKeys.includes(botKey)
        ? state
        : { unreadBotKeys: [...state.unreadBotKeys, botKey] },
    ),
  markBotRead: (botKey) =>
    set((state) =>
      state.unreadBotKeys.includes(botKey)
        ? { unreadBotKeys: state.unreadBotKeys.filter((k) => k !== botKey) }
        : state,
    ),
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
      return {
        incomingByBotKey: {
          ...state.incomingByBotKey,
          [botKey]: [...prev.slice(-39), message],
        },
        revisionByBotKey: {
          ...state.revisionByBotKey,
          [botKey]: (state.revisionByBotKey[botKey] ?? 0) + 1,
        },
      };
    }),
  bumpBotRevision: (botKey) =>
    set((state) => ({
      revisionByBotKey: {
        ...state.revisionByBotKey,
        [botKey]: (state.revisionByBotKey[botKey] ?? 0) + 1,
      },
    })),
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
}

/**
 * Pure classification of a Gateway `bot_updated` SSE event.
 *
 * Quiet proactive events (`ev.quiet === true`) are persisted server-side for history but
 * must NEVER push a chat bubble, mark the Dock unread, or raise a toast — they only tell
 * an open Bot view to refresh its projected state.
 */
export function classifyProactiveGatewayEvent(
  ev: GatewayBotUpdatedEvent,
  activeRouteKey: string | null,
): ProactiveGatewayEventDecision {
  if (ev.quiet === true) {
    return { shouldPushMessage: false, shouldNotify: false, shouldBumpRevision: true };
  }
  const hasMessage = Boolean(ev.message);
  return {
    shouldPushMessage: hasMessage,
    shouldNotify: ev.kind === "proactive-report" && ev.botKey !== activeRouteKey,
    shouldBumpRevision: !hasMessage,
  };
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
    !result.deduplicated &&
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
    if (routeThreadKey) {
      useBotOrchestratorStore.getState().markBotRead(routeThreadKey);
    }
  }, [routeThreadKey]);

  // Subscribe to global Gateway SSE push bus (runs once while BloomBotDock is mounted)
  useEffect(() => {
    const handleEvent = (ev: GatewayBotUpdatedEvent) => {
      const store = useBotOrchestratorStore.getState();
      const decision = classifyProactiveGatewayEvent(ev, routeKeyRef.current);
      if (decision.shouldPushMessage && ev.message) {
        store.pushIncomingMessage(ev.botKey, ev.message);
      }
      if (decision.shouldBumpRevision) {
        store.bumpBotRevision(ev.botKey);
      }

      if (decision.shouldNotify) {
        store.markBotUnread(ev.botKey);
        const botThread = threadsRef.current.find((t) => threadKeyOf(t) === ev.botKey);
        const botName = botThread?.title ?? "Bot";
        const workerTitle = ev.workerTitle ? `「${ev.workerTitle}」` : "后台任务";
        const title =
          ev.eventKind === "attention"
            ? `${botName} 需要你确认${workerTitle}`
            : ev.eventKind === "failed"
              ? `${botName} 的${workerTitle}出错了`
              : ev.eventKind === "interrupted"
                ? `${botName} 的${workerTitle}已中断`
                : `${botName} 汇报了${workerTitle}的结果`;
        const description = ev.message?.content
          ? stripMarkdownLinksForToast(ev.message.content)
          : undefined;
        const toastType =
          ev.eventKind === "failed"
            ? "error"
            : ev.eventKind === "attention" || ev.eventKind === "interrupted"
              ? "warning"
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
                    onOpenRef.current(scopeThreadRef(botThread.environmentId, botThread.id));
                  },
                },
              }
            : {}),
        });
      }
    };

    return subscribeGatewayEvents(handleEvent);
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
      const currStatus = normalizeWorkerStatus(candidate);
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

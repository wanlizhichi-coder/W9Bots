import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type BotChatAction,
  type BotChatActionPatchEvent,
  type BotChatMessage,
  type BotProactiveReportResult,
  type BotSubagentRecord,
  type BotUnreadSummaryEntry,
  cancelBotSubagent,
  DEFAULT_FAST_BOT_MODELS,
  DELEGATE_HOME_ATTENTION_FALLBACK,
  DELEGATE_HOME_DISPATCHED_TEXT,
  DELEGATE_HOME_ERROR_FALLBACK,
  describeBotActionChip,
  fetchBotsUnreadSummary,
  type GatewayBotUpdatedEvent,
  subscribeGatewayEvents,
} from "./botChatClient";
import { toastManager } from "../ui/toast";
import {
  applyGatewayEventToOrchestrator,
  bumpRevisionsOnGatewayReconnect,
  buildAvailableProjectsPayload,
  classifyProactiveGatewayEvent,
  createGatewayEventsSubscriptionBridge,
  EXECUTABLE_BOT_ACTION_NAMES,
  extractBotLatestPreview,
  formatBotMessageMarkdown,
  formatDurationMs,
  hasRunningChildSubagents,
  ingestGatewayEventIntoStore,
  mergeActionPatchMonotonic,
  mergeBotActionPatches,
  mergeBotMessageActionsOnDone,
  mergeSubagentRecords,
  normalizeWorkerStatus,
  PENDING_ACTION_COMPENSATION_MAX_AGE_MS,
  pickCompensatablePendingActions,
  REMOTE_STREAMING_TTL_MS,
  reportBotChatReadIfNeeded,
  reportAndAutoSettleWorker,
  useBotOrchestratorStore,
  type WorkerDigest,
} from "./botOrchestrator";
import {
  type CachedLiveBrowserEntry,
  canReuseInFlightBrowserRead,
  claimNextCacheWriteSeq,
  isCachedLiveBrowserEntryFresh,
  LIVE_BROWSER_CONTEXT_TTL_MS,
  pickReusableCachedImages,
  resolveLiveScreenshotNeed,
  shouldCommitCacheWriteSeq,
} from "./botPreviewContext";
import { captainGroup, captainGroupId, threadKeyOf } from "./captains.logic";
import { isDisallowedBotModel } from "./defaultModel";

const NOW = "2026-12-24T05:30:00.000Z";

function makeThread(overrides: Partial<Record<string, unknown>> = {}): EnvironmentThreadShell {
  const id = ThreadId.make(String(overrides.id ?? "worker-1"));
  const environmentId = EnvironmentId.make(String(overrides.environmentId ?? "env-client"));
  return {
    id,
    environmentId,
    projectId: ProjectId.make("proj-w9"),
    title: "后台子线程任务",
    group: {
      id: "captain-bot-home-1",
      name: "Stationer: Chief of Staff",
      icon: { kind: "lucide", name: "compass", color: "indigo" },
    },
    lineage: { parentThreadId: null, relationshipToParent: null },
    delegatedFrom: null,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    lastVisitedAt: NOW,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    pendingBackgroundTasks: [],
    connectionPhase: "connected",
    remoteWorking: false,
    blockedOnThreadWait: false,
    latestRun: {
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
    },
    runtime: { status: "ready", lastError: null, lastErrorClass: null },
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as unknown as EnvironmentThreadShell;
}

const SAMPLE_DIGEST: WorkerDigest = {
  latestAssistantReply: "任务已完成，测试全部通过。",
  latestError: "",
  pendingSummary: "",
  recentToolsSummary: "",
  updatedAt: NOW,
};

describe("normalizeWorkerStatus", () => {
  it("classifies completed, failed, interrupted, cancelled, attention, working, and idle accurately", () => {
    expect(normalizeWorkerStatus(makeThread())).toBe("completed");
    expect(
      normalizeWorkerStatus(
        makeThread({
          latestRun: { runId: RunId.make("r-int"), status: "interrupted", completedAt: NOW },
        }),
      ),
    ).toBe("interrupted");
    expect(
      normalizeWorkerStatus(
        makeThread({
          latestRun: { runId: RunId.make("r-can"), status: "cancelled", completedAt: NOW },
        }),
      ),
    ).toBe("interrupted");
    expect(
      normalizeWorkerStatus(
        makeThread({
          latestRun: { runId: RunId.make("r-rb"), status: "rolled_back", completedAt: NOW },
        }),
      ),
    ).toBe("interrupted");
    expect(
      normalizeWorkerStatus(
        makeThread({
          runtime: { status: "failed", lastError: "boom", lastErrorClass: null },
          latestRun: { runId: RunId.make("r-fail"), status: "failed", completedAt: NOW },
        }),
      ),
    ).toBe("failed");
    expect(
      normalizeWorkerStatus(
        makeThread({
          runtime: { status: "failed", lastError: "rate limited", lastErrorClass: "usage_limit" },
        }),
      ),
    ).toBe("failed");
    expect(
      normalizeWorkerStatus(
        makeThread({
          hasPendingApprovals: true,
        }),
      ),
    ).toBe("attention");
    expect(
      normalizeWorkerStatus(
        makeThread({
          runtime: { status: "running", lastError: null, lastErrorClass: null },
          latestRun: { runId: RunId.make("r-run"), status: "running", completedAt: null },
        }),
      ),
    ).toBe("working");
    expect(
      normalizeWorkerStatus(
        makeThread({
          latestRun: null,
        }),
      ),
    ).toBe("idle");
  });
});

describe("reportAndAutoSettleWorker", () => {
  it("settles target worker routed to its environmentId ONLY when completed + report ok + clientFallbackAllowed", async () => {
    const worker = makeThread({ id: "worker-remote-1", environmentId: "env-macbook" });
    const postReport = vi.fn(async (): Promise<BotProactiveReportResult> => ({
      ok: true,
      deduplicated: false,
      autoSettle: {
        attempted: false,
        settled: false,
        skippedReason: "t3_mcp_unconfigured",
        clientFallbackAllowed: true,
      },
    }));
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));
    const confirmSettled = vi.fn(async () => true);

    const out = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "worker-report:worker-remote-1:run-1:completed",
      eventKind: "completed",
      worker,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport,
      settleThread,
      confirmSettled,
    });

    expect(out.clientSettled).toBe(true);
    expect(settleThread).toHaveBeenCalledTimes(1);
    expect(settleThread).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-macbook"),
      input: { threadId: ThreadId.make("worker-remote-1") },
    });
    expect(confirmSettled).toHaveBeenCalledWith("env-server:bot-home-1", {
      reportId: "worker-report:worker-remote-1:run-1:completed",
      threadId: ThreadId.make("worker-remote-1"),
      environmentId: EnvironmentId.make("env-macbook"),
      runId: RunId.make("run-1"),
    });
  });

  it("does NOT double-settle when Gateway already settled", async () => {
    const worker = makeThread();
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));

    const outSettled = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-already-settled",
      eventKind: "completed",
      worker,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: false,
        autoSettle: { attempted: true, settled: true, via: "t3-mcp", clientFallbackAllowed: false },
      }),
      settleThread,
    });
    expect(outSettled.clientSettled).toBe(false);
    expect(settleThread).not.toHaveBeenCalled();
  });

  it("still runs client fallback settle when a deduplicated report was NOT settled and Gateway allows fallback", async () => {
    const worker = makeThread({ id: "worker-dup-1", environmentId: "env-macbook" });
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));
    const confirmSettled = vi.fn(async () => true);

    const outDup = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-dup",
      eventKind: "completed",
      worker,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: true,
        autoSettle: { attempted: false, settled: false, clientFallbackAllowed: true },
      }),
      settleThread,
      confirmSettled,
    });
    expect(outDup.result?.deduplicated).toBe(true);
    expect(outDup.clientSettled).toBe(true);
    expect(settleThread).toHaveBeenCalledTimes(1);
    expect(settleThread).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-macbook"),
      input: { threadId: ThreadId.make("worker-dup-1") },
    });
    expect(confirmSettled).toHaveBeenCalledTimes(1);
    expect(confirmSettled).toHaveBeenCalledWith("env-server:bot-home-1", {
      reportId: "rep-dup",
      threadId: ThreadId.make("worker-dup-1"),
      environmentId: EnvironmentId.make("env-macbook"),
      runId: RunId.make("run-1"),
    });
  });

  it("NEVER settles a Bot home thread (worker.group.id === captainGroupId(worker.id)) even when everything else allows it", async () => {
    const homeId = ThreadId.make("bot-home-solo");
    const homeThread = makeThread({
      id: homeId,
      environmentId: "env-server",
      group: captainGroup(homeId, {
        name: "Stationer",
        role: "Chief of Staff",
        look: { name: "compass", color: "indigo" },
        section: null,
      }),
    });
    expect(homeThread.group?.id).toBe(captainGroupId(homeId));
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));
    const postReport = vi.fn(async (): Promise<BotProactiveReportResult> => ({
      ok: true,
      deduplicated: false,
      autoSettle: { attempted: false, settled: false, clientFallbackAllowed: true },
    }));

    const out = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-solo",
      reportId: "rep-home-solo",
      eventKind: "completed",
      worker: homeThread,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport,
      settleThread,
    });

    expect(postReport).toHaveBeenCalledTimes(1);
    expect(out.result?.ok).toBe(true);
    expect(out.clientSettled).toBe(false);
    expect(settleThread).not.toHaveBeenCalled();
  });

  it("NEVER settles on report failure, failed/attention event, bot home thread, or ineligible thread", async () => {
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));

    // 1. Report failed
    await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-net-err",
      eventKind: "completed",
      worker: makeThread(),
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => null,
      settleThread,
    });

    // 2. Failed event
    await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-fail",
      eventKind: "failed",
      worker: makeThread({ latestRun: { runId: RunId.make("r-f"), status: "failed" } }),
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: false,
        autoSettle: { attempted: false, settled: false, clientFallbackAllowed: true },
      }),
      settleThread,
    });

    // 3. Gateway did not authorize clientFallbackAllowed (ordinary / non-dispatched thread)
    await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-ord",
      eventKind: "completed",
      worker: makeThread(),
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: false,
        autoSettle: {
          attempted: false,
          settled: false,
          skippedReason: "not_dispatched_worker",
          clientFallbackAllowed: false,
        },
      }),
      settleThread,
    });

    // 4. Bot home thread guard
    const homeId = ThreadId.make("bot-home-1");
    const homeThread = makeThread({
      id: homeId,
      group: captainGroup(homeId, {
        name: "Stationer",
        role: "Chief of Staff",
        look: { name: "compass", color: "indigo" },
        section: null,
      }),
    });
    await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-home",
      eventKind: "completed",
      worker: homeThread,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: false,
        autoSettle: { attempted: false, settled: false, clientFallbackAllowed: true },
      }),
      settleThread,
    });

    expect(settleThread).not.toHaveBeenCalled();
  });

  it("catches settle errors cleanly, logs error, and preserves completed report result", async () => {
    const errors: unknown[] = [];
    const logger = { error: (...args: unknown[]) => errors.push(args) };

    const out = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "rep-throw",
      eventKind: "completed",
      worker: makeThread(),
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport: async () => ({
        ok: true,
        deduplicated: false,
        autoSettle: { attempted: false, settled: false, clientFallbackAllowed: true },
      }),
      settleThread: async () => {
        throw new Error("ws disconnected");
      },
      logger,
    });

    expect(out.result?.ok).toBe(true);
    expect(out.clientSettled).toBe(false);
    expect(errors.length).toBe(1);
  });

  it("still runs client fallback auto-settle when Gateway returns a quiet report (message: null, quiet: true)", async () => {
    const worker = makeThread({ id: "worker-quiet-1", environmentId: "env-macbook" });
    const postReport = vi.fn(async (): Promise<BotProactiveReportResult> => ({
      ok: true,
      deduplicated: false,
      quiet: true,
      message: null,
      autoSettle: {
        attempted: false,
        settled: false,
        skippedReason: "t3_mcp_unconfigured",
        clientFallbackAllowed: true,
      },
    }));
    const settleThread = vi.fn(async () => ({ _tag: "Success" as const }));
    const confirmSettled = vi.fn(async () => true);

    const out = await reportAndAutoSettleWorker({
      botKey: "env-server:bot-home-1",
      reportId: "worker-report:worker-quiet-1:run-1:completed",
      eventKind: "completed",
      worker,
      digest: SAMPLE_DIGEST,
      botContext: { name: "Stationer", role: "Chief of Staff" },
      postReport,
      settleThread,
      confirmSettled,
    });

    expect(out.result?.ok).toBe(true);
    expect(out.result?.quiet).toBe(true);
    expect(out.result?.message).toBeNull();
    expect(out.clientSettled).toBe(true);
    expect(settleThread).toHaveBeenCalledTimes(1);
    expect(settleThread).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-macbook"),
      input: { threadId: ThreadId.make("worker-quiet-1") },
    });
    expect(confirmSettled).toHaveBeenCalledTimes(1);
    expect(confirmSettled).toHaveBeenCalledWith("env-server:bot-home-1", {
      reportId: "worker-report:worker-quiet-1:run-1:completed",
      threadId: ThreadId.make("worker-quiet-1"),
      environmentId: EnvironmentId.make("env-macbook"),
      runId: RunId.make("run-1"),
    });
  });
});

describe("classifyProactiveGatewayEvent", () => {
  const sampleMessage: BotChatMessage = {
    id: "msg-proactive-1",
    role: "assistant",
    content: "后台任务已完成。",
    createdAt: NOW,
  };

  it("quiet proactive report never pushes, notifies, or marks unread — even for an off-screen Bot — and only bumps revision", () => {
    const ev: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "proactive-report",
      eventKind: "completed",
      quiet: true,
      message: null,
      workerTitle: "后台子线程任务",
    };
    expect(classifyProactiveGatewayEvent(ev, "env-server:other-bot")).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
      shouldMarkUnread: false,
    });
    expect(classifyProactiveGatewayEvent(ev, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
      shouldMarkUnread: false,
    });
  });

  it("reconnected never pushes a message, never raises a toast, and never bumps a per-bot revision", () => {
    const ev: GatewayBotUpdatedEvent = { botKey: "*", kind: "reconnected" };
    expect(classifyProactiveGatewayEvent(ev, "env-server:other-bot")).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    expect(classifyProactiveGatewayEvent(ev, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    // Even a malformed reconnected frame carrying a message must not be pushed or toasted.
    const withMessage: GatewayBotUpdatedEvent = {
      botKey: "*",
      kind: "reconnected",
      message: sampleMessage,
    };
    expect(classifyProactiveGatewayEvent(withMessage, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
  });

  it("non-quiet off-screen proactive report with a message pushes the message and notifies without a redundant revision bump", () => {
    const ev: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "proactive-report",
      eventKind: "attention",
      message: sampleMessage,
      workerTitle: "后台子线程任务",
    };
    expect(classifyProactiveGatewayEvent(ev, "env-server:other-bot")).toEqual({
      shouldPushMessage: true,
      shouldNotify: true,
      shouldBumpRevision: false,
      shouldMarkUnread: true,
    });
  });

  it("active-screen proactive report pushes the message but does NOT notify", () => {
    const ev: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "proactive-report",
      eventKind: "completed",
      message: sampleMessage,
    };
    expect(classifyProactiveGatewayEvent(ev, "env-server:bot-home-1")).toEqual({
      shouldPushMessage: true,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
  });

  it("normal chat event never notifies (and bumps revision when it carries no message)", () => {
    const withMessage: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "chat",
      message: sampleMessage,
    };
    expect(classifyProactiveGatewayEvent(withMessage, null)).toEqual({
      shouldPushMessage: true,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: true,
    });
    expect(classifyProactiveGatewayEvent(withMessage, "env-server:bot-home-1")).toEqual({
      shouldPushMessage: true,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    const withoutMessage: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "chat",
    };
    expect(classifyProactiveGatewayEvent(withoutMessage, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
      shouldMarkUnread: false,
    });
    const chatQuiet: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "chat",
      quiet: true,
      message: sampleMessage,
    };
    expect(classifyProactiveGatewayEvent(chatQuiet, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
      shouldMarkUnread: false,
    });
  });

  it("read never pushes, notifies, bumps revision, or marks unread — even when malformed with a message", () => {
    const ev: GatewayBotUpdatedEvent = { botKey: "env-server:bot-home-1", kind: "read" };
    expect(classifyProactiveGatewayEvent(ev, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    expect(classifyProactiveGatewayEvent(ev, "env-server:other-bot")).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    const withMessage: GatewayBotUpdatedEvent = { ...ev, message: sampleMessage };
    expect(classifyProactiveGatewayEvent(withMessage, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
  });
});

describe("SSE bot_updated kind=read (cross-Mac read-marker sync)", () => {
  const botKey = "env-server:read-sync-bot";

  it("clears unreadBotKeys for the Bot, never raises a Toast, and never triggers a reload (revision bump)", () => {
    const store = useBotOrchestratorStore.getState();
    store.markBotUnread(botKey);
    expect(useBotOrchestratorStore.getState().unreadBotKeys).toContain(botKey);
    const revisionBefore = useBotOrchestratorStore.getState().revisionByBotKey[botKey] ?? 0;
    const incomingBefore = useBotOrchestratorStore.getState().incomingByBotKey[botKey] ?? [];
    const toastSpy = vi.spyOn(toastManager, "add");
    const onOpen = vi.fn();
    try {
      applyGatewayEventToOrchestrator(
        {
          botKey,
          kind: "read",
          message: {
            id: "msg-malformed-read",
            role: "assistant",
            content: "ignored",
            createdAt: NOW,
          },
        },
        { activeRouteKey: null, threads: [], onOpen },
      );
      const state = useBotOrchestratorStore.getState();
      expect(state.unreadBotKeys).not.toContain(botKey);
      expect(toastSpy).not.toHaveBeenCalled();
      expect(state.revisionByBotKey[botKey] ?? 0).toBe(revisionBefore);
      expect(state.incomingByBotKey[botKey] ?? []).toEqual(incomingBefore);
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      toastSpy.mockRestore();
    }
  });

  it("ingestGatewayEventIntoStore also clears unread for kind=read without pushing the message", () => {
    const store = useBotOrchestratorStore.getState();
    store.markBotUnread(botKey);
    expect(useBotOrchestratorStore.getState().unreadBotKeys).toContain(botKey);
    ingestGatewayEventIntoStore({
      botKey,
      kind: "read",
      quiet: true,
      message: { id: "msg-read-ignored", role: "assistant", content: "ignored", createdAt: NOW },
    });
    const state = useBotOrchestratorStore.getState();
    expect(state.unreadBotKeys).not.toContain(botKey);
    expect(state.incomingByBotKey[botKey] ?? []).toEqual([]);
  });

  it("advances the read watermark for each new message and deduplicates repeats", async () => {
    const key = "env-server:read-report-advance";
    const fetchSpy = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      expect(await reportBotChatReadIfNeeded(key, "msg-1")).toBe(true);
      expect(await reportBotChatReadIfNeeded(key, "msg-2")).toBe(true);
      expect(await reportBotChatReadIfNeeded(key, "msg-2")).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0]?.[0]).toContain(`/api/bots/${encodeURIComponent(key)}/read`);
      expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
        body: JSON.stringify({ lastReadMessageId: "msg-1" }),
      });
      expect(fetchSpy.mock.calls[1]?.[1]).toMatchObject({
        body: JSON.stringify({ lastReadMessageId: "msg-2" }),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isDisallowedBotModel", () => {
  it("blocks fable 5.2 and all spacing/hyphen/provider variants consistently with Gateway", () => {
    expect(isDisallowedBotModel("claude-fable-5-2")).toBe(true);
    expect(isDisallowedBotModel("fable 5.2")).toBe(true);
    expect(isDisallowedBotModel("fable  5.2")).toBe(true);
    expect(isDisallowedBotModel("fable5.2")).toBe(true);
    expect(isDisallowedBotModel("fable-5-2-preview")).toBe(true);
    expect(isDisallowedBotModel("anthropic/fable-5.2-fast")).toBe(true);
    expect(isDisallowedBotModel("gpt-6.2-sol")).toBe(false);
    expect(isDisallowedBotModel("claude-sonnet-5-6")).toBe(false);
  });
});

function makeAction(overrides: Partial<BotChatAction> = {}): BotChatAction {
  return {
    id: "act-1",
    name: "spawn_subagent",
    args: { title: "查一下登录报错" },
    status: "pending",
    ...overrides,
  };
}

function makeSubagent(overrides: Partial<BotSubagentRecord> = {}): BotSubagentRecord {
  return {
    subagentId: "subagent_1",
    botKey: "env-server:bot-home-1",
    title: "查一下登录报错",
    brief: "检查登录报错原因",
    status: "starting",
    agent: "codex",
    model: "gpt-6.3-astra",
    targetMachine: "Mac mini Server",
    cwd: "/workspace/w9bots",
    readOnly: true,
    timeoutSec: 600,
    startedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("DEFAULT_FAST_BOT_MODELS", () => {
  it("exposes a non-empty, unique curated model list (including gpt-6.3-astra, claude-opus-5-6, gemini-4-neon) with no disallowed models and supportsTools enabled", () => {
    expect(DEFAULT_FAST_BOT_MODELS.length).toBeGreaterThanOrEqual(1);
    const ids = DEFAULT_FAST_BOT_MODELS.map((model) => model.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("gpt-6.3-astra");
    expect(ids).toContain("claude-opus-5-6");
    expect(ids).toContain("gemini-4-neon");
    expect(ids.some((id) => isDisallowedBotModel(id))).toBe(false);
    expect(DEFAULT_FAST_BOT_MODELS.every((model) => model.supportsTools === true)).toBe(true);
  });
});

describe("mergeActionPatchMonotonic", () => {
  it("never downgrades terminal statuses via late pending/dispatched/running patches, while merging other metadata", () => {
    const terminalDone = makeAction({ status: "done", note: "已完成" });
    const lateRunning = mergeActionPatchMonotonic(terminalDone, {
      status: "running",
      subagentId: "subagent_1",
      durationMs: 1200,
    });
    expect(lateRunning.status).toBe("done");
    expect(lateRunning.note).toBe("已完成");
    expect(lateRunning.subagentId).toBe("subagent_1");
    expect(lateRunning.durationMs).toBe(1200);

    for (const terminal of ["done", "error", "timeout", "cancelled"] as const) {
      for (const stale of ["pending", "dispatched", "running"] as const) {
        const merged = mergeActionPatchMonotonic(makeAction({ status: terminal }), {
          status: stale,
        });
        expect(merged.status).toBe(terminal);
      }
    }
  });

  it("allows monotonic forward progress pending -> dispatched -> running -> done", () => {
    expect(
      mergeActionPatchMonotonic(makeAction({ status: "pending" }), { status: "dispatched" }).status,
    ).toBe("dispatched");
    expect(
      mergeActionPatchMonotonic(makeAction({ status: "dispatched" }), { status: "running" }).status,
    ).toBe("running");
    const done = mergeActionPatchMonotonic(makeAction({ status: "running" }), {
      status: "done",
      note: "ok",
    });
    expect(done.status).toBe("done");
    expect(done.note).toBe("ok");
  });
});

describe("mergeBotActionPatches", () => {
  it("applies patches monotonically, filters by messageId when provided, and ignores unrelated actions", () => {
    const actions = [
      makeAction({ id: "a1", status: "dispatched" }),
      makeAction({ id: "a2", status: "pending", name: "dispatch_task" }),
    ];
    const patches: BotChatActionPatchEvent[] = [
      {
        messageId: "m1",
        actionId: "a1",
        patch: { status: "done", note: "完成", durationMs: 2000 },
      },
      { messageId: "m1", actionId: "a1", patch: { status: "running" } },
      {
        messageId: "m1",
        actionId: "a2",
        patch: { status: "dispatched", linkedThreadId: "t-1" },
      },
      { messageId: "m2", actionId: "a1", patch: { status: "pending", note: "错误消息" } },
      { messageId: "m1", actionId: "missing", patch: { status: "done" } },
    ];
    const merged = mergeBotActionPatches(actions, patches, "m1");
    expect(merged[0]).toMatchObject({
      id: "a1",
      status: "done",
      note: "完成",
      durationMs: 2000,
    });
    expect(merged[1]).toMatchObject({ id: "a2", status: "dispatched", linkedThreadId: "t-1" });
    expect(merged).toHaveLength(2);

    const allMessages = mergeBotActionPatches(actions, patches);
    expect(allMessages[0]!.status).toBe("done");
  });
});

describe("useBotOrchestratorStore action patches & subagents", () => {
  it("applyActionPatch ignores incomplete patches, merges monotonically, and clears on clearActionPatches", () => {
    const botKey = "env-server:patch-bot-1";
    const store = useBotOrchestratorStore.getState();
    store.applyActionPatch(botKey, { messageId: "", actionId: "a1", patch: { status: "done" } });
    expect(useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey]).toBeUndefined();
    store.applyActionPatch(botKey, { messageId: "m1", actionId: "", patch: { status: "done" } });
    expect(useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey]).toBeUndefined();

    store.applyActionPatch(botKey, {
      messageId: "m1",
      actionId: "a1",
      patch: { status: "done", note: "ok" },
    });
    store.applyActionPatch(botKey, {
      messageId: "m1",
      actionId: "a1",
      patch: { status: "pending", durationMs: 500 },
    });
    const patches = useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey] ?? [];
    expect(patches).toHaveLength(1);
    expect(patches[0]!.patch).toMatchObject({
      status: "done",
      note: "ok",
      durationMs: 500,
    });

    store.clearActionPatches(botKey);
    expect(useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey]).toBeUndefined();
  });

  it("mergeSubagent and setSubagents preserve terminal subagent states", () => {
    const botKey = "env-server:subagent-bot-1";
    const store = useBotOrchestratorStore.getState();
    const terminal = makeSubagent({
      botKey,
      subagentId: "s-store-1",
      status: "completed",
      updatedAt: "2026-12-24T05:31:00.000Z",
    });
    store.setSubagents(botKey, [terminal]);
    store.mergeSubagent(
      botKey,
      makeSubagent({
        botKey,
        subagentId: "s-store-1",
        status: "running",
        updatedAt: "2026-12-24T05:32:00.000Z",
      }),
    );
    const stored = useBotOrchestratorStore.getState().subagentsByBotKey[botKey] ?? [];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe("completed");
  });

  it("setSubagents advances running -> completed/failed/timeout/cancelled and legacy done/error without getting stuck", () => {
    const terminals = ["completed", "failed", "timeout", "cancelled", "done", "error"] as const;
    for (const terminal of terminals) {
      const botKey = `env-server:subagent-advance-${terminal}`;
      useBotOrchestratorStore.getState().setSubagents(botKey, [
        makeSubagent({
          botKey,
          subagentId: "s-store-advance",
          status: "running",
          updatedAt: "2026-12-24T05:30:00.000Z",
        }),
      ]);
      useBotOrchestratorStore.getState().setSubagents(botKey, [
        makeSubagent({
          botKey,
          subagentId: "s-store-advance",
          status: terminal,
          updatedAt: "2026-12-24T05:31:00.000Z",
          finishedAt: "2026-12-24T05:31:00.000Z",
        }),
      ]);
      let stored = useBotOrchestratorStore.getState().subagentsByBotKey[botKey] ?? [];
      expect(stored[0]!.status).toBe(terminal);

      // Late stale running from a subsequent snapshot must not regress the terminal record.
      useBotOrchestratorStore.getState().setSubagents(botKey, [
        makeSubagent({
          botKey,
          subagentId: "s-store-advance",
          status: "running",
          updatedAt: "2026-12-24T05:40:00.000Z",
        }),
      ]);
      stored = useBotOrchestratorStore.getState().subagentsByBotKey[botKey] ?? [];
      expect(stored[0]!.status).toBe(terminal);
    }
  });
});

describe("onAction pre-merge with earlier SSE actionPatch", () => {
  it("folds an actionPatch that arrived before event: action into the incoming action", () => {
    const botKey = "env-server:onaction-race-bot-1";
    const store = useBotOrchestratorStore.getState();
    store.clearActionPatches(botKey);
    store.applyActionPatch(botKey, {
      messageId: "msg-assistant-1",
      actionId: "act-race-1",
      patch: { status: "done", durationMs: 2500, note: "子代理已完成" },
    });
    const incoming = makeAction({ id: "act-race-1", status: "running" });
    const latestPatches = useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey] ?? [];
    const mergedAction = mergeBotActionPatches([incoming], latestPatches)[0] ?? incoming;
    expect(mergedAction).toMatchObject({
      id: "act-race-1",
      status: "done",
      durationMs: 2500,
      note: "子代理已完成",
    });

    // A stale patch arriving afterwards must not downgrade the already pre-merged terminal action.
    store.applyActionPatch(botKey, {
      messageId: "msg-assistant-1",
      actionId: "act-race-1",
      patch: { status: "running" },
    });
    const afterStale = mergeBotActionPatches(
      [mergedAction],
      useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey] ?? [],
    )[0];
    expect(afterStale?.status).toBe("done");

    // Without any earlier patch, the incoming action is passed through unchanged.
    const untouched = mergeBotActionPatches(
      [makeAction({ id: "act-race-2", status: "pending" })],
      useBotOrchestratorStore.getState().actionPatchesByBotKey[botKey] ?? [],
    )[0];
    expect(untouched?.status).toBe("pending");
    store.clearActionPatches(botKey);
  });
});

describe("mergeBotMessageActionsOnDone", () => {
  it("reconciles local actions with done.message actions and live patches without downgrading terminal states", () => {
    const local = [
      makeAction({ id: "a1", status: "dispatched", subagentId: "subagent_1" }),
      makeAction({ id: "local-only", status: "pending" }),
    ];
    const doneActions = [
      makeAction({ id: "a1", status: "dispatched" }),
      makeAction({ id: "a2", status: "done", note: "完成" }),
    ];
    const patches: BotChatActionPatchEvent[] = [
      {
        messageId: "m1",
        actionId: "a1",
        patch: { status: "done", note: "子代理完成", durationMs: 3000 },
      },
      { messageId: "m1", actionId: "a1", patch: { status: "dispatched" } },
    ];
    const merged = mergeBotMessageActionsOnDone(local, doneActions, patches);
    expect(merged.map((a) => a.id)).toEqual(["a1", "a2", "local-only"]);
    expect(merged[0]).toMatchObject({
      id: "a1",
      status: "done",
      note: "子代理完成",
      durationMs: 3000,
      subagentId: "subagent_1",
    });
    expect(merged[1]).toMatchObject({ id: "a2", status: "done", note: "完成" });
  });
});

describe("mergeSubagentRecords", () => {
  it("protects terminal records from stale starting/running overwrites and sorts by latest update", () => {
    const older = makeSubagent({
      subagentId: "s1",
      status: "running",
      updatedAt: "2026-12-24T05:30:00.000Z",
    });
    const done = makeSubagent({
      subagentId: "s1",
      status: "completed",
      summary: "完成",
      updatedAt: "2026-12-24T05:31:00.000Z",
      finishedAt: "2026-12-24T05:31:00.000Z",
    });
    const newer = makeSubagent({
      subagentId: "s2",
      status: "running",
      updatedAt: "2026-12-24T05:32:00.000Z",
    });
    const stale = makeSubagent({
      subagentId: "s1",
      status: "starting",
      updatedAt: "2026-12-24T05:33:00.000Z",
    });
    const merged = mergeSubagentRecords(mergeSubagentRecords([older], done), [newer, stale]);
    expect(merged.map((item) => item.subagentId)).toEqual(["s2", "s1"]);
    const s1 = merged.find((item) => item.subagentId === "s1");
    expect(s1?.status).toBe("completed");
    expect(s1?.summary).toBe("完成");
  });

  it("protects failed/timeout/cancelled records from running downgrade", () => {
    for (const terminal of ["failed", "timeout", "cancelled"] as const) {
      const base = makeSubagent({
        status: terminal,
        updatedAt: "2026-12-24T05:35:00.000Z",
      });
      const merged = mergeSubagentRecords(
        [base],
        makeSubagent({ status: "running", updatedAt: "2026-12-24T05:36:00.000Z" }),
      );
      expect(merged[0]!.status).toBe(terminal);
    }
  });

  it("advances running -> terminal for every canonical terminal and legacy done/error status", () => {
    const terminals = ["completed", "failed", "timeout", "cancelled", "done", "error"] as const;
    for (const terminal of terminals) {
      const running = makeSubagent({
        subagentId: "s-advance",
        status: "running",
        updatedAt: "2026-12-24T05:30:00.000Z",
      });
      const finished = makeSubagent({
        subagentId: "s-advance",
        status: terminal,
        summary: `ended:${terminal}`,
        updatedAt: "2026-12-24T05:31:00.000Z",
        finishedAt: "2026-12-24T05:31:00.000Z",
      });
      const advanced = mergeSubagentRecords([running], finished);
      expect(advanced).toHaveLength(1);
      expect(advanced[0]!.status).toBe(terminal);
      expect(advanced[0]!.summary).toBe(`ended:${terminal}`);

      // A late `running`/`starting` update (even with a newer timestamp) must never resurrect it.
      for (const staleStatus of ["running", "starting"] as const) {
        const afterStale = mergeSubagentRecords(
          advanced,
          makeSubagent({
            subagentId: "s-advance",
            status: staleStatus,
            updatedAt: "2026-12-24T05:40:00.000Z",
          }),
        );
        expect(afterStale[0]!.status).toBe(terminal);
        expect(afterStale[0]!.summary).toBe(`ended:${terminal}`);
      }
    }
  });

  it("treats legacy done/error records as terminal so stale running cannot overwrite them", () => {
    for (const legacy of ["done", "error"] as const) {
      const base = makeSubagent({
        subagentId: `s-legacy-${legacy}`,
        status: legacy,
        updatedAt: "2026-12-24T05:35:00.000Z",
      });
      const merged = mergeSubagentRecords(
        [base],
        makeSubagent({
          subagentId: `s-legacy-${legacy}`,
          status: "running",
          updatedAt: "2026-12-24T05:36:00.000Z",
        }),
      );
      expect(merged[0]!.status).toBe(legacy);
    }
  });
});

describe("ingestGatewayEventIntoStore", () => {
  it("ingests subagent-updated events into the store", () => {
    const botKey = "env-server:ingest-bot-1";
    const record = makeSubagent({
      botKey,
      subagentId: "s-ingest-1",
      status: "running",
    });
    ingestGatewayEventIntoStore({
      botKey,
      kind: "subagent-updated",
      source: "subagent",
      subagentId: record.subagentId,
      subagent: record,
    });
    const stored = useBotOrchestratorStore.getState().subagentsByBotKey[botKey] ?? [];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ subagentId: "s-ingest-1", status: "running" });
  });

  it("ingests proactive-report source=subagent with message, subagent and actionPatch", () => {
    const botKey = "env-server:ingest-bot-2";
    const record = makeSubagent({
      botKey,
      subagentId: "s-ingest-2",
      status: "completed",
      updatedAt: "2026-12-24T05:40:00.000Z",
    });
    const message: BotChatMessage = {
      id: "msg-subagent-1",
      role: "assistant",
      content: "后台子代理已完成。",
      createdAt: NOW,
      meta: {
        proactive: true,
        source: "subagent",
        subagentId: "s-ingest-2",
        status: "completed",
        eventKind: "completed",
      },
    };
    const actionPatch: BotChatActionPatchEvent = {
      messageId: "m-source",
      actionId: "act-source",
      patch: { status: "done", note: "子代理完成", durationMs: 4200, finishedAt: NOW },
    };
    ingestGatewayEventIntoStore({
      botKey,
      kind: "proactive-report",
      source: "subagent",
      eventKind: "completed",
      subagentId: "s-ingest-2",
      workerTitle: "查一下登录报错",
      message,
      subagent: record,
      actionPatch,
    });
    const state = useBotOrchestratorStore.getState();
    expect(state.subagentsByBotKey[botKey]?.[0]).toMatchObject({
      subagentId: "s-ingest-2",
      status: "completed",
    });
    expect(state.actionPatchesByBotKey[botKey]).toEqual([actionPatch]);
    expect(state.incomingByBotKey[botKey]?.map((item) => item.id)).toContain("msg-subagent-1");
  });

  it("never pushes quiet proactive messages into the chat store", () => {
    const botKey = "env-server:ingest-bot-3";
    ingestGatewayEventIntoStore({
      botKey,
      kind: "proactive-report",
      eventKind: "completed",
      quiet: true,
      message: { id: "msg-quiet-1", role: "assistant", content: "quiet", createdAt: NOW },
    });
    expect(useBotOrchestratorStore.getState().incomingByBotKey[botKey]).toBeUndefined();
  });
});

describe("createGatewayEventsSubscriptionBridge", () => {
  it("shares one upstream subscription across consumers and releases it only when refcount reaches zero", () => {
    const unsubscribed = vi.fn();
    const upstreamListeners: Array<(event: GatewayBotUpdatedEvent) => void> = [];
    const subscribe = vi.fn((listener: (event: GatewayBotUpdatedEvent) => void) => {
      upstreamListeners.push(listener);
      return unsubscribed;
    });
    const ingested: GatewayBotUpdatedEvent[] = [];
    const received: GatewayBotUpdatedEvent[] = [];
    const bridge = createGatewayEventsSubscriptionBridge({
      subscribe,
      ingest: (ev) => {
        ingested.push(ev);
      },
    });

    const releaseA = bridge.acquire((ev) => received.push(ev));
    const releaseB = bridge.acquire();
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(bridge.getRefCount()).toBe(2);

    const ev: GatewayBotUpdatedEvent = {
      botKey: "env-server:bridge-bot",
      kind: "subagent-updated",
      subagent: makeSubagent({ botKey: "env-server:bridge-bot", subagentId: "s-bridge" }),
    };
    upstreamListeners[0]!(ev);
    expect(ingested).toEqual([ev]);
    expect(received).toEqual([ev]);

    releaseA();
    releaseA();
    expect(bridge.getRefCount()).toBe(1);
    expect(unsubscribed).not.toHaveBeenCalled();

    releaseB();
    expect(bridge.getRefCount()).toBe(0);
    expect(unsubscribed).toHaveBeenCalledTimes(1);

    const releaseC = bridge.acquire();
    expect(subscribe).toHaveBeenCalledTimes(2);
    releaseC();
    expect(unsubscribed).toHaveBeenCalledTimes(2);
    bridge.dispose();
  });
});

describe("formatDurationMs", () => {
  it("formats ms, seconds, minutes and hours and ignores invalid values", () => {
    expect(formatDurationMs(undefined)).toBe("");
    expect(formatDurationMs(null)).toBe("");
    expect(formatDurationMs(-1)).toBe("");
    expect(formatDurationMs(Number.NaN)).toBe("");
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(1500)).toBe("1.5s");
    expect(formatDurationMs(2000)).toBe("2s");
    expect(formatDurationMs(65000)).toBe("1m 5s");
    expect(formatDurationMs(3600000)).toBe("1h");
  });
});

describe("formatBotMessageMarkdown", () => {
  const baseMsg = (overrides: Partial<BotChatMessage>): BotChatMessage => ({
    id: "msg-1",
    role: "assistant",
    content: "",
    createdAt: NOW,
    ...overrides,
  });

  it("renders all spawn_subagent statuses distinctly", () => {
    const render = (action: Partial<BotChatAction>) =>
      formatBotMessageMarkdown(baseMsg({ actions: [makeAction(action)] }));

    const pending = render({ status: "pending" });
    expect(pending).toContain("正在准备后台子代理");
    expect(pending).toContain("**查一下登录报错**");

    const dispatched = render({
      status: "dispatched",
      agent: "codex",
      model: "gpt-6.3-astra",
      targetMachine: "Mac mini Server",
    });
    expect(dispatched).toContain("后台子代理已启动");
    expect(dispatched).toContain("codex");
    expect(dispatched).toContain("gpt-6.3-astra");

    expect(render({ status: "running" })).toContain("后台子代理运行中");

    const done = render({ status: "done", durationMs: 4200 });
    expect(done).toContain("后台子代理已完成");
    expect(done).toContain("4.2s");

    const timeout = render({ status: "timeout", durationMs: 600000, note: "子代理超时" });
    expect(timeout).toContain("后台子代理已超时");
    expect(timeout).toContain("子代理超时");

    expect(render({ status: "cancelled" })).toContain("后台子代理已取消");
    expect(render({ status: "error", note: "非法模型参数" })).toContain(
      "后台子代理启动失败：非法模型参数",
    );
  });

  it("renders event timeout with a timeout icon and keeps failed/cancelled distinct", () => {
    const timeout = formatBotMessageMarkdown(
      baseMsg({ role: "event", content: "子代理超时", meta: { status: "timeout" } }),
    );
    expect(timeout).toContain("⏱️");
    expect(timeout).toContain("子代理超时");
    const cancelled = formatBotMessageMarkdown(
      baseMsg({ role: "event", content: "子代理已取消", meta: { status: "cancelled" } }),
    );
    expect(cancelled).toContain("🚫");
    const failed = formatBotMessageMarkdown(
      baseMsg({ role: "event", content: "子代理失败", meta: { status: "failed" } }),
    );
    expect(failed).toContain("⚠️");
  });

  it("keeps dispatch_task rendering backward compatible", () => {
    const pending = formatBotMessageMarkdown(
      baseMsg({
        actions: [
          makeAction({ name: "dispatch_task", status: "pending", args: { title: "重构页面" } }),
        ],
      }),
    );
    expect(pending).toContain("> ⏳ 正在派发后台任务：**重构页面**…");

    const dispatched = formatBotMessageMarkdown(
      baseMsg({
        actions: [
          makeAction({
            name: "dispatch_task",
            status: "dispatched",
            args: { title: "重构页面" },
            linkedEnvironmentId: "env-1",
            linkedThreadId: "thread-1",
            linkedTitle: "重构页面",
          }),
        ],
      }),
    );
    expect(dispatched).toContain(
      "> ⚡ 后台执行中：[重构页面 →](t3-thread://v2/env-1/thread-1)（完成后会自动回传结果）",
    );

    const failed = formatBotMessageMarkdown(
      baseMsg({
        actions: [
          makeAction({
            name: "dispatch_task",
            status: "error",
            args: { title: "重构页面" },
            note: "目标机器离线",
          }),
        ],
      }),
    );
    expect(failed).toContain("> ⚠️ 后台任务派发失败：目标机器离线");
  });

  it("delegate_to_home_thread dispatched/attention/error render clearly and NEVER emit a self-link", () => {
    const render = (overrides: Partial<BotChatAction>) =>
      formatBotMessageMarkdown(
        baseMsg({
          actions: [
            makeAction({
              name: "delegate_to_home_thread",
              args: { instruction: "整理测试报告", title: "整理测试报告" },
              ...overrides,
            }),
          ],
        }),
      );

    // Gateway marks the action dispatched with linkedThreadId === home thread itself.
    // Rendering must NOT produce a t3-thread:// link back to the current home thread.
    const dispatched = render({
      status: "dispatched",
      linkedEnvironmentId: "env-server",
      linkedThreadId: "home-thread-self",
      linkedTitle: "整理测试报告",
    });
    expect(dispatched).toContain(DELEGATE_HOME_DISPATCHED_TEXT);
    expect(dispatched).toContain(
      "已交由本 Bot 常驻主线程调度 T3 原生子智能体（可在右侧「子智能体」面板查看进度）",
    );
    expect(dispatched).not.toContain("t3-thread://");
    expect(dispatched).not.toContain("后台执行中");

    const attentionWithNote = render({
      status: "attention",
      note: "主线程正在等待你的确认，请先到 T3 处理确认框后再派发",
    });
    expect(attentionWithNote).toContain("⚠️");
    expect(attentionWithNote).toContain("主线程正在等待你的确认，请先到 T3 处理确认框后再派发");
    expect(attentionWithNote).not.toContain("t3-thread://");
    const attentionDefault = render({ status: "attention", note: "  " });
    expect(attentionDefault).toContain(DELEGATE_HOME_ATTENTION_FALLBACK);
    expect(attentionDefault).toContain("主线程正在等待确认，请先在 T3 处理确认框");

    const errorWithNote = render({ status: "error", note: "派发到主线程失败：连接超时" });
    expect(errorWithNote).toContain("❌");
    expect(errorWithNote).toContain("派发到主线程失败：连接超时");
    expect(errorWithNote).not.toContain("t3-thread://");
    const errorDefault = render({ status: "error" });
    expect(errorDefault).toContain(DELEGATE_HOME_ERROR_FALLBACK);
  });
});

describe("describeBotActionChip (BotChatView action cards)", () => {
  const chip = (overrides: Partial<BotChatAction>) =>
    describeBotActionChip(
      makeAction({
        name: "delegate_to_home_thread",
        args: { instruction: "整理测试报告", title: "整理测试报告" },
        ...overrides,
      }),
    );

  it("delegate_to_home_thread dispatched is amber-free, non-clickable, and shows the home-thread copy", () => {
    // Even though Gateway records linkedThreadId === own home thread, the chip must not link.
    const view = chip({
      status: "dispatched",
      linkedEnvironmentId: "env-server",
      linkedThreadId: "home-thread-self",
      linkedTitle: "整理测试报告",
    });
    expect(view.clickable).toBe(false);
    expect(view.tone).toBe("dispatched");
    expect(view.label).toBe("整理测试报告");
    expect(view.statusText).toBe(DELEGATE_HOME_DISPATCHED_TEXT);
    expect(view.statusText).not.toContain("后台运行中");
  });

  it("delegate_to_home_thread attention renders amber warning state with note or default copy", () => {
    const withNote = chip({
      status: "attention",
      note: "主线程正在等待你的确认，请先到 T3 处理确认框后再派发",
    });
    expect(withNote).toMatchObject({
      tone: "attention",
      clickable: false,
      statusText: "主线程正在等待你的确认，请先到 T3 处理确认框后再派发",
    });
    const fallback = chip({ status: "attention" });
    expect(fallback.tone).toBe("attention");
    expect(fallback.clickable).toBe(false);
    expect(fallback.statusText).toBe("主线程正在等待确认，请先在 T3 处理确认框");
  });

  it("delegate_to_home_thread error renders red error state with action.note", () => {
    const view = chip({ status: "error", note: "派发到主线程失败：连接超时" });
    expect(view.tone).toBe("error");
    expect(view.clickable).toBe(false);
    expect(view.statusText).toBe("派发到主线程失败：连接超时");
    expect(chip({ status: "error" }).statusText).toBe(DELEGATE_HOME_ERROR_FALLBACK);
  });

  it("generic dispatch_task stays clickable when linked while attention/error stay non-clickable", () => {
    const dispatched = describeBotActionChip(
      makeAction({
        name: "dispatch_task",
        status: "dispatched",
        linkedEnvironmentId: "env-server",
        linkedThreadId: "worker-1",
        linkedTitle: "重构页面",
      }),
    );
    expect(dispatched).toMatchObject({
      clickable: true,
      tone: "dispatched",
      statusText: "后台运行中",
    });
    const attention = describeBotActionChip(
      makeAction({ name: "dispatch_task", status: "attention", note: "等待确认" }),
    );
    expect(attention).toMatchObject({ tone: "attention", statusText: "等待确认" });
    const error = describeBotActionChip(
      makeAction({ name: "dispatch_task", status: "error", note: "机器离线" }),
    );
    expect(error).toMatchObject({ tone: "error", statusText: "机器离线" });
  });
});

describe("buildAvailableProjectsPayload", () => {
  it("filters archived/scratch/rootless/no-env projects, resolves machine labels, dedupes and caps at 40", () => {
    const envs = [
      { environmentId: "env-server", label: "Mac mini Server" },
      { environmentId: "env-client", label: "Mac mini Client" },
    ];
    const projects = [
      {
        title: "W9Bots",
        workspaceRoot: "/workspace/w9bots",
        environmentId: "env-server",
      },
      {
        title: "Archive",
        workspaceRoot: "/tmp/archive",
        environmentId: "env-server",
        archivedAt: NOW,
      },
      {
        title: "Scratch",
        workspaceRoot: "/tmp/scratch",
        environmentId: "env-server",
        isScratch: true,
      },
      { title: "EmptyRoot", workspaceRoot: "  ", environmentId: "env-server" },
      { title: "NoEnv", workspaceRoot: "/tmp/no-env", environmentId: null },
      {
        title: "DemoApp",
        workspaceRoot: "/workspace/demo-app",
        environmentId: "env-client",
      },
      {
        title: "W9Bots dup",
        workspaceRoot: "/workspace/w9bots",
        environmentId: "env-server",
      },
    ];
    const out = buildAvailableProjectsPayload(projects, envs);
    expect(out).toEqual([
      {
        title: "W9Bots",
        workspaceRoot: "/workspace/w9bots",
        environmentId: "env-server",
        machine: "Mac mini Server",
      },
      {
        title: "DemoApp",
        workspaceRoot: "/workspace/demo-app",
        environmentId: "env-client",
        machine: "Mac mini Client",
      },
    ]);

    const many = Array.from({ length: 55 }, (_, i) => ({
      title: `P${i}`,
      workspaceRoot: `/tmp/p${i}`,
      environmentId: "env-server",
    }));
    const capped = buildAvailableProjectsPayload(many, envs);
    expect(capped).toHaveLength(40);
    expect(capped[0]!.machine).toBe("Mac mini Server");

    const unknownEnv = buildAvailableProjectsPayload(
      [{ title: "Other", workspaceRoot: "/tmp/other", environmentId: "env-unknown" }],
      envs,
    );
    expect(unknownEnv[0]!.machine).toBe("env-unknown");
  });
});

describe("hasRunningChildSubagents", () => {
  function childOf(
    parentId: string,
    id: string,
    overrides: Partial<Record<string, unknown>> = {},
  ): EnvironmentThreadShell {
    return makeThread({
      id,
      lineage: { parentThreadId: ThreadId.make(parentId), relationshipToParent: "subagent" },
      ...overrides,
    });
  }

  it("returns true when the parent looks completed but a running child subagent remains", () => {
    const parent = makeThread({ id: "parent-1" });
    expect(normalizeWorkerStatus(parent)).toBe("completed");
    const runningChild = childOf("parent-1", "child-running", {
      latestRun: { runId: RunId.make("run-child"), status: "running", completedAt: null },
    });
    expect(hasRunningChildSubagents(parent, [parent, runningChild])).toBe(true);

    // A working runtime (not only latestRun) also counts as a running child.
    const workingRuntimeChild = childOf("parent-1", "child-runtime", {
      runtime: { status: "running", lastError: null, lastErrorClass: null },
      latestRun: null,
    });
    expect(hasRunningChildSubagents(parent, [parent, workingRuntimeChild])).toBe(true);
  });

  it("returns false when all children are completed, archived, deleted, or belong to another parent", () => {
    const parent = makeThread({ id: "parent-2" });
    const completedChild = childOf("parent-2", "child-done");
    const archivedRunningChild = childOf("parent-2", "child-archived", {
      archivedAt: NOW,
      latestRun: { runId: RunId.make("run-arch"), status: "running", completedAt: null },
    });
    const deletedRunningChild = childOf("parent-2", "child-deleted", {
      deletedAt: NOW,
      latestRun: { runId: RunId.make("run-del"), status: "running", completedAt: null },
    });
    const otherParentRunningChild = childOf("parent-other", "child-other", {
      latestRun: { runId: RunId.make("run-other"), status: "running", completedAt: null },
    });
    expect(
      hasRunningChildSubagents(parent, [
        parent,
        completedChild,
        archivedRunningChild,
        deletedRunningChild,
        otherParentRunningChild,
      ]),
    ).toBe(false);

    // No children at all.
    expect(hasRunningChildSubagents(parent, [parent])).toBe(false);

    // A child with a non-working terminal status does not block reporting.
    const failedChild = childOf("parent-2", "child-failed", {
      runtime: { status: "failed", lastError: "boom", lastErrorClass: null },
      latestRun: { runId: RunId.make("run-fail"), status: "failed", completedAt: NOW },
    });
    expect(hasRunningChildSubagents(parent, [parent, failedChild])).toBe(false);
  });
});

describe("pickCompensatablePendingActions", () => {
  const NOW_MS = Date.parse("2026-12-24T05:30:00.000Z");
  const at = (msAgo: number) => new Date(NOW_MS - msAgo).toISOString();

  function msg(
    id: string,
    createdAt: string,
    actions: ReadonlyArray<BotChatAction>,
  ): BotChatMessage {
    return { id, role: "assistant", content: "", createdAt, actions };
  }

  it("keeps only pending executable actions within the 5-minute window that were not executed", () => {
    const fresh = msg("m-fresh", at(30_000), [
      makeAction({ id: "a-dispatch", name: "dispatch_task", status: "pending" }),
      makeAction({ id: "a-delegate", name: "delegate_to_home_thread", status: "pending" }),
      makeAction({ id: "a-message", name: "message_worker", status: "pending" }),
      makeAction({ id: "a-reply", name: "reply_to_worker", status: "pending" }),
    ]);
    const executed = new Set(["a-reply"]);
    const picked = pickCompensatablePendingActions([fresh], executed, NOW_MS, 5 * 60 * 1000);
    expect(picked.map((entry) => entry.action.id)).toEqual([
      "a-dispatch",
      "a-delegate",
      "a-message",
    ]);
    expect(picked.every((entry) => entry.messageId === "m-fresh")).toBe(true);
  });

  it("skips dispatched/attention/running/done/error/timeout/cancelled and undefined-status actions", () => {
    const nonPending = msg("m-statuses", at(10_000), [
      makeAction({ id: "a-dispatched", name: "dispatch_task", status: "dispatched" }),
      makeAction({ id: "a-attention", name: "delegate_to_home_thread", status: "attention" }),
      makeAction({ id: "a-running", name: "dispatch_task", status: "running" }),
      makeAction({ id: "a-done", name: "dispatch_task", status: "done" }),
      makeAction({ id: "a-error", name: "delegate_to_home_thread", status: "error" }),
      makeAction({ id: "a-timeout", name: "dispatch_task", status: "timeout" }),
      makeAction({ id: "a-cancelled", name: "dispatch_task", status: "cancelled" }),
      { id: "a-no-status", name: "dispatch_task", args: {} } as unknown as BotChatAction,
      makeAction({ id: "a-still-pending", name: "dispatch_task", status: "pending" }),
    ]);
    const picked = pickCompensatablePendingActions(
      [nonPending],
      new Set<string>(),
      NOW_MS,
      PENDING_ACTION_COMPENSATION_MAX_AGE_MS,
    );
    expect(picked.map((entry) => entry.action.id)).toEqual(["a-still-pending"]);
  });

  it("picks only pending actions even when every non-pending delegate status sits in the same message", () => {
    const mixed = msg("m-delegate-statuses", at(2_000), [
      makeAction({ id: "d-pending", name: "delegate_to_home_thread", status: "pending" }),
      makeAction({ id: "d-dispatched", name: "delegate_to_home_thread", status: "dispatched" }),
      makeAction({ id: "d-attention", name: "delegate_to_home_thread", status: "attention" }),
      makeAction({ id: "d-error", name: "delegate_to_home_thread", status: "error" }),
      makeAction({ id: "d-done", name: "delegate_to_home_thread", status: "done" }),
    ]);
    const picked = pickCompensatablePendingActions(
      [mixed],
      new Set<string>(),
      NOW_MS,
      PENDING_ACTION_COMPENSATION_MAX_AGE_MS,
    );
    expect(picked.map((entry) => entry.action.id)).toEqual(["d-pending"]);
    expect(picked.every((entry) => entry.action.status === "pending")).toBe(true);
  });

  it("skips pending actions from an interrupted assistant message", () => {
    const interrupted = {
      ...msg("m-interrupted", at(2_000), [
        makeAction({ id: "a-interrupted", name: "dispatch_task", status: "pending" }),
      ]),
      interrupted: true,
    };
    expect(pickCompensatablePendingActions([interrupted], new Set<string>(), NOW_MS)).toEqual([]);
  });

  it("skips spawn_subagent, remember and other non-executable action names", () => {
    const actions = msg("m-names", at(5_000), [
      makeAction({ id: "a-spawn", name: "spawn_subagent", status: "pending" }),
      makeAction({ id: "a-remember", name: "remember", status: "pending" }),
      makeAction({ id: "a-history", name: "search_history", status: "pending" }),
      makeAction({ id: "a-shared", name: "query_shared_data", status: "pending" }),
      makeAction({ id: "a-write", name: "write_shared_data", status: "pending" }),
      makeAction({ id: "a-unknown", name: "mystery_tool", status: "pending" }),
      makeAction({ id: "a-exec", name: "dispatch_task", status: "pending" }),
    ]);
    const picked = pickCompensatablePendingActions(
      [actions],
      new Set<string>(),
      NOW_MS,
      5 * 60 * 1000,
    );
    expect(picked.map((entry) => entry.action.id)).toEqual(["a-exec"]);
    expect(EXECUTABLE_BOT_ACTION_NAMES).not.toContain("spawn_subagent");
    expect(EXECUTABLE_BOT_ACTION_NAMES).not.toContain("remember");
  });

  it("never replays stale pending history older than 5 minutes (page refresh safety)", () => {
    const fiveMin = 5 * 60 * 1000;
    const messages = [
      msg("m-yesterday", at(24 * 60 * 60 * 1000), [
        makeAction({ id: "a-yesterday", name: "dispatch_task", status: "pending" }),
      ]),
      msg("m-just-over", at(fiveMin + 1), [
        makeAction({ id: "a-just-over", name: "dispatch_task", status: "pending" }),
      ]),
      msg("m-boundary", at(fiveMin), [
        makeAction({ id: "a-boundary", name: "dispatch_task", status: "pending" }),
      ]),
      msg("m-fresh", at(1_000), [
        makeAction({ id: "a-fresh", name: "dispatch_task", status: "pending" }),
      ]),
    ];
    const picked = pickCompensatablePendingActions(messages, new Set<string>(), NOW_MS, fiveMin);
    expect(picked.map((entry) => entry.action.id)).toEqual(["a-boundary", "a-fresh"]);
  });

  it("skips already-executed ids, de-duplicates repeated action ids, skips invalid timestamps, and orders chronologically", () => {
    const messages: BotChatMessage[] = [
      msg("m-newer", at(10_000), [
        makeAction({ id: "a-dup", name: "dispatch_task", status: "pending" }),
        makeAction({ id: "a-executed", name: "dispatch_task", status: "pending" }),
        makeAction({ id: "a-newest", name: "message_worker", status: "pending" }),
      ]),
      msg("m-older", at(60_000), [
        makeAction({ id: "a-dup", name: "dispatch_task", status: "pending" }),
        makeAction({ id: "a-oldest", name: "reply_to_worker", status: "pending" }),
      ]),
      msg("m-invalid-time", "not-a-date", [
        makeAction({ id: "a-bad-time", name: "dispatch_task", status: "pending" }),
      ]),
      { id: "m-no-actions", role: "user", content: "hi", createdAt: at(1_000) },
    ];
    const picked = pickCompensatablePendingActions(
      messages,
      new Set(["a-executed"]),
      NOW_MS,
      5 * 60 * 1000,
    );
    expect(picked.map((entry) => ({ id: entry.action.id, messageId: entry.messageId }))).toEqual([
      { id: "a-dup", messageId: "m-older" },
      { id: "a-oldest", messageId: "m-older" },
      { id: "a-newest", messageId: "m-newer" },
    ]);
  });

  it("handles empty input and a zero max age without throwing", () => {
    expect(pickCompensatablePendingActions([], new Set<string>(), NOW_MS, 5 * 60 * 1000)).toEqual(
      [],
    );
    const boundary = msg("m-now", at(0), [
      makeAction({ id: "a-now", name: "dispatch_task", status: "pending" }),
    ]);
    expect(pickCompensatablePendingActions([boundary], new Set<string>(), NOW_MS, 0)).toHaveLength(
      1,
    );
    const oneMsOld = msg("m-1ms", at(1), [
      makeAction({ id: "a-1ms", name: "dispatch_task", status: "pending" }),
    ]);
    expect(pickCompensatablePendingActions([oneMsOld], new Set<string>(), NOW_MS, 0)).toEqual([]);
  });
});

describe("bumpRevisionsOnGatewayReconnect", () => {
  function homeBot(id: string, overrides: Partial<Record<string, unknown>> = {}) {
    const threadId = ThreadId.make(id);
    return makeThread({
      id: threadId,
      environmentId: "env-server",
      group: captainGroup(threadId, {
        name: "Stationer",
        role: "Chief of Staff",
        look: { name: "compass", color: "indigo" },
        section: null,
      }),
      ...overrides,
    });
  }

  it("bumps revision for every active home Bot and leaves workers/archived threads untouched", () => {
    const botA = homeBot("reconnect-bot-a");
    const botB = homeBot("reconnect-bot-b");
    const archivedBot = homeBot("reconnect-bot-archived", { archivedAt: NOW });
    const worker = makeThread({
      id: "reconnect-worker-1",
      environmentId: "env-server",
      group: botA.group,
    });

    const keyA = threadKeyOf(botA);
    const keyB = threadKeyOf(botB);
    const keyArchived = threadKeyOf(archivedBot);
    const keyWorker = threadKeyOf(worker);

    const store = useBotOrchestratorStore.getState();
    store.bumpBotRevision(keyA);
    store.bumpBotRevision(keyB);
    store.bumpBotRevision(keyArchived);
    store.bumpBotRevision(keyWorker);
    const before = useBotOrchestratorStore.getState().revisionByBotKey;
    expect(before[keyA]).toBe(1);
    expect(before[keyB]).toBe(1);
    expect(before[keyArchived]).toBe(1);
    expect(before[keyWorker]).toBe(1);

    const bumped = bumpRevisionsOnGatewayReconnect([botA, botB, archivedBot, worker]);
    expect([...bumped].toSorted()).toEqual([keyA, keyB].toSorted());

    const after = useBotOrchestratorStore.getState().revisionByBotKey;
    expect(after[keyA]).toBe(2);
    expect(after[keyB]).toBe(2);
    expect(after[keyArchived]).toBe(1);
    expect(after[keyWorker]).toBe(1);
  });

  it("bumps the same Bot again on repeated reconnects so subscribers can observe each reconnect", () => {
    const bot = homeBot("reconnect-bot-repeat");
    const key = threadKeyOf(bot);
    const start = useBotOrchestratorStore.getState().revisionByBotKey[key] ?? 0;
    bumpRevisionsOnGatewayReconnect([bot]);
    bumpRevisionsOnGatewayReconnect([bot]);
    expect(useBotOrchestratorStore.getState().revisionByBotKey[key]).toBe(start + 2);
  });
});

describe("subscribeGatewayEvents & store cleanup", () => {
  it("restarts the SSE loop cleanly on rapid unsubscribe -> immediate resubscribe", async () => {
    const originalWindow = globalThis.window;
    const originalFetch = globalThis.fetch;
    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });
    vi.stubGlobal("window", {
      localStorage: { getItem: () => null },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const unsub1 = subscribeGatewayEvents(() => {});
      unsub1();
      const unsub2 = subscribeGatewayEvents(() => {});
      await Promise.resolve();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
      unsub2();
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      vi.stubGlobal("window", originalWindow);
    }
  });

  it("clearIncomingMessages clears cached SSE messages for a bot", () => {
    const store = useBotOrchestratorStore.getState();
    store.pushIncomingMessage("env:clear-bot", {
      id: "msg-clear-1",
      role: "assistant",
      content: "old msg",
      createdAt: NOW,
    });
    expect(useBotOrchestratorStore.getState().incomingByBotKey["env:clear-bot"]?.length).toBe(1);
    store.clearIncomingMessages("env:clear-bot");
    expect(useBotOrchestratorStore.getState().incomingByBotKey["env:clear-bot"]).toBeUndefined();
  });
});

describe("SSE bot_updated kind=stream-status & syncUnreadSummary (cross-Mac sync)", () => {
  it("kind=stream-status updates remoteStreamingByBotKey without raising a toast, marking unread, or bumping revision", () => {
    const botKey = "env-server:stream-status-bot";
    const store = useBotOrchestratorStore.getState();
    store.markBotRead(botKey);
    store.setBotRemoteStreaming(botKey, false);

    const startEvent: GatewayBotUpdatedEvent = {
      botKey,
      kind: "stream-status",
      streaming: true,
      message: { id: "msg-ignored", role: "assistant", content: "ignored", createdAt: NOW },
    };
    expect(classifyProactiveGatewayEvent(startEvent, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });
    expect(classifyProactiveGatewayEvent(startEvent, "env-server:other-bot")).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: false,
      shouldMarkUnread: false,
    });

    const revisionBefore = useBotOrchestratorStore.getState().revisionByBotKey[botKey] ?? 0;
    const incomingBefore = useBotOrchestratorStore.getState().incomingByBotKey[botKey] ?? [];
    const toastSpy = vi.spyOn(toastManager, "add");
    const onOpen = vi.fn();
    try {
      applyGatewayEventToOrchestrator(startEvent, {
        activeRouteKey: "env-server:other-bot",
        threads: [],
        onOpen,
      });
      let state = useBotOrchestratorStore.getState();
      expect(state.remoteStreamingByBotKey[botKey]).toBe(true);
      expect(state.unreadBotKeys).not.toContain(botKey);
      expect(state.revisionByBotKey[botKey] ?? 0).toBe(revisionBefore);
      expect(state.incomingByBotKey[botKey] ?? []).toEqual(incomingBefore);
      expect(toastSpy).not.toHaveBeenCalled();
      expect(onOpen).not.toHaveBeenCalled();

      applyGatewayEventToOrchestrator(
        { botKey, kind: "stream-status", streaming: false },
        { activeRouteKey: null, threads: [], onOpen },
      );
      state = useBotOrchestratorStore.getState();
      expect(state.remoteStreamingByBotKey[botKey]).toBe(false);
      expect(state.unreadBotKeys).not.toContain(botKey);
      expect(toastSpy).not.toHaveBeenCalled();

      ingestGatewayEventIntoStore({ botKey, kind: "stream-status", streaming: true });
      state = useBotOrchestratorStore.getState();
      expect(state.remoteStreamingByBotKey[botKey]).toBe(true);
      expect(state.unreadBotKeys).not.toContain(botKey);
      expect(state.incomingByBotKey[botKey] ?? []).toEqual(incomingBefore);
    } finally {
      store.setBotRemoteStreaming(botKey, false);
      toastSpy.mockRestore();
    }
  });

  it("syncUnreadSummary rebuilds off-screen unreadBotKeys and remoteStreamingByBotKey while excluding activeRouteKey", () => {
    const activeBot = "env-server:summary-active-bot";
    const offscreenUnreadA = "env-server:summary-offscreen-a";
    const offscreenUnreadB = "env-server:summary-offscreen-b";
    const stalePreviouslyUnread = "env-server:summary-stale-read";
    const streamingBot = "env-server:summary-streaming-bot";

    const store = useBotOrchestratorStore.getState();
    store.markBotUnread(stalePreviouslyUnread);
    store.markBotUnread(activeBot);
    store.setBotRemoteStreaming(stalePreviouslyUnread, true);

    const summary: ReadonlyArray<BotUnreadSummaryEntry> = [
      { botKey: activeBot, unread: true, isStreaming: false, latestMessageId: "m-active" },
      { botKey: offscreenUnreadA, unread: true, isStreaming: false, latestMessageId: "m-a" },
      { botKey: offscreenUnreadB, unread: true, isStreaming: true, latestMessageId: "m-b" },
      { botKey: offscreenUnreadB, unread: true, isStreaming: true, latestMessageId: "m-b" },
      { botKey: stalePreviouslyUnread, unread: false, isStreaming: false },
      { botKey: streamingBot, unread: false, isStreaming: true },
      { botKey: "   ", unread: true, isStreaming: true },
    ];

    store.syncUnreadSummary(summary, activeBot);
    const stateAfter = useBotOrchestratorStore.getState();
    expect(stateAfter.unreadBotKeys).toEqual([offscreenUnreadA, offscreenUnreadB]);
    expect(stateAfter.unreadBotKeys).not.toContain(activeBot);
    expect(stateAfter.unreadBotKeys).not.toContain(stalePreviouslyUnread);
    expect(stateAfter.remoteStreamingByBotKey).toEqual({
      [offscreenUnreadB]: true,
      [streamingBot]: true,
    });

    // Calling again with identical summary preserves references (no spurious updates).
    const prevUnreadRef = stateAfter.unreadBotKeys;
    const prevStreamingRef = stateAfter.remoteStreamingByBotKey;
    store.syncUnreadSummary(summary, activeBot);
    const stateRepeat = useBotOrchestratorStore.getState();
    expect(stateRepeat.unreadBotKeys).toBe(prevUnreadRef);
    expect(stateRepeat.remoteStreamingByBotKey).toBe(prevStreamingRef);

    // Clean up global store state for subsequent tests.
    store.syncUnreadSummary([], null);
  });

  it("syncUnreadSummary preserves newer SSE markBotUnread/read and stream-status updates after requestedAtMs", () => {
    vi.useFakeTimers();
    try {
      const baseTime = Date.parse("2026-12-26T06:00:00.000Z");
      vi.setSystemTime(baseTime);

      const botOlder = "env-server:race-older";
      const botUnreadAfter = "env-server:race-unread-after";
      const botReadAfter = "env-server:race-read-after";
      const botStreamStartAfter = "env-server:race-stream-start-after";
      const botStreamStopAfter = "env-server:race-stream-stop-after";
      const botAbsentNewUnread = "env-server:race-absent-unread";

      const store = useBotOrchestratorStore.getState();
      store.syncUnreadSummary([], null);

      // Touched BEFORE the GET /unread-summary request starts -> stale relative to snapshot.
      store.markBotUnread(botOlder);
      store.setBotRemoteStreaming(botOlder, true);
      store.markBotUnread(botReadAfter);
      store.setBotRemoteStreaming(botStreamStopAfter, true);

      vi.setSystemTime(baseTime + 100);
      const requestedAtMs = baseTime + 100;

      // SSE events arrive WHILE GET /unread-summary is still in flight (> requestedAtMs).
      vi.setSystemTime(baseTime + 150);
      store.markBotUnread(botUnreadAfter);
      store.markBotUnread(botAbsentNewUnread);
      ingestGatewayEventIntoStore({ botKey: botReadAfter, kind: "read" });
      ingestGatewayEventIntoStore({
        botKey: botStreamStartAfter,
        kind: "stream-status",
        streaming: true,
      });
      ingestGatewayEventIntoStore({
        botKey: botStreamStopAfter,
        kind: "stream-status",
        streaming: false,
      });

      // Stale GET response from `requestedAtMs` finally arrives.
      vi.setSystemTime(baseTime + 200);
      const staleSnapshot: ReadonlyArray<BotUnreadSummaryEntry> = [
        { botKey: botOlder, unread: false, isStreaming: false },
        { botKey: botUnreadAfter, unread: false, isStreaming: false },
        { botKey: botReadAfter, unread: true, isStreaming: false },
        { botKey: botStreamStartAfter, unread: false, isStreaming: false },
        { botKey: botStreamStopAfter, unread: false, isStreaming: true },
      ];

      store.syncUnreadSummary(staleSnapshot, null, requestedAtMs);
      const state = useBotOrchestratorStore.getState();

      // Pre-request bot is updated cleanly by the snapshot.
      expect(state.unreadBotKeys).not.toContain(botOlder);
      expect(state.remoteStreamingByBotKey[botOlder]).not.toBe(true);

      // Post-request SSE unread/read updates are preserved (never clobbered by old GET).
      expect(state.unreadBotKeys).toContain(botUnreadAfter);
      expect(state.unreadBotKeys).toContain(botAbsentNewUnread);
      expect(state.unreadBotKeys).not.toContain(botReadAfter);

      // Post-request SSE stream-status updates are preserved (both true and false).
      expect(state.remoteStreamingByBotKey[botStreamStartAfter]).toBe(true);
      expect(state.remoteStreamingByBotKey[botStreamStopAfter]).not.toBe(true);

      // Record tracks latest SSE touch timestamp per bot.
      expect(state.sseTouchedAtByBotKey[botUnreadAfter]).toBe(baseTime + 150);
      expect(state.sseTouchedAtByBotKey[botStreamStartAfter]).toBe(baseTime + 150);

      store.syncUnreadSummary([], null);
    } finally {
      vi.useRealTimers();
    }
  });

  it("remoteStreaming auto-expires back to false after 90s TTL and refreshes on renewed true frames", () => {
    vi.useFakeTimers();
    try {
      const startMs = Date.parse("2026-12-26T06:10:00.000Z");
      vi.setSystemTime(startMs);

      const botA = "env-server:ttl-stream-a";
      const botB = "env-server:ttl-stream-b";
      const store = useBotOrchestratorStore.getState();
      store.syncUnreadSummary([], null);

      store.setBotRemoteStreaming(botA, true);
      expect(useBotOrchestratorStore.getState().remoteStreamingByBotKey[botA]).toBe(true);
      expect(useBotOrchestratorStore.getState().remoteStreamingSinceByBotKey[botA]).toBe(startMs);

      // 1ms before 90s TTL: still active.
      vi.advanceTimersByTime(REMOTE_STREAMING_TTL_MS - 1);
      expect(useBotOrchestratorStore.getState().remoteStreamingByBotKey[botA]).toBe(true);

      // At 90s TTL: automatically resets to false and clears timestamp.
      vi.advanceTimersByTime(1);
      expect(useBotOrchestratorStore.getState().remoteStreamingByBotKey[botA]).toBe(false);
      expect(useBotOrchestratorStore.getState().remoteStreamingSinceByBotKey[botA]).toBeUndefined();

      // Renewing streaming=true mid-window extends TTL from the renewal timestamp.
      store.setBotRemoteStreaming(botB, true);
      vi.advanceTimersByTime(50_000);
      store.setBotRemoteStreaming(botB, true);
      vi.advanceTimersByTime(50_000);
      expect(useBotOrchestratorStore.getState().remoteStreamingByBotKey[botB]).toBe(true);

      // Direct prune check clears once >= 90s has elapsed since renewal.
      store.pruneExpiredRemoteStreaming(startMs + REMOTE_STREAMING_TTL_MS * 2 + 100_000);
      expect(useBotOrchestratorStore.getState().remoteStreamingByBotKey[botB]).toBe(false);
      expect(useBotOrchestratorStore.getState().remoteStreamingSinceByBotKey[botB]).toBeUndefined();

      store.syncUnreadSummary([], null);
    } finally {
      vi.useRealTimers();
    }
  });

  it("latestPreviewByBotKey updates on incoming fast-chat messages and ignores quiet/read/stream-status events", () => {
    const botKey = "env-server:preview-bot-1";
    const store = useBotOrchestratorStore.getState();
    store.clearIncomingMessages(botKey);
    store.setBotLatestPreview(botKey, null);

    ingestGatewayEventIntoStore({
      botKey,
      kind: "chat",
      message: {
        id: "msg-preview-1",
        role: "assistant",
        content: "**已完成** [构建报告](https://example.com/report) 全部通过",
        createdAt: NOW,
      },
    });
    expect(useBotOrchestratorStore.getState().latestPreviewByBotKey[botKey]).toBe(
      "已完成 构建报告 全部通过",
    );

    // Quiet proactive report, read sync, and stream-status must not clobber latestPreviewByBotKey.
    ingestGatewayEventIntoStore({
      botKey,
      kind: "proactive-report",
      quiet: true,
      message: {
        id: "msg-preview-quiet",
        role: "assistant",
        content: "静默内部汇总不应覆盖摘要",
        createdAt: NOW,
      },
    });
    ingestGatewayEventIntoStore({ botKey, kind: "read" });
    ingestGatewayEventIntoStore({ botKey, kind: "stream-status", streaming: true });
    expect(useBotOrchestratorStore.getState().latestPreviewByBotKey[botKey]).toBe(
      "已完成 构建报告 全部通过",
    );

    // Direct setter updates and clears cleanly.
    store.setBotLatestPreview(botKey, "新的快聊总结");
    expect(useBotOrchestratorStore.getState().latestPreviewByBotKey[botKey]).toBe("新的快聊总结");

    // Image-only message falls back to concise image label.
    expect(
      extractBotLatestPreview([
        {
          id: "msg-img-only",
          role: "user",
          content: "",
          createdAt: NOW,
          images: [{ id: "i1", url: "/media/1.png", mimeType: "image/png" }],
        },
      ]),
    ).toBe("[图片]");

    store.setBotLatestPreview(botKey, null);
    expect(useBotOrchestratorStore.getState().latestPreviewByBotKey[botKey]).toBeUndefined();
    store.setBotRemoteStreaming(botKey, false);
    store.clearIncomingMessages(botKey);
  });

  it("fetchBotsUnreadSummary aligns latestMessageAt/updatedAt and cancelBotSubagent posts cancel contract", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/bots/unread-summary")) {
        return new Response(
          JSON.stringify({
            ok: true,
            bots: [
              {
                botKey: "env-server:bot-align",
                unread: true,
                isStreaming: false,
                latestMessageId: "m-1",
                latestMessageRole: "assistant",
                latestMessageAt: NOW,
                lastReadMessageId: null,
                lastReadAt: null,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/subagents/sub_cancel_1/cancel")) {
        return new Response(
          JSON.stringify({
            ok: true,
            cancelled: true,
            subagent: makeSubagent({ subagentId: "sub_cancel_1", status: "cancelled" }),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const entries = await fetchBotsUnreadSummary();
      expect(entries).toHaveLength(1);
      expect(entries?.[0]).toMatchObject({
        botKey: "env-server:bot-align",
        unread: true,
        isStreaming: false,
        latestMessageId: "m-1",
        latestMessageRole: "assistant",
        latestMessageAt: NOW,
        updatedAt: NOW,
      });

      const cancelRes = await cancelBotSubagent("env-server:bot-align", "sub_cancel_1");
      expect(cancelRes.ok).toBe(true);
      expect(cancelRes.cancelled).toBe(true);
      expect(cancelRes.subagent?.status).toBe("cancelled");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });
});

describe("botPreviewContext cache robustness helpers", () => {
  const sampleImage = {
    dataUrl: "data:image/jpeg;base64,AAAA",
    mimeType: "image/jpeg",
    name: "live-browser-preview.jpg",
  } as const;

  const makeCacheEntry = (
    overrides: Partial<CachedLiveBrowserEntry> = {},
  ): CachedLiveBrowserEntry => ({
    openBrowser: {
      panelSide: "右侧",
      url: "https://example.com/post/1",
      title: "示例页面",
      text: "A".repeat(400),
    },
    contextImages: [sampleImage],
    cachedAtMs: 10_000,
    imagesCachedAtMs: 10_000,
    runtimeTabId: "tab-runtime-1",
    snapshotUrl: "https://example.com/post/1",
    screenshotAttempted: true,
    ...overrides,
  });

  it("resolveLiveScreenshotNeed respects tri-state forceScreenshot=false even when prompt is empty", () => {
    expect(
      resolveLiveScreenshotNeed({
        forceScreenshot: false,
        runtimeTabId: "tab-runtime-1",
        textLength: 0,
        userPromptText: "",
      }),
    ).toBe(false);
    expect(
      resolveLiveScreenshotNeed({
        forceScreenshot: true,
        runtimeTabId: "tab-runtime-1",
        textLength: 5000,
        userPromptText: "请帮我总结这段很长的文章内容并且只看文字即可",
      }),
    ).toBe(true);
    expect(
      resolveLiveScreenshotNeed({
        forceScreenshot: undefined,
        runtimeTabId: "tab-runtime-1",
        textLength: 500,
        userPromptText: "请帮我总结一下这里的主要观点和核心结论",
      }),
    ).toBe(false);
    expect(
      resolveLiveScreenshotNeed({
        forceScreenshot: undefined,
        runtimeTabId: "tab-runtime-1",
        textLength: 500,
        userPromptText: "看看页面右侧截图",
      }),
    ).toBe(true);
  });

  it("pickReusableCachedImages preserves original imagesCachedAtMs and drops expired screenshots", () => {
    const originalAt = 1_000;
    const prev = makeCacheEntry({ cachedAtMs: 15_000, imagesCachedAtMs: originalAt });

    // Within TTL (18s elapsed since original screenshot capture): reused with ORIGINAL timestamp.
    const withinTtl = pickReusableCachedImages(prev, {
      runtimeTabId: "tab-runtime-1",
      activeUrl: "https://example.com/post/1",
      nowMs: originalAt + LIVE_BROWSER_CONTEXT_TTL_MS - 2_000,
    });
    expect(withinTtl.contextImages).toEqual([sampleImage]);
    expect(withinTtl.imagesCachedAtMs).toBe(originalAt);
    expect(withinTtl.screenshotAttempted).toBe(true);

    // Past TTL (20s+ elapsed since original screenshot capture, even though DOM cachedAtMs is newer):
    // must NOT reuse stale images.
    const expired = pickReusableCachedImages(prev, {
      runtimeTabId: "tab-runtime-1",
      activeUrl: "https://example.com/post/1",
      nowMs: originalAt + LIVE_BROWSER_CONTEXT_TTL_MS + 1,
    });
    expect(expired.contextImages).toEqual([]);
    expect(expired.imagesCachedAtMs).toBeNull();
    expect(expired.screenshotAttempted).toBe(false);
  });

  it("isCachedLiveBrowserEntryFresh rejects expired reused screenshots and DOM-only warmups for visual prompts", () => {
    const entryWithOlderImages = makeCacheEntry({
      cachedAtMs: 18_000,
      imagesCachedAtMs: 1_000,
    });
    // At t=22_000, DOM is only 4s old, but reused images are 21s old (> 20s TTL):
    // non-visual prompt hits DOM cache, while visual prompt misses so a fresh screenshot is captured.
    expect(
      isCachedLiveBrowserEntryFresh(entryWithOlderImages, {
        runtimeTabId: "tab-runtime-1",
        activeUrl: "https://example.com/post/1",
        userPromptText: "请帮我详细总结一下上述说明中的三个核心论点与结论",
        nowMs: 22_000,
      }),
    ).toEqual({ fresh: true, needsVisual: false });

    expect(
      isCachedLiveBrowserEntryFresh(entryWithOlderImages, {
        runtimeTabId: "tab-runtime-1",
        activeUrl: "https://example.com/post/1",
        userPromptText: "看看页面截图",
        nowMs: 22_000,
      }),
    ).toEqual({ fresh: false, needsVisual: true });

    const domOnlyEntry = makeCacheEntry({
      contextImages: [],
      imagesCachedAtMs: null,
      screenshotAttempted: false,
    });
    expect(
      isCachedLiveBrowserEntryFresh(domOnlyEntry, {
        runtimeTabId: "tab-runtime-1",
        activeUrl: "https://example.com/post/1",
        userPromptText: "看看这个图",
        nowMs: 11_000,
      }),
    ).toEqual({ fresh: false, needsVisual: true });
  });

  it("enforces per-key single-flight compatibility and monotonic write-back sequence checks", () => {
    expect(
      canReuseInFlightBrowserRead(
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/a",
          promptNeedsVisualHint: false,
          forceScreenshot: undefined,
        },
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/a",
          promptNeedsVisualHint: false,
        },
      ),
    ).toBe(true);

    // A visual-hint read must NOT reuse an earlier non-visual in-flight read.
    expect(
      canReuseInFlightBrowserRead(
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/a",
          promptNeedsVisualHint: false,
          forceScreenshot: undefined,
        },
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/a",
          promptNeedsVisualHint: true,
        },
      ),
    ).toBe(false);

    // Different tab or URL cannot reuse in-flight read.
    expect(
      canReuseInFlightBrowserRead(
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/a",
          promptNeedsVisualHint: true,
          forceScreenshot: undefined,
        },
        {
          runtimeTabId: "tab-1",
          snapshotUrl: "https://example.com/b",
          promptNeedsVisualHint: true,
        },
      ),
    ).toBe(false);

    // Write-back sequence validation blocks an earlier slow request from overwriting newer cache.
    const seqByKey = new Map<string, number>();
    const key = "env-client:bot-1";
    const seq1 = claimNextCacheWriteSeq(seqByKey, key);
    const seq2 = claimNextCacheWriteSeq(seqByKey, key);
    expect(seq2).toBeGreaterThan(seq1);
    expect(shouldCommitCacheWriteSeq(seqByKey, key, seq1)).toBe(false);
    expect(shouldCommitCacheWriteSeq(seqByKey, key, seq2)).toBe(true);
  });
});

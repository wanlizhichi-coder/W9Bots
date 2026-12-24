import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  BotChatMessage,
  BotProactiveReportResult,
  GatewayBotUpdatedEvent,
} from "./botChatClient";
import {
  classifyProactiveGatewayEvent,
  normalizeWorkerStatus,
  reportAndAutoSettleWorker,
  type WorkerDigest,
} from "./botOrchestrator";
import { captainGroup } from "./captains.logic";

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
    const postReport = vi.fn(
      async (): Promise<BotProactiveReportResult> => ({
        ok: true,
        deduplicated: false,
        autoSettle: {
          attempted: false,
          settled: false,
          skippedReason: "t3_mcp_unconfigured",
          clientFallbackAllowed: true,
        },
      }),
    );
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

  it("does NOT double-settle when Gateway already settled or report was deduplicated", async () => {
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
    });
    expect(outDup.clientSettled).toBe(false);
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
    const postReport = vi.fn(
      async (): Promise<BotProactiveReportResult> => ({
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
      }),
    );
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
    });
    expect(classifyProactiveGatewayEvent(ev, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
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
    });
    const withoutMessage: GatewayBotUpdatedEvent = {
      botKey: "env-server:bot-home-1",
      kind: "chat",
    };
    expect(classifyProactiveGatewayEvent(withoutMessage, null)).toEqual({
      shouldPushMessage: false,
      shouldNotify: false,
      shouldBumpRevision: true,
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
    });
  });
});

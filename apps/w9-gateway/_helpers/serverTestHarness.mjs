/**
 * Shared harness for the sharded gateway server test suite
 * (server.core / server.streaming / server.workers / server.v3).
 *
 * Creates one isolated W9_GATEWAY_DATA tmp dir per test process, re-exports the gateway
 * modules under test, and hosts helpers shared across shards.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const assert = NodeAssert.default;
const fsSync = NodeFS;
const fs = NodeFSP;
const os = NodeOS;
const path = NodePath;

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-gateway-test-"));
process.env.W9_GATEWAY_DATA = tmpDir;
process.env.W9_DISABLE_PROACTIVE_LLM = "1";
// Always remove the per-process data dir, even when a shard never touches it (or a test already removed it).
process.on("exit", () => {
  try {
    fsSync.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort on process exit
  }
});

export { tmpDir };

export const {
  createGatewayServer,
  FAST_TOOLS,
  isAllowedLegacyOrigin,
  isDisallowedModel,
  buildSystemPrompt,
  buildProactiveFallbackText,
  normalizeReasoningEffort,
  modelSupportsTools,
  reconcileOrphanedSubagents,
  classifyWorkerReadError,
  insertAssistantMessageForTurn,
  detectImageMimeFromMagic,
  summarizeOpenWorkerWaitsForPrompt,
  broadcastGatewayEventTo,
  sseWrite,
  shouldAttachFastTools,
  truncateHeadTail,
  extractWakeupMessageText,
  normalizeRoomWakeupUsage,
  MAX_EVENT_SUBSCRIBERS,
  MAX_EXPIRED_DISPATCHED_RECONCILE_PER_TICK,
  createTimestampedLogger,
  redactBotForOutput,
  classifyUpstream400,
  formatUpstreamErrorDetail,
} = await import("../server.mjs");

export const { createBotFileCache, createGatewayMetricsTracker, collectAbnormalBotsSummary } =
  await import("../botCacheAndMetrics.mjs");

export const {
  syncLegacyMemoryToV3Facts,
  addUnifiedMemoryFact,
  removeUnifiedMemoryFact,
  getUnifiedMemoryForPrompt,
  detectUnfulfilledToolPromise,
} = await import("../memoryBridge.mjs");

export const {
  AUTO_SETTLE_MAX_RETRIES,
  AUTO_SETTLE_RETRY_BACKOFF_MS,
  planAutoSettleRetry,
  nextAutoSettleRetryState,
  createT3McpClient,
  createT3CliBridge,
  ensureBotAutoSettleState,
  evaluateAutoSettleEligibility,
  inspectThreadReadForProactiveReport,
  normalizeProactiveEventKind,
  normalizeT3CliThreadShowPayload,
  parseBotKey,
  pickLatestRunDeterministic,
  resolveT3ThreadModelConfig,
  upsertDispatchedWorker,
} = await import("../autoSettle.mjs");

export const {
  buildRemoteShellCommand,
  buildSubagentCommandSpec,
  createSubagentManager,
  extractSubagentOutput,
  buildSubagentLocalPath,
  truncateUtf8Tail,
  reapOrphanedSubagentProcess,
} = await import("../subagentRunner.mjs");

/** Bounded polling helper for deterministic waits on async side effects (no fixed sleeps). */
export async function waitForCondition(pred, timeoutMs = 3000, stepMs = 5) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await pred()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return Boolean(await pred());
}

// Minimal 1x1 valid PNG
export const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

export async function registerDispatchedWorker(
  base,
  botKey,
  {
    messageId,
    actionId,
    actionName = "dispatch_task",
    threadId,
    environmentId,
    title = "后台测试任务",
    isHomeThread = false,
    baselineRunId,
    baselineRunCount,
    watchUntilMs,
  },
) {
  const encoded = encodeURIComponent(botKey);
  const addRes = await fetch(`${base}/api/bots/${encoded}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: messageId,
      role: "assistant",
      content: `收到，已派后台处理「${title}」`,
      actions: [{ id: actionId, name: actionName, args: { title }, status: "pending" }],
    }),
  });
  assert.equal(addRes.status, 200);

  const updRes = await fetch(`${base}/api/bots/${encoded}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messageId,
      actionUpdate: {
        id: actionId,
        status: "dispatched",
        linkedThreadId: threadId,
        linkedEnvironmentId: environmentId,
        linkedTitle: title,
        ...(isHomeThread
          ? {
              isHomeThread: true,
              ...(baselineRunId !== undefined ? { baselineRunId } : {}),
              ...(baselineRunCount !== undefined ? { baselineRunCount } : {}),
              ...(watchUntilMs !== undefined ? { watchUntilMs } : {}),
            }
          : {}),
      },
    }),
  });
  assert.equal(updRes.status, 200);
  return updRes.json();
}

export function ctxHasDisablePair(args, value) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "--disable" && args[i + 1] === value) return true;
  }
  return false;
}

export async function findBotJsonPath(dataDir, botKey) {
  const botsDir = path.join(dataDir, "bots");
  const files = await fs.readdir(botsDir).catch(() => []);
  for (const fileName of files) {
    if (!fileName.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(botsDir, fileName), "utf8"));
      if (parsed?.botKey === botKey) return path.join(botsDir, fileName);
    } catch {
      // ignore unreadable files
    }
  }
  throw new Error(`bot file not found for ${botKey}`);
}

export async function patchBotJson(dataDir, botKey, mutate) {
  const fp = await findBotJsonPath(dataDir, botKey);
  const bot = JSON.parse(await fs.readFile(fp, "utf8"));
  await mutate(bot);
  await fs.writeFile(fp, JSON.stringify(bot, null, 2), "utf8");
}

export async function getTrackedWorker(base, encodedBotKey, threadId) {
  const bot = (await fetch(`${base}/api/bots/${encodedBotKey}`).then((r) => r.json())).bot;
  return bot.dispatchedWorkers.find((w) => w.threadId === threadId);
}

export async function notifyFailedWorker(encodedBotKey, base, threadId, environmentId) {
  // Register a dispatched worker, then deliver a `failed` proactive report for it.
  await registerDispatchedWorker(base, decodeURIComponent(encodedBotKey), {
    messageId: `m-${threadId}`,
    actionId: `a-${threadId}`,
    threadId,
    environmentId,
    title: `失败任务-${threadId}`,
  });
  const res = await fetch(`${base}/api/bots/${encodedBotKey}/proactive-report`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      reportId: `worker-report:${threadId}:run-fail-1:failed`,
      eventKind: "failed",
      worker: {
        threadId,
        environmentId,
        title: `失败任务-${threadId}`,
        runId: "run-fail-1",
        runStatus: "failed",
        latestError: "build failed: exit 1",
      },
    }),
  });
  assert.equal(res.status, 200);
}

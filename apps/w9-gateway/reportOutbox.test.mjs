import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createReportOutbox, summarizeOpenWorkerWaits } from "./reportOutbox.mjs";

async function cleanupTempDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

async function makeTempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "w9bots-report-outbox-"));
}

function createSilentLogger() {
  const warnings = [];
  return {
    warnings,
    warn(...args) {
      warnings.push(args.join(" "));
    },
    info() {},
    error() {},
  };
}

function makeSampleEntry(overrides = {}) {
  return {
    reportId: "rep-1",
    botKey: "env-local:home-1",
    eventKind: "completed",
    worker: { threadId: "worker-1", title: "Build Release" },
    botContext: { channel: "feishu", chatId: "oc_123" },
    ...overrides,
  };
}

test("enqueue persists atomically to disk, survives crash/restart restore(), delivers and cleans disk file", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T00:00:00.000Z");
  const logger = createSilentLogger();

  const outbox1 = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger,
    nowFn: () => now,
  });

  const stored = await outbox1.enqueue(makeSampleEntry({ reportId: "rep-crash-1" }));
  assert.equal(stored.reportId, "rep-crash-1");
  assert.equal(stored.attempts, 0);
  assert.equal(stored.createdAt, "2026-12-24T00:00:00.000Z");

  // Verify persisted on disk before crash
  const outboxFile = path.join(dataDir, "report-outbox.json");
  const persistedBefore = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.equal(persistedBefore.entries.length, 1);
  assert.equal(persistedBefore.entries[0].reportId, "rep-crash-1");

  // Simulate process crash (dispose without delivering)
  outbox1.dispose();

  // Restart with a brand-new outbox instance after 5 seconds
  now += 5000;
  const deliveredEntries = [];
  const outbox2 = createReportOutbox({
    dataDir,
    deliver: async (entry) => {
      deliveredEntries.push(entry);
      return { ok: true };
    },
    logger,
    nowFn: () => now,
  });
  t.after(() => outbox2.dispose());

  const restored = await outbox2.restore();
  assert.deepEqual(restored, { restoredCount: 1, droppedCount: 0 });
  const statusBefore = outbox2.status();
  assert.equal(statusBefore.pendingCount, 1);
  assert.equal("worker" in statusBefore.entries[0], false);
  assert.equal("botContext" in statusBefore.entries[0], false);

  const dueRes = await outbox2.processDue();
  assert.deepEqual(dueRes, { attempted: 1, delivered: 1, failed: 0, dropped: 0 });
  assert.equal(deliveredEntries.length, 1);
  assert.equal(deliveredEntries[0].reportId, "rep-crash-1");
  assert.equal(outbox2.status().pendingCount, 0);
  assert.equal(await outbox2.markDelivered("rep-crash-1"), false);

  // Disk file should be cleaned (empty entries array)
  const persistedAfter = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.deepEqual(persistedAfter.entries, []);
});

test("restore({ autoProcess: true }) immediately delivers due persisted items", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T01:00:00.000Z");
  const outbox1 = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    nowFn: () => now,
  });
  await outbox1.enqueue(makeSampleEntry({ reportId: "rep-auto-1" }));
  // Push nextAttemptAt into the future via a failure, then verify restore resets it for prompt catch-up
  await outbox1.markFailed("rep-auto-1", "temporary network outage");
  outbox1.dispose();

  const deliveredIds = [];
  const outbox2 = createReportOutbox({
    dataDir,
    deliver: async (entry) => {
      deliveredIds.push(entry.reportId);
    },
    logger: createSilentLogger(),
    nowFn: () => now,
  });
  t.after(() => outbox2.dispose());

  const restored = await outbox2.restore({ autoProcess: true });
  assert.deepEqual(restored, { restoredCount: 1, droppedCount: 0 });
  assert.deepEqual(deliveredIds, ["rep-auto-1"]);
  assert.equal(outbox2.status().pendingCount, 0);
});

test("exponential backoff progression (2s -> 4s -> 8s -> 16s -> 32s -> 60s cap) with mocked clock", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T02:00:00.000Z");
  let callCount = 0;

  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => {
      callCount += 1;
      if (callCount % 2 === 1) {
        throw new Error(`boom-${callCount}`);
      }
      return { ok: false, error: `rejected-${callCount}` };
    },
    logger: createSilentLogger(),
    firstRetryMs: 2000,
    maxRetryMs: 60_000,
    maxAttempts: 12,
    nowFn: () => now,
  });
  t.after(() => outbox.dispose());

  await outbox.enqueue(makeSampleEntry({ reportId: "rep-backoff" }));

  const expectedDelays = [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000];
  for (let i = 0; i < expectedDelays.length; i += 1) {
    const res = await outbox.processDue();
    assert.deepEqual(res, { attempted: 1, delivered: 0, failed: 1, dropped: 0 });

    const st = outbox.status();
    assert.equal(st.pendingCount, 1);
    assert.equal(st.entries[0].attempts, i + 1);
    assert.equal(st.entries[0].nextAttemptAt, now + expectedDelays[i]);

    // 1ms before due -> should not attempt yet
    now += expectedDelays[i] - 1;
    const earlyRes = await outbox.processDue();
    assert.deepEqual(earlyRes, { attempted: 0, delivered: 0, failed: 0, dropped: 0 });

    // Exactly due -> ready for next iteration
    now += 1;
  }

  assert.equal(callCount, expectedDelays.length);
  const entry = outbox.status().entries[0];
  assert.equal(entry.lastError, "boom-7");
});

test("maxAttempts drop and maxAgeMs expiration drop during markFailed and restore", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T03:00:00.000Z");
  const logger = createSilentLogger();

  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: false, error: "still down" }),
    logger,
    firstRetryMs: 1000,
    maxRetryMs: 5000,
    maxAttempts: 3,
    maxAgeMs: 10_000,
    nowFn: () => now,
  });
  t.after(() => outbox.dispose());

  // 1) Drop via maxAttempts
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-max-attempts" }));
  let f = await outbox.markFailed("rep-max-attempts", "err-1");
  assert.equal(f.dropped, false);
  assert.equal(f.attempts, 1);
  f = await outbox.markFailed("rep-max-attempts", "err-2");
  assert.equal(f.dropped, false);
  assert.equal(f.attempts, 2);
  f = await outbox.markFailed("rep-max-attempts", "err-3");
  assert.deepEqual(f, { dropped: true, reason: "max_attempts" });
  assert.equal(outbox.status().pendingCount, 0);

  // 2) Drop via maxAgeMs on markFailed
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-max-age" }));
  now += 10_000;
  const ageDrop = await outbox.markFailed("rep-max-age", "too old");
  assert.deepEqual(ageDrop, { dropped: true, reason: "max_age" });
  assert.equal(outbox.status().pendingCount, 0);

  // 3) Drop expired entries on restore()
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-expire-on-restore" }));
  now += 5000;
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-fresh-on-restore" }));
  outbox.dispose();

  // Advance clock so first is >= 10s old (expired) and second is 6s old (valid)
  now += 6000;
  const outbox2 = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger,
    maxAttempts: 3,
    maxAgeMs: 10_000,
    nowFn: () => now,
  });
  t.after(() => outbox2.dispose());

  const restoreRes = await outbox2.restore();
  assert.deepEqual(restoreRes, { restoredCount: 1, droppedCount: 1 });
  assert.equal(outbox2.status().pendingCount, 1);
  assert.equal(outbox2.status().entries[0].reportId, "rep-fresh-on-restore");
  assert.ok(logger.warnings.length >= 3);
});

test("idempotent duplicate enqueue preserves attempts/createdAt and refreshes absent payload fields", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T04:00:00.000Z");
  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    nowFn: () => now,
  });
  t.after(() => outbox.dispose());

  const first = await outbox.enqueue({
    reportId: "rep-dup",
    botKey: "env-1:home-1",
    eventKind: "",
    worker: null,
    botContext: null,
    createdAt: "2026-12-24T03:50:00.000Z",
  });
  assert.equal(first.attempts, 0);
  assert.equal(first.createdAt, "2026-12-24T03:50:00.000Z");

  await outbox.markFailed("rep-dup", "first failure");
  now += 5000;

  const second = await outbox.enqueue({
    reportId: "rep-dup",
    botKey: "env-1:home-1",
    eventKind: "completed",
    worker: { threadId: "w-1" },
    botContext: { chatId: "c-1" },
    createdAt: "2026-12-24T04:05:00.000Z",
  });

  assert.equal(second.attempts, 1);
  assert.equal(second.createdAt, "2026-12-24T03:50:00.000Z");
  assert.equal(second.eventKind, "completed");
  assert.deepEqual(second.worker, { threadId: "w-1" });
  assert.deepEqual(second.botContext, { chatId: "c-1" });
  assert.equal(second.lastError, "first failure");

  // Third enqueue with different payload must not overwrite populated fields
  const third = await outbox.enqueue({
    reportId: "rep-dup",
    botKey: "env-1:home-1",
    eventKind: "failed",
    worker: { threadId: "w-2" },
    botContext: { chatId: "c-2" },
  });
  assert.equal(third.eventKind, "completed");
  assert.deepEqual(third.worker, { threadId: "w-1" });
  assert.deepEqual(third.botContext, { chatId: "c-1" });
});

test("in-flight guard prevents concurrent double delivery and lock serializes concurrent mutations", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let resolveDeliver;
  let deliverCalls = 0;

  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => {
      deliverCalls += 1;
      await new Promise((resolve) => {
        resolveDeliver = resolve;
      });
      return { ok: true };
    },
    logger: createSilentLogger(),
  });
  t.after(() => outbox.dispose());

  await outbox.enqueue(makeSampleEntry({ reportId: "rep-inflight" }));

  const firstRun = outbox.processDue();
  // Let microtask enter deliver()
  await Promise.resolve();
  assert.equal(outbox.status().inFlightCount, 1);

  const secondRun = await outbox.processDue();
  assert.deepEqual(secondRun, { attempted: 0, delivered: 0, failed: 0, dropped: 0 });
  assert.equal(deliverCalls, 1);

  // Concurrent enqueues while delivery is in flight must serialize cleanly
  await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      outbox.enqueue(makeSampleEntry({ reportId: `rep-concurrent-${idx}` })),
    ),
  );

  resolveDeliver();
  const firstRes = await firstRun;
  assert.deepEqual(firstRes, { attempted: 1, delivered: 1, failed: 0, dropped: 0 });
  assert.equal(deliverCalls, 1);
  assert.equal(outbox.status().inFlightCount, 0);
  assert.equal(outbox.status().pendingCount, 10);

  const persisted = JSON.parse(
    await fsp.readFile(path.join(dataDir, "report-outbox.json"), "utf8"),
  );
  assert.equal(persisted.entries.length, 10);
});

test("corrupt JSON recovery on restore() logs warning and resets cleanly", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  const outboxFile = path.join(dataDir, "report-outbox.json");
  await fsp.writeFile(outboxFile, "{corrupt json!!!", "utf8");

  const logger = createSilentLogger();
  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger,
  });
  t.after(() => outbox.dispose());

  const res = await outbox.restore();
  assert.deepEqual(res, { restoredCount: 0, droppedCount: 0 });
  assert.equal(outbox.status().pendingCount, 0);
  assert.equal(logger.warnings.length, 1);

  // Subsequent enqueue works and writes valid JSON
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-after-corrupt" }));
  const parsed = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].reportId, "rep-after-corrupt");
});

test("dispose() clears active retry timer and prevents further timer scheduling", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let deliverCalls = 0;
  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => {
      deliverCalls += 1;
      return { ok: true };
    },
    logger: createSilentLogger(),
    firstRetryMs: 30,
    maxRetryMs: 100,
  });

  await outbox.enqueue(makeSampleEntry({ reportId: "rep-timer" }));
  await outbox.markFailed("rep-timer", "transient error");
  outbox.dispose();

  // Wait longer than firstRetryMs; timer must not fire
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(deliverCalls, 0);

  // Even another markFailed after dispose() must not schedule a new timer
  await outbox.markFailed("rep-timer", "another error");
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(deliverCalls, 0);
});

test("scheduled retry timer automatically retries and delivers when active, and processDue reports dropped count", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let calls = 0;
  const outbox = createReportOutbox({
    dataDir,
    deliver: async (entry) => {
      calls += 1;
      if (entry.reportId === "rep-auto-retry") {
        return { ok: true };
      }
      return { ok: false, error: "permanent failure" };
    },
    logger: createSilentLogger(),
    firstRetryMs: 25,
    maxRetryMs: 100,
    maxAttempts: 1,
  });
  t.after(() => outbox.dispose());

  // 1) processDue reports dropped: 1 when final attempt fails
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-drop-due" }));
  const dropDue = await outbox.processDue();
  assert.deepEqual(dropDue, { attempted: 1, delivered: 0, failed: 1, dropped: 1 });
  assert.equal(outbox.status().pendingCount, 0);

  // 2) Active timer automatically delivers after backoff
  const dataDir2 = await makeTempDir();
  let resolveDelivered;
  const deliveredPromise = new Promise((resolve) => {
    resolveDelivered = resolve;
  });
  let retriedDelivered = 0;
  const outbox2 = createReportOutbox({
    dataDir: dataDir2,
    deliver: async () => {
      retriedDelivered += 1;
      resolveDelivered();
      return { ok: true };
    },
    logger: createSilentLogger(),
    firstRetryMs: 25,
    maxRetryMs: 100,
    maxAttempts: 3,
  });
  t.after(async () => {
    outbox2.dispose();
    await fsp.rm(dataDir2, { recursive: true, force: true, maxRetries: 3 });
  });

  await outbox2.enqueue(makeSampleEntry({ reportId: "rep-auto-retry" }));
  await outbox2.markFailed("rep-auto-retry", "temporary glitch");
  await Promise.race([
    deliveredPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("retry timer timeout")), 2000)),
  ]);
  // Wait briefly for markDelivered persistence to finish after deliver() resolves
  for (let i = 0; i < 40 && outbox2.status().pendingCount > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(retriedDelivered, 1);
  assert.equal(outbox2.status().pendingCount, 0);
  assert.equal(calls, 1);
});

test("summarizeOpenWorkerWaits covers running, attention, recentFailed, stale filtering, and empty state", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const hoursAgo = (h) => new Date(now - h * 60 * 60 * 1000).toISOString();

  // Empty / non-array state
  const empty = summarizeOpenWorkerWaits([], now);
  assert.deepEqual(empty, {
    runningCount: 0,
    attentionCount: 0,
    recentFailedCount: 0,
    running: [],
    attention: [],
    recentFailed: [],
    promptBlock: "",
  });
  assert.equal(summarizeOpenWorkerWaits(null, now).promptBlock, "");

  const workers = [
    // Active running (<= 24h)
    {
      threadId: "t-run-1",
      environmentId: "env-mac",
      title: "编译 iOS 测试包",
      status: "dispatched",
      dispatchedAt: hoursAgo(2),
      updatedAt: hoursAgo(1),
    },
    // Boundary running (= 24h) -> included
    {
      threadId: "t-run-24h",
      environmentId: "env-mac",
      title: "长耗时同步任务",
      status: "dispatched",
      dispatchedAt: hoursAgo(24),
      updatedAt: hoursAgo(24),
    },
    // Stale running (> 24h) -> filtered out
    {
      threadId: "t-run-stale",
      environmentId: "env-mac",
      title: "已过期运行任务",
      status: "dispatched",
      dispatchedAt: hoursAgo(25),
      updatedAt: hoursAgo(25),
    },
    // Active attention (within 72h)
    {
      threadId: "t-attn-1",
      environmentId: "env-srv",
      title: "数据库迁移审批",
      status: "attention",
      dispatchedAt: hoursAgo(30),
      updatedAt: hoursAgo(10),
    },
    // Attention without timestamp -> still included until resolved
    {
      threadId: "t-attn-nots",
      environmentId: "env-srv",
      title: "确认生产发布窗口",
      status: "attention",
    },
    // Stale attention (> 72h) -> filtered out
    {
      threadId: "t-attn-stale",
      environmentId: "env-srv",
      title: "超期未处理审批",
      status: "attention",
      updatedAt: hoursAgo(73),
    },
    // Recent failed (<= 2h)
    {
      threadId: "t-fail-recent",
      environmentId: "env-linux",
      title: "Android 打包",
      status: "failed",
      updatedAt: hoursAgo(1.5),
    },
    // Stale failed (> 2h) -> filtered out
    {
      threadId: "t-fail-stale",
      environmentId: "env-linux",
      title: "旧失败任务",
      status: "failed",
      updatedAt: hoursAgo(3),
    },
    // Completed / settled -> ignored
    {
      threadId: "t-done",
      environmentId: "env-mac",
      title: "已完成任务",
      status: "completed",
      updatedAt: hoursAgo(0.1),
    },
  ];

  const summary = summarizeOpenWorkerWaits(workers, now);
  assert.equal(summary.runningCount, 2);
  assert.equal(summary.attentionCount, 2);
  assert.equal(summary.recentFailedCount, 1);

  assert.deepEqual(
    summary.running.map((w) => w.threadId),
    ["t-run-1", "t-run-24h"],
  );
  assert.deepEqual(
    summary.attention.map((w) => w.threadId),
    ["t-attn-1", "t-attn-nots"],
  );
  assert.deepEqual(
    summary.recentFailed.map((w) => w.threadId),
    ["t-fail-recent"],
  );

  // Verify Chinese promptBlock contents
  assert.ok(summary.promptBlock.includes("reply_to_worker"));
  assert.ok(summary.promptBlock.includes("t-attn-1"));
  assert.ok(summary.promptBlock.includes("数据库迁移审批"));
  assert.ok(summary.promptBlock.includes("t-run-1"));
  assert.ok(summary.promptBlock.includes("编译 iOS 测试包"));
  assert.ok(summary.promptBlock.includes("t-fail-recent"));
  assert.ok(!summary.promptBlock.includes("t-run-stale"));
  assert.ok(!summary.promptBlock.includes("t-attn-stale"));
  assert.ok(!summary.promptBlock.includes("t-fail-stale"));
  assert.ok(!summary.promptBlock.includes("t-done"));
});

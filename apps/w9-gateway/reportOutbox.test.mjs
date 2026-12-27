/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  createReportOutbox,
  summarizeOpenWorkerWaits,
  STALE_WARN_AGE_MS,
  STALE_WARN_LABEL,
} from "./reportOutbox.mjs";

const assert = NodeAssert.default;
const fsp = NodeFSP;
const os = NodeOS;
const path = NodePath;
const test = NodeTest.default;

async function cleanupTempDir(dir) {
  // Outbox instances may still have a 0ms retry timer armed while after-hooks run (e.g. enqueue arms an
  // immediate timer, and dispose hooks can run after this cleanup). Removing, yielding a macrotask and
  // re-checking guarantees a late persist() cannot leave a recreated directory behind.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    await new Promise((resolve) => setTimeout(resolve, 3));
    try {
      await fsp.access(dir);
    } catch {
      return;
    }
  }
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

/**
 * Deterministic timer double for createReportOutbox({ setTimeoutFn, clearTimeoutFn }):
 * records every scheduled delay and only fires timers when the test explicitly asks.
 */
function createManualTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    pendingDelays() {
      return [...pending.values()].map((t) => t.ms);
    },
    setTimeoutFn(fn, ms) {
      const id = ++seq;
      pending.set(id, { fn, ms });
      return { id, unref() {} };
    },
    clearTimeoutFn(handle) {
      if (handle && typeof handle === "object") pending.delete(handle.id);
    },
    fireNext() {
      const [id, t] = [...pending.entries()].sort((a, b) => a[1].ms - b[1].ms)[0] ?? [];
      if (!t) throw new Error("no pending timer to fire");
      pending.delete(id);
      t.fn();
    },
  };
}

async function waitUntil(pred, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await pred()) return true;
    await new Promise((r) => setTimeout(r, 2));
  }
  return pred();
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

test("restore({ autoProcess: true }) preserves future backoff and delivers once due", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));

  let now = Date.parse("2026-12-24T01:00:00.000Z");
  const timers1 = createManualTimers();
  const outbox1 = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    nowFn: () => now,
    setTimeoutFn: timers1.setTimeoutFn,
    clearTimeoutFn: timers1.clearTimeoutFn,
  });
  await outbox1.enqueue(makeSampleEntry({ reportId: "rep-auto-1" }));
  await outbox1.markFailed("rep-auto-1", "temporary network outage");
  const expectedNext = now + 2000;
  assert.deepEqual(
    timers1.pendingDelays(),
    [2000],
    "markFailed schedules a single future retry timer",
  );
  outbox1.dispose();
  assert.deepEqual(timers1.pendingDelays(), [], "dispose() clears the scheduled retry timer");

  const deliveredIds = [];
  const timers2 = createManualTimers();
  const outbox2 = createReportOutbox({
    dataDir,
    deliver: async (entry) => {
      deliveredIds.push(entry.reportId);
    },
    logger: createSilentLogger(),
    nowFn: () => now,
    setTimeoutFn: timers2.setTimeoutFn,
    clearTimeoutFn: timers2.clearTimeoutFn,
  });
  t.after(() => outbox2.dispose());

  const restored = await outbox2.restore({ autoProcess: true });
  assert.deepEqual(restored, { restoredCount: 1, droppedCount: 0 });
  assert.deepEqual(
    deliveredIds,
    [],
    "future nextAttemptAt must survive restore without a retry storm",
  );
  assert.equal(outbox2.status().pendingCount, 1);
  assert.equal(outbox2.status().entries[0].nextAttemptAt, expectedNext);
  // autoProcess must NOT schedule an immediate (0ms) retry: only the future backoff timer remains.
  assert.deepEqual(timers2.pendingDelays(), [2000]);

  now = expectedNext;
  const due = await outbox2.processDue();
  assert.equal(due.delivered, 1);
  assert.deepEqual(deliveredIds, ["rep-auto-1"]);
  assert.equal(outbox2.status().pendingCount, 0);
  assert.deepEqual(timers2.pendingDelays(), [], "no timer may linger once the outbox is drained");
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
  let retryTimeout = null;
  try {
    await Promise.race([
      deliveredPromise,
      new Promise((_, reject) => {
        retryTimeout = setTimeout(() => reject(new Error("retry timer timeout")), 2000);
      }),
    ]);
  } finally {
    clearTimeout(retryTimeout);
  }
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
    recentInterruptedCount: 0,
    running: [],
    attention: [],
    recentFailed: [],
    recentInterrupted: [],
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
    // Recent interrupted (<= 2h) -> included in prompt report
    {
      threadId: "t-int-recent",
      environmentId: "env-mac",
      title: "被中断的发布任务",
      status: "interrupted",
      updatedAt: hoursAgo(0.5),
    },
    // Stale interrupted (> 2h) -> filtered out
    {
      threadId: "t-int-stale",
      environmentId: "env-mac",
      title: "旧中断任务",
      status: "interrupted",
      updatedAt: hoursAgo(2.5),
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
  assert.equal(summary.recentInterruptedCount, 1);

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
  assert.deepEqual(
    summary.recentInterrupted.map((w) => w.threadId),
    ["t-int-recent"],
  );

  // Verify Chinese promptBlock contents
  assert.ok(summary.promptBlock.includes("reply_to_worker"));
  assert.ok(summary.promptBlock.includes("t-attn-1"));
  assert.ok(summary.promptBlock.includes("数据库迁移审批"));
  assert.ok(summary.promptBlock.includes("t-run-1"));
  assert.ok(summary.promptBlock.includes("编译 iOS 测试包"));
  assert.ok(summary.promptBlock.includes("t-fail-recent"));
  assert.ok(summary.promptBlock.includes("t-int-recent"));
  assert.ok(summary.promptBlock.includes("被中断的发布任务"));
  assert.ok(summary.promptBlock.includes("近期中断"));
  assert.ok(!summary.promptBlock.includes("t-run-stale"));
  assert.ok(!summary.promptBlock.includes("t-attn-stale"));
  assert.ok(!summary.promptBlock.includes("t-fail-stale"));
  assert.ok(!summary.promptBlock.includes("t-int-stale"));
  assert.ok(!summary.promptBlock.includes("t-done"));
});

test("outbox redacts secrets on disk, writes 0600 permissions, normalizes null fields, and persists stage updates", async (t) => {
  const dataDir = await makeTempDir();
  const redact = (s) => String(s).replace(/sk-secret-[a-z0-9]+/gi, "[REDACTED]");
  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    redact,
  });
  t.after(async () => {
    outbox.dispose();
    await cleanupTempDir(dataDir);
  });

  await outbox.enqueue({
    reportId: "rep-secret-1",
    botKey: "env-1:bot-1",
    eventKind: "completed",
    worker: { title: "Leak check", latestAssistantReply: "token is sk-secret-1234567890" },
    botContext: null,
  });
  await outbox.updateStage("rep-secret-1", { persisted: true, broadcasted: true });
  await outbox.markFailed("rep-secret-1", "upstream failed with sk-secret-9999999999");

  const filePath = path.join(dataDir, "report-outbox.json");
  const raw = await fsp.readFile(filePath, "utf8");
  assert.equal(raw.includes("sk-secret-"), false);
  const st = await fsp.stat(filePath);
  assert.equal(st.mode & 0o777, 0o600);

  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed.entries[0].botContext, {});
  assert.deepEqual(parsed.entries[0].stage, { persisted: true, broadcasted: true });
  assert.match(parsed.entries[0].lastError, /\[REDACTED\]/);

  // Verify null worker/botContext normalize on restore too
  const outbox2 = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    redact,
  });
  t.after(() => outbox2.dispose());
  const res = await outbox2.restore();
  assert.equal(res.restoredCount, 1);
});

test("outbox respects { skipped: true } sentinel, rewrites legacy unredacted files on restore, and rolls back on persist failure", async (t) => {
  const dataDir = await makeTempDir();
  const redact = (s) => String(s).replace(/sk-legacy-[a-z0-9]+/gi, "[REDACTED]");
  t.after(() => cleanupTempDir(dataDir));

  // 1) Legacy unredacted outbox file on disk is marked dirty and rewritten redacted on restore()
  const outboxFile = path.join(dataDir, "report-outbox.json");
  let fakeNow = Date.now();
  await fsp.writeFile(
    outboxFile,
    JSON.stringify({
      version: 1,
      entries: [
        {
          reportId: "rep-legacy-1",
          botKey: "env-1:bot-1",
          eventKind: "completed",
          worker: { title: "leaked sk-legacy-abcdef123456" },
          botContext: {},
          createdAt: new Date(fakeNow).toISOString(),
          attempts: 0,
          nextAttemptAt: fakeNow - 1_000,
          lastError: "err sk-legacy-999999",
        },
      ],
    }),
    "utf8",
  );

  let skipMode = true;
  let deliverCalls = 0;
  const timers = createManualTimers();
  const outbox = createReportOutbox({
    dataDir,
    nowFn: () => fakeNow,
    deliver: async () => {
      deliverCalls += 1;
      return skipMode ? { skipped: true } : { ok: true };
    },
    logger: createSilentLogger(),
    redact,
    firstRetryMs: 300,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  t.after(() => outbox.dispose());

  await outbox.restore();
  // restore() arms a 0ms timer for the overdue entry; the manual timer lets us drive processDue()
  // deterministically instead of racing a real macrotask.
  assert.deepEqual(timers.pendingDelays(), [0], "overdue entry arms an immediate retry timer");
  // 2) { skipped: true } leaves entry untouched AND defers timer (no 0ms hot-spin!)
  const skippedRes = await outbox.processDue();
  const rewritten = await fsp.readFile(outboxFile, "utf8");
  assert.equal(rewritten.includes("sk-legacy-"), false);
  assert.match(rewritten, /\[REDACTED\]/);
  assert.deepEqual(skippedRes, { attempted: 1, delivered: 0, failed: 0, dropped: 0 });
  assert.equal(outbox.status().pendingCount, 1);
  assert.equal(outbox.status().entries[0].attempts, 0);
  assert.equal(deliverCalls, 1);
  // The 0ms timer was replaced by a deferred timer (>= 250ms floor) — no hot-spin.
  assert.equal(timers.pendingDelays().length, 1);
  assert.ok(
    timers.pendingDelays()[0] >= 250,
    `skipped entry must be deferred, got ${timers.pendingDelays()[0]}ms`,
  );
  // Once the entry is no longer skipped and the deferral window has elapsed, firing the deferred
  // timer delivers it exactly once more.
  skipMode = false;
  fakeNow += timers.pendingDelays()[0];
  timers.fireNext();
  assert.ok(
    await waitUntil(() => outbox.status().pendingCount === 0),
    "deferred timer must deliver the entry",
  );
  assert.equal(deliverCalls, 2);
  assert.deepEqual(timers.pendingDelays(), []);

  // 3) Roll back in-memory mutation if persistence fails (e.g. dataDir becomes a file)
  const badPath = path.join(dataDir, "not-a-dir");
  await fsp.writeFile(badPath, "blocker", "utf8");
  const failingOutbox = createReportOutbox({
    dataDir: path.join(badPath, "nested"),
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
  });
  t.after(() => failingOutbox.dispose());
  await assert.rejects(
    failingOutbox.enqueue({
      reportId: "rep-cant-persist",
      botKey: "env-1:b1",
      eventKind: "completed",
    }),
  );
  assert.equal(failingOutbox.status().pendingCount, 0);
});

test("summarizeOpenWorkerWaits flags dispatched workers silent beyond STALE_WARN_AGE_MS as likely-lost", () => {
  assert.equal(STALE_WARN_AGE_MS, 2 * 60 * 60 * 1000);
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const hoursAgo = (h) => new Date(now - h * 60 * 60 * 1000).toISOString();

  const workers = [
    // Fresh heartbeat/report within 2h -> NOT flagged
    {
      threadId: "t-fresh",
      environmentId: "env-mac",
      title: "刚更新过的任务",
      status: "dispatched",
      dispatchedAt: hoursAgo(3),
      updatedAt: hoursAgo(1),
    },
    // Exactly at the 2h boundary -> NOT flagged (must exceed)
    {
      threadId: "t-boundary",
      environmentId: "env-mac",
      title: "刚好两小时",
      status: "dispatched",
      dispatchedAt: hoursAgo(2),
      updatedAt: hoursAgo(2),
    },
    // Silent 10h (no report, no heartbeat) -> flagged in prompt text
    {
      threadId: "t-zombie-10h",
      environmentId: "env-mac",
      title: "十小时僵尸任务",
      status: "dispatched",
      dispatchedAt: hoursAgo(10),
      updatedAt: hoursAgo(10),
    },
    // Dispatched with only dispatchedAt (never updated) and 3h old -> flagged
    {
      threadId: "t-zombie-3h",
      environmentId: "env-client",
      title: "三小时无回传",
      status: "dispatched",
      dispatchedAt: hoursAgo(3),
    },
    // Attention/failed are not dispatched status -> never get the stale label
    {
      threadId: "t-attn-old",
      environmentId: "env-srv",
      title: "旧审批",
      status: "attention",
      updatedAt: hoursAgo(30),
    },
  ];

  const summary = summarizeOpenWorkerWaits(workers, now);
  assert.equal(summary.runningCount, 4);
  const byId = Object.fromEntries(summary.running.map((w) => [w.threadId, w]));
  assert.equal(byId["t-fresh"].stale, false);
  assert.equal(byId["t-boundary"].stale, false);
  assert.equal(byId["t-zombie-10h"].stale, true);
  assert.equal(byId["t-zombie-3h"].stale, true);

  const lines = summary.promptBlock.split("\n");
  const lineFor = (id) => lines.find((l) => l.includes(id)) || "";
  assert.ok(
    lineFor("t-zombie-10h").includes(STALE_WARN_LABEL),
    "10h silent dispatched worker must carry stale label",
  );
  assert.ok(
    lineFor("t-zombie-3h").includes("【疑似失联/超2小时未回传】"),
    "3h silent dispatched worker must carry stale label",
  );
  assert.ok(!lineFor("t-fresh").includes("疑似失联"), "fresh worker must not be flagged stale");
  assert.ok(
    !lineFor("t-boundary").includes("疑似失联"),
    "exact 2h boundary must not be flagged stale",
  );
  assert.ok(
    !summary.promptBlock.includes("t-attn-old）【疑似失联"),
    "attention entries must not get dispatched stale label",
  );

  // Default nowMs path works without throwing
  const live = summarizeOpenWorkerWaits(workers);
  assert.equal(live.runningCount >= 0, true);
});

test("summarizeOpenWorkerWaits honors maxRunningAgeMs and environment override", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const workers = [
    {
      threadId: "old",
      status: "dispatched",
      updatedAt: new Date(now - 7 * 60 * 60 * 1000).toISOString(),
    },
  ];
  assert.equal(summarizeOpenWorkerWaits(workers, now, 6 * 60 * 60 * 1000).runningCount, 0);
  const previous = process.env.W9_WORKER_POLL_MAX_AGE_MS;
  process.env.W9_WORKER_POLL_MAX_AGE_MS = String(8 * 60 * 60 * 1000);
  try {
    assert.equal(summarizeOpenWorkerWaits(workers, now).runningCount, 1);
  } finally {
    if (previous === undefined) delete process.env.W9_WORKER_POLL_MAX_AGE_MS;
    else process.env.W9_WORKER_POLL_MAX_AGE_MS = previous;
  }
});

test("two report outbox instances merge concurrent enqueues", async (t) => {
  const dataDir = await makeTempDir();
  const first = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    firstRetryMs: 60000,
  });
  const second = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    firstRetryMs: 60000,
  });
  const restored = createReportOutbox({ dataDir, deliver: async () => ({ ok: true }) });
  // Dispose timers before removing the directory: enqueue() arms immediate retry timers.
  t.after(async () => {
    first.dispose();
    second.dispose();
    restored.dispose();
    await cleanupTempDir(dataDir);
  });
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? first : second).enqueue({ reportId: `cross-${index}`, botKey: "Tibo" }),
    ),
  );
  assert.equal((await restored.restore()).restoredCount, 20);
});

test("outbox lock: stale foreign lock is reclaimed and released cleanly", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));
  const lockPath = path.join(dataDir, "report-outbox.json.lock");
  await fsp.writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: "1111222233334444", acquiredAt: Date.now() - 5000 }),
    "utf8",
  );
  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    lockStaleMs: 60,
    lockTimeoutMs: 2000,
    lockPollMinMs: 10,
    lockPollMaxMs: 15,
  });
  t.after(() => outbox.dispose());

  const item = await outbox.enqueue(makeSampleEntry({ reportId: "lock-stale-1" }));
  assert.equal(item.reportId, "lock-stale-1");
  assert.equal(outbox.status().pendingCount, 1);
  await assert.rejects(fsp.readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
  assert.deepEqual((await fsp.readdir(dataDir)).sort(), ["report-outbox.json"]);
});

test("outbox lock: a fresh foreign lock makes enqueue time out and is never deleted", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));
  const lockPath = path.join(dataDir, "report-outbox.json.lock");
  const foreign = JSON.stringify({ pid: 4242, nonce: "aaaabbbbccccdddd", acquiredAt: Date.now() });
  await fsp.writeFile(lockPath, foreign, "utf8");

  const outbox = createReportOutbox({
    dataDir,
    deliver: async () => ({ ok: true }),
    logger: createSilentLogger(),
    lockStaleMs: 5000,
    lockTimeoutMs: 120,
    lockPollMinMs: 10,
    lockPollMaxMs: 15,
  });
  t.after(() => outbox.dispose());

  const started = Date.now();
  await assert.rejects(
    outbox.enqueue(makeSampleEntry({ reportId: "lock-fresh-1" })),
    /Timed out acquiring report outbox lock/,
  );
  assert.ok(Date.now() - started < 3000, "timeout override must keep the test fast");
  assert.equal(await fsp.readFile(lockPath, "utf8"), foreign, "foreign lock must be preserved");
  assert.equal(outbox.status().pendingCount, 0, "failed enqueue must roll back in-memory state");
});

test("reportOutbox re-exports structured silent report helpers", async () => {
  const mod = await import("./reportOutbox.mjs");
  assert.equal(typeof mod.isStructuredSilentReport, "function");
  assert.equal(typeof mod.shouldSuppressSilentReport, "function");
  assert.equal(mod.isStructuredSilentReport('{"silent":true}'), true);
  assert.equal(mod.isStructuredSilentReport('{"status":"noop","error":"db down"}'), false);
  assert.equal(mod.isStructuredSilentReport("已完成迁移并推送，无异常。"), false);
  const decision = mod.shouldSuppressSilentReport("HEARTBEAT_OK");
  assert.equal(decision.suppress, true);
  assert.equal(decision.cleaned, "");
});

test("B07-001 mergeDiskEntries never resurrects dirty entries missing a valid botKey and cleans them on persist", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));
  const outboxFile = path.join(dataDir, "report-outbox.json");
  const now = Date.parse("2026-12-24T05:00:00.000Z");
  const logger = createSilentLogger();

  // A foreign/legacy writer left dirty entries on disk: missing botKey, blank botKey,
  // and one valid entry that must still be merged.
  await fsp.writeFile(
    outboxFile,
    JSON.stringify({
      version: 1,
      entries: [
        {
          reportId: "dirty-missing-botkey",
          eventKind: "completed",
          createdAt: new Date(now).toISOString(),
        },
        { reportId: "dirty-blank-botkey", botKey: "   ", eventKind: "completed" },
        {
          reportId: "good-entry",
          botKey: "kckj:bot-1",
          eventKind: "completed",
          createdAt: new Date(now).toISOString(),
        },
      ],
    }),
    "utf8",
  );

  const delivered = [];
  const outbox = createReportOutbox({
    dataDir,
    logger,
    nowFn: () => now,
    deliver: async (entry) => {
      delivered.push(entry.reportId);
      return { ok: true };
    },
  });
  t.after(() => outbox.dispose());

  // enqueue() → persistUnlocked() → mergeDiskEntries(): dirty rows must be ignored.
  await outbox.enqueue(makeSampleEntry({ reportId: "fresh-entry", botKey: "kckj:bot-1" }));
  const ids = outbox
    .status()
    .entries.map((entry) => entry.reportId)
    .sort();
  assert.deepEqual(
    ids,
    ["fresh-entry", "good-entry"],
    "dirty entries without botKey must not enter memory",
  );
  assert.equal(
    outbox
      .status()
      .entries.every((entry) => typeof entry.botKey === "string" && entry.botKey.length > 0),
    true,
  );

  // The rewritten payload drops the dirty rows from disk.
  const persisted = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.deepEqual(persisted.entries.map((entry) => entry.reportId).sort(), [
    "fresh-entry",
    "good-entry",
  ]);

  // Dirty entries are never delivered.
  const due = await outbox.processDue();
  assert.equal(due.delivered, 2);
  assert.deepEqual(delivered.sort(), ["fresh-entry", "good-entry"]);
});

test("B07-001 mergeDiskEntries does not resurrect entries already delivered or dropped by this instance", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));
  const outboxFile = path.join(dataDir, "report-outbox.json");
  const now = Date.parse("2026-12-24T06:00:00.000Z");

  const outbox = createReportOutbox({
    dataDir,
    logger: createSilentLogger(),
    nowFn: () => now,
    deliver: async () => ({ ok: true }),
  });
  t.after(() => outbox.dispose());

  await outbox.enqueue(makeSampleEntry({ reportId: "rep-delivered", botKey: "kckj:bot-1" }));
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-dropped", botKey: "kckj:bot-1" }));
  assert.equal(await outbox.markDelivered("rep-delivered"), true);
  const dropped = await outbox.markFailed("rep-dropped", "permanent");
  assert.equal(dropped.dropped, false); // still pending under default maxAttempts
  await outbox.markDelivered("rep-dropped");
  assert.equal(outbox.status().pendingCount, 0);

  // A stale writer puts the old delivered rows back on disk.
  const staleEntry = {
    reportId: "rep-delivered",
    botKey: "kckj:bot-1",
    eventKind: "completed",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    attempts: 0,
    nextAttemptAt: now,
    lastError: null,
  };
  await fsp.writeFile(
    outboxFile,
    JSON.stringify({
      version: 1,
      entries: [staleEntry, { ...staleEntry, reportId: "rep-dropped" }],
    }),
    "utf8",
  );

  // The next persist merges the disk snapshot but must respect removedIds.
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-new", botKey: "kckj:bot-1" }));
  assert.deepEqual(
    outbox.status().entries.map((entry) => entry.reportId),
    ["rep-new"],
  );
  const persisted = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.deepEqual(
    persisted.entries.map((entry) => entry.reportId),
    ["rep-new"],
  );
});

test("B07-002 persist failure rolls back removedIds tombstones for markDelivered and markFailed drops", async (t) => {
  const dataDir = await makeTempDir();
  t.after(async () => {
    await fsp.chmod(dataDir, 0o755).catch(() => {});
    await cleanupTempDir(dataDir);
  });
  const now = Date.parse("2026-12-24T07:00:00.000Z");
  const outboxFile = path.join(dataDir, "report-outbox.json");

  const outbox = createReportOutbox({
    dataDir,
    logger: createSilentLogger(),
    nowFn: () => now,
    maxAttempts: 1,
    deliver: async () => ({ ok: true }),
  });
  t.after(() => outbox.dispose());

  await outbox.enqueue(makeSampleEntry({ reportId: "rep-rollback-deliver", botKey: "kckj:bot-1" }));
  await outbox.enqueue(makeSampleEntry({ reportId: "rep-rollback-drop", botKey: "kckj:bot-1" }));

  // Make the data directory read-only so the next lock acquisition/persist fails.
  await fsp.chmod(dataDir, 0o555);
  try {
    await assert.rejects(outbox.markDelivered("rep-rollback-deliver"));
    assert.equal(outbox.status().pendingCount, 2, "item must be restored after failed persist");
    assert.equal(
      outbox.status().removedIdCount,
      0,
      "removedIds tombstone must roll back with the item",
    );

    await assert.rejects(outbox.markFailed("rep-rollback-drop", "permanent"));
    assert.equal(
      outbox.status().pendingCount,
      2,
      "dropped item must be restored after failed persist",
    );
    assert.equal(
      outbox.status().removedIdCount,
      0,
      "removedIds tombstone must roll back for markFailed drops",
    );
    const restored = outbox
      .status()
      .entries.find((entry) => entry.reportId === "rep-rollback-drop");
    assert.equal(restored.attempts, 0, "attempts counter must roll back too");
  } finally {
    await fsp.chmod(dataDir, 0o755);
  }

  // Once persistence works again the same operations succeed and write tombstones.
  assert.equal(await outbox.markDelivered("rep-rollback-deliver"), true);
  const dropped = await outbox.markFailed("rep-rollback-drop", "permanent");
  assert.deepEqual(dropped, { dropped: true, reason: "max_attempts" });
  assert.equal(outbox.status().pendingCount, 0);
  assert.equal(outbox.status().removedIdCount, 2);
  const persisted = JSON.parse(await fsp.readFile(outboxFile, "utf8"));
  assert.deepEqual(persisted.entries, []);
});

test("B07-002 knownDiskIds and removedIds stay bounded by maxTrackedIds", async (t) => {
  const dataDir = await makeTempDir();
  t.after(() => cleanupTempDir(dataDir));
  const now = Date.parse("2026-12-24T08:00:00.000Z");

  const outbox = createReportOutbox({
    dataDir,
    logger: createSilentLogger(),
    nowFn: () => now,
    maxTrackedIds: 3,
    deliver: async () => ({ ok: true }),
  });
  t.after(() => outbox.dispose());

  for (let i = 0; i < 12; i += 1) {
    const reportId = `rep-bounded-${i}`;
    await outbox.enqueue(makeSampleEntry({ reportId, botKey: "kckj:bot-1" }));
    assert.ok(
      outbox.status().knownDiskIdCount <= 3,
      `knownDiskIds exceeded cap after enqueue #${i}`,
    );
    assert.equal(await outbox.markDelivered(reportId), true);
    assert.ok(outbox.status().removedIdCount <= 3, `removedIds exceeded cap after delivery #${i}`);
    assert.ok(
      outbox.status().knownDiskIdCount <= 3,
      `knownDiskIds exceeded cap after delivery #${i}`,
    );
  }
  assert.equal(outbox.status().pendingCount, 0);
  assert.equal(outbox.status().removedIdCount, 3);
  assert.equal(outbox.status().knownDiskIdCount <= 3, true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  createIncrementalMessageStore,
  createTwoPhaseReporter,
  createKeepAliveAgentPool,
  createSseDeltaBatcher,
  createMcpSessionPool,
  createBoundedConcurrentPoller,
} from "./syncAndPerf.mjs";

function makeStore() {
  const db = new DatabaseSync(":memory:");
  return { db, close: () => db.close() };
}

 test("incremental row store supports append, afterSeq, ETag 304 and in-place revision", () => {
  const store = makeStore();
  let clock = 1000;
  const messages = createIncrementalMessageStore({ store, now: () => clock });
  const first = messages.appendMessage({ botKey: "bot-a", messageId: "m1", role: "assistant", content: "one" });
  assert.equal(first.seq, 1);
  assert.equal(messages.appendMessage({ botKey: "bot-a", messageId: "m1", role: "assistant", content: "different" }).seq, 1);
  clock = 1001;
  const second = messages.appendMessage({ botKey: "bot-a", messageId: "m2", role: "assistant", content: "two", metadata: { x: 1 } });
  assert.equal(second.seq, 2);
  const page = messages.getDelta({ botKey: "bot-a", afterSeq: 1, updatedSinceMs: 1000 });
  assert.deepEqual(page.messages.map((m) => m.messageId), ["m2"]);
  assert.equal(page.updatedMessages.length, 0);
  const unchanged = messages.getDelta({ botKey: "bot-a", afterSeq: 2, updatedSinceMs: clock, ifNoneMatch: page.etag });
  assert.equal(unchanged.notModified, true);
  const etag = messages.getDelta({ botKey: "bot-a", afterSeq: 2, updatedSinceMs: clock + 1 }).etag;
  const hit = messages.getDelta({ botKey: "bot-a", afterSeq: 2, updatedSinceMs: clock + 1, ifNoneMatch: etag });
  assert.equal(hit.notModified, true);
  clock = 1002;
  const patched = messages.patchMessage({ botKey: "bot-a", messageId: "m1", content: "one refined", status: "refined", metadataPatch: { y: 2 } });
  assert.equal(patched.revision, 2);
  assert.deepEqual(patched.metadata, { y: 2 });
  const revised = messages.getDelta({ botKey: "bot-a", afterSeq: 2, updatedSinceMs: 1001 });
  assert.deepEqual(revised.updatedMessages.map((m) => m.content), ["one refined"]);
  store.close();
});

test("100 sequential message writes remain fast and monotonic", () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store });
  const started = performance.now();
  for (let i = 0; i < 100; i++) messages.appendMessage({ botKey: "bench", messageId: `m${i}`, role: "assistant", content: `token-${i}` });
  const elapsed = performance.now() - started;
  assert.equal(messages.getDelta({ botKey: "bench", afterSeq: 0 }).messages.length, 100);
  assert.ok(elapsed < 1000, `100 row writes took ${elapsed.toFixed(1)}ms`);
  store.close();
});

test("two phase reporter broadcasts immediately and refines in place", async () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store });
  const events = [];
  const reporter = createTwoPhaseReporter({
    messageStore: messages,
    onBroadcast: (event) => events.push(event),
    refineFn: async () => { await new Promise((resolve) => setTimeout(resolve, 2)); return { content: "精炼结论" }; },
  });
  const result = reporter.reportWorkerEvent({ botKey: "bot", reportId: "r1", eventKind: "done", title: "快报", rawConclusion: "原始结论", threadUrl: "https://t/1" });
  assert.ok(result.fastMs < 50);
  assert.equal(events[0].type, "proactive_fast");
  const refined = await result.refinementPromise;
  assert.equal(refined.status, "refined");
  assert.equal(refined.revision, 2);
  assert.equal(events[1].type, "proactive_refined");
  store.close();
});

test("refine failure silently preserves provisional report", async () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store });
  const events = [];
  const reporter = createTwoPhaseReporter({ messageStore: messages, onBroadcast: (event) => events.push(event), refineFn: async () => { throw new Error("upstream"); } });
  const result = reporter.reportWorkerEvent({ botKey: "bot", reportId: "r2", eventKind: "error", title: "快报", rawConclusion: "原始" });
  assert.equal(await result.refinementPromise, null);
  assert.equal(messages.getDelta({ botKey: "bot" }).messages[0].status, "provisional");
  assert.equal(events.length, 1);
  store.close();
});

test("SSE batcher merges token fragments and flushes controls in order", async () => {
  const frames = [];
  const batcher = createSseDeltaBatcher({ flushIntervalMs: 24, maxBatchBytes: 512, onFlush: (frame) => frames.push(frame) });
  for (let i = 0; i < 50; i++) batcher.pushDelta("x");
  batcher.pushControl({ type: "status", value: "running" });
  batcher.pushDelta("done");
  batcher.pushControl({ type: "done" });
  batcher.close();
  assert.equal(frames[0].type, "delta");
  assert.equal(frames[0].text, "x".repeat(50));
  assert.equal(frames[0].mergedChunks, 50);
  assert.equal(frames[1].type, "status");
  assert.equal(frames[2].type, "delta");
  assert.equal(frames[3].type, "done");
});

test("keep-alive pool reuses protocol agents and reports percentiles", () => {
  const pool = createKeepAliveAgentPool({ maxSockets: 3 });
  assert.strictEqual(pool.getAgent("http://localhost"), pool.getAgent("http://localhost/x"));
  assert.strictEqual(pool.getAgent("https://localhost"), pool.getAgent("https://localhost/x"));
  for (let i = 1; i <= 20; i++) pool.recordMetric("api", { ttftMs: i, totalMs: i * 2, ok: i !== 2 });
  const stats = pool.getStats().api;
  assert.equal(stats.count, 20);
  assert.ok(stats.p50Ms >= 20 && stats.p95Ms >= 38);
  assert.equal(stats.successRate, 19 / 20);
  pool.destroy();
});

test("MCP session pool single-flights, expires, and rebuilds after invalidation", async () => {
  let clock = 0;
  let creations = 0;
  const pool = createMcpSessionPool({ ttlMs: 100, now: () => clock, createSession: async (env) => { creations++; await new Promise((resolve) => setTimeout(resolve, 3)); return { env, n: creations }; } });
  const [a, b, c] = await Promise.all([pool.getSession("env"), pool.getSession("env"), pool.getSession("env")]);
  assert.strictEqual(a, b); assert.strictEqual(b, c); assert.equal(creations, 1);
  clock = 101;
  assert.equal((await pool.getSession("env")).n, 2);
  await assert.rejects(pool.call("env", async () => { throw new Error("dead"); }));
  assert.equal(pool.size(), 0);
  assert.equal((await pool.getSession("env")).n, 3);
});

test("bounded poller limits concurrency and isolates exponential backoff", async () => {
  let clock = 0;
  let active = 0; let peak = 0; let unhealthyCalls = 0; let healthyCalls = 0;
  const poller = createBoundedConcurrentPoller({ maxConcurrency: 2, baseBackoffMs: 10, maxBackoffMs: 40, now: () => clock });
  const workers = [{ envId: "bad", threadId: "1" }, { envId: "good", threadId: "1" }, { envId: "good", threadId: "2" }];
  const run = await poller.poll(workers, async (worker) => {
    active++; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 5)); active--;
    if (worker.envId === "bad") { unhealthyCalls++; throw new Error("offline"); }
    healthyCalls++; return worker.threadId;
  });
  assert.ok(peak <= 2); assert.equal(run.filter((r) => r.ok).length, 2); assert.equal(unhealthyCalls, 1);
  const skipped = await poller.poll(workers, async () => { healthyCalls++; });
  assert.equal(skipped[0].skipped, true); assert.equal(healthyCalls, 4);
  clock = 10;
  await poller.poll([workers[0]], async () => { throw new Error("offline again"); });
  assert.equal(poller.getBackoff(workers[0]).count, 2);
});

test("refine timeout degrades without leaving a timer or mutating the provisional row", async () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store, now: () => 7 });
  const reporter = createTwoPhaseReporter({ messageStore: messages, refineTimeoutMs: 10, refineFn: () => new Promise(() => {}) });
  const started = performance.now();
  const result = reporter.reportWorkerEvent({ botKey: "timeout-bot", reportId: "r", eventKind: "slow", title: "快报", rawConclusion: "原始" });
  assert.equal(await result.refinementPromise, null);
  assert.ok(performance.now() - started < 1000);
  assert.equal(messages.getDelta({ botKey: "timeout-bot" }).messages[0].status, "provisional");
  store.close();
});

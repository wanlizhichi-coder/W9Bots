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

test("same messageId from two different botKeys mirrors independently (P2-3)", () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store });
  const a1 = messages.appendMessage({ botKey: "bot-a", messageId: "shared-id", role: "user", content: "from a" });
  const b1 = messages.appendMessage({ botKey: "bot-b", messageId: "shared-id", role: "user", content: "from b" });
  assert.equal(a1.seq, 1);
  assert.equal(b1.seq, 1, "each bot starts its own seq space");
  assert.equal(a1.content, "from a");
  assert.equal(b1.content, "from b");
  assert.equal(a1.botKey, "bot-a");
  assert.equal(b1.botKey, "bot-b");

  // Idempotent replay is now scoped per bot: bot-a keeps its own row.
  const a2 = messages.appendMessage({ botKey: "bot-a", messageId: "shared-id", content: "ignored" });
  assert.equal(a2.content, "from a");
  assert.equal(a2.seq, 1);

  assert.deepEqual(
    messages.getDelta({ botKey: "bot-a" }).messages.map((m) => [m.messageId, m.content]),
    [["shared-id", "from a"]],
  );
  assert.deepEqual(
    messages.getDelta({ botKey: "bot-b" }).messages.map((m) => [m.messageId, m.content]),
    [["shared-id", "from b"]],
  );
  // Patching one bot's row must not touch the other bot's identical messageId.
  messages.patchMessage({ botKey: "bot-b", messageId: "shared-id", content: "from b refined" });
  assert.equal(messages.getDelta({ botKey: "bot-a" }).messages[0].content, "from a");
  assert.equal(messages.getDelta({ botKey: "bot-b" }).messages[0].content, "from b refined");
  store.close();
});

test("legacy single-column message_id UNIQUE table is migrated losslessly on open (P2-4)", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE v3_bot_messages (
      bot_key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      message_id TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (bot_key, seq)
    ) WITHOUT ROWID;
    CREATE INDEX idx_v3_msg_updated ON v3_bot_messages(bot_key, updated_at_ms);
    INSERT INTO v3_bot_messages
      (bot_key, seq, message_id, role, content, revision, status, metadata_json, created_at_ms, updated_at_ms)
    VALUES
      ('bot-legacy', 1, 'legacy-1', 'assistant', 'old one', 1, 'final', '{"k":1}', 100, 100),
      ('bot-legacy', 2, 'legacy-2', 'assistant', 'old two', 2, 'refined', '{}', 200, 300);
  `);
  const legacySqlBefore = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'v3_bot_messages'")
    .get().sql;
  assert.match(legacySqlBefore, /message_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);

  const store = { db, close: () => db.close() };
  const messages = createIncrementalMessageStore({ store });
  assert.equal(messages.migrated, true, "legacy schema must trigger migration");

  const schemaSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'v3_bot_messages'")
    .get().sql;
  assert.match(schemaSql, /UNIQUE\s*\(\s*bot_key\s*,\s*message_id\s*\)/i);
  assert.doesNotMatch(schemaSql, /message_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i);
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_v3_msg_updated'").get()?.name,
    "idx_v3_msg_updated",
    "secondary index must be recreated after rebuild",
  );

  // Original rows and their revision/metadata survive untouched.
  const legacyDelta = messages.getDelta({ botKey: "bot-legacy" });
  assert.deepEqual(legacyDelta.messages.map((m) => m.messageId), ["legacy-1", "legacy-2"]);
  assert.equal(legacyDelta.messages[0].content, "old one");
  assert.deepEqual(legacyDelta.messages[0].metadata, { k: 1 });
  assert.equal(legacyDelta.messages[1].revision, 2);
  assert.equal(legacyDelta.messages[1].status, "refined");
  assert.equal(legacyDelta.messages[1].updatedAtMs, 300);

  // After migration, a different bot can reuse a legacy message id.
  const reused = messages.appendMessage({ botKey: "bot-other", messageId: "legacy-1", content: "new bot" });
  assert.equal(reused.botKey, "bot-other");
  assert.equal(reused.seq, 1);
  assert.equal(messages.getDelta({ botKey: "bot-legacy" }).messages.length, 2);

  // Re-opening an already-migrated database is a no-op.
  const reopened = createIncrementalMessageStore({ store });
  assert.equal(reopened.migrated, false);
  store.close();
});

test("maxMessagesPerBot trims only the oldest seq rows per bot and can be disabled", () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store, maxMessagesPerBot: 3 });
  assert.equal(messages.maxMessagesPerBot, 3);
  for (let i = 1; i <= 5; i++) {
    messages.appendMessage({ botKey: "trim-bot", messageId: `m${i}`, content: `c${i}` });
  }
  messages.appendMessage({ botKey: "other-bot", messageId: "o1", content: "keep" });

  const trimmed = messages.getDelta({ botKey: "trim-bot" });
  assert.deepEqual(trimmed.messages.map((m) => m.messageId), ["m3", "m4", "m5"]);
  assert.deepEqual(trimmed.messages.map((m) => m.seq), [3, 4, 5]);
  // Other bots are unaffected.
  assert.deepEqual(messages.getDelta({ botKey: "other-bot" }).messages.map((m) => m.messageId), ["o1"]);
  // Monotonic seq continues after trimming.
  const sixth = messages.appendMessage({ botKey: "trim-bot", messageId: "m6", content: "c6" });
  assert.equal(sixth.seq, 6);
  assert.deepEqual(
    messages.getDelta({ botKey: "trim-bot" }).messages.map((m) => m.messageId),
    ["m4", "m5", "m6"],
  );

  // Explicit 0 / null disables trimming; default is 2000.
  const unlimitedStore = makeStore();
  const unlimited = createIncrementalMessageStore({ store: unlimitedStore, maxMessagesPerBot: 0 });
  for (let i = 1; i <= 6; i++) unlimited.appendMessage({ botKey: "all", messageId: `x${i}` });
  assert.equal(unlimited.getDelta({ botKey: "all" }).messages.length, 6);
  assert.equal(unlimited.maxMessagesPerBot, 0);
  unlimitedStore.close();

  const nullStore = makeStore();
  const nullLimited = createIncrementalMessageStore({ store: nullStore, maxMessagesPerBot: null });
  assert.equal(nullLimited.maxMessagesPerBot, 0);
  nullStore.close();

  const defaultStore = makeStore();
  assert.equal(createIncrementalMessageStore({ store: defaultStore }).maxMessagesPerBot, 2000);
  defaultStore.close();
  store.close();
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

test("getDelta reports trimmedBeforeSeq and gapDetected once retention trims old rows (P2-5)", () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store, maxMessagesPerBot: 3 });

  // Empty bot: no retained rows => null cursor, no gap.
  const empty = messages.getDelta({ botKey: "empty-bot" });
  assert.equal(empty.trimmedBeforeSeq, null);
  assert.equal(empty.gapDetected, false);

  for (let i = 1; i <= 5; i++) {
    messages.appendMessage({ botKey: "trim-bot", messageId: `m${i}`, content: `c${i}` });
  }
  // Rows 1-2 were trimmed; oldest surviving seq is 3.
  const fromZero = messages.getDelta({ botKey: "trim-bot", afterSeq: 0 });
  assert.equal(fromZero.trimmedBeforeSeq, 3);
  assert.equal(fromZero.gapDetected, false, "afterSeq=0 means a fresh full snapshot");
  assert.deepEqual(fromZero.messages.map((m) => m.seq), [3, 4, 5]);

  const contiguous = messages.getDelta({ botKey: "trim-bot", afterSeq: 2 });
  assert.equal(contiguous.trimmedBeforeSeq, 3);
  assert.equal(contiguous.gapDetected, false, "afterSeq=2 is immediately before the oldest surviving seq");
  assert.deepEqual(contiguous.messages.map((m) => m.seq), [3, 4, 5]);

  const gapped = messages.getDelta({ botKey: "trim-bot", afterSeq: 1 });
  assert.equal(gapped.trimmedBeforeSeq, 3);
  assert.equal(gapped.gapDetected, true, "seq 2 was trimmed away after the caller's cursor");
  assert.deepEqual(gapped.messages.map((m) => m.seq), [3, 4, 5]);

  // A bot whose rows are all trimmed (retention disabled only) stays null; no
  // rows are deleted while retainLimit > 0 keeps at least one row.
  store.close();
});

test("getDelta clamps limit to [1, 500] and supports the updatedAfterSeq cursor (P2-5)", () => {
  const store = makeStore();
  let clock = 1000;
  const messages = createIncrementalMessageStore({ store, now: () => clock });
  for (let i = 1; i <= 4; i++) {
    messages.appendMessage({ botKey: "b", messageId: `m${i}`, content: `c${i}` });
  }
  clock = 2000;
  messages.patchMessage({ botKey: "b", messageId: "m1", content: "c1x" });
  messages.patchMessage({ botKey: "b", messageId: "m3", content: "c3x" });

  // updatedAfterSeq pages through updated rows without re-delivering earlier ones.
  const firstPage = messages.getDelta({ botKey: "b", afterSeq: 4, updatedSinceMs: 1500, updatedAfterSeq: 0, limit: 1 });
  assert.deepEqual(firstPage.updatedMessages.map((m) => m.seq), [1]);
  assert.equal(firstPage.messages.length, 0);
  const secondPage = messages.getDelta({ botKey: "b", afterSeq: 4, updatedSinceMs: 1500, updatedAfterSeq: 1, limit: 1 });
  assert.deepEqual(secondPage.updatedMessages.map((m) => m.seq), [3]);
  const thirdPage = messages.getDelta({ botKey: "b", afterSeq: 4, updatedSinceMs: 1500, updatedAfterSeq: 3, limit: 1 });
  assert.deepEqual(thirdPage.updatedMessages.map((m) => m.seq), []);

  // Legacy semantics preserved: default updatedAfterSeq=0 + seq <= afterSeq.
  const legacy = messages.getDelta({ botKey: "b", afterSeq: 2, updatedSinceMs: 1500 });
  assert.deepEqual(legacy.updatedMessages.map((m) => m.seq), [1]);
  const legacyNoUpdates = messages.getDelta({ botKey: "b", afterSeq: 0, updatedSinceMs: 1500 });
  assert.deepEqual(legacyNoUpdates.updatedMessages.map((m) => m.seq), []);

  // limit lower bound: 0 and negative clamp to 1; non-numeric falls back to the default 100.
  assert.equal(messages.getDelta({ botKey: "b", limit: 0 }).messages.length, 1);
  assert.equal(messages.getDelta({ botKey: "b", limit: -50 }).messages.length, 1);
  assert.equal(messages.getDelta({ botKey: "b", limit: "nope" }).messages.length, 4);

  // limit upper bound: 500, even when 505 rows exist.
  for (let i = 5; i <= 505; i++) {
    messages.appendMessage({ botKey: "big", messageId: `big-${i}`, content: `c${i}` });
  }
  assert.equal(messages.getDelta({ botKey: "big", limit: 10_000 }).messages.length, 500);
  assert.equal(messages.getDelta({ botKey: "big", limit: 500 }).messages.length, 500);
  store.close();
});

test("getDelta hits 304 with default updatedSinceMs=0 and reports nextAfterSeq/hasMore (P2-3)", () => {
  const store = makeStore();
  let clock = 1000;
  const messages = createIncrementalMessageStore({ store, now: () => clock });
  for (let i = 1; i <= 3; i++) {
    messages.appendMessage({ botKey: "b", messageId: `m${i}`, content: `c${i}` });
  }

  // Fresh full snapshot reports the cursor and that nothing else is pending.
  const full = messages.getDelta({ botKey: "b", afterSeq: 0 });
  assert.deepEqual(full.messages.map((m) => m.seq), [1, 2, 3]);
  assert.equal(full.nextAfterSeq, 3);
  assert.equal(full.hasMore, false);
  assert.deepEqual(full.updatedMessages, [], "default updatedSinceMs=0 must not rescan historical rows");

  // Re-reading from nextAfterSeq with the same ETag and no updatedSinceMs hits 304.
  const unchanged = messages.getDelta({ botKey: "b", afterSeq: full.nextAfterSeq, ifNoneMatch: full.etag });
  assert.equal(unchanged.notModified, true, "default updatedSinceMs=0 must allow If-None-Match to hit 304");
  assert.equal(unchanged.etag, full.etag);
  assert.equal(unchanged.nextAfterSeq, 3);
  assert.equal(unchanged.hasMore, false);
  assert.deepEqual(unchanged.messages, []);
  assert.deepEqual(unchanged.updatedMessages, []);

  // Explicit zero and negative values behave the same as omitted.
  const explicitZero = messages.getDelta({ botKey: "b", afterSeq: 3, updatedSinceMs: 0, ifNoneMatch: full.etag });
  assert.equal(explicitZero.notModified, true);
  const negative = messages.getDelta({ botKey: "b", afterSeq: 3, updatedSinceMs: -50, ifNoneMatch: full.etag });
  assert.equal(negative.notModified, true);

  // limit truncation returns the last delivered seq and hasMore=true.
  const page1 = messages.getDelta({ botKey: "b", afterSeq: 0, limit: 2 });
  assert.deepEqual(page1.messages.map((m) => m.seq), [1, 2]);
  assert.equal(page1.nextAfterSeq, 2);
  assert.equal(page1.hasMore, true);
  const page2 = messages.getDelta({ botKey: "b", afterSeq: page1.nextAfterSeq, limit: 2 });
  assert.deepEqual(page2.messages.map((m) => m.seq), [3]);
  assert.equal(page2.nextAfterSeq, 3);
  assert.equal(page2.hasMore, false);

  // A revised row changes the ETag and reappears only when updatedSinceMs > 0.
  clock = 2000;
  messages.patchMessage({ botKey: "b", messageId: "m1", content: "c1x" });
  const afterPatchDefault = messages.getDelta({ botKey: "b", afterSeq: 3, ifNoneMatch: full.etag });
  assert.equal(afterPatchDefault.notModified, false, "ETag must change after a revision");
  assert.deepEqual(afterPatchDefault.updatedMessages, []);
  const afterPatch = messages.getDelta({ botKey: "b", afterSeq: 3, updatedSinceMs: 1500 });
  assert.deepEqual(afterPatch.updatedMessages.map((m) => [m.seq, m.content]), [[1, "c1x"]]);

  // Empty bot still reports a stable cursor.
  const empty = messages.getDelta({ botKey: "nobody" });
  assert.equal(empty.nextAfterSeq, 0);
  assert.equal(empty.hasMore, false);
  store.close();
});

test("clearBotMessages removes only that bot's rows and resets getDelta to latestSeq 0", () => {
  const store = makeStore();
  const messages = createIncrementalMessageStore({ store });
  messages.appendMessage({ botKey: "bot-clear", messageId: "c1", role: "assistant", content: "one" });
  messages.appendMessage({ botKey: "bot-clear", messageId: "c2", role: "user", content: "two" });
  messages.appendMessage({ botKey: "bot-keep", messageId: "k1", role: "assistant", content: "keep" });
  const before = messages.getDelta({ botKey: "bot-clear" });
  assert.equal(before.latestSeq, 2);
  assert.equal(before.messages.length, 2);

  const deleted = messages.clearBotMessages("bot-clear");
  assert.equal(deleted, 2);

  const after = messages.getDelta({ botKey: "bot-clear" });
  assert.equal(after.latestSeq, 0);
  assert.deepEqual(after.messages, []);
  assert.deepEqual(after.updatedMessages, []);
  assert.equal(after.trimmedBeforeSeq, null);
  assert.equal(after.gapDetected, false);

  // Other bots are untouched; clearing an empty/unknown bot is a no-op returning 0.
  const kept = messages.getDelta({ botKey: "bot-keep" });
  assert.equal(kept.latestSeq, 1);
  assert.deepEqual(kept.messages.map((m) => m.messageId), ["k1"]);
  assert.equal(messages.clearBotMessages("bot-clear"), 0);
  assert.equal(messages.clearBotMessages("bot-never-existed"), 0);

  // Sequence numbering restarts cleanly after a clear.
  const fresh = messages.appendMessage({ botKey: "bot-clear", messageId: "c3", role: "assistant", content: "three" });
  assert.equal(fresh.seq, 1);
  assert.equal(messages.getDelta({ botKey: "bot-clear" }).latestSeq, 1);
  assert.throws(() => messages.clearBotMessages(null), TypeError);
  store.close();
});

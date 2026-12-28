/**
 * COMPUTE WINS — CW-05 + CW-07 + CW-10 regression tests.
 *
 *  CW-05: dedupe legacy IdleMemoryReviewer against v3 memoryDream (default) with opt-in fallback,
 *         raised idle defaults (120s / 8 substantive turns), mtime/signature-cached legacy→v3
 *         memory sync on hot paths, and a bounded LIMIT 120 prefilter for combined fact reads.
 *  CW-07: `peekMetadata` + lightweight abnormal-bot index (no readdirSync / structuredClone of
 *         histories) and a 128-sample ring buffer for keep-alive pool metrics.
 *  CW-10: streamed media responses with Weak ETag / 304, plus periodic PASSIVE WAL checkpoint and
 *         pruning of >7d terminal stream_events / wakeup_requests and expired SSE tickets.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-gateway-memory-io-"));
process.env.W9_GATEWAY_DATA = tmpDir;
process.env.W9_DISABLE_PROACTIVE_LLM = "1";
delete process.env.W9_ENABLE_LEGACY_MEMORY_REVIEWER;

const { createGatewayServer } = await import("./server.mjs");
const { createIdleMemoryReviewer } = await import("./backgroundRuntime.mjs");
const { createBotFileCache, collectAbnormalBotsFromCache } = await import("./botCacheAndMetrics.mjs");
const {
  syncLegacyMemoryToV3FactsCached,
  resetLegacyMemorySyncCache,
  queryCombinedFacts,
  getUnifiedMemoryForPrompt,
} = await import("./memoryBridge.mjs");
const { createKeepAliveAgentPool, KEEP_ALIVE_METRIC_SAMPLE_LIMIT } = await import("./v3/syncAndPerf.mjs");
const { openV3Database, runV3StorageMaintenance } = await import("./v3/db.mjs");
const { createSecurityManager } = await import("./v3/security.mjs");
const { createMemoryEngine } = await import("./v3/memoryDream.mjs");

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";

const DAY_MS = 24 * 60 * 60 * 1000;

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

// ---------------------------------------------------------------------------
// CW-05 — memory extractor dedupe + hot-path cache + prefilter
// ---------------------------------------------------------------------------

test("CW-05 idle memory reviewer defaults to 120s idle window and 8 substantive turns, and can be disabled at runtime", async () => {
  const bot = {
    botKey: "b1",
    model: "gpt-6.3-astra",
    memory: [],
    messages: Array.from({ length: 8 }, (_, i) => ({
      id: `m${i + 1}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `实质对话 ${i + 1}`,
    })),
  };
  const calls = [];
  const reviewer = createIdleMemoryReviewer({
    loadBot: async () => structuredClone(bot),
    saveBot: async (next) => next,
    withBotLock: async (_key, fn) => fn(),
    callLlm: async () => {
      calls.push(1);
      return '{"facts":[]}';
    },
  });
  try {
    // Default idle window is 120s (captured from the timer armed by notifyTurnEnded).
    const realSetTimeout = globalThis.setTimeout;
    const delays = [];
    globalThis.setTimeout = (fn, ms) => {
      delays.push(ms);
      return { unref() {}, fn };
    };
    try {
      reviewer.notifyTurnEnded("b1");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    assert.deepEqual(delays, [120_000]);

    // Default idle minimum is 8 substantive (user/assistant) messages: 7 is too few.
    const shortBot = { ...bot, messages: bot.messages.slice(0, 7) };
    const shortReviewer = createIdleMemoryReviewer({
      loadBot: async () => structuredClone(shortBot),
      saveBot: async (next) => next,
      withBotLock: async (_key, fn) => fn(),
      callLlm: async () => {
        calls.push(1);
        return '{"facts":[]}';
      },
    });
    const tooFew = await shortReviewer.runReviewNow("b1", { fromIdle: true });
    assert.equal(tooFew.skipped, "too_few_turns");
    shortReviewer.dispose();
    assert.equal(calls.length, 0);

    const enough = await reviewer.runReviewNow("b1", { fromIdle: true });
    assert.equal(enough.ok, true);
    assert.equal(calls.length, 1);

    // Runtime disable clears timers and blocks any further extraction.
    const before = calls.length;
    reviewer.setEnabled(false);
    assert.equal(reviewer.status().enabled, false);
    assert.equal(reviewer.status().activeTimers, 0);
    reviewer.notifyTurnEnded("b1");
    assert.equal(reviewer.status().activeTimers, 0);
    const skipped = await reviewer.runReviewNow("b1");
    assert.equal(skipped.skipped, "disabled");
    assert.equal(calls.length, before);
    reviewer.setEnabled(true);
    assert.equal(reviewer.isEnabled(), true);
  } finally {
    reviewer.dispose();
  }
});

test("CW-05 gateway dedupes the legacy reviewer when v3 memoryDream is active and keeps an explicit fallback switch", async () => {
  const dirDedup = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-dedup-"));
  const dirFallback = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-fallback-"));
  const dedupServer = createGatewayServer({ dataDir: dirDedup, apiKey: "", enableMemoryReviewer: true });
  const fallbackServer = createGatewayServer({
    dataDir: dirFallback,
    apiKey: "",
    enableMemoryReviewer: true,
    enableLegacyMemoryReviewerWithV3: true,
  });
  try {
    assert.equal(dedupServer.memoryReviewerMode, "deduped_by_v3");
    assert.equal(dedupServer.memoryReviewer.status().enabled, false);
    const skipped = await dedupServer.memoryReviewer.runReviewNow("b1");
    assert.equal(skipped.skipped, "disabled");

    const base = await listen(dedupServer);
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.memoryReviewer.enabled, false);
    assert.equal(health.memoryReviewer.mode, "deduped_by_v3");

    assert.equal(fallbackServer.memoryReviewerMode, "legacy_fallback");
    assert.equal(fallbackServer.memoryReviewer.status().enabled, true);
  } finally {
    await closeServer(dedupServer);
    await closeServer(fallbackServer);
    await fs.rm(dirDedup, { recursive: true, force: true });
    await fs.rm(dirFallback, { recursive: true, force: true });
  }
});

test("CW-05 cached legacy→v3 sync skips v3 work on unchanged memory and queryCombinedFacts prefilters with LIMIT 120", () => {
  const calls = { list: 0, add: 0, prefilter: [], limit: [] };
  const rows = [];
  const v3 = {
    queryActiveFacts({ namespace, limit, prefilterLimit }) {
      calls.list += 1;
      calls.prefilter.push(prefilterLimit);
      calls.limit.push(limit);
      return rows.filter((r) => r.namespace === namespace).slice(0, limit);
    },
    addFact({ namespace, factText, sourceRef }) {
      calls.add += 1;
      const dup = rows.find((r) => r.namespace === namespace && r.factText === factText);
      if (dup) return { id: dup.id, deduped: true };
      const fact = { id: `f${rows.length + 1}`, namespace, factText, sourceRef, status: "active" };
      rows.push(fact);
      return { id: fact.id, deduped: false };
    },
  };
  resetLegacyMemorySyncCache(v3);
  const memory = ["偏好中文", "项目使用 Node"];

  const first = syncLegacyMemoryToV3FactsCached("b1", memory, v3, { mtimeMs: 1000 });
  assert.equal(first.cached, false);
  assert.equal(first.added, 2);
  assert.equal(calls.add, 2);
  const listAfterFirst = calls.list;
  const addAfterFirst = calls.add;

  // Same memory content with a newer bot-file mtime (e.g. a new chat message was appended):
  // signature match → cache hit, zero v3 listing/insert work.
  const second = syncLegacyMemoryToV3FactsCached("b1", memory.slice(), v3, { mtimeMs: 2000 });
  assert.equal(second.cached, true);
  assert.equal(second.skipped, "cache_hit");
  assert.equal(second.ok, true);
  assert.equal(second.added, 0);
  assert.equal(calls.list, listAfterFirst, "cache hit must not list v3 facts");
  assert.equal(calls.add, addAfterFirst, "cache hit must not insert v3 facts");

  // Dirty flag forces a re-sync even when the signature matches.
  const forced = syncLegacyMemoryToV3FactsCached("b1", memory, v3, { mtimeMs: 2000, dirty: true });
  assert.equal(forced.cached, false);
  assert.equal(forced.added, 0);
  assert.equal(forced.deduped, 2);
  assert.equal(calls.list, listAfterFirst + 1);

  // Changed memory re-syncs only the new entry.
  const changed = syncLegacyMemoryToV3FactsCached("b1", [...memory, "新事实"], v3, { mtimeMs: 3000 });
  assert.equal(changed.cached, false);
  assert.equal(changed.added, 1);
  assert.equal(changed.deduped, 2);

  // Combined prompt read: LIMIT 120 prefilter passed down, output capped by `limit`.
  calls.prefilter.length = 0;
  calls.limit.length = 0;
  const combined = queryCombinedFacts("b1", { v3Memory: v3, bot: { memory }, query: "偏好", limit: 2 });
  assert.equal(calls.prefilter.at(-1), 120);
  assert.equal(calls.limit.at(-1), 2);
  assert.equal(combined.length, 2);
  assert.deepEqual(
    getUnifiedMemoryForPrompt("b1", { v3Memory: v3, bot: { memory }, limit: 25 }),
    ["偏好中文", "项目使用 Node", "新事实"],
  );
  assert.equal(calls.prefilter.at(-1), 120);
  resetLegacyMemorySyncCache(v3);
});

test("CW-05 memory engine queryActiveFacts honours prefilterLimit (SQL LIMIT) before scoring", () => {
  const store = openV3Database(":memory:");
  try {
    const clock = Date.parse("2026-06-01T00:00:00.000Z");
    const engine = createMemoryEngine({ store, now: () => clock });
    for (let i = 0; i < 130; i += 1) {
      engine.rememberFact({
        namespace: "private:b1",
        subject: "用户",
        predicate: `偏好${i}`,
        value: `值${i}`,
        factText: `长期事实 ${i}`,
        sourceRef: `msg:${i}`,
      });
    }
    assert.equal(engine.queryActiveFacts({ namespace: "private:b1", query: "", limit: 1000 }).length, 130);
    const capped = engine.queryActiveFacts({ namespace: "private:b1", query: "", limit: 25, prefilterLimit: 120 });
    assert.equal(capped.length, 25);
    // Without the prefilter the legacy behaviour is unchanged.
    assert.equal(engine.queryActiveFacts({ namespace: "private:b1", query: "", limit: 25 }).length, 25);
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------------------
// CW-07 — abnormal-bot index (no clone / no disk scan) + bounded metrics
// ---------------------------------------------------------------------------

test("CW-07 peekMetadata and abnormal-bot index never structuredClone histories or leak message bodies", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-botindex-"));
  try {
    const now = Date.now();
    const workerFile = path.join(dir, "b-worker.json");
    const stalledFile = path.join(dir, "b-stalled.json");
    await fs.writeFile(
      workerFile,
      JSON.stringify({
        botKey: "b-worker",
        messages: [
          { id: "u1", role: "user", content: "WORKER_SECRET_BODY", createdAt: new Date(now - 30 * 60 * 1000).toISOString() },
          { id: "a1", role: "assistant", content: "ok", createdAt: new Date(now - 29 * 60 * 1000).toISOString() },
        ],
        dispatchedWorkers: [
          { status: "failed", threadId: "t1", environmentId: "e1", title: "失败任务", updatedAt: new Date(now - 60_000).toISOString() },
          { status: "completed", threadId: "t2", environmentId: "e1", title: "已完成" },
        ],
      }),
    );
    await fs.writeFile(
      stalledFile,
      JSON.stringify({
        botKey: "b-stalled",
        messages: [{ id: "u9", role: "user", content: "STALLED_SECRET_BODY", createdAt: new Date(now - 30 * 60 * 1000).toISOString() }],
        dispatchedWorkers: [],
      }),
    );
    const cache = createBotFileCache();
    await cache.read(workerFile);
    await cache.read(stalledFile);
    assert.equal(cache.peekMetadata(path.join(dir, "never-cached.json")), null, "peekMetadata must not touch disk");

    const originalClone = globalThis.structuredClone;
    let clones = 0;
    globalThis.structuredClone = (...args) => {
      clones += 1;
      return originalClone(...args);
    };
    try {
      const meta = cache.peekMetadata(workerFile);
      assert.equal(meta.botKey, "b-worker");
      assert.equal(typeof meta.mtimeMs, "number");
      assert.equal(typeof meta.size, "number");
      const items = collectAbnormalBotsFromCache(cache, { nowMs: now });
      assert.equal(clones, 0, "peekMetadata / abnormal index must not structuredClone cached values");
      const worker = items.find((i) => i.botKey === "b-worker" && i.kind === "worker");
      assert.ok(worker, "failed worker must be indexed");
      assert.equal(worker.status, "failed");
      assert.equal(worker.workerId, "e1:t1");
      assert.equal(worker.title, "失败任务");
      assert.equal(items.some((i) => i.botKey === "b-worker" && i.kind === "stalled"), false);
      const stalled = items.find((i) => i.botKey === "b-stalled" && i.kind === "stalled");
      assert.ok(stalled, "unanswered user message must be indexed as stalled");
      assert.equal(stalled.userMessageId, "u9");
      const serialized = JSON.stringify(items);
      assert.equal(serialized.includes("STALLED_SECRET_BODY"), false);
      assert.equal(serialized.includes("WORKER_SECRET_BODY"), false);
      assert.equal(JSON.stringify(cache.listSummaries()).includes("SECRET_BODY"), false);
    } finally {
      globalThis.structuredClone = originalClone;
    }

    // Deleting the bot record drops it from the index.
    cache.invalidate(stalledFile);
    const afterDelete = collectAbnormalBotsFromCache(cache, { nowMs: now });
    assert.equal(afterDelete.some((i) => i.botKey === "b-stalled"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("CW-07 keep-alive pool recordMetric keeps at most 128 samples per origin", () => {
  const pool = createKeepAliveAgentPool();
  try {
    assert.equal(KEEP_ALIVE_METRIC_SAMPLE_LIMIT, 128);
    for (let i = 1; i <= 300; i += 1) {
      pool.recordMetric("http://origin-a", { ttftMs: i, totalMs: i * 2, ok: true });
    }
    for (let i = 1; i <= 5; i += 1) {
      pool.recordMetric("http://origin-b", { ttftMs: i, totalMs: i, ok: i !== 1 });
    }
    const stats = pool.getStats();
    assert.equal(stats["http://origin-a"].count, 128);
    // Retained window is i=173..300 → totalMs 346..600 (step 2).
    assert.equal(stats["http://origin-a"].p50Ms, 472);
    assert.equal(stats["http://origin-a"].p95Ms, 588);
    assert.equal(stats["http://origin-a"].successRate, 1);
    assert.equal(stats["http://origin-b"].count, 5);
    assert.equal(stats["http://origin-b"].successRate, 4 / 5);
    assert.equal(stats.total.count, 133);
  } finally {
    pool.destroy();
  }
});

// ---------------------------------------------------------------------------
// CW-10 — media streaming / ETag / 304 + WAL & terminal-state hygiene
// ---------------------------------------------------------------------------

test("CW-10 media endpoints stream with Weak ETag, 304 on If-None-Match, private cache headers, and a bot-scoped alias", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-media-"));
  const server = createGatewayServer({ dataDir: dir, apiKey: "", enableMemoryReviewer: false });
  try {
    const base = await listen(server);
    const botKey = "b-media";
    const posted = await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "user",
        content: "图",
        images: [{ dataUrl: TINY_PNG_DATA_URL, name: "shot.png" }],
      }),
    }).then((r) => r.json());
    const image = posted.bot.messages.find((m) => m.content === "图")?.images?.[0];
    assert.ok(image, "image must be persisted");
    assert.match(image.url, /^\/api\/media\/img_.*\.png$/);

    const first = await fetch(`${base}${image.url}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "image/png");
    assert.equal(first.headers.get("cache-control"), "private, max-age=86400, immutable");
    assert.equal(first.headers.get("x-content-type-options"), "nosniff");
    const etag = first.headers.get("etag");
    assert.match(etag || "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/, "must emit a Weak ETag");
    assert.equal(Number(first.headers.get("content-length")), TINY_PNG_BYTES.length);
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), TINY_PNG_BYTES);

    // Conditional GET → 304 with no body.
    const cached = await fetch(`${base}${image.url}`, { headers: { "If-None-Match": etag } });
    assert.equal(cached.status, 304);
    assert.equal((await cached.arrayBuffer()).byteLength, 0);
    assert.equal(cached.headers.get("etag"), etag);
    assert.equal(cached.headers.get("cache-control"), "private, max-age=86400, immutable");

    // Stale validator → full 200 again.
    const stale = await fetch(`${base}${image.url}`, { headers: { "If-None-Match": 'W/"0-0"' } });
    assert.equal(stale.status, 200);
    await stale.arrayBuffer();

    // Bot-scoped alias `/api/bots/:botKey/media/:file` serves the same streamed bytes.
    const fileName = image.url.split("/").pop();
    const alias = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/media/${fileName}`);
    assert.equal(alias.status, 200);
    assert.equal(alias.headers.get("etag"), etag);
    assert.deepEqual(Buffer.from(await alias.arrayBuffer()), TINY_PNG_BYTES);

    // HEAD returns headers only.
    const head = await fetch(`${base}${image.url}`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get("content-length")), TINY_PNG_BYTES.length);
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    // Unknown extension stays 404.
    const missing = await fetch(`${base}/api/media/nope.exe`);
    assert.equal(missing.status, 404);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("CW-10 storage maintenance runs PASSIVE checkpoint and prunes >7d terminal rows + expired SSE tickets", () => {
  const store = openV3Database(":memory:");
  try {
    const db = store.db;
    const now = 1_800_000_000_000;
    const insertWake = db.prepare(
      "INSERT INTO wakeup_requests (wake_id, bot_id, reason, status, requested_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertWake.run("w-old-completed", "b1", "r", "completed", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("w-old-cancelled", "b1", "r", "cancelled", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("w-old-coalesced", "b1", "r", "coalesced", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("w-old-queued", "b1", "r", "queued", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("w-old-claimed", "b1", "r", "claimed", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("w-recent-completed", "b1", "r", "completed", now - 1 * DAY_MS, now - 1 * DAY_MS);

    // stream_events is an optional table in deployments that persist stream events.
    db.exec("CREATE TABLE stream_events (id INTEGER PRIMARY KEY, stream_id TEXT, status TEXT, created_at_ms INTEGER)");
    const insertEvent = db.prepare("INSERT INTO stream_events (stream_id, status, created_at_ms) VALUES (?, ?, ?)");
    insertEvent.run("s1", "completed", now - 8 * DAY_MS);
    insertEvent.run("s1", "errored", now - 8 * DAY_MS);
    insertEvent.run("s1", "active", now - 8 * DAY_MS);
    insertEvent.run("s1", "completed", now - 2 * DAY_MS);

    const statements = [];
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      statements.push(String(sql));
      return origPrepare(sql);
    };
    let summary;
    try {
      summary = runV3StorageMaintenance(db, { nowMs: now });
    } finally {
      db.prepare = origPrepare;
    }
    assert.equal(statements[0], "PRAGMA wal_checkpoint(PASSIVE)");
    assert.equal(summary.cutoffMs, now - 7 * DAY_MS);
    assert.equal(summary.purged.wakeupRequests, 3);
    assert.equal(summary.purged.streamEvents, 2);

    const remainingWake = db
      .prepare("SELECT wake_id FROM wakeup_requests ORDER BY wake_id")
      .all()
      .map((r) => r.wake_id);
    assert.deepEqual(remainingWake, ["w-old-claimed", "w-old-queued", "w-recent-completed"]);
    const remainingEvents = db.prepare("SELECT status, created_at_ms FROM stream_events ORDER BY id").all();
    assert.deepEqual(
      remainingEvents.map((r) => r.status),
      ["active", "completed"],
    );
    assert.equal(remainingEvents[1].created_at_ms, now - 2 * DAY_MS);

    // Without a stream_events table the maintenance helper still succeeds (no throw).
    const plain = openV3Database(":memory:");
    try {
      const plainSummary = runV3StorageMaintenance(plain.db, { nowMs: now });
      assert.equal(plainSummary.purged.streamEvents, 0);
      assert.equal(plainSummary.purged.wakeupRequests, 0);
    } finally {
      plain.close();
    }
  } finally {
    store.close();
  }

  // Expired in-memory SSE tickets are purged by the maintenance hook.
  const secStore = openV3Database(":memory:");
  try {
    let clock = 1_700_000_000_000;
    const manager = createSecurityManager({ store: secStore, signingSecret: "test-secret", now: () => clock });
    const expired = manager.issueSseTicket({ role: "operator-ui", allowedBots: ["*"] }, { clientIp: "127.0.0.1", ttlMs: 1_000 });
    const live = manager.issueSseTicket({ role: "operator-ui", allowedBots: ["*"] }, { clientIp: "127.0.0.1", ttlMs: 60_000 });
    clock += 5_000;
    assert.equal(manager.purgeExpiredSseTickets(), 1);
    assert.equal(manager.purgeExpiredSseTickets(), 0);
    const expiredAuth = manager.authenticateRequest(
      { method: "GET", url: `/?sse_ticket=${expired.ticket}`, headers: {} },
      { pathname: "/", method: "GET", clientIp: "127.0.0.1" },
    );
    assert.equal(expiredAuth.ok, false);
    const liveAuth = manager.authenticateRequest(
      { method: "GET", url: `/?sse_ticket=${live.ticket}`, headers: {} },
      { pathname: "/", method: "GET", clientIp: "127.0.0.1" },
    );
    assert.equal(liveAuth.ok, true);
  } finally {
    secStore.close();
  }
});

test("CW-10 gateway maintenance tick runs PASSIVE checkpoint, prunes old terminal wakeups, and is throttled", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw-maint-"));
  const server = createGatewayServer({ dataDir: dir, apiKey: "", enableMemoryReviewer: false });
  try {
    const db = server.v3Runtime.store.db;
    const now = Date.now();
    const insertWake = db.prepare(
      "INSERT INTO wakeup_requests (wake_id, bot_id, reason, status, requested_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    );
    insertWake.run("old-terminal", "b1", "r", "completed", now - 8 * DAY_MS, now - 8 * DAY_MS);
    insertWake.run("recent-terminal", "b1", "r", "completed", now - 1 * DAY_MS, now - 1 * DAY_MS);
    insertWake.run("old-active", "b1", "r", "queued", now - 8 * DAY_MS, now - 8 * DAY_MS);

    server.pollerShared.lastStorageMaintenanceMs = 0;
    await server.pollActiveDispatchedWorkersOnce();
    const first = server.pollerShared.lastStorageMaintenance;
    assert.ok(first, "maintenance summary must be recorded");
    assert.ok(first.passiveCheckpoint, "PASSIVE wal_checkpoint must run");
    assert.equal(first.purged.wakeupRequests, 1);
    assert.equal(typeof first.purged.sseTickets, "number");
    const remaining = db.prepare("SELECT wake_id FROM wakeup_requests ORDER BY wake_id").all().map((r) => r.wake_id);
    assert.deepEqual(remaining, ["old-active", "recent-terminal"]);

    // Throttled: an immediate next tick does not re-run maintenance.
    const stamp = server.pollerShared.lastStorageMaintenanceMs;
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(server.pollerShared.lastStorageMaintenanceMs, stamp);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const TINY_PNG_BYTES = Buffer.from(TINY_PNG_DATA_URL.split(",")[1], "base64");

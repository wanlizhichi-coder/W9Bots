/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
/**
 * Gateway server tests — v3 shard: v3 runtime wiring + legacy security: room wakeup/memory bridge/dream, CORS/defense depth, media, SSE caps and unread summary.
 *
 * Split from the former single server.test.mjs so node --test runs the shards in parallel;
 * shared imports and helpers live in _helpers/serverTestHarness.mjs.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  createGatewayServer,
  isAllowedLegacyOrigin,
  isDisallowedModel,
  buildProactiveFallbackText,
  reconcileOrphanedSubagents,
  detectImageMimeFromMagic,
  shouldAttachFastTools,
  truncateHeadTail,
  extractWakeupMessageText,
  normalizeRoomWakeupUsage,
  createTimestampedLogger,
  redactBotForOutput,
  collectAbnormalBotsSummary,
  syncLegacyMemoryToV3Facts,
  addUnifiedMemoryFact,
  removeUnifiedMemoryFact,
  getUnifiedMemoryForPrompt,
  TINY_PNG_DATA_URL,
  registerDispatchedWorker,
} from "./_helpers/serverTestHarness.mjs";

const assert = NodeAssert.default;
const fs = NodeFSP;
const http = NodeHttp;
const os = NodeOS;
const path = NodePath;
const test = NodeTest.default;

test("H1-7 legacy CORS whitelist blocks external origins on writes and withholds ACAO on reads", async () => {
  // Unit: allowed origins
  for (const okOrigin of [
    "t3code://app",
    "t3code-dev://app",
    "app://w9bots",
    "tauri://localhost",
    "file:///tmp/index.html",
    "http://127.0.0.1:5173",
    "http://127.0.0.1",
    "http://localhost:3000",
    "http://100.64.0.1:8319",
    "http://100.64.0.10:8319",
    "http://100.127.255.254",
  ]) {
    assert.equal(isAllowedLegacyOrigin(okOrigin), true, okOrigin);
  }
  for (const badOrigin of [
    "https://evil.example",
    "http://evil.example",
    "https://localhost:5173",
    "http://192.168.1.5:3000",
    "http://100.63.255.255",
    "http://100.128.0.1",
    "null",
  ]) {
    assert.equal(isAllowedLegacyOrigin(badOrigin), false, badOrigin);
  }
  assert.equal(isAllowedLegacyOrigin(""), true, "no Origin (Electron stripped / curl) is allowed");
  assert.equal(isAllowedLegacyOrigin("https://trusted.example", ["https://trusted.example"]), true);
  assert.equal(
    isAllowedLegacyOrigin("https://other.example", "https://a.example, https://other.example"),
    true,
  );
  assert.equal(isAllowedLegacyOrigin("https://evil.example", ["https://trusted.example"]), false);

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cors-whitelist-"));
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    allowedOrigins: ["https://trusted.example"],
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const encoded = encodeURIComponent("env-cors:bot-cors");
  try {
    // External origin writes -> hard 403 before any legacy route logic runs.
    const evilPost = await fetch(`${base}/api/bots/${encoded}/read`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(evilPost.status, 403);
    assert.equal(evilPost.headers.get("access-control-allow-origin"), null);
    assert.deepEqual(await evilPost.json(), {
      error: "Origin forbidden",
      code: "ORIGIN_FORBIDDEN",
    });

    const evilPatch = await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "pwned" }),
    });
    assert.equal(evilPatch.status, 403);

    const evilDelete = await fetch(`${base}/api/bots/${encodeURIComponent("bench:evil-del")}`, {
      method: "DELETE",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilDelete.status, 403);

    // External origin reads: response is served but without ACAO (browser blocks the read).
    const evilGet = await fetch(`${base}/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(evilGet.status, 200);
    assert.equal(evilGet.headers.get("access-control-allow-origin"), null);
    assert.equal(evilGet.headers.get("vary"), "Origin");

    const evilOptions = await fetch(`${base}/api/bots/${encoded}/read`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(evilOptions.status, 204);
    assert.equal(evilOptions.headers.get("access-control-allow-origin"), null);

    // First-party clients pass through and receive their Origin echoed.
    for (const origin of ["t3code://app", "http://127.0.0.1:5173", "https://trusted.example"]) {
      const okRes = await fetch(`${base}/api/bots/${encoded}/read`, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(okRes.status, 200, origin);
      assert.equal(okRes.headers.get("access-control-allow-origin"), origin, origin);
    }

    // No Origin header (curl / Electron stripped Origin) -> allowed with wildcard ACAO.
    const noOrigin = await fetch(`${base}/api/bots/${encoded}/read`, { method: "POST" });
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.headers.get("access-control-allow-origin"), "*");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("I1 P2-4/P2-5 tightened CGNAT origins, W9_ALLOWED_ORIGINS forwarded to v3, and WAL checkpoint requires busy===0", async () => {
  // Tightened CGNAT regex: valid octets only, no leading zeros.
  for (const okOrigin of [
    "http://100.64.0.0",
    "http://100.64.0.1:8319",
    "http://100.64.0.10:8319",
    "http://100.127.255.255",
  ]) {
    assert.equal(isAllowedLegacyOrigin(okOrigin), true, okOrigin);
  }
  for (const badOrigin of [
    "http://100.64.0.256",
    "http://100.64.1.999",
    "http://100.64.01.1",
    "http://100.64.1.01",
    "http://100.64.1",
    "http://100.64.1.1.1",
    "http://100.63.0.1",
    "http://100.128.0.1",
  ]) {
    assert.equal(isAllowedLegacyOrigin(badOrigin), false, badOrigin);
  }

  // W9_ALLOWED_ORIGINS is merged into the v3 runtime allow-list.
  const prevEnvOrigins = process.env.W9_ALLOWED_ORIGINS;
  process.env.W9_ALLOWED_ORIGINS = "https://v3-cors-i1.example";
  const originDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-v3-origin-"));
  let originServer = null;
  try {
    originServer = createGatewayServer({
      dataDir: originDir,
      apiKey: "",
      enableMemoryReviewer: false,
    });
    assert.ok(originServer.v3Runtime, "v3 runtime must be mounted");
    const trusted = originServer.v3Runtime.security.checkOrigin({
      method: "POST",
      headers: { origin: "https://v3-cors-i1.example" },
    });
    assert.equal(trusted.ok, true);
    assert.equal(trusted.allowed, true);
    const evil = originServer.v3Runtime.security.checkOrigin({
      method: "POST",
      headers: { origin: "https://evil-v3.example" },
    });
    assert.equal(evil.ok, false);
    assert.equal(evil.code, "ORIGIN_FORBIDDEN");
  } finally {
    if (prevEnvOrigins === undefined) delete process.env.W9_ALLOWED_ORIGINS;
    else process.env.W9_ALLOWED_ORIGINS = prevEnvOrigins;
    if (originServer) await new Promise((resolve) => originServer.close(resolve));
    await fs.rm(originDir, { recursive: true, force: true });
  }

  // WAL checkpoint: only busy===0 counts; busy/throw defer to a 10-minute retry.
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-wal-"));
  const server = createGatewayServer({ dataDir: testDir, apiKey: "", enableMemoryReviewer: false });
  try {
    const db = server.v3Runtime.store.db;
    assert.equal(typeof db.prepare, "function");
    const origPrepare = db.prepare.bind(db);
    let checkpointCalls = 0;
    let passiveCheckpointCalls = 0;
    let mode = "busy";
    db.prepare = (sql) => {
      const text = String(sql);
      if (text.includes("wal_checkpoint(PASSIVE)")) {
        // CW-10: periodic non-blocking maintenance checkpoint, independent of the daily TRUNCATE.
        passiveCheckpointCalls += 1;
        return { get: () => ({ busy: 0, log: 0, checkpointed: 0 }) };
      }
      if (text.includes("wal_checkpoint")) {
        checkpointCalls += 1;
        if (mode === "throw") throw new Error("database is locked");
        return {
          get: () =>
            mode === "ok"
              ? { busy: 0, log: 0, checkpointed: 0 }
              : { busy: 1, log: 12, checkpointed: 0 },
        };
      }
      return origPrepare(sql);
    };

    const DAY_MS = 24 * 60 * 60 * 1000;
    const RETRY_MS = 10 * 60 * 1000;

    // 1) busy -> NOT marked done; deferred so the next attempt is 10 minutes later, not 24h.
    server.pollerShared.lastWalCheckpointMs = 0;
    const t1 = Date.now();
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(checkpointCalls, 1);
    const deferred1 = server.pollerShared.lastWalCheckpointMs;
    assert.ok(
      Math.abs(deferred1 - (t1 - (DAY_MS - RETRY_MS))) < 5000,
      `busy checkpoint must schedule a 10-min retry, got delta ${Date.now() - deferred1}`,
    );

    // 2) Simulate 10 minutes passing -> retried (still busy) instead of waiting 24h.
    server.pollerShared.lastWalCheckpointMs -= RETRY_MS;
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(checkpointCalls, 2, "busy checkpoint must retry after 10 minutes");

    // 3) busy === 0 -> marked done at now; an immediate next tick does NOT checkpoint again.
    mode = "ok";
    server.pollerShared.lastWalCheckpointMs -= RETRY_MS;
    const t3 = Date.now();
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(checkpointCalls, 3);
    const doneAt = server.pollerShared.lastWalCheckpointMs;
    assert.ok(
      doneAt >= t3 - 1000 && doneAt <= Date.now(),
      "successful checkpoint must stamp lastWalCheckpointMs=now",
    );
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(checkpointCalls, 3, "a fresh checkpoint must not run again within 24h");

    // 4) Throwing checkpoint -> warn + 10-minute retry (never treated as done).
    mode = "throw";
    server.pollerShared.lastWalCheckpointMs = 0;
    const t4 = Date.now();
    await server.pollActiveDispatchedWorkersOnce();
    assert.equal(checkpointCalls, 4);
    const deferred4 = server.pollerShared.lastWalCheckpointMs;
    assert.ok(
      Math.abs(deferred4 - (t4 - (DAY_MS - RETRY_MS))) < 5000,
      `failed checkpoint must schedule a 10-min retry, got delta ${Date.now() - deferred4}`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 W1-F P2-1 media rejects spoofed data URLs, validates magic bytes, and sends nosniff + inline Content-Disposition", async () => {
  assert.equal(
    detectImageMimeFromMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
    "image/png",
  );
  assert.equal(detectImageMimeFromMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(detectImageMimeFromMagic(Buffer.from("GIF89a")), "image/gif");
  assert.equal(
    detectImageMimeFromMagic(
      Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]),
    ),
    "image/webp",
  );
  assert.equal(detectImageMimeFromMagic(Buffer.from("<html><script>alert(1)</script>")), null);
  assert.equal(detectImageMimeFromMagic(Buffer.alloc(0)), null);

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-media-"));
  const server = createGatewayServer({ dataDir: testDir, apiKey: "", enableMemoryReviewer: false });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = encodeURIComponent("env-media:home-media");
    const htmlB64 = Buffer.from("<html><script>alert(1)</script></html>").toString("base64");
    const gifB64 = Buffer.from("GIF89a....").toString("base64");
    const spoof = await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "user",
        content: "伪造图片",
        images: [
          { dataUrl: `data:image/png;base64,${htmlB64}`, name: "evil.png" },
          { dataUrl: `data:image/png;base64,${gifB64}`, name: "mismatch.png" },
        ],
      }),
    }).then((r) => r.json());
    const spoofMsg = spoof.bot.messages.find((m) => m.content === "伪造图片");
    assert.ok(spoofMsg);
    assert.equal(spoofMsg.images, undefined, "spoofed images must never be persisted");
    const mediaFiles = await fs.readdir(path.join(testDir, "media")).catch(() => []);
    assert.equal(mediaFiles.length, 0, "no spoofed media file may be written");

    const ok = await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "user",
        content: "真图片",
        images: [{ dataUrl: TINY_PNG_DATA_URL, name: "shot.png" }],
      }),
    }).then((r) => r.json());
    const okMsg = ok.bot.messages.find((m) => m.content === "真图片");
    assert.equal(okMsg.images.length, 1);
    const mediaRes = await fetch(`${base}${okMsg.images[0].url}`);
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get("content-type"), "image/png");
    assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");
    assert.match(
      mediaRes.headers.get("content-disposition") || "",
      /^inline; filename="img_[A-Za-z0-9_]+\.png"$/,
    );

    const healthRes = await fetch(`${base}/health`);
    assert.equal(
      healthRes.headers.get("x-content-type-options"),
      "nosniff",
      "global setCors must send nosniff",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 K4 unread-summary, stream-status broadcast, and GET/PUT /api/preferences", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-k4-"));
  let releaseUpstream = null;
  const upstreamGate = new Promise((resolve) => {
    releaseUpstream = resolve;
  });
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      await upstreamGate;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "流式回复完成" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const broadcasts = [];
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    onBroadcast: (event, payload) => {
      if (event === "bot_updated") broadcasts.push(payload);
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKeyRaw = "env-k4:home-k4";
    const botKey = encodeURIComponent(botKeyRaw);

    let summary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.bots, []);

    // Assistant message makes the bot unread.
    const t1 = new Date(Date.now() - 5000).toISOString();
    await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "a-1", role: "assistant", content: "第一条回复", createdAt: t1 }),
    });
    summary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    assert.equal(summary.bots.length, 1);
    let entry = summary.bots[0];
    assert.equal(entry.botKey, botKeyRaw);
    assert.equal(entry.latestMessageId, "a-1");
    assert.equal(entry.latestMessageRole, "assistant");
    assert.equal(entry.latestMessageAt, t1);
    assert.equal(entry.unread, true);
    assert.equal(entry.isStreaming, false);
    assert.equal(entry.lastReadMessageId, null);
    assert.equal(entry.lastReadAt, null);

    // Read marker clears unread.
    const readAt = new Date().toISOString();
    await fetch(`${base}/api/bots/${botKey}/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lastReadMessageId: "a-1", readAt }),
    });
    summary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    entry = summary.bots[0];
    assert.equal(entry.unread, false);
    assert.equal(entry.lastReadMessageId, "a-1");
    assert.equal(entry.lastReadAt, readAt);

    // Newer event message becomes the latest and is unread again.
    const t2 = new Date(Date.parse(readAt) + 2000).toISOString();
    await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "e-1", role: "event", content: "后台事件", createdAt: t2 }),
    });
    summary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    entry = summary.bots[0];
    assert.equal(entry.latestMessageId, "e-1");
    assert.equal(entry.latestMessageRole, "event");
    assert.equal(entry.unread, true);

    // Silent (quiet) message is ignored: latest stays e-1.
    await fetch(`${base}/api/bots/${botKey}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "q-1",
        role: "assistant",
        content: "[[no-update]]",
        createdAt: new Date(Date.parse(t2) + 1000).toISOString(),
        meta: { quiet: true },
      }),
    });
    summary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    assert.equal(
      summary.bots[0].latestMessageId,
      "e-1",
      "silent messages must not count as latest",
    );

    const chatPromise = fetch(`${base}/api/bots/${botKey}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "你好", messageId: "u-k4" }),
    }).then(async (r) => ({ status: r.status, sse: await r.text() }));
    let streamingSeen = false;
    const waitStarted = Date.now();
    while (Date.now() - waitStarted < 3000) {
      const live = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
      if (live.bots[0]?.isStreaming === true) {
        streamingSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(
      streamingSeen,
      true,
      "unread-summary must report isStreaming while chat is in flight",
    );
    const startedBroadcast = broadcasts.find(
      (p) => p.kind === "stream-status" && p.streaming === true,
    );
    assert.ok(startedBroadcast, "stream-status streaming=true must be broadcast at chat start");
    assert.equal(startedBroadcast.botKey, botKeyRaw);
    assert.equal(startedBroadcast.quiet, true);
    assert.equal(typeof startedBroadcast.model, "string");

    releaseUpstream();
    const chat = await chatPromise;
    assert.equal(chat.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    const endBroadcast = broadcasts
      .filter((p) => p.kind === "stream-status" && p.streaming === false)
      .at(-1);
    assert.ok(endBroadcast, "stream-status streaming=false must be broadcast in finally");
    assert.equal(endBroadcast.botKey, botKeyRaw);
    assert.equal(endBroadcast.quiet, true);
    const afterSummary = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    assert.equal(afterSummary.bots[0].isStreaming, false);
    assert.equal(
      afterSummary.bots[0].latestMessageRole,
      "assistant",
      "assistant reply becomes the latest message",
    );

    let prefs = await fetch(`${base}/api/preferences`).then((r) => r.json());
    assert.deepEqual(prefs, { ok: true, preferences: {} });

    const putRes = await fetch(`${base}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botOrder: ["env-k4:home-k4", "env-b:home-b", "env-k4:home-k4", "  "],
      }),
    });
    assert.equal(putRes.status, 200);
    assert.deepEqual(await putRes.json(), {
      ok: true,
      preferences: { botOrder: ["env-k4:home-k4", "env-b:home-b"] },
    });
    const prefsFile = await fs.readFile(path.join(testDir, "preferences.json"), "utf8");
    assert.deepEqual(JSON.parse(prefsFile), { botOrder: ["env-k4:home-k4", "env-b:home-b"] });
    prefs = await fetch(`${base}/api/preferences`).then((r) => r.json());
    assert.deepEqual(prefs.preferences, { botOrder: ["env-k4:home-k4", "env-b:home-b"] });

    // Unknown fields / bad types rejected.
    const putJson = (body, headers = {}) =>
      fetch(`${base}/api/preferences`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    assert.equal((await putJson({ evil: true })).status, 400);
    assert.equal((await putJson({ botOrder: "nope" })).status, 400);
    assert.equal((await putJson({ botOrder: [1, 2] })).status, 400);
    // Oversized payload rejected (64KB limit).
    const huge = await putJson({
      botOrder: Array.from({ length: 5000 }, (_, i) => `bot-${i}-${"x".repeat(20)}`),
    });
    assert.ok(
      [400, 413].includes(huge.status),
      `expected 400/413 for oversized preferences, got ${huge.status}`,
    );
    // External origin writes are blocked.
    assert.equal(
      (await putJson({ botOrder: ["x"] }, { Origin: "https://evil.example" })).status,
      403,
    );
    // Persisted value unchanged after rejected writes.
    prefs = await fetch(`${base}/api/preferences`).then((r) => r.json());
    assert.deepEqual(prefs.preferences, { botOrder: ["env-k4:home-k4", "env-b:home-b"] });
  } finally {
    releaseUpstream?.();
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 K3 v3 signing secret persists with 0600, env overrides file, and executeRoomWakeup / executeMemoryDream drive CLIProxyAPI safely", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-v3hooks-"));
  const requests = [];
  let replyText = "群聊回复：收到，马上处理。";
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: replyText } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const cliproxyBase = `http://127.0.0.1:${upstream.address().port}`;
  const prevSigningEnv = process.env.W9_SIGNING_SECRET;
  delete process.env.W9_SIGNING_SECRET;
  let server;
  try {
    server = createGatewayServer({
      dataDir: testDir,
      cliproxyBase,
      apiKey: "test-key",
      enableMemoryReviewer: false,
    });
    const secretPath = path.join(testDir, ".v3-signing-secret");
    const stat = await fs.stat(secretPath);
    assert.equal(stat.mode & 0o777, 0o600, "signing secret file must be 0600");
    const secret = (await fs.readFile(secretPath, "utf8")).trim();
    assert.match(secret, /^[0-9a-f]{64}$/, "signing secret must be 32 random bytes (64 hex chars)");

    // A second server on the same dataDir reuses the persisted secret.
    const server2 = createGatewayServer({
      dataDir: testDir,
      cliproxyBase,
      apiKey: "test-key",
      enableMemoryReviewer: false,
    });
    assert.equal((await fs.readFile(secretPath, "utf8")).trim(), secret);
    server2.releaseResources();

    // W9_SIGNING_SECRET env takes precedence over generating a file.
    process.env.W9_SIGNING_SECRET = "env-signing-secret";
    const envDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-v3secret-env-"));
    const envServer = createGatewayServer({
      dataDir: envDir,
      apiKey: "",
      enableMemoryReviewer: false,
    });
    const envFileExists = await fs.access(path.join(envDir, ".v3-signing-secret")).then(
      () => true,
      () => false,
    );
    assert.equal(envFileExists, false, "env secret must not create a persisted secret file");
    envServer.releaseResources();
    await fs.rm(envDir, { recursive: true, force: true });
    delete process.env.W9_SIGNING_SECRET;

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const botKey = "env-k3:home-k3";
    await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Stationer",
        role: "幕僚长",
        model: "gpt-6.1-sol",
        memory: ["用户偏好简明中文"],
      }),
    });

    // executeRoomWakeup -> { replyText, model, usage }
    const wake = await server.executeRoomWakeup({
      roomId: "room-k3",
      member: { name: "Stationer", role: "幕僚长" },
      botId: botKey,
      wakeId: "wake-1",
      runId: "run-wake-1",
      message: "今天进度如何？",
      contextText: "群聊上下文：项目 A 进行中",
    });
    assert.deepEqual(wake, {
      replyText: "群聊回复：收到，马上处理。",
      model: "gpt-6.1-sol",
      // M1: usage is normalized to the v3 `{ inputTokens, outputTokens, totalTokens }` contract
      // (from OpenAI `prompt_tokens` / `completion_tokens` / `total_tokens`).
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    });
    const wakeReq = requests.at(-1);
    assert.equal(wakeReq.stream, false);
    assert.equal(wakeReq.model, "gpt-6.1-sol");
    assert.equal(isDisallowedModel(wakeReq.model), false);
    assert.match(wakeReq.messages[0].content, /Stationer/);
    assert.match(wakeReq.messages[0].content, /用户偏好简明中文/);
    assert.match(wakeReq.messages[1].content, /群聊上下文：项目 A 进行中/);
    assert.match(wakeReq.messages[1].content, /今天进度如何/);

    // Unknown bot / disallowed bot model never yields fable 5.2 upstream.
    const fallbackWake = await server.executeRoomWakeup({
      roomId: "room-k3",
      botId: "env-unknown:none",
      message: "hi",
    });
    assert.equal(isDisallowedModel(requests.at(-1).model), false);
    assert.equal(isDisallowedModel(fallbackWake.model), false);
    assert.equal(fallbackWake.replyText, "群聊回复：收到，马上处理。");

    // executeMemoryDream parses JSON (tolerating fences), redacts secrets, drops malformed entries.
    replyText =
      "```json\n" +
      JSON.stringify({
        add: ["用户偏好：所有回复先给结论", "临时密钥 sk-secret-1234567890abcdef 不要记"],
        supersede: [
          { old: "旧偏好：回复用英文", new: "新偏好：回复用中文" },
          { old: "", new: "skip-me" },
          "not-an-object",
        ],
        retract: ["过期约定：每周五发周报"],
      }) +
      "\n```";
    const dream = await server.executeMemoryDream({
      botKey,
      messages: [
        { role: "user", content: "以后都用中文回复" },
        { role: "assistant", content: "好的" },
      ],
      existingFacts: [{ id: "f-1", factText: "旧偏好：回复用英文" }],
    });
    assert.equal(dream.add.length, 2);
    assert.equal(dream.add[0], "用户偏好：所有回复先给结论");
    assert.match(dream.add[1], /\[REDACTED\]/);
    assert.equal(
      dream.add[1].includes("1234567890abcdef"),
      false,
      "secrets must be redacted from dream facts",
    );
    assert.deepEqual(dream.supersede, [{ old: "旧偏好：回复用英文", new: "新偏好：回复用中文" }]);
    assert.deepEqual(dream.retract, ["过期约定：每周五发周报"]);
    // K3 Dream plan shape (fed into memory.runDreamConsolidation): resolvable old_id + structured fact.
    assert.equal(dream.plan.adds.length, 2);
    assert.deepEqual(dream.adds, dream.plan.adds);
    assert.ok(dream.plan.adds.every((f) => f.subject && f.predicate && f.value && f.factText));
    assert.equal(dream.plan.supersedes.length, 1);
    assert.equal(dream.plan.supersedes[0].old_id, "f-1");
    assert.equal(dream.plan.supersedes[0].new.factText, "新偏好：回复用中文");
    assert.ok(
      dream.plan.supersedes[0].new.subject &&
        dream.plan.supersedes[0].new.predicate &&
        dream.plan.supersedes[0].new.value,
    );
    const dreamReq = requests.at(-1);
    assert.equal(isDisallowedModel(dreamReq.model), false);
    assert.match(dreamReq.messages[0].content, /JSON/);
    assert.match(dreamReq.messages[1].content, /以后都用中文回复/);
    assert.match(dreamReq.messages[1].content, /\[f-1\] 旧偏好：回复用英文/);

    // Malformed LLM output degrades to empty arrays (never throws).
    replyText = "抱歉，我无法输出 JSON";
    const badDream = await server.executeMemoryDream({
      botKey,
      messages: [{ role: "user", content: "hi" }],
      existingFacts: [],
    });
    assert.deepEqual(badDream.add, []);
    assert.deepEqual(badDream.supersede, []);
    assert.deepEqual(badDream.retract, []);
    assert.deepEqual(badDream.proposalDecisions, []);
    assert.deepEqual(badDream.retracts, []);
    assert.deepEqual(badDream.plan, {
      adds: [],
      supersedes: [],
      proposalDecisions: [],
      retracts: [],
    });
  } finally {
    if (prevSigningEnv === undefined) delete process.env.W9_SIGNING_SECRET;
    else process.env.W9_SIGNING_SECRET = prevSigningEnv;
    if (server) await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 K2/K3 wiring: ensureBotRegistered sync, v3 task board sync for workers/subagents, DELETE clears v3 messages, and orphan reap hook", async () => {
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-wiring-"));
  const server = createGatewayServer({ dataDir: testDir, apiKey: "", enableMemoryReviewer: false });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.ok(server.v3Runtime, "v3 runtime must be mounted for wiring tests");
    const taskIdFor = (botKey, workerId) =>
      `w9task_${createHash("sha256").update(`${botKey}:${workerId}`).digest("hex").slice(0, 16)}`;

    const registered = [];
    server.v3Runtime.ensureBotRegistered = (payload) => {
      registered.push(payload);
      return Promise.resolve();
    };
    const botKey = "env-k1:home-k1";
    const encoded = encodeURIComponent(botKey);
    const patched = await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Stationer", role: "幕僚长", model: "gpt-6.1-sol" }),
    });
    assert.equal(patched.status, 200);
    assert.ok(
      registered.some(
        (p) =>
          p.botId === botKey &&
          p.name === "Stationer" &&
          p.role === "幕僚长" &&
          p.model === "gpt-6.1-sol",
      ),
      "persistBot must sync the Captain into v3_bots",
    );
    const beforeGet = registered.length;
    await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json());
    assert.ok(registered.length > beforeGet, "GET bot must also ensure v3 registration");
    delete server.v3Runtime.ensureBotRegistered;

    await registerDispatchedWorker(base, botKey, {
      messageId: "m-k1-1",
      actionId: "a-k1-1",
      threadId: "w-k1-1",
      environmentId: "env-k1",
      title: "看板同步任务",
    });
    const taskId = taskIdFor(botKey, "env-k1:w-k1-1");
    let task = server.v3Runtime.taskGraph.getTask(taskId);
    assert.ok(task, "dispatch must create a v3 task");
    assert.equal(task.title, "看板同步任务");
    assert.equal(task.assignee, botKey);
    assert.equal(task.status, "in_progress");
    assert.equal(task.origin_kind, "w9bots_chat");

    const reportRes = await fetch(`${base}/api/bots/${encoded}/proactive-report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reportId: "worker-report:w-k1-1:run-k1:completed",
        eventKind: "completed",
        worker: {
          threadId: "w-k1-1",
          environmentId: "env-k1",
          title: "看板同步任务",
          runId: "run-k1",
          runStatus: "completed",
          latestAssistantReply: "看板任务完成",
        },
      }),
    });
    assert.equal(reportRes.status, 200);
    task = server.v3Runtime.taskGraph.getTask(taskId);
    assert.equal(task.status, "completed", "completed report must drive the v3 task to done");

    const subResult = await server.handleSubagentCompletion({
      botKey,
      subagentId: "sub-k1-1",
      title: "子代理看板任务",
      status: "completed",
      summary: "子代理完成",
      brief: "整理报告",
    });
    assert.ok(subResult);
    const subTask = server.v3Runtime.taskGraph.getTask(taskIdFor(botKey, "sub-k1-1"));
    assert.ok(subTask, "subagent completion must create a v3 task");
    assert.equal(subTask.title, "子代理看板任务");
    assert.equal(subTask.assignee, botKey);
    assert.equal(subTask.status, "completed");

    await fetch(`${base}/api/bots/${encoded}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "msg-k1-1", role: "user", content: "会被同步到 v3 的消息" }),
    });
    const messageStore = server.v3SyncAndPerf.messageStore;
    assert.ok(
      messageStore.getDelta({ botKey, afterSeq: 0, updatedSinceMs: 0, limit: 50 }).messages
        .length >= 1,
    );
    const delRes = await fetch(`${base}/api/bots/${encoded}/messages`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    if (typeof messageStore.clearBotMessages === "function") {
      assert.equal(
        messageStore.getDelta({ botKey, afterSeq: 0, updatedSinceMs: 0, limit: 50 }).messages
          .length,
        0,
        "legacy DELETE /messages must clear v3_bot_messages via clearBotMessages",
      );
    } else {
      // Optional-method guard: when K3 has not mounted clearBotMessages yet, DELETE still succeeds.
      let calledWith = null;
      messageStore.clearBotMessages = (key) => {
        calledWith = key;
      };
      await fetch(`${base}/api/bots/${encoded}/messages`, { method: "DELETE" });
      assert.equal(
        calledWith,
        botKey,
        "DELETE /messages must invoke v3 messageStore.clearBotMessages when present",
      );
    }

    const orphanDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-reap-"));
    try {
      const orphanKey = "env-k1:home-orphan";
      const cleaned = orphanKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
      const file = path.join(
        orphanDir,
        "bots",
        `${cleaned}__${createHash("sha256").update(orphanKey).digest("hex").slice(0, 10)}.json`,
      );
      await fs.mkdir(path.dirname(file), { recursive: true });
      // pid = current (non codex/claude) process: reap verifies the command via ps and refuses to kill it.
      await fs.writeFile(
        file,
        JSON.stringify({
          botKey: orphanKey,
          messages: [],
          subagents: [
            {
              subagentId: "sub-orphan-k1",
              status: "running",
              title: "孤儿",
              pid: process.pid,
              cwd: "/tmp",
            },
          ],
        }),
        "utf8",
      );
      const reconciled = await reconcileOrphanedSubagents(orphanDir, orphanDir, {
        info: () => {},
        warn: () => {},
      });
      assert.equal(reconciled.changed, 1);
      const saved = JSON.parse(await fs.readFile(file, "utf8"));
      assert.equal(saved.subagents[0].status, "failed");
      assert.match(saved.subagents[0].error, /Gateway 进程已重启/);
    } finally {
      await fs.rm(orphanDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 K3 end-to-end on the real gateway: ensureBotRegistered lands v3_bots, room wakeup uses executeRoomWakeup, and /api/v3/memory/dream lands executeMemoryDream facts", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-e2e-"));
  let replyText = "群聊回复：收到，马上处理。";
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: replyText } }],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.ok(server.v3Runtime, "v3 runtime must be mounted");
    const botKey = "env-e2e:home-e2e";
    const encoded = encodeURIComponent(botKey);
    const jsonHeaders = { "Content-Type": "application/json" };

    // 1) Saving the bot auto-registers it into v3_bots via ensureBotRegistered.
    const patched = await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        name: "Stationer",
        role: "幕僚长",
        model: "gpt-6.1-sol",
        memory: ["用户偏好简明中文"],
      }),
    });
    assert.equal(patched.status, 200);
    const botsList = await fetch(`${base}/api/v3/bots`).then((r) => r.json());
    const registered = (botsList.bots || []).find((b) => b.botId === botKey || b.bot_id === botKey);
    assert.ok(registered, "PATCH bot must register the Captain into v3_bots");
    assert.equal(registered.name, "Stationer");

    // 2) Real group-room @mention wakeup drains through executeRoomWakeup and posts the reply back.
    const roomId = "room-k1-e2e";
    const roomCreate = await fetch(`${base}/api/v3/rooms`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ roomId, maxAgentHops: 3 }),
    });
    assert.equal(roomCreate.status, 201, await roomCreate.clone().text());
    const memberAdd = await fetch(`${base}/api/v3/rooms/${roomId}/members`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        memberId: "m-e2e",
        threadId: "t-e2e",
        botId: botKey,
        displayName: "Stationer",
        handle: "stationer",
      }),
    });
    assert.equal(memberAdd.status, 201, await memberAdd.clone().text());
    const posted = await fetch(`${base}/api/v3/rooms/${roomId}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        senderType: "human",
        senderName: "Alice",
        content: "@Stationer 今天进度如何？",
      }),
    });
    assert.equal(posted.status, 201);
    const postedBody = await posted.json();
    assert.equal(
      postedBody.executorActive,
      true,
      "real gateway must wire executeRoomWakeup into the v3 router",
    );
    await server.v3Runtime.whenIdle();
    const roomMsgs = await fetch(`${base}/api/v3/rooms/${roomId}/messages`).then((r) => r.json());
    const agentReply = (roomMsgs.messages || []).find((m) => m.senderType === "agent");
    assert.ok(agentReply, "executeRoomWakeup reply must be posted back into the room");
    assert.equal(agentReply.content, "群聊回复：收到，马上处理。");

    // 3) Real /api/v3/memory/dream runs executeMemoryDream and persists the structured plan.
    await fetch(`${base}/api/bots/${encoded}/messages`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        id: "m-dream-1",
        role: "user",
        content: "我们计划本周上线 K1 网关切片",
      }),
    });
    replyText = JSON.stringify({
      add: [
        {
          subject: "用户",
          predicate: "上线计划",
          value: "本周上线 K1 网关切片",
          factText: "用户计划本周上线 K1 网关切片",
        },
      ],
      supersede: [],
      retract: [],
    });
    const dreamRes = await fetch(`${base}/api/v3/memory/dream`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ botKey, trigger: "manual" }),
    });
    assert.equal(dreamRes.status, 200, await dreamRes.clone().text());
    const dreamBody = await dreamRes.json();
    assert.equal(
      dreamBody.dreamLlm,
      "active",
      "real gateway must wire executeMemoryDream into the v3 router",
    );
    assert.equal(
      dreamBody.factsAdded,
      1,
      `dream must persist the LLM plan (got ${JSON.stringify(dreamBody.summary || dreamBody)})`,
    );
    const active = await fetch(
      `${base}/api/v3/memory/active?namespace=${encodeURIComponent(`private:${botKey}`)}`,
    ).then((r) => r.json());
    // M1 unified memory bridge: the legacy JSON memory PATCHed earlier was migrated into
    // memory_facts, and the dream plan added one more active fact.
    assert.equal(active.facts.length, 2, JSON.stringify(active.facts.map((f) => f.factText)));
    const activeTexts = active.facts.map((f) => f.factText);
    assert.ok(
      activeTexts.includes("用户偏好简明中文"),
      "legacy bot.memory[] must be migrated into memory_facts",
    );
    assert.ok(
      activeTexts.includes("用户计划本周上线 K1 网关切片"),
      "dream add must land in memory_facts",
    );

    const status = await fetch(`${base}/api/v3/status`).then((r) => r.json());
    assert.equal(status.wiringStatus.groupRoomExecutor, "active");
    assert.equal(status.wiringStatus.memoryDreamLlm, "active");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 P0-1 executeRoomWakeup: object message never becomes [object Object], reads displayName/roleSnapshot, injects roster + unified memory, normalizes usage", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-wakeup-"));
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push(JSON.parse(raw || "{}"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "收到，我先核对构建状态。" } }],
          usage: { prompt_tokens: 21, completion_tokens: 9, total_tokens: 30 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  let server;
  try {
    server = createGatewayServer({
      dataDir: testDir,
      cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
      apiKey: "test-key",
      enableMemoryReviewer: false,
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const botKey = "env-m1:home-m1";
    const encoded = encodeURIComponent(botKey);
    await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Stationer",
        role: "幕僚长",
        model: "gpt-6.1-sol",
        memory: ["群聊记忆：偏好先给结论"],
      }),
    });

    // Pure helpers: object / string trigger messages + usage normalization.
    assert.equal(extractWakeupMessageText("plain string"), "plain string");
    assert.equal(extractWakeupMessageText({ text: "only text" }), "only text");
    assert.equal(
      extractWakeupMessageText({ senderName: "Alice", content: "@Stationer 进度如何？" }),
      "Alice: @Stationer 进度如何？",
    );
    assert.deepEqual(
      normalizeRoomWakeupUsage({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }),
      {
        inputTokens: 5,
        outputTokens: 3,
        totalTokens: 8,
      },
    );
    assert.deepEqual(normalizeRoomWakeupUsage({ input_tokens: 4, output_tokens: 6 }), {
      inputTokens: 4,
      outputTokens: 6,
      totalTokens: 10,
    });
    assert.deepEqual(normalizeRoomWakeupUsage(null), {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });

    const wake = await server.executeRoomWakeup({
      roomId: "room-m1",
      member: {
        displayName: "幕僚长小龙",
        handle: "long",
        roleSnapshot: "幕僚长",
        name: "WRONG_NAME",
        role: "WRONG_ROLE",
      },
      botId: botKey,
      wakeId: "wake-m1",
      runId: "run-m1",
      message: {
        senderName: "Alice",
        content: "@小龙 帮我看下构建状态",
        seq: 7,
        messageId: "msg-m1",
      },
      contextText: "群聊上下文：项目 A 正在构建",
      roster: [
        { displayName: "幕僚长小龙", handle: "long", roleSnapshot: "幕僚长" },
        { displayName: "工程师小周", handle: "zhou", roleSnapshot: "工程师" },
      ],
    });
    assert.equal(wake.replyText, "收到，我先核对构建状态。");
    assert.equal(wake.model, "gpt-6.1-sol");
    assert.deepEqual(wake.usage, { inputTokens: 21, outputTokens: 9, totalTokens: 30 });

    const req = requests.at(-1);
    const systemPrompt = req.messages[0].content;
    const userPrompt = req.messages[1].content;
    assert.equal(
      systemPrompt.includes("[object Object]"),
      false,
      "system prompt must never contain [object Object]",
    );
    assert.equal(
      userPrompt.includes("[object Object]"),
      false,
      "user prompt must never contain [object Object]",
    );
    assert.match(systemPrompt, /你是 幕僚长小龙（角色：幕僚长）/);
    assert.equal(
      systemPrompt.includes("WRONG_NAME"),
      false,
      "displayName/roleSnapshot must win over legacy name/role",
    );
    assert.match(systemPrompt, /房间同事名单/);
    assert.match(systemPrompt, /工程师小周 \(@zhou\) · 工程师/);
    assert.match(systemPrompt, /只 @ 1 位同事/);
    assert.match(systemPrompt, /\[\[NO_REPLY\]\]/);
    assert.match(
      systemPrompt,
      /群聊记忆：偏好先给结论/,
      "unified memory (migrated into memory_facts) must be injected",
    );
    assert.match(userPrompt, /Alice: @小龙 帮我看下构建状态/);
    assert.match(userPrompt, /群聊上下文：项目 A 正在构建/);

    // No roster supplied → still emits the wrap-up rule but no roster block.
    await server.executeRoomWakeup({
      roomId: "room-m1",
      member: { displayName: "小龙" },
      botId: botKey,
      message: "在吗",
    });
    const noRosterSystem = requests.at(-1).messages[0].content;
    assert.equal(noRosterSystem.includes("房间同事名单"), false);
    assert.match(noRosterSystem, /\[\[NO_REPLY\]\]/);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 unified memory bridge: JSON bot.memory[] <-> memory_facts two-way sync, prompt reads, and real-gateway chat/remember/PATCH wiring", async () => {
  const makeAdapter = () => {
    const rows = [];
    return {
      rows,
      addFact({ botKey, factText, sourceRef }) {
        const dup = rows.find((r) => r.botKey === botKey && r.factText === factText);
        if (dup) return { id: dup.id, deduped: true };
        const fact = { id: `mf_${rows.length + 1}`, botKey, factText, sourceRef };
        rows.push(fact);
        return { id: fact.id, deduped: false };
      },
      listFacts({ botKey }) {
        return rows.filter((r) => r.botKey === botKey);
      },
      removeFact(id) {
        const idx = rows.findIndex((r) => r.id === id);
        if (idx < 0) return false;
        rows.splice(idx, 1);
        return true;
      },
    };
  };
  const v3 = makeAdapter();
  const bot = { botKey: "b1", memory: ["用户偏好：先给结论", "项目约定：每周五发周报"] };
  const first = syncLegacyMemoryToV3Facts("b1", bot.memory, v3);
  assert.equal(first.ok, true);
  assert.equal(first.added, 2);
  assert.equal(first.deduped, 0);
  const second = syncLegacyMemoryToV3Facts("b1", bot.memory, v3);
  assert.equal(second.added, 0, "legacy migration must be idempotent");
  assert.equal(second.deduped, 2);
  assert.equal(v3.rows.length, 2);

  const added = addUnifiedMemoryFact("b1", "部署窗口：周五晚 8 点", {
    sourceRef: "chat:m1",
    v3Memory: v3,
    bot,
  });
  assert.equal(added.ok, true);
  assert.equal(added.mirrored, true);
  assert.equal(added.id, "mf_3");
  assert.equal(v3.rows.length, 3);
  assert.ok(bot.memory.includes("部署窗口：周五晚 8 点"), "add must mirror into bot.memory[]");

  assert.deepEqual(getUnifiedMemoryForPrompt("b1", { v3Memory: v3, bot, limit: 25 }), [
    "用户偏好：先给结论",
    "项目约定：每周五发周报",
    "部署窗口：周五晚 8 点",
  ]);
  // v3 takes precedence over the legacy mirror.
  bot.memory.push("只在 JSON 里的旧条目");
  assert.equal(
    getUnifiedMemoryForPrompt("b1", { v3Memory: v3, bot }).includes("只在 JSON 里的旧条目"),
    false,
  );
  // Fallback when v3 memory is unavailable.
  assert.deepEqual(
    getUnifiedMemoryForPrompt("b1", { v3Memory: null, bot: { memory: ["只有旧记忆"] } }),
    ["只有旧记忆"],
  );

  // Remove by text → both sides drop it.
  const rmText = removeUnifiedMemoryFact("b1", {
    factText: "项目约定：每周五发周报",
    v3Memory: v3,
    bot,
  });
  assert.equal(rmText.ok, true);
  assert.equal(rmText.removedFromV3, 1);
  assert.equal(rmText.removedFromLegacy, 1);
  assert.equal(
    v3.rows.some((r) => r.factText === "项目约定：每周五发周报"),
    false,
  );
  assert.equal(bot.memory.includes("项目约定：每周五发周报"), false);

  // Remove by index → resolves the text and removes from both sides.
  const rmIdx = removeUnifiedMemoryFact("b1", { index: 0, v3Memory: v3, bot });
  assert.equal(rmIdx.ok, true);
  assert.equal(rmIdx.factText, "用户偏好：先给结论");
  assert.equal(
    v3.rows.some((r) => r.factText === "用户偏好：先给结论"),
    false,
  );
  assert.equal(bot.memory.includes("用户偏好：先给结论"), false);

  // Remove by factId (text resolved from v3) → removes from both sides.
  const rmId = removeUnifiedMemoryFact("b1", { factId: "mf_3", v3Memory: v3, bot });
  assert.equal(rmId.ok, true);
  assert.equal(rmId.removedFromV3, 1);
  assert.equal(
    v3.rows.some((r) => r.id === "mf_3"),
    false,
  );
  assert.equal(bot.memory.includes("部署窗口：周五晚 8 点"), false);

  // Defensive: null v3Memory never throws; legacy mirror still works.
  const defensive = syncLegacyMemoryToV3Facts("b1", ["x"], null);
  assert.equal(defensive.ok, false);
  assert.equal(defensive.skipped, "v3_memory_unavailable");
  const legacyOnlyBot = { memory: [] };
  const legacyOnly = addUnifiedMemoryFact("b1", "离线也能记住", {
    v3Memory: null,
    bot: legacyOnlyBot,
  });
  assert.equal(legacyOnly.ok, true);
  assert.deepEqual(legacyOnlyBot.memory, ["离线也能记住"]);

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-membridge-"));
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "tc-rem-1",
                  function: {
                    name: "remember",
                    arguments: JSON.stringify({ fact: "新记忆：周五晚发版" }),
                  },
                },
              ],
            },
          },
        ],
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const botKey = "env-mem:home-mem";
  const encoded = encodeURIComponent(botKey);
  const ns = `private:${botKey}`;
  const activeTexts = async () =>
    (
      await fetch(`${base}/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`).then((r) =>
        r.json(),
      )
    ).facts.map((f) => f.factText);
  try {
    await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "MemBot", memory: ["旧记忆：偏好中文"] }),
    });
    assert.deepEqual(
      await activeTexts(),
      ["旧记忆：偏好中文"],
      "PATCH memory must migrate legacy JSON memory into memory_facts",
    );

    const chatRes = await fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "记住：以后周五晚发版" }),
    });
    assert.equal(chatRes.status, 200);
    const sse = await chatRes.text();
    const done = JSON.parse(sse.match(/event: done\ndata: ([^\n]+)/)[1]);
    assert.match(done.message.content, /记住了：新记忆：周五晚发版/);
    assert.deepEqual(done.memoryAdded, ["新记忆：周五晚发版"]);

    const afterChat = await activeTexts();
    assert.ok(afterChat.includes("新记忆：周五晚发版"), "remember tool must write memory_facts");
    assert.ok(afterChat.includes("旧记忆：偏好中文"));
    const savedBot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    assert.ok(
      savedBot.memory.includes("新记忆：周五晚发版"),
      "remember tool must mirror into bot.memory[]",
    );

    // PATCH removing one memory entry removes the matching memory_facts row too.
    await fetch(`${base}/api/bots/${encoded}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memory: ["旧记忆：偏好中文"] }),
    });
    assert.deepEqual(await activeTexts(), ["旧记忆：偏好中文"]);
    const afterPatchBot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    assert.deepEqual(afterPatchBot.memory, ["旧记忆：偏好中文"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 memory dream: pending proposals are adjudicated one-by-one (proposalDecisions) and fact retractions land in plan.retracts", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-dream-"));
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      requests.push(JSON.parse(raw || "{}"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  add: [],
                  supersede: [],
                  retract: [],
                  retracts: [{ factId: "f-1", reason: "已过时" }],
                  proposalDecisions: [
                    { proposalId: "prop-1", decision: "accept", reason: "稳定约定" },
                    { proposalId: "prop-2", decision: "reject", reason: "临时状态" },
                    { proposalId: "prop-unknown", decision: "accept", reason: "不得越权" },
                    { proposalId: "prop-1", decision: "reject", reason: "重复项" },
                  ],
                }),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
  });
  try {
    const dream = await server.executeMemoryDream({
      botKey: "env-dream:home-dream",
      messages: [
        { role: "user", content: "每周一开周会，今天加了个班" },
        { role: "assistant", content: "好的" },
      ],
      existingFacts: [{ id: "f-1", factText: "旧偏好：回复用英文" }],
      pendingProposals: [
        { id: "prop-1", factText: "用户偏好：每周一开周会" },
        { id: "prop-2", factText: "临时状态：今天加班" },
      ],
    });
    assert.deepEqual(dream.proposalDecisions, [
      { proposalId: "prop-1", decision: "accept", reason: "稳定约定" },
      { proposalId: "prop-2", decision: "reject", reason: "临时状态" },
    ]);
    assert.deepEqual(dream.retracts, [{ factId: "f-1", reason: "已过时" }]);
    assert.deepEqual(dream.plan.proposalDecisions, dream.proposalDecisions);
    assert.deepEqual(dream.plan.retracts, dream.retracts);
    assert.deepEqual(dream.plan.adds, []);
    assert.deepEqual(dream.plan.supersedes, []);

    const req = requests.at(-1);
    const systemPrompt = req.messages[0].content;
    const userPrompt = req.messages[1].content;
    assert.match(systemPrompt, /proposalDecisions/);
    assert.match(systemPrompt, /accept/);
    assert.match(systemPrompt, /reject/);
    assert.match(systemPrompt, /retracts/);
    assert.match(userPrompt, /待裁决的记忆提案/);
    assert.match(userPrompt, /\[prop-1\] 用户偏好：每周一开周会/);
    assert.match(userPrompt, /\[prop-2\] 临时状态：今天加班/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 perf helpers: head-tail truncation keeps conclusions, dynamic tool trimming is conservative, abnormal-bot summary is concise and redacted", () => {
  const longText = `HEAD_ONLY 开头摘要 ${"甲".repeat(1500)} MIDDLE_ONLY_MARKER ${"乙".repeat(1500)} 最终结论：72 passed, 0 failed, exit=0`;
  const cut = truncateHeadTail(longText, 1400);
  assert.ok(cut.length <= 1400, `head-tail output must stay within budget, got ${cut.length}`);
  assert.ok(cut.startsWith("HEAD_ONLY 开头摘要"), "head must be preserved");
  assert.ok(
    cut.includes("最终结论：72 passed, 0 failed, exit=0"),
    "tail conclusions/numbers must be preserved",
  );
  assert.equal(cut.includes("MIDDLE_ONLY_MARKER"), false, "the middle section must be dropped");
  assert.equal(truncateHeadTail("short", 100), "short");
  // Head/tail split is ~35% / 65% of the content budget.
  const fixed = `A${"x".repeat(5000)}Z`;
  const fixedCut = truncateHeadTail(fixed, 1000);
  const [headPart, tailPart] = fixedCut.split("\n…\n");
  assert.ok(Math.abs(headPart.length / (headPart.length + tailPart.length) - 0.35) < 0.02);
  assert.equal(tailPart.endsWith("Z"), true);

  // Fallback proactive text uses the same head-tail excerpt (1400 budget).
  const fallback = buildProactiveFallbackText("completed", {
    title: "长输出任务",
    latestAssistantReply: `开头摘要 HEAD-ONLY ${"x".repeat(3000)} 最终：全部 72 项测试通过，0 失败`,
  });
  assert.ok(fallback.includes("开头摘要 HEAD-ONLY"));
  assert.ok(
    fallback.includes("最终：全部 72 项测试通过，0 失败"),
    "fallback must keep trailing test-pass numbers",
  );

  const omit = [
    "你好",
    "你好呀",
    "谢谢啦",
    "晚安",
    "在吗？",
    "帮我把这句话翻译成英文：今天天气不错",
    "翻译：Hello world",
    "润色一下这段话：大家好",
    "写一首关于秋天的诗",
    "什么是闭包？",
    "解释一下这个词：内卷",
  ];
  for (const text of omit) {
    assert.equal(shouldAttachFastTools(text), false, `expected tool-free chat for: ${text}`);
  }
  const attach = [
    "",
    "帮我查下日志",
    "看看项目状态",
    "记住我喜欢简短回复",
    "派后台跑一下测试",
    "提个 PR 到主仓库",
    "看下这张图",
    "今天天气怎么样",
    "帮我把这段代码翻译成 Python",
    "解释一下为什么接口报错 500",
    "https://example.com 是什么",
    "查一下 100.64.0.10 的状态",
    "你好，顺便帮我看下文件",
    "这是一段很长很长的消息".repeat(10),
    "第一行\n第二行",
  ];
  for (const text of attach) {
    assert.equal(
      shouldAttachFastTools(text),
      true,
      `expected tools attached for: ${text.slice(0, 30)}`,
    );
  }
  assert.equal(shouldAttachFastTools("你好", { hasImages: true }), true);
  assert.equal(shouldAttachFastTools("你好", { hasOpenBrowser: true }), true);
  assert.equal(shouldAttachFastTools("你好", { hasActiveWorkers: true }), true);

  const now = Date.now();
  const oldUserAt = new Date(now - 11 * 60 * 1000).toISOString();
  const bots = [
    {
      botKey: "b-worker",
      dispatchedWorkers: [
        {
          status: "failed",
          threadId: "t1",
          environmentId: "e1",
          title: "失败任务",
          updatedAt: new Date(now - 60_000).toISOString(),
        },
        { status: "rolled_back", threadId: "t2", environmentId: "e1", title: "回滚任务" },
        { status: "interrupted", threadId: "t3", environmentId: "e1", title: "中断任务" },
        { status: "attention", threadId: "t4", environmentId: "e1", title: "待确认任务" },
        { status: "dispatched", threadId: "t5", environmentId: "e1", title: "正常在途" },
        { status: "completed", threadId: "t6", environmentId: "e1", title: "已完成" },
      ],
      messages: [],
    },
    {
      botKey: "b-stalled",
      dispatchedWorkers: [],
      messages: [{ id: "u1", role: "user", content: "很私密的正文不应出现", createdAt: oldUserAt }],
    },
    {
      botKey: "b-replied",
      messages: [
        {
          id: "u2",
          role: "user",
          content: "hi",
          createdAt: new Date(now - 20 * 60 * 1000).toISOString(),
        },
        {
          id: "a2",
          role: "assistant",
          content: "ok",
          createdAt: new Date(now - 19 * 60 * 1000).toISOString(),
        },
      ],
    },
    {
      botKey: "b-recent",
      messages: [
        {
          id: "u3",
          role: "user",
          content: "刚发的",
          createdAt: new Date(now - 60 * 1000).toISOString(),
        },
      ],
    },
  ];
  const summary = collectAbnormalBotsSummary(bots, { nowMs: now });
  const workerStatuses = summary
    .filter((s) => s.kind === "worker")
    .map((s) => s.status)
    .sort();
  assert.deepEqual(workerStatuses, ["attention", "failed", "interrupted", "rolled_back"]);
  const failedItem = summary.find((s) => s.kind === "worker" && s.status === "failed");
  assert.equal(failedItem.botKey, "b-worker");
  assert.equal(failedItem.workerId, "e1:t1");
  assert.equal(failedItem.title, "失败任务");
  assert.equal("content" in failedItem, false);
  const stalled = summary.filter((s) => s.kind === "stalled");
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].botKey, "b-stalled");
  assert.equal(stalled[0].status, "no_reply");
  assert.equal(stalled[0].userMessageId, "u1");
  assert.equal(
    JSON.stringify(summary).includes("很私密的正文不应出现"),
    false,
    "summary must never leak message bodies",
  );
  // An in-flight stream suppresses the stalled signal.
  const streamed = collectAbnormalBotsSummary(bots, {
    nowMs: now,
    activeStreams: new Set(["b-stalled"]),
  });
  assert.equal(
    streamed.some((s) => s.kind === "stalled"),
    false,
  );
});

test("W1 P1 legacy defense depth: CORP/nosniff, Sec-Fetch-Site cross-site 403, 413 body limit, 0600 files, GET redaction, timestamped logger", async () => {
  const { createHash } = await import("node:crypto");
  const captured = [];
  const fakeBase = {};
  for (const m of ["log", "info", "warn", "error", "debug"])
    fakeBase[m] = (...args) => captured.push({ m, args });
  const tsLogger = createTimestampedLogger(fakeBase);
  tsLogger.info("hello %s", 1);
  tsLogger.warn({ code: "X" });
  tsLogger.debug("noop");
  assert.equal(captured.length, 3);
  assert.match(captured[0].args[0], /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] hello %s$/);
  assert.equal(captured[0].args[1], 1);
  assert.match(captured[1].args[0], /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]$/);
  assert.deepEqual(captured[1].args[1], { code: "X" });
  // Missing methods never throw.
  const partialLogger = createTimestampedLogger({
    info: captured[0] ? (...a) => captured.push({ m: "pinfo", a }) : null,
  });
  assert.doesNotThrow(() => {
    partialLogger.info("x");
    partialLogger.error("missing method tolerated");
  });

  const rawBot = {
    botKey: "k",
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: "token sk-proj-abcdefghijklmnopqrstuvwxyz",
        actions: [{ id: "a1", note: "Bearer abcdefghijklmnopqrstuvwxyz012345" }],
      },
    ],
    subagents: [
      {
        subagentId: "s1",
        summary: "sk-proj-abcdefghijklmnopqrstuvwxyz",
        outputPreview: "ok",
        error: "xoxb-1234567890abcdef",
      },
    ],
  };
  const safeBot = redactBotForOutput(rawBot);
  assert.equal(JSON.stringify(safeBot).includes("sk-proj-"), false);
  assert.equal(JSON.stringify(safeBot).includes("xoxb-1234567890"), false);
  assert.equal(JSON.stringify(safeBot).includes("abcdefghijklmnopqrstuvwxyz012345"), false);
  assert.match(
    rawBot.messages[0].content,
    /sk-proj-/,
    "redaction must not mutate the source record",
  );

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-security-"));
  const server = createGatewayServer({ dataDir: testDir, apiKey: "", enableMemoryReviewer: false });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = "env-w1sec:home-sec";
    const encoded = encodeURIComponent(botKey);
    // Legacy responses carry CORP + nosniff.
    const health = await fetch(`${base}/health`);
    assert.equal(health.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");

    // No Origin + Sec-Fetch-Site: cross-site → 403 on legacy writes.
    const crossSite = await fetch(`${base}/api/bots/${encoded}/read`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(crossSite.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(await crossSite.json(), {
      error: "Origin forbidden",
      code: "ORIGIN_FORBIDDEN",
    });
    const sameSite = await fetch(`${base}/api/bots/${encoded}/read`, {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(sameSite.status, 200, "same-origin / direct requests without Origin stay allowed");

    // GET /api/bots/:botKey headers + redaction of persisted secrets.
    const getBot = await fetch(`${base}/api/bots/${encoded}`);
    assert.equal(getBot.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(getBot.headers.get("x-content-type-options"), "nosniff");
    await getBot.text();

    const secretBotKey = "env-w1sec:home-secret";
    const secretEncoded = encodeURIComponent(secretBotKey);
    const postSecret = await fetch(`${base}/api/bots/${secretEncoded}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "m-secret",
        role: "assistant",
        content: "密钥是 sk-proj-abcdefghijklmnopqrstuvwxyz",
        actions: [
          {
            id: "a-secret",
            name: "delegate_to_home_thread",
            status: "error",
            note: "Bearer abcdefghijklmnopqrstuvwxyz012345",
          },
        ],
      }),
    });
    assert.equal(postSecret.status, 200);
    // Raw subagent record with secrets written straight to disk (predates redaction).
    const cleaned = secretBotKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    const secretFile = path.join(
      testDir,
      "bots",
      `${cleaned}__${createHash("sha256").update(secretBotKey).digest("hex").slice(0, 10)}.json`,
    );
    const disk = JSON.parse(await fs.readFile(secretFile, "utf8"));
    disk.subagents = [
      {
        subagentId: "sub-secret",
        status: "completed",
        title: "子代理",
        summary: "摘要 sk-proj-abcdefghijklmnopqrstuvwxyz",
        outputPreview: "ghp_abcdefghijklmnopqrst",
        error: "err sk-proj-abcdefghijklmnopqrstuvwxyz",
      },
    ];
    await fs.writeFile(secretFile, JSON.stringify(disk, null, 2), "utf8");
    // Bust the file cache by touching mtime/size via a save.
    await fetch(`${base}/api/bots/${secretEncoded}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Sec" }),
    });
    const secretGet = await fetch(`${base}/api/bots/${secretEncoded}`);
    const secretGetBody = await secretGet.text();
    assert.equal(
      secretGetBody.includes("sk-proj-"),
      false,
      "GET /api/bots/:botKey must redact message secrets",
    );
    assert.equal(
      secretGetBody.includes("abcdefghijklmnopqrstuvwxyz012345"),
      false,
      "GET /api/bots/:botKey must redact action notes",
    );
    const secretSubs = await fetch(`${base}/api/bots/${secretEncoded}/subagents`);
    const secretSubsBody = await secretSubs.text();
    assert.equal(
      secretSubsBody.includes("sk-proj-"),
      false,
      "GET /subagents must redact subagent output",
    );
    assert.equal(
      secretSubsBody.includes("ghp_"),
      false,
      "GET /subagents must redact outputPreview",
    );

    // Media + /api/events carry CORP + nosniff.
    const mediaPost = await fetch(`${base}/api/bots/${encoded}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "user",
        content: "图",
        images: [{ dataUrl: TINY_PNG_DATA_URL, name: "s.png" }],
      }),
    }).then((r) => r.json());
    const imgUrl = mediaPost.bot.messages.find((m) => m.role === "user" && m.images?.length)
      ?.images?.[0]?.url;
    assert.ok(imgUrl, "media upload must yield a URL");
    const mediaRes = await fetch(`${base}${imgUrl}`);
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");
    const evAbort = new AbortController();
    const evRes = await fetch(`${base}/api/events`, { signal: evAbort.signal });
    assert.equal(evRes.status, 200);
    assert.equal(evRes.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(evRes.headers.get("x-content-type-options"), "nosniff");
    evAbort.abort();

    // 413 (not 500/400) for oversized bodies.
    const huge = JSON.stringify({
      botOrder: Array.from({ length: 5000 }, (_, i) => `bot-${i}-${"x".repeat(20)}`),
    });
    const tooLarge = await fetch(`${base}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: huge,
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { error: "Preferences payload too large" });

    // Files are owner-only (0600).
    const statFile = async (fp) => {
      const st = await fs.stat(fp);
      return st.mode & 0o777;
    };
    assert.equal(await statFile(secretFile), 0o600, "saveBot must write bot JSON with mode 0600");
    const prefsPut = await fetch(`${base}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botOrder: ["env-a:a"] }),
    });
    assert.equal(prefsPut.status, 200);
    assert.equal(
      await statFile(path.join(testDir, "preferences.json")),
      0o600,
      "preferences.json must be written with mode 0600",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

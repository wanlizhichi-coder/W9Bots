/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
/**
 * Gateway server tests — streaming shard: chat + SSE streaming: preemption/cancel, first-token/idle/total timeouts, reasoning deltas, SSE batching and error bubbles.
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
  insertAssistantMessageForTurn,
  broadcastGatewayEventTo,
  sseWrite,
  MAX_EVENT_SUBSCRIBERS,
  classifyUpstream400,
  formatUpstreamErrorDetail,
  notifyFailedWorker,
} from "./_helpers/serverTestHarness.mjs";

const assert = NodeAssert.default;
const fs = NodeFSP;
const http = NodeHttp;
const os = NodeOS;
const path = NodePath;
const test = NodeTest.default;

test("Preempted chat stream persists an interrupted notice; client disconnect keeps upstream alive, persists + broadcasts via /api/events; explicit /cancel aborts", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-preempt-"));
  const broadcastEvents = [];
  const held = new Map();
  const heldWaiters = new Map();
  const upstreamAborted = [];
  const waitHeld = (key) =>
    new Promise((resolve) => {
      if (held.has(key)) return resolve(held.get(key));
      heldWaiters.set(key, [...(heldWaiters.get(key) || []), resolve]);
    });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, timeoutMs = 4000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await pred()) return true;
      await sleep(20);
    }
    return false;
  };

  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const userTexts = (body.messages || [])
        .filter((m) => m.role === "user" && typeof m.content === "string")
        .map((m) => m.content);
      const lastUserText = userTexts[userTexts.length - 1] || "";
      if (lastUserText.startsWith("HOLD_")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders?.();
        const entry = {
          res,
          release: (text) => {
            if (!res.writableEnded) {
              res.end(
                `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
              );
            }
          },
        };
        res.on("close", () => {
          if (!res.writableFinished) upstreamAborted.push(lastUserText);
        });
        held.set(lastUserText, entry);
        for (const resolve of heldWaiters.get(lastUserText) || []) resolve(entry);
        heldWaiters.delete(lastUserText);
        if (lastUserText === "HOLD_CANCEL_PARTIAL") {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "已生成的一半" } }] })}\n\n`,
          );
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "第二条回复正常" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    onBroadcast: (event, payload) => broadcastEvents.push({ event, payload }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Real /api/events SSE subscriber (survives the chat client disconnecting).
  const eventsAbort = new AbortController();
  let eventsBuf = "";
  let eventsReader = null;
  let eventsPump = null;

  try {
    const eventsRes = await fetch(`${base}/api/events`, { signal: eventsAbort.signal });
    eventsReader = eventsRes.body.getReader();
    eventsPump = (async () => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await eventsReader.read();
          if (done) break;
          eventsBuf += dec.decode(value, { stream: true });
        }
      } catch {
        // aborted in teardown
      }
    })();
    await waitFor(() => eventsBuf.includes("event: ready"));

    const botKey1 = "bot-preempt-1";
    const encoded1 = encodeURIComponent(botKey1);
    const p1 = fetch(`${base}/api/bots/${encoded1}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HOLD_PREEMPT" }),
    });
    await waitHeld("HOLD_PREEMPT"); // upstream has received the first request and is hanging
    const p2 = await fetch(`${base}/api/bots/${encoded1}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "正常第二轮提问" }),
    });
    const body2 = await p2.text();
    assert.equal(p2.status, 200);
    assert.match(body2, /第二条回复正常/);

    const r1 = await p1;
    const body1 = await r1.text();
    const done1Match = body1.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(done1Match, "preempted stream must still terminate with a done frame");
    const done1 = JSON.parse(done1Match[1]);
    const NOTICE = "（上一条回复正在等待模型响应时已被你的新消息打断）";
    assert.equal(done1.interrupted, true);
    assert.equal(done1.message.content, NOTICE);

    const botState1 = await fetch(`${base}/api/bots/${encoded1}`).then((r) => r.json());
    const noticeMsg = botState1.bot.messages.find(
      (m) => m.role === "assistant" && m.interrupted === true,
    );
    assert.ok(noticeMsg, "preempted empty stream must persist an assistant interrupted notice");
    assert.equal(noticeMsg.content, NOTICE);
    const finalReply = botState1.bot.messages.find(
      (m) => m.role === "assistant" && m.content.includes("第二条回复正常"),
    );
    assert.ok(finalReply, "second reply must be persisted normally");
    const userMsgs = botState1.bot.messages.filter((m) => m.role === "user");
    assert.deepEqual(
      userMsgs.map((m) => m.content),
      ["HOLD_PREEMPT", "正常第二轮提问"],
    );

    assert.ok(
      broadcastEvents.some(
        (e) =>
          e.event === "bot_updated" &&
          e.payload?.kind === "chat" &&
          e.payload.message?.interrupted === true &&
          e.payload.message?.content === NOTICE,
      ),
      "preempted notice must be broadcast via bot_updated",
    );

    const botKey2 = "bot-preempt-disconnect";
    const encoded2 = encodeURIComponent(botKey2);
    const ac = new AbortController();
    const p3 = fetch(`${base}/api/bots/${encoded2}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HOLD_DISCONNECT" }),
      signal: ac.signal,
    }).catch(() => null);
    const entry2 = await waitHeld("HOLD_DISCONNECT"); // upstream received the request and is hanging
    ac.abort(); // client disconnects mid-stream (tab switch / network drop)
    await p3;
    await sleep(80);
    assert.equal(
      upstreamAborted.includes("HOLD_DISCONNECT"),
      false,
      "client disconnect must NOT abort the upstream generation",
    );
    const midState2 = await fetch(`${base}/api/bots/${encoded2}`).then((r) => r.json());
    assert.equal(
      midState2.bot.messages.length,
      1,
      "still generating: no assistant message before upstream finishes",
    );
    assert.equal(midState2.bot.messages[0].role, "user");
    assert.equal(midState2.bot.messages[0].content, "HOLD_DISCONNECT");

    // Upstream finishes after the client is gone -> message persisted + broadcast.
    entry2.release("断连后仍完成的回复");
    const reply2Landed = await waitFor(async () => {
      const st = await fetch(`${base}/api/bots/${encoded2}`).then((r) => r.json());
      return st.bot.messages.some(
        (m) => m.role === "assistant" && m.content === "断连后仍完成的回复",
      );
    });
    assert.ok(reply2Landed, "reply generated after client disconnect must still be persisted");
    const botState2 = await fetch(`${base}/api/bots/${encoded2}`).then((r) => r.json());
    const reply2 = botState2.bot.messages.find((m) => m.role === "assistant");
    assert.equal(reply2.content, "断连后仍完成的回复");
    assert.notEqual(
      reply2.interrupted,
      true,
      "completed reply after disconnect must not be flagged interrupted",
    );
    assert.ok(
      broadcastEvents.some(
        (e) =>
          e.event === "bot_updated" &&
          e.payload?.kind === "chat" &&
          e.payload?.botKey === botKey2 &&
          e.payload?.message?.content === "断连后仍完成的回复",
      ),
      "bot_updated with the assistant message must be broadcast after client disconnect",
    );
    const eventsGotReply = await waitFor(
      () => eventsBuf.includes("bot_updated") && eventsBuf.includes("断连后仍完成的回复"),
    );
    assert.ok(
      eventsGotReply,
      "/api/events SSE subscribers must receive bot_updated with the finished message",
    );

    const botKey3 = "bot-cancel-empty";
    const encoded3 = encodeURIComponent(botKey3);
    const p4 = fetch(`${base}/api/bots/${encoded3}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HOLD_CANCEL_EMPTY" }),
    });
    await waitHeld("HOLD_CANCEL_EMPTY");
    const cancelRes1 = await fetch(`${base}/api/bots/${encoded3}/cancel`, { method: "POST" });
    assert.equal(cancelRes1.status, 200);
    assert.deepEqual(await cancelRes1.json(), { ok: true, cancelled: true });
    const body4 = await (await p4).text();
    const done4Match = body4.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(done4Match, "explicitly cancelled stream must terminate with a done frame");
    const done4 = JSON.parse(done4Match[1]);
    assert.equal(done4.interrupted, true);
    assert.equal(done4.message.content, "");
    const upstreamAbortedEmpty = await waitFor(() => upstreamAborted.includes("HOLD_CANCEL_EMPTY"));
    assert.ok(upstreamAbortedEmpty, "explicit cancel must abort the upstream request");
    const botState3 = await fetch(`${base}/api/bots/${encoded3}`).then((r) => r.json());
    assert.equal(
      botState3.bot.messages.length,
      1,
      "user-cancelled stream with no text and no actions must not persist a garbage assistant message",
    );
    assert.equal(botState3.bot.messages[0].role, "user");
    // Nothing in flight anymore -> cancelled:false
    const cancelRes2 = await fetch(`${base}/api/bots/${encoded3}/cancel`, { method: "POST" });
    assert.equal(cancelRes2.status, 200);
    assert.deepEqual(await cancelRes2.json(), { ok: true, cancelled: false });

    const botKey4 = "bot-cancel-partial";
    const encoded4 = encodeURIComponent(botKey4);
    const p5 = await fetch(`${base}/api/bots/${encoded4}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HOLD_CANCEL_PARTIAL" }),
    });
    await waitHeld("HOLD_CANCEL_PARTIAL");
    const reader5 = p5.body.getReader();
    const dec5 = new TextDecoder();
    let buf5 = "";
    while (!buf5.includes("已生成的一半")) {
      const { value, done } = await reader5.read();
      if (done) break;
      buf5 += dec5.decode(value, { stream: true });
    }
    assert.match(buf5, /已生成的一半/, "partial delta must reach the client before cancel");
    const cancelRes3 = await fetch(`${base}/api/bots/${encoded4}/cancel`, { method: "POST" });
    assert.equal(cancelRes3.status, 200);
    assert.deepEqual(await cancelRes3.json(), { ok: true, cancelled: true });
    while (true) {
      const { value, done } = await reader5.read();
      if (done) break;
      buf5 += dec5.decode(value, { stream: true });
    }
    const done5Match = buf5.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(done5Match, "partially cancelled stream must terminate with a done frame");
    const done5 = JSON.parse(done5Match[1]);
    assert.equal(done5.interrupted, true);
    assert.match(done5.message.content, /已生成的一半/);
    const botState4 = await fetch(`${base}/api/bots/${encoded4}`).then((r) => r.json());
    const partialMsg = botState4.bot.messages.find((m) => m.role === "assistant");
    assert.ok(partialMsg, "partial text must be persisted on user cancel");
    assert.equal(partialMsg.interrupted, true);
    assert.match(partialMsg.content, /已生成的一半/);
    const upstreamAbortedPartial = await waitFor(() =>
      upstreamAborted.includes("HOLD_CANCEL_PARTIAL"),
    );
    assert.ok(
      upstreamAbortedPartial,
      "explicit cancel after partial text must abort the upstream request",
    );

    const cancelRes4 = await fetch(
      `${base}/api/bots/${encodeURIComponent("bot-never-started")}/cancel`,
      {
        method: "POST",
        headers: { Origin: "http://localhost:5173" },
      },
    );
    assert.equal(cancelRes4.status, 200);
    assert.equal(cancelRes4.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.equal(cancelRes4.headers.get("vary"), "Origin");
    assert.deepEqual(await cancelRes4.json(), { ok: true, cancelled: false });
  } finally {
    eventsAbort.abort();
    try {
      await eventsReader?.cancel();
    } catch {}
    await eventsPump;
    for (const entry of held.values()) {
      try {
        entry.res.destroy();
      } catch {}
    }
    upstream.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("H1-4 chat enforces first-token, idle and total upstream timeouts with interrupted persistence and cleanup", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-chat-timeout-"));
  const upstreamAborted = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, timeoutMs = 3000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await pred()) return true;
      await sleep(15);
    }
    return false;
  };
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const userTexts = (body.messages || [])
        .filter((m) => m.role === "user" && typeof m.content === "string")
        .map((m) => m.content);
      const lastUserText = userTexts[userTexts.length - 1] || "";
      res.on("close", () => {
        if (!res.writableFinished) upstreamAborted.push(lastUserText);
      });
      if (lastUserText === "WAIT_FIRST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders?.();
        return; // headers only, never a token
      }
      if (lastUserText === "STALL_AFTER_FIRST") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "半截回答" } }] })}\n\n`);
        return; // first token arrives, then the stream stalls forever
      }
      if (lastUserText === "TRICKLE") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        let n = 0;
        const iv = setInterval(() => {
          n += 1;
          if (res.writableEnded || res.destroyed) {
            clearInterval(iv);
            return;
          }
          try {
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: `片${n}` } }] })}\n\n`,
            );
          } catch {
            clearInterval(iv);
          }
        }, 12);
        iv.unref?.();
        res.on("close", () => clearInterval(iv));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const broadcastEvents = [];
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    chatFirstTokenTimeoutMs: 70,
    chatIdleTimeoutMs: 80,
    chatTotalTimeoutMs: 150,
    onBroadcast: (event, payload) => broadcastEvents.push({ event, payload }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runChat = async (text, botKey) => {
    const r = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const sse = await r.text();
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, `chat (${text}) must still terminate with a done frame`);
    return { sse, done: JSON.parse(m[1]) };
  };

  try {
    // 1) First-token timeout: no token ever arrives -> W1 error bubble persisted + broadcast.
    const botKey1 = "bot-timeout-first";
    const r1 = await runChat("WAIT_FIRST", botKey1);
    assert.match(r1.sse, /event: error\ndata: \{[^\n]*"error":"模型响应超时，请稍后重试"/);
    assert.equal(r1.done.interrupted, true);
    const TIMEOUT_FALLBACK =
      "⚠️ 请求失败：模型响应超时（等待首个响应超时）（请稍后重试或切换其他可用模型）";
    assert.equal(r1.done.message.content, TIMEOUT_FALLBACK);
    assert.equal(r1.done.message.meta?.error, true);
    assert.equal(r1.done.message.meta?.upstreamFailed, true);
    assert.equal(r1.done.message.meta?.timeoutKind, "first_token");
    const state1 = await fetch(`${base}/api/bots/${encodeURIComponent(botKey1)}`).then((r) =>
      r.json(),
    );
    const persisted1 = state1.bot.messages.find((m) => m.role === "assistant");
    assert.ok(persisted1, "timeout error bubble must be persisted");
    assert.equal(persisted1.content, TIMEOUT_FALLBACK);
    assert.equal(persisted1.interrupted, true);
    assert.equal(persisted1.meta?.error, true);
    assert.equal(persisted1.meta?.upstreamFailed, true);
    assert.equal(persisted1.meta?.timeoutKind, "first_token");
    assert.ok(
      broadcastEvents.some(
        (e) =>
          e.event === "bot_updated" &&
          e.payload?.kind === "chat" &&
          e.payload?.botKey === botKey1 &&
          e.payload?.message?.interrupted === true &&
          e.payload?.message?.content === TIMEOUT_FALLBACK &&
          e.payload?.message?.meta?.error === true,
      ),
      "timeout error bubble must be broadcast via bot_updated",
    );
    assert.ok(
      await waitFor(() => upstreamAborted.includes("WAIT_FIRST")),
      "first-token timeout must abort upstream",
    );
    const cancel1 = await fetch(`${base}/api/bots/${encodeURIComponent(botKey1)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(
      cancel1,
      { ok: true, cancelled: false },
      "activeStreams entry must be cleared after timeout",
    );

    // 2) Idle timeout after a partial answer -> partial text kept, interrupted:true.
    const botKey2 = "bot-timeout-idle";
    const r2 = await runChat("STALL_AFTER_FIRST", botKey2);
    assert.match(r2.sse, /event: error\ndata: \{[^\n]*"error":"模型响应超时，请稍后重试"/);
    assert.equal(r2.done.interrupted, true);
    assert.equal(r2.done.message.content, "半截回答");
    const state2 = await fetch(`${base}/api/bots/${encodeURIComponent(botKey2)}`).then((r) =>
      r.json(),
    );
    const persisted2 = state2.bot.messages.find((m) => m.role === "assistant");
    assert.equal(persisted2.content, "半截回答");
    assert.equal(persisted2.interrupted, true);
    assert.ok(
      await waitFor(() => upstreamAborted.includes("STALL_AFTER_FIRST")),
      "idle timeout must abort upstream",
    );
    const cancel2 = await fetch(`${base}/api/bots/${encodeURIComponent(botKey2)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(cancel2, { ok: true, cancelled: false });

    // 3) Total timeout while the stream keeps trickling (idle never fires).
    const botKey3 = "bot-timeout-total";
    const startedTotal = Date.now();
    const r3 = await runChat("TRICKLE", botKey3);
    const elapsedTotal = Date.now() - startedTotal;
    assert.match(r3.sse, /event: error\ndata: \{[^\n]*"error":"模型响应超时，请稍后重试"/);
    assert.equal(r3.done.interrupted, true);
    assert.match(r3.done.message.content, /^片1/);
    assert.ok(
      elapsedTotal >= 115,
      `total timeout should not fire before ~150ms (elapsed ${elapsedTotal}ms)`,
    );
    assert.ok(
      await waitFor(() => upstreamAborted.includes("TRICKLE")),
      "total timeout must abort upstream",
    );
    const cancel3 = await fetch(`${base}/api/bots/${encodeURIComponent(botKey3)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(cancel3, { ok: true, cancelled: false });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("I1 P1-1 reasoning/thinking deltas disarm the first-token timeout for long-thinking models", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-reasoning-"));
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      let n = 0;
      // 12 reasoning chunks * 12ms = ~144ms of "thinking" before the first visible token,
      // well past the 80ms first-token timeout.
      const iv = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(iv);
          return;
        }
        n += 1;
        if (n <= 4) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `思考${n}` } }] })}\n\n`,
          );
        } else if (n <= 8) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { reasoning: `推理${n}` } }] })}\n\n`,
          );
        } else if (n <= 12) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { thinking: `思索${n}` } }] })}\n\n`,
          );
        } else {
          clearInterval(iv);
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: "最终答案" } }] })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
        }
      }, 12);
      iv.unref?.();
      res.on("close", () => clearInterval(iv));
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    chatFirstTokenTimeoutMs: 80,
    chatIdleTimeoutMs: 200,
    chatTotalTimeoutMs: 1500,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const botKey = "bot-i1-reasoning";
  try {
    const r = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "LONG_THINK" }),
    });
    const sse = await r.text();
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, "chat must terminate with a done frame");
    const done = JSON.parse(m[1]);
    assert.notEqual(done.interrupted, true, "reasoning deltas must prevent a first-token timeout");
    assert.equal(done.message.content, "最终答案");
    assert.doesNotMatch(sse, /模型响应超时/);
    const bot = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}`).then((res) =>
      res.json(),
    );
    const persisted = bot.bot.messages.find((m2) => m2.role === "assistant");
    assert.equal(persisted.content, "最终答案");
    assert.notEqual(persisted.interrupted, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("I1 P2-2 interrupted chat cancels pending tool actions instead of broadcasting them as pending", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-interrupted-action-"));
  let upstreamRequests = 0;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      upstreamRequests += 1;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (upstreamRequests === 1) {
        // Round 1: one internal tool (search_history) + one client-facing pending action
        // (message_worker). The internal call forces a round 2.
        const chunk = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "tc-i1-internal",
                    function: {
                      name: "search_history",
                      arguments: JSON.stringify({ query: "日志" }),
                    },
                  },
                  {
                    index: 1,
                    id: "tc-i1-stall",
                    function: {
                      name: "message_worker",
                      arguments: JSON.stringify({ threadId: "w-i1", message: "补充要求" }),
                    },
                  },
                ],
              },
            },
          ],
        };
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      // Round 2: headers only, never a token -> idle timeout interrupts the turn with the
      // round-1 pending action still queued.
      res.flushHeaders?.();
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    chatFirstTokenTimeoutMs: 1000,
    chatIdleTimeoutMs: 120,
    chatTotalTimeoutMs: 2000,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const botKey = "bot-i1-interrupted-action";
  const encoded = encodeURIComponent(botKey);
  try {
    const r = await fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "STALL_TOOL" }),
    });
    const sse = await r.text();
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, "interrupted chat must still emit done");
    const done = JSON.parse(m[1]);
    assert.equal(done.interrupted, true);
    const act = done.message.actions.find((a) => a.id === "tc-i1-stall");
    assert.ok(act, "tool action must be recorded");
    assert.equal(act.status, "cancelled");
    assert.equal(act.note, "对话已中断，未执行");

    const actionFrames = [...sse.matchAll(/event: action\ndata: ([^\n]+)/g)].map((mm) =>
      JSON.parse(mm[1]),
    );
    assert.equal(actionFrames.length, 1);
    assert.equal(actionFrames[0].status, "cancelled");
    assert.equal(actionFrames[0].note, "对话已中断，未执行");
    assert.equal(
      sse.includes('"status":"pending"'),
      false,
      "no pending action may be broadcast on an interrupted turn",
    );

    const bot = await fetch(`${base}/api/bots/${encoded}`).then((res) => res.json());
    const persisted = bot.bot.messages.find((msg) => msg.role === "assistant");
    assert.equal(persisted.interrupted, true);
    assert.equal(persisted.actions[0].status, "cancelled");
    assert.equal(persisted.actions[0].note, "对话已中断，未执行");

    // A cancelled action can never be claimed as a still-pending one.
    const claim = await fetch(`${base}/api/bots/${encoded}/actions/tc-i1-stall/claim`, {
      method: "POST",
    });
    assert.equal(claim.status, 200);
    const claimBody = await claim.json();
    assert.equal(claimBody.claimed, false);
    assert.equal(claimBody.reason, "not_pending");
    assert.equal(claimBody.status, "cancelled");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("I1 P2-3 preempted turn persists its assistant message before the newer user message (no user1 -> user2 -> assistant1 inversion)", async () => {
  // Unit: helper keeps the assistant reply attached to its own turn.
  const msgs = [
    { id: "u1", role: "user", content: "1" },
    { id: "u2", role: "user", content: "2" },
  ];
  insertAssistantMessageForTurn(msgs, "u1", { id: "a1", role: "assistant", content: "1r" });
  assert.deepEqual(
    msgs.map((m) => m.id),
    ["u1", "a1", "u2"],
  );

  const msgsWithReply = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant" },
    { id: "u2", role: "user" },
    { id: "a2", role: "assistant" },
  ];
  insertAssistantMessageForTurn(msgsWithReply, "u1", { id: "a1b", role: "assistant" });
  assert.deepEqual(
    msgsWithReply.map((m) => m.id),
    ["u1", "a1", "a1b", "u2", "a2"],
  );

  const noNewer = [{ id: "u1", role: "user" }];
  insertAssistantMessageForTurn(noNewer, "u1", { id: "a1", role: "assistant" });
  assert.deepEqual(
    noNewer.map((m) => m.id),
    ["u1", "a1"],
  );

  const unknownUser = [{ id: "ux", role: "user" }];
  insertAssistantMessageForTurn(unknownUser, "missing", { id: "a1", role: "assistant" });
  assert.deepEqual(
    unknownUser.map((m) => m.id),
    ["ux", "a1"],
  );

  // Integration: first turn is still awaiting its baseline read when the second user message
  // arrives; the first turn's assistant message must land BEFORE the second user message.
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-order-"));
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const userTexts = (body.messages || [])
        .filter((m) => m.role === "user" && typeof m.content === "string")
        .map((m) => m.content);
      const last = userTexts[userTexts.length - 1] || "";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (last.startsWith("OLD_TURN")) {
        const chunk = {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "tc-i1-order",
                    function: {
                      name: "delegate_to_home_thread",
                      arguments: JSON.stringify({ title: "顺序校验", instruction: "检查顺序" }),
                    },
                  },
                ],
              },
            },
          ],
        };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "新消息的正常回复" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  let releaseBaseline = null;
  const baselineGate = new Promise((resolve) => {
    releaseBaseline = resolve;
  });
  let baselineStarted = false;
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    readWorkerThread: async () => {
      baselineStarted = true;
      await baselineGate;
      return {
        thread: { latestRunId: "run-base-old", runCount: 1, pendingRequestCount: 0 },
        recentRuns: [{ runId: "run-base-old", status: "completed" }],
        items: [],
      };
    },
    sendWorkerThread: async () => ({ ok: true, runId: "run-never" }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const botKey = "env-home:home-i1-order";
  const encoded = encodeURIComponent(botKey);
  try {
    const chat1 = fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "OLD_TURN 帮我看日志" }),
    });
    const startedWait = Date.now();
    while (!baselineStarted && Date.now() - startedWait < 4000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(baselineStarted, true, "first turn must be blocked in its baseline read");

    // Second user message preempts the first turn while it is blocked.
    const res2 = await fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "新消息" }),
    });
    const sse2 = await res2.text();
    assert.match(sse2, /新消息的正常回复/);

    // Release the first turn's baseline read only AFTER the second turn fully persisted.
    releaseBaseline();
    const sse1 = await (await chat1).text();
    const done1 = JSON.parse(sse1.match(/event: done\ndata: ([^\n]+)/)[1]);
    assert.equal(done1.interrupted, true);
    assert.equal(done1.message.actions[0].status, "cancelled");

    const state = await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json());
    const msgsPersisted = state.bot.messages;
    const idxUser1 = msgsPersisted.findIndex(
      (m) => m.role === "user" && m.content.startsWith("OLD_TURN"),
    );
    const idxUser2 = msgsPersisted.findIndex((m) => m.role === "user" && m.content === "新消息");
    const idxAst1 = msgsPersisted.findIndex(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.actions) &&
        m.actions.some((a) => a.id === "tc-i1-order"),
    );
    const idxAst2 = msgsPersisted.findIndex(
      (m) => m.role === "assistant" && String(m.content).includes("新消息的正常回复"),
    );
    const shape = msgsPersisted.map((m) => `${m.role}:${String(m.content || "").slice(0, 8)}`);
    assert.ok(
      idxUser1 >= 0 && idxUser2 > idxUser1,
      `unexpected user order: ${JSON.stringify(shape)}`,
    );
    assert.equal(
      idxAst1,
      idxUser1 + 1,
      `assistant1 must sit directly after user1: ${JSON.stringify(shape)}`,
    );
    assert.ok(idxAst1 < idxUser2, `assistant1 must precede user2: ${JSON.stringify(shape)}`);
    assert.equal(
      idxAst2,
      idxUser2 + 1,
      `assistant2 must sit directly after user2: ${JSON.stringify(shape)}`,
    );
  } finally {
    releaseBaseline?.();
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("J1 P2-2 empty delta heartbeat and thought/reasoning deltas disarm first-token timeout and renew long-thinking total timeout", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-j1-thought-"));
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const userTexts = (body.messages || [])
        .filter((m) => m.role === "user" && typeof m.content === "string")
        .map((m) => m.content);
      const last = userTexts[userTexts.length - 1] || "";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (last === "HEARTBEAT") {
        // 6 empty deltas * 16ms = 96ms > firstToken (80ms), no reasoning/content at all.
        let n = 0;
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(iv);
            return;
          }
          n += 1;
          if (n <= 6) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\n`);
          } else {
            clearInterval(iv);
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "心跳后答案" } }] })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          }
        }, 16);
        iv.unref?.();
        res.on("close", () => clearInterval(iv));
        return;
      }
      if (last === "THOUGHT_LONG") {
        // ~280ms of thought/reasoning_text/reasoning_details deltas, well past the 170ms total timeout.
        let n = 0;
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(iv);
            return;
          }
          n += 1;
          if (n <= 14) {
            const delta =
              n % 3 === 0
                ? { thought: `深思${n}` }
                : n % 3 === 1
                  ? { reasoning_text: `推理${n}` }
                  : { reasoning_details: [{ text: `细节${n}` }] };
            res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
          } else {
            clearInterval(iv);
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "最终答案" } }] })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          }
        }, 20);
        iv.unref?.();
        res.on("close", () => clearInterval(iv));
        return;
      }
      if (last === "THOUGHT_FOREVER") {
        // Endless reasoning must still be bounded by the hard cap (3x total = 510ms).
        const iv = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(iv);
            return;
          }
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { thought: "无限思考" } }] })}\n\n`,
          );
        }, 16);
        iv.unref?.();
        res.on("close", () => clearInterval(iv));
        return;
      }
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    chatFirstTokenTimeoutMs: 80,
    chatIdleTimeoutMs: 90,
    chatTotalTimeoutMs: 170,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const runChat = async (text, botKey) => {
    const started = Date.now();
    const r = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const sse = await r.text();
    const elapsed = Date.now() - started;
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, `chat (${text}) must still terminate with a done frame`);
    return { sse, done: JSON.parse(m[1]), elapsed };
  };
  try {
    // 1) Empty delta heartbeat keeps the stream alive past the first-token timeout.
    const hb = await runChat("HEARTBEAT", "bot-j1-heartbeat");
    assert.doesNotMatch(hb.sse, /模型响应超时/);
    assert.notEqual(
      hb.done.interrupted,
      true,
      "empty delta heartbeats must disarm the first-token timeout",
    );
    assert.equal(hb.done.message.content, "心跳后答案");
    assert.ok(
      hb.elapsed >= 80,
      `heartbeat stream should run past firstToken (~96ms), got ${hb.elapsed}ms`,
    );

    // 2) Long thought/reasoning_text/reasoning_details deltas renew the total deadline past 170ms.
    const tl = await runChat("THOUGHT_LONG", "bot-j1-thought-long");
    assert.doesNotMatch(tl.sse, /模型响应超时/);
    assert.notEqual(tl.done.interrupted, true, "reasoning deltas must renew the total timeout");
    assert.equal(tl.done.message.content, "最终答案");
    assert.ok(
      tl.elapsed >= 180,
      `reasoning stream should outlive the 170ms total timeout, got ${tl.elapsed}ms`,
    );

    // 3) Endless reasoning is still bounded by the hard cap (3x 170ms = 510ms).
    const tf = await runChat("THOUGHT_FOREVER", "bot-j1-thought-forever");
    assert.match(tf.sse, /event: error\ndata: \{[^\n]*"error":"模型响应超时，请稍后重试"/);
    assert.equal(tf.done.interrupted, true, "endless reasoning must hit the hard cap");
    assert.ok(tf.elapsed >= 340, `hard cap must allow more than 2x total, got ${tf.elapsed}ms`);
    assert.ok(tf.elapsed < 2500, `hard cap must still terminate promptly, got ${tf.elapsed}ms`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("J1 P2-5 reply of an evicted turn is inserted before newer user messages using turnStartedAt", async () => {
  // Unit: original user message no longer in the window; turnStartedAt places a1 before u2/u3.
  const evicted = [
    { id: "u2", role: "user", createdAt: "2026-12-25T00:00:02.000Z" },
    { id: "a2", role: "assistant", createdAt: "2026-12-25T00:00:03.000Z" },
    { id: "u3", role: "user", createdAt: "2026-12-25T00:00:04.000Z" },
  ];
  insertAssistantMessageForTurn(
    evicted,
    "u1",
    { id: "a1", role: "assistant" },
    "2026-12-25T00:00:01.000Z",
  );
  assert.deepEqual(
    evicted.map((m) => m.id),
    ["a1", "u2", "a2", "u3"],
  );

  // Insert lands right after the turn's own user message when it is still in the window.
  const ownTurnKept = [
    { id: "u2", role: "user", createdAt: "2026-12-25T00:00:02.000Z" },
    { id: "u3", role: "user", createdAt: "2026-12-25T00:00:04.000Z" },
  ];
  insertAssistantMessageForTurn(
    ownTurnKept,
    "u1",
    { id: "a1", role: "assistant" },
    "2026-12-25T00:00:02.000Z",
  );
  assert.deepEqual(
    ownTurnKept.map((m) => m.id),
    ["u2", "a1", "u3"],
  );

  // Equal or older timestamps are not "newer": fall back to tail append.
  const sameTimestamp = [{ id: "u2", role: "user", createdAt: "2026-12-25T00:00:02.000Z" }];
  insertAssistantMessageForTurn(
    sameTimestamp,
    "u1",
    { id: "a1", role: "assistant" },
    "2026-12-25T00:00:02.000Z",
  );
  assert.deepEqual(
    sameTimestamp.map((m) => m.id),
    ["u2", "a1"],
  );

  // Integration: 300-message window evicts the streaming turn's own user message (u1) while
  // a newer user message (u3) arrives; a1 must still land before u3, not at the tail.
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-j1-evict-"));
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
        `data: ${JSON.stringify({ choices: [{ delta: { content: "第一轮答复" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const botKey = "env-j1-order:home-j1-order";
  const encoded = encodeURIComponent(botKey);
  const cleaned = botKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const botFile = path.join(
    testDir,
    "bots",
    `${cleaned}__${createHash("sha256").update(botKey).digest("hex").slice(0, 10)}.json`,
  );
  const baseMs = Date.now() - 20 * 60 * 1000;
  const seedMessages = [
    { id: "u1", role: "user", content: "最早的问题", createdAt: new Date(baseMs).toISOString() },
  ];
  for (let i = 1; i < 300; i += 1) {
    seedMessages.push({
      id: `h${i}`,
      role: i % 2 === 0 ? "assistant" : "event",
      content: `历史${i}`,
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    });
  }
  await fs.mkdir(path.join(testDir, "bots"), { recursive: true });
  await fs.writeFile(
    botFile,
    JSON.stringify(
      { botKey, name: "窗口测试", role: "助手", messages: seedMessages, dispatchedWorkers: [] },
      null,
      2,
    ),
    "utf8",
  );

  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const chatPromise = fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "第二轮问题", messageId: "u2" }),
    }).then(async (r) => ({ status: r.status, sse: await r.text() }));

    // Wait until u2 is persisted (and u1 evicted by the 300-message trim).
    let botNow = null;
    const started = Date.now();
    while (Date.now() - started < 3000) {
      botNow = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
      if (botNow.messages.some((m) => m.id === "u2")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(
      botNow.messages.some((m) => m.id === "u2"),
      "u2 must be persisted before u3 arrives",
    );
    assert.equal(
      botNow.messages.some((m) => m.id === "u1"),
      false,
      "u1 must be evicted by the 300-message window",
    );
    const u2 = botNow.messages.find((m) => m.id === "u2");
    const u3CreatedAt = new Date(Date.parse(u2.createdAt) + 1000).toISOString();
    const u3Res = await fetch(`${base}/api/bots/${encoded}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "u3",
        role: "user",
        content: "插队的新问题",
        createdAt: u3CreatedAt,
      }),
    });
    assert.equal(u3Res.status, 200);

    releaseUpstream();
    const chat = await chatPromise;
    assert.equal(chat.status, 200);
    const doneMatch = chat.sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(doneMatch, "chat must emit a done frame");
    const a1Id = JSON.parse(doneMatch[1]).message.id;

    const finalBot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    const ids = finalBot.messages.map((m) => m.id);
    const iU2 = ids.indexOf("u2");
    const iA1 = ids.indexOf(a1Id);
    const iU3 = ids.indexOf("u3");
    assert.ok(
      iU2 !== -1 && iA1 !== -1 && iU3 !== -1,
      `u2/a1/u3 must all exist, tail=${ids.slice(-5).join(",")}`,
    );
    assert.ok(
      iU2 < iA1 && iA1 < iU3,
      `a1 must be inserted between u2 and u3 (got u2@${iU2}, a1@${iA1}, u3@${iU3})`,
    );
    const a1 = finalBot.messages.find((m) => m.id === a1Id);
    assert.equal(a1.content, "第一轮答复");
  } finally {
    releaseUpstream?.();
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("K1 W1-F P2-3/P2-4 SSE subscriber cap returns 503 and slow subscribers (>1MB buffered) are destroyed", async () => {
  assert.equal(MAX_EVENT_SUBSCRIBERS, 64);

  // Backpressure: broadcast drops + destroys a stalled subscriber without writing to it.
  let wroteSlow = false;
  let destroyedSlow = false;
  const slow = {
    writableEnded: false,
    destroyed: false,
    writableLength: 1024 * 1024 + 1,
    write() {
      wroteSlow = true;
    },
    destroy() {
      destroyedSlow = true;
      this.destroyed = true;
    },
  };
  const healthyFrames = [];
  const healthy = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    write(frame) {
      healthyFrames.push(frame);
    },
  };
  const subscribers = new Set([slow, healthy]);
  broadcastGatewayEventTo(subscribers, "bot_updated", {
    botKey: "k",
    kind: "stream-status",
    streaming: true,
  });
  assert.equal(destroyedSlow, true);
  assert.equal(wroteSlow, false);
  assert.equal(subscribers.has(slow), false);
  assert.equal(subscribers.size, 1);
  assert.equal(healthyFrames.length, 1);
  assert.match(healthyFrames[0], /"kind":"stream-status"/);

  // A subscriber that crosses 1MB after write is also dropped.
  let destroyAfterWrite = false;
  const crossing = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    write() {
      this.writableLength = 1024 * 1024 + 5;
    },
    destroy() {
      destroyAfterWrite = true;
      this.destroyed = true;
    },
  };
  const subs2 = new Set([crossing]);
  broadcastGatewayEventTo(subs2, "bot_updated", { ok: true });
  assert.equal(destroyAfterWrite, true);
  assert.equal(subs2.size, 0);

  // sseWrite drops + destroys a stalled chat SSE response.
  let sseDestroyed = false;
  let sseWrote = false;
  const stalledRes = {
    writableEnded: false,
    destroyed: false,
    writableLength: 2 * 1024 * 1024,
    write() {
      sseWrote = true;
    },
    destroy() {
      sseDestroyed = true;
    },
  };
  sseWrite(stalledRes, "delta", { text: "x" });
  assert.equal(sseDestroyed, true);
  assert.equal(sseWrote, false);

  // Subscriber cap: a second connection over the limit receives 503.
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k1-sse-cap-"));
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    maxEventSubscribers: 1,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const abort = new AbortController();
  try {
    const firstRes = await fetch(`${base}/api/events`, { signal: abort.signal });
    assert.equal(firstRes.status, 200);
    const reader = firstRes.body.getReader();
    await reader.read(); // ready frame
    let live = 0;
    const waitReg = Date.now();
    while (Date.now() - waitReg < 2000) {
      const h = await fetch(`${base}/health`).then((r) => r.json());
      live = h.eventSubscribers;
      if (live === 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(live, 1);
    const second = await fetch(`${base}/api/events`);
    assert.equal(second.status, 503);
    assert.deepEqual(await second.json(), { error: "Too many SSE subscribers" });
    abort.abort();
    await reader.cancel().catch(() => {});
    let free = false;
    const waitFree = Date.now();
    while (Date.now() - waitFree < 2000) {
      const h = await fetch(`${base}/health`).then((r) => r.json());
      if (h.eventSubscribers === 0) {
        free = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(free, true, "disconnected SSE subscriber must release its slot");
  } finally {
    abort.abort();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 P0-3 chat empty-promise guard: forced delegate_to_home_thread repair, honest fallback notice, and pure chat stays tool-free", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-guard-"));
  const requests = [];
  const repairRequests = [];
  const sendCalls = [];
  let repairMode = "ok";
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      requests.push(body);
      const forcedToolCall =
        body.stream === false &&
        body.tool_choice &&
        typeof body.tool_choice === "object" &&
        body.tool_choice.function &&
        body.tool_choice.function.name === "delegate_to_home_thread";
      if (forcedToolCall) {
        repairRequests.push(body);
        if (repairMode === "ok") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc-repair-1",
                        type: "function",
                        function: {
                          name: "delegate_to_home_thread",
                          arguments: JSON.stringify({
                            title: "修复派发-查日志",
                            instruction: "帮我查一下日志文件报错的原因并定位修复",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
        } else {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "repair unavailable" }));
        }
        return;
      }
      const lastUser = (() => {
        const users = (body.messages || []).filter(
          (m) => m.role === "user" && typeof m.content === "string",
        );
        return users.length > 0 ? users[users.length - 1].content : "";
      })();
      const text = lastUser.includes("日志")
        ? "好的，我马上去查日志，稍等。"
        : lastUser.includes("改一下代码")
          ? "我先让后台处理一下，马上回来。"
          : "你好，我在呢。";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    readWorkerThread: async () => ({
      thread: { latestRunId: "run-old", runCount: 1, pendingRequestCount: 0 },
      recentRuns: [{ runId: "run-old", status: "completed" }],
      items: [],
    }),
    sendWorkerThread: async (args) => {
      sendCalls.push(args);
      return { ok: true, runId: "run-repair-1" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const parseDone = (sse) => {
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, `missing done frame in SSE: ${sse.slice(0, 400)}`);
    return JSON.parse(m[1]);
  };
  const chat = async (botKey, text) => {
    const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 200);
    return res.text();
  };
  try {
    const botKey = "env-m1guard:home-repair";
    const sse1 = await chat(botKey, "帮我查一下日志文件报错的原因");
    const done1 = parseDone(sse1);
    assert.equal(repairRequests.length, 1, "exactly one constrained repair request must be sent");
    const repairReq = repairRequests[0];
    assert.equal(repairReq.stream, false);
    assert.deepEqual(repairReq.tool_choice, {
      type: "function",
      function: { name: "delegate_to_home_thread" },
    });
    assert.equal(repairReq.tools.length, 1);
    assert.equal(repairReq.tools[0].function.name, "delegate_to_home_thread");
    assert.match(repairReq.messages[0].content, /派发纠正器/);
    assert.match(repairReq.messages[1].content, /帮我查一下日志文件报错的原因/);

    assert.equal(
      sendCalls.length,
      1,
      "the repaired call must flow through the normal server-side dispatch",
    );
    assert.equal(sendCalls[0].environmentId, "env-m1guard");
    assert.equal(sendCalls[0].threadId, "home-repair");
    assert.match(sendCalls[0].message, /帮我查一下日志文件报错的原因并定位修复/);

    assert.equal(done1.message.content.includes("刚才尚未触发后台派发"), false);
    const act1 = (done1.message.actions || [])[0];
    assert.ok(act1, "repaired action must be present");
    assert.equal(act1.name, "delegate_to_home_thread");
    assert.equal(act1.status, "dispatched");
    assert.equal(act1.repairedFromUnfulfilledPromise, true);
    assert.match(sse1, /event: action/);

    const persisted = (
      await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}`).then((r) => r.json())
    ).bot;
    const ast = persisted.messages.find(
      (m) => m.role === "assistant" && (m.actions || []).some((a) => a.id === "tc-repair-1"),
    );
    assert.ok(ast, "repaired assistant message must be persisted");
    assert.equal(ast.actions[0].status, "dispatched");
    assert.ok(
      persisted.dispatchedWorkers.some(
        (w) => w.threadId === "home-repair" && w.isHomeThread === true,
      ),
      "home-thread dispatch must register the tracked worker",
    );

    repairMode = "fail";
    const sse2 = await chat(botKey, "帮我改一下代码并跑测试");
    const done2 = parseDone(sse2);
    assert.match(done2.message.content, /⚠️ 提示：刚才尚未触发后台派发，当前没有后台任务在执行/);
    assert.match(done2.message.content, /请再发一句「派后台执行」/);
    assert.match(
      sse2,
      /刚才尚未触发后台派发/,
      "the honest notice must also be streamed to the client",
    );
    assert.equal(
      (done2.message.actions || []).length,
      0,
      "no fake action may be recorded on repair failure",
    );
    let snap = server.metricsTracker.snapshot();
    assert.equal(snap.unfulfilledToolIntentCount, 1);

    const sse3 = await chat(botKey, "你好呀");
    const done3 = parseDone(sse3);
    assert.equal(done3.message.content, "你好，我在呢。");
    assert.equal(done3.message.content.includes("刚才尚未触发后台派发"), false);
    const streamReqs = requests.filter((r) => r.stream === true);
    assert.equal(
      streamReqs[0].tools.length,
      9,
      "action-intent turns keep the full FAST_TOOLS schema",
    );
    const pureChatReq = streamReqs.at(-1);
    assert.equal(
      "tools" in pureChatReq,
      false,
      "pure chat must omit the 9-tool schema (~1,220 tokens saved)",
    );
    assert.equal("tool_choice" in pureChatReq, false);
    snap = server.metricsTracker.snapshot();
    assert.equal(
      snap.unfulfilledToolIntentCount,
      1,
      "pure chat must not count an unfulfilled tool intent",
    );
    assert.ok(snap.dynamicToolSkips >= 1, "pure chat must record a dynamic tool-schema skip");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 chat perf + metrics: SSE batcher merges deltas and flushes control frames, TTFT metrics + abnormalBots exposed on /health and /api/v3/metrics, unread-summary updatedAt, proactive fallback keeps tail", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-perf-"));
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      requests.push(body);
      const hasToolResult = (body.messages || []).some((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (hasToolResult) {
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "已找到" } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: { content: "记录" } }] })}\n\n` +
            "data: [DONE]\n\n",
        );
        return;
      }
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "正在查询记录" } }] })}\n\n`,
      );
      setTimeout(() => {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "tc-hist-1",
                      function: {
                        name: "search_history",
                        arguments: JSON.stringify({ query: "历史" }),
                      },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      }, 5);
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
    const botKey = "env-perf:home-perf";
    const encoded = encodeURIComponent(botKey);
    const chatRes = await fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "帮我搜索一下历史消息里关于发布的内容" }),
    });
    assert.equal(chatRes.status, 200);
    const sse = await chatRes.text();
    assert.match(sse, /event: meta\n/);
    const done = JSON.parse(sse.match(/event: done\ndata: ([^\n]+)/)[1]);
    // Round 1 text ("正在查询记录") + round 2 text ("已找到记录") accumulate in the final reply.
    assert.equal(done.message.content, "正在查询记录已找到记录");
    assert.ok(done.message.content.endsWith("已找到记录"));

    // SSE delta batching: deltas merged; the control frame (`status`) force-flushes pending deltas first.
    const deltaTextIdx = sse.indexOf('"text":"正在查询记录"');
    const statusIdx = sse.indexOf("event: status");
    assert.ok(deltaTextIdx >= 0, "first delta must reach the client");
    assert.ok(
      statusIdx > deltaTextIdx,
      "pending deltas must be flushed BEFORE the status control frame",
    );
    assert.match(
      sse,
      /event: status\ndata: \{"phase":"thinking_tool","toolName":"search_history"\}/,
    );
    assert.ok(
      sse.includes('"text":"已找到记录"'),
      "consecutive deltas must be merged by the batcher",
    );
    assert.ok(
      sse.indexOf("event: done") > sse.indexOf('"text":"已找到记录"'),
      "deltas flush before the terminal frame",
    );

    // Two upstream round trips; round 2 keeps tools attached with tool_choice none.
    assert.equal(requests.length, 2);
    assert.equal(requests[0].tools.length, 9);
    assert.equal(requests[1].tool_choice, "none");

    // Rolling metrics tracker.
    const snap = server.metricsTracker.snapshot();
    const modelStats = snap.models["gpt-6.2-sol"];
    assert.ok(modelStats, "per-model stats must be present");
    assert.equal(typeof modelStats.ttftP50Ms, "number");
    assert.equal(typeof modelStats.ttftP95Ms, "number");
    assert.ok(modelStats.ttftP50Ms >= 0 && modelStats.ttftP95Ms >= modelStats.ttftP50Ms);
    assert.equal(typeof modelStats.totalP50Ms, "number");
    assert.equal(typeof modelStats.totalP95Ms, "number");
    assert.equal(snap.totals.requests, 1);
    assert.ok(snap.upstreamStatusCodes["200"] >= 2, "both upstream round trips must be counted");
    assert.ok(snap.sseBatchFlushes >= 2, "batcher flushes must be counted");
    assert.ok(snap.sseFramesSaved >= 1, "merged delta frame must be counted as saved");
    assert.equal(snap.unfulfilledToolIntentCount, 0);
    assert.equal(snap.dynamicToolSkips, 0);

    // /health exposes the same tracker snapshot + abnormalBots.
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(typeof health.metrics.models["gpt-6.2-sol"].ttftP50Ms, "number");
    assert.equal(typeof health.metrics.models["gpt-6.2-sol"].ttftP95Ms, "number");
    assert.ok(health.metrics.sseBatchFlushes >= 2);
    assert.equal(Array.isArray(health.abnormalBots), true);

    // /api/v3/metrics merges the tracker snapshot + abnormalBots through syncAndPerf.
    const v3Metrics = await fetch(`${base}/api/v3/metrics`).then((r) => r.json());
    const merged = v3Metrics.metrics.metrics;
    assert.ok(merged, "metrics snapshot must be mounted under /api/v3/metrics");
    assert.equal(typeof merged.models["gpt-6.2-sol"].ttftP50Ms, "number");
    assert.equal(typeof merged.models["gpt-6.2-sol"].ttftP95Ms, "number");
    assert.equal(Array.isArray(merged.abnormalBots), true);
    assert.equal(merged.sseBatcher.closed, false);

    // unread-summary carries updatedAt aligned with the frontend type.
    const unread = await fetch(`${base}/api/bots/unread-summary`).then((r) => r.json());
    const mine = unread.bots.find((b) => b.botKey === botKey);
    assert.ok(mine);
    assert.ok(typeof mine.updatedAt === "string" && mine.updatedAt.length > 0);
    assert.equal(
      mine.updatedAt,
      mine.latestMessageAt,
      "updatedAt mirrors the latest visible message timestamp",
    );

    // Proactive fallback report keeps the trailing conclusion (head-tail 1400, proactive LLM disabled).
    const tailReport = await fetch(
      `${base}/api/bots/${encodeURIComponent("env-tail:home-tail")}/proactive-report`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reportId: "rep-tail-1",
          eventKind: "completed",
          worker: {
            threadId: "w-tail",
            environmentId: "env-tail",
            title: "长输出任务",
            runId: "run-tail",
            runStatus: "completed",
            latestAssistantReply: `开头摘要 TAIL-HEAD ${"甲".repeat(1500)} MID_FILLER_MARKER ${"乙".repeat(1500)} 最终结论：72 passed, 0 failed, exit=0`,
          },
        }),
      },
    );
    assert.equal(tailReport.status, 200);
    const tailBody = await tailReport.json();
    assert.ok(tailBody.message, "report message must be persisted");
    assert.ok(
      tailBody.message.content.includes("开头摘要 TAIL-HEAD"),
      "head of worker output must be kept",
    );
    assert.ok(
      tailBody.message.content.includes("最终结论：72 passed, 0 failed, exit=0"),
      "tail conclusion / test-pass numbers must survive proactive truncation",
    );
    assert.equal(
      tailBody.message.content.includes("MID_FILLER_MARKER"),
      false,
      "middle filler must be dropped",
    );

    // Abnormal bots surface on /health: a failed worker and a stalled user message (no body text).
    const failBot = "env-abn:home-abn";
    const failEncoded = encodeURIComponent(failBot);
    await notifyFailedWorker(failEncoded, base, "w-abn-fail", "env-abn");
    const stallBot = "env-stall:home-stall";
    const stallEncoded = encodeURIComponent(stallBot);
    await fetch(`${base}/api/bots/${stallEncoded}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "u-stalled-1",
        role: "user",
        content: "STALLED_SECRET_BODY",
        createdAt: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
      }),
    });
    const health2 = await fetch(`${base}/health`).then((r) => r.json());
    const failedSummary = health2.abnormalBots.find(
      (b) => b.botKey === failBot && b.kind === "worker",
    );
    assert.ok(
      failedSummary,
      `failed worker must be listed in /health abnormalBots: ${JSON.stringify(health2.abnormalBots)}`,
    );
    assert.equal(failedSummary.status, "failed");
    const stalledSummary = health2.abnormalBots.find(
      (b) => b.botKey === stallBot && b.kind === "stalled",
    );
    assert.ok(
      stalledSummary,
      "stalled user message (>10min, no stream) must be listed in /health abnormalBots",
    );
    assert.equal(stalledSummary.userMessageId, "u-stalled-1");
    assert.equal(
      JSON.stringify(health2.abnormalBots).includes("STALLED_SECRET_BODY"),
      false,
      "abnormalBots must not leak message bodies",
    );

    // /api/v3/status consumes options.getAbnormalBots (passed into createV3Runtime) when supported.
    const v3Status = await fetch(`${base}/api/v3/status`).then((r) => r.json());
    assert.ok(Array.isArray(v3Status.abnormalBots), "v3 status must expose abnormalBots");
    assert.ok(v3Status.abnormalBots.some((b) => b && b.botKey === failBot && b.kind === "worker"));
    assert.ok(v3Status.counts.abnormalBots >= 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P0-1 upstream failure/timeout error bubbles, deterministic 400 fast-fail, retryable 400 fallback, reasoning TTFT split", async () => {
  assert.equal(
    classifyUpstream400('{"error":{"code":"model_not_found","message":"model xyz not found"}}'),
    "deterministic",
  );
  assert.equal(
    classifyUpstream400('{"error":{"message":"unknown provider foo"}}'),
    "deterministic",
  );
  assert.equal(
    classifyUpstream400(
      '{"error":{"type":"invalid_request_error","message":"messages must not be empty"}}',
    ),
    "deterministic",
  );
  assert.equal(
    classifyUpstream400(
      '{"error":{"type":"invalid_request_error","message":"unsupported parameter: reasoning_effort"}}',
    ),
    "retryable",
  );
  assert.equal(classifyUpstream400("bad request"), "retryable");
  assert.equal(classifyUpstream400(""), "retryable");
  const detail = formatUpstreamErrorDetail(
    400,
    JSON.stringify({
      error: { code: "model_not_found", message: "model xyz sk-proj-abcdefghijklmnopqrstuvwxyz" },
    }),
  );
  assert.match(detail, /^上游模型返回 400：model_not_found: /);
  assert.equal(detail.includes("sk-proj-"), false, "upstream error detail must be redacted");

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-upstream-"));
  const upstreamCalls = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const users = (body.messages || []).filter(
        (m) => m.role === "user" && typeof m.content === "string",
      );
      const lastUser = users.length ? users[users.length - 1].content : "";
      upstreamCalls.push({ mode: lastUser, body });
      if (lastUser === "DETERMINISTIC_400") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "unknown_provider",
              message: "unknown provider foo sk-proj-abcdefghijklmnopqrstuvwxyz",
            },
          }),
        );
        return;
      }
      if (lastUser === "RETRYABLE_400") {
        if (body.reasoning_effort !== undefined) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message: "invalid_request_error: unsupported parameter reasoning_effort",
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "重试成功" } }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      if (lastUser === "UPSTREAM_503") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service overloaded" } }));
        return;
      }
      // REASONING_STREAM: reasoning delta first, visible content later.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先想一下" } }] })}\n\n`,
      );
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "最终答案" } }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      }, 25);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const broadcastEvents = [];
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    onBroadcast: (event, payload) => broadcastEvents.push({ event, payload }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = async (botKey, text) => {
    const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const sse = await res.text();
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, `chat (${text}) must emit a done frame: ${sse.slice(0, 300)}`);
    return { sse, done: JSON.parse(m[1]) };
  };
  try {
    // 1) Deterministic 400: NO reasoning_effort retry; redacted error bubble persisted/mirrored/broadcast.
    const bot1 = "env-w1up:home-deterministic";
    const r1 = await chat(bot1, "DETERMINISTIC_400");
    const deterministicCalls = upstreamCalls.filter((c) => c.mode === "DETERMINISTIC_400");
    assert.equal(
      deterministicCalls.length,
      2,
      "deterministic 400 is never retried with the same model; CW-04 switches once to an allowed fallback model",
    );
    assert.deepEqual(
      deterministicCalls.map((c) => c.body.model),
      ["gpt-6.2-sol", "claude-sonnet-5-6"],
    );
    assert.equal(r1.done.message.meta?.fallbackFrom, "gpt-6.2-sol");
    assert.equal(r1.done.message.meta?.fallbackTo, "claude-sonnet-5-6");
    assert.match(r1.done.message.content, /^⚠️ 请求失败：上游模型返回 400：.*unknown provider/);
    assert.match(r1.done.message.content, /（请稍后重试或切换其他可用模型）$/);
    assert.equal(
      r1.done.message.content.includes("sk-proj-"),
      false,
      "error bubble must be redacted",
    );
    assert.equal(r1.done.message.meta?.error, true);
    assert.equal(r1.done.message.meta?.upstreamFailed, true);
    assert.equal("timeoutKind" in (r1.done.message.meta || {}), false);
    const state1 = await fetch(`${base}/api/bots/${encodeURIComponent(bot1)}`).then((r) =>
      r.json(),
    );
    const persisted1 = state1.bot.messages.find((m) => m.role === "assistant");
    assert.ok(persisted1, "error bubble must be persisted (survives refresh)");
    assert.match(persisted1.content, /^⚠️ 请求失败：上游模型返回 400/);
    assert.equal(persisted1.meta?.error, true);
    assert.equal(persisted1.meta?.upstreamFailed, true);
    assert.ok(
      broadcastEvents.some(
        (e) =>
          e.event === "bot_updated" &&
          e.payload?.kind === "chat" &&
          e.payload?.botKey === bot1 &&
          e.payload?.message?.meta?.error === true &&
          /⚠️ 请求失败/.test(e.payload?.message?.content || ""),
      ),
      "error bubble must be broadcast via bot_updated kind=chat",
    );
    const v3Delta = server.v3SyncAndPerf.messageStore.getDelta({
      botKey: bot1,
      afterSeq: 0,
      updatedSinceMs: 0,
      limit: 50,
    });
    assert.ok(
      (v3Delta.messages || []).some((m) => m.messageId === persisted1.id),
      "error bubble must be mirrored to the v3 message store",
    );
    const cancelAfterError = await fetch(`${base}/api/bots/${encodeURIComponent(bot1)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(
      cancelAfterError,
      { ok: true, cancelled: false },
      "stream slot must be released after an error turn",
    );

    // 2) Retryable 400 (unsupported parameter): retry without reasoning_effort succeeds.
    const bot2 = "env-w1up:home-retryable";
    const r2 = await chat(bot2, "RETRYABLE_400");
    const retryCalls = upstreamCalls.filter((c) => c.mode === "RETRYABLE_400");
    assert.equal(retryCalls.length, 2, "parameter-unsupported 400 must retry once");
    assert.equal("reasoning_effort" in retryCalls[0].body, true);
    assert.equal(
      "reasoning_effort" in retryCalls[1].body,
      false,
      "retry must drop reasoning_effort",
    );
    assert.equal(r2.done.message.content, "重试成功");
    assert.equal(r2.done.message.meta?.error, undefined);

    // 3) 503 upstream failure: error bubble carries the status + reason.
    const bot3 = "env-w1up:home-503";
    const r3 = await chat(bot3, "UPSTREAM_503");
    assert.equal(
      r3.done.message.content,
      "⚠️ 请求失败：上游模型返回 503：service overloaded（请稍后重试或切换其他可用模型）",
    );
    assert.equal(r3.done.message.meta?.error, true);
    assert.equal(r3.done.message.meta?.upstreamFailed, true);

    // 4) Reasoning stream: firstReasoningMs is split from visible TTFT in the rolling metrics.
    const bot4 = "env-w1up:home-reasoning";
    const r4 = await chat(bot4, "REASONING_STREAM");
    assert.equal(r4.done.message.content, "最终答案");
    assert.equal(typeof r4.done.firstReasoningMs, "number");
    const snap = server.metricsTracker.snapshot();
    const modelStats = snap.models["gpt-6.2-sol"];
    assert.ok(modelStats);
    assert.equal(typeof modelStats.ttftP50Ms, "number");
    assert.equal(typeof modelStats.reasoningTtftP50Ms, "number");
    assert.equal(typeof modelStats.reasoningTtftP95Ms, "number");
    assert.equal(typeof snap.reasoningTtftP50Ms, "number");
    assert.equal(typeof snap.reasoningTtftP95Ms, "number");
    assert.ok(modelStats.reasoningTtftP50Ms >= 0);
    assert.ok(modelStats.ttftP50Ms >= 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P1 chat registers activeStreams before any await (/cancel + concurrent /chat preempt mid-request) and streams SSE keepalive + stream-status renewals", async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-chat-concurrency-"));
  let upstreamHits = 0;
  let holdMs = 0;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      upstreamHits += 1;
      const send = () => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "正常回复" } }] })}\n\ndata: [DONE]\n\n`,
        );
      };
      if (holdMs > 0) setTimeout(send, holdMs);
      else send();
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const broadcastEvents = [];
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    onBroadcast: (event, payload) => broadcastEvents.push({ event, payload }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const openChat = (botKey) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: `/api/bots/${encodeURIComponent(botKey)}/chat`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    const response = new Promise((resolve, reject) => {
      req.on("response", (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, sse: body }));
      });
      req.on("error", reject);
    });
    return { req, response };
  };
  const parseDone = (sse) => {
    const m = sse.match(/event: done\ndata: ([^\n]+)/);
    assert.ok(m, `missing done frame: ${sse.slice(0, 300)}`);
    return JSON.parse(m[1]);
  };
  try {
    const botA = "env-w1cc:home-cancel-early";
    const a = openChat(botA);
    a.req.write('{"text":"'); // partial JSON body, request not ended
    await sleep(50);
    const cancelRes = await fetch(`${base}/api/bots/${encodeURIComponent(botA)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(
      cancelRes,
      { ok: true, cancelled: true },
      "/cancel must see the controller before readBody/loadBot completes",
    );
    a.req.end('慢速到达的问题"}');
    const respA = await a.response;
    assert.equal(respA.status, 200);
    const doneA = parseDone(respA.sse);
    assert.equal(doneA.interrupted, true);
    assert.equal(
      upstreamHits,
      0,
      "a turn cancelled before body completion must never reach the upstream",
    );
    const cancelAgain = await fetch(`${base}/api/bots/${encodeURIComponent(botA)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(
      cancelAgain,
      { ok: true, cancelled: false },
      "stream slot must be released after the cancelled turn",
    );

    const botB = "env-w1cc:home-preempt-early";
    const b1 = openChat(botB);
    b1.req.write('{"text":"'); // partial body, registered in activeStreams
    await sleep(50);
    const b2 = await fetch(`${base}/api/bots/${encodeURIComponent(botB)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "正常第二轮提问" }),
    });
    const body2 = await b2.text();
    assert.equal(b2.status, 200);
    assert.match(body2, /正常回复/);
    assert.equal(upstreamHits, 1);
    b1.req.end('上一轮还没发完的提问"}');
    const respB1 = await b1.response;
    const doneB1 = parseDone(respB1.sse);
    assert.equal(doneB1.interrupted, true);
    assert.equal(doneB1.message.content, "（上一条回复正在等待模型响应时已被你的新消息打断）");
    assert.equal(upstreamHits, 1, "the preempted turn must not reach the upstream");

    holdMs = 140;
    broadcastEvents.length = 0;
    const keepAliveDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-keepalive-"));
    const keepAliveServer = createGatewayServer({
      dataDir: keepAliveDir,
      cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
      apiKey: "test-key",
      enableMemoryReviewer: false,
      chatSseKeepAliveMs: 15,
      chatStreamStatusRenewMs: 35,
      onBroadcast: (event, payload) => broadcastEvents.push({ event, payload }),
    });
    await new Promise((resolve) => keepAliveServer.listen(0, "127.0.0.1", resolve));
    try {
      const kBase = `http://127.0.0.1:${keepAliveServer.address().port}`;
      const botK = "env-w1cc:home-keepalive";
      const res = await fetch(`${kBase}/api/bots/${encodeURIComponent(botK)}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "请深度思考后回答" }),
      });
      const sse = await res.text();
      const doneK = parseDone(sse);
      assert.equal(doneK.message.content, "正常回复");
      const keepAliveCount = (sse.match(/: keepalive\n\n/g) || []).length;
      assert.ok(
        keepAliveCount >= 3,
        `expected SSE keepalive comments during silence, got ${keepAliveCount}`,
      );
      assert.ok(
        sse.indexOf(": keepalive") < sse.indexOf("event: done"),
        "keepalives must arrive before the terminal frame",
      );
      const renewals = broadcastEvents.filter(
        (e) =>
          e.payload?.kind === "stream-status" &&
          e.payload?.streaming === true &&
          e.payload?.botKey === botK,
      );
      assert.ok(
        renewals.length >= 2,
        `expected stream-status renewals during silence, got ${renewals.length}`,
      );
      const doneIdx = broadcastEvents.findIndex(
        (e) =>
          e.payload?.kind === "stream-status" &&
          e.payload?.streaming === false &&
          e.payload?.botKey === botK,
      );
      assert.ok(doneIdx >= 0, "final stream-status streaming=false must be broadcast");
      // Timers must be cleared in `finally`: no stream-status renewals may fire after completion.
      const eventsAfter = broadcastEvents.length;
      await sleep(80);
      assert.equal(
        broadcastEvents.length,
        eventsAfter,
        "no stream-status renewals may fire after the chat finally block",
      );
    } finally {
      await new Promise((resolve) => keepAliveServer.close(resolve));
      await fs.rm(keepAliveDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P1 deltaBatcher is declared outside the try: an exception inside the chat try still flushes pending deltas before the error frame and releases the stream slot", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-batcher-error-"));
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "异常前片段" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  let crashAssistantPersist = true;
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    onBeforeSaveBot: (record) => {
      if (
        crashAssistantPersist &&
        (record.messages || []).some((m) => m.role === "assistant" && m.content === "异常前片段")
      ) {
        throw new Error("simulated assistant persist crash");
      }
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const botKey = "env-w1bat:home-crash";
  try {
    const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "你好，随便聊聊" }),
    });
    const sse = await res.text();
    // Pre-fix the finally block hit `ReferenceError: deltaBatcher is not defined` (block scoped
    // const inside try), so pending deltas were never flushed before the terminal error frame.
    const deltaIdx = sse.indexOf("异常前片段");
    const errorIdx = sse.indexOf("event: error");
    assert.ok(
      deltaIdx >= 0,
      `pending delta must be flushed on the exception path: ${sse.slice(0, 400)}`,
    );
    assert.ok(
      errorIdx > deltaIdx,
      `flushed delta must precede the error frame: ${sse.slice(0, 400)}`,
    );
    assert.match(sse, /event: error\ndata: \{[^\n]*simulated assistant persist crash/);
    assert.ok(
      server.metricsTracker.snapshot().sseBatchFlushes >= 1,
      "the finally close() must flush through the batcher",
    );
    const cancelAfter = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/cancel`, {
      method: "POST",
    }).then((r) => r.json());
    assert.deepEqual(
      cancelAfter,
      { ok: true, cancelled: false },
      "stream slot must be released even when the chat try throws",
    );
    // A subsequent chat succeeds once the crash condition is cleared.
    crashAssistantPersist = false;
    const okRes = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "第二条消息" }),
    });
    const okSse = await okRes.text();
    assert.match(okSse, /event: done\n/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P1 empty-promise repair call reuses the 400 param fallback, never retries deterministic 400, and stays abortable", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-repair-400-"));
  const repairRequests = [];
  const sendCalls = [];
  let repairMode = "retryable";
  let releaseHeldRepair = null;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const forcedToolCall =
        body.stream === false &&
        body.tool_choice &&
        typeof body.tool_choice === "object" &&
        body.tool_choice.function &&
        body.tool_choice.function.name === "delegate_to_home_thread";
      if (forcedToolCall) {
        repairRequests.push(body);
        if (repairMode === "hold") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.flushHeaders?.();
          res.on("close", () => {
            if (!res.writableFinished) repairRequests.push({ aborted: true });
          });
          releaseHeldRepair = () => {
            if (!res.writableEnded)
              res.end(
                JSON.stringify({
                  choices: [{ message: { role: "assistant", content: null, tool_calls: [] } }],
                }),
              );
          };
          return;
        }
        if (repairMode === "deterministic") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "unknown provider foo" } }));
          return;
        }
        // retryable: reject optional sampling params on the first attempt, accept the stripped retry.
        if (
          body.reasoning_effort !== undefined ||
          body.temperature !== undefined ||
          body.max_tokens !== undefined
        ) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message: "invalid_request_error: unsupported parameter reasoning_effort",
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc-repair-w1",
                      type: "function",
                      function: {
                        name: "delegate_to_home_thread",
                        arguments: JSON.stringify({
                          title: "修复派发",
                          instruction: "帮我查日志并定位报错",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "好的，我马上去查日志，稍等。" } }] })}\n\ndata: [DONE]\n\n`,
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    readWorkerThread: async () => ({
      thread: { latestRunId: "run-old", runCount: 1, pendingRequestCount: 0 },
      recentRuns: [{ runId: "run-old", status: "completed" }],
      items: [],
    }),
    sendWorkerThread: async (args) => {
      sendCalls.push(args);
      return { ok: true, runId: "run-repair-w1" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = async (botKey, text) => {
    const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const sse = await res.text();
    return { sse, done: JSON.parse(sse.match(/event: done\ndata: ([^\n]+)/)[1]) };
  };
  try {
    // 1) Retryable repair 400 → retried once without optional params, then dispatched.
    const r1 = await chat("env-w1rep:home-retry", "帮我查一下日志文件报错的原因");
    assert.equal(repairRequests.length, 2, "retryable repair 400 must be retried exactly once");
    const [firstRepair, secondRepair] = repairRequests;
    assert.equal("reasoning_effort" in firstRepair, true);
    assert.equal(
      "reasoning_effort" in secondRepair,
      false,
      "repair retry must drop reasoning_effort",
    );
    assert.equal("temperature" in secondRepair, false);
    assert.equal("max_tokens" in secondRepair, false);
    assert.equal(
      secondRepair.tools[0].function.name,
      "delegate_to_home_thread",
      "repair retry keeps the forced tool contract",
    );
    assert.deepEqual(secondRepair.tool_choice, {
      type: "function",
      function: { name: "delegate_to_home_thread" },
    });
    assert.equal(sendCalls.length, 1, "successful repair must flow into the normal dispatch");
    const act = r1.done.message.actions.find((a) => a.name === "delegate_to_home_thread");
    assert.equal(act.status, "dispatched");
    assert.equal(act.v3WorkerId, "env-w1rep:home-retry:tc-repair-w1");

    // 2) Deterministic repair 400 (unknown provider) → no same-model retry; CW-04 switches once to
    //    the allowed fallback model, which also fails → honest notice, intent counted.
    repairMode = "deterministic";
    repairRequests.length = 0;
    const r2 = await chat("env-w1rep:home-det", "帮我查一下日志文件报错的原因");
    assert.deepEqual(
      repairRequests.map((r) => r.model),
      ["gpt-6.2-sol", "claude-sonnet-5-6"],
      "deterministic repair 400 must not retry the same model; exactly one fallback switch",
    );
    assert.match(r2.done.message.content, /刚才尚未触发后台派发/);
    assert.equal(sendCalls.length, 1, "no dispatch may happen when the repair failed");
    assert.equal(server.metricsTracker.snapshot().unfulfilledToolIntentCount, 1);

    // 3) User /cancel during the repair call aborts the repair request and skips the notice/dispatch.
    repairMode = "hold";
    repairRequests.length = 0;
    const pending = fetch(`${base}/api/bots/${encodeURIComponent("env-w1rep:home-cancel")}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "帮我查一下日志文件报错的原因" }),
    });
    const waitStart = Date.now();
    while (typeof releaseHeldRepair !== "function" && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(typeof releaseHeldRepair, "function", "repair request must be in flight");
    const cancelRes = await fetch(
      `${base}/api/bots/${encodeURIComponent("env-w1rep:home-cancel")}/cancel`,
      { method: "POST" },
    ).then((r) => r.json());
    assert.equal(cancelRes.cancelled, true);
    const r3 = await pending.then(async (res) => {
      const sse = await res.text();
      return { sse, done: JSON.parse(sse.match(/event: done\ndata: ([^\n]+)/)[1]) };
    });
    releaseHeldRepair?.();
    assert.equal(r3.done.interrupted, true, "cancel during repair must mark the turn interrupted");
    assert.equal(
      r3.done.message.content.includes("刚才尚未触发后台派发"),
      false,
      "a cancelled turn must not get the empty-promise notice",
    );
    assert.equal(sendCalls.length, 1, "a cancelled repair must never dispatch");
    assert.ok(
      repairRequests.some((r) => r && r.aborted === true),
      "the in-flight repair request must be aborted by the turn controller",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

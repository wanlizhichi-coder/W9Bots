/**
 * Production v2.7 + v3 Runtime smooth-upgrade smoke tests.
 *
 * Verifies, against the real production `server.mjs`:
 *   1. Legacy v2.7 surface (version 2.7, subagentsEnabled, memoryReviewer, …) is intact
 *      and /health advertises the mounted v3 runtime.
 *   2. T3 Code Electron origins (`t3code://*`, `t3code-dev://*`), loopback origins
 *      (`http://localhost:*`, `http://127.0.0.1:*`) and Tailscale origins (`http://100.*:*`)
 *      pass v3 CORS preflight, regular requests and SSE, with the required headers.
 *   3. Malicious cross-site origins (`https://evil.example`) are still rejected on v3.
 *   4. v3 authority SQLite lands in the injected dataDir and survives a restart of
 *      createGatewayServer({ dataDir }) — rooms, tasks and approvals remain readable.
 *   5. The legacy incremental GET /api/bots/:botKey/messages endpoint serves mirrored
 *      messages with ETag / If-None-Match -> 304.
 *   6. server.close() tears down active v3 SSE streams + SQLite without hanging.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

process.env.W9_DISABLE_PROACTIVE_LLM = "1";
process.env.W9_DISABLE_BACKGROUND_LLM = "1";

const { createGatewayServer } = await import("./server.mjs");

async function startServer(dataDir, extra = {}) {
  const server = createGatewayServer({ dataDir, apiKey: "", enableMemoryReviewer: false, ...extra });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

async function stopServer(server) {
  if (!server.listening) {
    try {
      server.close();
    } catch {
      // ignore
    }
    return;
  }
  await new Promise((resolve) => server.close(resolve));
}

function headerTokens(res, name) {
  return String(res.headers.get(name) || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Minimal mock IncomingMessage for driving createV3Runtime().handleRequest(). */
function mockReq({ method = "GET", url = "/", headers = {}, remoteAddress = "127.0.0.1", body = null } = {}) {
  const req = {
    method,
    url,
    headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), v])),
    socket: { remoteAddress },
  };
  if (body !== null && body !== undefined) {
    const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
    req[Symbol.asyncIterator] = async function* () {
      yield payload;
    };
  }
  return req;
}

/** Minimal mock ServerResponse capturing status/headers/body. */
function mockRes() {
  const state = { status: 0, headers: {}, body: "" };
  return {
    state,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) {
      state.headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return state.headers[String(k).toLowerCase()];
    },
    writeHead(status, headers = {}) {
      state.status = status;
      for (const [k, v] of Object.entries(headers || {})) state.headers[String(k).toLowerCase()] = v;
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        state.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      this.writableEnded = true;
    },
    json() {
      return state.body ? JSON.parse(state.body) : null;
    },
  };
}

async function callRuntime(runtime, reqOptions) {
  const req = mockReq(reqOptions);
  const res = mockRes();
  await runtime.handleRequest(req, res, new URL(reqOptions.url || "/", "http://w9.local"));
  return res;
}

test("v2.7 /health stays intact and advertises mounted v3 runtime", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-health-"));
  const { server, base } = await startServer(dataDir);
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    const h = await res.json();
    assert.equal(h.ok, true);
    assert.equal(h.version, "2.7");
    assert.equal(h.subagentsEnabled, true);
    assert.equal(typeof h.activeSubagentCount, "number");
    assert.equal(typeof h.memoryReviewer, "object");
    assert.equal(typeof h.outboxPending, "number");
    assert.equal(h.v3?.enabled, true);
    assert.equal(h.v3?.authMode, "permissive");

    // Non-v3 legacy route still works unchanged.
    const shared = await fetch(`${base}/api/shared-data`);
    assert.equal(shared.status, 200);
    assert.equal((await shared.json()).ok, true);
  } finally {
    await stopServer(server);
  }
});

test("v3 CORS accepts T3 Code Electron, loopback and Tailscale origins across preflight, REST and SSE", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-cors-"));
  const { server, base } = await startServer(dataDir);
  try {
    const origins = [
      "t3code://app",
      "t3code-dev://app",
      "http://localhost:3773",
      "http://127.0.0.1:3773",
      "http://100.64.0.10:8319",
      "file://",
    ];
    for (const origin of origins) {
      // 1) Preflight for POST /api/v3/rooms
      const pre = await fetch(`${base}/api/v3/rooms`, {
        method: "OPTIONS",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type, authorization, last-event-id, if-none-match",
        },
      });
      assert.equal(pre.status, 204, `preflight status for ${origin}`);
      assert.equal(pre.headers.get("access-control-allow-origin"), origin, `preflight ACAO for ${origin}`);
      const allowMethods = headerTokens(pre, "access-control-allow-methods");
      for (const m of ["get", "post", "patch", "delete", "options"]) {
        assert.ok(allowMethods.includes(m), `allow-methods ${m} for ${origin}: ${allowMethods}`);
      }
      const allowHeaders = headerTokens(pre, "access-control-allow-headers");
      for (const hname of ["content-type", "authorization", "last-event-id", "if-none-match"]) {
        assert.ok(allowHeaders.includes(hname), `allow-headers ${hname} for ${origin}: ${allowHeaders}`);
      }
      assert.ok(headerTokens(pre, "access-control-expose-headers").includes("etag"), `expose ETag for ${origin}`);

      // 2) GET /api/v3/kanban
      const kanban = await fetch(`${base}/api/v3/kanban`, { headers: { Origin: origin } });
      assert.equal(kanban.status, 200, `kanban status for ${origin}`);
      assert.equal(kanban.headers.get("access-control-allow-origin"), origin, `kanban ACAO for ${origin}`);
      assert.ok(headerTokens(kanban, "access-control-expose-headers").includes("etag"), `kanban expose ETag for ${origin}`);
      await kanban.arrayBuffer();

      // 3) GET /api/v3/approvals
      const approvals = await fetch(`${base}/api/v3/approvals`, { headers: { Origin: origin } });
      assert.equal(approvals.status, 200, `approvals status for ${origin}`);
      assert.equal(approvals.headers.get("access-control-allow-origin"), origin, `approvals ACAO for ${origin}`);
      await approvals.arrayBuffer();

      // 4) GET /api/v3/approvals/stream (SSE) — check headers then cancel the body.
      const ac = new AbortController();
      const stream = await fetch(`${base}/api/v3/approvals/stream?sessionKey=smoke-session`, {
        headers: { Origin: origin, Accept: "text/event-stream" },
        signal: ac.signal,
      });
      assert.equal(stream.status, 200, `approvals stream status for ${origin}`);
      assert.match(String(stream.headers.get("content-type")), /text\/event-stream/, `stream content-type for ${origin}`);
      assert.equal(stream.headers.get("access-control-allow-origin"), origin, `stream ACAO for ${origin}`);
      ac.abort();
      try {
        await stream.body?.cancel();
      } catch {
        // abort races are expected
      }
    }

    // No-Origin requests (curl / native clients) still work on v3 as well.
    const noOriginPre = await fetch(`${base}/api/v3/rooms`, {
      method: "OPTIONS",
      headers: { "Access-Control-Request-Method": "POST" },
    });
    assert.equal(noOriginPre.status, 204);
    const noOriginGet = await fetch(`${base}/api/v3/kanban`);
    assert.equal(noOriginGet.status, 200);
    await noOriginGet.arrayBuffer();
  } finally {
    await stopServer(server);
  }
});

test("v3 still rejects malicious cross-site origins with 403 and no CORS grant", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-evil-"));
  const { server, base } = await startServer(dataDir);
  try {
    const evil = "https://evil.example";
    const post = await fetch(`${base}/api/v3/rooms`, {
      method: "POST",
      headers: { Origin: evil, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "should not exist" }),
    });
    assert.equal(post.status, 403);
    assert.equal(post.headers.get("access-control-allow-origin"), null);
    const err = await post.json();
    assert.equal(err.error?.code ?? err.code, "ORIGIN_FORBIDDEN");

    const get = await fetch(`${base}/api/v3/kanban`, { headers: { Origin: evil } });
    assert.equal(get.headers.get("access-control-allow-origin"), null);
    await get.arrayBuffer();

    // Explicit allowedOrigins passed to the runtime keeps merging with safe defaults,
    // and unrelated external origins stay forbidden.
    const { createV3Runtime } = await import("./v3/router.mjs");
    const rt = createV3Runtime({ dbPath: ":memory:", allowedOrigins: ["https://trusted.example"], authMode: "permissive" });
    try {
      const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead() {}, end() {} };
      assert.equal(rt.security.applySecurityHeaders({ method: "POST", headers: { origin: evil } }, res).code, "ORIGIN_FORBIDDEN");
      assert.equal(rt.security.checkOrigin({ method: "POST", headers: { origin: "https://trusted.example" } }).ok, true);
    } finally {
      rt.close();
    }
  } finally {
    await stopServer(server);
  }
});

test("v3 authority SQLite persists rooms, tasks and approvals across createGatewayServer restart", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-persist-"));
  const dbPath = path.join(dataDir, "v3-authority.sqlite");

  const first = await startServer(dataDir);
  let roomId;
  let taskId;
  let approvalId;
  try {
    const roomRes = await fetch(`${first.base}/api/v3/rooms`, {
      method: "POST",
      headers: { Origin: "t3code://app", "Content-Type": "application/json" },
      body: JSON.stringify({ title: "smoke room", leaderMemberId: "leader-1" }),
    });
    assert.equal(roomRes.status, 201);
    const roomBody = await roomRes.json();
    roomId = roomBody.room?.roomId ?? roomBody.roomId;
    assert.ok(roomId);
    assert.equal(roomBody.room?.title ?? roomBody.title, "smoke room");

    const taskRes = await fetch(`${first.base}/api/v3/tasks`, {
      method: "POST",
      headers: { Origin: "t3code://app", "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "task-smoke-1", title: "persisted smoke task", roomId }),
    });
    assert.equal(taskRes.status, 201);
    const taskBody = await taskRes.json();
    taskId = taskBody.task?.taskId ?? taskBody.taskId ?? "task-smoke-1";

    const approvalRes = await fetch(`${first.base}/api/v3/approvals`, {
      method: "POST",
      headers: { Origin: "t3code://app", "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "deploy",
        botKey: "smoke-bot",
        sourceSessionKey: "smoke-session",
        actionPayload: { target: "staging" },
        presentation: { title: "Deploy?" },
        ttlMs: 600_000,
      }),
    });
    assert.equal(approvalRes.status, 201);
    const approvalBody = await approvalRes.json();
    approvalId = approvalBody.approval?.approvalId ?? approvalBody.approvalId;
    assert.ok(approvalId);

    // Incremental message mirror + ETag/304 on the legacy route.
    const postMsg = await fetch(`${first.base}/api/bots/${encodeURIComponent("kckj:smoke")}/messages`, {
      method: "POST",
      headers: { Origin: "t3code://app", "Content-Type": "application/json" },
      body: JSON.stringify({ id: "msg-smoke-1", role: "user", content: "hello v3 mirror" }),
    });
    assert.equal(postMsg.status, 200);
    await postMsg.arrayBuffer();

    const deltaRes = await fetch(`${first.base}/api/bots/${encodeURIComponent("kckj:smoke")}/messages?afterSeq=0`, {
      headers: { Origin: "t3code://app" },
    });
    assert.equal(deltaRes.status, 200);
    assert.equal(deltaRes.headers.get("access-control-allow-origin"), "t3code://app");
    assert.ok(headerTokens(deltaRes, "access-control-expose-headers").includes("etag"));
    const etag = deltaRes.headers.get("etag");
    assert.ok(etag, "ETag header is required");
    const delta = await deltaRes.json();
    const mirrored = delta.messages.find((m) => m.messageId === "msg-smoke-1");
    assert.ok(mirrored && mirrored.content === "hello v3 mirror");
    const knownUpdatedAtMs = delta.messages.reduce((max, m) => Math.max(max, Number(m.updatedAtMs) || 0), 0);

    const notMod = await fetch(
      `${first.base}/api/bots/${encodeURIComponent("kckj:smoke")}/messages?afterSeq=${delta.nextSeq}&sinceUpdatedAtMs=${knownUpdatedAtMs}`,
      {
        headers: { Origin: "t3code://app", "If-None-Match": etag },
      },
    );
    assert.equal(notMod.status, 304);
    assert.equal(await notMod.text(), "");

    // `updatedSinceMs` alias is accepted too.
    const aliasRes = await fetch(
      `${first.base}/api/bots/${encodeURIComponent("kckj:smoke")}/messages?afterSeq=0&updatedSinceMs=0`,
      { headers: { Origin: "t3code://app" } },
    );
    assert.equal(aliasRes.status, 200);
    const aliasBody = await aliasRes.json();
    assert.ok(Array.isArray(aliasBody.messages));
  } finally {
    await stopServer(first.server);
  }

  const stat = await fs.stat(dbPath);
  assert.ok(stat.size > 0, "v3-authority.sqlite must be written to the injected dataDir");

  // Restart against the same dataDir: everything must still be readable.
  const second = await startServer(dataDir);
  try {
    const rooms = await (await fetch(`${second.base}/api/v3/rooms`, { headers: { Origin: "t3code://app" } })).json();
    assert.ok(rooms.rooms.some((r) => r.roomId === roomId), "room must survive restart");

    const kanban = await (await fetch(`${second.base}/api/v3/kanban`, { headers: { Origin: "t3code://app" } })).json();
    const allTasks = JSON.stringify(kanban);
    assert.ok(allTasks.includes(taskId), "task must survive restart");

    const approvals = await (await fetch(`${second.base}/api/v3/approvals`, { headers: { Origin: "t3code://app" } })).json();
    assert.ok(approvals.approvals.some((a) => (a.approvalId ?? a.id) === approvalId), "approval must survive restart");

    // Mirrored incremental messages also persist.
    const delta = await (
      await fetch(`${second.base}/api/bots/${encodeURIComponent("kckj:smoke")}/messages?afterSeq=0`, {
        headers: { Origin: "t3code://app" },
      })
    ).json();
    assert.ok(delta.messages.some((m) => m.messageId === "msg-smoke-1"), "mirrored message must survive restart");
  } finally {
    await stopServer(second.server);
  }
});

test("server.close() tears down an active v3 SSE stream and SQLite without hanging; close is idempotent", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-close-"));
  const { server, base } = await startServer(dataDir);

  const ac = new AbortController();
  const stream = await fetch(`${base}/api/v3/approvals/stream?sessionKey=close-session`, {
    headers: { Origin: "t3code://app", Accept: "text/event-stream" },
    signal: ac.signal,
  });
  assert.equal(stream.status, 200);
  // Leave the SSE connection open on purpose: close() must dispose it.
  const reader = stream.body.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);

  const closed = await Promise.race([
    new Promise((resolve) => server.close(() => resolve("closed"))),
    new Promise((resolve) => setTimeout(() => resolve("timeout"), 3000)),
  ]);
  assert.equal(closed, "closed", "server.close() must not hang on active v3 SSE streams");
  try {
    await reader.cancel();
  } catch {
    // ignore
  }
  ac.abort();

  // Idempotent second close must not throw.
  assert.doesNotThrow(() => server.close());
  assert.equal(server.v3Runtime, server.v3Runtime);
  assert.equal(typeof server.v3SyncAndPerf?.messageStore?.appendMessage, "function");
});

test("POST /api/v3/auth/pair-code rejects anonymous non-loopback callers with 403 PAIR_CODE_FORBIDDEN and allows loopback (P1-5)", async () => {
  // Real loopback HTTP request (127.0.0.1) still mints pairing codes with 201.
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-paircode-"));
  const { server, base } = await startServer(dataDir);
  try {
    const loopback = await fetch(`${base}/api/v3/auth/pair-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "operator-ui", label: "smoke-loopback", allowedBots: ["*"] }),
    });
    assert.equal(loopback.status, 201);
    const minted = await loopback.json();
    assert.equal(typeof minted.code, "string");
    assert.ok(minted.code.length >= 16);
    assert.equal(minted.role, "operator-ui");
  } finally {
    await stopServer(server);
  }

  // Non-loopback callers (e.g. Tailscale 100.x) are exercised via the runtime directly.
  const { createV3Runtime } = await import("./v3/router.mjs");
  const rt = createV3Runtime({ dbPath: ":memory:", authMode: "permissive" });
  try {
    const remoteIp = "100.101.102.103";

    // 1) Anonymous remote request in permissive authMode → 403.
    const anonRemote = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json" },
      body: { role: "operator-ui" },
    });
    assert.equal(anonRemote.state.status, 403);
    assert.deepEqual(anonRemote.json(), {
      error: "pair-code issuance requires loopback or authenticated operator",
      code: "PAIR_CODE_FORBIDDEN",
    });

    // 2) Spoofed forwarding headers must NOT trick the loopback check.
    const spoofed = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "127.0.0.1",
        "x-real-ip": "127.0.0.1",
      },
      body: { role: "operator-ui" },
    });
    assert.equal(spoofed.state.status, 403);
    assert.equal(spoofed.json().code, "PAIR_CODE_FORBIDDEN");

    // 3) All loopback spellings are accepted.
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const local = await callRuntime(rt, {
        method: "POST",
        url: "/api/v3/auth/pair-code",
        remoteAddress: address,
        headers: { "content-type": "application/json" },
        body: { role: "operator-ui", label: `local-${address}` },
      });
      assert.equal(local.state.status, 201, `loopback ${address} must be allowed`);
      assert.equal(typeof local.json().code, "string");
    }

    // 4) Authenticated operator-ui from a remote IP is allowed.
    const mintedRes = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "application/json" },
      body: { role: "operator-ui", label: "remote-op", allowedBots: ["*"] },
    });
    assert.equal(mintedRes.state.status, 201);
    const { code: pairingCode } = mintedRes.json();
    const paired = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json" },
      body: { code: pairingCode },
    });
    assert.equal(paired.state.status, 200);
    const { token } = paired.json();
    assert.equal(typeof token, "string");
    const authedRemote = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: { role: "operator-ui", label: "minted-by-remote-operator" },
    });
    assert.equal(authedRemote.state.status, 201);
    assert.equal(typeof authedRemote.json().code, "string");

    // 5) Authenticated non-operator roles (env-worker) are still refused remotely.
    const workerCodeRes = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "application/json" },
      body: { role: "env-worker", allowedBots: ["kckj:*"] },
    });
    assert.equal(workerCodeRes.state.status, 201);
    const workerPaired = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json" },
      body: { code: workerCodeRes.json().code },
    });
    assert.equal(workerPaired.state.status, 200);
    const workerRemote = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json", authorization: `Bearer ${workerPaired.json().token}` },
      body: { role: "operator-ui" },
    });
    assert.equal(workerRemote.state.status, 403);
    assert.ok(
      ["FORBIDDEN", "PAIR_CODE_FORBIDDEN"].includes(workerRemote.json().code),
      `unexpected rejection code: ${workerRemote.json().code}`,
    );
  } finally {
    rt.close();
  }
});

test("frozen task unfreeze loop: POST /api/v3/approvals → kanban pendingApprovalId → decide → allowedApprovalId → unfreeze (P1-6)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-unfreeze-"));
  const dbPath = path.join(dataDir, "v3-authority.sqlite");
  const { server, base } = await startServer(dataDir);
  const headers = { "Content-Type": "application/json" };
  const findTask = (kanban, taskId) => {
    for (const [column, tasks] of Object.entries(kanban)) {
      if (!Array.isArray(tasks)) continue;
      const task = tasks.find((t) => (t.task_id ?? t.taskId) === taskId);
      if (task) return { column, task };
    }
    return null;
  };
  try {
    const taskId = "task-freeze-smoke-1";
    const createRes = await fetch(`${base}/api/v3/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskId, title: "frozen smoke task" }),
    });
    assert.equal(createRes.status, 201);

    // Freeze the task (mirrors the third unanswered attention stall).
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      const updated = db
        .prepare("UPDATE v3_tasks SET decision_status = 'frozen', stall_count = 3 WHERE task_id = ?")
        .run(taskId);
      assert.equal(Number(updated.changes), 1);
    } finally {
      db.close();
    }

    // Frozen tasks land in the archive column; no approval exists yet.
    const kanbanBefore = await (await fetch(`${base}/api/v3/kanban`)).json();
    const beforeEntry = findTask(kanbanBefore, taskId);
    assert.ok(beforeEntry, "frozen task must appear on the board");
    assert.equal(beforeEntry.column, "archive");
    assert.equal(beforeEntry.task.decision_status, "frozen");
    assert.equal(beforeEntry.task.title, "frozen smoke task");
    assert.equal(beforeEntry.task.pendingApprovalId, null);
    assert.equal(beforeEntry.task.allowedApprovalId, null);

    // 1) Request unfreeze via the real approvals route, passing taskId.
    const approvalRes = await fetch(`${base}/api/v3/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "task.unfreeze",
        botKey: "smoke-bot",
        sourceSessionKey: "smoke-session",
        taskId,
        actionPayload: { taskId },
        presentation: { title: "解冻任务？" },
        ttlMs: 600_000,
      }),
    });
    assert.equal(approvalRes.status, 201);
    const approvalBody = await approvalRes.json();
    const approvalId = approvalBody.approval?.approvalId ?? approvalBody.approvalId;
    assert.ok(approvalId, "approvalId is required");
    assert.equal(approvalBody.approval?.taskId ?? approvalBody.taskId, taskId);

    // 2) Board now exposes pendingApprovalId (both kanban routes).
    for (const boardPath of ["/api/v3/kanban", "/api/v3/board/kanban"]) {
      const kanbanPending = await (await fetch(`${base}${boardPath}`)).json();
      const pendingEntry = findTask(kanbanPending, taskId);
      assert.ok(pendingEntry, `task must appear on ${boardPath}`);
      assert.equal(pendingEntry.task.pendingApprovalId, approvalId, `${boardPath} pendingApprovalId`);
      assert.equal(pendingEntry.task.allowedApprovalId, null, `${boardPath} allowedApprovalId before decide`);
      // Existing fields remain intact.
      assert.equal(pendingEntry.task.decision_status, "frozen");
      assert.equal(pendingEntry.task.title, "frozen smoke task");
    }

    // 3) Approve the request.
    const decideRes = await fetch(`${base}/api/v3/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "allow-once", resolvedBy: "operator-local", resolvedRole: "operator-ui" }),
    });
    assert.equal(decideRes.status, 200);
    const decideBody = await decideRes.json();
    assert.equal(decideBody.outcome, "resolved");
    assert.equal(decideBody.approval.status, "allowed");

    // 4) Board now exposes allowedApprovalId and clears pendingApprovalId.
    const kanbanAllowed = await (await fetch(`${base}/api/v3/kanban`)).json();
    const allowedEntry = findTask(kanbanAllowed, taskId);
    assert.ok(allowedEntry);
    assert.equal(allowedEntry.task.pendingApprovalId, null);
    assert.equal(allowedEntry.task.allowedApprovalId, approvalId);
    assert.equal(allowedEntry.task.decision_status, "frozen");

    // 5) Unfreeze with the real approvalId succeeds and the task leaves archive.
    const unfreezeRes = await fetch(`${base}/api/v3/tasks/${encodeURIComponent(taskId)}/unfreeze`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        approvalId: allowedEntry.task.allowedApprovalId,
        humanActor: { id: "operator-local", role: "operator-ui" },
      }),
    });
    assert.equal(unfreezeRes.status, 200);
    const unfreezeBody = await unfreezeRes.json();
    const unfrozenTask = unfreezeBody.task ?? unfreezeBody;
    assert.equal(unfrozenTask.decision_status, "open");

    const kanbanAfter = await (await fetch(`${base}/api/v3/kanban`)).json();
    const afterEntry = findTask(kanbanAfter, taskId);
    assert.ok(afterEntry, "unfrozen task must still appear on the board");
    assert.notEqual(afterEntry.column, "archive");
    assert.equal(afterEntry.task.decision_status, "open");
    assert.equal(afterEntry.task.pendingApprovalId, null);
    assert.equal(afterEntry.task.allowedApprovalId, null, "consumed approval must be cleared from the board");
  } finally {
    await stopServer(server);
  }
});

test("unfreeze approval gate: missing/expired/cross-task/consumed approvals are rejected and reuse is blocked (P1-3)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-unfreeze-gate-"));
  const dbPath = path.join(dataDir, "v3-authority.sqlite");
  const { server, base } = await startServer(dataDir);
  const headers = { "Content-Type": "application/json" };
  const findTask = (kanban, taskId) => {
    for (const tasks of Object.values(kanban)) {
      if (!Array.isArray(tasks)) continue;
      const task = tasks.find((t) => (t.task_id ?? t.taskId) === taskId);
      if (task) return task;
    }
    return null;
  };
  const createFrozenTask = async (taskId) => {
    const res = await fetch(`${base}/api/v3/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskId, title: taskId }),
    });
    assert.equal(res.status, 201);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("UPDATE v3_tasks SET decision_status = 'frozen', stall_count = 3 WHERE task_id = ?").run(taskId);
    } finally {
      db.close();
    }
  };
  const createApproval = async (taskId, ttlMs = 600_000) => {
    const res = await fetch(`${base}/api/v3/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "task.unfreeze",
        botKey: "smoke-bot",
        sourceSessionKey: "smoke-session",
        taskId,
        actionPayload: { taskId },
        presentation: { title: "解冻？" },
        ttlMs,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    return body.approval?.approvalId ?? body.approvalId;
  };
  const decide = async (approvalId, decision = "allow-once") => {
    const res = await fetch(`${base}/api/v3/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision, resolvedBy: "operator-local", resolvedRole: "operator-ui" }),
    });
    assert.equal(res.status, 200, `decide ${approvalId}`);
  };
  const unfreeze = (taskId, approvalId, humanActor = { id: "operator-local", role: "operator-ui" }) =>
    fetch(`${base}/api/v3/tasks/${encodeURIComponent(taskId)}/unfreeze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approvalId, humanActor }),
    });

  try {
    // 1) Non-existent approvalId must be rejected (never unfreeze).
    await createFrozenTask("task-gate-missing");
    const bogus = await unfreeze("task-gate-missing", "apr_does_not_exist_anywhere");
    assert.equal(bogus.status, 404);
    assert.equal((await bogus.json()).code, "APPROVAL_NOT_FOUND");
    assert.equal(findTask(await (await fetch(`${base}/api/v3/kanban`)).json(), "task-gate-missing").decision_status, "frozen");

    // 2) Expired approval → 409 APPROVAL_EXPIRED, task stays frozen.
    await createFrozenTask("task-gate-expired");
    const expiredApproval = await createApproval("task-gate-expired", 60_000);
    await decide(expiredApproval);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("UPDATE approvals SET expires_at_ms = ? WHERE approval_id = ?").run(Date.now() - 5_000, expiredApproval);
    } finally {
      db.close();
    }
    const expiredRes = await unfreeze("task-gate-expired", expiredApproval);
    assert.equal(expiredRes.status, 409);
    assert.equal((await expiredRes.json()).code, "APPROVAL_EXPIRED");
    assert.equal(findTask(await (await fetch(`${base}/api/v3/kanban`)).json(), "task-gate-expired").decision_status, "frozen");

    // 3) Cross-task approval → 403 APPROVAL_TASK_MISMATCH; does not consume.
    await createFrozenTask("task-gate-a");
    await createFrozenTask("task-gate-b");
    const approvalA = await createApproval("task-gate-a");
    await decide(approvalA);
    const mismatch = await unfreeze("task-gate-b", approvalA);
    assert.equal(mismatch.status, 403);
    assert.equal((await mismatch.json()).code, "APPROVAL_TASK_MISMATCH");
    const kanbanMismatch = await (await fetch(`${base}/api/v3/kanban`)).json();
    assert.equal(findTask(kanbanMismatch, "task-gate-a").allowedApprovalId, approvalA);
    assert.equal(findTask(kanbanMismatch, "task-gate-b").allowedApprovalId, null);
    assert.equal(findTask(kanbanMismatch, "task-gate-b").decision_status, "frozen");

    // 4) Correct task → 200; board clears allowedApprovalId; second use → 409.
    const ok = await unfreeze("task-gate-a", approvalA);
    assert.equal(ok.status, 200, await ok.text());
    const kanbanAfter = await (await fetch(`${base}/api/v3/kanban`)).json();
    const taskA = findTask(kanbanAfter, "task-gate-a");
    assert.equal(taskA.decision_status, "open");
    assert.equal(taskA.pendingApprovalId, null);
    assert.equal(taskA.allowedApprovalId, null, "consumed approval must be cleared from the board");

    const reuse = await unfreeze("task-gate-a", approvalA);
    assert.equal(reuse.status, 409);
    assert.equal((await reuse.json()).code, "APPROVAL_ALREADY_CONSUMED");

    // 5) Consumed approval must also not be reusable on another frozen task.
    const crossReuse = await unfreeze("task-gate-b", approvalA);
    assert.ok([403, 409].includes(crossReuse.status), `unexpected ${crossReuse.status}`);
    assert.ok(["APPROVAL_TASK_MISMATCH", "APPROVAL_ALREADY_CONSUMED"].includes((await crossReuse.json()).code));
  } finally {
    await stopServer(server);
  }
});

test("restricted operator-ui pairing code cannot mint wildcard pair-code (P1-5)", async () => {
  const { createV3Runtime } = await import("./v3/router.mjs");
  const rt = createV3Runtime({ dbPath: ":memory:", authMode: "permissive" });
  const remoteIp = "100.101.102.104";
  try {
    const minted = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: "127.0.0.1",
      headers: { "content-type": "application/json" },
      body: { role: "operator-ui", label: "restricted-smoke", allowedBots: ["kckj:*"] },
    });
    assert.equal(minted.state.status, 201);
    const paired = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair",
      remoteAddress: remoteIp,
      headers: { "content-type": "application/json" },
      body: { code: minted.json().code },
    });
    assert.equal(paired.state.status, 200);
    assert.deepEqual(paired.json().allowedBots, ["kckj:*"]);
    const authHeaders = { "content-type": "application/json", authorization: `Bearer ${paired.json().token}` };

    const wildcard = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["*"] },
    });
    assert.equal(wildcard.state.status, 403);
    assert.equal(wildcard.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    const outOfScope = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["other:*"] },
    });
    assert.equal(outOfScope.state.status, 403);
    assert.equal(outOfScope.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    const machine = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "env-worker", allowedBots: ["kckj:*"] },
    });
    assert.equal(machine.state.status, 403);
    assert.equal(machine.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    const scoped = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["kckj:sub"] },
    });
    assert.equal(scoped.state.status, 201);
    assert.deepEqual(scoped.json().allowedBots, ["kckj:sub"]);
  } finally {
    rt.close();
  }
});

test("group room routes return 400 INVALID_INPUT for malformed fields and 404 ROOM_NOT_FOUND for missing rooms (P2-6)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-rooms-"));
  const { server, base } = await startServer(dataDir);
  const headers = { Origin: "t3code://app", "Content-Type": "application/json" };
  try {
    const roomRes = await fetch(`${base}/api/v3/rooms`, {
      method: "POST",
      headers,
      body: JSON.stringify({ roomId: "room-smoke-validate", title: "validate" }),
    });
    assert.equal(roomRes.status, 201);

    const badMember = await fetch(`${base}/api/v3/rooms/room-smoke-validate/members`, {
      method: "POST",
      headers,
      body: JSON.stringify({ memberId: { not: "a string" }, threadId: "t1", botId: "b1" }),
    });
    assert.equal(badMember.status, 400);
    assert.equal((await badMember.json()).code, "INVALID_INPUT");

    const badHop = await fetch(`${base}/api/v3/rooms/room-smoke-validate/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ senderType: "human", content: "hi", hopCount: -3 }),
    });
    assert.equal(badHop.status, 400);
    assert.equal((await badHop.json()).code, "INVALID_INPUT");

    const badSender = await fetch(`${base}/api/v3/rooms/room-smoke-validate/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ senderType: "robot", content: "hi" }),
    });
    assert.equal(badSender.status, 400);
    assert.equal((await badSender.json()).code, "INVALID_INPUT");

    const missingRoomMember = await fetch(`${base}/api/v3/rooms/no-such-room/members`, {
      method: "POST",
      headers,
      body: JSON.stringify({ memberId: "m1", threadId: "t1", botId: "b1" }),
    });
    assert.equal(missingRoomMember.status, 404);
    assert.equal((await missingRoomMember.json()).code, "ROOM_NOT_FOUND");

    const missingRoomMessage = await fetch(`${base}/api/v3/rooms/no-such-room/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ senderType: "human", content: "hi" }),
    });
    assert.equal(missingRoomMessage.status, 404);
    assert.equal((await missingRoomMessage.json()).code, "ROOM_NOT_FOUND");
  } finally {
    await stopServer(server);
  }
});

test("getDelta reports trimmedBeforeSeq and gapDetected after retention trims old rows (P2-5)", async () => {
  const { createIncrementalMessageStore } = await import("./v3/syncAndPerf.mjs");
  const { createV3Runtime } = await import("./v3/router.mjs");
  let messageStore = null;
  const rt = createV3Runtime({
    dbPath: ":memory:",
    authMode: "permissive",
    syncAndPerf: (runtime) => {
      messageStore = createIncrementalMessageStore({
        store: runtime.store,
        maxMessagesPerBot: 3,
      });
      return { messageStore };
    },
  });
  try {
    for (let i = 1; i <= 5; i++) {
      messageStore.appendMessage({ botKey: "smoke-trim", messageId: `m${i}`, content: `c${i}` });
    }
    const gapped = await callRuntime(rt, {
      method: "GET",
      url: "/api/v3/bots/smoke-trim/messages/delta?afterSeq=1&limit=9999",
    });
    assert.equal(gapped.state.status, 200);
    const payload = gapped.json();
    assert.equal(payload.trimmedBeforeSeq, 3);
    assert.equal(payload.gapDetected, true);
    assert.deepEqual(payload.messages.map((m) => m.seq), [3, 4, 5]);

    const contiguous = await callRuntime(rt, {
      method: "GET",
      url: "/api/v3/bots/smoke-trim/messages/delta?afterSeq=2",
    });
    assert.equal(contiguous.json().trimmedBeforeSeq, 3);
    assert.equal(contiguous.json().gapDetected, false);
  } finally {
    rt.close();
  }
});

test("W9_ALLOWED_ORIGINS='*' allows legal origins identically on legacy and v3 without credentials (P2-1)", async () => {
  const partner = "https://partner.example";
  const wildDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-origin-wild-"));
  const wild = await startServer(wildDir, { allowedOrigins: ["*"] });
  try {
    // Legacy write route with a foreign Origin is accepted when "*" is configured.
    const legacyPost = await fetch(`${wild.base}/api/bots/${encodeURIComponent("kckj:origin")}/messages`, {
      method: "POST",
      headers: { Origin: partner, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "origin-legacy-1", role: "user", content: "hi" }),
    });
    assert.ok([200, 201].includes(legacyPost.status), `legacy POST status ${legacyPost.status}`);
    assert.equal(legacyPost.headers.get("access-control-allow-origin"), partner);
    assert.equal(legacyPost.headers.get("access-control-allow-credentials"), null);
    await legacyPost.arrayBuffer();

    // v3 write route accepts the same Origin and echoes it (no credentials under "*").
    const v3Post = await fetch(`${wild.base}/api/v3/tasks`, {
      method: "POST",
      headers: { Origin: partner, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "task-origin-wildcard", title: "wildcard origin" }),
    });
    assert.equal(v3Post.status, 201, await v3Post.text());
    assert.equal(v3Post.headers.get("access-control-allow-origin"), partner);
    assert.equal(v3Post.headers.get("access-control-allow-credentials"), null);

    // Opaque "null" Origin is never accepted by v3, even under "*".
    const nullOrigin = await fetch(`${wild.base}/api/v3/tasks`, {
      method: "POST",
      headers: { Origin: "null", "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "task-origin-null", title: "null origin" }),
    });
    assert.equal(nullOrigin.status, 403);
    assert.equal((await nullOrigin.json()).code, "ORIGIN_FORBIDDEN");
  } finally {
    await stopServer(wild.server);
  }

  // Default configuration (no "*"): both legacy and v3 still reject foreign writes.
  const strictDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-origin-strict-"));
  const strict = await startServer(strictDir);
  try {
    const legacyDenied = await fetch(`${strict.base}/api/bots/${encodeURIComponent("kckj:origin")}/messages`, {
      method: "POST",
      headers: { Origin: partner, "Content-Type": "application/json" },
      body: JSON.stringify({ id: "origin-legacy-2", role: "user", content: "hi" }),
    });
    assert.equal(legacyDenied.status, 403);
    assert.equal(legacyDenied.headers.get("access-control-allow-origin"), null);
    await legacyDenied.arrayBuffer();

    const v3Denied = await fetch(`${strict.base}/api/v3/tasks`, {
      method: "POST",
      headers: { Origin: partner, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "task-origin-strict", title: "strict origin" }),
    });
    assert.equal(v3Denied.status, 403);
    assert.equal(v3Denied.headers.get("access-control-allow-origin"), null);
    assert.equal((await v3Denied.json()).code, "ORIGIN_FORBIDDEN");
  } finally {
    await stopServer(strict.server);
  }
});

test("unfreeze rejects an allowed approval of a different kind and keeps it off the board (P2-4)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-prod-unfreeze-kind-"));
  const dbPath = path.join(dataDir, "v3-authority.sqlite");
  const { server, base } = await startServer(dataDir);
  const headers = { "Content-Type": "application/json" };
  const findTask = (kanban, taskId) => {
    for (const tasks of Object.values(kanban)) {
      if (!Array.isArray(tasks)) continue;
      const task = tasks.find((t) => (t.task_id ?? t.taskId) === taskId);
      if (task) return task;
    }
    return null;
  };
  try {
    const taskId = "task-unfreeze-kind-1";
    const created = await fetch(`${base}/api/v3/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskId, title: "kind gate" }),
    });
    assert.equal(created.status, 201);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("UPDATE v3_tasks SET decision_status = 'frozen', stall_count = 3 WHERE task_id = ?").run(taskId);
    } finally {
      db.close();
    }

    // An approval for the same task but with an unrelated kind.
    const approvalRes = await fetch(`${base}/api/v3/approvals`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "some.other.kind",
        botKey: "smoke-bot",
        sourceSessionKey: "smoke-session",
        taskId,
        actionPayload: { taskId },
        presentation: { title: "other kind" },
        ttlMs: 600_000,
      }),
    });
    assert.equal(approvalRes.status, 201);
    const approvalBody = await approvalRes.json();
    const approvalId = approvalBody.approval?.approvalId ?? approvalBody.approvalId;
    assert.ok(approvalId);

    const decideRes = await fetch(`${base}/api/v3/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "allow-once", resolvedBy: "operator-local", resolvedRole: "operator-ui" }),
    });
    assert.equal(decideRes.status, 200);

    // Wrong-kind approval must not be advertised on the board.
    const kanban = await (await fetch(`${base}/api/v3/kanban`)).json();
    const entry = findTask(kanban, taskId);
    assert.ok(entry);
    assert.equal(entry.allowedApprovalId, null);
    assert.equal(entry.pendingApprovalId, null);
    assert.equal(entry.decision_status, "frozen");

    // Unfreeze with the wrong-kind approval is refused and does not consume it.
    const unfreezeRes = await fetch(`${base}/api/v3/tasks/${encodeURIComponent(taskId)}/unfreeze`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approvalId, humanActor: { id: "operator-local", role: "operator-ui" } }),
    });
    assert.equal(unfreezeRes.status, 403);
    assert.equal((await unfreezeRes.json()).code, "APPROVAL_KIND_MISMATCH");
    const afterKanban = await (await fetch(`${base}/api/v3/kanban`)).json();
    assert.equal(findTask(afterKanban, taskId).decision_status, "frozen");
  } finally {
    await stopServer(server);
  }
});

test("K3 smoke: room members auto-register on the real gateway, status exposes wiringStatus, and bot messages clear via DELETE", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-k3-smoke-"));
  const { server, base } = await startServer(dataDir);
  try {
    // 1) Honest wiring status alongside legacy boolean subsystems.
    const statusRes = await fetch(`${base}/api/v3/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.subsystems.groupRooms, true);
    assert.equal(typeof status.wiringStatus, "object");
    assert.ok(["active", "unwired"].includes(status.wiringStatus.groupRoomExecutor));
    assert.ok(["active", "disabled"].includes(status.wiringStatus.backgroundLoops));
    assert.equal(status.wiringStatus.a2aExecutor, "protocol_only");
    assert.equal(status.wiringStatus.multiImDispatcher, "protocol_only");
    assert.equal(status.wiringStatus.deliveryLedger, "legacy_outbox_active");
    assert.equal(status.wiringStatus.lineageAndCheckpointer, "protocol_only");

    // 2) Adding a room member whose botId is not yet in v3_bots auto-registers it.
    const roomRes = await fetch(`${base}/api/v3/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ roomId: "smoke-k3-room", title: "K3 Smoke" }),
    });
    assert.equal(roomRes.status, 201);
    const memberRes = await fetch(`${base}/api/v3/rooms/smoke-k3-room/members`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        memberId: "m-smoke-captain",
        threadId: "t-smoke",
        botId: "bot:smoke-captain",
        displayName: "Captain",
        handle: "captain",
        roleSnapshot: "captain",
      }),
    });
    assert.equal(memberRes.status, 201);
    const memberJson = await memberRes.json();
    assert.equal(memberJson.botRegistered, true);
    const bots = await (await fetch(`${base}/api/v3/bots`)).json();
    assert.ok(
      bots.bots.some((b) => b.botId === "bot:smoke-captain" && b.name === "Captain" && b.status === "ready"),
      `auto-registered bot missing: ${JSON.stringify(bots)}`,
    );

    // 3) @Bot mention now enqueues a real wakeup (previously dropped when v3_bots was empty).
    const msgRes = await fetch(`${base}/api/v3/rooms/smoke-k3-room/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ senderType: "human", senderName: "Alice", content: "@Captain status?" }),
    });
    assert.equal(msgRes.status, 201);
    const msgJson = await msgRes.json();
    assert.equal(msgJson.wakeupsQueued.length, 1);
    assert.equal(msgJson.wakeupsQueued[0].botId, "bot:smoke-captain");
    assert.equal(msgJson.wakeupsQueued[0].decision, "proceed");
    assert.equal(typeof msgJson.executorActive, "boolean");

    // 4) DELETE clears the bot's incremental-sync messages and resets the delta cursor.
    const cleared = await fetch(`${base}/api/v3/bots/bot%3Asmoke-captain/messages`, { method: "DELETE" });
    assert.equal(cleared.status, 200);
    const clearedJson = await cleared.json();
    assert.equal(clearedJson.ok, true);
    assert.equal(typeof clearedJson.deleted, "number");
    const delta = await fetch(`${base}/api/v3/bots/bot%3Asmoke-captain/messages/delta`);
    assert.equal(delta.status, 200);
    assert.equal((await delta.json()).latestSeq, 0);
  } finally {
    await stopServer(server);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("K3 smoke: production-style runtime with executeRoomWakeup + executeMemoryDream closes the loop end-to-end", async () => {
  const { createIncrementalMessageStore } = await import("./v3/syncAndPerf.mjs");
  const { createV3Runtime } = await import("./v3/router.mjs");
  let messageStore = null;
  const executed = [];
  const rt = createV3Runtime({
    dbPath: ":memory:",
    authMode: "permissive",
    syncAndPerf: (runtime) => {
      messageStore = createIncrementalMessageStore({ store: runtime.store });
      return { messageStore };
    },
    executeRoomWakeup: async ({ botId, message, contextText }) => {
      executed.push({ botId, content: message?.content ?? "", contextText });
      return { replyText: "ack from bot:smoke-k3", usage: { costUsd: 0.01, inputTokens: 4, outputTokens: 2 } };
    },
    executeMemoryDream: async ({ messages }) => ({
      plan: {
        adds: [
          {
            subject: "user",
            predicate: "plan",
            value: "launch-v3",
            factText: `用户计划上线 v3 (${messages.length} 条消息)`,
          },
        ],
      },
    }),
  });
  try {
    assert.equal((await callRuntime(rt, { method: "POST", url: "/api/v3/rooms", body: { roomId: "smoke-k3", maxAgentHops: 4 } })).state.status, 201);
    assert.equal(
      (await callRuntime(rt, {
        method: "POST",
        url: "/api/v3/rooms/smoke-k3/members",
        body: { memberId: "m-smoke", threadId: "t-smoke", botId: "bot:smoke-k3", displayName: "Smoke", handle: "smoke" },
      })).state.status,
      201,
    );
    const posted = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/rooms/smoke-k3/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Smoke ping" },
    });
    assert.equal(posted.state.status, 201, posted.state.body);
    assert.equal(posted.json().executorActive, true);
    assert.equal(posted.json().wakeupsQueued[0].decision, "proceed");
    await rt.whenIdle();

    assert.equal(executed.length, 1);
    assert.equal(executed[0].botId, "bot:smoke-k3");
    assert.match(executed[0].contextText, /Alice: @Smoke ping/);
    const msgs = (await callRuntime(rt, { method: "GET", url: "/api/v3/rooms/smoke-k3/messages" })).json().messages;
    const agentReply = msgs.find((m) => m.senderType === "agent");
    assert.ok(agentReply, "bot reply must be posted back to the room");
    assert.equal(agentReply.content, "ack from bot:smoke-k3");
    assert.equal(agentReply.senderName, "Smoke");
    assert.equal(agentReply.hopCount, 1);

    const status = (await callRuntime(rt, { method: "GET", url: "/api/v3/status" })).json();
    assert.equal(status.wiringStatus.groupRoomExecutor, "active");
    assert.equal(status.wiringStatus.memoryDreamLlm, "active");
    assert.equal(status.wiringStatus.backgroundLoops, "disabled");

    // Dream reads recent v3_bot_messages and lands the LLM plan.
    messageStore.appendMessage({ botKey: "bot:smoke-k3", messageId: "sm1", role: "user", content: "we launch v3" });
    const dream = await callRuntime(rt, { method: "POST", url: "/api/v3/memory/dream", body: { botKey: "bot:smoke-k3" } });
    assert.equal(dream.state.status, 200, dream.state.body);
    assert.notEqual(dream.json().skipped, true);
    assert.equal(dream.json().factsAdded, 1);
    const facts = (await callRuntime(rt, { method: "GET", url: "/api/v3/memory/active?namespace=private%3Abot%3Asmoke-k3" })).json().facts;
    assert.equal(facts.length, 1);
    assert.match(facts[0].factText, /1 条消息/);

    // Clear + delta empty afterwards.
    const cleared = await callRuntime(rt, { method: "DELETE", url: "/api/v3/bots/bot%3Asmoke-k3/messages" });
    assert.equal(cleared.state.status, 200, cleared.state.body);
    assert.equal(cleared.json().deleted, 1);
    const delta = await callRuntime(rt, { method: "GET", url: "/api/v3/bots/bot%3Asmoke-k3/messages/delta" });
    assert.equal(delta.json().latestSeq, 0);
    assert.deepEqual(delta.json().messages, []);
  } finally {
    rt.close();
  }
});

// ---------------------------------------------------------------------------
// Wave 2 / Slice M2 smoke — rooms/tasks CRUD, dream retracts/proposals, roster+usage
// ---------------------------------------------------------------------------

test("M2 smoke: real gateway supports room PATCH/DELETE, task create-with-assignee/edit/archive, dream retracts & proposalDecisions, and status abnormalBots", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m2-smoke-"));
  const { server, base } = await startServer(dataDir);
  const json = (method, url, body) =>
    fetch(`${base}${url}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  try {
    // 1) Status exposes abnormalBots (default empty) alongside counts.
    const status = await (await fetch(`${base}/api/v3/status`)).json();
    assert.deepEqual(status.abnormalBots, []);
    assert.equal(status.counts.abnormalBots, 0);

    // 2) Room management: rename / replyPolicy / maxAgentHops via PATCH, archive + hard delete via DELETE.
    const roomRes = await json("POST", "/api/v3/rooms", { roomId: "smoke-m2-room", title: "Before", maxAgentHops: 4 });
    assert.equal(roomRes.status, 201);
    const patched = await json("PATCH", "/api/v3/rooms/smoke-m2-room", { title: "After", replyPolicy: "leader", maxAgentHops: 2 });
    assert.equal(patched.status, 200);
    const patchedJson = await patched.json();
    assert.equal(patchedJson.room.title, "After");
    assert.equal(patchedJson.room.unmentionedPolicy, "leader");
    assert.equal(patchedJson.room.maxAgentHops, 2);
    assert.equal((await json("PATCH", "/api/v3/rooms/smoke-m2-room", { replyPolicy: "bogus" })).status, 400);

    const archived = await json("DELETE", "/api/v3/rooms/smoke-m2-room");
    assert.equal(archived.status, 200);
    const archivedJson = await archived.json();
    assert.equal(archivedJson.archived, true);
    assert.equal(archivedJson.room.relayPaused, true);
    assert.equal(archivedJson.room.relayPauseReason, "archived");
    assert.equal((await fetch(`${base}/api/v3/rooms/smoke-m2-room`)).status, 200, "archived room still readable");
    const hardDeleted = await json("DELETE", "/api/v3/rooms/smoke-m2-room?hard=true");
    assert.equal(hardDeleted.status, 200);
    assert.equal((await hardDeleted.json()).deleted, true);
    assert.equal((await fetch(`${base}/api/v3/rooms/smoke-m2-room`)).status, 404);

    // 3) Tasks: create with initial assignee + description, edit via PATCH, archive via DELETE (idempotent).
    const createdTask = await json("POST", "/api/v3/tasks", {
      taskId: "smoke-m2-task",
      title: "Ship M2",
      description: "Smoke description",
      assigneeBotId: "bot:smoke-builder",
      priority: 10,
    });
    assert.equal(createdTask.status, 201);
    const createdJson = await createdTask.json();
    assert.equal(createdJson.task.assignee, "bot:smoke-builder");
    assert.equal(createdJson.task.spec, "Smoke description");
    const ready = await (await fetch(`${base}/api/v3/tasks/ready?assignee=bot%3Asmoke-builder`)).json();
    assert.ok(ready.tasks.some((t) => t.task_id === "smoke-m2-task"), "initial assignee shows in ready tasks");

    const patchedTask = await json("PATCH", "/api/v3/tasks/smoke-m2-task", {
      title: "Ship M2 (edited)",
      description: "Edited description",
      priority: 3,
      assignee: "bot:smoke-reviewer",
    });
    assert.equal(patchedTask.status, 200);
    const patchedTaskJson = await patchedTask.json();
    assert.equal(patchedTaskJson.task.title, "Ship M2 (edited)");
    assert.equal(patchedTaskJson.task.spec, "Edited description");
    assert.equal(patchedTaskJson.task.priority, 3);
    assert.equal(patchedTaskJson.task.assignee, "bot:smoke-reviewer");

    const deletedTask = await json("DELETE", "/api/v3/tasks/smoke-m2-task");
    assert.equal(deletedTask.status, 200);
    const deletedTaskJson = await deletedTask.json();
    assert.equal(deletedTaskJson.deleted, true);
    assert.equal(deletedTaskJson.task.status, "cancelled");
    const deletedAgain = await json("DELETE", "/api/v3/tasks/smoke-m2-task");
    assert.equal(deletedAgain.status, 200);
    const deletedAgainJson = await deletedAgain.json();
    assert.equal(deletedAgainJson.deleted, false);
    assert.equal(deletedAgainJson.alreadyTerminal, true);
    const kanban = await (await fetch(`${base}/api/v3/board/kanban`)).json();
    assert.ok(kanban.archive.some((t) => t.task_id === "smoke-m2-task"), "archived task lands in the archive column");

    // 4) Dream retracts + proposalDecisions over HTTP with an inline plan.
    const ns = "private:bot:smoke-m2";
    const remembered = await (await json("POST", "/api/v3/memory/remember", {
      namespace: ns,
      subject: "user",
      predicate: "city",
      value: "Shanghai",
      factText: "用户住在上海",
      sourceRef: "smoke:msg-1",
    })).json();
    const factId = remembered.fact.id;
    const proposed = await (await json("POST", "/api/v3/memory/proposals", {
      namespace: ns,
      branchId: "w1",
      subject: "user",
      predicate: "editor",
      value: "vim",
      factText: "用户使用 vim",
      sourceRef: "smoke:w1:1",
    })).json();
    const proposalId = proposed.proposalId ?? proposed.id ?? proposed.proposal?.id;
    const dreamRes = await json("POST", "/api/v3/memory/dream", {
      botKey: "bot:smoke-m2",
      plan: {
        retracts: [{ factId, reason: "user moved" }],
        proposalDecisions: [{ proposalId, decision: "accept", reason: "confirmed" }],
      },
    });
    assert.equal(dreamRes.status, 200, await dreamRes.clone().text());
    const dreamJson = await dreamRes.json();
    assert.equal(dreamJson.factsRetracted, 1);
    assert.equal(dreamJson.proposalsAccepted, 1);
    const active = await (await fetch(`${base}/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`)).json();
    assert.ok(!active.facts.some((f) => f.factId === factId), "retracted fact removed from active memory");
    assert.ok(active.facts.some((f) => f.predicate === "editor" && f.value === "vim"), "accepted proposal landed as a fact");
    const proposals = await (await fetch(`${base}/api/v3/memory/proposals?namespace=${encodeURIComponent(ns)}`)).json();
    assert.equal(proposals.proposals.find((p) => (p.proposalId ?? p.id) === proposalId).status, "accepted");
  } finally {
    await stopServer(server);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("M2 smoke: production-style runtime injects ROSTER every wake, supports @全体, bills OpenAI prompt_tokens/completion_tokens and releases reserved_cents", async () => {
  const { createV3Runtime } = await import("./v3/router.mjs");
  const calls = [];
  const reservedDuringExec = [];
  const rt = createV3Runtime({
    dbPath: ":memory:",
    authMode: "permissive",
    executeRoomWakeup: async ({ runId, member, message, contextText, roster }) => {
      reservedDuringExec.push(
        Number(rt.store.db.prepare("SELECT reserved_cents FROM bot_runs WHERE run_id = ?").get(runId)?.reserved_cents ?? 0),
      );
      calls.push({ memberId: member.memberId, content: message?.content ?? "", contextText, roster });
      return { replyText: "", usage: { prompt_tokens: 21, completion_tokens: 9, cost_usd: 0.03 } };
    },
  });
  try {
    for (const botId of ["bot:m2-lead", "bot:m2-worker"]) {
      assert.equal(
        (await callRuntime(rt, { method: "POST", url: "/api/v3/bots", body: { botId, name: botId, role: "worker", dailyBudgetCents: 1000 } })).state.status,
        201,
      );
    }
    assert.equal((await callRuntime(rt, { method: "POST", url: "/api/v3/rooms", body: { roomId: "smoke-m2-wake", maxAgentHops: 4, allowAgentMentions: true } })).state.status, 201);
    for (const [memberId, botId, displayName, handle, roleSnapshot] of [
      ["m2-lead", "bot:m2-lead", "Lead", "lead", "captain"],
      ["m2-worker", "bot:m2-worker", "Worker", "worker", "builder"],
    ]) {
      assert.equal(
        (await callRuntime(rt, {
          method: "POST",
          url: "/api/v3/rooms/smoke-m2-wake/members",
          body: { memberId, threadId: `t-${memberId}`, botId, displayName, handle, roleSnapshot },
        })).state.status,
        201,
      );
    }
    assert.equal((await callRuntime(rt, { method: "PATCH", url: "/api/v3/rooms/smoke-m2-wake", body: { leaderMemberId: "m2-lead" } })).state.status, 200);

    const posted = await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/rooms/smoke-m2-wake/messages",
      body: { senderType: "human", senderName: "Alice", content: "@全体 汇报" },
    });
    assert.equal(posted.state.status, 201, posted.state.body);
    assert.equal(posted.json().wakeupsQueued.length, 2, "@全体 wakes all members");
    await rt.whenIdle();

    assert.deepEqual(calls.map((c) => c.memberId).sort(), ["m2-lead", "m2-worker"]);
    for (const c of calls) {
      assert.equal(c.content, "@全体 汇报");
      assert.ok(Array.isArray(c.roster) && c.roster.length === 2);
      assert.equal(c.roster.find((m) => m.memberId === "m2-lead").isLeader, true);
      assert.equal(c.roster.find((m) => m.memberId === "m2-worker").roleSnapshot, "builder");
      assert.match(c.contextText, /ROSTER \(leader: @lead\)/);
      assert.match(c.contextText, /Lead \(@lead\) \[m2-lead\] role=captain \[leader\]/);
    }
    assert.ok(reservedDuringExec.some((v) => v > 0), "budget was reserved before execution");
    assert.equal(Number(rt.store.db.prepare("SELECT COALESCE(SUM(reserved_cents), 0) AS c FROM bot_runs").get().c), 0, "reserved_cents released after drain");
    const cost = rt.store.db
      .prepare("SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o, COALESCE(SUM(cost_cents), 0) AS c FROM cost_events WHERE bot_id = 'bot:m2-lead'")
      .get();
    assert.equal(Number(cost.i), 21, "prompt_tokens billed");
    assert.equal(Number(cost.o), 9, "completion_tokens billed");
    assert.equal(Number(cost.c), 3, "cost_usd 0.03 → 3 cents");

    // Follow-up wake still carries the ROSTER.
    await callRuntime(rt, {
      method: "POST",
      url: "/api/v3/rooms/smoke-m2-wake/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Lead follow-up" },
    });
    await rt.whenIdle();
    const leadCalls = calls.filter((c) => c.memberId === "m2-lead");
    assert.equal(leadCalls.length, 2);
    assert.match(leadCalls[1].contextText, /ROSTER \(leader: @lead\)/);
  } finally {
    rt.close();
  }
});

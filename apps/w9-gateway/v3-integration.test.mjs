/**
 * W9Bots v3 — End-to-end HTTP/SSE integration tests for the unified router.
 *
 * Boots a real `http.createServer` on an ephemeral loopback port, drives every
 * subsystem through real `fetch()` calls (including long-lived SSE streams),
 * and verifies auth enforcement, resumable streams, approvals/lineage,
 * group rooms + loop guard, DAG tasks + Kanban, bi-temporal memory, A2A /
 * federation / multi-IM inbound routing, and the optional incremental sync hook.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createV3Runtime } from "./v3/router.mjs";
import { createIncrementalMessageStore, createKeepAliveAgentPool } from "./v3/syncAndPerf.mjs";
import { canonicalJson, sha256Hex, W9_V3_VERSION } from "./v3/contracts.mjs";
import { verifyAgentCardSignature } from "./v3/federationAndAdapters.mjs";

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

async function startRuntime(options = {}) {
  const legacyRequests = [];
  const runtime = createV3Runtime(options);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const handled = await runtime.handleRequest(req, res, url);
      if (!handled) {
        legacyRequests.push(`${req.method} ${url.pathname}`);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ legacy: true, method: req.method, path: url.pathname }));
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ legacyError: String(err?.message || err) }));
      } else {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    runtime.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
  return { runtime, server, baseUrl, legacyRequests, close };
}

async function api(baseUrl, method, path, { token, body, headers = {}, rawBody } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    h["Content-Type"] = h["Content-Type"] || "application/json";
    payload = rawBody;
  } else if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(baseUrl + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, json, text };
}

function parseSseBlock(raw) {
  let id = null;
  let event = "message";
  const dataLines = [];
  let hasField = false;
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    hasField = true;
    const idx = line.indexOf(":");
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? "" : line.slice(idx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
  }
  if (!hasField) return null;
  let data = dataLines.join("\n");
  try {
    data = JSON.parse(data);
  } catch {
    // keep string payload
  }
  return { id, event, data };
}

function createSseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  let pumpPromise = null;
  function pump(onEvent) {
    pumpPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const ev = parseSseBlock(raw);
            if (ev) {
              events.push(ev);
              if (onEvent) onEvent(ev, events);
            }
          }
        }
      } catch (err) {
        if (err?.name !== "AbortError" && err?.code !== "ABORT_ERR") throw err;
      }
      return events;
    })();
    return pumpPromise;
  }
  return {
    events,
    pump,
    get done() {
      return pumpPromise;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function bootstrapOperator(rt, { label = "test-operator", allowedBots = ["*"] } = {}) {
  // Localhost bootstrap: the host process mints the first pairing code server-side.
  const code = rt.runtime.security.mintPairingCode({
    role: "operator-ui",
    label,
    allowedBots,
    ttlMs: 60_000,
  });
  const paired = await api(rt.baseUrl, "POST", "/api/v3/auth/pair", { body: { code: code.code } });
  assert.equal(paired.status, 200, paired.text);
  return { token: paired.json.token, deviceId: paired.json.deviceId, label };
}

// ---------------------------------------------------------------------------
// 0. Legacy passthrough, HTTP semantics, redaction, actor jobs, checkpointer,
//    wakeups / budget / routines
// ---------------------------------------------------------------------------

test("router returns false for non-v3 paths and enforces HTTP semantics", async (t) => {
  const rt = await startRuntime({ allowedOrigins: ["http://allowed.example"] });
  t.after(() => rt.close());

  // Legacy path is untouched and reaches the host fallback.
  const legacy = await api(rt.baseUrl, "GET", "/health");
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.json, { legacy: true, method: "GET", path: "/health" });
  assert.deepEqual(rt.legacyRequests, ["GET /health"]);

  // Status endpoint.
  const status = await api(rt.baseUrl, "GET", "/api/v3/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.version, W9_V3_VERSION);
  assert.equal(status.json.authMode, "permissive");
  assert.ok(status.json.counts && typeof status.json.counts.bots === "number");
  assert.equal(status.json.subsystems.deltaSync, false);
  assert.equal(status.json.subsystems.syncAndPerf, false);

  // Unknown v3 path → 404; wrong method → 405 with Allow.
  const notFound = await api(rt.baseUrl, "GET", "/api/v3/does-not-exist");
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.code, "NOT_FOUND");
  const methodNotAllowed = await api(rt.baseUrl, "DELETE", "/api/v3/bots");
  assert.equal(methodNotAllowed.status, 405);
  assert.equal(methodNotAllowed.json.code, "METHOD_NOT_ALLOWED");
  assert.match(methodNotAllowed.headers.get("allow") || "", /GET/);

  // Invalid JSON → 400 INVALID_JSON.
  const badJson = await api(rt.baseUrl, "POST", "/api/v3/streams", { rawBody: "{not-json" });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, "INVALID_JSON");

  // Oversized body → 413 PAYLOAD_TOO_LARGE (or early TCP reset while rejecting >4MB stream).
  try {
    const tooLarge = await api(rt.baseUrl, "POST", "/api/v3/streams", {
      rawBody: JSON.stringify({ blob: "x".repeat(4.5 * 1024 * 1024) }),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.code, "PAYLOAD_TOO_LARGE");
  } catch (err) {
    const code = err?.cause?.code || err?.code || "";
    assert.ok(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(code), `unexpected error: ${err}`);
  }

  // CORS: allowed origin preflight + disallowed cross-site POST.
  const preflight = await fetch(`${rt.baseUrl}/api/v3/status`, {
    method: "OPTIONS",
    headers: { Origin: "http://allowed.example", "Access-Control-Request-Method": "GET" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "http://allowed.example");
  const evil = await api(rt.baseUrl, "POST", "/api/v3/streams", {
    headers: { Origin: "http://evil.example" },
    body: { streamId: "nope", botKey: "b" },
  });
  assert.equal(evil.status, 403);
  assert.equal(evil.json.code, "ORIGIN_FORBIDDEN");

  // Delta sync is not mounted without syncAndPerf → 501; metrics still answers.
  const delta501 = await api(rt.baseUrl, "GET", "/api/v3/bots/bot_x/messages/delta");
  assert.equal(delta501.status, 501);
  assert.equal(delta501.json.code, "SYNC_NOT_CONFIGURED");
  const metrics = await api(rt.baseUrl, "GET", "/api/v3/metrics");
  assert.equal(metrics.status, 200);
  assert.deepEqual(metrics.json.metrics, {});
});

test("bots, wakeups, budget, routines, actor queue, checkpoint resume", async (t) => {
  const rt = await startRuntime({});
  t.after(() => rt.close());

  // ---- Bots ---------------------------------------------------------------
  const createdBot = await api(rt.baseUrl, "POST", "/api/v3/bots", {
    body: {
      botId: "bot_wake",
      name: "Wake Bot",
      role: "worker",
      adapterType: "t3_thread",
      dailyBudgetCents: 100,
      monthlyBudgetCents: 500,
      signalCoverage: "complete",
    },
  });
  assert.equal(createdBot.status, 201, createdBot.text);
  assert.equal(createdBot.json.bot.botId, "bot_wake");
  assert.equal(createdBot.json.bot.dailyBudgetCents, 100);
  assert.equal(createdBot.json.bot.signalCoverage, "complete");

  const dupBot = await api(rt.baseUrl, "POST", "/api/v3/bots", { body: { botId: "bot_wake", name: "Again" } });
  assert.equal(dupBot.status, 409);
  assert.equal(dupBot.json.code, "BOT_EXISTS");
  const badBot = await api(rt.baseUrl, "POST", "/api/v3/bots", { body: { botId: "bot_bad", name: "Bad", status: "nonsense" } });
  assert.equal(badBot.status, 400);
  assert.equal(badBot.json.code, "INVALID_BOT_STATUS");

  const bots = await api(rt.baseUrl, "GET", "/api/v3/bots");
  assert.equal(bots.status, 200);
  assert.ok(bots.json.bots.some((b) => b.botId === "bot_wake"));

  // ---- Wake queue ---------------------------------------------------------
  const wake = await api(rt.baseUrl, "POST", "/api/v3/wakeups", {
    body: { botId: "bot_wake", reason: "manual", payload: { hello: 1 }, idempotencyKey: "wake-idem-1" },
  });
  assert.equal(wake.status, 201, wake.text);
  assert.equal(wake.json.decision, "proceed");
  assert.ok(wake.json.runId);
  assert.equal(wake.json.wakeup.bot_id, "bot_wake");
  assert.equal(wake.json.run.status, "queued");
  const missingBot = await api(rt.baseUrl, "POST", "/api/v3/wakeups", { body: { botId: "ghost_bot", reason: "manual" } });
  assert.equal(missingBot.status, 404);
  assert.equal(missingBot.json.code, "BOT_NOT_FOUND");

  // ---- Budget -------------------------------------------------------------
  const budget0 = await api(rt.baseUrl, "GET", "/api/v3/budget/bot_wake");
  assert.equal(budget0.status, 200);
  assert.equal(budget0.json.botId, "bot_wake");
  assert.equal(budget0.json.dailyBudgetCents, 100);
  assert.equal(budget0.json.monthlyBudgetCents, 500);
  const raised = await api(rt.baseUrl, "POST", "/api/v3/budget/bot_wake/raise", {
    body: { dailyBudgetCents: 250, monthlyBudgetCents: 1000 },
  });
  assert.equal(raised.status, 200);
  assert.equal(raised.json.dailyBudgetCents, 250);
  assert.equal(raised.json.monthlyBudgetCents, 1000);
  assert.equal(raised.json.status, "ready");
  const budgetMissing = await api(rt.baseUrl, "GET", "/api/v3/budget/ghost_bot");
  assert.equal(budgetMissing.status, 404);
  assert.equal(budgetMissing.json.code, "BOT_NOT_FOUND");

  // ---- Routines -----------------------------------------------------------
  const routine = await api(rt.baseUrl, "POST", "/api/v3/routines", {
    body: {
      routineId: "rtn_due",
      botId: "bot_wake",
      title: "Due routine",
      prompt: "summarize",
      scheduleKind: "interval",
      scheduleExpr: "60000",
      concurrencyPolicy: "skip_if_active",
      nextRunAtMs: Date.now() - 1000,
    },
  });
  assert.equal(routine.status, 201, routine.text);
  assert.equal(routine.json.routine.routine_id, "rtn_due");
  const badRoutine = await api(rt.baseUrl, "POST", "/api/v3/routines", {
    body: { botId: "bot_wake", title: "x", prompt: "y", scheduleKind: "moon_phase", scheduleExpr: "1" },
  });
  assert.equal(badRoutine.status, 400);
  assert.equal(badRoutine.json.code, "INVALID_SCHEDULE_KIND");
  const routinesList = await api(rt.baseUrl, "GET", "/api/v3/routines?botId=bot_wake");
  assert.equal(routinesList.status, 200);
  assert.equal(routinesList.json.routines.length, 1);
  const tick = await api(rt.baseUrl, "POST", "/api/v3/routines/tick");
  assert.equal(tick.status, 200, tick.text);
  assert.ok(tick.json.dueCount >= 1);
  assert.ok(Array.isArray(tick.json.results) && tick.json.results.length >= 1);

  // ---- Actor queue --------------------------------------------------------
  const job1 = await api(rt.baseUrl, "POST", "/api/v3/actor/bot_actor/jobs", {
    body: { kind: "chat", payload: { text: "hello actor" }, idempotencyKey: "actor-idem-1" },
  });
  assert.equal(job1.status, 201, job1.text);
  assert.equal(job1.json.job.botKey, "bot_actor");
  assert.equal(job1.json.job.payload.text, "hello actor");
  const jobs = await api(rt.baseUrl, "GET", "/api/v3/actor/bot_actor/jobs?status=queued");
  assert.equal(jobs.status, 200);
  assert.ok(jobs.json.jobs.some((j) => j.jobId === job1.json.job.jobId));
  const badMode = await api(rt.baseUrl, "POST", "/api/v3/actor/bot_actor/jobs", { body: { mode: "explode" } });
  assert.equal(badMode.status, 400);
  assert.equal(badMode.json.code, "INVALID_MODE");

  // ---- Checkpointer resume ------------------------------------------------
  rt.runtime.checkpointer.saveCheckpoint({
    threadId: "thread-1",
    checkpointId: "cp-1",
    step: 2,
    state: { cursor: 42 },
    metadata: { note: "unit" },
  });
  let interruptCaught = false;
  try {
    rt.runtime.checkpointer.interruptRun({
      threadId: "thread-1",
      checkpointId: "cp-1",
      taskId: "task-1",
      prompt: "Approve deployment?",
      questions: ["yes", "no"],
      approvalId: "apr_demo",
    });
  } catch (err) {
    interruptCaught = err?.name === "GraphInterruptSignal" || Boolean(err?.value);
  }
  assert.equal(interruptCaught, true, "interruptRun must throw GraphInterruptSignal");
  const resumed = await api(rt.baseUrl, "POST", "/api/v3/checkpoints/resume", {
    body: {
      threadId: "thread-1",
      checkpointId: "cp-1",
      taskId: "task-1",
      resumePayload: { approved: true },
    },
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.checkpointStep, 2);
  assert.deepEqual(resumed.json.resumePayload, { approved: true });
  assert.equal(resumed.json.channel, -4);
  assert.equal(resumed.json.approvalId, "apr_demo");
  assert.equal(rt.runtime.checkpointer.getPendingInterrupt("thread-1"), null);

  const badResume = await api(rt.baseUrl, "POST", "/api/v3/checkpoints/resume", {
    body: { threadId: "thread-1", checkpointId: "cp-1" },
  });
  assert.equal(badResume.status, 400);
  assert.equal(badResume.json.code, "INVALID_ARGUMENT");
});

// ---------------------------------------------------------------------------
// 1. Auth enforce: 401 → pairing → env-worker 403 → operator-ui allowed
// ---------------------------------------------------------------------------

test("authMode enforce: 401 without token, pairing exchange, env-worker forbidden on approvals, operator-ui allowed", async (t) => {
  const rt = await startRuntime({
    authMode: "enforce",
    signingSecret: "it-signing-secret",
    masterSecret: "it-master-secret",
    localHostName: "it-mini",
    localFingerprint: "fp-it-local",
  });
  t.after(() => rt.close());

  // No token → 401 on reads and writes.
  const unauthGet = await api(rt.baseUrl, "GET", "/api/v3/status");
  assert.equal(unauthGet.status, 401);
  assert.equal(unauthGet.json.code, "AUTH_REQUIRED");
  const unauthPost = await api(rt.baseUrl, "POST", "/api/v3/approvals", { body: { kind: "tool_call" } });
  assert.equal(unauthPost.status, 401);
  assert.equal(unauthPost.json.code, "AUTH_REQUIRED");

  // Bogus bearer token → 401 AUTH_INVALID.
  const bogus = await api(rt.baseUrl, "GET", "/api/v3/status", { token: "w9d_bogus-token-value-00000000000000000000" });
  assert.equal(bogus.status, 401);
  assert.equal(bogus.json.code, "AUTH_INVALID");

  // Pairing exchange is exempt from auth: mint bootstrap code server-side.
  const bootCode = rt.runtime.security.mintPairingCode({
    role: "operator-ui",
    label: "alice-operator",
    allowedBots: ["*"],
    ttlMs: 60_000,
  });
  // Invalid pairing code → 401 PAIRING_INVALID (exempt route, still validated).
  const badPair = await api(rt.baseUrl, "POST", "/api/v3/auth/pair", { body: { code: "not-a-real-pairing-code-0000000000" } });
  assert.equal(badPair.status, 401);
  assert.equal(badPair.json.code, "PAIRING_INVALID");
  // The agent card is public even in enforce mode (A2A discovery).
  const publicCard = await api(rt.baseUrl, "GET", "/.well-known/agent-card.json");
  assert.equal(publicCard.status, 200, publicCard.text);
  assert.equal(publicCard.json.name, "it-mini");
  assert.equal(publicCard.json.version, "3.0.0");
  const paired = await api(rt.baseUrl, "POST", "/api/v3/auth/pair", { body: { code: bootCode.code } });
  assert.equal(paired.status, 200, paired.text);
  assert.match(paired.json.token, /^w9d_/);
  assert.equal(paired.json.role, "operator-ui");
  assert.equal(paired.json.label, "alice-operator");
  const opToken = paired.json.token;

  // Code replay fails (single-use).
  const replay = await api(rt.baseUrl, "POST", "/api/v3/auth/pair", { body: { code: bootCode.code } });
  assert.ok([401, 429].includes(replay.status), `unexpected replay status ${replay.status}`);

  // Operator mints an env-worker pairing code over HTTP.
  const envCode = await api(rt.baseUrl, "POST", "/api/v3/auth/pair-code", {
    token: opToken,
    body: { role: "env-worker", label: "worker-env", allowedBots: ["*"], ttlMs: 60_000 },
  });
  assert.equal(envCode.status, 201, envCode.text);
  assert.equal(envCode.json.role, "env-worker");
  assert.ok(envCode.json.code.length >= 32);
  const invalidRole = await api(rt.baseUrl, "POST", "/api/v3/auth/pair-code", {
    token: opToken,
    body: { role: "super-admin" },
  });
  assert.equal(invalidRole.status, 400);
  assert.equal(invalidRole.json.code, "INVALID_ROLE");

  const envPaired = await api(rt.baseUrl, "POST", "/api/v3/auth/pair", { body: { code: envCode.json.code } });
  assert.equal(envPaired.status, 200, envPaired.text);
  assert.equal(envPaired.json.role, "env-worker");
  const envToken = envPaired.json.token;

  // Operator creates a pending approval.
  const created = await api(rt.baseUrl, "POST", "/api/v3/approvals", {
    token: opToken,
    body: {
      kind: "tool_call",
      botKey: "bot_a",
      sourceSessionKey: "sess_a",
      actionPayload: { cmd: "ls -la", cwd: "/tmp" },
      presentation: { title: "Run shell" },
    },
  });
  assert.equal(created.status, 201, created.text);
  const approval = created.json.approval;
  assert.equal(approval.status, "pending");
  assert.equal(approval.requestBinding, sha256Hex(canonicalJson({ cmd: "ls -la", cwd: "/tmp" })));

  // env-worker tries to decide (and read) approvals → 403.
  const envDecide = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    token: envToken,
    body: { decision: "allow-once", resolvedRole: "operator-ui", resolvedBy: "env-worker-forged" },
  });
  assert.equal(envDecide.status, 403);
  assert.equal(envDecide.json.code, "FORBIDDEN");
  const envPending = await api(rt.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_a", { token: envToken });
  assert.equal(envPending.status, 403);
  const envStatus = await api(rt.baseUrl, "GET", "/api/v3/status", { token: envToken });
  assert.equal(envStatus.status, 403);

  // env-worker may still POST /a2a/* per its policy.
  const envA2a = await api(rt.baseUrl, "POST", "/a2a/message:send", {
    token: envToken,
    body: { targetBotId: "bot_a", message: "ping from worker" },
  });
  assert.equal(envA2a.status, 201, envA2a.text);
  assert.equal(envA2a.json.task.targetBotId, "bot_a");

  // operator-ui decides → 200; identity comes from the principal, not the body.
  const decided = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    token: opToken,
    body: { decision: "allow-once", resolvedRole: "env-worker", resolvedBy: "forged-name" },
  });
  assert.equal(decided.status, 200, decided.text);
  assert.equal(decided.json.outcome, "resolved");
  assert.equal(decided.json.approval.status, "allowed");
  assert.equal(decided.json.approval.resolvedBy, "alice-operator");
  assert.equal(decided.json.approval.resolvedRole, "operator-ui");

  // operator-ui reads status → 200 with live counts.
  const status = await api(rt.baseUrl, "GET", "/api/v3/status", { token: opToken });
  assert.equal(status.status, 200);
  assert.equal(status.json.authMode, "enforce");
  assert.ok(status.json.counts.approvals >= 1);
  assert.ok(status.json.counts.a2aTasks >= 1);

  // SSE ticket issuance requires auth; ticket is single-use and bound to the client IP.
  const ticketRes = await api(rt.baseUrl, "POST", "/api/v3/auth/sse-ticket", { token: opToken, body: { ttlMs: 30_000 } });
  assert.equal(ticketRes.status, 201, ticketRes.text);
  assert.match(ticketRes.json.ticket, /^sse_/);
  const ticketNoAuth = await api(rt.baseUrl, "POST", "/api/v3/auth/sse-ticket", { body: {} });
  assert.equal(ticketNoAuth.status, 401);

  // Revocation invalidates the revoked device's token without breaking unrelated operator tokens.
  const revoked = await api(rt.baseUrl, "POST", "/api/v3/auth/revoke", {
    token: opToken,
    body: { deviceId: envPaired.json.deviceId },
  });
  assert.equal(revoked.status, 200, revoked.text);
  assert.equal(revoked.json.revoked, true);
  const envAfter = await api(rt.baseUrl, "GET", "/api/v3/status", { token: envToken });
  assert.equal(envAfter.status, 401);
  const opAfter = await api(rt.baseUrl, "GET", "/api/v3/status", { token: opToken });
  assert.equal(opAfter.status, 200);
});

// ---------------------------------------------------------------------------
// 2. Chunked stream + real SSE reconnect via Last-Event-ID (no gaps, no dupes)
// ---------------------------------------------------------------------------

test("resumable stream: real SSE reconnect with Last-Event-ID replays without gaps or duplicates", async (t) => {
  const rt = await startRuntime({ authMode: "enforce", signingSecret: "it-stream-secret" });
  t.after(() => rt.close());
  const { token } = await bootstrapOperator(rt, { label: "stream-op" });

  const created = await api(rt.baseUrl, "POST", "/api/v3/streams", {
    token,
    body: { streamId: "str_resume_1", botKey: "bot_stream", sessionId: "main", metadata: { title: "demo" } },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.stream.epoch, 1);
  assert.equal(created.json.stream.state, "streaming");

  const dup = await api(rt.baseUrl, "POST", "/api/v3/streams", {
    token,
    body: { streamId: "str_resume_1", botKey: "bot_stream" },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, "STREAM_EXISTS");

  const active = await api(rt.baseUrl, "GET", "/api/v3/streams/active?botKey=bot_stream&sessionId=main", { token });
  assert.equal(active.status, 200);
  assert.equal(active.json.stream.streamId, "str_resume_1");

  // Append 3 events.
  for (const n of [1, 2, 3]) {
    const r = await api(rt.baseUrl, "POST", "/api/v3/streams/str_resume_1/events", {
      token,
      body: { type: "delta", data: { text: `chunk-${n}`, n } },
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.seq, n);
    assert.equal(r.json.event.type, "delta");
  }

  async function mintTicket(tok = token) {
    const res = await api(rt.baseUrl, "POST", "/api/v3/auth/sse-ticket", { token: tok, body: { ttlMs: 30_000 } });
    assert.equal(res.status, 201, res.text);
    return res.json.ticket;
  }

  // --- Connection 1: consume seq 1..2 then abort (simulated network drop) ---
  const ticket1 = await mintTicket();
  const abort1 = new AbortController();
  const resp1 = await fetch(
    `${rt.baseUrl}/api/v3/streams/str_resume_1/events?from=0&epoch=1&sse_ticket=${encodeURIComponent(ticket1)}`,
    { headers: { Accept: "text/event-stream" }, signal: abort1.signal },
  );
  assert.equal(resp1.status, 200);
  assert.match(resp1.headers.get("content-type") || "", /text\/event-stream/);
  const reader1 = createSseReader(resp1);
  const seen1 = [];
  await reader1.pump((ev) => {
    seen1.push(ev);
    if (seen1.filter((e) => e.event === "delta").length >= 2) abort1.abort();
  });
  // The live stream also emits an `up-to-date` sentinel sharing the latest seq;
  // only `delta` frames carry payloads, and their ids must never repeat or skip.
  const deltas1 = seen1.filter((e) => e.event === "delta");
  assert.ok(deltas1.length >= 2, "expected at least two delta frames before abort");
  assert.deepEqual(deltas1.slice(0, 2).map((e) => Number(e.id)), [1, 2]);
  const deltaIds1 = deltas1.map((e) => Number(e.id));
  assert.equal(new Set(deltaIds1).size, deltaIds1.length, "live deltas must not duplicate");
  assert.deepEqual(deltaIds1, [...deltaIds1].sort((a, b) => a - b));
  assert.equal(deltas1[0].event, "delta");
  assert.deepEqual(deltas1[0].data.data, { text: "chunk-1", n: 1 });
  assert.deepEqual(deltas1[1].data.data, { text: "chunk-2", n: 2 });

  // The SSE ticket is single-use: replaying it must fail with 401.
  const ticketReuse = await api(
    rt.baseUrl,
    "GET",
    `/api/v3/streams/str_resume_1/events?from=0&sse_ticket=${encodeURIComponent(ticket1)}`,
  );
  assert.equal(ticketReuse.status, 401);

  // Append 4 & 5 while disconnected, then close the stream.
  for (const n of [4, 5]) {
    const r = await api(rt.baseUrl, "POST", "/api/v3/streams/str_resume_1/events", {
      token,
      body: { type: "delta", data: { text: `chunk-${n}`, n } },
    });
    assert.equal(r.status, 201, r.text);
    assert.equal(r.json.seq, n);
  }
  const closed = await api(rt.baseUrl, "POST", "/api/v3/streams/str_resume_1/close", {
    token,
    body: { state: "completed" },
  });
  assert.equal(closed.status, 200, closed.text);
  assert.equal(closed.json.alreadyClosed, false);
  assert.equal(closed.json.stream.state, "completed");
  assert.equal(closed.json.closeInfo.type, "done");

  const activeAfter = await api(rt.baseUrl, "GET", "/api/v3/streams/active?botKey=bot_stream&sessionId=main", { token });
  assert.equal(activeAfter.status, 200);
  assert.equal(activeAfter.json.stream, null);

  const appendClosed = await api(rt.baseUrl, "POST", "/api/v3/streams/str_resume_1/events", {
    token,
    body: { text: "late" },
  });
  assert.equal(appendClosed.status, 409);
  assert.equal(appendClosed.json.code, "STREAM_CLOSED");

  // --- Connection 2: reconnect with Last-Event-ID: 2 → expect 3,4,5 + done ---
  const ticket2 = await mintTicket();
  const resp2 = await fetch(
    `${rt.baseUrl}/api/v3/streams/str_resume_1/events?epoch=1&sse_ticket=${encodeURIComponent(ticket2)}`,
    { headers: { Accept: "text/event-stream", "Last-Event-ID": "2" } },
  );
  assert.equal(resp2.status, 200);
  const reader2 = createSseReader(resp2);
  const all2 = await reader2.pump();
  const deltas2 = all2.filter((e) => e.event === "delta");
  const ids2 = deltas2.map((e) => Number(e.id));
  assert.deepEqual(ids2, [3, 4, 5], "resume must deliver exactly the missing delta frames");
  assert.equal(new Set(ids2).size, ids2.length, "resumed frames must not duplicate");
  assert.ok(!all2.some((e) => e.event === "delta" && Number(e.id) <= 2), "already-delivered frames must not replay");
  assert.deepEqual(deltas2.map((e) => e.data.data.text), ["chunk-3", "chunk-4", "chunk-5"]);
  const doneFrame = all2.find((e) => e.event === "done");
  assert.ok(doneFrame, "terminal done frame must be delivered");
  assert.equal(Number(doneFrame.id), 6);
  assert.equal(doneFrame.data.data.state, "completed");
  // Every non-delta frame is the up-to-date sentinel sharing the terminal seq.
  for (const ev of all2) {
    if (ev.event !== "delta" && ev.event !== "done") assert.equal(ev.event, "up-to-date");
  }

  // --- Connection 3: ?from=2 query cursor on a closed stream replays 3..done ---
  const ticket3 = await mintTicket();
  const resp3 = await fetch(
    `${rt.baseUrl}/api/v3/streams/str_resume_1/events?from=2&epoch=1&sse_ticket=${encodeURIComponent(ticket3)}`,
    { headers: { Accept: "text/event-stream" } },
  );
  const all3 = await createSseReader(resp3).pump();
  assert.deepEqual(
    all3.filter((e) => e.event === "delta").map((e) => Number(e.id)),
    [3, 4, 5],
  );
  assert.ok(all3.some((e) => e.event === "done"));

  // --- Connection 4: stale epoch → resync signal (not a replay) --------------
  const ticket4 = await mintTicket();
  const resp4 = await fetch(
    `${rt.baseUrl}/api/v3/streams/str_resume_1/events?epoch=99&sse_ticket=${encodeURIComponent(ticket4)}`,
    { headers: { Accept: "text/event-stream" } },
  );
  const all4 = await createSseReader(resp4).pump();
  assert.equal(all4.length, 1);
  assert.equal(all4[0].event, "resync");
  assert.equal(all4[0].data.type, "resync");
  assert.equal(all4[0].data.resyncRequired, true);
  assert.equal(all4[0].data.reason, "epoch_mismatch");
  assert.equal(all4[0].data.epoch, 1);

  // --- Connection 5: SSE frames are redacted like JSON responses -------------
  const redactStream = await api(rt.baseUrl, "POST", "/api/v3/streams", {
    token,
    body: { streamId: "str_redact_1", botKey: "bot_stream", sessionId: "redact" },
  });
  assert.equal(redactStream.status, 201, redactStream.text);
  const redactEvent = await api(rt.baseUrl, "POST", "/api/v3/streams/str_redact_1/events", {
    token,
    body: {
      type: "meta",
      data: {
        token: "plain-token-value",
        nested: { password: "hunter2hunter2", text: "use sk-ant-abcdefghijklmnopqrstuvwxyz here" },
        safe: "visible",
      },
    },
  });
  assert.equal(redactEvent.status, 201, redactEvent.text);
  await api(rt.baseUrl, "POST", "/api/v3/streams/str_redact_1/close", { token, body: { state: "completed" } });
  const ticket5 = await mintTicket();
  const resp5 = await fetch(
    `${rt.baseUrl}/api/v3/streams/str_redact_1/events?from=0&sse_ticket=${encodeURIComponent(ticket5)}`,
    { headers: { Accept: "text/event-stream" } },
  );
  const all5 = await createSseReader(resp5).pump();
  const metaEv = all5.find((e) => e.event === "meta");
  assert.ok(metaEv, "meta frame must be delivered");
  assert.equal(metaEv.data.data.token, "[REDACTED]");
  assert.equal(metaEv.data.data.nested.password, "[REDACTED]");
  assert.equal(metaEv.data.data.nested.text, "use [REDACTED_SECRET] here");
  assert.equal(metaEv.data.data.safe, "visible");
});

// ---------------------------------------------------------------------------
// 3. Lineage escalation → parent SSE receives approval card → decide + consume
// ---------------------------------------------------------------------------

test("approval lineage: child approval escalates to parent SSE, human allow-once is single-use", async (t) => {
  const rt = await startRuntime({});
  t.after(() => rt.close());

  // Parent run + child run in lineage → child session's audience includes parent session.
  rt.runtime.lineage.recordLineage({
    runId: "run_parent",
    instanceId: "inst-1",
    botId: "bot_parent",
    sessionKey: "sess_parent",
  });
  rt.runtime.lineage.recordLineage({
    runId: "run_child",
    instanceId: "inst-1",
    botId: "bot_child",
    sessionKey: "sess_child",
    parentRunId: "run_parent",
    parentSessionKey: "sess_parent",
    relation: "child",
  });

  // Open the parent session's approval SSE stream.
  const parentAbort = new AbortController();
  const parentResp = await fetch(`${rt.baseUrl}/api/v3/approvals/stream?sessionKey=sess_parent`, {
    headers: { Accept: "text/event-stream" },
    signal: parentAbort.signal,
  });
  assert.equal(parentResp.status, 200);
  assert.match(parentResp.headers.get("content-type") || "", /text\/event-stream/);
  const parentReader = createSseReader(parentResp);
  const parentPump = parentReader.pump();
  t.after(() => {
    parentAbort.abort();
    return parentPump.catch(() => {});
  });

  // Child creates an approval → audience ascends to sess_parent.
  const actionPayload = { target: "prod", steps: ["build", "ship"] };
  const created = await api(rt.baseUrl, "POST", "/api/v3/approvals", {
    body: {
      kind: "deploy",
      botKey: "bot_child",
      sourceSessionKey: "sess_child",
      runId: "run_child",
      actionPayload,
      presentation: { title: "Deploy to prod" },
      allowedDecisions: ["allow-once", "deny"],
      ttlMs: 600_000,
    },
  });
  assert.equal(created.status, 201, created.text);
  const approval = created.json.approval;
  assert.equal(approval.status, "pending");
  assert.deepEqual(approval.audienceSessions, ["sess_child", "sess_parent"]);
  assert.equal(approval.requestBinding, sha256Hex(canonicalJson(actionPayload)));

  // Parent SSE receives the live escalation card.
  const liveCreated = await waitFor(
    () => parentReader.events.find((e) => e.event === "session.approval" && e.data?.action === "created" && e.data?.approvalId === approval.approvalId),
    { label: "parent SSE created event" },
  );
  assert.equal(liveCreated.data.sessionKey, "sess_parent");
  assert.equal(liveCreated.data.card.type, "session.approval.card");
  assert.equal(liveCreated.data.card.approvalId, approval.approvalId);
  assert.equal(liveCreated.data.card.status, "pending");
  assert.equal(liveCreated.data.card.sourceSessionKey, "sess_child");
  assert.equal(liveCreated.data.card.presentation.title, "Deploy to prod");

  // Pending listing works for both child and parent sessions; a stranger sees nothing.
  const pendingParent = await api(rt.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_parent");
  assert.equal(pendingParent.status, 200);
  assert.deepEqual(pendingParent.json.approvals.map((a) => a.approvalId), [approval.approvalId]);
  const pendingChild = await api(rt.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_child");
  assert.equal(pendingChild.json.approvals.length, 1);
  const pendingOther = await api(rt.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_unrelated");
  assert.equal(pendingOther.status, 200);
  assert.equal(pendingOther.json.approvals.length, 0);
  const pendingMissing = await api(rt.baseUrl, "GET", "/api/v3/approvals/pending");
  assert.equal(pendingMissing.status, 400);

  // A second parent subscriber gets an authoritative `resync` snapshot of pending cards first.
  const replayAbort = new AbortController();
  const replayResp = await fetch(`${rt.baseUrl}/api/v3/approvals/stream?sessionKey=sess_parent`, {
    headers: { Accept: "text/event-stream" },
    signal: replayAbort.signal,
  });
  assert.equal(replayResp.status, 200);
  const replayReader = createSseReader(replayResp);
  const replayPump = replayReader.pump();
  const resyncEvent = await waitFor(
    () => replayReader.events.find((e) => e.event === "resync" || e.data?.type === "resync"),
    { label: "resync event" },
  );
  assert.ok(Array.isArray(resyncEvent.data.approvals));
  const resyncedCard = resyncEvent.data.approvals.find((a) => a.approvalId === approval.approvalId);
  assert.ok(resyncedCard, "resync snapshot must contain the pending approval");
  assert.equal(resyncedCard.status, "pending");
  replayAbort.abort();
  await replayPump.catch(() => {});

  // env-worker (permissive mode, via body role) may not decide.
  const envDecide = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    body: { decision: "allow-once", resolvedRole: "env-worker", resolvedBy: "env-worker-1" },
  });
  assert.equal(envDecide.status, 403);
  assert.ok(["FORBIDDEN_APPROVER", "HUMAN_ACTOR_REQUIRED"].includes(envDecide.json.code));

  // The requesting bot may not self-approve.
  const selfApprove = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    body: { decision: "allow-once", resolvedRole: "operator-ui", resolvedBy: "bot_child" },
  });
  assert.equal(selfApprove.status, 403);
  assert.equal(selfApprove.json.code, "FORBIDDEN_APPROVER");

  // Human approves allow-once.
  const decided = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    body: { decision: "allow-once", resolvedBy: "alice", resolvedRole: "operator-ui" },
  });
  assert.equal(decided.status, 200, decided.text);
  assert.equal(decided.json.outcome, "resolved");
  assert.equal(decided.json.approval.status, "allowed");
  assert.equal(decided.json.approval.decision, "allow-once");
  assert.equal(decided.json.approval.resolvedBy, "alice");
  assert.ok(decided.json.approval.revision >= 2);

  // Parent SSE receives the resolved update automatically.
  const liveResolved = await waitFor(
    () => parentReader.events.find((e) => e.data?.action === "resolved" && e.data?.approvalId === approval.approvalId),
    { label: "parent SSE resolved event" },
  );
  assert.equal(liveResolved.data.card.status, "allowed");

  // Deciding again is rejected as already resolved.
  const decideAgain = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/decide`, {
    body: { decision: "deny", resolvedBy: "alice", resolvedRole: "operator-ui" },
  });
  assert.equal(decideAgain.status, 409);
  assert.equal(decideAgain.json.code, "APPROVAL_ALREADY_RESOLVED");

  // First allow-once consumption succeeds with the matching request binding.
  const consumed1 = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/consume`, {
    body: { consumedBy: "deploy-runner", expectedRequestBinding: approval.requestBinding },
  });
  assert.equal(consumed1.status, 200, consumed1.text);
  assert.equal(consumed1.json.outcome, "consumed");
  assert.equal(consumed1.json.approval.consumedBy, "deploy-runner");
  assert.ok(consumed1.json.approval.consumedAtMs);

  // Replay of the same consumption is rejected (防重放).
  const consumed2 = await api(rt.baseUrl, "POST", `/api/v3/approvals/${approval.approvalId}/consume`, {
    body: { consumedBy: "deploy-runner", expectedRequestBinding: approval.requestBinding },
  });
  assert.equal(consumed2.status, 409);
  assert.equal(consumed2.json.code, "APPROVAL_ALREADY_CONSUMED");
  assert.equal(consumed2.json.outcome, "already_consumed");

  // Second approval: wrong request binding at consume time → conflict.
  const second = await api(rt.baseUrl, "POST", "/api/v3/approvals", {
    body: {
      kind: "deploy",
      botKey: "bot_child",
      sourceSessionKey: "sess_child",
      actionPayload: { target: "staging" },
      allowedDecisions: ["allow-once", "deny"],
    },
  });
  const secondApproval = second.json.approval;
  const secondDecided = await api(rt.baseUrl, "POST", `/api/v3/approvals/${secondApproval.approvalId}/decide`, {
    body: { decision: "allow-once", resolvedBy: "alice", resolvedRole: "operator-ui" },
  });
  assert.equal(secondDecided.status, 200);
  const wrongBinding = await api(rt.baseUrl, "POST", `/api/v3/approvals/${secondApproval.approvalId}/consume`, {
    body: { consumedBy: "deploy-runner", expectedRequestBinding: "0".repeat(64) },
  });
  assert.equal(wrongBinding.status, 409);
  assert.equal(wrongBinding.json.outcome, "conflict");
  assert.equal(wrongBinding.json.code, "APPROVAL_CONFLICT");
  // Missing binding → 400.
  const missingBinding = await api(rt.baseUrl, "POST", `/api/v3/approvals/${secondApproval.approvalId}/consume`, {
    body: { consumedBy: "deploy-runner" },
  });
  assert.equal(missingBinding.status, 400);

  // Unknown approval → 404.
  const unknownDecide = await api(rt.baseUrl, "POST", "/api/v3/approvals/apr_missing/decide", {
    body: { decision: "deny", resolvedBy: "alice", resolvedRole: "operator-ui" },
  });
  assert.equal(unknownDecide.status, 404);
  assert.equal(unknownDecide.json.code, "APPROVAL_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// 4. Group rooms + loop guard: mention wake → relay circuit-break → human reset
// ---------------------------------------------------------------------------

test("group room: human @mention wakes bot, agent relay trips loop guard, human message un-pauses", async (t) => {
  const rt = await startRuntime({});
  t.after(() => rt.close());

  // Bots exist so room wakeTargets can enqueue real wakeups.
  for (const botId of ["bot_a", "bot_b"]) {
    const r = await api(rt.baseUrl, "POST", "/api/v3/bots", { body: { botId, name: botId.toUpperCase(), role: "worker" } });
    assert.equal(r.status, 201, r.text);
  }

  // Create a room with maxAgentHops=3 so the relay circuit-breaker trips quickly.
  const created = await api(rt.baseUrl, "POST", "/api/v3/rooms", {
    body: { roomId: "room_loop", title: "Loop Room", maxAgentHops: 3, unmentionedPolicy: "none" },
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.roomId, "room_loop");
  assert.equal(created.json.relayPaused, false);
  assert.equal(created.json.humanEpoch, 1);

  const rooms = await api(rt.baseUrl, "GET", "/api/v3/rooms");
  assert.equal(rooms.status, 200);
  assert.ok(rooms.json.rooms.some((r) => r.roomId === "room_loop"));
  const roomGet = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop");
  assert.equal(roomGet.status, 200);
  assert.equal(roomGet.json.room.maxAgentHops, 3);
  const missingRoom = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_missing");
  assert.equal(missingRoom.status, 404);
  assert.equal(missingRoom.json.code, "ROOM_NOT_FOUND");

  // Add 2 bot members (+ a temp member we remove).
  const addA = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/members", {
    body: { memberId: "m_a", threadId: "t_a", botId: "bot_a", displayName: "BotA", handle: "bota" },
  });
  assert.equal(addA.status, 201, addA.text);
  assert.equal(addA.json.member.memberId, "m_a");
  const addB = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/members", {
    body: { memberId: "m_b", threadId: "t_b", botId: "bot_b", displayName: "BotB", handle: "botb" },
  });
  assert.equal(addB.status, 201, addB.text);
  const addTmp = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/members", {
    body: { memberId: "m_tmp", threadId: "t_tmp", botId: "bot_tmp", displayName: "Temp", handle: "temp" },
  });
  assert.equal(addTmp.status, 201);
  const removed = await api(rt.baseUrl, "DELETE", "/api/v3/rooms/room_loop/members/m_tmp");
  assert.equal(removed.status, 200);
  assert.equal(removed.json.removed, true);
  const removedAgain = await api(rt.baseUrl, "DELETE", "/api/v3/rooms/room_loop/members/m_tmp");
  assert.equal(removedAgain.status, 404);
  assert.equal(removedAgain.json.code, "MEMBER_NOT_FOUND");

  // ---- Human @BotA wake ----------------------------------------------------
  const human1 = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "human", senderName: "Alice", content: "@BotA 请开始接力" },
  });
  assert.equal(human1.status, 201, human1.text);
  assert.deepEqual(human1.json.wakeTargets, ["m_a"]);
  assert.equal(human1.json.relayPaused, false);
  assert.equal(human1.json.message.humanEpoch, 2, "human message bumps humanEpoch and clears relay pause");
  assert.equal(human1.json.messageId, human1.json.message.messageId);
  // Router auto-enqueues a wakeup for the mentioned bot.
  assert.equal(human1.json.wakeupsQueued.length, 1);
  assert.equal(human1.json.wakeupsQueued[0].botId, "bot_a");
  assert.equal(human1.json.wakeupsQueued[0].decision, "proceed");

  // ---- Agent relay: hop 1, hop 2 allowed; hop 3 reaches maxAgentHops → pause ---
  const hop1 = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_a", senderName: "BotA", content: "@BotB 第一步交给你", hopCount: 1 },
  });
  assert.equal(hop1.status, 201, hop1.text);
  assert.deepEqual(hop1.json.wakeTargets, ["m_b"]);
  assert.equal(hop1.json.relayPaused, false);
  assert.equal(hop1.json.loopGuard.allowed, true);
  assert.equal(hop1.json.wakeupsQueued[0].botId, "bot_b");

  const hop2 = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_b", senderName: "BotB", content: "@BotA 第二步轮到你了", hopCount: 2 },
  });
  assert.equal(hop2.status, 201, hop2.text);
  assert.deepEqual(hop2.json.wakeTargets, ["m_a"]);
  assert.equal(hop2.json.relayPaused, false);

  // Hop 3 == maxAgentHops → circuit breaker trips: system notice + no wake targets.
  const hop3 = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_a", senderName: "BotA", content: "@BotB 第三步", hopCount: 3 },
  });
  assert.equal(hop3.status, 201, hop3.text);
  assert.equal(hop3.json.relayPaused, true);
  assert.deepEqual(hop3.json.wakeTargets, []);
  assert.equal(hop3.json.wakeupsQueued.length, 0);

  const pausedRoom = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop");
  assert.equal(pausedRoom.json.room.relayPaused, true);
  assert.equal(pausedRoom.json.room.relayPauseReason, "max_agent_hops");

  // While paused, further agent posts never wake anyone.
  const whilePaused = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_b", senderName: "BotB", content: "@BotA 还在吗", hopCount: 1 },
  });
  assert.equal(whilePaused.status, 201);
  assert.equal(whilePaused.json.relayPaused, true);
  assert.deepEqual(whilePaused.json.wakeTargets, []);

  // Messages listing includes the human, agent and system pause notice.
  const allMsgs = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop/messages?afterSeq=0");
  assert.equal(allMsgs.status, 200);
  const seqs = allMsgs.json.messages.map((m) => m.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.ok(allMsgs.json.messages.some((m) => m.senderType === "human" && m.content.includes("@BotA")));
  assert.ok(
    allMsgs.json.messages.some(
      (m) => m.senderType === "system" && /Relay paused after reaching the maximum agent hop count/.test(m.content),
    ),
  );
  const lastSeq = allMsgs.json.lastSeq;
  const afterLast = await api(rt.baseUrl, "GET", `/api/v3/rooms/room_loop/messages?afterSeq=${lastSeq}`);
  assert.equal(afterLast.status, 200);
  assert.equal(afterLast.json.messages.length, 0);

  // ---- Human sends again → humanEpoch bumps and relay resumes automatically --
  const epochBefore = (await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop")).json.room.humanEpoch;
  const human2 = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "human", senderName: "Alice", content: "@BotA 重新开始" },
  });
  assert.equal(human2.status, 201, human2.text);
  assert.equal(human2.json.relayPaused, false);
  assert.equal(human2.json.message.humanEpoch, epochBefore + 1);
  assert.deepEqual(human2.json.wakeTargets, ["m_a"]);
  const resumedRoom = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop");
  assert.equal(resumedRoom.json.room.relayPaused, false);
  assert.equal(resumedRoom.json.room.relayPauseReason, null);

  // Stale agent humanEpoch is rejected.
  const stale = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_a", senderName: "BotA", content: "@BotB 旧纪元消息", hopCount: 1, humanEpoch: 1 },
  });
  assert.equal(stale.status, 201);
  assert.equal(stale.json.rejected, true);
  assert.equal(stale.json.reason, "stale_human_epoch");
  assert.deepEqual(stale.json.wakeTargets, []);

  // Loop guard low-info ping-pong gate suppresses the wake target.
  const lowInfo = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/messages", {
    body: { senderType: "agent", senderMemberId: "m_a", senderName: "BotA", content: "@BotB 收到", hopCount: 1 },
  });
  assert.equal(lowInfo.status, 201);
  assert.equal(lowInfo.json.loopGuard.allowed, false);
  assert.equal(lowInfo.json.loopGuard.reason, "low_info_ping_pong");
  assert.deepEqual(lowInfo.json.wakeTargets, []);

  // ---- Incremental member context ------------------------------------------
  const ctx1 = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop/context/m_a");
  assert.equal(ctx1.status, 200, ctx1.text);
  assert.equal(ctx1.json.memberId, "m_a");
  assert.equal(ctx1.json.rosterIncluded, true);
  assert.equal(ctx1.json.memoryIncluded, true);
  assert.ok(Array.isArray(ctx1.json.messages) && ctx1.json.messages.length > 0);
  assert.ok(ctx1.json.context.includes("ROSTER"));
  // After lastSeq: human2 (+1) and lowInfo (+1) were persisted; the rejected stale post was not.
  assert.equal(ctx1.json.nextSeq, lastSeq + 2);
  const ctx2 = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop/context/m_a");
  assert.equal(ctx2.status, 200);
  // Roster is always included on follow-up wakes so members retain active handles/roles.
  assert.equal(ctx2.json.rosterIncluded, true);
  assert.equal(ctx2.json.memoryIncluded, false);
  assert.deepEqual(ctx2.json.messages, []);

  // ---- Room memory optimistic lock -----------------------------------------
  const memPatch = await api(rt.baseUrl, "PATCH", "/api/v3/rooms/room_loop/memory", {
    body: { expectedVersion: 1, memoryMd: "# Room Memory\n- 契约先行" },
  });
  assert.equal(memPatch.status, 200, memPatch.text);
  assert.equal(memPatch.json.memoryVersion, 2);
  assert.equal(memPatch.json.memoryMd, "# Room Memory\n- 契约先行");
  const memConflict = await api(rt.baseUrl, "PATCH", "/api/v3/rooms/room_loop/memory", {
    body: { expectedVersion: 1, memoryMd: "stale write" },
  });
  assert.equal(memConflict.status, 409);
  assert.equal(memConflict.json.code, "MEMORY_VERSION_CONFLICT");
  const memTooLarge = await api(rt.baseUrl, "PATCH", "/api/v3/rooms/room_loop/memory", {
    body: { expectedVersion: 2, memoryMd: "x".repeat(70 * 1024) },
  });
  assert.equal(memTooLarge.status, 413);
  assert.equal(memTooLarge.json.code, "MEMORY_TOO_LARGE");

  // ---- Stop relay bumps relayGeneration and pauses ---------------------------
  const genBefore = (await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop")).json.room.relayGeneration;
  const stopped = await api(rt.baseUrl, "POST", "/api/v3/rooms/room_loop/stop");
  assert.equal(stopped.status, 200, stopped.text);
  assert.equal(stopped.json.relayPaused, true);
  assert.equal(stopped.json.relayPauseReason, "stopped");
  assert.equal(stopped.json.relayGeneration, genBefore + 1);

  // Unknown member context → 404.
  const ctxMissing = await api(rt.baseUrl, "GET", "/api/v3/rooms/room_loop/context/m_missing");
  assert.equal(ctxMissing.status, 404);
  assert.equal(ctxMissing.json.code, "MEMBER_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// 5. DAG task graph → auto-unlock + Kanban column flow + reservations + unfreeze
// ---------------------------------------------------------------------------

test("task DAG: A→B dependency, claim/submit/review A unlocks B, Kanban flows, reservations & unfreeze", async (t) => {
  const rt = await startRuntime({});
  t.after(() => rt.close());

  // Create tasks A and B.
  const taskA = await api(rt.baseUrl, "POST", "/api/v3/tasks", {
    body: { taskId: "task_A", title: "Build API", spec: "router endpoints", priority: 10 },
  });
  assert.equal(taskA.status, 201, taskA.text);
  assert.equal(taskA.json.task.status, "planned");
  const taskB = await api(rt.baseUrl, "POST", "/api/v3/tasks", {
    body: { taskId: "task_B", title: "Ship docs", priority: 20 },
  });
  assert.equal(taskB.status, 201, taskB.text);
  const dupTask = await api(rt.baseUrl, "POST", "/api/v3/tasks", { body: { taskId: "task_A", title: "Dup" } });
  assert.equal(dupTask.status, 409);
  assert.equal(dupTask.json.code, "TASK_EXISTS");

  // B depends on A (A → B).
  const dep = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_B/dependencies", {
    body: { dependsOnId: "task_A", depType: "blocks" },
  });
  assert.equal(dep.status, 201, dep.text);
  assert.equal(dep.json.dependency.sourceId, "task_B");
  assert.equal(dep.json.dependency.dependsOnId, "task_A");
  assert.equal(dep.json.dependency.depType, "blocks");

  // Reverse edge creates a cycle → 409.
  const cycle = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/dependencies", {
    body: { dependsOnId: "task_B" },
  });
  assert.equal(cycle.status, 409);
  assert.equal(cycle.json.code, "DEPENDENCY_CYCLE");
  const selfDep = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/dependencies", {
    body: { dependsOnId: "task_A" },
  });
  assert.equal(selfDep.status, 400);
  assert.equal(selfDep.json.code, "SELF_DEPENDENCY");

  // Ready list only contains A; B is blocked by an unmet dependency.
  const ready0 = await api(rt.baseUrl, "GET", "/api/v3/tasks/ready");
  assert.equal(ready0.status, 200);
  assert.deepEqual(ready0.json.tasks.map((x) => x.task_id), ["task_A"]);

  // Claiming B before A completes is rejected.
  const claimBTooEarly = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_B/claim", {
    body: { workerId: "worker-2" },
  });
  assert.equal(claimBTooEarly.status, 409);
  assert.equal(claimBTooEarly.json.code, "DEPENDENCIES_NOT_MET");
  assert.deepEqual(claimBTooEarly.json.details.unmetTaskIds, ["task_A"]);

  // Kanban: both planned tasks sit in building.
  const board0 = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.equal(board0.status, 200);
  for (const col of ["building", "validating", "needs_review", "ready", "archive"]) {
    assert.ok(Array.isArray(board0.json[col]), `kanban column ${col} missing`);
  }
  assert.deepEqual(board0.json.building.map((x) => x.task_id).sort(), ["task_A", "task_B"]);

  // ---- Claim A → in_progress ------------------------------------------------
  const claimed = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/claim", { body: { workerId: "worker-1" } });
  assert.equal(claimed.status, 200, claimed.text);
  assert.equal(claimed.json.task.status, "in_progress");
  assert.equal(claimed.json.task.assignee, "worker-1");
  assert.equal(claimed.json.task.claim_epoch, 1);
  const board1 = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.deepEqual(board1.json.building.map((x) => x.task_id).sort(), ["task_A", "task_B"]);

  // ---- Submit A → submitted → needs_review column ----------------------------
  const submitted = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/submit", {
    body: {
      workerId: "worker-1",
      submissionId: "sub_A_1",
      summary: "API router ready",
      deliverables: ["apps/w9-gateway/v3/router.mjs"],
      conclusions: ["all endpoints wired"],
    },
  });
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal(submitted.json.task.status, "submitted");
  assert.equal(submitted.json.task.submission_id, "sub_A_1");
  const board2 = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.deepEqual(board2.json.needs_review.map((x) => x.task_id), ["task_A"]);
  assert.deepEqual(board2.json.building.map((x) => x.task_id), ["task_B"]);

  // Self-review is rejected.
  const selfReview = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/review", {
    body: { reviewerId: "worker-1", submissionId: "sub_A_1", approve: true },
  });
  assert.equal(selfReview.status, 400);
  assert.equal(selfReview.json.code, "SELF_REVIEW");

  // Submission fence mismatch → 409.
  const wrongFence = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/review", {
    body: { reviewerId: "lead-1", reviewerRole: "operator-ui", submissionId: "sub_A_wrong", approve: true },
  });
  assert.equal(wrongFence.status, 409);
  assert.equal(wrongFence.json.code, "SUBMISSION_ID_MISMATCH");

  // Approve A → completed, B newly unblocked.
  const approved = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_A/review", {
    body: { reviewerId: "lead-1", reviewerRole: "operator-ui", submissionId: "sub_A_1", approve: true, reason: "lgtm" },
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.task.status, "completed");
  assert.deepEqual(approved.json.newlyUnblockedTaskIds, ["task_B"]);

  // Kanban: A archived, B still building but now ready to claim.
  const board3 = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.deepEqual(board3.json.archive.map((x) => x.task_id), ["task_A"]);
  assert.deepEqual(board3.json.needs_review, []);

  // Ready list now exposes B.
  const ready1 = await api(rt.baseUrl, "GET", "/api/v3/tasks/ready");
  assert.deepEqual(ready1.json.tasks.map((x) => x.task_id), ["task_B"]);

  // ---- B claim → submit → reject (revision) → verify rework column -----------
  const claimB = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_B/claim", { body: { workerId: "worker-2" } });
  assert.equal(claimB.status, 200, claimB.text);
  assert.equal(claimB.json.task.status, "in_progress");
  const submitB = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_B/submit", {
    body: { workerId: "worker-2", submissionId: "sub_B_1", summary: "docs v1" },
  });
  assert.equal(submitB.status, 200);
  const rejectB = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_B/review", {
    body: { reviewerId: "lead-1", submissionId: "sub_B_1", approve: false, reason: "needs examples" },
  });
  assert.equal(rejectB.status, 200);
  assert.equal(rejectB.json.task.status, "revision");
  const board4 = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.ok(board4.json.building.some((x) => x.task_id === "task_B"), "revision task returns to building");

  // ---- Freeze / unfreeze with human approval ---------------------------------
  const taskC = await api(rt.baseUrl, "POST", "/api/v3/tasks", { body: { taskId: "task_C", title: "Ambiguous task" } });
  assert.equal(taskC.status, 201);
  for (let i = 0; i < 3; i++) rt.runtime.taskGraph.recordAttentionStall("task_C", { reason: "unanswered" });
  const boardFrozen = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.ok(boardFrozen.json.archive.some((x) => x.task_id === "task_C"), "frozen task moves to archive column");

  // Non-human role cannot unfreeze.
  const botUnfreeze = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_C/unfreeze", {
    body: { approvalId: "apr_whatever", humanActor: { id: "bot_x", role: "bot-run" } },
  });
  assert.equal(botUnfreeze.status, 403);
  assert.equal(botUnfreeze.json.code, "HUMAN_ACTOR_REQUIRED");
  // Missing approvalId → 400.
  const noApproval = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_C/unfreeze", { body: {} });
  assert.equal(noApproval.status, 400);
  assert.equal(noApproval.json.code, "APPROVAL_REQUIRED");

  // Approval referenced by unfreeze must be allowed, not merely pending.
  const unfreezeApproval = await api(rt.baseUrl, "POST", "/api/v3/approvals", {
    body: { kind: "task.unfreeze", botKey: "bot_x", sourceSessionKey: "sess_task_c", taskId: "task_C", actionPayload: { taskId: "task_C" } },
  });
  assert.equal(unfreezeApproval.status, 201, unfreezeApproval.text);
  const unfreezeAprId = unfreezeApproval.json.approval.approvalId;
  const pendingUnfreeze = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_C/unfreeze", {
    body: { approvalId: unfreezeAprId },
  });
  assert.equal(pendingUnfreeze.status, 409);
  assert.equal(pendingUnfreeze.json.code, "APPROVAL_NOT_ALLOWED");

  // Approve it, then unfreeze with the human operator identity.
  const approveUnfreeze = await api(rt.baseUrl, "POST", `/api/v3/approvals/${unfreezeAprId}/decide`, {
    body: { decision: "allow-once", resolvedBy: "alice", resolvedRole: "operator-ui" },
  });
  assert.equal(approveUnfreeze.status, 200, approveUnfreeze.text);
  const unfrozen = await api(rt.baseUrl, "POST", "/api/v3/tasks/task_C/unfreeze", {
    body: { approvalId: unfreezeAprId },
  });
  assert.equal(unfrozen.status, 200, unfrozen.text);
  assert.equal(unfrozen.json.task.decision_status, "open");
  assert.equal(unfrozen.json.task.stall_count, 0);
  const boardUnfrozen = await api(rt.baseUrl, "GET", "/api/v3/board/kanban");
  assert.ok(boardUnfrozen.json.building.some((x) => x.task_id === "task_C"), "unfrozen task returns to building");

  // ---- File reservations ------------------------------------------------------
  const reservation = await api(rt.baseUrl, "POST", "/api/v3/reservations", {
    body: { holderId: "worker-1", pathPattern: "apps/w9-gateway/v3/router.mjs", exclusive: true, reason: "edit" },
  });
  assert.equal(reservation.status, 201, reservation.text);
  assert.ok(reservation.json.reservationId);
  assert.equal(reservation.json.holderId, "worker-1");
  assert.equal(reservation.json.reservation.pathPattern, "apps/w9-gateway/v3/router.mjs");
  const reservations = await api(rt.baseUrl, "GET", "/api/v3/reservations?projectId=default");
  assert.equal(reservations.status, 200);
  assert.ok(reservations.json.reservations.some((r) => r.reservationId === reservation.json.reservationId));
  const badReservation = await api(rt.baseUrl, "POST", "/api/v3/reservations", {
    body: { holderId: "", pathPattern: "x" },
  });
  assert.equal(badReservation.status, 400);
  assert.equal(badReservation.json.code, "HOLDER_ID_REQUIRED");
});

// ---------------------------------------------------------------------------
// 6. Bi-temporal memory + soft invalidation + as-of history + worker proposals
// ---------------------------------------------------------------------------

test("bi-temporal memory: soft invalidation, as-of history reconstruction, team recall and proposal approval", async (t) => {
  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const rt = await startRuntime({ now: () => clock });
  t.after(() => rt.close());
  const ns = "bot:memory_bot";

  const t0 = new Date(clock).toISOString();
  const v1 = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: { namespace: ns, subject: "user", predicate: "drink", value: "latte", factText: "用户偏好拿铁咖啡", sourceRef: "msg-1" },
  });
  assert.equal(v1.status, 201, v1.text);
  const v1Id = v1.json.fact.id;
  assert.equal(v1.json.deduped, false);
  assert.equal(v1.json.fact.valid_at, t0);
  assert.equal(v1.json.fact.status, "active");

  // Advance 5 days → supersede with explicitSupersede (soft invalidation only).
  clock += 5 * DAY_MS;
  const t1 = new Date(clock).toISOString();
  const v2 = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: {
      namespace: ns,
      subject: "user",
      predicate: "drink",
      value: "americano",
      factText: "用户现在偏好美式咖啡",
      sourceRef: "msg-2",
      explicitSupersede: true,
    },
  });
  assert.equal(v2.status, 201, v2.text);
  const v2Id = v2.json.fact.id;
  assert.equal(v2.json.deduped, false);
  assert.deepEqual(v2.json.supersededIds, [v1Id]);

  // Old row is still stored (soft invalidation), with bi-temporal bounds applied.
  const oldRow = rt.runtime.memory.getFact(v1Id);
  assert.ok(oldRow, "superseded fact must not be physically deleted");
  assert.equal(oldRow.status, "superseded");
  assert.equal(oldRow.invalid_at, t1);
  assert.equal(oldRow.superseded_by, v2Id);
  assert.equal(oldRow.valid_at, t0);

  // Advance 5 more days → third supersede.
  clock += 5 * DAY_MS;
  const t2 = new Date(clock).toISOString();
  const v3 = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: {
      namespace: ns,
      subject: "user",
      predicate: "drink",
      value: "mocha",
      factText: "用户改喝摩卡咖啡",
      sourceRef: "msg-3",
      explicitSupersede: true,
    },
  });
  assert.equal(v3.status, 201, v3.text);
  const v3Id = v3.json.fact.id;
  assert.deepEqual(v3.json.supersededIds, [v2Id]);

  // Active view: only the latest fact; query filter applies.
  const active = await api(rt.baseUrl, "GET", `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`);
  assert.equal(active.status, 200, active.text);
  assert.deepEqual(active.json.facts.map((f) => f.id), [v3Id]);
  const activeQ = await api(rt.baseUrl, "GET", `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}&q=${encodeURIComponent("摩卡")}`);
  assert.equal(activeQ.status, 200);
  assert.deepEqual(activeQ.json.facts.map((f) => f.id), [v3Id]);

  // As-of history reconstruction.
  const asOfT0 = await api(rt.baseUrl, "GET", `/api/v3/memory/as-of?namespace=${encodeURIComponent(ns)}&atIso=${encodeURIComponent(t0)}`);
  assert.equal(asOfT0.status, 200, asOfT0.text);
  assert.deepEqual(asOfT0.json.facts.map((f) => f.id), [v1Id]);
  const asOfBeforeT1 = await api(
    rt.baseUrl,
    "GET",
    `/api/v3/memory/as-of?namespace=${encodeURIComponent(ns)}&atIso=${encodeURIComponent(new Date(Date.parse(t0) + 2 * DAY_MS).toISOString())}`,
  );
  assert.deepEqual(asOfBeforeT1.json.facts.map((f) => f.id), [v1Id]);
  const asOfT1 = await api(rt.baseUrl, "GET", `/api/v3/memory/as-of?namespace=${encodeURIComponent(ns)}&atIso=${encodeURIComponent(t1)}`);
  assert.deepEqual(asOfT1.json.facts.map((f) => f.id), [v2Id]);
  const asOfT2 = await api(rt.baseUrl, "GET", `/api/v3/memory/as-of?namespace=${encodeURIComponent(ns)}&atIso=${encodeURIComponent(t2)}`);
  assert.deepEqual(asOfT2.json.facts.map((f) => f.id), [v3Id]);

  // Invalid inputs → 400 MEMORY_INVALID_INPUT.
  const badAsOf = await api(rt.baseUrl, "GET", `/api/v3/memory/as-of?namespace=${encodeURIComponent(ns)}&atIso=not-a-date`);
  assert.equal(badAsOf.status, 400);
  assert.equal(badAsOf.json.code, "MEMORY_INVALID_INPUT");
  const noNs = await api(rt.baseUrl, "GET", "/api/v3/memory/active");
  assert.equal(noNs.status, 400);
  assert.equal(noNs.json.code, "MEMORY_INVALID_INPUT");

  // Credential-like facts are rejected.
  const secretFact = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: { namespace: ns, subject: "user", predicate: "auth", value: "x", factText: "Authorization: Bearer shorttoken123456" },
  });
  assert.equal(secretFact.status, 422);
  assert.equal(secretFact.json.code, "MEMORY_SECRET_REJECTED");
  // Read-only namespace is rejected.
  const readonly = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: { namespace: "global_readonly", subject: "x", predicate: "y", value: "z", factText: "不应写入" },
  });
  assert.equal(readonly.status, 403);
  assert.equal(readonly.json.code, "MEMORY_READONLY_NAMESPACE");

  // Team fact becomes recallable via includeTeam.
  const teamFact = await api(rt.baseUrl, "POST", "/api/v3/memory/remember", {
    body: { namespace: "team:w9", visibility: "team", subject: "团队", predicate: "规范", value: "契约先行", factText: "团队规范：契约先行" },
  });
  assert.equal(teamFact.status, 201, teamFact.text);
  const withTeam = await api(
    rt.baseUrl,
    "GET",
    `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}&includeTeam=${encodeURIComponent("team:w9")}`,
  );
  assert.equal(withTeam.status, 200);
  const ids = withTeam.json.facts.map((f) => f.id);
  assert.ok(ids.includes(v3Id));
  assert.ok(ids.includes(teamFact.json.fact.id));
  assert.ok(!ids.includes(v1Id));

  // ---- Worker proposals: isolated until approved ----------------------------
  const prop1 = await api(rt.baseUrl, "POST", "/api/v3/memory/proposals", {
    body: { namespace: ns, branchId: "worker-1", subject: "部署", predicate: "窗口", value: "周四晚", factText: "部署窗口为周四晚", sourceRef: "worker:1" },
  });
  assert.equal(prop1.status, 201, prop1.text);
  const prop1Id = prop1.json.id;
  assert.equal(prop1.json.status, "pending");
  const prop2 = await api(rt.baseUrl, "POST", "/api/v3/memory/proposals", {
    body: { namespace: ns, branchId: "worker-2", subject: "部署", predicate: "窗口", value: "周末", factText: "部署窗口为周末", sourceRef: "worker:2" },
  });
  assert.equal(prop2.status, 201, prop2.text);
  const prop2Id = prop2.json.id;

  const pendingProps = await api(rt.baseUrl, "GET", `/api/v3/memory/proposals?namespace=${encodeURIComponent(ns)}&status=pending`);
  assert.equal(pendingProps.status, 200);
  // Both proposals share the frozen clock timestamp, so ties are ordered by id.
  assert.deepEqual(
    pendingProps.json.proposals.map((p) => p.id).sort(),
    [prop1Id, prop2Id].sort(),
  );

  // Proposal text is NOT visible in active memory before approval.
  const activeBefore = await api(rt.baseUrl, "GET", `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`);
  assert.ok(!activeBefore.json.facts.some((f) => String(f.fact_text).includes("周四晚")));

  // Reject the second proposal, then reject again → 409 already decided.
  const rejected = await api(rt.baseUrl, "POST", `/api/v3/memory/proposals/${prop2Id}/decide`, {
    body: { accept: false, reason: "证据不足", reviewer: "alice" },
  });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.json.status, "rejected");
  assert.equal(rejected.json.accepted, false);
  const rejectedAgain = await api(rt.baseUrl, "POST", `/api/v3/memory/proposals/${prop2Id}/decide`, {
    body: { accept: true },
  });
  assert.equal(rejectedAgain.status, 409);
  assert.equal(rejectedAgain.json.code, "MEMORY_PROPOSAL_ALREADY_DECIDED");

  // Accept the first → becomes an active fact.
  const accepted = await api(rt.baseUrl, "POST", `/api/v3/memory/proposals/${prop1Id}/decide`, {
    body: { accept: true, reason: "验证通过", reviewer: "alice" },
  });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.status, "accepted");
  assert.equal(accepted.json.accepted, true);
  assert.equal(accepted.json.namespace, ns);
  assert.ok(accepted.json.factId);
  const activeAfter = await api(rt.baseUrl, "GET", `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`);
  assert.ok(activeAfter.json.facts.some((f) => f.id === accepted.json.factId && String(f.fact_text).includes("周四晚")));

  const missingProposal = await api(rt.baseUrl, "POST", "/api/v3/memory/proposals/prop_missing/decide", { body: { accept: true } });
  assert.equal(missingProposal.status, 404);
  assert.equal(missingProposal.json.code, "MEMORY_PROPOSAL_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// 7. Agent card + A2A task machine + federation peers + multi-IM inbound dedup
// ---------------------------------------------------------------------------

test("agent-card, A2A message:send / get / cancel, peers and multi-IM inbound dedup", async (t) => {
  const rt = await startRuntime({
    localHostName: "it-mini",
    localFingerprint: "fp-it-local",
    signingSecret: "it-card-secret",
  });
  t.after(() => rt.close());

  // One bot so the agent card exposes a skill.
  const bot = await api(rt.baseUrl, "POST", "/api/v3/bots", { body: { botId: "bot_a2a", name: "A2A Bot", role: "researcher" } });
  assert.equal(bot.status, 201, bot.text);

  // ---- Agent card -----------------------------------------------------------
  const card = await api(rt.baseUrl, "GET", "/.well-known/agent-card.json");
  assert.equal(card.status, 200, card.text);
  assert.equal(card.json.name, "it-mini");
  assert.equal(card.json.url, rt.baseUrl);
  assert.equal(card.json.version, "3.0.0");
  assert.equal(card.json.fingerprint, "fp-it-local");
  assert.ok(card.json.skills.some((s) => s.id === "bot_a2a" && s.name === "A2A Bot"));
  assert.equal(card.json.signature.alg, "HMAC-SHA256-JCS");
  assert.equal(verifyAgentCardSignature(card.json, "it-card-secret"), true);
  assert.equal(verifyAgentCardSignature(card.json, "wrong-secret"), false);

  // ---- A2A message:send (flat) ---------------------------------------------
  const sent = await api(rt.baseUrl, "POST", "/a2a/message:send", {
    body: { taskId: "a2a_task_1", targetBotId: "bot_a2a", sourcePeerId: "peer-remote", message: "请整理周报" },
  });
  assert.equal(sent.status, 201, sent.text);
  const task1 = sent.json.task;
  assert.equal(task1.taskId, "a2a_task_1");
  assert.equal(task1.state, "submitted");
  assert.equal(task1.targetBotId, "bot_a2a");
  assert.equal(task1.sourcePeerId, "peer-remote");
  assert.equal(task1.messages.length, 1);
  assert.equal(task1.messages[0].parts[0].text, "请整理周报");
  assert.equal(task1.webhookSecret, undefined, "webhook secret must never be exposed");
  const contextId = task1.contextId;

  const fetched = await api(rt.baseUrl, "GET", "/a2a/tasks/a2a_task_1");
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.task.taskId, "a2a_task_1");
  assert.equal(fetched.json.task.state, "submitted");

  // ---- A2A JSON-RPC follow-up message ---------------------------------------
  const rpcFollowUp = await api(rt.baseUrl, "POST", "/a2a/message:send", {
    body: {
      jsonrpc: "2.0",
      id: "rpc-1",
      method: "message/send",
      params: {
        message: {
          messageId: "msg-2",
          role: "user",
          parts: [{ type: "text", text: "补充 Q4 数据" }],
          taskId: "a2a_task_1",
          contextId,
        },
        configuration: { blocking: false },
        metadata: { targetBotId: "bot_a2a" },
      },
    },
  });
  assert.equal(rpcFollowUp.status, 201, rpcFollowUp.text);
  assert.equal(rpcFollowUp.json.jsonrpc, "2.0");
  assert.equal(rpcFollowUp.json.id, "rpc-1");
  assert.equal(rpcFollowUp.json.result.task.taskId, "a2a_task_1");
  assert.equal(rpcFollowUp.json.result.task.generation, 2);
  assert.equal(rpcFollowUp.json.result.task.messages.length, 2);
  assert.equal(rpcFollowUp.json.result.task.contextId, contextId);

  // Missing target bot on a brand new task → 400; missing message → 400.
  const noTarget = await api(rt.baseUrl, "POST", "/a2a/message:send", { body: { message: "hi" } });
  assert.equal(noTarget.status, 400);
  assert.equal(noTarget.json.code, "TARGET_BOT_REQUIRED");
  const noMessage = await api(rt.baseUrl, "POST", "/a2a/message:send", { body: { targetBotId: "bot_a2a" } });
  assert.equal(noMessage.status, 400);
  assert.equal(noMessage.json.code, "MESSAGE_REQUIRED");

  // ---- Cancel (colon suffix) → terminal, immutable --------------------------
  const canceled = await api(rt.baseUrl, "POST", "/a2a/tasks/a2a_task_1:cancel", { body: { reason: "canceled" } });
  assert.equal(canceled.status, 200, canceled.text);
  assert.equal(canceled.json.task.state, "canceled");
  assert.equal(canceled.json.task.closureReason, "canceled");
  const afterCancel = await api(rt.baseUrl, "POST", "/a2a/message:send", {
    body: { taskId: "a2a_task_1", message: "too late" },
  });
  assert.equal(afterCancel.status, 409);
  assert.equal(afterCancel.json.code, "TASK_TERMINAL");
  const missingTask = await api(rt.baseUrl, "GET", "/a2a/tasks/a2a_task_missing");
  assert.equal(missingTask.status, 404);
  assert.equal(missingTask.json.code, "TASK_NOT_FOUND");

  // ---- Federation peers ------------------------------------------------------
  const peer = await api(rt.baseUrl, "POST", "/api/v3/peers", {
    body: {
      environmentId: "env-remote-1",
      label: "Remote Mini",
      endpointUrl: "http://100.64.0.9:8787",
      peerFingerprint: "fp-remote-1",
      skills: ["research", "sync"],
    },
  });
  assert.equal(peer.status, 201, peer.text);
  assert.equal(peer.json.environmentId, "env-remote-1");
  assert.equal(peer.json.pairingRevision, 1);
  assert.equal(peer.json.status, "active");
  assert.deepEqual(peer.json.skills, ["research", "sync"]);
  const peers = await api(rt.baseUrl, "GET", "/api/v3/peers");
  assert.equal(peers.status, 200);
  assert.ok(peers.json.peers.some((p) => p.environmentId === "env-remote-1"));
  const badPeer = await api(rt.baseUrl, "POST", "/api/v3/peers", { body: { environmentId: "env-bad" } });
  assert.equal(badPeer.status, 400);
  assert.equal(badPeer.json.code, "INVALID_PEER_PARAMS");

  // ---- Multi-IM channel instance (credentials redacted) ---------------------
  const channel = await api(rt.baseUrl, "POST", "/api/v3/channels/instances", {
    body: {
      instanceId: "feishu-main",
      channelType: "feishu",
      boundAgentId: "bot_a2a",
      name: "主群飞书",
      credentials: {
        appId: "cli_app_123",
        appSecret: "super-secret-value-1234567890",
        encryptKey: "enc-key-abcdefgh",
        rogueUnlistedField: "must-not-be-stored",
      },
      members: [
        { agentId: "bot_b", name: "BotB", aliases: ["botb"] },
        { agentId: "bot_a2a", name: "A2A Bot" },
      ],
      sessionNamespace: "rnd",
    },
  });
  assert.equal(channel.status, 201, channel.text);
  const inst = channel.json.instance;
  assert.equal(inst.instanceId, "feishu-main");
  assert.equal(inst.boundAgentId, "bot_a2a");
  assert.deepEqual([...inst.credentialKeys].sort(), ["appId", "appSecret", "encryptKey"]);
  // The whole credentials object is masked in the response (belt-and-braces redaction).
  assert.equal(inst.credentials, "[REDACTED]");
  assert.ok(!channel.text.includes("super-secret-value-1234567890"), "raw credentials must never be echoed");
  assert.ok(!channel.text.includes("enc-key-abcdefgh"), "raw credentials must never be echoed");
  assert.ok(!channel.text.includes("must-not-be-stored"), "non-whitelisted credential fields must be dropped");

  // Inbound: leading @mention routes to member and cleans the text.
  const inMention = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "feishu", instanceId: "feishu-main", chatId: "oc_chat_1", messageId: "om_1", senderId: "ou_1", text: "@botb 跑一下回归" },
  });
  assert.equal(inMention.status, 200, inMention.text);
  assert.equal(inMention.json.duplicate, false);
  assert.equal(inMention.json.targetAgentId, "bot_b");
  assert.equal(inMention.json.matchedBy, "mention");
  assert.equal(inMention.json.cleanedText, "跑一下回归");
  assert.equal(inMention.json.sessionKey, "rnd:feishu-main:oc_chat_1");

  // Replaying the same messageId is deduplicated.
  const replay = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "feishu", instanceId: "feishu-main", chatId: "oc_chat_1", messageId: "om_1", senderId: "ou_1", text: "@botb 跑一下回归" },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);
  assert.equal(replay.json.targetAgentId, undefined);

  // Default bound agent when no mention matches.
  const inDefault = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "feishu", instanceId: "feishu-main", chatId: "oc_chat_1", messageId: "om_2", senderId: "ou_1", text: "@unknown_handle 日常巡检" },
  });
  assert.equal(inDefault.status, 200);
  assert.equal(inDefault.json.duplicate, false);
  assert.equal(inDefault.json.targetAgentId, "bot_a2a");
  assert.equal(inDefault.json.matchedBy, "bound_default");

  // Explicit agent id overrides mention + bound default.
  const inExplicit = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "feishu", instanceId: "feishu-main", chatId: "oc_chat_2", messageId: "om_3", senderId: "ou_2", text: "@botb hi", explicitAgentId: "bot_override" },
  });
  assert.equal(inExplicit.status, 200);
  assert.equal(inExplicit.json.targetAgentId, "bot_override");
  assert.equal(inExplicit.json.matchedBy, "explicit");

  // Error paths: unsupported channel type, unknown instance, platform mismatch.
  const unsupported = await api(rt.baseUrl, "POST", "/api/v3/channels/instances", {
    body: { instanceId: "x-1", channelType: "pager", boundAgentId: "bot_a2a" },
  });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.code, "UNSUPPORTED_CHANNEL_TYPE");
  const unknownInstance = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "feishu", instanceId: "ghost", chatId: "c", messageId: "m", text: "hi" },
  });
  assert.equal(unknownInstance.status, 404);
  assert.equal(unknownInstance.json.code, "CHANNEL_INSTANCE_NOT_FOUND");
  const mismatch = await api(rt.baseUrl, "POST", "/api/v3/channels/inbound", {
    body: { platform: "slack", instanceId: "feishu-main", chatId: "c", messageId: "m", text: "hi" },
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.code, "CHANNEL_PLATFORM_MISMATCH");
});

// ---------------------------------------------------------------------------
// 8. Optional syncAndPerf injection: delta sync (ETag/304) + metrics
// ---------------------------------------------------------------------------

test("optional syncAndPerf hook mounts incremental delta sync (ETag → 304) and metrics", async (t) => {
  let hooks = null;
  const rt = await startRuntime({
    localHostName: "it-mini",
    syncAndPerf: (runtime) => {
      const messageStore = createIncrementalMessageStore({ store: runtime.store });
      const agentPool = createKeepAliveAgentPool();
      hooks = { messageStore, agentPool };
      return { messageStore, agentPool };
    },
  });
  t.after(async () => {
    hooks?.agentPool?.destroy();
    await rt.close();
  });
  assert.ok(hooks, "syncAndPerf factory must receive the runtime");

  const status = await api(rt.baseUrl, "GET", "/api/v3/status");
  assert.equal(status.status, 200);
  assert.equal(status.json.subsystems.syncAndPerf, true);
  assert.equal(status.json.subsystems.deltaSync, true);

  hooks.messageStore.appendMessage({ botKey: "bot_sync", messageId: "m1", role: "assistant", content: "hello", metadata: { part: 1 } });
  hooks.messageStore.appendMessage({ botKey: "bot_sync", messageId: "m2", role: "assistant", content: "world" });

  const d1 = await api(rt.baseUrl, "GET", "/api/v3/bots/bot_sync/messages/delta?afterSeq=0");
  assert.equal(d1.status, 200, d1.text);
  assert.equal(d1.json.botKey, "bot_sync");
  assert.equal(d1.json.latestSeq, 2);
  assert.deepEqual(d1.json.messages.map((m) => m.messageId), ["m1", "m2"]);
  assert.deepEqual(d1.json.messages[0].metadata, { part: 1 });
  const etag = d1.headers.get("etag");
  assert.ok(etag, "delta response must carry an ETag");

  // If-None-Match + no new/updated rows → 304 with empty body.
  const future = Date.now() + 60_000;
  const d304 = await api(rt.baseUrl, "GET", `/api/v3/bots/bot_sync/messages/delta?afterSeq=2&updatedSinceMs=${future}`, {
    headers: { "If-None-Match": etag },
  });
  assert.equal(d304.status, 304);
  assert.equal(d304.text, "");

  // A new message changes the ETag → 200 with only the new row.
  hooks.messageStore.appendMessage({ botKey: "bot_sync", messageId: "m3", role: "user", content: "again" });
  const d2 = await api(rt.baseUrl, "GET", "/api/v3/bots/bot_sync/messages/delta?afterSeq=2", {
    headers: { "If-None-Match": etag },
  });
  assert.equal(d2.status, 200, d2.text);
  assert.deepEqual(d2.json.messages.map((m) => m.messageId), ["m3"]);

  // In-place patch shows up in updatedMessages for cursors after the row.
  hooks.messageStore.patchMessage({ botKey: "bot_sync", messageId: "m1", content: "hello v2", status: "final" });
  const d3 = await api(rt.baseUrl, "GET", "/api/v3/bots/bot_sync/messages/delta?afterSeq=3&updatedSinceMs=1");
  assert.equal(d3.status, 200, d3.text);
  assert.ok(d3.json.updatedMessages.some((m) => m.messageId === "m1" && m.content === "hello v2"));

  // Metrics endpoint aggregates injected pools + runtime counts.
  hooks.agentPool.recordMetric("https://cli-proxy.test/v1/chat/completions", { ttftMs: 120, totalMs: 640, ok: true });
  const metrics = await api(rt.baseUrl, "GET", "/api/v3/metrics");
  assert.equal(metrics.status, 200, metrics.text);
  assert.equal(metrics.json.metrics.agentPool.total.count, 1);
  assert.equal(metrics.json.metrics.agentPool["https://cli-proxy.test/v1/chat/completions"].p50Ms, 640);
  assert.equal(metrics.json.metrics.agentPool.total.successRate, 1);
  assert.ok(metrics.json.counts && typeof metrics.json.counts.bots === "number");
});

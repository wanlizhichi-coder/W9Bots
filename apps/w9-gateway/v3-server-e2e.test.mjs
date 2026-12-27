/**
 * W9Bots v3 — Cross-stack end-to-end tests: real `server.mjs` gateway + real
 * frontend `v3Client.ts` (Node v26 native TS stripping).
 *
 * Boots `createGatewayServer({ dataDir, v3DbPath: ":memory:" })` on an
 * ephemeral loopback port and drives every v3 flow through the same functions
 * the web UI calls, over real HTTP + SSE, then verifies clean shutdown.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createGatewayServer } from "./server.mjs";
import {
  V3GatewayError,
  claimV3Task,
  createV3Room,
  decideV3Approval,
  decideV3MemoryProposal,
  fetchIncrementalBotMessages,
  fetchV3KanbanBoard,
  getV3Room,
  listPendingApprovals,
  listV3MemoryFacts,
  listV3MemoryProposals,
  listV3RoomMessages,
  listV3Rooms,
  postV3RoomMessage,
  resetV3GatewayCache,
  reviewV3Task,
  setV3AuthToken,
  stopV3RoomRelay,
  subscribeApprovalCards,
  triggerV3MemoryDream,
  unfreezeV3Task,
  updateV3RoomMemory,
} from "../web/src/components/captains/v3Client.ts";

// ---------------------------------------------------------------------------
// Harness helpers
// ---------------------------------------------------------------------------

async function startGateway(options = {}) {
  const dataDir = options.dataDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-e2e-")));
  const server = createGatewayServer({
    dataDir,
    v3DbPath: ":memory:",
    apiKey: "",
    enableMemoryReviewer: false,
    enableOutboxRestore: false,
    ...options,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let closed = false;
  async function close({ keepDataDir = false } = {}) {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    if (!keepDataDir) await fs.rm(dataDir, { recursive: true, force: true });
  }
  return { server, baseUrl, dataDir, close };
}

async function rawApi(baseUrl, method, pathname, { body, headers = {} } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, json, text };
}

function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10, label = "condition" } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch (err) {
        reject(err);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

function resetClientAuth() {
  setV3AuthToken(null);
  resetV3GatewayCache();
}

// ---------------------------------------------------------------------------
// 1. /health + legacy bot routes regression
// ---------------------------------------------------------------------------

test("e2e: /health exposes legacy fields plus v3 status, and legacy bot routes keep working", async (t) => {
  resetClientAuth();
  const gw = await startGateway();
  t.after(() => gw.close());

  const health = await rawApi(gw.baseUrl, "GET", "/health");
  assert.equal(health.status, 200, health.text);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.version, "2.7");
  assert.ok(Array.isArray(health.json.models) && health.json.models.length > 0);
  assert.equal(typeof health.json.cliproxyKeyLoaded, "boolean");
  assert.equal(typeof health.json.outboxPending, "number");
  assert.deepEqual(health.json.v3, { enabled: true, authMode: "permissive" });
  assert.ok(gw.server.v3Runtime, "server.v3Runtime must be mounted");

  // Legacy bot CRUD is untouched by the v3 mount.
  const botKey = "env-e2e:thread-legacy";
  const enc = encodeURIComponent(botKey);
  const init = await rawApi(gw.baseUrl, "GET", `/api/bots/${enc}`);
  assert.equal(init.status, 200, init.text);
  assert.equal(init.json.bot.model, "gpt-6.2-sol");
  assert.deepEqual(init.json.bot.messages, []);

  const patched = await rawApi(gw.baseUrl, "PATCH", `/api/bots/${enc}`, {
    body: { model: "gpt-6.1-sol", addMemory: "保持简洁" },
  });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.bot.model, "gpt-6.1-sol");
  assert.deepEqual(patched.json.bot.memory, ["保持简洁"]);

  const posted = await rawApi(gw.baseUrl, "POST", `/api/bots/${enc}/messages`, {
    body: { id: "legacy-m1", role: "user", content: "hello legacy" },
  });
  assert.equal(posted.status, 200, posted.text);
  assert.ok(posted.json.bot.messages.some((m) => m.id === "legacy-m1"));

  // v3 surface is live on the same server.
  const status = await rawApi(gw.baseUrl, "GET", "/api/v3/status");
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.authMode, "permissive");
  assert.equal(status.json.subsystems.syncAndPerf, true);
  assert.equal(status.json.subsystems.deltaSync, true);
});

test("e2e: enableV3=false explicitly disables the v3 mount while legacy stays up", async (t) => {
  const gw = await startGateway({ enableV3: false });
  t.after(() => gw.close());

  const health = await rawApi(gw.baseUrl, "GET", "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(health.json.v3, { enabled: false, authMode: "permissive" });
  assert.equal(gw.server.v3Runtime, null);
  assert.equal((await rawApi(gw.baseUrl, "GET", "/api/v3/status")).status, 404);
  assert.equal((await rawApi(gw.baseUrl, "GET", "/health")).status, 200);
});

// ---------------------------------------------------------------------------
// 2. Incremental bot messages delta sync (v3Client.fetchIncrementalBotMessages)
// ---------------------------------------------------------------------------

test("e2e: incremental bot messages delta via v3Client (etag → 304 → afterSeq increment; chat mirroring)", async (t) => {
  resetClientAuth();
  const mock = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "你好，来自 mock" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mock.close(() => resolve())));

  const gw = await startGateway({
    apiKey: "test-key",
    cliproxyBase: `http://127.0.0.1:${mock.address().port}`,
  });
  t.after(() => gw.close());

  const botKey = "env-e2e:thread-delta";
  const enc = encodeURIComponent(botKey);
  const opts = { baseUrl: gw.baseUrl };

  // Write one message through the legacy route → mirrored into the incremental store.
  const first = await rawApi(gw.baseUrl, "POST", `/api/bots/${enc}/messages`, {
    body: { id: "m-user-1", role: "user", content: "hello one" },
  });
  assert.equal(first.status, 200, first.text);

  // First pull: full snapshot + etag + nextSeq.
  const d1 = await fetchIncrementalBotMessages(botKey, opts);
  assert.equal(d1.notModified, false);
  assert.ok(d1.etag, "first pull must return an ETag");
  assert.equal(d1.latestSeq, 1);
  assert.equal(d1.messages.length, 1);
  assert.equal(d1.messages[0].messageId, "m-user-1");
  assert.equal(d1.messages[0].content, "hello one");
  assert.equal(d1.messages[0].seq, 1);
  assert.deepEqual(d1.updatedMessages, []);

  // Raw response shape as well: { botKey, messages, updatedMessages, nextSeq, etag }.
  const rawDelta = await rawApi(gw.baseUrl, "GET", `/api/bots/${enc}/messages?afterSeq=0`);
  assert.equal(rawDelta.status, 200, rawDelta.text);
  assert.equal(rawDelta.json.botKey, botKey);
  assert.equal(rawDelta.json.nextSeq, 1);
  assert.equal(rawDelta.json.etag, d1.etag);
  assert.deepEqual(rawDelta.json.messages.map((m) => m.messageId), ["m-user-1"]);

  // Same etag + no newer rows → 304 Not Modified.
  const futureMs = Date.now() + 60_000;
  const d304 = await fetchIncrementalBotMessages(botKey, {
    ...opts,
    afterSeq: d1.latestSeq,
    updatedSinceMs: futureMs,
    etag: d1.etag,
  });
  assert.equal(d304.notModified, true);
  assert.equal(d304.etag, d1.etag);
  assert.deepEqual(d304.messages, []);
  assert.deepEqual(d304.updatedMessages, []);
  assert.equal(d304.latestSeq, 1);

  // The `sinceUpdatedAtMs` alias + If-None-Match also yields 304 with ETag header.
  const raw304 = await rawApi(
    gw.baseUrl,
    "GET",
    `/api/bots/${enc}/messages?afterSeq=1&sinceUpdatedAtMs=${futureMs}`,
    { headers: { "If-None-Match": d1.etag } },
  );
  assert.equal(raw304.status, 304);
  assert.equal(raw304.text, "");
  assert.equal(raw304.headers.get("etag"), d1.etag);

  // Append a new message → afterSeq pull returns only the increment.
  const second = await rawApi(gw.baseUrl, "POST", `/api/bots/${enc}/messages`, {
    body: { id: "m-user-2", role: "user", content: "hello two" },
  });
  assert.equal(second.status, 200, second.text);

  const d2 = await fetchIncrementalBotMessages(botKey, {
    ...opts,
    afterSeq: d1.latestSeq,
    updatedSinceMs: futureMs,
    etag: d1.etag,
  });
  assert.equal(d2.notModified, false);
  assert.notEqual(d2.etag, d1.etag);
  assert.equal(d2.latestSeq, 2);
  assert.deepEqual(d2.messages.map((m) => m.messageId), ["m-user-2"]);
  assert.equal(d2.messages[0].seq, 2);

  // Idempotent re-post of an existing message id must not create a new seq.
  const dup = await rawApi(gw.baseUrl, "POST", `/api/bots/${enc}/messages`, {
    body: { id: "m-user-2", role: "user", content: "hello two" },
  });
  assert.equal(dup.status, 200, dup.text);
  const d2again = await fetchIncrementalBotMessages(botKey, { ...opts, afterSeq: 2, updatedSinceMs: futureMs });
  assert.equal(d2again.latestSeq, 2);
  assert.deepEqual(d2again.messages, []);

  // Chat turn: both persisted messages (user + assistant) are mirrored best-effort.
  const chatRes = await fetch(`${gw.baseUrl}/api/bots/${enc}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hello chat" }),
  });
  assert.equal(chatRes.status, 200);
  const chatSse = await chatRes.text();
  assert.match(chatSse, /event: done/);

  const d3 = await fetchIncrementalBotMessages(botKey, { ...opts, afterSeq: 2, updatedSinceMs: futureMs });
  assert.equal(d3.messages.length, 2, JSON.stringify(d3.messages));
  assert.equal(d3.messages[0].role, "user");
  assert.equal(d3.messages[0].content, "hello chat");
  assert.equal(d3.messages[1].role, "assistant");
  assert.equal(d3.messages[1].content, "你好，来自 mock");
  assert.equal(d3.latestSeq, 4);

  // Legacy GET still reflects the persisted bot history.
  const legacy = await rawApi(gw.baseUrl, "GET", `/api/bots/${enc}`);
  assert.equal(legacy.status, 200, legacy.text);
  assert.equal(legacy.json.bot.messages.length, 4);
});

// ---------------------------------------------------------------------------
// 3. Approvals full chain (REST alias + SSE via v3Client)
// ---------------------------------------------------------------------------

test("e2e: approvals chain via v3Client — list alias, live SSE replay→resolved, decide, converge empty", async (t) => {
  resetClientAuth();
  const gw = await startGateway();
  t.after(() => gw.close());
  const opts = { baseUrl: gw.baseUrl };

  const created = await rawApi(gw.baseUrl, "POST", "/api/v3/approvals", {
    body: {
      kind: "deploy",
      botKey: "bot_e2e",
      sourceSessionKey: "sess_e2e",
      actionPayload: { command: "deploy prod", target: "w9" },
      presentation: { title: "Deploy to prod", summary: "ship v3", riskLevel: "high" },
    },
  });
  assert.equal(created.status, 201, created.text);
  const approvalId = created.json.approvalId;
  assert.ok(approvalId, "approvalId must be returned");

  // SDK list (sessionKey scoped + unscoped fallback) + raw aliases.
  const listed = await listPendingApprovals("sess_e2e", opts);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].approvalId, approvalId);
  assert.equal(listed[0].status, "pending");
  assert.equal(listed[0].presentation.title, "Deploy to prod");
  assert.equal(listed[0].presentation.riskLevel, "high");
  assert.deepEqual(listed[0].allowedDecisions, ["allow-once", "deny"]);

  const listedAll = await listPendingApprovals(undefined, opts);
  assert.ok(listedAll.some((a) => a.approvalId === approvalId), "unscoped list must include pending approval");

  const legacyPending = await rawApi(gw.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_e2e");
  assert.equal(legacyPending.status, 200, legacyPending.text);
  assert.deepEqual(legacyPending.json.approvals.map((a) => a.approvalId), [approvalId]);

  const sessionAlias = await rawApi(gw.baseUrl, "GET", "/api/v3/approvals?session=sess_e2e");
  assert.equal(sessionAlias.status, 200, sessionAlias.text);
  assert.deepEqual(sessionAlias.json.approvals.map((a) => a.approvalId), [approvalId]);

  const unrelated = await listPendingApprovals("sess_stranger", opts);
  assert.equal(unrelated.length, 0);

  // Subscribe SSE through the real client; pending card is delivered in the authoritative `resync` snapshot.
  const sseAbort = new AbortController();
  const events = [];
  const resyncs = [];
  const errors = [];
  const unsubscribe = subscribeApprovalCards(
    "sess_e2e",
    (ev) => events.push(ev),
    {
      ...opts,
      signal: sseAbort.signal,
      onResync: (info) => resyncs.push(info),
      onError: (e) => errors.push(e),
      initialBackoffMs: 20,
      maxBackoffMs: 200,
    },
  );
  t.after(() => {
    unsubscribe();
    sseAbort.abort();
  });

  await waitFor(
    () => resyncs.some((r) => Array.isArray(r?.approvals) && r.approvals.some((a) => a.approvalId === approvalId)),
    { label: "approval resync SSE" },
  );
  const resynced = resyncs.flatMap((r) => r?.approvals || []).find((a) => a.approvalId === approvalId);
  assert.ok(resynced, "resync snapshot must include the pending approval");
  assert.equal(resynced.status, "pending");
  assert.equal(resynced.presentation.title, "Deploy to prod");

  // Decide approve via client → resolved card + live SSE convergence.
  const decided = await decideV3Approval(
    approvalId,
    { decision: "allow-once", resolvedBy: "e2e-operator", resolvedRole: "operator" },
    opts,
  );
  assert.equal(decided.approvalId, approvalId);
  assert.equal(decided.status, "allowed");
  assert.equal(decided.decision, "allow-once");
  assert.equal(decided.resolvedBy, "e2e-operator");

  await waitFor(
    () => events.some((e) => e.approval.approvalId === approvalId && e.approval.status === "allowed"),
    { label: "approval resolved SSE" },
  );
  const resolvedEvent = events.find(
    (e) => e.approval.approvalId === approvalId && e.approval.status === "allowed",
  );
  assert.equal(resolvedEvent.action, "resolved");
  assert.equal(resolvedEvent.approval.decision, "allow-once");

  // Pending set converges to empty.
  assert.equal((await listPendingApprovals("sess_e2e", opts)).length, 0);
  const afterPending = await rawApi(gw.baseUrl, "GET", "/api/v3/approvals/pending?sessionKey=sess_e2e");
  assert.equal(afterPending.json.approvals.length, 0);

  // Second decision on the same approval → 409 APPROVAL_ALREADY_RESOLVED.
  await assert.rejects(
    () => decideV3Approval(approvalId, { decision: "deny", resolvedBy: "e2e-operator", resolvedRole: "operator" }, opts),
    (err) => err instanceof V3GatewayError && err.status === 409 && err.code === "APPROVAL_ALREADY_RESOLVED",
  );

  // Original pending route without sessionKey keeps its 400 contract.
  const missingSession = await rawApi(gw.baseUrl, "GET", "/api/v3/approvals/pending");
  assert.equal(missingSession.status, 400);

  unsubscribe();
  sseAbort.abort();
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------
// 4. Group rooms full chain
// ---------------------------------------------------------------------------

test("e2e: group rooms chain via v3Client — create/list/get/member/message/memory(409)/stop-relay", async (t) => {
  resetClientAuth();
  const gw = await startGateway();
  t.after(() => gw.close());
  const opts = { baseUrl: gw.baseUrl };

  const created = await createV3Room(
    { title: "E2E 群聊", unmentionedPolicy: "none", maxAgentHops: 2, allowAgentMentions: true },
    opts,
  );
  assert.ok(created.roomId, "roomId must be assigned");
  assert.equal(created.title, "E2E 群聊");
  assert.equal(created.maxAgentHops, 2);
  assert.equal(created.relayPaused, false);
  assert.equal(created.memoryVersion, 1);
  const { roomId } = created;

  const rooms = await listV3Rooms(opts);
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].roomId, roomId);

  const member = await rawApi(gw.baseUrl, "POST", `/api/v3/rooms/${encodeURIComponent(roomId)}/members`, {
    body: { memberId: "m_bot", threadId: "thr-bot", botId: "bot_room_e2e", displayName: "Room Bot", handle: "roombot" },
  });
  assert.equal(member.status, 201, member.text);

  const got = await getV3Room(roomId, opts);
  assert.equal(got.roomId, roomId);
  assert.equal(got.members.length, 1);
  assert.equal(got.members[0].memberId, "m_bot");
  assert.equal(got.members[0].displayName, "Room Bot");
  assert.equal(got.members[0].botId, "bot_room_e2e");

  const posted = await postV3RoomMessage(
    roomId,
    { senderType: "human", senderName: "Human E2E", content: "hello room" },
    opts,
  );
  assert.equal(posted.seq, 1);
  assert.ok(posted.messageId);
  assert.equal(posted.message.content, "hello room");
  assert.equal(posted.message.senderName, "Human E2E");
  assert.equal(posted.message.seq, 1);

  const posted2 = await postV3RoomMessage(
    roomId,
    { senderType: "human", senderName: "Human E2E", content: "second line", replyToSeq: 1 },
    opts,
  );
  assert.equal(posted2.seq, 2);
  assert.equal(posted2.message.replyToSeq, 1);

  const messages = await listV3RoomMessages(roomId, undefined, opts);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.content), ["hello room", "second line"]);

  const messagesAfter = await listV3RoomMessages(roomId, 1, opts);
  assert.equal(messagesAfter.length, 1);
  assert.equal(messagesAfter[0].seq, 2);

  // Memory optimistic concurrency: version 1 → 2 ok, stale version → 409.
  const mem1 = await updateV3RoomMemory(roomId, { expectedVersion: 1, memoryMd: "# Room Memory v1" }, opts);
  assert.equal(mem1.memoryVersion, 2);
  assert.equal(mem1.memoryMd, "# Room Memory v1");
  assert.equal(mem1.roomId, roomId);

  await assert.rejects(
    () => updateV3RoomMemory(roomId, { expectedVersion: 1, memoryMd: "# stale write" }, opts),
    (err) => err instanceof V3GatewayError && err.status === 409 && err.code === "MEMORY_VERSION_CONFLICT",
  );
  const still = await getV3Room(roomId, opts);
  assert.equal(still.memoryVersion, 2);
  assert.equal(still.memoryMd, "# Room Memory v1");

  const stopped = await stopV3RoomRelay(roomId, opts);
  assert.equal(stopped.relayPaused, true);
  assert.equal(stopped.relayPauseReason, "stopped");
  assert.equal(stopped.roomId, roomId);

  // Legacy `/stop` route keeps working alongside the `/stop-relay` alias.
  const legacyStop = await rawApi(gw.baseUrl, "POST", `/api/v3/rooms/${encodeURIComponent(roomId)}/stop`);
  assert.equal(legacyStop.status, 200, legacyStop.text);
  assert.equal(legacyStop.json.relayPaused, true);

  const missing = await rawApi(gw.baseUrl, "GET", "/api/v3/rooms/room_missing");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, "ROOM_NOT_FOUND");
});

// ---------------------------------------------------------------------------
// 5. Kanban + task lifecycle (claim → submit → review → freeze → unfreeze)
// ---------------------------------------------------------------------------

test("e2e: kanban & task chain via v3Client — claim, submit, review, freeze, unfreeze with approval", async (t) => {
  resetClientAuth();
  const gw = await startGateway();
  t.after(() => gw.close());
  const opts = { baseUrl: gw.baseUrl };

  const browser = gw.server.v3Runtime;
  assert.ok(browser, "v3Runtime is required for stall freezing");

  const t1 = await rawApi(gw.baseUrl, "POST", "/api/v3/tasks", {
    body: { taskId: "task_e2e_1", title: "E2E Task 1", spec: "ship it", priority: 10 },
  });
  assert.equal(t1.status, 201, t1.text);
  const t2 = await rawApi(gw.baseUrl, "POST", "/api/v3/tasks", {
    body: { taskId: "task_e2e_2", title: "E2E Task 2", spec: "freeze me", priority: 20 },
  });
  assert.equal(t2.status, 201, t2.text);

  const board0 = await fetchV3KanbanBoard(opts);
  assert.deepEqual(Object.keys(board0).sort(), ["archive", "building", "needs_review", "ready", "validating"]);
  assert.deepEqual(board0.building.map((x) => x.taskId).sort(), ["task_e2e_1", "task_e2e_2"]);
  assert.equal(board0.ready.length, 0);

  // Legacy alias `/board/kanban` still answers with the same shape.
  const legacyBoard = await rawApi(gw.baseUrl, "GET", "/api/v3/board/kanban");
  assert.equal(legacyBoard.status, 200, legacyBoard.text);
  assert.equal(legacyBoard.json.building.length, 2);

  // claim → submit → review(approve) → archive.
  const claimed = await claimV3Task("task_e2e_1", "worker-e2e", opts);
  assert.equal(claimed.taskId, "task_e2e_1");
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assignee, "worker-e2e");
  assert.equal(claimed.rowVersion, 2);

  const board1 = await fetchV3KanbanBoard(opts);
  assert.equal(board1.building.some((x) => x.taskId === "task_e2e_1"), true);

  const submitted = await rawApi(gw.baseUrl, "POST", "/api/v3/tasks/task_e2e_1/submit", {
    body: { workerId: "worker-e2e", submissionId: "sub-e2e-1", summary: "done: all checks green" },
  });
  assert.equal(submitted.status, 200, submitted.text);
  assert.equal(submitted.json.task.status, "submitted");
  assert.equal(submitted.json.task.submission_id, "sub-e2e-1");

  const board2 = await fetchV3KanbanBoard(opts);
  assert.equal(board2.needs_review.some((x) => x.taskId === "task_e2e_1"), true);
  const needsReviewItem = board2.needs_review.find((x) => x.taskId === "task_e2e_1");
  assert.equal(needsReviewItem.submissionId, "sub-e2e-1");

  const reviewed = await reviewV3Task(
    "task_e2e_1",
    {
      reviewerId: "reviewer-e2e",
      reviewerRole: "operator",
      submissionId: "sub-e2e-1",
      approve: true,
      reason: "lgtm",
    },
    opts,
  );
  assert.equal(reviewed.taskId, "task_e2e_1");
  assert.equal(reviewed.status, "completed");
  assert.equal(reviewed.submissionId, "sub-e2e-1");

  const board3 = await fetchV3KanbanBoard(opts);
  assert.equal(board3.archive.some((x) => x.taskId === "task_e2e_1"), true);
  assert.equal(board3.needs_review.some((x) => x.taskId === "task_e2e_1"), false);

  // Task 2: claim, then 3 attention stalls → frozen (archive column).
  const claimed2 = await claimV3Task("task_e2e_2", "worker-e2e", opts);
  assert.equal(claimed2.status, "in_progress");
  browser.taskGraph.recordAttentionStall("task_e2e_2", { reason: "stall 1" });
  browser.taskGraph.recordAttentionStall("task_e2e_2", { reason: "stall 2" });
  browser.taskGraph.recordAttentionStall("task_e2e_2", { reason: "stall 3" });

  const boardFrozen = await fetchV3KanbanBoard(opts);
  const frozen = boardFrozen.archive.find((x) => x.taskId === "task_e2e_2");
  assert.ok(frozen, "frozen task must land in archive column");
  assert.equal(frozen.decisionStatus, "frozen");
  assert.equal(frozen.stallCount, 3);

  // A pending (not yet allowed) approval cannot unfreeze.
  const pendingApproval = await rawApi(gw.baseUrl, "POST", "/api/v3/approvals", {
    body: { kind: "task.unfreeze", botKey: "bot_e2e", sourceSessionKey: "sess_unfreeze", taskId: "task_e2e_2", actionPayload: { taskId: "task_e2e_2" } },
  });
  assert.equal(pendingApproval.status, 201, pendingApproval.text);
  await assert.rejects(
    () =>
      unfreezeV3Task(
        "task_e2e_2",
        { humanActor: { id: "human-e2e", role: "operator" }, approvalId: pendingApproval.json.approvalId },
        opts,
      ),
    (err) => err instanceof V3GatewayError && err.status === 409 && err.code === "APPROVAL_NOT_ALLOWED",
  );

  // Allow the approval, then unfreeze with humanActor + approvalId.
  const allowed = await decideV3Approval(
    pendingApproval.json.approvalId,
    { decision: "allow-once", resolvedBy: "human-e2e", resolvedRole: "operator" },
    opts,
  );
  assert.equal(allowed.status, "allowed");

  const unfrozen = await unfreezeV3Task(
    "task_e2e_2",
    {
      humanActor: { id: "human-e2e", role: "operator" },
      approvalId: pendingApproval.json.approvalId,
    },
    opts,
  );
  assert.equal(unfrozen.taskId, "task_e2e_2");
  assert.equal(unfrozen.decisionStatus, "open");
  assert.equal(unfrozen.stallCount, 0);
  assert.equal(unfrozen.status, "in_progress");

  const boardAfterUnfreeze = await fetchV3KanbanBoard(opts);
  assert.equal(boardAfterUnfreeze.archive.some((x) => x.taskId === "task_e2e_2"), false);
  assert.equal(boardAfterUnfreeze.building.some((x) => x.taskId === "task_e2e_2"), true);
});

// ---------------------------------------------------------------------------
// 6. Memory + Dream chain
// ---------------------------------------------------------------------------

test("e2e: memory & dream chain via v3Client — facts alias, proposals, decide, dream consolidation", async (t) => {
  resetClientAuth();
  const gw = await startGateway();
  t.after(() => gw.close());
  const opts = { baseUrl: gw.baseUrl };
  const ns = "e2e:mem";

  const remembered = await rawApi(gw.baseUrl, "POST", "/api/v3/memory/remember", {
    body: {
      namespace: ns,
      subject: "咖啡",
      predicate: "偏好",
      value: "摩卡",
      factText: "用户喜欢摩卡咖啡",
      confidence: 0.9,
      sourceType: "user_stated",
    },
  });
  assert.equal(remembered.status, 201, remembered.text);
  const factId = remembered.json.fact.id;
  assert.ok(factId);

  // Client calls `/api/v3/memory/facts` (alias of `/memory/active`).
  const facts0 = await listV3MemoryFacts(ns, opts);
  assert.equal(facts0.length, 1);
  assert.equal(facts0[0].factId, factId);
  assert.equal(facts0[0].content, "用户喜欢摩卡咖啡");
  assert.equal(facts0[0].status, "active");
  assert.equal(facts0[0].namespace, ns);
  assert.ok(facts0[0].updatedAtMs > 0, "updatedAtMs must be populated for the client");

  const legacyActive = await rawApi(gw.baseUrl, "GET", `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`);
  assert.equal(legacyActive.status, 200, legacyActive.text);
  assert.equal(legacyActive.json.facts.length, 1);
  assert.equal(legacyActive.json.facts[0].factId, factId);

  // Submit a worker proposal, list via client, accept it.
  const submitted = await rawApi(gw.baseUrl, "POST", "/api/v3/memory/proposals", {
    body: {
      namespace: ns,
      subject: "咖啡",
      predicate: "饮品偏好",
      value: "燕麦拿铁",
      factText: "用户偏好燕麦拿铁",
      sourceRef: "worker:e2e",
    },
  });
  assert.equal(submitted.status, 201, submitted.text);
  const proposalId = submitted.json.proposalId ?? submitted.json.id;
  assert.ok(proposalId);
  assert.equal(submitted.json.proposal.proposalId, proposalId);

  const proposals = await listV3MemoryProposals(ns, opts);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].proposalId, proposalId);
  assert.equal(proposals[0].namespace, ns);
  assert.equal(proposals[0].factText, "用户偏好燕麦拿铁");
  assert.equal(proposals[0].status, "pending");
  assert.equal(proposals[0].proposedBy, "worker:e2e");
  assert.ok(proposals[0].createdAtMs > 0);

  // Unscoped listing (no namespace) also works.
  const allProposals = await listV3MemoryProposals(undefined, opts);
  assert.ok(allProposals.some((p) => p.proposalId === proposalId));

  // Fact list stays unchanged while the proposal is pending.
  assert.equal((await listV3MemoryFacts(ns, opts)).length, 1);

  const decided = await decideV3MemoryProposal(
    proposalId,
    { approve: true, reviewerId: "human-mem", reason: "verified" },
    opts,
  );
  assert.equal(decided.proposalId, proposalId);
  assert.equal(decided.namespace, ns);
  assert.equal(decided.factText, "用户偏好燕麦拿铁");
  assert.equal(decided.status, "accepted");

  const facts1 = await listV3MemoryFacts(ns, opts);
  assert.equal(facts1.length, 2);
  assert.ok(facts1.some((f) => f.content === "用户偏好燕麦拿铁"));

  // Client dream trigger: `{ botKey, trigger: "manual" }` with sane defaults.
  const dream = await triggerV3MemoryDream("bot_e2e_mem", opts);
  assert.equal(dream.ok, true);
  assert.equal(dream.trigger, "manual");
  assert.ok(dream.summary && typeof dream.summary === "object");
  assert.equal(dream.summary.status, "completed");
  assert.equal(dream.summary.botKey, "bot_e2e_mem");
  assert.equal(dream.summary.namespace, "private:bot_e2e_mem");
  assert.equal(dream.summary.counts.added, 0);
  assert.equal(typeof dream.summary.memoryRevision, "number");

  // Raw dream with explicit namespace + messages advances the cursor and reports summary counts.
  const dreamWithCursor = await rawApi(gw.baseUrl, "POST", "/api/v3/memory/dream", {
    body: {
      botKey: "bot_e2e_mem",
      namespace: ns,
      trigger: "manual",
      messages: [
        { id: "msg-1", role: "user", content: "hi" },
        { id: "msg-2", role: "assistant", content: "hello" },
      ],
    },
  });
  assert.equal(dreamWithCursor.status, 200, dreamWithCursor.text);
  assert.equal(dreamWithCursor.json.ok, true);
  assert.equal(dreamWithCursor.json.summary.cursorTo, "msg-2");
  assert.equal(dreamWithCursor.json.summary.namespace, ns);

  // Missing botKey / invalid trigger surface as 400 (never crash).
  const missingBot = await rawApi(gw.baseUrl, "POST", "/api/v3/memory/dream", { body: {} });
  assert.equal(missingBot.status, 400);
  assert.equal(missingBot.json.code, "MEMORY_INVALID_INPUT");
  const badTrigger = await rawApi(gw.baseUrl, "POST", "/api/v3/memory/dream", {
    body: { botKey: "bot_e2e_mem", trigger: "nonsense" },
  });
  assert.equal(badTrigger.status, 400);
  assert.equal(badTrigger.json.code, "DREAM_INVALID_TRIGGER");
});

// ---------------------------------------------------------------------------
// 7. Agent card + metrics + clean shutdown
// ---------------------------------------------------------------------------

test("e2e: agent-card, /api/v3/metrics (agentPool + snapshot), and clean close with open SSE", async (t) => {
  resetClientAuth();
  // Dedicated server (not auto-closed by helper) so we can observe shutdown semantics.
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-e2e-shutdown-"));
  const server = createGatewayServer({
    dataDir,
    v3DbPath: ":memory:",
    apiKey: "",
    enableMemoryReviewer: false,
    enableOutboxRestore: false,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const sseAbort = new AbortController();
  let reader = null;
  let sseRes = null;

  try {
    const card = await rawApi(baseUrl, "GET", "/.well-known/agent-card.json");
    assert.equal(card.status, 200, card.text);
    assert.equal(typeof card.json.name, "string");
    assert.equal(card.json.version, "3.0.0");

    // Sync/perf helpers are bound out of the box.
    const sync = server.v3SyncAndPerf;
    assert.ok(sync?.messageStore, "messageStore must be mounted");
    assert.ok(sync?.agentPool, "agentPool must be mounted");
    assert.ok(sync?.sseBatcher, "sseBatcher must be mounted");
    assert.ok(sync?.twoPhaseReporter, "twoPhaseReporter must be mounted");
    assert.ok(sync?.mcpPool, "mcpPool must be mounted");

    sync.agentPool.recordMetric("http://mock.local/v1/chat/completions", { ttftMs: 85, totalMs: 420, ok: true });

    const metrics0 = await rawApi(baseUrl, "GET", "/api/v3/metrics");
    assert.equal(metrics0.status, 200, metrics0.text);
    assert.equal(metrics0.json.ok, true);
    assert.equal(metrics0.json.metrics.agentPool.total.count, 1);
    assert.equal(metrics0.json.metrics.agentPool["http://mock.local/v1/chat/completions"].p50Ms, 420);
    assert.equal(metrics0.json.metrics.agentPool.total.successRate, 1);
    assert.equal(metrics0.json.metrics.metrics.mcpPoolSize, 0);
    assert.ok(metrics0.json.counts && typeof metrics0.json.counts.approvals === "number");

    // The router delta endpoint is also live with the bound message store.
    const delta = await rawApi(baseUrl, "GET", "/api/v3/bots/bot_metrics/messages/delta?afterSeq=0");
    assert.equal(delta.status, 200, delta.text);
    assert.equal(delta.json.latestSeq, 0);

    // Open a live approval SSE stream and leave it open: server.close() must still finish promptly
    // because the v3 runtime shutdown closes tracked SSE clients.
    sseRes = await fetch(`${baseUrl}/api/v3/approvals/stream?sessionKey=sess_shutdown`, {
      headers: { Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    const raceWithTimeout = async (promise, ms, timeoutValue) => {
      let timer = null;
      try {
        return await Promise.race([
          promise,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(timeoutValue), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const closeResult = await raceWithTimeout(
      new Promise((resolve) => server.close(() => resolve("closed"))),
      3_000,
      "timeout",
    );
    assert.equal(closeResult, "closed", "server.close() must resolve promptly even with an open v3 SSE client");
    assert.equal(server.listening, false);

    // The tracked SSE client was terminated by v3Runtime.close().
    const drain = await raceWithTimeout(
      (async () => {
        while (true) {
          const { done } = await reader.read();
          if (done) return "ended";
        }
      })(),
      1_500,
      "still-open",
    );
    assert.equal(drain, "ended");
  } finally {
    sseAbort.abort();
    try {
      await reader?.cancel();
    } catch {
      // ignore
    }
    try {
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      }
    } catch {
      // ignore
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

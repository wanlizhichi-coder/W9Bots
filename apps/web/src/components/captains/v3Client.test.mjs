/* oxlint-disable t3code/no-untranslated-copy, t3code/no-real-time-wait-in-tests -- W9 Chinese copy and standalone node:test SSE timeout guards */
import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import {
  V3GatewayError,
  claimV3Task,
  createBotSwrCache,
  createV3Room,
  decideV3Approval,
  decideV3MemoryProposal,
  fetchIncrementalBotMessages,
  fetchV3KanbanBoard,
  getNextDockAutoDismissAtMs,
  getV3AuthToken,
  getV3Room,
  listPendingApprovals,
  listV3MemoryFacts,
  listV3MemoryProposals,
  listV3RoomMessages,
  listV3Rooms,
  postV3RoomMessage,
  raceFastestGatewayUrl,
  resetV3GatewayCache,
  reviewV3Task,
  setV3AuthToken,
  shouldAutoDismissDockTask,
  stopV3RoomRelay,
  subscribeApprovalCards,
  subscribeResumableSse,
  triggerV3MemoryDream,
  unfreezeV3Task,
  updateV3RoomMemory,
} from "./v3Client.ts";

const assert = NodeAssert.default;
const { describe, it, beforeEach } = NodeTest;

function makeSseResponse(chunks, { status = 200, errorAfterChunks = null } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index++]));
        return;
      }
      if (errorAfterChunks) {
        controller.error(errorAfterChunks);
        return;
      }
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function makeJsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

beforeEach(() => {
  setV3AuthToken(null);
  resetV3GatewayCache();
});

describe("1. Happy Eyeballs parallel gateway racing (raceFastestGatewayUrl)", () => {
  it("races candidates in parallel: picks the fast node without waiting for the slow node, aborts the slow probe, and caches the winner", async () => {
    let slowAborted = false;
    let slowSettled = false;
    let probeCount = 0;

    const mockFetch = (url, init = {}) => {
      probeCount += 1;
      const u = String(url);
      return new Promise((resolve, reject) => {
        if (u.startsWith("http://slow.local:8319/health")) {
          // The slow node would only answer far in the future; a racing client
          // must return before this timer fires and abort the pending probe.
          const timer = setTimeout(() => {
            slowSettled = true;
            resolve(new Response("ok", { status: 200 }));
          }, 5_000);
          init.signal?.addEventListener(
            "abort",
            () => {
              slowAborted = true;
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
          return;
        }
        if (u.startsWith("http://dead.local:8319/health")) {
          resolve(new Response("unavailable", { status: 503 }));
          return;
        }
        if (u.startsWith("http://fast.local:8319/health")) {
          const timer = setTimeout(() => {
            resolve(new Response("ok", { status: 200 }));
          }, 0);
          init.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
          return;
        }
        reject(new Error(`Unexpected URL ${u}`));
      });
    };

    const winner = await raceFastestGatewayUrl(
      ["http://slow.local:8319/", "http://dead.local:8319", "http://fast.local:8319///"],
      { fetchImpl: mockFetch, timeoutMs: 1000 },
    );

    assert.equal(winner, "http://fast.local:8319");
    assert.equal(slowSettled, false, "Winner must be returned before the slow node answers");
    assert.equal(slowAborted, true, "Slow candidate probe should be aborted once fast node wins");
    assert.equal(probeCount, 3);

    // Second call with same candidates & fetchImpl must hit cache with 0 extra probes
    const cachedWinner = await raceFastestGatewayUrl(
      ["http://slow.local:8319", "http://dead.local:8319", "http://fast.local:8319"],
      { fetchImpl: mockFetch },
    );
    assert.equal(cachedWinner, "http://fast.local:8319");
    assert.equal(probeCount, 3, "Cached route should not trigger additional /health probes");
  });

  it("rejects with V3GatewayError when all candidates fail or time out", async () => {
    const mockFetch = async () => new Response("down", { status: 503 });
    await assert.rejects(
      () =>
        raceFastestGatewayUrl(["http://a.local:8319", "http://b.local:8319"], {
          fetchImpl: mockFetch,
          timeoutMs: 100,
        }),
      (err) => err instanceof V3GatewayError && err.code === "GATEWAY_UNREACHABLE",
    );
  });
});

describe("2. SWR 0ms cache & incremental delta/304 merging (createBotSwrCache + fetchIncrementalBotMessages)", () => {
  it("serves 0ms cache hits, preserves reference on HTTP 304, merges afterSeq/updatedMessages idempotently, and enforces LRU", () => {
    const cache = createBotSwrCache({ maxEntries: 2 });

    const initialBot = {
      botKey: "bot-alpha",
      name: "Alpha",
      messages: [
        { id: "m1", seq: 1, content: "hello" },
        { id: "m2", seq: 2, content: "draft" },
      ],
      latestSeq: 2,
    };

    cache.set("bot-alpha", { data: initialBot, etag: 'W/"v2"', latestSeq: 2 });
    const hit = cache.get("bot-alpha");
    assert.ok(hit);
    assert.equal(hit.data, initialBot);
    assert.equal(hit.etag, 'W/"v2"');
    assert.equal(hit.latestSeq, 2);

    // 304 Not Modified must keep exact same data object reference (zero re-render churn)
    const after304 = cache.mergeDelta("bot-alpha", {
      notModified: true,
      etag: 'W/"v2"',
      latestSeq: 2,
      messages: [],
      updatedMessages: [],
    });
    assert.ok(after304);
    assert.equal(after304.data, initialBot);

    // Incremental delta: update m2 in place + append m3 + deduplicate overlapping m2
    const afterDelta = cache.mergeDelta("bot-alpha", {
      notModified: false,
      etag: 'W/"v3"',
      latestSeq: 3,
      updatedMessages: [{ id: "m2", seq: 2, content: "finalized", edited: true }],
      messages: [
        { id: "m2", seq: 2, content: "finalized", edited: true },
        { id: "m3", seq: 3, content: "next" },
      ],
    });
    assert.ok(afterDelta);
    assert.equal(afterDelta.etag, 'W/"v3"');
    assert.equal(afterDelta.latestSeq, 3);
    assert.deepEqual(afterDelta.data.messages, [
      { id: "m1", seq: 1, content: "hello" },
      { id: "m2", seq: 2, content: "finalized", edited: true },
      { id: "m3", seq: 3, content: "next" },
    ]);

    // LRU eviction with maxEntries: 2
    cache.set("bot-beta", { data: { botKey: "bot-beta", messages: [] }, etag: null, latestSeq: 0 });
    // Touch bot-alpha so bot-beta becomes least recently used
    assert.ok(cache.get("bot-alpha"));
    cache.set("bot-gamma", {
      data: { botKey: "bot-gamma", messages: [] },
      etag: null,
      latestSeq: 0,
    });
    assert.equal(cache.has("bot-alpha"), true);
    assert.equal(cache.has("bot-beta"), false, "Least recently used entry should be evicted");
    assert.equal(cache.has("bot-gamma"), true);
  });

  it("sends Bearer token, If-None-Match, afterSeq, updatedSinceMs and handles both 304 and 200", async () => {
    setV3AuthToken("w9d_secret_token_123");
    const calls = [];

    const mockFetch = async (url, init = {}) => {
      calls.push({ url: String(url), headers: init.headers });
      if (calls.length === 1) {
        return new Response(null, { status: 304, headers: { ETag: 'W/"seq-5"' } });
      }
      return makeJsonResponse(
        {
          latestSeq: 7,
          messages: [
            { id: "m6", seq: 6, content: "new" },
            { id: "m7", seq: 7, content: "newer" },
          ],
          updatedMessages: [{ id: "m5", seq: 5, content: "patched" }],
        },
        { status: 200, headers: { ETag: 'W/"seq-7"' } },
      );
    };

    const res304 = await fetchIncrementalBotMessages("captain:chief", {
      afterSeq: 5,
      updatedSinceMs: 1700000000000,
      etag: 'W/"seq-5"',
      baseUrl: "http://gw.test:8319",
      fetchImpl: mockFetch,
    });
    assert.equal(res304.notModified, true);
    assert.equal(res304.etag, 'W/"seq-5"');
    assert.equal(res304.latestSeq, 5);
    assert.equal(calls[0].headers.Authorization, "Bearer w9d_secret_token_123");
    assert.equal(calls[0].headers["If-None-Match"], 'W/"seq-5"');
    assert.ok(calls[0].url.includes("afterSeq=5"));
    assert.ok(calls[0].url.includes("updatedSinceMs=1700000000000"));

    const res200 = await fetchIncrementalBotMessages("captain:chief", {
      afterSeq: 5,
      etag: 'W/"seq-5"',
      baseUrl: "http://gw.test:8319",
      fetchImpl: mockFetch,
    });
    assert.equal(res200.notModified, false);
    assert.equal(res200.etag, 'W/"seq-7"');
    assert.equal(res200.latestSeq, 7);
    assert.equal(res200.messages.length, 2);
    assert.equal(res200.updatedMessages.length, 1);
  });
});

describe("3. Resumable SSE with Bearer + Last-Event-ID + resync (subscribeResumableSse)", () => {
  it("auto-reconnects after mid-stream drop carrying Authorization: Bearer and Last-Event-ID, and invokes onResync", async () => {
    setV3AuthToken("w9d_sse_bearer_xyz");

    const seenHeaders = [];
    const receivedEvents = [];
    const resyncPayloads = [];
    const seenErrors = [];
    let attempt = 0;

    let doneResolve;
    const donePromise = new Promise((resolve) => {
      doneResolve = resolve;
    });

    const mockFetch = async (_url, init = {}) => {
      attempt += 1;
      seenHeaders.push({ ...init.headers });

      if (attempt === 1) {
        // Send events 1 and 2 across split chunks, then abruptly drop the stream
        return makeSseResponse(
          [
            ": heartbeat\n\n",
            'id: 1\nevent: delta\ndata: {"seq":1,"text":"hi"}\n\n',
            'id: 2\nevent: delta\ndata: {"seq":2,',
            '"text":"world"}\n\n',
          ],
          { errorAfterChunks: new Error("TCP reset") },
        );
      }

      if (attempt === 2) {
        // Reconnect: emit event 3, then resync event
        return makeSseResponse([
          'id: 3\nevent: delta\ndata: {"seq":3,"text":"resumed"}\n\n',
          'event: resync\ndata: {"reason":"pruned","retentionFloor":10,"lastSeq":15}\n\n',
        ]);
      }

      return makeSseResponse([]);
    };

    const unsubscribe = subscribeResumableSse("/api/v3/streams/s1", {
      baseUrl: "http://gw.test:8319",
      fetchImpl: mockFetch,
      initialLastEventId: "0",
      initialBackoffMs: 15,
      maxBackoffMs: 50,
      onEvent: (ev) => {
        receivedEvents.push(ev);
      },
      onResync: (info) => {
        resyncPayloads.push(info);
        unsubscribe();
        doneResolve();
      },
      onError: (err) => {
        seenErrors.push(err);
      },
    });

    let timeoutId;
    await Promise.race([
      donePromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("SSE test timed out")), 1500);
      }),
    ]).finally(() => clearTimeout(timeoutId));

    assert.equal(seenHeaders.length, 2, "Should reconnect once after mid-stream error");
    assert.equal(seenHeaders[0].Authorization, "Bearer w9d_sse_bearer_xyz");
    assert.equal(seenHeaders[0]["Last-Event-ID"], "0");
    assert.equal(seenHeaders[1].Authorization, "Bearer w9d_sse_bearer_xyz");
    assert.equal(
      seenHeaders[1]["Last-Event-ID"],
      "2",
      "Reconnect must carry latest received event id",
    );

    assert.deepEqual(receivedEvents, [
      { id: "1", event: "delta", data: { seq: 1, text: "hi" } },
      { id: "2", event: "delta", data: { seq: 2, text: "world" } },
      { id: "3", event: "delta", data: { seq: 3, text: "resumed" } },
    ]);
    assert.deepEqual(resyncPayloads, [{ reason: "pruned", retentionFloor: 10, lastSeq: 15 }]);
    assert.equal(seenErrors.length, 1);
  });
});

describe("4. TaskDock auto-dismiss pure predicate (shouldAutoDismissDockTask)", () => {
  const base = {
    id: "t1",
    title: "Sync memory",
    groupLabel: "W9",
    completedAtMs: 10_000,
  };

  it("auto-dismisses success task without result after >= 3000ms", () => {
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "success", hasResult: false }, 12_999),
      false,
    );
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "success", hasResult: false }, 13_000),
      true,
    );
    assert.equal(shouldAutoDismissDockTask({ ...base, status: "success" }, 15_000), true);
  });

  it("retains success task when hasResult is true", () => {
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "success", hasResult: true }, 99_999),
      false,
    );
  });

  it("retains failed, cancelled, pending, running, or incomplete tasks", () => {
    assert.equal(
      shouldAutoDismissDockTask(
        { ...base, status: "error", hasResult: false, error: "boom" },
        99_999,
      ),
      false,
    );
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "cancelled", hasResult: false }, 99_999),
      false,
    );
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "pending", hasResult: false }, 99_999),
      false,
    );
    assert.equal(
      shouldAutoDismissDockTask({ ...base, status: "running", hasResult: false }, 99_999),
      false,
    );
    assert.equal(
      shouldAutoDismissDockTask(
        { id: "t2", title: "No ts", groupLabel: "W9", status: "success" },
        99_999,
      ),
      false,
    );
  });

  it("computes earliest pending auto-dismiss timestamp and returns null when no idle timer is needed", () => {
    assert.equal(getNextDockAutoDismissAtMs([], 10_000), null);
    assert.equal(
      getNextDockAutoDismissAtMs(
        [
          { id: "r1", title: "Running", groupLabel: "W9", status: "running" },
          {
            id: "e1",
            title: "Failed",
            groupLabel: "W9",
            status: "error",
            error: "boom",
            completedAtMs: 10_000,
          },
          {
            id: "s1",
            title: "With result",
            groupLabel: "W9",
            status: "success",
            hasResult: true,
            completedAtMs: 10_000,
          },
          {
            id: "s2",
            title: "Already dismissed",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 6_000,
          },
        ],
        10_000,
      ),
      null,
    );
    assert.equal(
      getNextDockAutoDismissAtMs(
        [
          {
            id: "s-later",
            title: "Later",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 11_500,
          },
          {
            id: "s-sooner",
            title: "Sooner",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 10_000,
          },
          {
            id: "s-old",
            title: "Dismissed",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 5_000,
          },
        ],
        10_200,
      ),
      13_000,
    );
    assert.equal(
      getNextDockAutoDismissAtMs(
        [
          {
            id: "s-later",
            title: "Later",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 11_500,
          },
          {
            id: "s-sooner",
            title: "Sooner",
            groupLabel: "W9",
            status: "success",
            completedAtMs: 10_000,
          },
        ],
        13_000,
      ),
      14_500,
    );
  });
});

describe("5. Approvals, Group Rooms & Kanban v3 APIs + token management", () => {
  it("manages auth token and normalizes approval, room, and kanban payloads", async () => {
    assert.equal(getV3AuthToken(), null);
    setV3AuthToken("  w9d_tok_abc  ");
    assert.equal(getV3AuthToken(), "w9d_tok_abc");

    const routes = new Map();
    const mockFetch = async (url, init = {}) => {
      const u = new URL(String(url));
      const key = `${init.method || "GET"} ${u.pathname}${u.search}`;
      assert.equal(init.headers.Authorization, "Bearer w9d_tok_abc");
      const handler = routes.get(key);
      if (!handler) throw new Error(`Unhandled route: ${key}`);
      return handler(init);
    };

    routes.set("GET /api/v3/approvals?status=pending&sessionKey=sess-1", () =>
      makeJsonResponse({
        approvals: [
          {
            approval_id: "appr_1",
            kind: "exec",
            status: "pending",
            bot_key: "bot-a",
            source_session_key: "sess-1",
            request_binding: "sha256:abc",
            presentation_json: JSON.stringify({ title: "Run deploy", riskLevel: "high" }),
            allowed_decisions_json: JSON.stringify(["allow-once", "deny"]),
            audience_sessions_json: JSON.stringify(["sess-1"]),
            runtime_epoch: 2,
            revision: 1,
            expires_at_ms: 999999,
          },
        ],
      }),
    );

    routes.set("POST /api/v3/approvals/appr_1/decide", (init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.decision, "allow-once");
      return makeJsonResponse({
        approval: {
          approvalId: "appr_1",
          kind: "exec",
          status: "allowed",
          botKey: "bot-a",
          sourceSessionKey: "sess-1",
          requestBinding: "sha256:abc",
          presentation: { title: "Run deploy", riskLevel: "high" },
          allowedDecisions: ["allow-once", "deny"],
          audienceSessions: ["sess-1"],
          runtimeEpoch: 2,
          revision: 2,
          expiresAtMs: 999999,
          decision: "allow-once",
          resolvedBy: "user-1",
          resolvedAtMs: 123456,
        },
      });
    });

    routes.set("POST /api/v3/rooms", () =>
      makeJsonResponse({
        room: {
          room_id: "room_1",
          title: "War Room",
          unmentioned_policy: "leader",
          max_agent_hops: 4,
          memory_version: 1,
          memory_md: "# Plan",
          last_seq: 0,
        },
        members: [],
      }),
    );

    routes.set("GET /api/v3/rooms", () =>
      makeJsonResponse({ rooms: [{ roomId: "room_1", title: "War Room", members: [] }] }),
    );
    routes.set("GET /api/v3/rooms/room_1", () =>
      makeJsonResponse({ room: { roomId: "room_1", title: "War Room", members: [] } }),
    );
    routes.set("GET /api/v3/rooms/room_1/messages?afterSeq=0", () =>
      makeJsonResponse({
        messages: [
          {
            room_id: "room_1",
            seq: 1,
            message_id: "gm_1",
            sender_type: "human",
            sender_name: "Frank",
            content: "@chief status?",
            mentioned_member_ids_json: '["m_chief"]',
            hop_count: 0,
            human_epoch: 1,
            is_notify_only: 0,
            created_at_ms: 1000,
          },
        ],
      }),
    );
    routes.set("POST /api/v3/rooms/room_1/messages", () =>
      makeJsonResponse({
        message: {
          roomId: "room_1",
          seq: 2,
          messageId: "gm_2",
          senderType: "human",
          senderMemberId: null,
          senderName: "Frank",
          content: "Ship it",
          mentionedMemberIds: [],
          replyToSeq: 1,
          hopCount: 0,
          humanEpoch: 2,
          isNotifyOnly: false,
          createdAtMs: 2000,
        },
        wakeTargets: ["m_chief"],
        relayPaused: false,
      }),
    );
    routes.set("PATCH /api/v3/rooms/room_1/memory", () =>
      makeJsonResponse({
        room: {
          roomId: "room_1",
          title: "War Room",
          memoryVersion: 2,
          memoryMd: "updated",
          members: [],
        },
      }),
    );
    routes.set("POST /api/v3/rooms/room_1/stop-relay", () =>
      makeJsonResponse({
        room: {
          roomId: "room_1",
          title: "War Room",
          relayPaused: true,
          relayPauseReason: "manual_stop",
          members: [],
        },
      }),
    );
    routes.set("GET /api/v3/kanban", () =>
      makeJsonResponse({
        building: [
          {
            task_id: "tsk_1",
            title: "Build UI",
            spec: "v3",
            status: "in_progress",
            decision_status: "none",
            stall_count: 0,
            assignee: "w1",
            priority: 1,
            row_version: 1,
            submission_id: null,
            pr_checks_json: "[]",
            created_at_ms: 1,
            updated_at_ms: 2,
          },
        ],
        validating: [],
        needs_review: [],
        ready: [],
        archive: [],
      }),
    );
    routes.set("POST /api/v3/tasks/tsk_1/claim", () =>
      makeJsonResponse({
        task: {
          taskId: "tsk_1",
          title: "Build UI",
          spec: "v3",
          status: "in_progress",
          decisionStatus: "none",
          stallCount: 0,
          assignee: "w2",
          priority: 1,
          rowVersion: 2,
          submissionId: null,
          prChecks: [],
          createdAtMs: 1,
          updatedAtMs: 3,
        },
      }),
    );
    routes.set("POST /api/v3/tasks/tsk_1/review", () =>
      makeJsonResponse({
        task: {
          taskId: "tsk_1",
          title: "Build UI",
          spec: "v3",
          status: "completed",
          decisionStatus: "approved",
          stallCount: 0,
          assignee: "w2",
          priority: 1,
          rowVersion: 3,
          submissionId: "sub_1",
          prChecks: [],
          createdAtMs: 1,
          updatedAtMs: 4,
        },
      }),
    );
    routes.set("POST /api/v3/tasks/tsk_1/unfreeze", () =>
      makeJsonResponse({
        task: {
          taskId: "tsk_1",
          title: "Build UI",
          spec: "v3",
          status: "in_progress",
          decisionStatus: "none",
          stallCount: 0,
          assignee: "w2",
          priority: 1,
          rowVersion: 4,
          submissionId: null,
          prChecks: [],
          createdAtMs: 1,
          updatedAtMs: 5,
        },
      }),
    );

    const reqOpts = { baseUrl: "http://gw.test:8319", fetchImpl: mockFetch };

    const pending = await listPendingApprovals("sess-1", reqOpts);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].approvalId, "appr_1");
    assert.equal(pending[0].presentation.riskLevel, "high");

    const decided = await decideV3Approval(
      "appr_1",
      { decision: "allow-once", resolvedBy: "user-1" },
      reqOpts,
    );
    assert.equal(decided.status, "allowed");
    assert.equal(decided.revision, 2);

    const createdRoom = await createV3Room(
      { title: "War Room", unmentionedPolicy: "leader", maxAgentHops: 4 },
      reqOpts,
    );
    assert.equal(createdRoom.roomId, "room_1");
    assert.equal((await listV3Rooms(reqOpts)).length, 1);
    assert.equal((await getV3Room("room_1", reqOpts)).roomId, "room_1");

    const msgs = await listV3RoomMessages("room_1", 0, reqOpts);
    assert.equal(msgs[0].messageId, "gm_1");
    assert.deepEqual(msgs[0].mentionedMemberIds, ["m_chief"]);

    const posted = await postV3RoomMessage(
      "room_1",
      { senderType: "human", senderName: "Frank", content: "Ship it", replyToSeq: 1 },
      reqOpts,
    );
    assert.equal(posted.seq, 2);
    assert.deepEqual(posted.wakeTargets, ["m_chief"]);

    const memRoom = await updateV3RoomMemory(
      "room_1",
      { expectedVersion: 1, memoryMd: "updated" },
      reqOpts,
    );
    assert.equal(memRoom.memoryVersion, 2);

    const stopped = await stopV3RoomRelay("room_1", reqOpts);
    assert.equal(stopped.relayPaused, true);

    const board = await fetchV3KanbanBoard(reqOpts);
    assert.equal(board.building.length, 1);
    assert.equal(board.building[0].taskId, "tsk_1");

    const claimed = await claimV3Task("tsk_1", "w2", reqOpts);
    assert.equal(claimed.assignee, "w2");

    const reviewed = await reviewV3Task(
      "tsk_1",
      { reviewerId: "rev-1", reviewerRole: "operator-ui", submissionId: "sub_1", approve: true },
      reqOpts,
    );
    assert.equal(reviewed.status, "completed");

    const unfrozen = await unfreezeV3Task(
      "tsk_1",
      { humanActor: { id: "frank", role: "human" }, approvalId: "appr_1" },
      reqOpts,
    );
    assert.equal(unfrozen.decisionStatus, "none");

    // Verify subscribeApprovalCards wraps subscribeResumableSse and normalizes card events
    const cardEvents = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("subscribeApprovalCards timeout")), 1000);
      const unsub = subscribeApprovalCards(
        "sess-1",
        (ev) => {
          clearTimeout(timer);
          cardEvents.push(ev);
          unsub();
          resolve();
        },
        {
          baseUrl: "http://gw.test:8319",
          fetchImpl: async () =>
            makeSseResponse([
              'id: 10\nevent: approval\ndata: {"action":"created","approval":{"approval_id":"appr_2","kind":"exec","status":"pending","bot_key":"b1","source_session_key":"sess-1","request_binding":"bind","presentation":{"title":"Approve me"},"allowed_decisions_json":"[\\"allow-once\\",\\"deny\\"]","audience_sessions_json":"[\\"sess-1\\"]","runtime_epoch":1,"revision":1,"expires_at_ms":5000}}\n\n',
            ]),
        },
      );
    });
    assert.equal(cardEvents.length, 1);
    assert.equal(cardEvents[0].action, "created");
    assert.equal(cardEvents[0].approval.approvalId, "appr_2");

    // Verify Memory APIs & 409 error propagation
    routes.set("GET /api/v3/memory/facts?namespace=team%3Aw9", () =>
      makeJsonResponse({
        facts: [
          {
            fact_id: "f1",
            namespace: "team:w9",
            content: "Use v3",
            status: "active",
            confidence: 0.9,
            visibility: "team",
            updated_at_ms: 42,
          },
        ],
      }),
    );
    routes.set("GET /api/v3/memory/proposals?namespace=team%3Aw9", () =>
      makeJsonResponse({
        proposals: [
          {
            proposal_id: "p1",
            namespace: "team:w9",
            fact_text: "Enable dream",
            status: "pending",
            proposed_by: "bot-a",
            created_at_ms: 43,
          },
        ],
      }),
    );
    routes.set("POST /api/v3/memory/proposals/p1/decide", () =>
      makeJsonResponse({
        proposal: {
          proposalId: "p1",
          namespace: "team:w9",
          factText: "Enable dream",
          status: "approved",
          proposedBy: "bot-a",
          createdAtMs: 43,
        },
      }),
    );
    routes.set("POST /api/v3/memory/dream", () =>
      makeJsonResponse({ ok: true, trigger: "manual", summary: { consolidated: 2 } }),
    );
    routes.set("PATCH /api/v3/rooms/room_conflict/memory", () =>
      makeJsonResponse({ error: "MEMORY_VERSION_CONFLICT", code: "CONFLICT" }, { status: 409 }),
    );

    const facts = await listV3MemoryFacts("team:w9", reqOpts);
    assert.equal(facts[0].factId, "f1");
    const proposals = await listV3MemoryProposals("team:w9", reqOpts);
    assert.equal(proposals[0].proposalId, "p1");
    const decidedProposal = await decideV3MemoryProposal(
      "p1",
      { approve: true, reviewerId: "frank" },
      reqOpts,
    );
    assert.equal(decidedProposal.status, "approved");
    const dreamRes = await triggerV3MemoryDream("bot-a", reqOpts);
    assert.equal(dreamRes.ok, true);

    await assert.rejects(
      () => updateV3RoomMemory("room_conflict", { expectedVersion: 1, memoryMd: "stale" }, reqOpts),
      (err) => err instanceof V3GatewayError && err.status === 409 && err.code === "CONFLICT",
    );
  });
});

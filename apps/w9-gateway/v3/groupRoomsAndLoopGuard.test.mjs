import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { openV3Database } from "./db.mjs";
import {
  parseRoomMentions,
  createBotLoopGuard,
  createGroupRoomManager,
  createDeliveryLedger,
  isNoReplyOnly,
} from "./groupRoomsAndLoopGuard.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const fs = NodeFS;
const os = NodeOS;
const path = NodePath;
const { DatabaseSync } = NodeSqlite;

function fixture(options = {}) {
  const store = openV3Database(":memory:");
  return { store, ...options };
}

test("parseRoomMentions masks fenced and inline code, handles CJK punctuation and longest aliases", () => {
  const members = [
    { memberId: "m-long", displayName: "研究 Bot", handle: "research" },
    { memberId: "m-short", displayName: "研究", handle: "yanjiu" },
    { memberId: "m-cn", displayName: "寻址", handle: "xunzhi" },
  ];
  const parsed = parseRoomMentions("@研究 Bot，@寻址；`@research` ``` @xunzhi ```", members, {
    isHuman: true,
  });
  assert.deepEqual(parsed.mentionedMemberIds.sort(), ["m-cn", "m-long"]);
  assert.equal(parsed.strippedLeadingMention, "`@research` ``` @xunzhi ```");
  const urgent = parseRoomMentions("请 @!寻址", members, { isHuman: true });
  assert.deepEqual(urgent.steerMemberIds, ["m-cn"]);
  assert.deepEqual(
    parseRoomMentions("@all @所有人", members, { isHuman: false }).mentionedMemberIds,
    [],
  );
  assert.equal(parseRoomMentions("@all 处理", members, { isHuman: true }).mentionAll, true);
  assert.deepEqual(
    parseRoomMentions("@研究", members, { isHuman: true, senderMemberId: "m-short" })
      .mentionedMemberIds,
    [],
  );
  assert.deepEqual(
    parseRoomMentions(
      "contact x@y.example or @scope/pkg",
      [{ memberId: "scope", displayName: "scope", handle: "scope" }],
      { isHuman: true },
    ).mentionedMemberIds,
    [],
  );
});

test("Hermes loop guard persists five gates and human reset", () => {
  const { store } = fixture();
  let clock = 1000;
  const guard = createBotLoopGuard({
    store,
    maxEvents: 2,
    windowMs: 100,
    cooldownMs: 500,
    maxHops: 2,
    now: () => clock,
  });
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "one",
    }).allowed,
    true,
  );
  assert.deepEqual(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "one",
    }),
    { allowed: false, reason: "duplicate" },
  );
  assert.deepEqual(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "two",
      hops: 2,
    }),
    { allowed: false, reason: "max_hops" },
  );
  assert.deepEqual(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "@b ok",
    }),
    { allowed: false, reason: "low_info_ping_pong" },
  );
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "two",
    }).allowed,
    true,
  );
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "three",
    }).reason,
    "window_tripped",
  );
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "four",
    }).reason,
    "cooldown",
  );
  clock += 501;
  assert.deepEqual(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "reply",
      isReplyToBot: true,
    }),
    { allowed: true, notifyOnly: true, reason: "reply_to_reply_downgraded" },
  );
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "human",
      recipientId: "b",
      body: "human",
      isHuman: true,
    }).reason,
    "human_reset",
  );
  assert.equal(guard.shouldEmitRuntimeNotice({ inboundIsBot: true }), false);
  assert.equal(guard.shouldEmitRuntimeNotice({ inboundIsBot: false }), true);
});

test("group room routes mentions, suppresses NO_REPLY and resets stale human epoch", () => {
  const { store } = fixture();
  const guard = createBotLoopGuard({ store });
  const manager = createGroupRoomManager({ store, loopGuard: guard });
  manager.createRoom({ roomId: "room", title: "Room", leaderMemberId: "lead" });
  manager.addMember("room", {
    memberId: "lead",
    threadId: "thread-lead",
    botId: "bot-lead",
    displayName: "Lead",
    handle: "lead",
  });
  manager.addMember("room", {
    memberId: "worker",
    threadId: "thread-worker",
    botId: "bot-worker",
    displayName: "Worker",
    handle: "worker",
  });
  const human = manager.postMessage("room", {
    senderType: "human",
    senderName: "Alice",
    content: "@worker 请处理",
  });
  assert.deepEqual(human.wakeTargets, ["worker"]);
  assert.equal(
    manager.postMessage("room", {
      senderType: "agent",
      senderMemberId: "worker",
      senderName: "Worker",
      content: "[[NO_REPLY]]",
    }).suppressed,
    true,
  );
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS c FROM group_room_messages WHERE room_id='room'").get().c,
    1,
  );
  const oldEpoch = manager.getRoom("room").humanEpoch;
  assert.equal(
    manager.postMessage("room", {
      senderType: "agent",
      senderMemberId: "worker",
      senderName: "Worker",
      content: "old",
      humanEpoch: oldEpoch - 1,
    }).rejected,
    true,
  );
  manager.postMessage("room", { senderType: "human", senderName: "Alice", content: "reset" });
  assert.equal(manager.getRoom("room").humanEpoch, oldEpoch + 1);
  assert.equal(manager.getRoom("room").relayPaused, false);
});

test("room relay trips at max hops and stopRoomRelay increments generation", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({ store });
  manager.createRoom({ roomId: "r", title: "R", maxAgentHops: 1 });
  manager.addMember("r", {
    memberId: "a",
    threadId: "t",
    botId: "b",
    displayName: "A",
    handle: "a",
  });
  const result = manager.postMessage("r", {
    senderType: "agent",
    senderMemberId: "a",
    senderName: "A",
    content: "loop",
    hopCount: 1,
  });
  assert.equal(result.relayPaused, true);
  assert.equal(result.wakeTargets.length, 0);
  assert.equal(
    store.db
      .prepare(
        "SELECT COUNT(*) AS c FROM group_room_messages WHERE room_id='r' AND sender_type='system'",
      )
      .get().c,
    1,
  );
  const generation = manager.getRoom("r").relayGeneration;
  manager.stopRoomRelay("r");
  assert.equal(manager.getRoom("r").relayGeneration, generation + 1);
});

test("incremental context respects visibility, cursor, roster and memory versions and byte budgets", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({
    store,
    maxSingleMsgBytes: 40,
    maxContextBudgetBytes: 180,
  });
  manager.createRoom({ roomId: "r", title: "R" });
  manager.addMember("r", {
    memberId: "a",
    threadId: "ta",
    botId: "ba",
    displayName: "A",
    handle: "a",
  });
  manager.addMember("r", {
    memberId: "b",
    threadId: "tb",
    botId: "bb",
    displayName: "B",
    handle: "b",
  });
  manager.updateRoomMemory("r", { expectedVersion: 1, memoryMd: "memory" });
  manager.postMessage("r", {
    senderType: "human",
    senderName: "H",
    content: "x".repeat(200),
    visibleToMemberIds: ["a"],
  });
  manager.postMessage("r", {
    senderType: "agent",
    senderMemberId: "b",
    senderName: "B",
    content: "private",
    visibleToMemberIds: ["b"],
  });
  const context = manager.packIncrementalContext("r", "a");
  assert.equal(context.rosterIncluded, true);
  assert.equal(context.memoryIncluded, true);
  assert.ok(context.messages[0].content.includes("[truncated: fetch room seq"));
  assert.ok(Buffer.byteLength(context.context) <= 180);
  assert.equal(manager.packIncrementalContext("r", "a").messages.length, 0);
  manager.updateRoomMemory("r", { expectedVersion: 2, memoryMd: "new" });
  assert.equal(manager.packIncrementalContext("r", "a").memoryIncluded, true);
  assert.throws(
    () => manager.updateRoomMemory("r", { expectedVersion: 1, memoryMd: "bad" }),
    (error) => error.code === "MEMORY_VERSION_CONFLICT" && error.status === 409,
  );
});

test("delivery ledger is idempotent, stateful and recovers only dead owners", () => {
  const { store } = fixture();
  let clock = 10_000;
  const ledger = createDeliveryLedger({
    store,
    now: () => clock,
    staleAfterMs: 1000,
    isOwnerAlive: (pid, started) => pid === 7 && started === 70,
  });
  const first = ledger.recordObligation({
    sessionKey: "s",
    platform: "x",
    targetId: "t",
    content: "hello",
    maxAttempts: 2,
  });
  assert.equal(
    ledger.recordObligation({ sessionKey: "s", platform: "x", targetId: "t", content: "hello" })
      .obligation_id,
    first.obligation_id,
  );
  assert.equal(
    ledger.claimForAttempt(first.obligation_id, { pid: 7, startedAtMs: 70 }).status,
    "attempting",
  );
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 0);
  clock += 1001;
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 0);
  assert.equal(
    store.db
      .prepare("SELECT status FROM delivery_obligations WHERE obligation_id=?")
      .get(first.obligation_id).status,
    "abandoned",
  );
  const second = ledger.recordObligation({
    sessionKey: "s2",
    platform: "x",
    targetId: "t",
    content: "again",
    maxAttempts: 2,
  });
  assert.equal(
    ledger.claimForAttempt(second.obligation_id, { pid: 99, startedAtMs: 1 }).attempts,
    1,
  );
  clock += 1;
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 1);
  assert.equal(
    ledger.claimForAttempt(second.obligation_id, { pid: 8, startedAtMs: 80 }).attempts,
    2,
  );
  assert.equal(
    ledger.markFailed(second.obligation_id, { error: "no", permanent: true }).status,
    "abandoned",
  );
  const delivered = ledger.recordObligation({
    sessionKey: "s3",
    platform: "x",
    targetId: "t",
    content: "done",
  });
  assert.equal(
    ledger.claimForAttempt(delivered.obligation_id, { pid: 1, startedAtMs: 1 }).status,
    "attempting",
  );
  assert.equal(ledger.markDelivered(delivered.obligation_id).status, "delivered");
});

test("room manager rejects malformed inputs with INVALID_INPUT 400 and missing rooms with ROOM_NOT_FOUND 404 (P2-6)", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({ store });
  manager.createRoom({ roomId: "r", title: "R" });
  const isW9 = (code, status) => (error) => {
    assert.ok(error, "expected an error");
    assert.equal(error.code, code, `code (got ${error.code}: ${error.message})`);
    assert.equal(error.status, status, "status");
    return true;
  };

  // Missing room → 404 ROOM_NOT_FOUND.
  assert.throws(
    () => manager.addMember("missing", { memberId: "a", threadId: "t", botId: "b" }),
    isW9("ROOM_NOT_FOUND", 404),
  );
  assert.throws(
    () => manager.postMessage("missing", { senderType: "human", content: "x" }),
    isW9("ROOM_NOT_FOUND", 404),
  );
  assert.throws(() => manager.stopRoomRelay("missing"), isW9("ROOM_NOT_FOUND", 404));
  assert.throws(
    () => manager.updateRoomMemory("missing", { expectedVersion: 1, memoryMd: "x" }),
    isW9("ROOM_NOT_FOUND", 404),
  );

  // Malformed member fields → 400 INVALID_INPUT (never a raw SQLite bind error).
  assert.throws(
    () => manager.addMember("r", { memberId: { bad: true }, threadId: "t", botId: "b" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.addMember("r", { memberId: "a", threadId: "", botId: "b" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.addMember("r", { memberId: "a", threadId: "t", botId: 42 }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.addMember("r", { memberId: "a", threadId: "t", botId: "b", displayName: ["x"] }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () =>
      manager.addMember("r", {
        memberId: "a",
        threadId: "t",
        botId: "b",
        handle: "h".repeat(1000),
      }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.addMember("r", { memberId: "m".repeat(1000), threadId: "t", botId: "b" }),
    isW9("INVALID_INPUT", 400),
  );

  // Malformed message fields → 400 INVALID_INPUT.
  assert.throws(
    () => manager.postMessage("r", { senderType: "robot", content: "x" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "human", content: { bad: true } }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "human", senderName: 123, content: "x" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "agent", content: "x", hopCount: -1 }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "agent", content: "x", hopCount: 1.5 }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "agent", content: "x", hopCount: "2" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "agent", content: "x", hopCount: 100_000 }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "human", content: "x", replyToSeq: "1" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "human", content: "x", visibleToMemberIds: "a" }),
    isW9("INVALID_INPUT", 400),
  );
  assert.throws(
    () => manager.postMessage("r", { senderType: "human", content: "x", metadata: "nope" }),
    isW9("INVALID_INPUT", 400),
  );

  // Valid payloads still work after the rejected attempts.
  const member = manager.addMember("r", {
    memberId: "a",
    threadId: "t",
    botId: "b",
    displayName: "Alice",
    handle: "@alice",
  });
  assert.equal(member.memberId, "a");
  assert.equal(member.handle, "alice");
  const posted = manager.postMessage("r", {
    senderType: "human",
    senderName: "Alice",
    content: "hello",
    hopCount: 0,
  });
  assert.equal(posted.seq, 1);
  store.close();
});

test("parseRoomMentions supports @all / @全体 / @全体成员 / @所有人 and strips leading all-mentions", () => {
  const members = [{ memberId: "m1", displayName: "甲", handle: "jia" }];
  for (const token of ["@all", "@全体", "@全体成员", "@所有人"]) {
    const parsed = parseRoomMentions(`${token} 请汇报`, members, { isHuman: true });
    assert.equal(parsed.mentionAll, true, `${token} must set mentionAll for humans`);
    assert.equal(
      parsed.strippedLeadingMention,
      "请汇报",
      `${token} leading mention must be stripped`,
    );
  }
  // Agent senders also parse mentionAll (postMessage still gates on allowAgentMentions).
  assert.equal(parseRoomMentions("@全体成员 开会", members, { isHuman: false }).mentionAll, true);
  // Code spans are still masked and never treated as mentions.
  assert.equal(parseRoomMentions("`@全体成员`", members, { isHuman: true }).mentionAll, false);
  // Partial word boundaries: @alliance must not trigger mentionAll.
  assert.equal(parseRoomMentions("@alliance", members, { isHuman: true }).mentionAll, false);
});

test("LoopGuard rejects two consecutive low-information or no-new-entity turns (repetitive_loop)", () => {
  const { store } = fixture();
  const guard = createBotLoopGuard({ store, maxEvents: 50, windowMs: 600_000, maxHops: 10 });
  // Round 1: informative (new entities) → allowed.
  assert.equal(
    guard.admitMessage({
      scopeKey: "r",
      chainId: "c",
      senderId: "a",
      recipientId: "b",
      body: "build finished for module alpha",
    }).allowed,
    true,
  );
  // Round 2: same entities, different wording/sender → first no-new-entity round allowed.
  const second = guard.admitMessage({
    scopeKey: "r",
    chainId: "c",
    senderId: "b",
    recipientId: "a",
    body: "alpha build finished",
  });
  assert.equal(second.allowed, true, JSON.stringify(second));
  // Round 3: again no new entities → second consecutive no-new round is rejected.
  const third = guard.admitMessage({
    scopeKey: "r",
    chainId: "c",
    senderId: "a",
    recipientId: "b",
    body: "finished build alpha",
  });
  assert.deepEqual(third, { allowed: false, reason: "repetitive_loop" });

  // Low-information acks: first "好的" allowed (new chain), second consecutive ack rejected.
  assert.equal(
    guard.admitMessage({
      scopeKey: "r2",
      chainId: "c2",
      senderId: "a",
      recipientId: "b",
      body: "好的",
    }).allowed,
    true,
  );
  assert.deepEqual(
    guard.admitMessage({
      scopeKey: "r2",
      chainId: "c2",
      senderId: "b",
      recipientId: "a",
      body: "收到",
    }),
    { allowed: false, reason: "repetitive_loop" },
  );
  // A fresh entity breaks the loop and is admitted.
  assert.equal(
    guard.admitMessage({
      scopeKey: "r2",
      chainId: "c2",
      senderId: "a",
      recipientId: "b",
      body: "deploying release 42 now",
    }).allowed,
    true,
  );
});

test("packIncrementalContext trims from the tail, never skips trimmed messages, and always injects a compact ROSTER", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({
    store,
    maxSingleMsgBytes: 4000,
    maxContextBudgetBytes: 420,
  });
  manager.createRoom({ roomId: "r", title: "R", leaderMemberId: "lead" });
  manager.addMember("r", {
    memberId: "lead",
    threadId: "tl",
    botId: "bot:lead",
    displayName: "Lead",
    handle: "lead",
    roleSnapshot: "captain",
  });
  manager.addMember("r", {
    memberId: "w1",
    threadId: "tw",
    botId: "bot:w1",
    displayName: "Worker One",
    handle: "w1",
    roleSnapshot: "builder",
  });
  for (let i = 1; i <= 5; i++) {
    manager.postMessage("r", {
      senderType: "human",
      senderName: "Alice",
      content: `message-${i} ${"x".repeat(70)}`,
    });
  }
  const first = manager.packIncrementalContext("r", "w1");
  assert.equal(first.rosterIncluded, true, "ROSTER is injected on every wakeup");
  assert.ok(Array.isArray(first.roster) && first.roster.length === 2);
  const lead = first.roster.find((m) => m.memberId === "lead");
  const worker = first.roster.find((m) => m.memberId === "w1");
  assert.equal(lead.isLeader, true);
  assert.equal(lead.roleSnapshot, "captain");
  assert.equal(worker.roleSnapshot, "builder");
  assert.equal(first.leaderMemberId, "lead");
  assert.match(first.context, /^ROSTER \(leader: @lead\)/);
  assert.match(first.context, /Lead \(@lead\) \[lead\] role=captain \[leader\]/);
  assert.match(first.context, /Worker One \(@w1\) \[w1\] role=builder/);

  // Budget forces trimming: the oldest contiguous prefix is delivered, the rest stays behind the cursor.
  assert.ok(first.omittedSeqRange, "budget must have trimmed newer messages");
  assert.ok(first.messages.length >= 1);
  const deliveredSeqs = first.messages.map((m) => m.seq);
  assert.deepEqual(
    deliveredSeqs,
    Array.from({ length: deliveredSeqs.length }, (_, i) => i + 1),
    "delivered prefix is contiguous from seq 1",
  );
  const memberCursor = store.db
    .prepare(
      "SELECT last_delivered_seq FROM group_room_members WHERE room_id='r' AND member_id='w1'",
    )
    .get().last_delivered_seq;
  assert.equal(
    memberCursor,
    deliveredSeqs[deliveredSeqs.length - 1],
    "cursor advances only to the last delivered seq",
  );
  assert.ok(memberCursor < 5, "cursor must not jump to room.last_seq while messages are trimmed");

  // Subsequent wakeups pick up exactly the trimmed messages — nothing is skipped forever.
  const seen = [...deliveredSeqs];
  for (let guard = 0; guard < 10; guard++) {
    const next = manager.packIncrementalContext("r", "w1");
    if (next.messages.length === 0) break;
    assert.equal(next.rosterIncluded, true, "ROSTER still injected on follow-up wakeups");
    seen.push(...next.messages.map((m) => m.seq));
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5], "every message is eventually delivered in order");

  // Even when the first message alone exceeds the budget it is still delivered and the cursor advances.
  manager.postMessage("r", { senderType: "human", senderName: "Alice", content: "z".repeat(2000) });
  const huge = manager.packIncrementalContext("r", "w1");
  assert.equal(huge.messages.length, 1);
  assert.equal(huge.messages[0].seq, 6);
  assert.ok(Buffer.byteLength(huge.context) <= 420 + 32, "context is truncated to budget");
  const afterHuge = store.db
    .prepare(
      "SELECT last_delivered_seq FROM group_room_members WHERE room_id='r' AND member_id='w1'",
    )
    .get().last_delivered_seq;
  assert.equal(afterHuge, 6, "cursor advances past the oversized message to avoid a deadlock");
  assert.equal(manager.packIncrementalContext("r", "w1").messages.length, 0);
});

test("room manager updateRoom / archiveRoom / deleteRoom manage title, reply policy, hops and lifecycle", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({ store });
  manager.createRoom({ roomId: "r", title: "Old", maxAgentHops: 4 });
  manager.addMember("r", {
    memberId: "a",
    threadId: "t",
    botId: "bot:a",
    displayName: "A",
    handle: "a",
  });

  const updated = manager.updateRoom("r", {
    title: "New Title",
    replyPolicy: "leader",
    maxAgentHops: 2,
  });
  assert.equal(updated.title, "New Title");
  assert.equal(updated.unmentionedPolicy, "leader");
  assert.equal(updated.maxAgentHops, 2);
  // Object replyPolicy form updates unmentioned policy + allowAgentMentions.
  const updated2 = manager.updateRoom("r", {
    replyPolicy: { unmentionedPolicy: "all", allowAgentMentions: false },
  });
  assert.equal(updated2.unmentionedPolicy, "all");
  assert.equal(updated2.allowAgentMentions, false);
  assert.throws(
    () => manager.updateRoom("r", { replyPolicy: "bogus" }),
    (e) => e.code === "INVALID_INPUT" && e.status === 400,
  );
  assert.throws(
    () => manager.updateRoom("r", { maxAgentHops: 999 }),
    (e) => e.code === "INVALID_INPUT" && e.status === 400,
  );
  assert.throws(
    () => manager.updateRoom("missing", { title: "x" }),
    (e) => e.code === "ROOM_NOT_FOUND" && e.status === 404,
  );

  const archived = manager.archiveRoom("r");
  assert.equal(archived.relayPaused, true);
  assert.equal(archived.relayPauseReason, "archived");
  assert.ok(manager.getRoom("r"), "archive keeps the room row");

  assert.equal(manager.deleteRoom("r"), true);
  assert.equal(manager.getRoom("r"), null);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) AS c FROM group_room_members WHERE room_id='r'").get().c,
    0,
  );
  assert.equal(manager.deleteRoom("r"), false);
});

test("P0-4 rooms: soft-archive filter, ROOM_ARCHIVED guard, loose NO_REPLY, and active-only handle uniqueness", () => {
  const { store } = fixture();
  try {
    const manager = createGroupRoomManager({ store });
    manager.createRoom({ roomId: "r-active", title: "Active" });
    manager.createRoom({ roomId: "r-arch", title: "Archive me" });
    const archived = manager.archiveRoom("r-arch");
    assert.equal(archived.relayPaused, true);
    assert.equal(archived.relayPauseReason, "archived");

    // Default list hides archived rooms; includeArchived restores them.
    assert.deepEqual(
      manager.listRooms().map((r) => r.roomId),
      ["r-active"],
    );
    assert.deepEqual(
      manager
        .listRooms({ includeArchived: true })
        .map((r) => r.roomId)
        .sort(),
      ["r-active", "r-arch"],
    );

    // Human messages can no longer silently unarchive the room.
    assert.throws(
      () =>
        manager.postMessage("r-arch", { senderType: "human", senderName: "Alice", content: "hi" }),
      (e) => e.code === "ROOM_ARCHIVED" && e.status === 409,
    );
    const stillArchived = manager.getRoom("r-arch");
    assert.equal(stillArchived.relayPaused, true);
    assert.equal(stillArchived.relayPauseReason, "archived");
    assert.equal(stillArchived.humanEpoch, 1, "rejected human message must not bump human_epoch");

    // Handle is unique only among active members; removed members free it up.
    manager.addMember("r-active", {
      memberId: "m1",
      threadId: "t1",
      botId: "bot:1",
      displayName: "One",
      handle: "@dup",
    });
    assert.throws(
      () =>
        manager.addMember("r-active", {
          memberId: "m2",
          threadId: "t2",
          botId: "bot:2",
          displayName: "Two",
          handle: "dup",
        }),
      (e) => e.code === "HANDLE_CONFLICT" && e.status === 409,
    );
    assert.equal(manager.removeMember("r-active", "m1"), true);
    const reused = manager.addMember("r-active", {
      memberId: "m2",
      threadId: "t2",
      botId: "bot:2",
      displayName: "Two",
      handle: "dup",
    });
    assert.equal(reused.handle, "dup");
    assert.equal(reused.status, "active");
    const tableSql = store.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='group_room_members'")
      .get().sql;
    assert.ok(
      !/UNIQUE\s*\(\s*room_id\s*,\s*handle\s*\)/i.test(tableSql),
      "whole-table UNIQUE(room_id, handle) is gone",
    );

    // Loose [[NO_REPLY]] (backticks/punctuation/whitespace wrappers) is suppressed and never inserted.
    manager.addMember("r-active", {
      memberId: "m3",
      threadId: "t3",
      botId: "bot:3",
      displayName: "Three",
      handle: "three",
    });
    manager.createRoom({ roomId: "r-no-reply", title: "NR", leaderMemberId: "lead" });
    manager.addMember("r-no-reply", {
      memberId: "lead",
      threadId: "tl",
      botId: "bot:lead",
      displayName: "Lead",
      handle: "lead",
    });
    manager.addMember("r-no-reply", {
      memberId: "w",
      threadId: "tw",
      botId: "bot:w",
      displayName: "W",
      handle: "w",
    });
    const beforeSeq = manager.getRoom("r-no-reply").lastSeq;
    const silent = manager.postMessage("r-no-reply", {
      senderType: "agent",
      senderMemberId: "w",
      senderName: "W",
      content: "  `[[NO_REPLY]]`。 ",
    });
    assert.equal(silent.suppressed, true);
    assert.equal(silent.noReply, true);
    assert.equal(manager.getRoom("r-no-reply").lastSeq, beforeSeq);
    const spoken = manager.postMessage("r-no-reply", {
      senderType: "agent",
      senderMemberId: "w",
      senderName: "W",
      content: "I will say [[NO_REPLY]] in prose",
    });
    assert.equal(spoken.suppressed, undefined);
    assert.equal(manager.getRoom("r-no-reply").lastSeq, beforeSeq + 1);

    for (const t of [
      "[[NO_REPLY]]",
      " `[[NO_REPLY]]` ",
      "**[[NO_REPLY]]**",
      "[[NO_REPLY]]。",
      "「[[NO_REPLY]]」",
    ]) {
      assert.equal(isNoReplyOnly(t), true, t);
    }
    for (const t of ["[[NO_REPLY]] thanks", "done [[NO_REPLY]]", "", "NO_REPLY"]) {
      assert.equal(isNoReplyOnly(t), false, t);
    }
  } finally {
    store.close();
  }
});

test("P0-4 loop guard honours per-call maxHops and room maxAgentHops > 4 instead of hard-capping at 4", () => {
  const { store } = fixture();
  try {
    const guard = createBotLoopGuard({ store, maxHops: 4 });
    assert.equal(
      guard.admitMessage({
        scopeKey: "s1",
        senderId: "a",
        recipientId: "b",
        body: "alpha beta step five",
        hops: 4,
      }).reason,
      "max_hops",
    );
    assert.equal(
      guard.admitMessage({
        scopeKey: "s2",
        senderId: "a",
        recipientId: "b",
        body: "alpha beta step five",
        hops: 4,
        maxHops: 10,
      }).allowed,
      true,
    );
    assert.equal(
      guard.admitMessage({
        scopeKey: "s3",
        senderId: "a",
        recipientId: "b",
        body: "alpha beta step ten",
        hops: 10,
        maxHops: 10,
      }).reason,
      "max_hops",
    );

    const manager = createGroupRoomManager({ store, loopGuard: guard });
    manager.createRoom({
      roomId: "r-room-hops",
      maxAgentHops: 8,
      leaderMemberId: "lead",
      allowAgentMentions: true,
    });
    manager.addMember("r-room-hops", {
      memberId: "lead",
      threadId: "tl",
      botId: "bot:lead",
      displayName: "Lead",
      handle: "lead",
    });
    manager.addMember("r-room-hops", {
      memberId: "w",
      threadId: "tw",
      botId: "bot:w",
      displayName: "W",
      handle: "w",
    });
    const hop5 = manager.postMessage("r-room-hops", {
      senderType: "agent",
      senderMemberId: "w",
      senderName: "W",
      content: "@Lead unique fifth hop payload",
      hopCount: 5,
      chainId: "chain-room-hops",
    });
    assert.equal(
      hop5.relayPaused,
      false,
      "room max_agent_hops=8 must not prematurely pause at hop 5",
    );
    assert.deepEqual(
      hop5.wakeTargets,
      ["lead"],
      "loopGuard must use room maxAgentHops=8 instead of hardcoded 4",
    );
  } finally {
    store.close();
  }
});

test("P0-4 migration: legacy UNIQUE(room_id, handle) table is rebuilt losslessly for partial active uniqueness", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "w9-room-migrate-"));
  const dbPath = path.join(dir, "v3.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE group_room_members (
        room_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        host_id TEXT NOT NULL DEFAULT 'local',
        thread_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        handle TEXT NOT NULL,
        role_snapshot TEXT NOT NULL DEFAULT '',
        power_level INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'muted', 'removed')),
        joined_at_seq INTEGER NOT NULL DEFAULT 0,
        last_delivered_seq INTEGER NOT NULL DEFAULT 0,
        last_roster_version INTEGER NOT NULL DEFAULT 0,
        last_memory_version INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (room_id, member_id),
        UNIQUE (room_id, handle)
      );
      INSERT INTO group_room_members (room_id, member_id, thread_id, bot_id, display_name, handle, status, created_at_ms, updated_at_ms)
      VALUES ('r', 'old', 't-old', 'bot:old', 'Old', 'shared', 'removed', 1, 1);
    `);
    raw.close();

    const store = openV3Database(dbPath);
    try {
      const row = store.db.prepare("SELECT * FROM group_room_members WHERE member_id='old'").get();
      assert.equal(row.handle, "shared");
      assert.equal(row.status, "removed");
      const tableSql = store.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='group_room_members'")
        .get().sql;
      assert.ok(!/UNIQUE\s*\(\s*room_id\s*,\s*handle\s*\)/i.test(tableSql));

      const manager = createGroupRoomManager({ store });
      manager.createRoom({ roomId: "r", title: "R" });
      const fresh = manager.addMember("r", {
        memberId: "new",
        threadId: "t-new",
        botId: "bot:new",
        displayName: "New",
        handle: "shared",
      });
      assert.equal(fresh.status, "active");
      assert.throws(
        () =>
          manager.addMember("r", {
            memberId: "new2",
            threadId: "t-new2",
            botId: "bot:new2",
            displayName: "New2",
            handle: "shared",
          }),
        (e) => e.code === "HANDLE_CONFLICT" && e.status === 409,
      );
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

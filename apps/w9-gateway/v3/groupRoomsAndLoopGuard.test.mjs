import test from "node:test";
import assert from "node:assert/strict";
import { openV3Database } from "./db.mjs";
import {
  parseRoomMentions,
  createBotLoopGuard,
  createGroupRoomManager,
  createDeliveryLedger,
} from "./groupRoomsAndLoopGuard.mjs";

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
  const parsed = parseRoomMentions("@研究 Bot，@寻址；`@research` ``` @xunzhi ```", members, { isHuman: true });
  assert.deepEqual(parsed.mentionedMemberIds.sort(), ["m-cn", "m-long"]);
  assert.equal(parsed.strippedLeadingMention, "`@research` ``` @xunzhi ```");
  const urgent = parseRoomMentions("请 @!寻址", members, { isHuman: true });
  assert.deepEqual(urgent.steerMemberIds, ["m-cn"]);
  assert.deepEqual(parseRoomMentions("@all @所有人", members, { isHuman: false }).mentionedMemberIds, []);
  assert.equal(parseRoomMentions("@all 处理", members, { isHuman: true }).mentionAll, true);
  assert.deepEqual(parseRoomMentions("@研究", members, { isHuman: true, senderMemberId: "m-short" }).mentionedMemberIds, []);
  assert.deepEqual(parseRoomMentions("contact x@y.example or @scope/pkg", [{ memberId: "scope", displayName: "scope", handle: "scope" }], { isHuman: true }).mentionedMemberIds, []);
});

test("Hermes loop guard persists five gates and human reset", () => {
  const { store } = fixture();
  let clock = 1000;
  const guard = createBotLoopGuard({ store, maxEvents: 2, windowMs: 100, cooldownMs: 500, maxHops: 2, now: () => clock });
  assert.equal(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "one" }).allowed, true);
  assert.deepEqual(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "one" }), { allowed: false, reason: "duplicate" });
  assert.deepEqual(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "two", hops: 2 }), { allowed: false, reason: "max_hops" });
  assert.deepEqual(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "@b ok" }), { allowed: false, reason: "low_info_ping_pong" });
  assert.equal(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "two" }).allowed, true);
  assert.equal(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "three" }).reason, "window_tripped");
  assert.equal(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "four" }).reason, "cooldown");
  clock += 501;
  assert.deepEqual(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "a", recipientId: "b", body: "reply", isReplyToBot: true }), { allowed: true, notifyOnly: true, reason: "reply_to_reply_downgraded" });
  assert.equal(guard.admitMessage({ scopeKey: "r", chainId: "c", senderId: "human", recipientId: "b", body: "human", isHuman: true }).reason, "human_reset");
  assert.equal(guard.shouldEmitRuntimeNotice({ inboundIsBot: true }), false);
  assert.equal(guard.shouldEmitRuntimeNotice({ inboundIsBot: false }), true);
});

test("group room routes mentions, suppresses NO_REPLY and resets stale human epoch", () => {
  const { store } = fixture();
  const guard = createBotLoopGuard({ store });
  const manager = createGroupRoomManager({ store, loopGuard: guard });
  manager.createRoom({ roomId: "room", title: "Room", leaderMemberId: "lead" });
  manager.addMember("room", { memberId: "lead", threadId: "thread-lead", botId: "bot-lead", displayName: "Lead", handle: "lead" });
  manager.addMember("room", { memberId: "worker", threadId: "thread-worker", botId: "bot-worker", displayName: "Worker", handle: "worker" });
  const human = manager.postMessage("room", { senderType: "human", senderName: "Alice", content: "@worker 请处理" });
  assert.deepEqual(human.wakeTargets, ["worker"]);
  assert.equal(manager.postMessage("room", { senderType: "agent", senderMemberId: "worker", senderName: "Worker", content: "[[NO_REPLY]]" }).suppressed, true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM group_room_messages WHERE room_id='room'").get().c, 1);
  const oldEpoch = manager.getRoom("room").humanEpoch;
  assert.equal(manager.postMessage("room", { senderType: "agent", senderMemberId: "worker", senderName: "Worker", content: "old", humanEpoch: oldEpoch - 1 }).rejected, true);
  manager.postMessage("room", { senderType: "human", senderName: "Alice", content: "reset" });
  assert.equal(manager.getRoom("room").humanEpoch, oldEpoch + 1);
  assert.equal(manager.getRoom("room").relayPaused, false);
});

test("room relay trips at max hops and stopRoomRelay increments generation", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({ store });
  manager.createRoom({ roomId: "r", title: "R", maxAgentHops: 1 });
  manager.addMember("r", { memberId: "a", threadId: "t", botId: "b", displayName: "A", handle: "a" });
  const result = manager.postMessage("r", { senderType: "agent", senderMemberId: "a", senderName: "A", content: "loop", hopCount: 1 });
  assert.equal(result.relayPaused, true);
  assert.equal(result.wakeTargets.length, 0);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM group_room_messages WHERE room_id='r' AND sender_type='system'").get().c, 1);
  const generation = manager.getRoom("r").relayGeneration;
  manager.stopRoomRelay("r");
  assert.equal(manager.getRoom("r").relayGeneration, generation + 1);
});

test("incremental context respects visibility, cursor, roster and memory versions and byte budgets", () => {
  const { store } = fixture();
  const manager = createGroupRoomManager({ store, maxSingleMsgBytes: 40, maxContextBudgetBytes: 180 });
  manager.createRoom({ roomId: "r", title: "R" });
  manager.addMember("r", { memberId: "a", threadId: "ta", botId: "ba", displayName: "A", handle: "a" });
  manager.addMember("r", { memberId: "b", threadId: "tb", botId: "bb", displayName: "B", handle: "b" });
  manager.updateRoomMemory("r", { expectedVersion: 1, memoryMd: "memory" });
  manager.postMessage("r", { senderType: "human", senderName: "H", content: "x".repeat(200), visibleToMemberIds: ["a"] });
  manager.postMessage("r", { senderType: "agent", senderMemberId: "b", senderName: "B", content: "private", visibleToMemberIds: ["b"] });
  const context = manager.packIncrementalContext("r", "a");
  assert.equal(context.rosterIncluded, true);
  assert.equal(context.memoryIncluded, true);
  assert.ok(context.messages[0].content.includes("[truncated: fetch room seq"));
  assert.ok(Buffer.byteLength(context.context) <= 180);
  assert.equal(manager.packIncrementalContext("r", "a").messages.length, 0);
  manager.updateRoomMemory("r", { expectedVersion: 2, memoryMd: "new" });
  assert.equal(manager.packIncrementalContext("r", "a").memoryIncluded, true);
  assert.throws(() => manager.updateRoomMemory("r", { expectedVersion: 1, memoryMd: "bad" }), (error) => error.code === "MEMORY_VERSION_CONFLICT" && error.status === 409);
});

test("delivery ledger is idempotent, stateful and recovers only dead owners", () => {
  const { store } = fixture();
  let clock = 10_000;
  const ledger = createDeliveryLedger({ store, now: () => clock, staleAfterMs: 1000, isOwnerAlive: (pid, started) => pid === 7 && started === 70 });
  const first = ledger.recordObligation({ sessionKey: "s", platform: "x", targetId: "t", content: "hello", maxAttempts: 2 });
  assert.equal(ledger.recordObligation({ sessionKey: "s", platform: "x", targetId: "t", content: "hello" }).obligation_id, first.obligation_id);
  assert.equal(ledger.claimForAttempt(first.obligation_id, { pid: 7, startedAtMs: 70 }).status, "attempting");
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 0);
  clock += 1001;
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 0);
  assert.equal(store.db.prepare("SELECT status FROM delivery_obligations WHERE obligation_id=?").get(first.obligation_id).status, "abandoned");
  const second = ledger.recordObligation({ sessionKey: "s2", platform: "x", targetId: "t", content: "again", maxAttempts: 2 });
  assert.equal(ledger.claimForAttempt(second.obligation_id, { pid: 99, startedAtMs: 1 }).attempts, 1);
  clock += 1;
  assert.equal(ledger.sweepRecoverable({ currentPid: 8, currentStartedAtMs: 80 }).length, 1);
  assert.equal(ledger.claimForAttempt(second.obligation_id, { pid: 8, startedAtMs: 80 }).attempts, 2);
  assert.equal(ledger.markFailed(second.obligation_id, { error: "no", permanent: true }).status, "abandoned");
  const delivered = ledger.recordObligation({ sessionKey: "s3", platform: "x", targetId: "t", content: "done" });
  assert.equal(ledger.claimForAttempt(delivered.obligation_id, { pid: 1, startedAtMs: 1 }).status, "attempting");
  assert.equal(ledger.markDelivered(delivered.obligation_id).status, "delivered");
});

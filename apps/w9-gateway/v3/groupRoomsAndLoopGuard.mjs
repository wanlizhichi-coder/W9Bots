import { GROUP_NO_REPLY_MARKER, randomId, sha256Hex } from "./contracts.mjs";

const MAX_MEMORY_BYTES = 64 * 1024;
const DEFAULT_SINGLE_MSG_BYTES = 4 * 1024;
const DEFAULT_CONTEXT_BYTES = 16 * 1024;

function dbOf(store) {
  if (!store || !store.db || typeof store.db.prepare !== "function") {
    throw new TypeError("store must expose a db.prepare method");
  }
  return store.db;
}

function writeTx(store, fn) {
  if (typeof store?.withWriteTx === "function") return store.withWriteTx(fn);
  return fn(dbOf(store));
}

function jsonParse(value, fallback) {
  try {
    const parsed = JSON.parse(value ?? "");
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function json(value, fallback = {}) {
  try {
    return JSON.stringify(value ?? fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}

function rowCopy(row) {
  return row ? { ...row } : null;
}

function roomView(row) {
  if (!row) return null;
  return {
    ...row,
    roomId: row.room_id,
    allowAgentMentions: Boolean(row.allow_agent_mentions),
    relayPaused: Boolean(row.relay_paused),
    leaderMemberId: row.leader_member_id,
    unmentionedPolicy: row.unmentioned_policy,
    maxAgentHops: row.max_agent_hops,
    humanEpoch: row.human_epoch,
    relayGeneration: row.relay_generation,
    rosterVersion: row.roster_version,
    memoryVersion: row.memory_version,
    memoryMd: row.memory_md,
    lastSeq: row.last_seq,
  };
}

function memberView(row) {
  if (!row) return null;
  return {
    ...row,
    memberId: row.member_id,
    hostId: row.host_id,
    threadId: row.thread_id,
    botId: row.bot_id,
    displayName: row.display_name,
    roleSnapshot: row.role_snapshot,
    powerLevel: row.power_level,
    lastDeliveredSeq: row.last_delivered_seq,
    lastRosterVersion: row.last_roster_version,
    lastMemoryVersion: row.last_memory_version,
  };
}

function messageView(row) {
  if (!row) return null;
  return {
    ...row,
    roomId: row.room_id,
    messageId: row.message_id,
    senderType: row.sender_type,
    senderMemberId: row.sender_member_id,
    senderName: row.sender_name,
    mentionedMemberIds: jsonParse(row.mentioned_member_ids_json, []),
    visibleToMemberIds: row.visible_to_member_ids_json == null
      ? null
      : jsonParse(row.visible_to_member_ids_json, []),
    replyToSeq: row.reply_to_seq,
    hopCount: row.hop_count,
    humanEpoch: row.human_epoch,
    notifyOnly: Boolean(row.is_notify_only),
    metadata: jsonParse(row.metadata_json, {}),
  };
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

function truncateUtf8(text, maxBytes, suffix = "") {
  const value = String(text ?? "");
  if (utf8Bytes(value) <= maxBytes) return value;
  const suffixBytes = utf8Bytes(suffix);
  const room = Math.max(0, maxBytes - suffixBytes);
  let end = Math.min(value.length, room);
  while (end > 0 && utf8Bytes(value.slice(0, end)) > room) end--;
  return value.slice(0, end) + suffix;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function maskCode(text) {
  let masked = String(text ?? "");
  masked = masked.replace(/```[\s\S]*?```|```[\s\S]*$/g, (block) => block.replace(/[^\n]/g, " "));
  masked = masked.replace(/`[^`\n]*`/g, (inline) => inline.replace(/[^\n]/g, " "));
  return masked;
}

/** Parse mentions without treating Markdown code or email/package syntax as mentions. */
export function parseRoomMentions(text, members, options = {}) {
  const { isHuman = false, senderMemberId = null } = options;
  const source = String(text ?? "");
  const masked = maskCode(source);
  const normalizedMembers = (Array.isArray(members) ? members : [])
    .map((member) => ({
      memberId: member.memberId ?? member.member_id,
      displayName: String(member.displayName ?? member.display_name ?? "").trim(),
      handle: String(member.handle ?? "").replace(/^@/, "").trim(),
    }))
    .filter((member) => member.memberId && (member.displayName || member.handle));

  const aliases = [];
  for (const member of normalizedMembers) {
    for (const alias of [member.displayName, member.handle]) {
      if (alias) aliases.push({ alias, memberId: member.memberId });
    }
  }
  aliases.sort((a, b) => b.alias.length - a.alias.length);
  const aliasPattern = aliases.length
    ? aliases.map((item) => escapeRegExp(item.alias).replace(/ /g, "\\s+")).join("|")
    : "(?!)";
  const mentionRe = new RegExp(`(^|[^A-Za-z0-9_@./+\\-])@(!)?(${aliasPattern})(?=$|[^A-Za-z0-9_./+\\-])`, "giu");
  const mentioned = new Set();
  const steered = new Set();
  let mentionAll = false;
  const allRe = /(^|[^A-Za-z0-9_@./+\-])@(!)?(all|所有人)(?=$|[^A-Za-z0-9_./+\-])/giu;
  for (const match of masked.matchAll(allRe)) {
    if (isHuman) {
      mentionAll = true;
      if (match[2]) mentionAll = true;
    }
  }
  const aliasLookup = new Map();
  for (const item of aliases) aliasLookup.set(item.alias.toLocaleLowerCase(), item.memberId);
  for (const match of masked.matchAll(mentionRe)) {
    const id = aliasLookup.get(match[3].toLocaleLowerCase());
    if (!id || id === senderMemberId) continue;
    mentioned.add(id);
    if (match[2]) steered.add(id);
  }

  let strippedLeadingMention = source;
  const leadingAliasPattern = aliases.length
    ? aliases.map((item) => escapeRegExp(item.alias).replace(/ /g, "\\s+")).join("|")
    : "(?!)";
  const leadingRe = new RegExp(`^\\s*@!?(${leadingAliasPattern})(?=$|[^A-Za-z0-9_./+\\-])\\s*[,，。:：\\-!?！？;；\\)]?\\s*`, "iu");
  const leadingAllRe = /^\s*@(?:all|所有人)(?=$|[^A-Za-z0-9_./+\-])\s*[,，。:：\-!?！？;；\)]?\s*/iu;
  while (true) {
    const match = strippedLeadingMention.match(leadingRe);
    if (match) {
      strippedLeadingMention = strippedLeadingMention.slice(match[0].length);
      continue;
    }
    if (isHuman) {
      const allMatch = strippedLeadingMention.match(leadingAllRe);
      if (allMatch) {
        strippedLeadingMention = strippedLeadingMention.slice(allMatch[0].length);
        continue;
      }
    }
    break;
  }
  return {
    mentionedMemberIds: [...mentioned],
    steerMemberIds: [...steered],
    mentionAll,
    strippedLeadingMention,
  };
}

function normalizedBody(body) {
  return String(body ?? "").replace(/\s+/gu, " ").trim().toLocaleLowerCase();
}

function defaultAlive(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

export function createBotLoopGuard({
  store,
  maxEvents = 20,
  windowMs = 300_000,
  cooldownMs = 600_000,
  maxHops = 4,
  now = () => Date.now(),
} = {}) {
  const db = dbOf(store);
  const read = (scopeKey) => db.prepare("SELECT * FROM loop_guard_state WHERE scope_key = ?").get(scopeKey);
  const save = (scopeKey, events, cooldownUntil, chains) => {
    const timestamp = now();
    db.prepare(`INSERT INTO loop_guard_state(scope_key, events_json, cooldown_until_ms, chains_json, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET events_json=excluded.events_json,
      cooldown_until_ms=excluded.cooldown_until_ms, chains_json=excluded.chains_json,
      updated_at_ms=excluded.updated_at_ms`).run(scopeKey, json(events, []), cooldownUntil, json(chains, {}), timestamp);
  };
  const admitMessage = (input = {}) => {
    const {
      scopeKey = "default", chainId = "default", senderId = "", isHuman = false,
      recipientId = "", body = "", hops = 0, isReplyToBot = false, expectReply = false,
    } = input;
    const timestamp = now();
    return writeTx(store, () => {
      const state = read(scopeKey);
      let events = jsonParse(state?.events_json, []);
      let chains = jsonParse(state?.chains_json, {});
      if (!Array.isArray(events)) events = [];
      if (!chains || typeof chains !== "object" || Array.isArray(chains)) chains = {};
      events = events.filter((event) => timestamp - Number(event.at ?? 0) < windowMs);
      if (isHuman) {
        save(scopeKey, [], 0, {});
        return { allowed: true, notifyOnly: false, reason: "human_reset" };
      }
      const cooldownUntil = Number(state?.cooldown_until_ms ?? 0);
      if (cooldownUntil > timestamp) return { allowed: false, reason: "cooldown", cooldownUntilMs: cooldownUntil };
      if (events.length >= maxEvents) {
        const until = timestamp + cooldownMs;
        save(scopeKey, events, until, chains);
        return { allowed: false, reason: "window_tripped", cooldownUntilMs: until };
      }
      if (Number(hops) >= maxHops) return { allowed: false, reason: "max_hops" };
      const bodyHash = sha256Hex(normalizedBody(body));
      const duplicate = events.some((event) => event.senderId === senderId && event.recipientId === recipientId && event.bodyHash === bodyHash);
      if (duplicate) return { allowed: false, reason: "duplicate" };
      if (isReplyToBot && !expectReply) {
        const event = { at: timestamp, chainId, senderId, recipientId, bodyHash, notifyOnly: true };
        events.push(event);
        chains[chainId] = [...(Array.isArray(chains[chainId]) ? chains[chainId] : []), event].slice(-maxEvents);
        save(scopeKey, events, 0, chains);
        return { allowed: true, notifyOnly: true, reason: "reply_to_reply_downgraded" };
      }
      const lowInfo = /^(?:ok|done|收到|好的|谢谢|got\s+it)[.!。！!，,\s]*$/iu.test(String(body).replace(/@[^\s]+/gu, "").trim());
      if (lowInfo && /@/u.test(String(body))) return { allowed: false, reason: "low_info_ping_pong" };
      const event = { at: timestamp, chainId, senderId, recipientId, bodyHash, notifyOnly: false };
      events.push(event);
      chains[chainId] = [...(Array.isArray(chains[chainId]) ? chains[chainId] : []), event].slice(-maxEvents);
      save(scopeKey, events, 0, chains);
      return { allowed: true, notifyOnly: false, reason: "allowed" };
    });
  };
  return {
    admitMessage,
    shouldEmitRuntimeNotice({ inboundIsBot = false } = {}) {
      return !inboundIsBot;
    },
  };
}

export function createGroupRoomManager({
  store, loopGuard = null, maxSingleMsgBytes = DEFAULT_SINGLE_MSG_BYTES,
  maxContextBudgetBytes = DEFAULT_CONTEXT_BYTES, now = () => Date.now(),
} = {}) {
  const db = dbOf(store);
  const getRawRoom = (roomId) => db.prepare("SELECT * FROM group_rooms WHERE room_id = ?").get(roomId);
  const getRawMember = (roomId, memberId) => db.prepare("SELECT * FROM group_room_members WHERE room_id = ? AND member_id = ?").get(roomId, memberId);
  const activeMembers = (roomId) => db.prepare("SELECT * FROM group_room_members WHERE room_id = ? AND status = 'active' ORDER BY joined_at_seq, member_id").all(roomId);
  const insertMessage = (roomId, fields) => {
    const room = getRawRoom(roomId);
    const seq = Number(room.last_seq) + 1;
    const messageId = fields.messageId || randomId("msg");
    db.prepare(`INSERT INTO group_room_messages(room_id, seq, message_id, sender_type, sender_member_id, sender_name,
      content, mentioned_member_ids_json, visible_to_member_ids_json, reply_to_seq, hop_count, human_epoch,
      is_notify_only, metadata_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      roomId, seq, messageId, fields.senderType, fields.senderMemberId ?? null, fields.senderName ?? "",
      fields.content, json(fields.mentionedMemberIds ?? [], []), fields.visibleToMemberIds == null ? null : json(fields.visibleToMemberIds, []),
      fields.replyToSeq ?? null, Number(fields.hopCount ?? 0), Number(fields.humanEpoch ?? room.human_epoch),
      fields.notifyOnly ? 1 : 0, json(fields.metadata ?? {}, {}), now(),
    );
    db.prepare("UPDATE group_rooms SET last_seq = ?, updated_at_ms = ? WHERE room_id = ?").run(seq, now(), roomId);
    return messageView(db.prepare("SELECT * FROM group_room_messages WHERE room_id = ? AND seq = ?").get(roomId, seq));
  };
  const createRoom = (input = {}) => writeTx(store, () => {
    const roomId = String(input.roomId ?? "");
    if (!roomId) throw new TypeError("roomId is required");
    if (getRawRoom(roomId)) return roomView(getRawRoom(roomId));
    const timestamp = now();
    db.prepare(`INSERT INTO group_rooms(room_id, title, leader_member_id, unmentioned_policy, allow_agent_mentions,
      max_agent_hops, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      roomId, String(input.title ?? roomId), input.leaderMemberId ?? null,
      input.unmentionedPolicy ?? "none", input.allowAgentMentions === false ? 0 : 1,
      Number(input.maxAgentHops ?? 4), timestamp, timestamp,
    );
    return roomView(getRawRoom(roomId));
  });
  const addMember = (roomId, input = {}) => writeTx(store, () => {
    if (!getRawRoom(roomId)) throw new Error("ROOM_NOT_FOUND");
    const memberId = String(input.memberId ?? "");
    if (!memberId || !input.threadId || !input.botId) throw new TypeError("memberId, threadId and botId are required");
    const timestamp = now();
    const existing = getRawMember(roomId, memberId);
    if (existing) {
      db.prepare(`UPDATE group_room_members SET host_id=?, thread_id=?, bot_id=?, display_name=?, handle=?, role_snapshot=?,
        power_level=?, status='active', updated_at_ms=? WHERE room_id=? AND member_id=?`).run(
        input.hostId ?? "local", input.threadId, input.botId, input.displayName ?? memberId, String(input.handle ?? memberId).replace(/^@/, ""),
        input.roleSnapshot ?? "", Number(input.powerLevel ?? 0), timestamp, roomId, memberId,
      );
    } else {
      db.prepare(`INSERT INTO group_room_members(room_id, member_id, host_id, thread_id, bot_id, display_name, handle,
        role_snapshot, power_level, joined_at_seq, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        roomId, memberId, input.hostId ?? "local", input.threadId, input.botId, input.displayName ?? memberId,
        String(input.handle ?? memberId).replace(/^@/, ""), input.roleSnapshot ?? "", Number(input.powerLevel ?? 0),
        Number(getRawRoom(roomId).last_seq) + 1, timestamp, timestamp,
      );
    }
    db.prepare("UPDATE group_rooms SET roster_version = roster_version + 1, updated_at_ms = ? WHERE room_id = ?").run(timestamp, roomId);
    return memberView(getRawMember(roomId, memberId));
  });
  const removeMember = (roomId, memberId) => writeTx(store, () => {
    if (!getRawMember(roomId, memberId)) return false;
    const timestamp = now();
    db.prepare("UPDATE group_room_members SET status='removed', updated_at_ms=? WHERE room_id=? AND member_id=?").run(timestamp, roomId, memberId);
    db.prepare("UPDATE group_rooms SET roster_version = roster_version + 1, updated_at_ms = ? WHERE room_id = ?").run(timestamp, roomId);
    return true;
  });
  const updateRoomMemory = (roomId, input = {}) => writeTx(store, () => {
    const room = getRawRoom(roomId);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    if (Number(input.expectedVersion) !== Number(room.memory_version)) {
      const error = new Error("MEMORY_VERSION_CONFLICT");
      error.code = "MEMORY_VERSION_CONFLICT";
      error.status = 409;
      throw error;
    }
    const memoryMd = String(input.memoryMd ?? "");
    if (utf8Bytes(memoryMd) > MAX_MEMORY_BYTES) throw new RangeError("MEMORY_TOO_LARGE");
    db.prepare("UPDATE group_rooms SET memory_md=?, memory_version=memory_version+1, updated_at_ms=? WHERE room_id=?").run(memoryMd, now(), roomId);
    return roomView(getRawRoom(roomId));
  });
  const postMessage = (roomId, input = {}) => writeTx(store, () => {
    let room = getRawRoom(roomId);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    const senderType = input.senderType;
    if (!['human', 'agent', 'system'].includes(senderType)) throw new TypeError("invalid senderType");
    if (senderType === "agent" && input.humanEpoch != null && Number(input.humanEpoch) < Number(room.human_epoch)) {
      return { rejected: true, reason: "stale_human_epoch", wakeTargets: [] };
    }
    if (senderType === "agent" && input.content === GROUP_NO_REPLY_MARKER) {
      if (input.senderMemberId) db.prepare("UPDATE group_room_members SET last_delivered_seq=?, updated_at_ms=? WHERE room_id=? AND member_id=?").run(room.last_seq, now(), roomId, input.senderMemberId);
      return { suppressed: true, noReply: true, wakeTargets: [] };
    }
    if (senderType === "human") {
      db.prepare("UPDATE group_rooms SET human_epoch=human_epoch+1, relay_paused=0, relay_pause_reason=NULL, updated_at_ms=? WHERE room_id=?").run(now(), roomId);
      room = getRawRoom(roomId);
    }
    const members = activeMembers(roomId).map(memberView);
    const parsed = parseRoomMentions(input.content, members, { isHuman: senderType === "human", senderMemberId: input.senderMemberId ?? null });
    let targetIds = new Set();
    const addTarget = (id) => { if (id && id !== input.senderMemberId && members.some((member) => member.memberId === id)) targetIds.add(id); };
    if (parsed.mentionAll && (senderType === "human" || room.allow_agent_mentions)) members.forEach((member) => addTarget(member.memberId));
    if (room.allow_agent_mentions || senderType === "human") parsed.mentionedMemberIds.forEach(addTarget);
    if (input.replyToSeq != null) {
      const reply = db.prepare("SELECT sender_member_id FROM group_room_messages WHERE room_id=? AND seq=?").get(roomId, input.replyToSeq);
      if (reply?.sender_member_id) addTarget(reply.sender_member_id);
    }
    if (!targetIds.size) {
      if (room.unmentioned_policy === "all") members.forEach((member) => addTarget(member.memberId));
      if (room.unmentioned_policy === "leader") addTarget(room.leader_member_id);
      if (room.unmentioned_policy === "last_speaker") {
        const previous = db.prepare("SELECT sender_member_id FROM group_room_messages WHERE room_id=? ORDER BY seq DESC LIMIT 1").get(roomId);
        addTarget(previous?.sender_member_id);
      }
    }
    if (senderType === "agent" && input.senderMemberId && input.senderMemberId !== room.leader_member_id && room.leader_member_id) {
      targetIds = new Set([room.leader_member_id]);
    }
    let guardResult = { allowed: true, notifyOnly: false, reason: "not_applicable" };
    if (loopGuard && senderType === "agent" && targetIds.size) {
      const firstTarget = [...targetIds][0];
      guardResult = loopGuard.admitMessage({
        scopeKey: String(input.scopeKey ?? roomId), chainId: String(input.chainId ?? roomId), senderId: input.senderMemberId ?? input.senderName,
        isHuman: false, recipientId: firstTarget, body: input.content, hops: Number(input.hopCount ?? 0),
        isReplyToBot: Boolean(input.isReplyToBot ?? input.metadata?.isReplyToBot),
        expectReply: Boolean(input.expectReply ?? input.metadata?.expectReply),
      });
      if (!guardResult.allowed || guardResult.notifyOnly) targetIds.clear();
    }
    let hopCount = Number(input.hopCount ?? 0);
    const message = insertMessage(roomId, {
      senderType, senderMemberId: input.senderMemberId ?? null, senderName: input.senderName ?? "",
      content: String(input.content ?? ""), mentionedMemberIds: parsed.mentionedMemberIds,
      visibleToMemberIds: input.visibleToMemberIds ?? null, replyToSeq: input.replyToSeq ?? null, hopCount,
      humanEpoch: room.human_epoch, notifyOnly: guardResult.notifyOnly, metadata: input.metadata ?? {},
    });
    let relayPaused = Boolean(room.relay_paused);
    if (senderType === "agent" && hopCount >= Number(room.max_agent_hops)) {
      relayPaused = true;
      db.prepare("UPDATE group_rooms SET relay_paused=1, relay_pause_reason=?, updated_at_ms=? WHERE room_id=?").run("max_agent_hops", now(), roomId);
      insertMessage(roomId, { senderType: "system", senderName: "system", content: "Relay paused after reaching the maximum agent hop count. Human intervention is required.", hopCount, humanEpoch: room.human_epoch, metadata: { reason: "max_agent_hops" } });
      targetIds.clear();
    }
    if (relayPaused) targetIds.clear();
    return {
      message, seq: message.seq, messageId: message.messageId, wakeTargets: [...targetIds],
      parsedMentions: parsed, loopGuard: guardResult, relayPaused,
    };
  });
  const commitMemberCursor = (roomId, memberId, input = {}) => writeTx(store, () => {
    const member = getRawMember(roomId, memberId);
    if (!member) throw new Error("MEMBER_NOT_FOUND");
    db.prepare(`UPDATE group_room_members SET last_delivered_seq=?, last_roster_version=?, last_memory_version=?, updated_at_ms=?
      WHERE room_id=? AND member_id=?`).run(Number(input.seq ?? member.last_delivered_seq), Number(input.rosterVersion ?? member.last_roster_version), Number(input.memoryVersion ?? member.last_memory_version), now(), roomId, memberId);
    return memberView(getRawMember(roomId, memberId));
  });
  const packIncrementalContext = (roomId, memberId) => writeTx(store, () => {
    const room = getRawRoom(roomId);
    const member = getRawMember(roomId, memberId);
    if (!room) throw new Error("ROOM_NOT_FOUND");
    if (!member) throw new Error("MEMBER_NOT_FOUND");
    const rows = db.prepare("SELECT * FROM group_room_messages WHERE room_id=? AND seq>? ORDER BY seq").all(roomId, member.last_delivered_seq);
    const visible = rows.filter((row) => row.sender_member_id !== memberId && (row.visible_to_member_ids_json == null || jsonParse(row.visible_to_member_ids_json, []).includes(memberId)));
    const messages = visible.map((row) => {
      const item = messageView(row);
      const suffix = ` [truncated: fetch room seq ${row.seq}]`;
      item.content = truncateUtf8(item.content, maxSingleMsgBytes, suffix);
      return item;
    });
    const rosterIncluded = Number(member.last_roster_version) < Number(room.roster_version);
    const memoryIncluded = Number(member.last_memory_version) < Number(room.memory_version);
    const roster = rosterIncluded ? activeMembers(roomId).map(memberView) : null;
    const memory = memoryIncluded ? room.memory_md : null;
    const formatMessage = (item) => `[${item.seq}] ${item.senderName}: ${item.content}`;
    let selected = [...messages];
    const omitted = [];
    const compose = () => {
      const sections = [];
      if (rosterIncluded) sections.push(`ROSTER\n${roster.map((item) => `- ${item.displayName} (@${item.handle}) [${item.memberId}]`).join("\n")}`);
      if (memoryIncluded) sections.push(`ROOM_MEMORY\n${memory}`);
      sections.push(...selected.map(formatMessage));
      if (omitted.length) sections.push(`[omitted seq ${omitted[0]}-${omitted[1]} due context budget]`);
      return sections.join("\n");
    };
    while (utf8Bytes(compose()) > maxContextBudgetBytes && selected.length > 0) {
      const removed = selected.shift();
      omitted.push(removed.seq);
    }
    let context = compose();
    if (utf8Bytes(context) > maxContextBudgetBytes) context = truncateUtf8(context, maxContextBudgetBytes, "\n[truncated context]");
    commitMemberCursor(roomId, memberId, { seq: room.last_seq, rosterVersion: room.roster_version, memoryVersion: room.memory_version });
    return {
      roomId, memberId, messages: selected, roster, memory, rosterIncluded, memoryIncluded,
      omittedSeqRange: omitted.length ? [omitted[0], omitted[omitted.length - 1]] : null,
      context, nextSeq: room.last_seq, rosterVersion: room.roster_version, memoryVersion: room.memory_version,
    };
  });
  const stopRoomRelay = (roomId) => writeTx(store, () => {
    if (!getRawRoom(roomId)) throw new Error("ROOM_NOT_FOUND");
    db.prepare("UPDATE group_rooms SET relay_generation=relay_generation+1, relay_paused=1, relay_pause_reason=?, updated_at_ms=? WHERE room_id=?").run("stopped", now(), roomId);
    return roomView(getRawRoom(roomId));
  });
  return {
    createRoom, getRoom: (roomId) => roomView(getRawRoom(roomId)), listRooms: () => db.prepare("SELECT * FROM group_rooms ORDER BY created_at_ms, room_id").all().map(roomView),
    addMember, removeMember, updateRoomMemory, postMessage, packIncrementalContext, commitMemberCursor, stopRoomRelay,
  };
}

export function createDeliveryLedger({ store, staleAfterMs = 86_400_000, now = () => Date.now(), isOwnerAlive = defaultAlive } = {}) {
  const db = dbOf(store);
  const view = (row) => row ? {
    ...row,
    obligationId: row.obligation_id,
    sessionKey: row.session_key,
    platform: row.platform,
    instanceId: row.instance_id,
    targetId: row.target_id,
    routingMetadata: jsonParse(row.routing_metadata_json, {}),
  } : null;
  const recordObligation = (input = {}) => writeTx(store, () => {
    const obligationId = sha256Hex(`${input.sessionKey ?? ""}|${input.targetId ?? ""}|${input.content ?? ""}`).slice(0, 24);
    const timestamp = now();
    db.prepare(`INSERT OR IGNORE INTO delivery_obligations(obligation_id, session_key, platform, instance_id, target_id, content,
      status, max_attempts, routing_metadata_json, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(
      obligationId, input.sessionKey ?? "", input.platform ?? "", input.instanceId ?? "default", input.targetId ?? "", input.content ?? "",
      Number(input.maxAttempts ?? 3), json(input.routingMetadata ?? {}, {}), timestamp, timestamp,
    );
    return view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId));
  });
  const claimForAttempt = (obligationId, owner = {}) => writeTx(store, () => {
    const row = db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId);
    if (!row || !['pending', 'failed'].includes(row.status) || Number(row.retry_not_before_ms) > now()) return null;
    const attempts = Number(row.attempts) + 1;
    db.prepare(`UPDATE delivery_obligations SET status='attempting', attempts=?, owner_pid=?, owner_started_at_ms=?, updated_at_ms=? WHERE obligation_id=? AND status IN ('pending','failed')`).run(
      attempts, Number(owner.pid), Number(owner.startedAtMs), now(), obligationId,
    );
    return view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId));
  });
  const markDelivered = (obligationId) => writeTx(store, () => {
    db.prepare("UPDATE delivery_obligations SET status='delivered', owner_pid=NULL, owner_started_at_ms=NULL, updated_at_ms=? WHERE obligation_id=?").run(now(), obligationId);
    return view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId));
  });
  const markFailed = (obligationId, input = {}) => writeTx(store, () => {
    const row = db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId);
    if (!row) return null;
    const abandoned = Boolean(input.permanent) || Number(row.attempts) >= Number(row.max_attempts);
    db.prepare(`UPDATE delivery_obligations SET status=?, retry_not_before_ms=?, last_error=?, owner_pid=NULL, owner_started_at_ms=NULL, updated_at_ms=? WHERE obligation_id=?`).run(
      abandoned ? "abandoned" : "failed", abandoned ? 0 : now() + Number(input.backoffMs ?? 30_000), input.error == null ? null : String(input.error), now(), obligationId,
    );
    return view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId));
  });
  const sweepRecoverable = (input = {}) => writeTx(store, () => {
    const timestamp = now();
    const rows = db.prepare("SELECT * FROM delivery_obligations WHERE status='attempting'").all();
    const recovered = [];
    for (const row of rows) {
      if (timestamp - Number(row.updated_at_ms) >= staleAfterMs) {
        db.prepare("UPDATE delivery_obligations SET status='abandoned', last_error=?, updated_at_ms=? WHERE obligation_id=? AND status='attempting'").run("stale attempting obligation", timestamp, row.obligation_id);
        continue;
      }
      const sameOwner = Number(row.owner_pid) === Number(input.currentPid) && Number(row.owner_started_at_ms) === Number(input.currentStartedAtMs);
      let alive = sameOwner;
      if (!sameOwner) {
        try { alive = Boolean(isOwnerAlive(row.owner_pid, row.owner_started_at_ms)); } catch { alive = false; }
      }
      if (!alive) {
        db.prepare("UPDATE delivery_obligations SET status='pending', owner_pid=NULL, owner_started_at_ms=NULL, retry_not_before_ms=0, updated_at_ms=? WHERE obligation_id=? AND status='attempting'").run(timestamp, row.obligation_id);
        recovered.push(row.obligation_id);
      }
    }
    return recovered.map((id) => view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(id)));
  });
  return { recordObligation, claimForAttempt, markDelivered, markFailed, sweepRecoverable };
}


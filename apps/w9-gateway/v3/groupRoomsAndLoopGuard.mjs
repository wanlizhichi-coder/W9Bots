import { randomId, sha256Hex, W9Error } from "./contracts.mjs";

const MAX_MEMORY_BYTES = 64 * 1024;
const DEFAULT_SINGLE_MSG_BYTES = 4 * 1024;
const DEFAULT_CONTEXT_BYTES = 16 * 1024;
// [P2-6] Input bounds for room payloads.
const MAX_ROOM_ID_LENGTH = 256;
const MAX_ROOM_LABEL_LENGTH = 256;
const MAX_ROOM_HOP_COUNT = 64;

function roomNotFound(roomId) {
  return new W9Error("ROOM_NOT_FOUND", "ROOM_NOT_FOUND", 404, { roomId: roomId ?? null });
}

function invalidInput(message) {
  return new W9Error("INVALID_INPUT", message, 400);
}

// Standalone `[[NO_REPLY]]`, optionally wrapped in backticks, markdown or
// sentence punctuation/whitespace (e.g. "`[[NO_REPLY]]`。"). Anything with
// actual prose around the marker is NOT treated as a silent reply.
const NO_REPLY_ONLY_RE =
  /^[\s`*_~'"“”‘’()[\]{}<>《》【】「」『』.,，。!！?？:：;；、\-—–|/\\]*\[\[\s*NO_REPLY\s*\]\][\s`*_~'"“”‘’()[\]{}<>《》【】「」『』.,，。!！?？:：;；、\-—–|/\\]*$/iu;

export function isNoReplyOnly(text) {
  return NO_REPLY_ONLY_RE.test(String(text ?? ""));
}

function isHandleUniqueError(err) {
  const message = String(err?.message ?? "");
  return (
    err?.code === "SQLITE_CONSTRAINT_UNIQUE" ||
    /UNIQUE constraint failed:\s*group_room_members\.room_id,\s*group_room_members\.handle/i.test(
      message,
    )
  );
}

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireNonEmptyString(
  value,
  field,
  { required = true, maxLength = MAX_ROOM_ID_LENGTH } = {},
) {
  if (value === undefined || value === null) {
    if (!required) return undefined;
    throw invalidInput(`${field} must be a non-empty string`);
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidInput(`${field} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw invalidInput(`${field} exceeds maximum length ${maxLength}`);
  }
  return value;
}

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

function roomView(row) {
  if (!row) return null;
  return {
    ...row,
    roomId: row.room_id,
    allowAgentMentions: Boolean(row.allow_agent_mentions),
    relayPaused: Boolean(row.relay_paused),
    relayPauseReason: row.relay_pause_reason ?? null,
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
    visibleToMemberIds:
      row.visible_to_member_ids_json == null ? null : jsonParse(row.visible_to_member_ids_json, []),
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
  const { senderMemberId = null } = options;
  const source = String(text ?? "");
  const masked = maskCode(source);
  const normalizedMembers = (Array.isArray(members) ? members : [])
    .map((member) => ({
      memberId: member.memberId ?? member.member_id,
      displayName: String(member.displayName ?? member.display_name ?? "").trim(),
      handle: String(member.handle ?? "")
        .replace(/^@/, "")
        .trim(),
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
  const mentionRe = new RegExp(
    `(^|[^A-Za-z0-9_@./+\\-])@(!)?(${aliasPattern})(?=$|[^A-Za-z0-9_./+\\-])`,
    "giu",
  );
  const mentioned = new Set();
  const steered = new Set();
  let mentionAll = false;
  // @all / @全体 / @全体成员 / @所有人 (longest alternatives first).
  const allRe = /(^|[^A-Za-z0-9_@./+-])@(!)?(全体成员|所有人|全体|all)(?=$|[^A-Za-z0-9_./+-])/giu;
  for (const match of masked.matchAll(allRe)) {
    if (match[3]) mentionAll = true;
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
  const leadingRe = new RegExp(
    `^\\s*@!?(${leadingAliasPattern})(?=$|[^A-Za-z0-9_./+\\-])\\s*[,，。:：\\-!?！？;；\\)]?\\s*`,
    "iu",
  );
  const leadingAllRe =
    /^\s*@!?(?:全体成员|所有人|全体|all)(?=$|[^A-Za-z0-9_./+-])\s*[,，。:：\-!?！？;；)]?\s*/iu;
  while (true) {
    const match = strippedLeadingMention.match(leadingRe);
    if (match) {
      strippedLeadingMention = strippedLeadingMention.slice(match[0].length);
      continue;
    }
    {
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
  return String(body ?? "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase();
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

const LOW_INFO_RE =
  /^(?:ok|okay|done|yes|no|sure|thanks|thank\s+you|got\s+it|收到|好的|好|嗯|行|可以|明白|了解|知道了|没问题|谢谢|感谢|赞|👌|👍)[.!。！!，,\s]*$/iu;
const ENTITY_STOPWORDS = new Set([
  "ok",
  "okay",
  "done",
  "yes",
  "no",
  "sure",
  "thanks",
  "thank",
  "you",
  "got",
  "it",
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "to",
  "of",
  "and",
  "or",
  "in",
  "on",
  "at",
  "for",
  "with",
  "this",
  "that",
  "please",
  "pls",
  "hi",
  "hello",
  "hey",
  "just",
  "now",
  "again",
  "still",
  "very",
  "so",
  "then",
  "收到",
  "好的",
  "好",
  "嗯",
  "行",
  "可以",
  "明白",
  "了解",
  "知道了",
  "没问题",
  "谢谢",
  "感谢",
  "请",
  "的",
  "了",
]);

/**
 * Extract informational entities from a bot message for repetition detection.
 * Mentions are stripped (they carry routing, not content) and stopwords are
 * dropped so that "ok @b" / "好的 @a" style acks produce an empty token set.
 */
function extractMessageEntities(body) {
  const stripped = String(body ?? "")
    .replace(/@!?[^\s@]+/gu, " ")
    .replace(/```[\s\S]*?```|`[^`]*`/g, (block) => ` ${block.replace(/[`]/g, " ")} `)
    .trim();
  const tokens = (stripped.toLocaleLowerCase().match(/[a-z0-9_]+|[\u3400-\u9fff]+/gu) ?? [])
    .flatMap((token) => {
      // Split long CJK runs into bigrams so "状态更新" vs "状态更新一下" still share entities.
      if (/^[\u3400-\u9fff]+$/u.test(token) && token.length > 2) {
        const grams = [];
        for (let i = 0; i < token.length - 1; i++) grams.push(token.slice(i, i + 2));
        return grams;
      }
      return [token];
    })
    .filter((token) => token.length >= 2 || /^[\u3400-\u9fff]+$/u.test(token))
    .filter((token) => !ENTITY_STOPWORDS.has(token));
  const unique = [...new Set(tokens)].slice(0, 24);
  const lowInfo = unique.length === 0 || LOW_INFO_RE.test(stripped);
  return { tokens: unique, lowInfo };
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
  const read = (scopeKey) =>
    db.prepare("SELECT * FROM loop_guard_state WHERE scope_key = ?").get(scopeKey);
  const save = (scopeKey, events, cooldownUntil, chains) => {
    const timestamp = now();
    db.prepare(`INSERT INTO loop_guard_state(scope_key, events_json, cooldown_until_ms, chains_json, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET events_json=excluded.events_json,
      cooldown_until_ms=excluded.cooldown_until_ms, chains_json=excluded.chains_json,
      updated_at_ms=excluded.updated_at_ms`).run(
      scopeKey,
      json(events, []),
      cooldownUntil,
      json(chains, {}),
      timestamp,
    );
  };
  const admitMessage = (input = {}) => {
    const {
      scopeKey = "default",
      chainId = "default",
      senderId = "",
      isHuman = false,
      recipientId = "",
      body = "",
      hops = 0,
      isReplyToBot = false,
      expectReply = false,
      maxHops: callMaxHops,
    } = input;
    const requestedMaxHops = Number(callMaxHops);
    const effectiveMaxHops =
      callMaxHops !== undefined &&
      callMaxHops !== null &&
      Number.isFinite(requestedMaxHops) &&
      requestedMaxHops >= 0
        ? requestedMaxHops
        : maxHops;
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
      if (cooldownUntil > timestamp)
        return { allowed: false, reason: "cooldown", cooldownUntilMs: cooldownUntil };
      if (events.length >= maxEvents) {
        const until = timestamp + cooldownMs;
        save(scopeKey, events, until, chains);
        return { allowed: false, reason: "window_tripped", cooldownUntilMs: until };
      }
      if (Number(hops) >= effectiveMaxHops) return { allowed: false, reason: "max_hops" };
      const bodyHash = sha256Hex(normalizedBody(body));
      const duplicate = events.some(
        (event) =>
          event.senderId === senderId &&
          event.recipientId === recipientId &&
          event.bodyHash === bodyHash,
      );
      if (duplicate) return { allowed: false, reason: "duplicate" };
      const { tokens: entities, lowInfo } = extractMessageEntities(body);
      // Anti-parroting: reject when two consecutive turns in the same chain add
      // no new entities (or are low-information acks), which stops infinite
      // "ack → ack" / paraphrased-echo relays that exact-hash dedupe cannot see.
      const chainEvents = Array.isArray(chains[chainId]) ? chains[chainId] : [];
      const priorEntities = new Set();
      for (const event of chainEvents) {
        if (Array.isArray(event?.entities))
          for (const token of event.entities) priorEntities.add(token);
      }
      const hasNewEntities = entities.some((token) => !priorEntities.has(token));
      const noNewEntities = !hasNewEntities;
      const previous = chainEvents.length ? chainEvents[chainEvents.length - 1] : null;
      const previousUninformative = Boolean(
        previous && (previous.lowInfo === true || previous.noNewEntities === true),
      );
      if ((lowInfo || noNewEntities) && previousUninformative) {
        return { allowed: false, reason: "repetitive_loop" };
      }
      if (isReplyToBot && !expectReply) {
        const event = {
          at: timestamp,
          chainId,
          senderId,
          recipientId,
          bodyHash,
          notifyOnly: true,
          lowInfo,
          noNewEntities,
          entities,
        };
        events.push(event);
        chains[chainId] = [...chainEvents, event].slice(-maxEvents);
        save(scopeKey, events, 0, chains);
        return { allowed: true, notifyOnly: true, reason: "reply_to_reply_downgraded" };
      }
      if (lowInfo && /@/u.test(String(body)))
        return { allowed: false, reason: "low_info_ping_pong" };
      const event = {
        at: timestamp,
        chainId,
        senderId,
        recipientId,
        bodyHash,
        notifyOnly: false,
        lowInfo,
        noNewEntities,
        entities,
      };
      events.push(event);
      chains[chainId] = [...chainEvents, event].slice(-maxEvents);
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
  store,
  loopGuard = null,
  maxSingleMsgBytes = DEFAULT_SINGLE_MSG_BYTES,
  maxContextBudgetBytes = DEFAULT_CONTEXT_BYTES,
  now = () => Date.now(),
} = {}) {
  const db = dbOf(store);
  const getRawRoom = (roomId) =>
    db.prepare("SELECT * FROM group_rooms WHERE room_id = ?").get(roomId);
  const getRawMember = (roomId, memberId) =>
    db
      .prepare("SELECT * FROM group_room_members WHERE room_id = ? AND member_id = ?")
      .get(roomId, memberId);
  const activeMembers = (roomId) =>
    db
      .prepare(
        "SELECT * FROM group_room_members WHERE room_id = ? AND status = 'active' ORDER BY joined_at_seq, member_id",
      )
      .all(roomId);
  const insertMessage = (roomId, fields) => {
    const room = getRawRoom(roomId);
    const seq = Number(room.last_seq) + 1;
    const messageId = fields.messageId || randomId("msg");
    db.prepare(`INSERT INTO group_room_messages(room_id, seq, message_id, sender_type, sender_member_id, sender_name,
      content, mentioned_member_ids_json, visible_to_member_ids_json, reply_to_seq, hop_count, human_epoch,
      is_notify_only, metadata_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      roomId,
      seq,
      messageId,
      fields.senderType,
      fields.senderMemberId ?? null,
      fields.senderName ?? "",
      fields.content,
      json(fields.mentionedMemberIds ?? [], []),
      fields.visibleToMemberIds == null ? null : json(fields.visibleToMemberIds, []),
      fields.replyToSeq ?? null,
      Number(fields.hopCount ?? 0),
      Number(fields.humanEpoch ?? room.human_epoch),
      fields.notifyOnly ? 1 : 0,
      json(fields.metadata ?? {}, {}),
      now(),
    );
    db.prepare("UPDATE group_rooms SET last_seq = ?, updated_at_ms = ? WHERE room_id = ?").run(
      seq,
      now(),
      roomId,
    );
    return messageView(
      db
        .prepare("SELECT * FROM group_room_messages WHERE room_id = ? AND seq = ?")
        .get(roomId, seq),
    );
  };
  const createRoom = (input = {}) =>
    writeTx(store, () => {
      const roomId = String(input.roomId ?? "");
      if (!roomId) throw new TypeError("roomId is required");
      if (getRawRoom(roomId)) return roomView(getRawRoom(roomId));
      const timestamp = now();
      db.prepare(`INSERT INTO group_rooms(room_id, title, leader_member_id, unmentioned_policy, allow_agent_mentions,
      max_agent_hops, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        roomId,
        String(input.title ?? roomId),
        input.leaderMemberId ?? null,
        input.unmentionedPolicy ?? "none",
        input.allowAgentMentions === false ? 0 : 1,
        Number(input.maxAgentHops ?? 4),
        timestamp,
        timestamp,
      );
      return roomView(getRawRoom(roomId));
    });
  const addMember = (roomId, input = {}) =>
    writeTx(store, () => {
      if (!getRawRoom(roomId)) throw roomNotFound(roomId);
      if (!isPlainRecord(input)) throw invalidInput("member payload must be an object");
      const memberId = requireNonEmptyString(input.memberId, "memberId");
      const threadId = requireNonEmptyString(input.threadId, "threadId");
      const botId = requireNonEmptyString(input.botId, "botId");
      const displayName = requireNonEmptyString(input.displayName, "displayName", {
        required: false,
        maxLength: MAX_ROOM_LABEL_LENGTH,
      });
      const handle = requireNonEmptyString(input.handle, "handle", {
        required: false,
        maxLength: MAX_ROOM_LABEL_LENGTH,
      });
      const hostId = requireNonEmptyString(input.hostId, "hostId", { required: false });
      const roleSnapshot = requireNonEmptyString(input.roleSnapshot, "roleSnapshot", {
        required: false,
        maxLength: MAX_ROOM_LABEL_LENGTH,
      });
      if (
        input.powerLevel !== undefined &&
        input.powerLevel !== null &&
        !Number.isFinite(Number(input.powerLevel))
      ) {
        throw invalidInput("powerLevel must be a finite number");
      }
      const effectiveDisplayName = displayName ?? memberId;
      const effectiveHandle = (handle ?? memberId).replace(/^@/, "");
      const timestamp = now();
      const handleOwner = db
        .prepare(
          "SELECT member_id FROM group_room_members WHERE room_id = ? AND handle = ? AND status = 'active' AND member_id <> ?",
        )
        .get(roomId, effectiveHandle, memberId);
      if (handleOwner) {
        throw new W9Error(
          "HANDLE_CONFLICT",
          `handle @${effectiveHandle} is already used by active member ${handleOwner.member_id}`,
          409,
          { roomId, handle: effectiveHandle, memberId: handleOwner.member_id },
        );
      }
      const existing = getRawMember(roomId, memberId);
      try {
        if (existing) {
          db.prepare(`UPDATE group_room_members SET host_id=?, thread_id=?, bot_id=?, display_name=?, handle=?, role_snapshot=?,
          power_level=?, status='active', updated_at_ms=? WHERE room_id=? AND member_id=?`).run(
            hostId ?? "local",
            threadId,
            botId,
            effectiveDisplayName,
            effectiveHandle,
            roleSnapshot ?? "",
            Number(input.powerLevel ?? 0),
            timestamp,
            roomId,
            memberId,
          );
        } else {
          db.prepare(`INSERT INTO group_room_members(room_id, member_id, host_id, thread_id, bot_id, display_name, handle,
          role_snapshot, power_level, joined_at_seq, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            roomId,
            memberId,
            hostId ?? "local",
            threadId,
            botId,
            effectiveDisplayName,
            effectiveHandle,
            roleSnapshot ?? "",
            Number(input.powerLevel ?? 0),
            Number(getRawRoom(roomId).last_seq) + 1,
            timestamp,
            timestamp,
          );
        }
      } catch (err) {
        if (isHandleUniqueError(err)) {
          throw new W9Error(
            "HANDLE_CONFLICT",
            `handle @${effectiveHandle} is already used by another active member in room ${roomId}`,
            409,
            { roomId, handle: effectiveHandle },
          );
        }
        throw err;
      }
      db.prepare(
        "UPDATE group_rooms SET roster_version = roster_version + 1, updated_at_ms = ? WHERE room_id = ?",
      ).run(timestamp, roomId);
      return memberView(getRawMember(roomId, memberId));
    });
  const removeMember = (roomId, memberId) =>
    writeTx(store, () => {
      if (!getRawMember(roomId, memberId)) return false;
      const timestamp = now();
      db.prepare(
        "UPDATE group_room_members SET status='removed', updated_at_ms=? WHERE room_id=? AND member_id=?",
      ).run(timestamp, roomId, memberId);
      db.prepare(
        "UPDATE group_rooms SET roster_version = roster_version + 1, updated_at_ms = ? WHERE room_id = ?",
      ).run(timestamp, roomId);
      return true;
    });
  const updateRoomMemory = (roomId, input = {}) =>
    writeTx(store, () => {
      const room = getRawRoom(roomId);
      if (!room) throw roomNotFound(roomId);
      if (Number(input.expectedVersion) !== Number(room.memory_version)) {
        const error = new Error("MEMORY_VERSION_CONFLICT");
        error.code = "MEMORY_VERSION_CONFLICT";
        error.status = 409;
        throw error;
      }
      const memoryMd = String(input.memoryMd ?? "");
      if (utf8Bytes(memoryMd) > MAX_MEMORY_BYTES) throw new RangeError("MEMORY_TOO_LARGE");
      db.prepare(
        "UPDATE group_rooms SET memory_md=?, memory_version=memory_version+1, updated_at_ms=? WHERE room_id=?",
      ).run(memoryMd, now(), roomId);
      return roomView(getRawRoom(roomId));
    });
  const postMessage = (roomId, input = {}) =>
    writeTx(store, () => {
      let room = getRawRoom(roomId);
      if (!room) throw roomNotFound(roomId);
      if (String(room.relay_pause_reason ?? "") === "archived") {
        throw new W9Error(
          "ROOM_ARCHIVED",
          `room ${roomId} is archived and cannot accept new messages`,
          409,
          { roomId },
        );
      }
      if (!isPlainRecord(input)) throw invalidInput("message payload must be an object");
      const senderType = input.senderType;
      if (!["human", "agent", "system"].includes(senderType))
        throw invalidInput("invalid senderType");
      if (
        input.content !== undefined &&
        input.content !== null &&
        typeof input.content !== "string"
      ) {
        throw invalidInput("content must be a string");
      }
      if (
        input.senderName !== undefined &&
        input.senderName !== null &&
        typeof input.senderName !== "string"
      ) {
        throw invalidInput("senderName must be a string");
      }
      if (input.senderMemberId !== undefined && input.senderMemberId !== null) {
        requireNonEmptyString(input.senderMemberId, "senderMemberId");
      }
      if (input.replyToSeq !== undefined && input.replyToSeq !== null) {
        if (!Number.isInteger(input.replyToSeq) || input.replyToSeq < 0) {
          throw invalidInput("replyToSeq must be a non-negative integer");
        }
      }
      const hopCountInput =
        input.hopCount === undefined || input.hopCount === null ? 0 : input.hopCount;
      if (
        !Number.isInteger(hopCountInput) ||
        hopCountInput < 0 ||
        hopCountInput > MAX_ROOM_HOP_COUNT
      ) {
        throw invalidInput(`hopCount must be an integer between 0 and ${MAX_ROOM_HOP_COUNT}`);
      }
      if (input.humanEpoch !== undefined && input.humanEpoch !== null) {
        if (!Number.isInteger(input.humanEpoch) || input.humanEpoch < 0) {
          throw invalidInput("humanEpoch must be a non-negative integer");
        }
      }
      if (input.visibleToMemberIds !== undefined && input.visibleToMemberIds !== null) {
        if (
          !Array.isArray(input.visibleToMemberIds) ||
          input.visibleToMemberIds.some((id) => typeof id !== "string" || !id)
        ) {
          throw invalidInput("visibleToMemberIds must be an array of non-empty strings");
        }
      }
      if (
        input.metadata !== undefined &&
        input.metadata !== null &&
        !isPlainRecord(input.metadata)
      ) {
        throw invalidInput("metadata must be an object");
      }
      if (
        senderType === "agent" &&
        input.humanEpoch != null &&
        Number(input.humanEpoch) < Number(room.human_epoch)
      ) {
        return { rejected: true, reason: "stale_human_epoch", wakeTargets: [] };
      }
      if (senderType === "agent" && isNoReplyOnly(input.content)) {
        if (input.senderMemberId)
          db.prepare(
            "UPDATE group_room_members SET last_delivered_seq=?, updated_at_ms=? WHERE room_id=? AND member_id=?",
          ).run(room.last_seq, now(), roomId, input.senderMemberId);
        return { suppressed: true, noReply: true, wakeTargets: [] };
      }
      if (senderType === "human") {
        db.prepare(
          "UPDATE group_rooms SET human_epoch=human_epoch+1, relay_paused=0, relay_pause_reason=NULL, updated_at_ms=? WHERE room_id=?",
        ).run(now(), roomId);
        room = getRawRoom(roomId);
      }
      const members = activeMembers(roomId).map(memberView);
      const parsed = parseRoomMentions(input.content, members, {
        isHuman: senderType === "human",
        senderMemberId: input.senderMemberId ?? null,
      });
      let targetIds = new Set();
      const addTarget = (id) => {
        if (id && id !== input.senderMemberId && members.some((member) => member.memberId === id))
          targetIds.add(id);
      };
      if (parsed.mentionAll && (senderType === "human" || room.allow_agent_mentions))
        members.forEach((member) => addTarget(member.memberId));
      if (room.allow_agent_mentions || senderType === "human")
        parsed.mentionedMemberIds.forEach(addTarget);
      if (input.replyToSeq != null) {
        const reply = db
          .prepare("SELECT sender_member_id FROM group_room_messages WHERE room_id=? AND seq=?")
          .get(roomId, input.replyToSeq);
        if (reply?.sender_member_id) addTarget(reply.sender_member_id);
      }
      if (!targetIds.size) {
        if (room.unmentioned_policy === "all")
          members.forEach((member) => addTarget(member.memberId));
        if (room.unmentioned_policy === "leader") addTarget(room.leader_member_id);
        if (room.unmentioned_policy === "last_speaker") {
          const previous = db
            .prepare(
              "SELECT sender_member_id FROM group_room_messages WHERE room_id=? ORDER BY seq DESC LIMIT 1",
            )
            .get(roomId);
          addTarget(previous?.sender_member_id);
        }
      }
      if (
        senderType === "agent" &&
        input.senderMemberId &&
        input.senderMemberId !== room.leader_member_id &&
        room.leader_member_id
      ) {
        targetIds = new Set([room.leader_member_id]);
      }
      let guardResult = { allowed: true, notifyOnly: false, reason: "not_applicable" };
      if (loopGuard && senderType === "agent" && targetIds.size) {
        const firstTarget = [...targetIds][0];
        guardResult = loopGuard.admitMessage({
          scopeKey: String(input.scopeKey ?? roomId),
          chainId: String(input.chainId ?? roomId),
          senderId: input.senderMemberId ?? input.senderName,
          isHuman: false,
          recipientId: firstTarget,
          body: input.content,
          hops: hopCountInput,
          maxHops: Number(room.max_agent_hops),
          isReplyToBot: Boolean(input.isReplyToBot ?? input.metadata?.isReplyToBot),
          expectReply: Boolean(input.expectReply ?? input.metadata?.expectReply),
        });
        if (!guardResult.allowed || guardResult.notifyOnly) targetIds.clear();
      }
      let hopCount = hopCountInput;
      const message = insertMessage(roomId, {
        senderType,
        senderMemberId: input.senderMemberId ?? null,
        senderName: input.senderName ?? "",
        content: String(input.content ?? ""),
        mentionedMemberIds: parsed.mentionedMemberIds,
        visibleToMemberIds: input.visibleToMemberIds ?? null,
        replyToSeq: input.replyToSeq ?? null,
        hopCount,
        humanEpoch: room.human_epoch,
        notifyOnly: guardResult.notifyOnly,
        metadata: input.metadata ?? {},
      });
      let relayPaused = Boolean(room.relay_paused);
      if (senderType === "agent" && hopCount >= Number(room.max_agent_hops)) {
        relayPaused = true;
        db.prepare(
          "UPDATE group_rooms SET relay_paused=1, relay_pause_reason=?, updated_at_ms=? WHERE room_id=?",
        ).run("max_agent_hops", now(), roomId);
        insertMessage(roomId, {
          senderType: "system",
          senderName: "system",
          content:
            "Relay paused after reaching the maximum agent hop count. Human intervention is required.",
          hopCount,
          humanEpoch: room.human_epoch,
          metadata: { reason: "max_agent_hops" },
        });
        targetIds.clear();
      }
      if (relayPaused) targetIds.clear();
      return {
        message,
        seq: message.seq,
        messageId: message.messageId,
        wakeTargets: [...targetIds],
        parsedMentions: parsed,
        loopGuard: guardResult,
        relayPaused,
      };
    });
  const commitMemberCursor = (roomId, memberId, input = {}) =>
    writeTx(store, () => {
      const member = getRawMember(roomId, memberId);
      if (!member) throw new Error("MEMBER_NOT_FOUND");
      db.prepare(`UPDATE group_room_members SET last_delivered_seq=?, last_roster_version=?, last_memory_version=?, updated_at_ms=?
      WHERE room_id=? AND member_id=?`).run(
        Number(input.seq ?? member.last_delivered_seq),
        Number(input.rosterVersion ?? member.last_roster_version),
        Number(input.memoryVersion ?? member.last_memory_version),
        now(),
        roomId,
        memberId,
      );
      return memberView(getRawMember(roomId, memberId));
    });
  const buildRoster = (roomId) => {
    const room = getRawRoom(roomId);
    if (!room) return null;
    const leaderMemberId = room.leader_member_id ?? null;
    const members = activeMembers(roomId).map((row) => {
      const view = memberView(row);
      return {
        memberId: view.memberId,
        botId: view.botId,
        displayName: view.displayName,
        handle: view.handle,
        roleSnapshot: view.roleSnapshot ?? "",
        isLeader: leaderMemberId != null && view.memberId === leaderMemberId,
      };
    });
    const leader = leaderMemberId
      ? (members.find((m) => m.memberId === leaderMemberId) ?? null)
      : null;
    return { roomId, leaderMemberId, leader, members };
  };
  const formatRoster = (roster) => {
    if (!roster) return "";
    const leaderLabel = roster.leader
      ? `@${roster.leader.handle || roster.leader.memberId}`
      : roster.leaderMemberId
        ? `[${roster.leaderMemberId}]`
        : "none";
    const lines = roster.members.map((item) => {
      const role = item.roleSnapshot
        ? String(item.roleSnapshot).replace(/\s+/gu, " ").slice(0, 80)
        : "-";
      return `- ${item.displayName} (@${item.handle}) [${item.memberId}] role=${role}${item.isLeader ? " [leader]" : ""}`;
    });
    return [`ROSTER (leader: ${leaderLabel})`, ...lines].join("\n");
  };
  const packIncrementalContext = (roomId, memberId) =>
    writeTx(store, () => {
      const room = getRawRoom(roomId);
      const member = getRawMember(roomId, memberId);
      if (!room) throw roomNotFound(roomId);
      if (!member) throw new Error("MEMBER_NOT_FOUND");
      const rows = db
        .prepare("SELECT * FROM group_room_messages WHERE room_id=? AND seq>? ORDER BY seq")
        .all(roomId, member.last_delivered_seq);
      const visible = rows.filter(
        (row) =>
          row.sender_member_id !== memberId &&
          (row.visible_to_member_ids_json == null ||
            jsonParse(row.visible_to_member_ids_json, []).includes(memberId)),
      );
      const messages = visible.map((row) => {
        const item = messageView(row);
        const suffix = ` [truncated: fetch room seq ${row.seq}]`;
        item.content = truncateUtf8(item.content, maxSingleMsgBytes, suffix);
        return item;
      });
      // ROSTER is injected on EVERY wakeup (compact: displayName, @handle, role, leader).
      const rosterIncluded = true;
      const memoryIncluded = Number(member.last_memory_version) < Number(room.memory_version);
      const rosterData = buildRoster(roomId);
      const roster = rosterData.members;
      const rosterText = formatRoster(rosterData);
      const memory = memoryIncluded ? room.memory_md : null;
      const formatMessage = (item) => `[${item.seq}] ${item.senderName}: ${item.content}`;
      let selected = [];
      let omitted = [];
      const compose = () => {
        const sections = [];
        sections.push(rosterText);
        if (memoryIncluded) sections.push(`ROOM_MEMORY\n${memory}`);
        sections.push(...selected.map(formatMessage));
        if (omitted.length)
          sections.push(
            `[omitted seq ${omitted[0]}-${omitted[omitted.length - 1]} due context budget; delivered next wakeup]`,
          );
        return sections.join("\n");
      };
      // Deliver the OLDEST contiguous prefix that fits the budget. Never drop
      // older messages while advancing the cursor past them: trimmed newer
      // messages stay behind the cursor and are delivered on the next wakeup.
      for (let i = 0; i < messages.length; i++) {
        selected = messages.slice(0, i + 1);
        omitted = messages.slice(i + 1).map((item) => item.seq);
        if (utf8Bytes(compose()) <= maxContextBudgetBytes) continue;
        if (i === 0) {
          // Even the first message exceeds the budget: deliver it truncated and
          // advance the cursor to it so the room can never deadlock.
          omitted = messages.slice(1).map((item) => item.seq);
          break;
        }
        selected = messages.slice(0, i);
        omitted = messages.slice(i).map((item) => item.seq);
        break;
      }
      let context = compose();
      if (utf8Bytes(context) > maxContextBudgetBytes)
        context = truncateUtf8(context, maxContextBudgetBytes, "\n[truncated context]");
      const deliveredMaxSeq = selected.length ? Number(selected[selected.length - 1].seq) : null;
      const trimmed = omitted.length > 0;
      // Advance only to what was actually delivered contiguously. When nothing
      // was trimmed, trailing rows are own/invisible messages and the cursor may
      // safely jump to room.last_seq (legacy behaviour).
      const cursorSeq = trimmed
        ? deliveredMaxSeq != null
          ? deliveredMaxSeq
          : Number(member.last_delivered_seq)
        : Number(room.last_seq);
      commitMemberCursor(roomId, memberId, {
        seq: cursorSeq,
        rosterVersion: room.roster_version,
        memoryVersion: room.memory_version,
      });
      return {
        roomId,
        memberId,
        messages: selected,
        roster,
        rosterIncluded,
        memory,
        memoryIncluded,
        leaderMemberId: rosterData.leaderMemberId,
        leader: rosterData.leader,
        omittedSeqRange: omitted.length ? [omitted[0], omitted[omitted.length - 1]] : null,
        context,
        nextSeq: cursorSeq,
        cursorSeq,
        roomLastSeq: Number(room.last_seq),
        rosterVersion: room.roster_version,
        memoryVersion: room.memory_version,
      };
    });
  const updateRoom = (roomId, input = {}) =>
    writeTx(store, () => {
      const room = getRawRoom(roomId);
      if (!room) throw roomNotFound(roomId);
      if (!isPlainRecord(input)) throw invalidInput("room update payload must be an object");
      const fields = {};
      if (input.title !== undefined) {
        fields.title = requireNonEmptyString(input.title, "title", {
          maxLength: MAX_ROOM_LABEL_LENGTH,
        });
      }
      if (input.maxAgentHops !== undefined) {
        const hops = input.maxAgentHops;
        if (!Number.isInteger(hops) || hops < 0 || hops > MAX_ROOM_HOP_COUNT) {
          throw invalidInput(`maxAgentHops must be an integer between 0 and ${MAX_ROOM_HOP_COUNT}`);
        }
        fields.max_agent_hops = hops;
      }
      if (input.leaderMemberId !== undefined) {
        if (input.leaderMemberId !== null)
          requireNonEmptyString(input.leaderMemberId, "leaderMemberId");
        fields.leader_member_id = input.leaderMemberId ?? null;
      }
      if (input.allowAgentMentions !== undefined) {
        fields.allow_agent_mentions = input.allowAgentMentions ? 1 : 0;
      }
      // replyPolicy: either the unmentioned-policy string, or an object with
      // unmentionedPolicy / allowAgentMentions / maxAgentHops.
      const policyRaw = input.replyPolicy ?? input.unmentionedPolicy;
      let policy = null;
      if (isPlainRecord(policyRaw)) {
        const nestedPolicy = policyRaw.unmentionedPolicy ?? policyRaw.unmentioned_policy;
        if (nestedPolicy !== undefined) policy = nestedPolicy;
        const nestedMentions = policyRaw.allowAgentMentions ?? policyRaw.allow_agent_mentions;
        if (nestedMentions !== undefined) fields.allow_agent_mentions = nestedMentions ? 1 : 0;
        const nestedHops = policyRaw.maxAgentHops ?? policyRaw.max_agent_hops;
        if (nestedHops !== undefined) {
          const hops = nestedHops;
          if (!Number.isInteger(hops) || hops < 0 || hops > MAX_ROOM_HOP_COUNT) {
            throw invalidInput(
              `maxAgentHops must be an integer between 0 and ${MAX_ROOM_HOP_COUNT}`,
            );
          }
          fields.max_agent_hops = hops;
        }
      } else if (policyRaw !== undefined) {
        policy = policyRaw;
      }
      if (policy !== null) {
        if (!["none", "last_speaker", "all", "leader"].includes(policy)) {
          throw invalidInput(
            "replyPolicy/unmentionedPolicy must be one of none, last_speaker, all, leader",
          );
        }
        fields.unmentioned_policy = policy;
      }
      const keys = Object.keys(fields);
      const timestamp = now();
      if (keys.length > 0) {
        const setClause = keys.map((key) => `${key} = ?`).join(", ");
        db.prepare(`UPDATE group_rooms SET ${setClause}, updated_at_ms = ? WHERE room_id = ?`).run(
          ...keys.map((key) => fields[key]),
          timestamp,
          roomId,
        );
      } else {
        db.prepare("UPDATE group_rooms SET updated_at_ms = ? WHERE room_id = ?").run(
          timestamp,
          roomId,
        );
      }
      return roomView(getRawRoom(roomId));
    });
  const archiveRoom = (roomId, input = {}) =>
    writeTx(store, () => {
      if (!getRawRoom(roomId)) throw roomNotFound(roomId);
      // Archive state is stored in `relay_pause_reason = 'archived'` so soft-archive
      // filtering and the ROOM_ARCHIVED post guard share one canonical marker.
      void input;
      db.prepare(
        "UPDATE group_rooms SET relay_paused=1, relay_pause_reason=?, relay_generation=relay_generation+1, updated_at_ms=? WHERE room_id=?",
      ).run("archived", now(), roomId);
      return roomView(getRawRoom(roomId));
    });
  const deleteRoom = (roomId) =>
    writeTx(store, () => {
      if (!getRawRoom(roomId)) return false;
      db.prepare("DELETE FROM group_room_messages WHERE room_id = ?").run(roomId);
      db.prepare("DELETE FROM group_room_members WHERE room_id = ?").run(roomId);
      db.prepare("DELETE FROM group_rooms WHERE room_id = ?").run(roomId);
      return true;
    });
  const stopRoomRelay = (roomId) =>
    writeTx(store, () => {
      if (!getRawRoom(roomId)) throw roomNotFound(roomId);
      db.prepare(
        "UPDATE group_rooms SET relay_generation=relay_generation+1, relay_paused=1, relay_pause_reason=?, updated_at_ms=? WHERE room_id=?",
      ).run("stopped", now(), roomId);
      return roomView(getRawRoom(roomId));
    });
  return {
    createRoom,
    getRoom: (roomId) => roomView(getRawRoom(roomId)),
    listRooms: ({ includeArchived = false } = {}) => {
      const rows = includeArchived
        ? db.prepare("SELECT * FROM group_rooms ORDER BY created_at_ms, room_id").all()
        : db
            .prepare(
              "SELECT * FROM group_rooms WHERE COALESCE(relay_pause_reason, '') <> 'archived' ORDER BY created_at_ms, room_id",
            )
            .all();
      return rows.map(roomView);
    },
    addMember,
    removeMember,
    updateRoomMemory,
    postMessage,
    packIncrementalContext,
    commitMemberCursor,
    stopRoomRelay,
    updateRoom,
    archiveRoom,
    deleteRoom,
    getRoster: (roomId) => buildRoster(roomId),
    formatRoster,
  };
}

export function createDeliveryLedger({
  store,
  staleAfterMs = 86_400_000,
  now = () => Date.now(),
  isOwnerAlive = defaultAlive,
} = {}) {
  const db = dbOf(store);
  const view = (row) =>
    row
      ? {
          ...row,
          obligationId: row.obligation_id,
          sessionKey: row.session_key,
          platform: row.platform,
          instanceId: row.instance_id,
          targetId: row.target_id,
          routingMetadata: jsonParse(row.routing_metadata_json, {}),
        }
      : null;
  const recordObligation = (input = {}) =>
    writeTx(store, () => {
      const obligationId = sha256Hex(
        `${input.sessionKey ?? ""}|${input.targetId ?? ""}|${input.content ?? ""}`,
      ).slice(0, 24);
      const timestamp = now();
      db.prepare(`INSERT OR IGNORE INTO delivery_obligations(obligation_id, session_key, platform, instance_id, target_id, content,
      status, max_attempts, routing_metadata_json, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(
        obligationId,
        input.sessionKey ?? "",
        input.platform ?? "",
        input.instanceId ?? "default",
        input.targetId ?? "",
        input.content ?? "",
        Number(input.maxAttempts ?? 3),
        json(input.routingMetadata ?? {}, {}),
        timestamp,
        timestamp,
      );
      return view(
        db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId),
      );
    });
  const claimForAttempt = (obligationId, owner = {}) =>
    writeTx(store, () => {
      const row = db
        .prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?")
        .get(obligationId);
      if (
        !row ||
        !["pending", "failed"].includes(row.status) ||
        Number(row.retry_not_before_ms) > now()
      )
        return null;
      const attempts = Number(row.attempts) + 1;
      db.prepare(
        `UPDATE delivery_obligations SET status='attempting', attempts=?, owner_pid=?, owner_started_at_ms=?, updated_at_ms=? WHERE obligation_id=? AND status IN ('pending','failed')`,
      ).run(attempts, Number(owner.pid), Number(owner.startedAtMs), now(), obligationId);
      return view(
        db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId),
      );
    });
  const markDelivered = (obligationId) =>
    writeTx(store, () => {
      db.prepare(
        "UPDATE delivery_obligations SET status='delivered', owner_pid=NULL, owner_started_at_ms=NULL, updated_at_ms=? WHERE obligation_id=?",
      ).run(now(), obligationId);
      return view(
        db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId),
      );
    });
  const markFailed = (obligationId, input = {}) =>
    writeTx(store, () => {
      const row = db
        .prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?")
        .get(obligationId);
      if (!row) return null;
      const abandoned =
        Boolean(input.permanent) || Number(row.attempts) >= Number(row.max_attempts);
      db.prepare(
        `UPDATE delivery_obligations SET status=?, retry_not_before_ms=?, last_error=?, owner_pid=NULL, owner_started_at_ms=NULL, updated_at_ms=? WHERE obligation_id=?`,
      ).run(
        abandoned ? "abandoned" : "failed",
        abandoned ? 0 : now() + Number(input.backoffMs ?? 30_000),
        input.error == null ? null : String(input.error),
        now(),
        obligationId,
      );
      return view(
        db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(obligationId),
      );
    });
  const sweepRecoverable = (input = {}) =>
    writeTx(store, () => {
      const timestamp = now();
      const rows = db.prepare("SELECT * FROM delivery_obligations WHERE status='attempting'").all();
      const recovered = [];
      for (const row of rows) {
        if (timestamp - Number(row.updated_at_ms) >= staleAfterMs) {
          db.prepare(
            "UPDATE delivery_obligations SET status='abandoned', last_error=?, updated_at_ms=? WHERE obligation_id=? AND status='attempting'",
          ).run("stale attempting obligation", timestamp, row.obligation_id);
          continue;
        }
        const sameOwner =
          Number(row.owner_pid) === Number(input.currentPid) &&
          Number(row.owner_started_at_ms) === Number(input.currentStartedAtMs);
        let alive = sameOwner;
        if (!sameOwner) {
          try {
            alive = Boolean(isOwnerAlive(row.owner_pid, row.owner_started_at_ms));
          } catch {
            alive = false;
          }
        }
        if (!alive) {
          db.prepare(
            "UPDATE delivery_obligations SET status='pending', owner_pid=NULL, owner_started_at_ms=NULL, retry_not_before_ms=0, updated_at_ms=? WHERE obligation_id=? AND status='attempting'",
          ).run(timestamp, row.obligation_id);
          recovered.push(row.obligation_id);
        }
      }
      return recovered.map((id) =>
        view(db.prepare("SELECT * FROM delivery_obligations WHERE obligation_id=?").get(id)),
      );
    });
  return { recordObligation, claimForAttempt, markDelivered, markFailed, sweepRecoverable };
}

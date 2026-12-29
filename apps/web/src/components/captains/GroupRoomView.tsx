/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import {
  BookOpenIcon,
  CheckIcon,
  CrownIcon,
  ListPlusIcon,
  LoaderCircleIcon,
  MessageCircleIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  Trash2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";

import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { ApprovalBannerTray } from "./ApprovalBannerCard";
import {
  addV3RoomMember,
  createV3Room,
  createV3Task,
  deleteV3Room,
  getV3Room,
  listV3RoomMessages,
  listV3Rooms,
  postV3RoomMessage,
  removeV3RoomMember,
  stopV3RoomRelay,
  updateV3Room,
  updateV3RoomMemory,
  type V3GroupMember,
  type V3GroupMessage,
  type V3GroupRoom,
  type V3PostRoomMessageResult,
} from "./v3Client";

type RoomWithMembers = V3GroupRoom & { members?: readonly V3GroupMember[] };
type MessageWithCompatFields = V3GroupMessage & {
  isNotifyOnly?: boolean;
  createdAtMs?: number | string;
  created_at_ms?: number | string;
  createdAt?: number | string;
};

/** 思考态轮询提速间隔（有成员正在思考时）。 */
const FAST_POLL_INTERVAL_MS = 1500;
/** 常规轮询间隔。 */
const BASE_POLL_INTERVAL_MS = 4000;
/** 超过该时长仍未等到目标成员回复，自动清除「正在思考」提示。 */
const THINKING_TIMEOUT_MS = 50_000;
/** 若后端返回 activeWakeups 且某成员不在活跃集合内，超过该短暂宽限后自动退出思考态。 */
const WAKEUP_ABSENT_GRACE_MS = 3000;
/** 轻提示自动消失时长。 */
const HINT_DURATION_MS = 6000;
/** 点击「回复 #N」后目标消息高亮时长。 */
const HIGHLIGHT_DURATION_MS = 1800;

/** 与后端 parseRoomMentions 对齐：允许行首、空白、中文字符或标点后直接输入 @，同时排除邮箱/scoped 包。 */
const MENTION_TRIGGER_RE = /(?:^|[^A-Za-z0-9_@./+-])@([^\s@]*)$/u;
const ACTIVE_WAKEUP_DECISIONS: ReadonlySet<string> = new Set(["proceed", "defer", "coalesce"]);
const WAKEUP_OUTCOME_CLEAR_STATUSES: ReadonlySet<string> = new Set([
  "suppressed",
  "no_reply",
  "skipped",
  "cancelled",
  "succeeded",
  "completed",
]);
const WAKEUP_OUTCOME_FAIL_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "budget_blocked",
  "timeout",
]);
const NON_ENV_SOURCE_PREFIXES: ReadonlySet<string> = new Set([
  "board",
  "room",
  "bot",
  "thread",
  "subagent",
  "worker",
  "http",
  "https",
]);

interface ThinkingEntry {
  readonly startedAt: number;
  readonly afterSeq: number;
}

type TaskConvertState = "busy" | "done" | "error";

function filterMentionCandidates(query: string, members: readonly V3GroupMember[]) {
  const normalized = query.trim().replace(/^@/, "").toLocaleLowerCase();
  return members.filter((member) => {
    if (member.status !== "active") return false;
    if (!normalized) return true;
    return [member.displayName, member.handle, member.roleSnapshot]
      .filter(Boolean)
      .some((value) => String(value).toLocaleLowerCase().includes(normalized));
  });
}

function insertMentionAtCursor(text: string, cursorPos: number, handle: string) {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const mentionStart = before.lastIndexOf("@");
  if (
    mentionStart < 0 ||
    (mentionStart > 0 && /[A-Za-z0-9_@./+-]/u.test(before[mentionStart - 1] ?? "")) ||
    /[\s@]/u.test(before.slice(mentionStart + 1))
  )
    return text;
  const normalizedHandle = handle.replace(/^@/, "");
  const suffix = text.slice(safeCursor);
  return `${text.slice(0, mentionStart)}@${normalizedHandle} ${suffix}`;
}

const roomMembers = (room: V3GroupRoom | null): readonly V3GroupMember[] => {
  const candidate = room as RoomWithMembers | null;
  return candidate?.members ?? [];
};

const activeRoomMembers = (room: V3GroupRoom | null) =>
  roomMembers(room).filter((member) => member.status === "active");

const messageTime = (message: MessageWithCompatFields) => {
  const raw = message.createdAtMs ?? message.created_at_ms ?? message.createdAt;
  if (raw === undefined || raw === null) return "";
  const date = new Date(raw);
  return Number.isNaN(date.getTime())
    ? String(raw)
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

const roomTitle = (room: V3GroupRoom) => room.title || room.roomId;

const messageTaskKey = (message: V3GroupMessage) => message.messageId || String(message.seq);

/** 把未提及策略映射成人话。 */
function replyPolicyLabel(policy: V3GroupRoom["unmentionedPolicy"] | undefined): string {
  switch (policy) {
    case "last_speaker":
      return "自动接力上一位";
    case "all":
      return "所有成员接力";
    case "leader":
      return "组长统筹";
    case "none":
    default:
      return "仅被 @ 时回复";
  }
}

/** 按暂停原因返回准确的人话提示文案。 */
function relayPauseBannerText(reason: string | null | undefined): string {
  const normalized = typeof reason === "string" ? reason.trim() : "";
  switch (normalized) {
    case "archived":
      return "该群聊已归档，自动接力已暂停。发送一条人类消息可重新激活该群聊。";
    case "stopped":
      return "已手动停止自动接力。发送一条人类消息即可恢复接力。";
    case "max_agent_hops":
      return "已达最大自动接力跳数，为防刷屏已暂停。发送一条人类消息即可自动重置并继续。";
    default:
      return normalized
        ? `自动接力已暂停（${normalized}）。发送一条人类消息即可恢复接力。`
        : "自动接力已暂停。发送一条人类消息即可恢复接力。";
  }
}

/** 从发送回执里收集被唤醒（正在思考）的成员 ID：优先采信 wakeupsQueued 中真正 proceed/defer/coalesce 的成员。 */
function collectWakeTargets(result: V3PostRoomMessageResult): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };
  if (Array.isArray(result.wakeupsQueued)) {
    for (const entry of result.wakeupsQueued) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const decisionRaw = rec.decision ?? rec.status;
      if (typeof decisionRaw === "string" && decisionRaw.trim() !== "") {
        if (!ACTIVE_WAKEUP_DECISIONS.has(decisionRaw.trim().toLowerCase())) continue;
      }
      add(rec.memberId ?? rec.member_id);
    }
    return ids;
  }
  for (const target of result.wakeTargets ?? []) add(target);
  return ids;
}

function dedupeAndSortRoomMessages(messages: readonly V3GroupMessage[]): V3GroupMessage[] {
  const byKey = new Map<string, V3GroupMessage>();
  for (const message of messages) {
    if (message.messageId) byKey.delete(`id:${message.messageId}`);
    byKey.delete(`seq:${message.seq}`);
    if (message.messageId) byKey.set(`id:${message.messageId}`, message);
    byKey.set(`seq:${message.seq}`, message);
  }
  const uniqueMessages = new Map<string, V3GroupMessage>();
  for (const message of byKey.values()) {
    uniqueMessages.set(message.messageId || String(message.seq), message);
  }
  return [...uniqueMessages.values()].sort(
    (a, b) => a.seq - b.seq || a.messageId.localeCompare(b.messageId),
  );
}

/** 仅当服务端 lastSeq 严格高于本地已加载最大 seq 时才需要拉取增量消息。 */
function shouldFetchRoomMessagesDelta(fetchedLastSeq: number, loadedMaxSeq: number): boolean {
  return Number.isFinite(fetchedLastSeq) && fetchedLastSeq > loadedMaxSeq;
}

function hasRoomKeyFieldsChanged(prev: V3GroupRoom, next: V3GroupRoom): boolean {
  return (
    prev.lastSeq !== next.lastSeq ||
    prev.memoryVersion !== next.memoryVersion ||
    prev.relayPaused !== next.relayPaused ||
    prev.relayPauseReason !== next.relayPauseReason ||
    prev.rosterVersion !== next.rosterVersion ||
    prev.unmentionedPolicy !== next.unmentionedPolicy ||
    prev.maxAgentHops !== next.maxAgentHops ||
    prev.leaderMemberId !== next.leaderMemberId ||
    roomMembers(prev).length !== roomMembers(next).length ||
    prev.title !== next.title
  );
}

function mergeRoomUpdate(prev: V3GroupRoom, next: V3GroupRoom): V3GroupRoom {
  return {
    ...prev,
    ...next,
    members: next.members.length > 0 ? next.members : prev.members,
  };
}

export function GroupRoomView(props: {
  readonly initialRoomId?: string;
  readonly onClose?: () => void;
  readonly onJumpToMemberThread?: (member: V3GroupMember) => void;
  readonly className?: string;
  readonly availableBots?: ReadonlyArray<{
    readonly memberId?: string;
    readonly hostId?: string;
    readonly roleSnapshot?: string;
    readonly botId: string;
    readonly threadId?: string;
    readonly displayName: string;
    readonly handle: string;
  }>;
}) {
  const { initialRoomId, onClose, onJumpToMemberThread, className, availableBots = [] } = props;
  const [rooms, setRooms] = useState<V3GroupRoom[]>([]);
  const [activeRoom, setActiveRoom] = useState<V3GroupRoom | null>(null);
  const [messages, setMessages] = useState<V3GroupMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [replyToSeq, setReplyToSeq] = useState<number | null>(null);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [addBotOpen, setAddBotOpen] = useState(false);
  const [addingBotId, setAddingBotId] = useState<string | null>(null);
  const [addBotError, setAddBotError] = useState<string | null>(null);
  const [newRoomTitle, setNewRoomTitle] = useState("");
  const [newRoomPolicy, setNewRoomPolicy] = useState<"none" | "last_speaker" | "leader">("none");
  const [newRoomHops, setNewRoomHops] = useState(4);
  const [roomCreating, setRoomCreating] = useState(false);
  const [thinking, setThinking] = useState<Readonly<Record<string, ThinkingEntry>>>({});
  const [highlightSeq, setHighlightSeq] = useState<number | null>(null);
  const [taskStateByMessage, setTaskStateByMessage] = useState<Record<string, TaskConvertState>>(
    {},
  );
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteRoom, setConfirmDeleteRoom] = useState(false);
  const [roomActionBusy, setRoomActionBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPolicy, setSettingsPolicy] = useState<V3GroupRoom["unmentionedPolicy"]>("none");
  const [settingsHops, setSettingsHops] = useState(4);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [leaderBusyMemberId, setLeaderBusyMemberId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const messageListRef = useRef<HTMLDivElement>(null);
  const messageElsRef = useRef<Map<number, HTMLElement>>(new Map());
  const nearBottomRef = useRef(true);
  const thinkingRef = useRef<Readonly<Record<string, ThinkingEntry>>>({});
  const seenWakeupOutcomesRef = useRef<Set<string>>(new Set());
  const hintTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const loadGenRef = useRef(0);
  const roomsLoadGenRef = useRef(0);
  const currentRoomIdRef = useRef<string | null>(null);
  const initialRoomIdRef = useRef<string | undefined>(initialRoomId);
  const hasAppliedInitialRoomRef = useRef(false);
  const loadedMaxSeqRef = useRef(0);
  const requestAbortRef = useRef<AbortController | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);

  const uniqueAvailableBots = (() => {
    const seen = new Set<string>();
    return availableBots.map((bot) => {
      const cleaned = bot.handle.trim().replace(/^@/, "");
      const shortId = bot.botId.replace(/[^a-z0-9]/gi, "").slice(-8) || "bot";
      let handle = cleaned || `bot_${shortId}`;
      if (seen.has(handle)) handle = `${handle}_${shortId}`;
      while (seen.has(handle)) handle = `${handle}_x`;
      seen.add(handle);
      return handle === bot.handle ? bot : { ...bot, handle };
    });
  })();

  const showHint = useStableCallback((message: string) => {
    setHint(message);
    if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => {
      setHint(null);
      hintTimerRef.current = null;
    }, HINT_DURATION_MS);
  });

  const clearThinking = () => {
    thinkingRef.current = {};
    setThinking({});
  };

  const reconcileThinkingWithRoom = useStableCallback(
    (room: V3GroupRoom, options?: { readonly seedOnly?: boolean }) => {
      const seedOnly = options?.seedOnly === true;
      const nowMs = Date.now();
      const memberDisplayById = new Map(
        roomMembers(room).map(
          (member) => [member.memberId, member.displayName || member.memberId] as const,
        ),
      );
      const activeSet = Array.isArray(room.activeWakeups) ? new Set(room.activeWakeups) : null;
      const outcomes = Array.isArray(room.recentWakeupOutcomes) ? room.recentWakeupOutcomes : [];

      if (seedOnly) {
        for (const outcome of outcomes) {
          const outcomeKey = `${outcome.memberId}|${outcome.status}|${outcome.atMs ?? ""}|${outcome.reason ?? ""}`;
          seenWakeupOutcomesRef.current.add(outcomeKey);
        }
        if (activeSet && activeSet.size > 0) {
          const seeded: Record<string, ThinkingEntry> = {};
          for (const memberId of activeSet) {
            seeded[memberId] = { startedAt: nowMs, afterSeq: room.lastSeq };
          }
          thinkingRef.current = seeded;
          setThinking(seeded);
        }
        return;
      }

      const current = thinkingRef.current;
      let changed = false;
      const next: Record<string, ThinkingEntry> = { ...current };
      let failureMessage: string | null = null;

      for (const outcome of outcomes) {
        const outcomeKey = `${outcome.memberId}|${outcome.status}|${outcome.atMs ?? ""}|${outcome.reason ?? ""}`;
        const alreadySeen = seenWakeupOutcomesRef.current.has(outcomeKey);
        const entry = next[outcome.memberId];
        const statusLower = outcome.status.trim().toLowerCase();
        const isFailure = WAKEUP_OUTCOME_FAIL_STATUSES.has(statusLower);
        const isClear = isFailure || WAKEUP_OUTCOME_CLEAR_STATUSES.has(statusLower);

        if (!alreadySeen) {
          seenWakeupOutcomesRef.current.add(outcomeKey);
          if (isFailure) {
            const label = memberDisplayById.get(outcome.memberId) ?? outcome.memberId;
            failureMessage = outcome.reason
              ? `${label} 未能回复：${outcome.reason}`
              : `${label} 回复失败，请稍后重试。`;
          }
        }

        if (entry && isClear && !alreadySeen && !activeSet?.has(outcome.memberId)) {
          delete next[outcome.memberId];
          changed = true;
        }
      }

      if (activeSet !== null) {
        for (const memberId of activeSet) {
          if (!(memberId in next)) {
            next[memberId] = { startedAt: nowMs, afterSeq: room.lastSeq };
            changed = true;
          }
        }
        for (const memberId of Object.keys(next)) {
          if (activeSet.has(memberId)) continue;
          const entry = next[memberId];
          if (entry && nowMs - entry.startedAt >= WAKEUP_ABSENT_GRACE_MS) {
            delete next[memberId];
            changed = true;
          }
        }
      }

      if (changed) {
        thinkingRef.current = next;
        setThinking(next);
      }
      if (failureMessage) {
        showHint(failureMessage);
      }
    },
  );

  const loadRoom = async (roomId: string) => {
    const normalizedRoomId = roomId.trim();
    if (!normalizedRoomId) return;
    const isSameRoom = currentRoomIdRef.current === normalizedRoomId;
    if (!isSameRoom) {
      loadedMaxSeqRef.current = 0;
      nearBottomRef.current = true;
      thinkingRef.current = {};
      seenWakeupOutcomesRef.current.clear();
      setThinking({});
      setHighlightSeq(null);
      setTaskStateByMessage({});
      setReplyToSeq(null);
      setMentionOpen(false);
      setRenaming(false);
      setSettingsOpen(false);
      setConfirmDeleteRoom(false);
    }
    const gen = ++loadGenRef.current;
    currentRoomIdRef.current = normalizedRoomId;
    requestAbortRef.current?.abort();
    syncAbortRef.current?.abort();
    const controller = new AbortController();
    requestAbortRef.current = controller;
    setLoading(true);
    setError(null);
    await (async () => {
      try {
        const [room, firstPage] = await Promise.all([
          getV3Room(normalizedRoomId, { signal: controller.signal }),
          listV3RoomMessages(normalizedRoomId, undefined, { signal: controller.signal }),
        ]);
        if (gen !== loadGenRef.current || currentRoomIdRef.current !== normalizedRoomId) return;
        const allMessages = [...firstPage];
        const updateLoadedMaxSeq = (batch: readonly V3GroupMessage[]) => {
          for (const message of batch) {
            if (Number.isFinite(message.seq))
              loadedMaxSeqRef.current = Math.max(loadedMaxSeqRef.current, message.seq);
          }
        };
        updateLoadedMaxSeq(firstPage);
        let page = firstPage;
        for (let pageIndex = 1; pageIndex < 10; pageIndex += 1) {
          if (page.length < 200 || loadedMaxSeqRef.current >= room.lastSeq) break;
          const afterSeq = loadedMaxSeqRef.current;
          const nextPage = await listV3RoomMessages(normalizedRoomId, afterSeq, {
            signal: controller.signal,
          });
          if (gen !== loadGenRef.current || currentRoomIdRef.current !== normalizedRoomId) return;
          if (nextPage.length === 0) break;
          allMessages.push(...nextPage);
          updateLoadedMaxSeq(nextPage);
          if (loadedMaxSeqRef.current <= afterSeq) break;
          page = nextPage;
        }
        setActiveRoom(room);
        setMessages((prev) =>
          isSameRoom
            ? dedupeAndSortRoomMessages([...prev, ...allMessages])
            : dedupeAndSortRoomMessages(allMessages),
        );
        reconcileThinkingWithRoom(room, { seedOnly: !isSameRoom });
      } catch (cause) {
        if (
          gen !== loadGenRef.current ||
          currentRoomIdRef.current !== normalizedRoomId ||
          controller.signal.aborted
        )
          return;
        setError(cause instanceof Error ? cause.message : "无法加载群聊房间");
      }
    })().finally(() => {
      if (gen === loadGenRef.current && currentRoomIdRef.current === normalizedRoomId)
        setLoading(false);
      if (requestAbortRef.current === controller) requestAbortRef.current = null;
    });
  };

  const loadRooms = useStableCallback(async () => {
    const gen = ++roomsLoadGenRef.current;
    ++loadGenRef.current;
    requestAbortRef.current?.abort();
    syncAbortRef.current?.abort();
    setLoading(true);
    setError(null);
    try {
      const nextRooms = await listV3Rooms();
      if (gen !== roomsLoadGenRef.current) return;
      setRooms(nextRooms);
      const currentId = currentRoomIdRef.current;
      const initialDefaultId = !hasAppliedInitialRoomRef.current
        ? initialRoomIdRef.current
        : undefined;
      hasAppliedInitialRoomRef.current = true;
      const preferredId = currentId ?? initialDefaultId ?? nextRooms[0]?.roomId;
      const roomId =
        preferredId &&
        (nextRooms.some((item) => item.roomId === preferredId) || preferredId === initialDefaultId)
          ? preferredId
          : nextRooms[0]?.roomId;
      if (roomId) await loadRoom(roomId);
      else {
        requestAbortRef.current?.abort();
        syncAbortRef.current?.abort();
        currentRoomIdRef.current = null;
        loadedMaxSeqRef.current = 0;
        setActiveRoom(null);
        setMessages([]);
        clearThinking();
        setLoading(false);
      }
    } catch (cause) {
      if (gen !== roomsLoadGenRef.current) return;
      setError(cause instanceof Error ? cause.message : "无法加载群聊房间列表");
      setLoading(false);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads group rooms from Gateway on mount
  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadRooms();
    });
    return () => {
      active = false;
    };
  }, [loadRooms]);

  const thinkingIds = Object.keys(thinking);
  const hasThinking = thinkingIds.length > 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors thinking state into ref for 1s timeout interval reader
  useEffect(() => {
    thinkingRef.current = thinking;
  }, [thinking]);

  // 目标成员回复到达后自动清除其「正在思考」态。
  const [prevMessagesForThinking, setPrevMessagesForThinking] = useState(messages);
  if (messages !== prevMessagesForThinking) {
    setPrevMessagesForThinking(messages);
    const ids = Object.keys(thinking);
    if (ids.length > 0) {
      let changed = false;
      const next: Record<string, ThinkingEntry> = { ...thinking };
      for (const memberId of ids) {
        const entry = thinking[memberId]!;
        const replied = messages.some(
          (message) =>
            message.senderType === "agent" &&
            message.senderMemberId === memberId &&
            message.seq > entry.afterSeq,
        );
        if (replied) {
          delete next[memberId];
          changed = true;
        }
      }
      if (changed) setThinking(next);
    }
  }

  // 超过 50s 仍未回复：自动清除思考态并给极简轻提示。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs 1s timeout interval to expire stale bot thinking indicators
  useEffect(() => {
    if (!hasThinking) return;
    const timer = window.setInterval(() => {
      const nowMs = Date.now();
      const current = thinkingRef.current;
      const expired = Object.keys(current).filter(
        (memberId) => nowMs - current[memberId]!.startedAt >= THINKING_TIMEOUT_MS,
      );
      if (expired.length === 0) return;
      const next: Record<string, ThinkingEntry> = { ...current };
      for (const memberId of expired) delete next[memberId];
      thinkingRef.current = next;
      setThinking(next);
      showHint("等待回复超时，成员可能仍在处理，回复到达后会自动显示。");
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasThinking, showHint]);

  // 有新消息 / 思考态变化时：若用户位于消息列表底部附近，自动平滑滚底。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls DOM message list to bottom when new messages or thinking indicators arrive
  useEffect(() => {
    const el = messageListRef.current;
    if (!el || !nearBottomRef.current) return;
    if (messages.length === 0 && thinkingIds.length === 0) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, thinkingIds.length]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls active group room delta messages on interval and visibilitychange
  useEffect(() => {
    const roomId = activeRoom?.roomId;
    if (!roomId) return;
    const pollIntervalMs = hasThinking ? FAST_POLL_INTERVAL_MS : BASE_POLL_INTERVAL_MS;
    let interval: number | null = null;

    const syncOnce = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (loading || sending) return;
      if (currentRoomIdRef.current !== roomId) return;
      syncAbortRef.current?.abort();
      const controller = new AbortController();
      syncAbortRef.current = controller;
      void (async () => {
        try {
          const fetchedRoom = await getV3Room(roomId, { signal: controller.signal });
          if (controller.signal.aborted || currentRoomIdRef.current !== roomId) return;
          setActiveRoom((prev) => {
            if (!prev || prev.roomId !== roomId) return prev;
            if (!hasRoomKeyFieldsChanged(prev, fetchedRoom)) return prev;
            return { ...prev, ...fetchedRoom };
          });
          setRooms((prev) => {
            let changed = false;
            const next = prev.map((item) => {
              if (item.roomId !== roomId) return item;
              if (!hasRoomKeyFieldsChanged(item, fetchedRoom)) return item;
              changed = true;
              return { ...item, ...fetchedRoom };
            });
            return changed ? next : prev;
          });
          const afterSeq = loadedMaxSeqRef.current;
          if (shouldFetchRoomMessagesDelta(fetchedRoom.lastSeq, afterSeq)) {
            const delta = await listV3RoomMessages(roomId, afterSeq, { signal: controller.signal });
            if (controller.signal.aborted || currentRoomIdRef.current !== roomId) return;
            if (delta.length > 0) {
              setMessages((prev) => dedupeAndSortRoomMessages([...prev, ...delta]));
              for (const message of delta) {
                if (Number.isFinite(message.seq)) {
                  loadedMaxSeqRef.current = Math.max(loadedMaxSeqRef.current, message.seq);
                }
              }
            }
          }
          reconcileThinkingWithRoom(fetchedRoom);
        } catch (cause) {
          if (!controller.signal.aborted && currentRoomIdRef.current === roomId) {
            setError(cause instanceof Error ? cause.message : "群聊同步失败");
          }
        }
      })().finally(() => {
        if (syncAbortRef.current === controller) syncAbortRef.current = null;
      });
    };

    const stopPolling = () => {
      if (interval !== null) {
        window.clearInterval(interval);
        interval = null;
      }
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
    };

    const startPolling = () => {
      if (interval !== null) return;
      interval = window.setInterval(syncOnce, pollIntervalMs);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopPolling();
      } else {
        syncOnce();
        startPolling();
      }
    };

    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      startPolling();
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      stopPolling();
    };
  }, [activeRoom?.roomId, loading, sending, hasThinking, reconcileThinkingWithRoom]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts in-flight group room requests and clears timers on unmount
  useEffect(
    () => () => {
      ++loadGenRef.current;
      ++roomsLoadGenRef.current;
      currentRoomIdRef.current = null;
      loadedMaxSeqRef.current = 0;
      requestAbortRef.current?.abort();
      syncAbortRef.current?.abort();
      if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const memorySyncKey = `${activeRoom?.roomId ?? ""}:${activeRoom?.memoryVersion ?? ""}`;
  const [prevMemorySyncKey, setPrevMemorySyncKey] = useState(memorySyncKey);
  if (memorySyncKey !== prevMemorySyncKey) {
    setPrevMemorySyncKey(memorySyncKey);
    if (activeRoom) setMemoryDraft(activeRoom.memoryMd ?? "");
  }

  const addBotSyncKey = `${activeRoom?.roomId ?? ""}:${addBotOpen}`;
  const [prevAddBotSyncKey, setPrevAddBotSyncKey] = useState(addBotSyncKey);
  if (addBotSyncKey !== prevAddBotSyncKey) {
    setPrevAddBotSyncKey(addBotSyncKey);
    setAddBotError(null);
    setAddingBotId(null);
  }

  const members = activeRoomMembers(activeRoom);
  const memberNameByBotId = (() => {
    const map: Record<string, string> = {};
    for (const member of members) {
      if (member.botId) map[member.botId] = member.displayName;
    }
    return map;
  })();
  const mentionQuery = (() => {
    const prefix = draft.slice(0, cursorPos).match(MENTION_TRIGGER_RE);
    return prefix?.[1] ?? "";
  })();
  const mentionCandidates = filterMentionCandidates(mentionQuery, members);
  const allMentionVisible = (() => {
    const query = mentionQuery.toLocaleLowerCase();
    if (!query) return true;
    return "all".startsWith(query) || "全体".startsWith(query) || "所有".startsWith(query);
  })();
  const mentionOptionCount = mentionCandidates.length + (allMentionVisible ? 1 : 0);

  const [prevMentionQuery, setPrevMentionQuery] = useState(mentionQuery);
  if (mentionQuery !== prevMentionQuery) {
    setPrevMentionQuery(mentionQuery);
    setMentionIndex(0);
  }

  const addableBots = uniqueAvailableBots.filter(
    (bot) => !members.some((member) => member.botId === bot.botId),
  );

  const addBotToRoom = async (bot: (typeof availableBots)[number]) => {
    if (!activeRoom || addingBotId) return;
    const threadId = bot.threadId?.trim() ?? "";
    if (!threadId) {
      setAddBotError(`Bot「${bot.displayName}」缺少主线程信息，暂时无法加入群聊。`);
      return;
    }
    const memberId = bot.memberId?.trim() || bot.botId.trim();
    if (!memberId || !bot.botId.trim()) {
      setAddBotError(`Bot「${bot.displayName}」缺少成员标识，暂时无法加入群聊。`);
      return;
    }
    setAddingBotId(bot.botId);
    setAddBotError(null);
    await (async () => {
      try {
        await addV3RoomMember(activeRoom.roomId, {
          memberId,
          botId: bot.botId,
          threadId,
          displayName: bot.displayName,
          handle: bot.handle,
          ...(bot.hostId ? { hostId: bot.hostId } : {}),
          ...(bot.roleSnapshot ? { roleSnapshot: bot.roleSnapshot } : {}),
        });
        setAddBotOpen(false);
        await loadRoom(activeRoom.roomId);
      } catch (cause) {
        setAddBotError(
          cause instanceof Error && cause.message
            ? `添加 Bot 失败：${cause.message}`
            : "添加 Bot 失败，请稍后重试。",
        );
      }
    })().finally(() => {
      setAddingBotId(null);
    });
  };

  const removeMember = async (member: V3GroupMember) => {
    if (!activeRoom || removingMemberId) return;
    setRemovingMemberId(member.memberId);
    setError(null);
    await (async () => {
      try {
        await removeV3RoomMember(activeRoom.roomId, member.memberId);
        await loadRoom(activeRoom.roomId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "移除成员失败");
      }
    })().finally(() => {
      setRemovingMemberId(null);
    });
  };

  const sendMessage = async () => {
    if (!activeRoom || !draft.trim() || sending) return;
    const roomId = activeRoom.roomId;
    const content = draft.trim();
    const prevMaxSeq = loadedMaxSeqRef.current;
    setSending(true);
    setError(null);
    await (async () => {
      try {
        const result = await postV3RoomMessage(roomId, {
          senderType: "human",
          senderName: "human",
          content,
          ...(replyToSeq === null ? {} : { replyToSeq }),
        });
        const sentSeq =
          typeof result.seq === "number" && Number.isFinite(result.seq) ? result.seq : 0;
        const afterSeq = Math.max(prevMaxSeq, sentSeq);
        loadedMaxSeqRef.current = afterSeq;
        if (result.message && (result.message.messageId || Number.isFinite(result.message.seq))) {
          setMessages((prev) => dedupeAndSortRoomMessages([...prev, result.message]));
        }
        const targets = collectWakeTargets(result);
        if (targets.length > 0) {
          const startedAt = Date.now();
          const next: Record<string, ThinkingEntry> = { ...thinkingRef.current };
          for (const memberId of targets) next[memberId] = { startedAt, afterSeq };
          thinkingRef.current = next;
          setThinking(next);
        } else if (/@[^\s@]/u.test(content)) {
          showHint(
            result.relayPaused
              ? "自动接力已暂停，成员可能不会回复。"
              : "已发送，暂未唤醒成员（可能未匹配到群成员或受限流抑制）。",
          );
        }
        setDraft("");
        setCursorPos(0);
        setReplyToSeq(null);
        setMentionOpen(false);
        nearBottomRef.current = true;
        try {
          const [room, delta] = await Promise.all([
            getV3Room(roomId),
            listV3RoomMessages(roomId, prevMaxSeq),
          ]);
          if (currentRoomIdRef.current === roomId) {
            setActiveRoom((prev) =>
              prev && prev.roomId === roomId ? mergeRoomUpdate(prev, room) : prev,
            );
            setRooms((prev) =>
              prev.map((item) => (item.roomId === roomId ? mergeRoomUpdate(item, room) : item)),
            );
            if (delta.length > 0) {
              setMessages((prev) => dedupeAndSortRoomMessages([...prev, ...delta]));
              for (const msg of delta) {
                if (Number.isFinite(msg.seq)) {
                  loadedMaxSeqRef.current = Math.max(loadedMaxSeqRef.current, msg.seq);
                }
              }
            }
            reconcileThinkingWithRoom(room);
          }
        } catch {
          // 已将发送回执消息合并到本地，增量同步失败留待下次轮询补偿。
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "消息发送失败");
      }
    })().finally(() => {
      setSending(false);
    });
  };

  const stopRelay = async () => {
    if (!activeRoom) return;
    setError(null);
    try {
      const room = await stopV3RoomRelay(activeRoom.roomId);
      clearThinking();
      setActiveRoom((prev) =>
        prev && prev.roomId === room.roomId ? mergeRoomUpdate(prev, room) : prev,
      );
      setRooms((current) =>
        current.map((item) => (item.roomId === room.roomId ? mergeRoomUpdate(item, room) : item)),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "停止接力失败");
    }
  };

  const toggleSettingsPanel = () => {
    if (!activeRoom) return;
    setSettingsOpen((open) => {
      const nextOpen = !open;
      if (nextOpen) {
        setSettingsPolicy(activeRoom.unmentionedPolicy);
        setSettingsHops(Math.max(1, Math.min(20, activeRoom.maxAgentHops || 4)));
      }
      return nextOpen;
    });
  };

  const saveRoomSettings = async () => {
    if (!activeRoom || settingsSaving) return;
    const roomId = activeRoom.roomId;
    setSettingsSaving(true);
    setError(null);
    await (async () => {
      try {
        const room = await updateV3Room(roomId, {
          unmentionedPolicy: settingsPolicy,
          replyPolicy: settingsPolicy,
          maxAgentHops: settingsHops,
        });
        setActiveRoom((prev) =>
          prev && prev.roomId === roomId ? mergeRoomUpdate(prev, room) : prev,
        );
        setRooms((current) =>
          current.map((item) => (item.roomId === roomId ? mergeRoomUpdate(item, room) : item)),
        );
        setSettingsOpen(false);
        showHint("已更新房间回复策略与接力跳数。");
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "更新房间设置失败");
      }
    })().finally(() => {
      setSettingsSaving(false);
    });
  };

  const setRoomLeader = async (member: V3GroupMember) => {
    if (!activeRoom || leaderBusyMemberId) return;
    const roomId = activeRoom.roomId;
    const isCurrentLeader = activeRoom.leaderMemberId === member.memberId;
    const nextLeaderId = isCurrentLeader ? null : member.memberId;
    setLeaderBusyMemberId(member.memberId);
    setError(null);
    await (async () => {
      try {
        const room = await updateV3Room(roomId, { leaderMemberId: nextLeaderId });
        setActiveRoom((prev) =>
          prev && prev.roomId === roomId ? mergeRoomUpdate(prev, room) : prev,
        );
        setRooms((current) =>
          current.map((item) => (item.roomId === roomId ? mergeRoomUpdate(item, room) : item)),
        );
        showHint(
          nextLeaderId
            ? `已将 ${member.displayName} 设为组长。`
            : `已取消 ${member.displayName} 的组长身份。`,
        );
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "设置组长失败");
      }
    })().finally(() => {
      setLeaderBusyMemberId(null);
    });
  };

  const handleJumpToApprovalSource = (sourceSessionKey: string) => {
    const raw = sourceSessionKey.trim();
    if (!raw) return;
    if (raw.startsWith("room:")) {
      const targetRoomId = raw.slice("room:".length).trim();
      if (!targetRoomId) return;
      if (targetRoomId === currentRoomIdRef.current) {
        showHint("已在当前群聊房间");
      } else {
        void loadRoom(targetRoomId);
      }
      return;
    }
    if (!onJumpToMemberThread) return;
    const stripped = raw.startsWith("thread:")
      ? raw.slice("thread:".length).trim()
      : raw.startsWith("bot:")
        ? raw.slice("bot:".length).trim()
        : raw;
    const matched = members.find(
      (member) =>
        member.memberId === stripped ||
        member.botId === stripped ||
        `${member.hostId}:${member.threadId}` === stripped ||
        member.threadId === stripped,
    );
    if (matched) {
      onJumpToMemberThread(matched);
      return;
    }
    const sep = stripped.indexOf(":");
    if (sep <= 0 || sep >= stripped.length - 1) return;
    const hostId = stripped.slice(0, sep).trim();
    const threadId = stripped.slice(sep + 1).trim();
    if (
      !hostId ||
      !threadId ||
      threadId.includes(":") ||
      NON_ENV_SOURCE_PREFIXES.has(hostId.toLowerCase())
    ) {
      return;
    }
    onJumpToMemberThread({
      roomId: activeRoom?.roomId ?? "",
      memberId: `${hostId}:${threadId}`,
      hostId,
      threadId,
      botId: `${hostId}:${threadId}`,
      displayName: threadId,
      handle: threadId,
      roleSnapshot: "",
      powerLevel: 0,
      status: "active",
      lastDeliveredSeq: 0,
    });
  };

  const saveMemory = async () => {
    if (!activeRoom || memorySaving) return;
    setMemorySaving(true);
    setMemoryError(null);
    await (async () => {
      try {
        const room = await updateV3RoomMemory(activeRoom.roomId, {
          expectedVersion: activeRoom.memoryVersion,
          memoryMd: memoryDraft,
        });
        setActiveRoom((prev) =>
          prev && prev.roomId === room.roomId ? mergeRoomUpdate(prev, room) : prev,
        );
        setRooms((current) =>
          current.map((item) => (item.roomId === room.roomId ? mergeRoomUpdate(item, room) : item)),
        );
      } catch (cause) {
        const conflict =
          cause instanceof Error &&
          ((cause as Error & { status?: number }).status === 409 || cause.message.includes("409"));
        setMemoryError(
          conflict
            ? "笔记版本已变化，请先刷新并合并后再保存。"
            : cause instanceof Error
              ? cause.message
              : "群聊笔记保存失败",
        );
      }
    })().finally(() => {
      setMemorySaving(false);
    });
  };

  const createRoom = async () => {
    const title = newRoomTitle.trim();
    if (!title || roomCreating) return;
    setRoomCreating(true);
    setError(null);
    await (async () => {
      try {
        const room = await createV3Room({
          title,
          unmentionedPolicy: newRoomPolicy,
          maxAgentHops: newRoomHops,
        });
        setNewRoomOpen(false);
        setNewRoomTitle("");
        setRooms((current) => [...current, room]);
        await loadRoom(room.roomId);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "新建房间失败");
      }
    })().finally(() => {
      setRoomCreating(false);
    });
  };

  const startRenameRoom = () => {
    if (!activeRoom) return;
    setRenameDraft(roomTitle(activeRoom));
    setRenaming(true);
    setConfirmDeleteRoom(false);
  };

  const commitRenameRoom = async () => {
    if (!activeRoom || roomActionBusy) return;
    const title = renameDraft.trim();
    if (!title || title === roomTitle(activeRoom)) {
      setRenaming(false);
      return;
    }
    setRoomActionBusy(true);
    setError(null);
    const roomId = activeRoom.roomId;
    await (async () => {
      try {
        const room = await updateV3Room(roomId, { title });
        setActiveRoom((prev) =>
          prev && prev.roomId === roomId ? mergeRoomUpdate(prev, room) : prev,
        );
        setRooms((current) =>
          current.map((item) => (item.roomId === roomId ? mergeRoomUpdate(item, room) : item)),
        );
        setRenaming(false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "重命名失败");
      }
    })().finally(() => {
      setRoomActionBusy(false);
    });
  };

  const deleteRoom = async () => {
    if (!activeRoom || roomActionBusy) return;
    const roomId = activeRoom.roomId;
    setRoomActionBusy(true);
    setError(null);
    await (async () => {
      try {
        await deleteV3Room(roomId);
        setConfirmDeleteRoom(false);
        const remaining = rooms.filter((item) => item.roomId !== roomId);
        setRooms(remaining);
        if (currentRoomIdRef.current === roomId) {
          currentRoomIdRef.current = null;
          loadedMaxSeqRef.current = 0;
          initialRoomIdRef.current = undefined;
          setActiveRoom(null);
          setMessages([]);
          clearThinking();
          setTaskStateByMessage({});
        }
        const nextRoom = remaining[0];
        if (nextRoom) await loadRoom(nextRoom.roomId);
        else setLoading(false);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "归档群聊失败");
      }
    })().finally(() => {
      setRoomActionBusy(false);
    });
  };

  const applyMention = (handle: string) => {
    const safeCursor = Math.max(0, Math.min(cursorPos, draft.length));
    const next = insertMentionAtCursor(draft, safeCursor, handle);
    const normalizedHandle = handle.replace(/^@/, "");
    const before = draft.slice(0, safeCursor);
    const mentionStart = before.lastIndexOf("@");
    const nextCursor =
      next === draft || mentionStart < 0
        ? next.length
        : mentionStart + 1 + normalizedHandle.length + 1;
    setDraft(next);
    setCursorPos(nextCursor);
    setMentionOpen(false);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const insertAllMention = () => {
    const input = inputRef.current;
    const rawStart = input ? input.selectionStart : cursorPos;
    const rawEnd = input ? input.selectionEnd : rawStart;
    const start = Math.max(0, Math.min(rawStart, draft.length));
    const end = Math.max(start, Math.min(rawEnd, draft.length));
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const needsLeadingSpace = before.length > 0 && /[A-Za-z0-9_@./+-]$/u.test(before);
    const insertion = `${needsLeadingSpace ? " " : ""}@all `;
    const next = `${before}${insertion}${after}`;
    const nextCursor = before.length + insertion.length;
    setDraft(next);
    setCursorPos(nextCursor);
    setMentionOpen(false);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const chooseCurrentMention = () => {
    if (allMentionVisible && mentionIndex === 0) {
      applyMention("all");
      return;
    }
    const member = mentionCandidates[mentionIndex - (allMentionVisible ? 1 : 0)];
    if (member) applyMention(member.handle);
    else setMentionOpen(false);
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // 中文 IME 组合输入期间（Enter 用于上屏候选词）绝不触发发送 / 选择提及。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mentionOpen) {
      if (event.key === "Escape") {
        // 仅收起补全菜单，绝不穿透关闭整个群聊弹窗。
        event.preventDefault();
        event.stopPropagation();
        event.nativeEvent.stopImmediatePropagation();
        setMentionOpen(false);
        return;
      }
      if (mentionOptionCount > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        setMentionIndex((current) =>
          event.key === "ArrowDown"
            ? (current + 1) % mentionOptionCount
            : (current - 1 + mentionOptionCount) % mentionOptionCount,
        );
        return;
      }
      if (mentionOptionCount > 0 && event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        chooseCurrentMention();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  };

  const handleMessageScroll = () => {
    const el = messageListRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  const jumpToMessage = (seq: number) => {
    const el = messageElsRef.current.get(seq);
    if (!el) {
      showHint(`未在当前消息列表中找到 #${seq}`);
      return;
    }
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    setHighlightSeq(seq);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightSeq(null);
      highlightTimerRef.current = null;
    }, HIGHLIGHT_DURATION_MS);
  };

  const convertMessageToTask = async (message: V3GroupMessage) => {
    const key = messageTaskKey(message);
    const current = taskStateByMessage[key];
    if (current === "busy" || current === "done") return;
    setTaskStateByMessage((prev) => ({ ...prev, [key]: "busy" }));
    const firstLine =
      message.content
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "群聊任务";
    const title = firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
    const senderMember = message.senderMemberId
      ? members.find((member) => member.memberId === message.senderMemberId)
      : undefined;
    const assigneeBotId = message.senderType === "agent" ? senderMember?.botId : undefined;
    try {
      await createV3Task({
        title,
        description: message.content,
        ...(assigneeBotId ? { assigneeBotId } : {}),
        ...(activeRoom ? { roomId: activeRoom.roomId } : {}),
        originKind: "group_room",
        ...(message.messageId ? { originId: message.messageId } : {}),
      });
      setTaskStateByMessage((prev) => ({ ...prev, [key]: "done" }));
      showHint("已转为看板任务，可在协作任务看板中查看。");
    } catch (cause) {
      setTaskStateByMessage((prev) => ({ ...prev, [key]: "error" }));
      showHint(
        cause instanceof Error && cause.message
          ? `建单失败：${cause.message}`
          : "建单失败，请稍后重试。",
      );
    }
  };

  if (!activeRoom && !loading) {
    return (
      <section
        className={cn(
          "relative flex h-full min-h-96 flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-background p-8",
          className,
        )}
      >
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="absolute top-3 right-3 rounded-md p-2 hover:bg-accent"
          >
            <XIcon className="size-4" />
          </button>
        ) : null}
        <UsersIcon className="size-8 text-muted-foreground" />
        <p className="text-muted-foreground text-sm">还没有群聊房间</p>
        <button
          type="button"
          onClick={() => setNewRoomOpen(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-primary-foreground text-sm"
        >
          <PlusIcon className="size-4" />
          新建房间
        </button>
        {newRoomOpen ? (
          <NewRoomForm
            title={newRoomTitle}
            policy={newRoomPolicy}
            hops={newRoomHops}
            busy={roomCreating}
            onTitle={setNewRoomTitle}
            onPolicy={setNewRoomPolicy}
            onHops={setNewRoomHops}
            onCancel={() => setNewRoomOpen(false)}
            onSubmit={() => void createRoom()}
          />
        ) : null}
      </section>
    );
  }

  return (
    <section
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 overflow-hidden rounded-2xl border border-border/70 bg-background shadow-sm",
        className,
      )}
    >
      <style>
        {
          "@keyframes w9-typing-bounce{0%,80%,100%{transform:translateY(0);opacity:.45}40%{transform:translateY(-3px);opacity:1}}.w9-typing-dots>span{animation:w9-typing-bounce 1.2s infinite ease-in-out}.w9-typing-dots>span:nth-child(2){animation-delay:.15s}.w9-typing-dots>span:nth-child(3){animation-delay:.3s}@media (prefers-reduced-motion: reduce){.w9-typing-dots>span{animation:none}}"
        }
      </style>
      <aside className="hidden w-56 shrink-0 overflow-y-auto border-border/70 border-r bg-muted/20 p-3 md:block">
        <div className="mb-3 flex items-center justify-between px-1">
          <span className="font-semibold text-sm">群聊房间</span>
          <button
            type="button"
            aria-label="新建房间"
            onClick={() => setNewRoomOpen((open) => !open)}
            className="rounded-md p-1.5 hover:bg-accent"
          >
            <PlusIcon className="size-4" />
          </button>
        </div>
        {newRoomOpen ? (
          <NewRoomForm
            title={newRoomTitle}
            policy={newRoomPolicy}
            hops={newRoomHops}
            busy={roomCreating}
            onTitle={setNewRoomTitle}
            onPolicy={setNewRoomPolicy}
            onHops={setNewRoomHops}
            onCancel={() => setNewRoomOpen(false)}
            onSubmit={() => void createRoom()}
            compact
          />
        ) : null}
        <div className="grid gap-1">
          {rooms.map((room) => (
            <button
              key={room.roomId}
              type="button"
              onClick={() => void loadRoom(room.roomId)}
              className={cn(
                "truncate rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent",
                room.roomId === activeRoom?.roomId && "bg-accent font-medium",
              )}
            >
              {roomTitle(room)}
            </button>
          ))}
        </div>
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-border/70 border-b px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              {renaming && activeRoom ? (
                <input
                  autoFocus
                  value={renameDraft}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onBlur={() => void commitRenameRoom()}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void commitRenameRoom();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      event.nativeEvent.stopImmediatePropagation();
                      setRenaming(false);
                    }
                  }}
                  aria-label="群聊名称"
                  className="w-full rounded-md border border-border/70 bg-background px-2 py-1 font-semibold text-sm outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
                />
              ) : (
                <h2 className="truncate font-semibold" dir="auto">
                  {activeRoom ? roomTitle(activeRoom) : "群聊房间"}
                </h2>
              )}
              <div className="flex items-center gap-1.5">
                <p className="truncate text-muted-foreground text-xs">
                  {replyPolicyLabel(activeRoom?.unmentionedPolicy)} · 最多{" "}
                  {activeRoom?.maxAgentHops ?? 0} 跳
                </p>
                {activeRoom ? (
                  <button
                    type="button"
                    onClick={toggleSettingsPanel}
                    aria-label="编辑回复策略与接力跳数"
                    aria-expanded={settingsOpen}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground",
                      settingsOpen && "bg-accent text-foreground",
                    )}
                  >
                    <SlidersHorizontalIcon className="size-3" />
                    <span>策略</span>
                  </button>
                ) : null}
              </div>
            </div>
            {activeRoom && !renaming ? (
              <button
                type="button"
                onClick={startRenameRoom}
                aria-label="重命名房间"
                className="rounded-md p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <PencilIcon className="size-4" />
              </button>
            ) : null}
            {activeRoom ? (
              confirmDeleteRoom ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-destructive/40 px-1.5 py-1 text-xs">
                  <span className="text-destructive">归档此群聊？</span>
                  <button
                    type="button"
                    disabled={roomActionBusy}
                    onClick={() => void deleteRoom()}
                    className="rounded bg-destructive px-1.5 py-0.5 text-destructive-foreground disabled:opacity-50"
                  >
                    {roomActionBusy ? "处理中…" : "确认"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteRoom(false)}
                    className="rounded px-1.5 py-0.5 hover:bg-accent"
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDeleteRoom(true);
                    setRenaming(false);
                  }}
                  aria-label="归档群聊"
                  className="rounded-md p-2 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2Icon className="size-4" />
                </button>
              )
            ) : null}
            <button
              type="button"
              onClick={() => void loadRooms()}
              aria-label="刷新"
              className="rounded-md p-2 hover:bg-accent"
            >
              <RefreshCwIcon className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => setMemoryOpen((open) => !open)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs",
                memoryOpen && "bg-accent",
              )}
            >
              <BookOpenIcon className="size-3.5" />
              群聊笔记
            </button>
            <button
              type="button"
              onClick={() => void stopRelay()}
              className="inline-flex items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 py-1.5 text-destructive text-xs hover:bg-destructive/10"
            >
              <SquareIcon className="size-3" />
              停止接力
            </button>
            {onClose ? (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭"
                className="rounded-md p-2 hover:bg-accent"
              >
                <XIcon className="size-4" />
              </button>
            ) : null}
          </div>
          {settingsOpen && activeRoom ? (
            <div
              data-room-settings-bar="true"
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  event.nativeEvent.stopImmediatePropagation();
                  setSettingsOpen(false);
                }
              }}
              className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2 text-xs"
            >
              <label className="flex items-center gap-1.5">
                <span className="text-muted-foreground">未提及策略</span>
                <select
                  aria-label="当前房间回复策略"
                  value={settingsPolicy}
                  disabled={settingsSaving}
                  onChange={(event) =>
                    setSettingsPolicy(event.target.value as V3GroupRoom["unmentionedPolicy"])
                  }
                  className="rounded-md border border-border/70 bg-background px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
                >
                  <option value="none">仅被 @ 时回复</option>
                  <option value="last_speaker">自动接力上一位</option>
                  <option value="leader">组长统筹</option>
                  <option value="all">所有成员接力</option>
                </select>
              </label>
              <label className="flex items-center gap-1.5">
                <span className="text-muted-foreground">最多接力跳数</span>
                <input
                  type="number"
                  aria-label="当前房间最大接力跳数"
                  min={1}
                  max={20}
                  disabled={settingsSaving}
                  value={settingsHops}
                  onChange={(event) =>
                    setSettingsHops(
                      Math.max(1, Math.min(20, Math.trunc(Number(event.target.value) || 1))),
                    )
                  }
                  className="w-16 rounded-md border border-border/70 bg-background px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
                />
              </label>
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={settingsSaving}
                  onClick={() => void saveRoomSettings()}
                  className="rounded-md bg-primary px-2.5 py-1 text-primary-foreground text-xs disabled:opacity-50"
                >
                  {settingsSaving ? "保存中…" : "保存"}
                </button>
                <button
                  type="button"
                  disabled={settingsSaving}
                  onClick={() => setSettingsOpen(false)}
                  className="rounded-md px-2 py-1 text-muted-foreground text-xs hover:bg-accent"
                >
                  取消
                </button>
              </div>
            </div>
          ) : null}
          <div className="mt-2 flex gap-2 md:hidden">
            <select
              aria-label="切换群聊房间"
              value={activeRoom?.roomId ?? ""}
              onChange={(event) => void loadRoom(event.target.value)}
              className="min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs"
            >
              {rooms.map((room) => (
                <option key={room.roomId} value={room.roomId}>
                  {roomTitle(room)}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setNewRoomOpen((open) => !open)}
              aria-label="新建房间"
              className="rounded-md border border-border/70 px-2.5 hover:bg-accent"
            >
              <PlusIcon className="size-4" />
            </button>
          </div>
          {newRoomOpen ? (
            <div className="mt-2 md:hidden">
              <NewRoomForm
                title={newRoomTitle}
                policy={newRoomPolicy}
                hops={newRoomHops}
                busy={roomCreating}
                onTitle={setNewRoomTitle}
                onPolicy={setNewRoomPolicy}
                onHops={setNewRoomHops}
                onCancel={() => setNewRoomOpen(false)}
                onSubmit={() => void createRoom()}
                compact
              />
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2 pb-0.5">
            {members.map((member) => {
              const isLeader = activeRoom?.leaderMemberId === member.memberId;
              const leaderBusy = leaderBusyMemberId === member.memberId;
              return (
                <span
                  key={member.memberId}
                  className={cn(
                    "group inline-flex shrink-0 items-center rounded-full border pr-1 text-left text-xs hover:bg-accent",
                    isLeader ? "border-warning/50 bg-warning/10" : "border-border/70 bg-muted/30",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onJumpToMemberThread?.(member)}
                    className="flex items-center gap-1.5 rounded-full py-1 pr-1 pl-2.5 text-left"
                  >
                    <span className="size-2 rounded-full bg-success" />
                    <span className="font-medium">{member.displayName}</span>
                    <span className="text-muted-foreground">@{member.handle}</span>
                    {member.roleSnapshot ? (
                      <span className="text-muted-foreground">{member.roleSnapshot}</span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    data-member-leader-toggle={member.memberId}
                    disabled={leaderBusyMemberId !== null}
                    aria-label={
                      isLeader
                        ? `取消 ${member.displayName} 组长`
                        : `设 ${member.displayName} 为组长`
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      void setRoomLeader(member);
                    }}
                    className={cn(
                      "ml-0.5 inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-3xs transition-opacity disabled:opacity-40",
                      isLeader
                        ? "bg-warning/20 font-medium text-warning-foreground hover:bg-warning/30 "
                        : "text-muted-foreground opacity-60 hover:bg-warning/15 hover:text-warning-foreground focus-visible:opacity-100 group-hover:opacity-100 ",
                    )}
                  >
                    <CrownIcon className="size-2.5" />
                    <span>{leaderBusy ? "…" : isLeader ? "组长" : "设为组长"}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`移除 ${member.displayName}`}
                    disabled={removingMemberId === member.memberId}
                    onClick={(event) => {
                      event.stopPropagation();
                      void removeMember(member);
                    }}
                    className="ml-0.5 inline-flex size-4 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/15 hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-40"
                  >
                    <XIcon className="size-3" />
                  </button>
                </span>
              );
            })}
            {activeRoom ? (
              <button
                type="button"
                onClick={() => setAddBotOpen((v) => !v)}
                className="shrink-0 rounded-full border border-dashed px-2.5 py-1 text-xs"
              >
                + 添加 Bot
              </button>
            ) : null}
          </div>
          {addBotOpen && activeRoom ? (
            <div className="mt-2 rounded-lg border border-border/70 p-2">
              {uniqueAvailableBots.length === 0 ? (
                <p className="text-muted-foreground text-xs">暂无可添加的 Bot</p>
              ) : addableBots.length === 0 ? (
                <p className="text-muted-foreground text-xs">所有 Bot 均已在群内，无需重复添加</p>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {addableBots.map((bot) => {
                    const missingThread = !bot.threadId?.trim();
                    const adding = addingBotId === bot.botId;
                    return (
                      <button
                        key={bot.botId}
                        type="button"
                        disabled={missingThread || addingBotId !== null}
                        aria-label={
                          missingThread ? "该 Bot 缺少主线程信息，暂时无法加入" : undefined
                        }
                        onClick={() => void addBotToRoom(bot)}
                        className="rounded-md border border-border/70 px-2 py-1 text-xs hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {adding ? "添加中…" : `${bot.displayName} @${bot.handle}`}
                      </button>
                    );
                  })}
                </div>
              )}
              {addBotError ? (
                <p role="alert" className="mt-2 text-destructive text-xs">
                  {addBotError}
                </p>
              ) : null}
            </div>
          ) : null}
          {activeRoom?.relayPaused ? (
            <div className="mt-3 rounded-lg border border-warning/40 bg-warning-surface px-3 py-2 text-warning-foreground text-xs   ">
              {relayPauseBannerText(activeRoom.relayPauseReason)}
            </div>
          ) : null}
          {activeRoom ? (
            <div className="mt-3">
              <ApprovalBannerTray
                sessionKey={`room:${activeRoom.roomId}`}
                botNameMap={memberNameByBotId}
                onJumpToSource={handleJumpToApprovalSource}
                onDecided={() => {
                  if (currentRoomIdRef.current) void loadRoom(currentRoomIdRef.current);
                }}
              />
            </div>
          ) : null}
        </header>
        {error ? (
          <div
            role="alert"
            className="mx-4 mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive text-xs"
          >
            {error}
          </div>
        ) : null}
        <div
          ref={messageListRef}
          onScroll={handleMessageScroll}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto scrollbar-gutter-both p-4"
          data-group-message-list="true"
        >
          {loading && messages.length === 0 ? (
            <p className="py-10 text-center text-muted-foreground text-sm">正在加载…</p>
          ) : (
            <>
              {messages.length === 0 && thinkingIds.length === 0 ? (
                <p className="py-10 text-center text-muted-foreground text-sm">
                  还没有消息，发一句试试。
                </p>
              ) : null}
              {messages.map((rawMessage) => {
                const message = rawMessage as MessageWithCompatFields;
                const isHuman = message.senderType === "human";
                const isSystem = message.senderType === "system";
                const mentioned = message.mentionedMemberIds ?? [];
                const taskKey = messageTaskKey(message);
                const taskState = taskStateByMessage[taskKey];
                const isHighlighted = highlightSeq === message.seq;
                return (
                  <article
                    key={`${message.seq}-${message.messageId}`}
                    ref={(el) => {
                      if (el) messageElsRef.current.set(message.seq, el);
                      else messageElsRef.current.delete(message.seq);
                    }}
                    data-group-message-seq={message.seq}
                    className={cn(
                      "rounded-xl border px-3 py-2.5 transition-shadow",
                      isHuman
                        ? "ml-auto max-w-[82%] border-primary/20 bg-primary/5"
                        : isSystem
                          ? "mx-auto max-w-[90%] border-dashed bg-muted/30"
                          : "mr-auto max-w-[88%] border-border/70 bg-card",
                      isHighlighted && "ring-2 ring-primary/60",
                    )}
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {isHuman ? "你" : message.senderName || (isSystem ? "系统" : "Agent")}
                      </span>
                      {message.hopCount > 0 ? (
                        <span className="rounded-full bg-muted px-1.5 py-0.5">自动接力</span>
                      ) : null}
                      {message.isNotifyOnly ? (
                        <span className="rounded-full bg-warning-surface px-1.5 py-0.5 text-warning-foreground  ">
                          仅通知
                        </span>
                      ) : null}
                      <span className="ml-auto">{messageTime(message)}</span>
                    </div>
                    {isSystem ? (
                      <p className="whitespace-pre-wrap break-words text-sm" dir="auto">
                        {message.content}
                      </p>
                    ) : (
                      <ChatMarkdown text={message.content} cwd={undefined} />
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {mentioned.map((memberId) => {
                        const member = members.find((item) => item.memberId === memberId);
                        return (
                          <span
                            key={memberId}
                            className="rounded-full bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground"
                          >
                            @{member?.handle ?? memberId}
                          </span>
                        );
                      })}
                      {message.replyToSeq !== null && message.replyToSeq !== undefined ? (
                        <button
                          type="button"
                          onClick={() => jumpToMessage(message.replyToSeq ?? 0)}
                          aria-label={`跳到 #${message.replyToSeq}`}
                          className="inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
                        >
                          <MessageCircleIcon className="size-3" />
                          回复 #{message.replyToSeq}
                        </button>
                      ) : null}
                      {!isSystem ? (
                        <span className="ml-auto inline-flex items-center gap-2">
                          <button
                            type="button"
                            disabled={taskState === "busy" || taskState === "done"}
                            onClick={() => void convertMessageToTask(message)}
                            aria-label="把这条消息转成看板任务"
                            className={cn(
                              "inline-flex items-center gap-1 text-xs disabled:cursor-default",
                              taskState === "done"
                                ? "text-success-foreground "
                                : taskState === "error"
                                  ? "text-destructive"
                                  : "text-muted-foreground hover:text-foreground disabled:opacity-60",
                            )}
                          >
                            {taskState === "busy" ? (
                              <LoaderCircleIcon className="size-3 animate-spin" />
                            ) : taskState === "done" ? (
                              <CheckIcon className="size-3" />
                            ) : (
                              <ListPlusIcon className="size-3" />
                            )}
                            {taskState === "busy"
                              ? "建单中…"
                              : taskState === "done"
                                ? "已建单"
                                : taskState === "error"
                                  ? "重试建单"
                                  : "转为看板任务"}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setReplyToSeq(message.seq);
                              inputRef.current?.focus();
                            }}
                            className="text-muted-foreground text-xs hover:text-foreground"
                          >
                            引用回复
                          </button>
                        </span>
                      ) : null}
                    </div>
                  </article>
                );
              })}
              {thinkingIds.length > 0 ? (
                <div
                  className="flex flex-col gap-1.5"
                  aria-live="polite"
                  data-group-thinking="true"
                >
                  {thinkingIds.map((memberId) => (
                    <div
                      key={memberId}
                      className="mr-auto inline-flex max-w-[88%] items-center gap-2 rounded-xl border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground text-xs"
                    >
                      <span>
                        {members.find((member) => member.memberId === memberId)?.displayName ??
                          memberId}{" "}
                        正在思考…
                      </span>
                      <span
                        className="w9-typing-dots inline-flex items-center gap-0.5"
                        aria-hidden="true"
                      >
                        <span className="size-1 rounded-full bg-current" />
                        <span className="size-1 rounded-full bg-current" />
                        <span className="size-1 rounded-full bg-current" />
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </div>
        {memoryOpen && activeRoom ? (
          <aside className="border-border/70 border-t bg-muted/10 p-4">
            <div className="mb-2 flex items-center justify-between">
              <div>
                <h3 className="font-medium text-sm">群聊笔记</h3>
                <p className="text-muted-foreground text-xs">群内成员共享的协作笔记</p>
              </div>
              <button
                type="button"
                onClick={() => setMemoryOpen(false)}
                aria-label="关闭群聊笔记"
                className="rounded-md p-1 hover:bg-accent"
              >
                <XIcon className="size-4" />
              </button>
            </div>
            <textarea
              value={memoryDraft}
              onChange={(event) => setMemoryDraft(event.target.value)}
              className="min-h-28 w-full resize-y rounded-lg border border-border/70 bg-background p-2.5 font-mono text-xs outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
              aria-label="群聊笔记"
            />
            {memoryError ? (
              <p role="alert" className="mt-2 text-destructive text-xs">
                {memoryError}
              </p>
            ) : null}
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                disabled={memorySaving}
                onClick={() => void saveMemory()}
                className="rounded-lg bg-primary px-3 py-1.5 text-primary-foreground text-xs disabled:opacity-50"
              >
                {memorySaving ? "保存中…" : "保存笔记"}
              </button>
            </div>
          </aside>
        ) : null}
        <footer className="relative shrink-0 border-border/70 border-t p-3">
          <div className="relative flex items-end gap-2">
            <textarea
              ref={inputRef}
              value={draft}
              onChange={(event) => {
                const value = event.target.value;
                const pos = event.target.selectionStart;
                setDraft(value);
                setCursorPos(pos);
                setMentionOpen(MENTION_TRIGGER_RE.test(value.slice(0, pos)));
              }}
              onClick={(event) => setCursorPos(event.currentTarget.selectionStart)}
              onKeyUp={(event) => setCursorPos(event.currentTarget.selectionStart)}
              onKeyDown={handleInputKeyDown}
              placeholder="发送消息，输入 @ 提及成员"
              rows={2}
              className="min-h-12 flex-1 resize-none rounded-xl border border-border/70 bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
              aria-label="群聊消息"
            />
            <button
              type="button"
              onClick={insertAllMention}
              aria-label="提及所有成员"
              className="shrink-0 rounded-full border border-border/70 px-2 py-1 text-muted-foreground text-xs hover:bg-accent hover:text-foreground"
            >
              @全体
            </button>
            {mentionOpen && mentionOptionCount > 0 ? (
              <div
                role="listbox"
                aria-label="提及成员"
                className="absolute bottom-full left-0 z-10 mb-2 max-h-48 w-72 overflow-y-auto rounded-xl border border-border/70 bg-popover p-1 shadow-lg"
              >
                {allMentionVisible ? (
                  <button
                    type="button"
                    role="option"
                    aria-selected={mentionIndex === 0}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => applyMention("all")}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent",
                      mentionIndex === 0 && "bg-accent",
                    )}
                  >
                    <span className="size-2 rounded-full bg-primary" />
                    <span>所有活跃成员</span>
                    <span className="text-muted-foreground">@all / @全体</span>
                  </button>
                ) : null}
                {mentionCandidates.map((member, index) => {
                  const optionIndex = index + (allMentionVisible ? 1 : 0);
                  return (
                    <button
                      key={member.memberId}
                      type="button"
                      role="option"
                      aria-selected={mentionIndex === optionIndex}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => applyMention(member.handle)}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent",
                        mentionIndex === optionIndex && "bg-accent",
                      )}
                    >
                      <span className="size-2 rounded-full bg-success" />
                      <span>{member.displayName}</span>
                      <span className="text-muted-foreground">@{member.handle}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
            <button
              type="button"
              disabled={sending || !draft.trim()}
              onClick={() => void sendMessage()}
              aria-label="发送"
              className="rounded-xl bg-primary p-3 text-primary-foreground disabled:opacity-40"
            >
              <SendIcon className="size-4" />
            </button>
          </div>
          {replyToSeq !== null ? (
            <button
              type="button"
              onClick={() => setReplyToSeq(null)}
              className="mt-1 text-muted-foreground text-xs"
            >
              回复 #{replyToSeq} · 清除
            </button>
          ) : null}
          {hint ? (
            <p role="status" className="mt-1 text-muted-foreground text-xs">
              {hint}
            </p>
          ) : null}
        </footer>
      </div>
    </section>
  );
}

function NewRoomForm(props: {
  title: string;
  policy: "none" | "last_speaker" | "leader";
  hops: number;
  busy: boolean;
  compact?: boolean;
  onTitle: (value: string) => void;
  onPolicy: (value: "none" | "last_speaker" | "leader") => void;
  onHops: (value: number) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <div
      className={cn(
        "mb-3 grid gap-2 rounded-xl border border-border/70 bg-background p-3",
        props.compact && "p-2",
      )}
    >
      <input
        autoFocus
        value={props.title}
        onChange={(event) => props.onTitle(event.target.value)}
        placeholder="房间标题"
        className="rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
      />
      <select
        value={props.policy}
        onChange={(event) =>
          props.onPolicy(event.target.value as "none" | "last_speaker" | "leader")
        }
        className="rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs"
      >
        <option value="none">未提及：仅被 @ 时回复</option>
        <option value="last_speaker">未提及：自动接力上一位</option>
        <option value="leader">未提及：组长统筹</option>
      </select>
      <label className="flex items-center justify-between gap-2 text-xs">
        <span>最多自动接力跳数</span>
        <input
          type="number"
          min={1}
          max={20}
          value={props.hops}
          onChange={(event) =>
            props.onHops(Math.max(1, Math.min(20, Number(event.target.value) || 1)))
          }
          className="w-16 rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs"
        />
      </label>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={props.onCancel}
          className="rounded-md px-2 py-1.5 text-muted-foreground text-xs hover:bg-accent"
        >
          取消
        </button>
        <button
          type="button"
          disabled={props.busy || !props.title.trim()}
          onClick={props.onSubmit}
          className="rounded-md bg-primary px-2 py-1.5 text-primary-foreground text-xs disabled:opacity-50"
        >
          {props.busy ? "创建中…" : "创建"}
        </button>
      </div>
    </div>
  );
}

import {
  BookOpenIcon,
  MessageCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  SquareIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  createV3Room,
  getV3Room,
  listV3RoomMessages,
  listV3Rooms,
  postV3RoomMessage,
  stopV3RoomRelay,
  updateV3RoomMemory,
  type V3GroupMember,
  type V3GroupMessage,
  type V3GroupRoom,
} from "./v3Client";
import { ApprovalBannerTray } from "./ApprovalBannerCard";

type RoomWithMembers = V3GroupRoom & { members?: readonly V3GroupMember[] };
type MessageWithCompatFields = V3GroupMessage & {
  isNotifyOnly?: boolean;
  createdAtMs?: number | string;
  created_at_ms?: number | string;
  createdAt?: number | string;
};

export function filterMentionCandidates(query: string, members: readonly V3GroupMember[]) {
  const normalized = query.trim().replace(/^@/, "").toLocaleLowerCase();
  return members.filter((member) => {
    if (member.status !== "active") return false;
    if (!normalized) return true;
    return [member.displayName, member.handle, member.roleSnapshot]
      .filter(Boolean)
      .some((value) => String(value).toLocaleLowerCase().includes(normalized));
  });
}

export function insertMentionAtCursor(text: string, cursorPos: number, handle: string) {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const mentionStart = before.lastIndexOf("@");
  if (
    mentionStart < 0 ||
    (mentionStart > 0 && !/\s/u.test(before[mentionStart - 1] ?? "")) ||
    /[\s@]/u.test(before.slice(mentionStart + 1))
  ) return text;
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

export function GroupRoomView(props: {
  readonly initialRoomId?: string;
  readonly onClose?: () => void;
  readonly onJumpToMemberThread?: (member: V3GroupMember) => void;
  readonly className?: string;
}) {
  const { initialRoomId, onClose, onJumpToMemberThread, className } = props;
  const [rooms, setRooms] = useState<V3GroupRoom[]>([]);
  const [activeRoom, setActiveRoom] = useState<V3GroupRoom | null>(null);
  const [messages, setMessages] = useState<V3GroupMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
  const [newRoomTitle, setNewRoomTitle] = useState("");
  const [newRoomPolicy, setNewRoomPolicy] = useState<"none" | "last_speaker" | "leader">("none");
  const [newRoomHops, setNewRoomHops] = useState(4);
  const [roomCreating, setRoomCreating] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const loadRoom = useCallback(async (roomId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [room, roomMessages] = await Promise.all([
        getV3Room(roomId),
        listV3RoomMessages(roomId),
      ]);
      setActiveRoom(room);
      setMessages(roomMessages);
      setMemoryDraft(room.memoryMd ?? "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法加载群聊房间");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadRooms = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const nextRooms = await listV3Rooms();
      setRooms(nextRooms);
      const roomId = initialRoomId ?? activeRoom?.roomId ?? nextRooms[0]?.roomId;
      if (roomId) await loadRoom(roomId);
      else {
        setActiveRoom(null);
        setLoading(false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法加载群聊房间列表");
      setLoading(false);
    }
  }, [activeRoom?.roomId, initialRoomId, loadRoom]);

  useEffect(() => {
    void loadRooms();
  }, [loadRooms]);

  useEffect(() => {
    if (activeRoom) setMemoryDraft(activeRoom.memoryMd ?? "");
  }, [activeRoom]);

  const members = useMemo(() => activeRoomMembers(activeRoom), [activeRoom]);
  const mentionQuery = useMemo(() => {
    const prefix = draft.slice(0, cursorPos).match(/(?:^|\s)@([^\s@]*)$/u);
    return prefix?.[1] ?? "";
  }, [cursorPos, draft]);
  const mentionCandidates = useMemo(
    () => filterMentionCandidates(mentionQuery, members),
    [mentionQuery, members],
  );
  const allMentionVisible = !mentionQuery || "all".includes(mentionQuery.toLocaleLowerCase());
  const mentionOptionCount = mentionCandidates.length + (allMentionVisible ? 1 : 0);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);

  const sendMessage = useCallback(async () => {
    if (!activeRoom || !draft.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await postV3RoomMessage(activeRoom.roomId, {
        senderType: "human",
        senderName: "human",
        content: draft.trim(),
        ...(replyToSeq === null ? {} : { replyToSeq }),
      });
      setDraft("");
      setReplyToSeq(null);
      setMentionOpen(false);
      await loadRoom(activeRoom.roomId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "消息发送失败");
    } finally {
      setSending(false);
    }
  }, [activeRoom, draft, loadRoom, replyToSeq, sending]);

  const stopRelay = async () => {
    if (!activeRoom) return;
    setError(null);
    try {
      const room = await stopV3RoomRelay(activeRoom.roomId);
      setActiveRoom(room);
      setRooms((current) => current.map((item) => (item.roomId === room.roomId ? room : item)));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "停止接力失败");
    }
  };

  const saveMemory = async () => {
    if (!activeRoom || memorySaving) return;
    setMemorySaving(true);
    setMemoryError(null);
    try {
      const room = await updateV3RoomMemory(activeRoom.roomId, {
        expectedVersion: activeRoom.memoryVersion,
        memoryMd: memoryDraft,
      });
      setActiveRoom(room);
      setRooms((current) => current.map((item) => (item.roomId === room.roomId ? room : item)));
    } catch (cause) {
      const conflict = cause instanceof Error &&
        ((cause as Error & { status?: number }).status === 409 || cause.message.includes("409"));
      setMemoryError(conflict ? "记忆版本已变化，请先刷新并合并后再保存。" : (cause instanceof Error ? cause.message : "共享记忆保存失败"));
    } finally {
      setMemorySaving(false);
    }
  };

  const createRoom = async () => {
    const title = newRoomTitle.trim();
    if (!title || roomCreating) return;
    setRoomCreating(true);
    setError(null);
    try {
      const room = await createV3Room({ title, unmentionedPolicy: newRoomPolicy, maxAgentHops: newRoomHops });
      setNewRoomOpen(false);
      setNewRoomTitle("");
      setRooms((current) => [...current, room]);
      await loadRoom(room.roomId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "新建房间失败");
    } finally {
      setRoomCreating(false);
    }
  };

  const chooseMention = (member: V3GroupMember) => {
    const next = insertMentionAtCursor(draft, cursorPos, member.handle);
    setDraft(next);
    setMentionOpen(false);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      const nextCursor = next.length - draft.slice(cursorPos).length;
      input.setSelectionRange(nextCursor, nextCursor);
      setCursorPos(nextCursor);
    });
  };

  const chooseCurrentMention = () => {
    if (allMentionVisible && mentionIndex === 0) {
      const next = insertMentionAtCursor(draft, cursorPos, "all");
      setDraft(next);
      setMentionOpen(false);
      return;
    }
    const member = mentionCandidates[mentionIndex - (allMentionVisible ? 1 : 0)];
    if (member) chooseMention(member);
  };

  if (!activeRoom && !loading) {
    return (
      <section className={cn("flex min-h-96 flex-col items-center justify-center gap-3 rounded-2xl border border-border/70 bg-background p-8", className)}>
        <UsersIcon className="size-8 text-muted-foreground" />
        <p className="text-muted-foreground text-sm">还没有群聊房间</p>
        <button type="button" onClick={() => setNewRoomOpen(true)} className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-2 text-primary-foreground text-sm"><PlusIcon className="size-4" />新建房间</button>
        {newRoomOpen ? <NewRoomForm title={newRoomTitle} policy={newRoomPolicy} hops={newRoomHops} busy={roomCreating} onTitle={setNewRoomTitle} onPolicy={setNewRoomPolicy} onHops={setNewRoomHops} onCancel={() => setNewRoomOpen(false)} onSubmit={() => void createRoom()} /> : null}
      </section>
    );
  }

  return (
    <section className={cn("flex min-h-[620px] min-w-0 overflow-hidden rounded-2xl border border-border/70 bg-background shadow-sm", className)}>
      <aside className="hidden w-56 shrink-0 border-border/70 border-r bg-muted/20 p-3 md:block">
        <div className="mb-3 flex items-center justify-between px-1"><span className="font-semibold text-sm">群聊房间</span><button type="button" aria-label="新建房间" title="新建房间" onClick={() => setNewRoomOpen((open) => !open)} className="rounded-md p-1.5 hover:bg-accent"><PlusIcon className="size-4" /></button></div>
        {newRoomOpen ? <NewRoomForm title={newRoomTitle} policy={newRoomPolicy} hops={newRoomHops} busy={roomCreating} onTitle={setNewRoomTitle} onPolicy={setNewRoomPolicy} onHops={setNewRoomHops} onCancel={() => setNewRoomOpen(false)} onSubmit={() => void createRoom()} compact /> : null}
        <div className="grid gap-1">{rooms.map((room) => <button key={room.roomId} type="button" onClick={() => void loadRoom(room.roomId)} className={cn("truncate rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent", room.roomId === activeRoom?.roomId && "bg-accent font-medium")}>{roomTitle(room)}</button>)}</div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="shrink-0 border-border/70 border-b px-4 py-3">
          <div className="flex items-center gap-2"><div className="min-w-0 flex-1"><h2 className="truncate font-semibold" dir="auto">{activeRoom ? roomTitle(activeRoom) : "群聊房间"}</h2><p className="text-muted-foreground text-xs">{activeRoom?.unmentionedPolicy ?? "none"} · 最多 {activeRoom?.maxAgentHops ?? 0} 跳</p></div><button type="button" onClick={() => void loadRooms()} title="刷新" aria-label="刷新" className="rounded-md p-2 hover:bg-accent"><RefreshCwIcon className="size-4" /></button><button type="button" onClick={() => setMemoryOpen((open) => !open)} className={cn("inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs", memoryOpen && "bg-accent")}><BookOpenIcon className="size-3.5" />共享记忆</button><button type="button" onClick={() => void stopRelay()} className="inline-flex items-center gap-1.5 rounded-md border border-destructive/40 px-2.5 py-1.5 text-destructive text-xs hover:bg-destructive/10"><SquareIcon className="size-3" />停止接力</button>{onClose ? <button type="button" onClick={onClose} aria-label="关闭" className="rounded-md p-2 hover:bg-accent"><XIcon className="size-4" /></button> : null}</div>
          <div className="mt-2 flex gap-2 md:hidden"><select aria-label="切换群聊房间" value={activeRoom?.roomId ?? ""} onChange={(event) => void loadRoom(event.target.value)} className="min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs">{rooms.map((room) => <option key={room.roomId} value={room.roomId}>{roomTitle(room)}</option>)}</select><button type="button" onClick={() => setNewRoomOpen((open) => !open)} aria-label="新建房间" className="rounded-md border border-border/70 px-2.5 hover:bg-accent"><PlusIcon className="size-4" /></button></div>
          {newRoomOpen ? <div className="mt-2 md:hidden"><NewRoomForm title={newRoomTitle} policy={newRoomPolicy} hops={newRoomHops} busy={roomCreating} onTitle={setNewRoomTitle} onPolicy={setNewRoomPolicy} onHops={setNewRoomHops} onCancel={() => setNewRoomOpen(false)} onSubmit={() => void createRoom()} compact /></div> : null}
          <div className="mt-3 flex gap-2 overflow-x-auto pb-0.5">{members.map((member) => <button key={member.memberId} type="button" onClick={() => onJumpToMemberThread?.(member)} className="flex shrink-0 items-center gap-1.5 rounded-full border border-border/70 bg-muted/30 px-2.5 py-1 text-left text-xs hover:bg-accent"><span className="size-2 rounded-full bg-emerald-500" /><span className="font-medium">{member.displayName}</span><span className="text-muted-foreground">@{member.handle}</span><span className="text-muted-foreground">{member.roleSnapshot}</span><span className="rounded-full bg-background px-1.5 py-0.5 text-[10px]">seq {member.lastDeliveredSeq}</span></button>)}</div>
          {activeRoom?.relayPaused ? <div className="mt-3 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-amber-900 text-xs dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-100">已达最大自动接力跳数，为防刷屏已暂停。发送一条人类消息即可自动重置并继续。</div> : null}
          {activeRoom ? <div className="mt-3"><ApprovalBannerTray sessionKey={`room:${activeRoom.roomId}`} /></div> : null}
        </header>
        {error ? <div role="alert" className="mx-4 mt-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive text-xs">{error}</div> : null}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {loading ? <p className="py-10 text-center text-muted-foreground text-sm">正在加载…</p> : messages.map((rawMessage) => { const message = rawMessage as MessageWithCompatFields; const isHuman = message.senderType === "human"; const isSystem = message.senderType === "system"; const mentioned = message.mentionedMemberIds ?? []; return <article key={`${message.seq}-${message.messageId}`} className={cn("rounded-xl border px-3 py-2.5", isHuman ? "ml-auto max-w-[82%] border-primary/20 bg-primary/5" : isSystem ? "mx-auto max-w-[90%] border-dashed bg-muted/30" : "mr-auto max-w-[88%] border-border/70 bg-card")}><div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground"><span className="font-medium text-foreground">{isHuman ? "你" : message.senderName || (isSystem ? "系统" : "Agent")}</span>{message.hopCount > 0 ? <span className="rounded-full bg-muted px-1.5 py-0.5">hop #{message.hopCount}</span> : null}{message.isNotifyOnly ? <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">仅通知</span> : null}<span className="ml-auto">{messageTime(message)}</span></div><p className="whitespace-pre-wrap break-words text-sm" dir="auto">{message.content}</p><div className="mt-2 flex flex-wrap items-center gap-1">{mentioned.map((memberId) => { const member = members.find((item) => item.memberId === memberId); return <span key={memberId} className="rounded-full bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">@{member?.handle ?? memberId}</span>; })}{message.replyToSeq !== null && message.replyToSeq !== undefined ? <button type="button" onClick={() => setReplyToSeq(message.replyToSeq ?? null)} className="inline-flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"><MessageCircleIcon className="size-3" />回复 #{message.replyToSeq}</button> : null}{!isSystem ? <button type="button" onClick={() => setReplyToSeq(message.seq)} className="ml-auto text-muted-foreground text-xs hover:text-foreground">引用回复</button> : null}</div></article>; })}
        </div>
        {memoryOpen && activeRoom ? <aside className="border-border/70 border-t bg-muted/10 p-4"><div className="mb-2 flex items-center justify-between"><div><h3 className="font-medium text-sm">共享 memory.md</h3><p className="text-muted-foreground text-xs">版本 {activeRoom.memoryVersion}</p></div><button type="button" onClick={() => setMemoryOpen(false)} aria-label="关闭共享记忆" className="rounded-md p-1 hover:bg-accent"><XIcon className="size-4" /></button></div><textarea value={memoryDraft} onChange={(event) => setMemoryDraft(event.target.value)} className="min-h-28 w-full resize-y rounded-lg border border-border/70 bg-background p-2.5 font-mono text-xs outline-none focus:ring-2 focus:ring-ring" aria-label="共享 memory.md" />{memoryError ? <p role="alert" className="mt-2 text-destructive text-xs">{memoryError}</p> : null}<div className="mt-2 flex justify-end"><button type="button" disabled={memorySaving} onClick={() => void saveMemory()} className="rounded-lg bg-primary px-3 py-1.5 text-primary-foreground text-xs disabled:opacity-50">{memorySaving ? "保存中…" : "保存记忆"}</button></div></aside> : null}
        <footer className="relative shrink-0 border-border/70 border-t p-3"><div className="relative flex items-end gap-2"><textarea ref={inputRef} value={draft} onChange={(event) => { setDraft(event.target.value); setCursorPos(event.target.selectionStart); setMentionOpen(/(?:^|\s)@[^\s@]*$/u.test(event.target.value.slice(0, event.target.selectionStart))); }} onClick={(event) => setCursorPos(event.currentTarget.selectionStart)} onKeyUp={(event) => setCursorPos(event.currentTarget.selectionStart)} onKeyDown={(event) => { if (mentionOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); setMentionIndex((current) => event.key === "ArrowDown" ? (current + 1) % mentionOptionCount : (current - 1 + mentionOptionCount) % mentionOptionCount); return; } if (mentionOpen && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); chooseCurrentMention(); return; } if (event.key === "Enter" && (event.metaKey || !event.shiftKey)) { event.preventDefault(); void sendMessage(); } }} placeholder="发送消息，输入 @ 提及成员" rows={2} className="min-h-12 flex-1 resize-none rounded-xl border border-border/70 bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-ring" aria-label="群聊消息" />{mentionOpen && (mentionCandidates.length > 0 || !mentionQuery) ? <div className="absolute bottom-full left-0 z-10 mb-2 max-h-48 w-72 overflow-y-auto rounded-xl border border-border/70 bg-popover p-1 shadow-lg">{allMentionVisible ? <button type="button" aria-selected={mentionIndex === 0} onMouseDown={(event) => event.preventDefault()} onClick={() => { const next = insertMentionAtCursor(draft, cursorPos, "all"); setDraft(next); setMentionOpen(false); }} className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent", mentionIndex === 0 && "bg-accent")}><span className="size-2 rounded-full bg-primary" /><span>所有活跃成员</span><span className="text-muted-foreground">@all</span></button> : null}{mentionCandidates.map((member, index) => { const optionIndex = index + (allMentionVisible ? 1 : 0); return <button key={member.memberId} type="button" aria-selected={mentionIndex === optionIndex} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseMention(member)} className={cn("flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent", mentionIndex === optionIndex && "bg-accent")}><span className="size-2 rounded-full bg-emerald-500" /><span>{member.displayName}</span><span className="text-muted-foreground">@{member.handle}</span></button>; })}</div> : null}<button type="button" disabled={sending || !draft.trim()} onClick={() => void sendMessage()} aria-label="发送" className="rounded-xl bg-primary p-3 text-primary-foreground disabled:opacity-40"><SendIcon className="size-4" /></button></div>{replyToSeq !== null ? <button type="button" onClick={() => setReplyToSeq(null)} className="mt-1 text-muted-foreground text-xs">回复 #{replyToSeq} · 清除</button> : null}</footer>
      </div>
    </section>
  );
}

function NewRoomForm(props: { title: string; policy: "none" | "last_speaker" | "leader"; hops: number; busy: boolean; compact?: boolean; onTitle: (value: string) => void; onPolicy: (value: "none" | "last_speaker" | "leader") => void; onHops: (value: number) => void; onCancel: () => void; onSubmit: () => void }) {
  return <div className={cn("mb-3 grid gap-2 rounded-xl border border-border/70 bg-background p-3", props.compact && "p-2")}><input autoFocus value={props.title} onChange={(event) => props.onTitle(event.target.value)} placeholder="房间标题" className="rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs outline-none focus:ring-2 focus:ring-ring" /><select value={props.policy} onChange={(event) => props.onPolicy(event.target.value as "none" | "last_speaker" | "leader")} className="rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs"><option value="none">未提及：不自动接力</option><option value="last_speaker">未提及：上一位发言者</option><option value="leader">未提及：房间 Leader</option></select><label className="flex items-center justify-between gap-2 text-xs"><span>最大接力跳数</span><input type="number" min={1} max={20} value={props.hops} onChange={(event) => props.onHops(Math.max(1, Math.min(20, Number(event.target.value) || 1)))} className="w-16 rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs" /></label><div className="flex justify-end gap-2"><button type="button" onClick={props.onCancel} className="rounded-md px-2 py-1.5 text-muted-foreground text-xs hover:bg-accent">取消</button><button type="button" disabled={props.busy || !props.title.trim()} onClick={props.onSubmit} className="rounded-md bg-primary px-2 py-1.5 text-primary-foreground text-xs disabled:opacity-50">{props.busy ? "创建中…" : "创建"}</button></div></div>;
}

/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import {
  closestCenter,
  defaultDropAnimationSideEffects,
  DndContext,
  type DragCancelEvent,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  type DropAnimation,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { rectSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ThreadId,
  type ContextMenuItem,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadGroup,
} from "@t3tools/contracts";
import { KanbanSquareIcon, MessagesSquareIcon, PlusIcon } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { readLocalApi } from "../../localApi";
import { useUiStateStore } from "../../uiStateStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { toastManager } from "../ui/toast";
import "./bloom-bot-dock.css";
import {
  BLOOM_BOT_ORDER_STORAGE_KEY,
  BotOrderSchema,
  EMPTY_BOT_ORDER,
  moveBloomBotByStep,
  normalizeBotOrder,
  orderBloomBots,
  reorderBloomBotKeys,
} from "./bloomBotOrder.logic";
import {
  cancelBotSubagent,
  fetchGatewayPreferences,
  isAutomatedBrowser,
  saveGatewayPreferences,
} from "./botChatClient";
import { CaptainCard, moodOf, PresenceBadge } from "./CaptainCard";
import { CaptainDialog } from "./CaptainDialog";
import {
  activityOf,
  type Captain,
  captainGroup,
  captainGroupId,
  type CaptainPresence,
  lookOf,
  parseCaptainGroupName,
  threadKeyOf,
  threadPresence,
  urgentPresence,
} from "./captains.logic";
import { type Mood, PixelAvatar } from "./PixelAvatar";
import { nextRun, routinesOf, useRoutines } from "./routines";
import { RoutinesDialog } from "./RoutinesDialog";
import { LOOK_COLORS } from "./sprites";
import { useCaptainActions } from "./useCaptainActions";
import { useBotOrchestratorStore, useGlobalBotOrchestrator } from "./botOrchestrator";
import { GroupRoomView } from "./GroupRoomView";
import { FloatingTaskDock, MissionKanbanBoard, type KanbanBotOption } from "./MissionBoardAndDock";
import {
  fetchV3KanbanBoard,
  listPendingApprovals,
  type V3DockTask,
  type V3GroupMember,
} from "./v3Client";

type Thread = EnvironmentThreadShell;

/** Returns true when a thread is a permanent Bloom Bot home thread. */
export function isBloomBotThread(thread: Thread): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.group?.id === captainGroupId(thread.id)
  );
}

const HUE = "--captain-hue";
const hue = (color: string) => ({ [HUE]: color }) as CSSProperties;
const TILE_ACTIVE_CLASS = "bloom-bot-active-tile";
const TILE_BASE_CLASS =
  "group/captain-row relative flex w-full min-w-0 flex-col items-center gap-1 overflow-hidden rounded-xl border border-transparent px-1 pt-2.5 pb-1.5 text-center outline-none";

const POINTER_SENSOR_OPTIONS = {
  activationConstraint: { distance: 6 },
} as const;

const DROP_ANIMATION: DropAnimation = {
  duration: 160,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  sideEffects: defaultDropAnimationSideEffects({
    styles: {
      active: {
        opacity: "0.35",
      },
    },
  }),
};

const POST_DRAG_CLICK_SUPPRESS_MS = 240;

function readTimestampMs(): number {
  return Date.now();
}

type ModalState =
  | { readonly kind: "bot"; readonly captain: Captain | null }
  | { readonly kind: "routines"; readonly captain: Captain }
  | { readonly kind: "rooms" }
  | { readonly kind: "kanban" }
  | null;

const NON_ENV_KEY_PREFIXES: ReadonlySet<string> = new Set([
  "board",
  "room",
  "bot",
  "thread",
  "subagent",
  "worker",
  "http",
  "https",
]);

function parseScopedThreadKey(
  raw: string,
): { readonly envId: string; readonly threadId: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed)) return null;
  const sep = trimmed.indexOf(":");
  if (sep <= 0 || sep >= trimmed.length - 1) return null;
  const envId = trimmed.slice(0, sep).trim();
  const threadId = trimmed.slice(sep + 1).trim();
  if (!envId || !threadId || threadId.includes(":")) return null;
  if (NON_ENV_KEY_PREFIXES.has(envId.toLowerCase())) return null;
  if (envId.includes("/") || threadId.includes("/")) return null;
  return { envId, threadId };
}

function ModalFrame(props: { readonly onClose: () => void; readonly children: ReactNode }) {
  const { onClose, children } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers global Escape key listener while modal sheet is open
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      // 尊重中文输入法组字与内部控件（如 @ 补全菜单、重命名输入框）已消费的 Escape，不穿透关闭整个弹窗。
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          event.nativeEvent.keyCode !== 229
        ) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex h-[86vh] w-full max-w-[min(94vw,86rem)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
        {children}
      </div>
    </div>,
    document.body,
  );
}

function BotTileFace(props: {
  readonly captain: Captain;
  readonly isActive: boolean;
  readonly presence: CaptainPresence;
  readonly mood: Mood;
  readonly isAnyDragging: boolean;
  readonly placeholder?: boolean | undefined;
  readonly unread?: boolean | undefined;
}) {
  const {
    captain,
    isActive,
    presence,
    mood,
    isAnyDragging,
    placeholder = false,
    unread = false,
  } = props;
  return (
    <>
      {!placeholder && (isActive || presence === "working") ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 bloom-bot-tile-glow",
            presence === "working" && "captain-glow",
          )}
        />
      ) : null}
      <span
        className={cn(
          "relative transition-transform duration-150 motion-reduce:transition-none",
          !placeholder && !isAnyDragging && "group-hover/captain-row:-translate-y-0.5",
          placeholder && "scale-[0.94] opacity-30",
        )}
      >
        <PixelAvatar look={captain.look} mood={mood} className="size-11" />
        {unread && !isActive ? (
          <span
            aria-label="有新消息"
            className="absolute -end-1 -top-1 size-2.5 rounded-full bg-destructive ring-2 ring-sidebar"
          />
        ) : null}
        <span className="absolute -end-1 bottom-0 flex">
          <PresenceBadge presence={presence} />
        </span>
      </span>
      <span
        className={cn("relative w-full truncate font-medium text-xs", placeholder && "opacity-35")}
        dir="auto"
      >
        {captain.thread.title}
      </span>
    </>
  );
}

function SortableBotTile(props: {
  readonly captain: Captain;
  readonly isActive: boolean;
  readonly presence: CaptainPresence;
  readonly mood: Mood;
  readonly canReorder: boolean;
  readonly isAnyDragging: boolean;
  readonly cardOffset: number;
  readonly hoverCard: ReactNode;
  readonly onUpdateCardOffset: (tile: HTMLElement) => void;
  readonly onClearLastDragged: () => void;
  readonly onOpen: () => void;
  readonly onContextMenu: (event: MouseEvent) => void;
  readonly onKeyboardMove: (delta: -1 | 1) => void;
  readonly unread?: boolean | undefined;
}) {
  const { captain, isActive, presence, mood, canReorder, isAnyDragging } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: captain.key,
    disabled: !canReorder,
  });

  const tileStyle: CSSProperties = {
    ...hue(LOOK_COLORS[captain.look.color]),
    transform: CSS.Translate.toString(transform),
    transition,
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    props.onClearLastDragged();
    listeners?.onPointerDown?.(event);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!canReorder || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      props.onKeyboardMove(-1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      props.onKeyboardMove(1);
    }
  };

  return (
    <div
      ref={setNodeRef}
      style={tileStyle}
      data-bloom-bot-tile={captain.key}
      data-bot-drag-placeholder={isDragging ? "true" : undefined}
      onPointerEnter={(event) => {
        if (!isAnyDragging) props.onUpdateCardOffset(event.currentTarget);
      }}
      className="relative rounded-xl"
    >
      <ThreadHoverCardTrigger
        side="right"
        sideOffset={props.cardOffset}
        disabled={isAnyDragging}
        card={props.hoverCard}
        render={
          <button
            type="button"
            draggable={false}
            aria-current={isActive ? "page" : undefined}
            aria-roledescription={canReorder ? "sortable" : undefined}
            aria-describedby={canReorder ? attributes["aria-describedby"] : undefined}
            onClick={props.onOpen}
            onContextMenu={props.onContextMenu}
            onKeyDown={handleKeyDown}
            {...(canReorder ? listeners : undefined)}
            onPointerDown={handlePointerDown}
            className={cn(
              TILE_BASE_CLASS,
              "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              canReorder &&
                "touch-none select-none [-webkit-touch-callout:none] [-webkit-user-select:none]",
              isDragging
                ? "bloom-bot-placeholder cursor-grabbing"
                : cn(
                    isAnyDragging ? "cursor-grabbing" : "cursor-pointer hover:bg-sidebar-row-hover",
                    isActive && TILE_ACTIVE_CLASS,
                  ),
            )}
          />
        }
      >
        <BotTileFace
          captain={captain}
          isActive={isActive}
          presence={presence}
          mood={mood}
          isAnyDragging={isAnyDragging}
          placeholder={isDragging}
          unread={props.unread}
        />
      </ThreadHoverCardTrigger>
    </div>
  );
}

/**
 * Self-contained Arc-style Bloom Bot Dock that sits cleanly at the top of T3 Code's native
 * sidebar without altering native thread groups, shelves, menus, or W9 Station customizations.
 */
export function BloomBotDock(props: {
  readonly threads: ReadonlyArray<Thread>;
  readonly routeThreadKey: string | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onOpen: (ref: ScopedThreadRef) => void;
  readonly onNewThread: (project: ScopedProjectRef, group: ThreadGroup) => void;
  readonly onArchive: (ref: ScopedThreadRef) => void;
}) {
  const [modal, setModal] = useState<ModalState>(null);
  const [cardOffset, setCardOffset] = useState(8);
  const [activeDragKey, setActiveDragKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [kanbanBadge, setKanbanBadge] = useState<{
    readonly approvals: number;
    readonly review: number;
  }>({ approvals: 0, review: 0 });
  const lastDraggedRef = useRef<{ readonly key: string; readonly endedAt: number } | null>(null);
  const cancellingDockIdsRef = useRef<Set<string>>(new Set());

  const [savedOrder, setSavedOrder] = useLocalStorage(
    BLOOM_BOT_ORDER_STORAGE_KEY,
    EMPTY_BOT_ORDER,
    BotOrderSchema,
  );
  const savedOrderRef = useRef(savedOrder);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest saved order readable from async gateway preference hydration
  useLayoutEffect(() => {
    savedOrderRef.current = savedOrder;
  });
  // 用户一旦手动拖拽 / 键盘移动排序，就跳过迟到的远端偏好覆盖，保留本地最新顺序。
  const orderDirtyRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates bot ordering preferences from Gateway on mount
  useEffect(() => {
    if (isAutomatedBrowser()) return;
    let disposed = false;
    void fetchGatewayPreferences().then((prefs) => {
      if (disposed || orderDirtyRef.current || !prefs?.botOrder || prefs.botOrder.length === 0)
        return;
      const remote = normalizeBotOrder(prefs.botOrder);
      if (remote.length === 0) return;
      const merged = normalizeBotOrder([...remote, ...savedOrderRef.current]);
      const same =
        merged.length === savedOrderRef.current.length &&
        merged.every((key, idx) => savedOrderRef.current[idx] === key);
      if (!same) {
        setSavedOrder(merged);
      }
    });
    return () => {
      disposed = true;
    };
  }, [setSavedOrder]);

  const actions = useCaptainActions();
  const routines = useRoutines(props.connectedEnvironmentIds);
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const localLastVisited = useUiStateStore((state) => state.threadLastVisitedAtById);
  const sensors = useSensors(useSensor(PointerSensor, POINTER_SENSOR_OPTIONS));
  useGlobalBotOrchestrator({
    threads: props.threads,
    routeThreadKey: props.routeThreadKey,
    onOpen: props.onOpen,
  });
  const unreadBotKeys = useBotOrchestratorStore((state) => state.unreadBotKeys);
  const remoteStreamingByBotKey = useBotOrchestratorStore((state) => state.remoteStreamingByBotKey);
  const subagentsByBotKey = useBotOrchestratorStore((state) => state.subagentsByBotKey);

  // 低频（30s）静默同步「待你确认」审批数 + 看板待审批 / 待验收数，给看板入口挂轻量微角标。
  // 自动化浏览器（测试环境）保持静默，不发起请求、不渲染角标。
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls Gateway kanban/approval badge counts on an interval and visibilitychange
  useEffect(() => {
    if (isAutomatedBrowser()) return;
    let disposed = false;
    let intervalId: number | null = null;
    const sync = async () => {
      try {
        const [approvals, board] = await Promise.all([
          listPendingApprovals("board:global").catch(() => []),
          fetchV3KanbanBoard().catch(() => null),
        ]);
        if (disposed) return;
        const approvalsCount = Array.isArray(approvals) ? approvals.length : 0;
        const reviewCount = board ? board.needs_review.length : 0;
        setKanbanBadge((prev) =>
          prev.approvals === approvalsCount && prev.review === reviewCount
            ? prev
            : { approvals: approvalsCount, review: reviewCount },
        );
      } catch {
        // 角标是尽力而为的提示，失败保持静默。
      }
    };
    const stopPolling = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };
    const startPolling = () => {
      if (disposed || intervalId !== null) return;
      intervalId = window.setInterval(() => {
        if (document.visibilityState !== "hidden") void sync();
      }, 30_000);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopPolling();
      } else {
        void sync();
        startPolling();
      }
    };
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      void sync();
      startPolling();
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    return () => {
      disposed = true;
      stopPolling();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, []);

  const lastVisited = (thread: Thread) =>
    resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisited[threadKeyOf(thread)]);
  const presenceOf = (thread: Thread) => threadPresence(thread, lastVisited(thread));
  const machineOf = (id: EnvironmentId) =>
    props.environments.length > 1
      ? props.environments.find((entry) => entry.environmentId === id)?.label
      : undefined;

  const unorderedCaptains: Captain[] = props.threads.filter(isBloomBotThread).map((thread) => {
    const group = thread.group!;
    const { role } = parseCaptainGroupName(group.name);
    const workers = props.threads.filter(
      (candidate) =>
        candidate.id !== thread.id &&
        candidate.archivedAt === null &&
        candidate.deletedAt === null &&
        candidate.settledOverride !== "settled" &&
        candidate.group?.id === group.id,
    );
    return {
      key: threadKeyOf(thread),
      thread,
      workers,
      role,
      look: lookOf(group),
      tile: true,
      section: null,
    };
  });

  const captains = orderBloomBots(
    unorderedCaptains,
    savedOrder,
    (captain) => captain.key,
    (captain) => captain.thread.createdAt,
  );
  const captainKeys = captains.map((captain) => captain.key);
  const canReorder = captains.length > 1;
  const activeCaptain =
    activeDragKey !== null
      ? (captains.find((captain) => captain.key === activeDragKey) ?? null)
      : null;
  const isAnyDragging = activeCaptain !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reflects active Bot drag on document root for consistent grabbing cursor and selection lock
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.toggleAttribute("data-bloom-bot-dragging", isAnyDragging);
    return () => {
      document.documentElement.removeAttribute("data-bloom-bot-dragging");
    };
  }, [isAnyDragging]);

  const captainPresence = (captain: Captain) =>
    urgentPresence([
      ...(remoteStreamingByBotKey[captain.key] === true ? (["working"] as const) : []),
      presenceOf(captain.thread),
      ...captain.workers.map(presenceOf).filter((p) => p !== "unread"),
    ]);

  const captainBots: ReadonlyArray<
    KanbanBotOption & {
      readonly memberId: string;
      readonly hostId: string;
      readonly threadId: string;
      readonly handle: string;
      readonly roleSnapshot: string;
    }
  > = (() => {
    const seen = new Set<string>();
    return captains.map((captain) => {
      const base = captain.thread.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, "");
      const shortId =
        captain.key.replace(/[^a-z0-9]/gi, "").slice(-8) || captain.thread.id.slice(-8);
      let handle = base || `bot_${shortId}`;
      if (seen.has(handle)) handle = `${handle}_${shortId}`;
      while (seen.has(handle)) handle = `${handle}_x`;
      seen.add(handle);
      return {
        memberId: captain.key,
        botId: captain.key,
        threadId: captain.thread.id,
        hostId: captain.thread.environmentId,
        displayName: captain.thread.title,
        handle,
        roleSnapshot: captain.role,
      };
    });
  })();

  const openCaptainByKey = (botKey: string) => {
    const key = botKey.trim();
    if (!key) return;
    const captain = captains.find(
      (candidate) =>
        candidate.key === key || candidate.thread.id === key || candidate.thread.title === key,
    );
    if (captain) {
      setModal(null);
      props.onOpen(scopeThreadRef(captain.thread.environmentId, captain.thread.id));
      return;
    }
    const directThread = props.threads.find(
      (candidate) => threadKeyOf(candidate) === key || candidate.id === key,
    );
    if (directThread) {
      setModal(null);
      props.onOpen(scopeThreadRef(directThread.environmentId, directThread.id));
      return;
    }
    const parsed = parseScopedThreadKey(key);
    if (!parsed) return;
    setModal(null);
    props.onOpen(scopeThreadRef(EnvironmentId.make(parsed.envId), ThreadId.make(parsed.threadId)));
  };

  const jumpToRoomMember = (member: V3GroupMember) => {
    const captain =
      captains.find(
        (candidate) =>
          candidate.thread.id === member.threadId &&
          candidate.thread.environmentId === member.hostId,
      ) ??
      captains.find(
        (candidate) => candidate.key === member.memberId || candidate.thread.id === member.threadId,
      );
    const envId = member.hostId.trim();
    const threadId = member.threadId.trim();
    if (!captain && (!envId || !threadId)) return;
    setModal(null);
    props.onOpen(
      captain
        ? scopeThreadRef(captain.thread.environmentId, captain.thread.id)
        : scopeThreadRef(EnvironmentId.make(envId), ThreadId.make(threadId)),
    );
  };

  // 任务坞：聚合运行中的子代理（orchestrator store）+ 活跃 Bot 线程 / 后台子线程；0 活跃时 FloatingTaskDock 返回 null。
  const dockTasks: V3DockTask[] = [];
  const subagentMetaByDockId = new Map<
    string,
    { readonly botKey: string; readonly subagentId: string; readonly title: string }
  >();
  {
    const titleByKey = new Map(
      captains.map((captain) => [captain.key, captain.thread.title] as const),
    );
    for (const [botKey, subagents] of Object.entries(subagentsByBotKey)) {
      const groupLabel = titleByKey.get(botKey) ?? botKey;
      for (const subagent of subagents) {
        if (subagent.status !== "starting" && subagent.status !== "running") continue;
        const dockId = `subagent:${botKey}:${subagent.subagentId}`;
        const title = subagent.title || subagent.brief || subagent.subagentId;
        subagentMetaByDockId.set(dockId, { botKey, subagentId: subagent.subagentId, title });
        dockTasks.push({
          id: dockId,
          title,
          groupLabel,
          status: "running",
          threadUrl: `bot:${botKey}`,
        });
      }
    }
    for (const captain of captains) {
      const botWorking =
        presenceOf(captain.thread) === "working" || remoteStreamingByBotKey[captain.key] === true;
      if (botWorking) {
        dockTasks.push({
          id: `bot:${captain.key}`,
          title: captain.thread.title,
          groupLabel: captain.thread.title,
          status: "running",
          threadUrl: `bot:${captain.key}`,
        });
      }
      for (const worker of captain.workers) {
        if (presenceOf(worker) !== "working") continue;
        dockTasks.push({
          id: `worker:${threadKeyOf(worker)}`,
          title: worker.title,
          groupLabel: captain.thread.title,
          status: "running",
          threadUrl: `thread:${worker.environmentId}:${worker.id}`,
        });
      }
    }
  }

  const handleOpenDockThread = (url: string) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("thread:")) {
      const rest = trimmed.slice("thread:".length);
      const sep = rest.indexOf(":");
      if (sep > 0 && sep < rest.length - 1) {
        const envId = rest.slice(0, sep).trim();
        const threadId = rest.slice(sep + 1).trim();
        if (envId && threadId) {
          setModal(null);
          props.onOpen(scopeThreadRef(EnvironmentId.make(envId), ThreadId.make(threadId)));
        }
      }
      return;
    }
    if (trimmed.startsWith("bot:")) {
      openCaptainByKey(trimmed.slice("bot:".length));
    }
  };

  const handleCancelDockTask = async (taskId: string) => {
    if (!taskId.startsWith("subagent:")) {
      toastManager.add({
        type: "info",
        title: "请在对应线程中停止该任务",
        description: "点击任务标题可直达对应线程",
      });
      return;
    }
    if (cancellingDockIdsRef.current.has(taskId)) return;
    let botKey = "";
    let subagentId = "";
    let title = "";
    const mapped = subagentMetaByDockId.get(taskId);
    if (mapped) {
      botKey = mapped.botKey;
      subagentId = mapped.subagentId;
      title = mapped.title;
    } else {
      const rest = taskId.slice("subagent:".length);
      const lastSep = rest.lastIndexOf(":");
      if (lastSep > 0 && lastSep < rest.length - 1) {
        botKey = rest.slice(0, lastSep);
        subagentId = rest.slice(lastSep + 1);
      }
    }
    if (!botKey || !subagentId) return;

    cancellingDockIdsRef.current.add(taskId);
    await (async () => {
      const res = await cancelBotSubagent(botKey, subagentId);
      if (res.ok) {
        if (res.subagent) {
          useBotOrchestratorStore.getState().mergeSubagent(botKey, res.subagent);
        }
        toastManager.add({
          type: res.cancelled ? "success" : "info",
          title: res.cancelled ? "已取消后台子代理" : "后台子代理已结束",
          description: title || subagentId,
        });
      } else {
        toastManager.add({
          type: "error",
          title: "取消后台子代理失败",
          description: "任务可能已结束或服务暂不可用",
        });
      }
    })().finally(() => {
      cancellingDockIdsRef.current.delete(taskId);
    });
  };
  const kanbanBadgeTotal = kanbanBadge.approvals + kanbanBadge.review;

  const updateCardOffset = (tile: HTMLElement) => {
    const grid = tile.closest("[data-bloom-bot-grid]") ?? tile;
    setCardOffset(grid.getBoundingClientRect().right - tile.getBoundingClientRect().right + 12);
  };

  const handleDragStart = (event: DragStartEvent) => {
    const key = String(event.active.id);
    setActiveDragKey(key);
    lastDraggedRef.current = null;
    const title = captains.find((captain) => captain.key === key)?.thread.title;
    if (title) setAnnouncement(`已拾起 Bot ${title}，拖动调整位置`);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const activeKey = String(event.active.id);
    setActiveDragKey(null);
    lastDraggedRef.current = { key: activeKey, endedAt: readTimestampMs() };
    if (event.over === null) return;
    const overKey = String(event.over.id);
    const nextOrder = reorderBloomBotKeys(captainKeys, savedOrder, activeKey, overKey);
    if (nextOrder === null) return;
    orderDirtyRef.current = true;
    setSavedOrder(nextOrder);
    if (!isAutomatedBrowser()) {
      void saveGatewayPreferences({ botOrder: nextOrder });
    }
    const title = captains.find((captain) => captain.key === activeKey)?.thread.title;
    if (title) setAnnouncement(`已更新 Bot ${title} 的排序位置`);
  };

  const handleDragCancel = (event: DragCancelEvent) => {
    const activeKey = String(event.active.id);
    setActiveDragKey(null);
    lastDraggedRef.current = { key: activeKey, endedAt: readTimestampMs() };
    const title = captains.find((captain) => captain.key === activeKey)?.thread.title;
    if (title) setAnnouncement(`已取消拖动 Bot ${title}`);
  };

  const handleTileClick = (captain: Captain) => {
    const lastDragged = lastDraggedRef.current;
    if (
      lastDragged !== null &&
      lastDragged.key === captain.key &&
      readTimestampMs() - lastDragged.endedAt < POST_DRAG_CLICK_SUPPRESS_MS
    ) {
      lastDraggedRef.current = null;
      return;
    }
    props.onOpen(scopeThreadRef(captain.thread.environmentId, captain.thread.id));
  };

  const handleKeyboardMove = (captain: Captain, delta: -1 | 1) => {
    const nextOrder = moveBloomBotByStep(captainKeys, savedOrder, captain.key, delta);
    if (nextOrder === null) return;
    orderDirtyRef.current = true;
    setSavedOrder(nextOrder);
    if (!isAutomatedBrowser()) {
      void saveGatewayPreferences({ botOrder: nextOrder });
    }
    setAnnouncement(`已将 Bot ${captain.thread.title} 向${delta < 0 ? "前" : "后"}移动一位`);
  };

  const showMenu = async <T extends string>(
    event: MouseEvent,
    items: ReadonlyArray<ContextMenuItem<T>>,
  ): Promise<T | null> => {
    event.preventDefault();
    const position = { x: event.clientX, y: event.clientY };
    const source = contextMenuSourceOf(event);
    return (await readLocalApi()?.contextMenu.show(items, position, source)) ?? null;
  };

  const openBotMenu = async (event: MouseEvent, captain: Captain) => {
    const { thread } = captain;
    const picked = await showMenu<string>(event, [
      { id: "edit", label: "编辑 Bot…" },
      { id: "routines", label: "定时任务…" },
      { id: "new-thread", label: "新建子线程" },
      { id: "retire", label: "转为普通线程", separatorBefore: true },
      { id: "archive", label: "归档 Bot", destructive: true },
    ]);
    if (picked === null) return;
    if (picked === "edit") setModal({ kind: "bot", captain });
    else if (picked === "routines") setModal({ kind: "routines", captain });
    else if (picked === "new-thread")
      props.onNewThread(
        scopeProjectRef(thread.environmentId, thread.projectId),
        captainGroup(thread.id, { ...captain, name: thread.title }),
      );
    else if (picked === "retire") void actions.retire(captain);
    else if (picked === "archive") {
      const ok = await requestConfirmDialog(`归档 Bot「${thread.title}」？`);
      if (ok) props.onArchive(scopeThreadRef(thread.environmentId, thread.id));
    }
  };

  const activeOverlayPresence = activeCaptain ? captainPresence(activeCaptain) : null;
  const activeOverlayMood =
    activeCaptain && activeOverlayPresence
      ? moodOf(activeOverlayPresence, activityOf(activeCaptain.thread), now)
      : null;
  const activeOverlaySelected = activeCaptain ? activeCaptain.key === props.routeThreadKey : false;
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return (
    <div className="mb-1.5 border-sidebar-border/60 border-b px-1 pb-2">
      <div className="mb-1 flex h-6 items-center justify-between px-1.5">
        <span className="font-medium text-sidebar-muted-foreground text-xs">Bots</span>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            aria-label="新建 Bot"
            onClick={() => setModal({ kind: "bot", captain: null })}
            className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <PlusIcon className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="多 Bot 群聊室"
            onClick={() => setModal({ kind: "rooms" })}
            className="inline-flex size-5.5 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <MessagesSquareIcon className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label={
              kanbanBadgeTotal > 0 ? `协作任务看板（${kanbanBadgeTotal} 项待处理）` : "协作任务看板"
            }
            onClick={() => setModal({ kind: "kanban" })}
            className="relative inline-flex size-5.5 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <KanbanSquareIcon className="size-3.5" />
            {kanbanBadgeTotal > 0 ? (
              <span
                data-kanban-badge="true"
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute -top-0.5 -right-0.5 flex h-3 min-w-3 items-center justify-center rounded-full px-0.5 font-semibold text-4xs text-white leading-none",
                  kanbanBadge.approvals > 0 ? "bg-destructive" : "bg-warning",
                )}
              >
                {kanbanBadgeTotal > 99 ? "99+" : kanbanBadgeTotal}
              </span>
            ) : null}
          </button>
        </div>
      </div>
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>

      {captains.length === 0 ? (
        <button
          type="button"
          onClick={() => setModal({ kind: "bot", captain: null })}
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border border-sidebar-border/80 border-dashed px-2.5 py-2 text-left text-sidebar-muted-foreground text-xs outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <PixelAvatar look={{ name: "compass", color: "indigo" }} className="size-8" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-sidebar-foreground text-xs">
              添加第一个 Bloom Bot
            </span>
            <span className="block truncate text-2xs">支持三机自由选机与定时巡检</span>
          </span>
        </button>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          autoScroll={false}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onDragCancel={handleDragCancel}
        >
          <SortableContext items={captainKeys} strategy={rectSortingStrategy}>
            <div
              data-bloom-bot-grid="true"
              data-dragging={isAnyDragging ? "true" : undefined}
              className="grid grid-cols-[repeat(auto-fill,minmax(4.25rem,1fr))] gap-1.5"
            >
              {captains.map((captain) => {
                const { thread } = captain;
                const isActive = captain.key === props.routeThreadKey;
                const presence = captainPresence(captain);
                const mood = moodOf(presence, activityOf(thread), now);
                return (
                  <SortableBotTile
                    key={captain.key}
                    captain={captain}
                    isActive={isActive}
                    presence={presence}
                    mood={mood}
                    canReorder={canReorder}
                    isAnyDragging={isAnyDragging}
                    cardOffset={cardOffset}
                    hoverCard={
                      <CaptainCard
                        captain={captain}
                        presence={presence}
                        presenceOf={presenceOf}
                        machine={machineOf(thread.environmentId)}
                        nextRun={nextRun(routinesOf(routines, thread))}
                        now={now}
                      />
                    }
                    onUpdateCardOffset={updateCardOffset}
                    onClearLastDragged={() => {
                      lastDraggedRef.current = null;
                    }}
                    onOpen={() => handleTileClick(captain)}
                    onContextMenu={(event) => void openBotMenu(event, captain)}
                    onKeyboardMove={(delta) => handleKeyboardMove(captain, delta)}
                    unread={unreadBotKeys.includes(captain.key)}
                  />
                );
              })}
            </div>
          </SortableContext>
          {typeof document !== "undefined"
            ? createPortal(
                <DragOverlay
                  className="pointer-events-none"
                  dropAnimation={prefersReducedMotion ? null : DROP_ANIMATION}
                  zIndex={200}
                >
                  {activeCaptain && activeOverlayPresence && activeOverlayMood ? (
                    <div
                      aria-hidden
                      data-bloom-bot-drag-overlay={activeCaptain.key}
                      style={hue(LOOK_COLORS[activeCaptain.look.color])}
                      className={cn(
                        TILE_BASE_CLASS,
                        "bloom-bot-overlay-card cursor-grabbing backdrop-blur-sm",
                        activeOverlaySelected && TILE_ACTIVE_CLASS,
                      )}
                    >
                      <BotTileFace
                        captain={activeCaptain}
                        isActive={activeOverlaySelected}
                        presence={activeOverlayPresence}
                        mood={activeOverlayMood}
                        isAnyDragging
                        unread={unreadBotKeys.includes(activeCaptain.key)}
                      />
                    </div>
                  ) : null}
                </DragOverlay>,
                document.body,
              )
            : null}
        </DndContext>
      )}

      {modal?.kind === "bot" ? (
        <CaptainDialog
          key={modal.captain?.key ?? "new"}
          captain={modal.captain}
          promote={null}
          section={null}
          sections={[]}
          tileCount={captains.length}
          dockOnly
          initialEnvironmentId={props.primaryEnvironmentId}
          onClose={() => setModal(null)}
          onCreated={(environmentId, threadId) => {
            props.onOpen(scopeThreadRef(environmentId, threadId));
          }}
        />
      ) : null}
      {modal?.kind === "routines" ? (
        <RoutinesDialog captain={modal.captain} onClose={() => setModal(null)} />
      ) : null}
      {modal?.kind === "rooms" ? (
        <ModalFrame onClose={() => setModal(null)}>
          <GroupRoomView
            className="h-full min-h-0 flex-1 rounded-none border-0 shadow-none"
            onClose={() => setModal(null)}
            availableBots={captainBots}
            onJumpToMemberThread={jumpToRoomMember}
          />
        </ModalFrame>
      ) : null}
      {modal?.kind === "kanban" ? (
        <ModalFrame onClose={() => setModal(null)}>
          <MissionKanbanBoard
            className="h-full min-h-0 flex-1"
            onClose={() => setModal(null)}
            availableBots={captainBots}
            onJumpToBot={openCaptainByKey}
          />
        </ModalFrame>
      ) : null}
      {modal === null ? (
        <FloatingTaskDock
          tasks={dockTasks}
          onCancel={(taskId) => {
            void handleCancelDockTask(taskId);
          }}
          onOpenThread={handleOpenDockThread}
        />
      ) : null}
    </div>
  );
}

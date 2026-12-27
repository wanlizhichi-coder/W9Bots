/**
 * Wave B / W-B6 — 幕僚长派生 Kanban 5 列看板 + 右下角 340px 浮动任务坞。
 *
 * 严格按冻结契约从 `./v3Client` 与 `./ApprovalBannerCard` 导入，仅依赖：
 *   - react（React 19）
 *   - lucide-react
 *   - ~/lib/utils 的 `cn`
 *
 * 导出的公开 API：
 *   - `MissionKanbanBoard`：自动拉取 + 轮询 `fetchV3KanbanBoard()` 的 5 列看板（含右侧任务详情抽屉）。
 *   - `FloatingTaskDock`：按 `groupLabel` 分组折叠的轻量任务坞，默认折叠精简态。
 *   - `summarizeKanbanCounts` / `groupDockTasksByLabel` / `taskPriorityLabel`：纯函数，供复用与测试。
 *
 * 说明：看板快捷操作的 operator 身份（claim / review / unfreeze）当前以本地常量
 * `OPERATOR_ID` / `OPERATOR_ROLE` 占位，见下方常量定义注释。
 */

import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleStopIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Trash2Icon,
  Undo2Icon,
  UserPlusIcon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { ApprovalBannerTray } from "./ApprovalBannerCard";
import {
  claimV3Task,
  createV3Task,
  deleteV3Task,
  fetchV3KanbanBoard,
  getNextDockAutoDismissAtMs,
  reviewV3Task,
  shouldAutoDismissDockTask,
  submitV3Task,
  transitionV3Task,
  unfreezeV3Task,
  updateV3Task,
  requestV3Approval,
  type V3DockTask,
  type V3KanbanBoard,
  type V3TaskItem,
} from "./v3Client";

/**
 * 看板快捷操作的 operator 身份占位。
 *
 * `claimV3Task(taskId, workerId)` 需要 workerId；`reviewV3Task` 需要 reviewerId/reviewerRole；
 * `unfreezeV3Task` 需要 humanActor（role 必须是网关 HUMAN_ROLES 之一）。本切片未从外部注入
 * 身份（冻结 Props 契约不含身份字段），故以 `operator-ui` 作为 UI 主体占位；集成时请替换为
 * 当前 operator 会话身份。
 */

type V3PrCheck = V3TaskItem["prChecks"][number];
type KanbanColumnKey = "building" | "validating" | "needs_review" | "ready" | "archive";

interface KanbanColumnDef {
  readonly key: KanbanColumnKey;
  readonly label: string;
}

/** 冻结的 5 列泳道（顺序即渲染顺序）。 */
const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  { key: "building", label: "执行中" },
  { key: "validating", label: "验证中" },
  { key: "needs_review", label: "待审批 / 阻塞" },
  { key: "ready", label: "可合并" },
  { key: "archive", label: "已归档" },
];

const EMPTY_TASKS: readonly V3TaskItem[] = [];

const TASK_STATUS_LABELS: Readonly<Record<string, string>> = {
  planned: "计划中",
  prepared: "已准备",
  assigned: "已指派",
  in_progress: "进行中",
  submitted: "待验收",
  completed: "已完成",
  revision: "需修改",
  blocked: "已阻塞",
  cancelled: "已取消",
};

const DECISION_STATUS_LABELS: Readonly<Record<string, string>> = {
  open: "开放",
  blocked: "阻塞",
  frozen: "冻结",
  paused: "暂停",
  spec_conflict: "规格冲突",
};

const PRIORITY_OPTIONS: ReadonlyArray<{ readonly value: number; readonly label: "高" | "中" | "低" }> = [
  { value: 10, label: "高" },
  { value: 50, label: "中" },
  { value: 90, label: "低" },
];

type TransitionTone = "default" | "success" | "warning" | "danger";

interface TaskTransitionOption {
  readonly status: string;
  readonly label: string;
  readonly tone: TransitionTone;
}

/** 与网关 `TASK_TRANSITIONS` 对齐的可选下一状态（顺序即按钮顺序）。 */
const TASK_NEXT_TRANSITIONS: Readonly<Record<string, readonly TaskTransitionOption[]>> = {
  planned: [
    { status: "prepared", label: "标记就绪", tone: "default" },
    { status: "assigned", label: "已指派", tone: "default" },
    { status: "in_progress", label: "开始执行", tone: "success" },
    { status: "submitted", label: "提交验收", tone: "success" },
    { status: "cancelled", label: "取消任务", tone: "danger" },
  ],
  prepared: [
    { status: "assigned", label: "已指派", tone: "default" },
    { status: "cancelled", label: "取消任务", tone: "danger" },
  ],
  assigned: [
    { status: "in_progress", label: "开始执行", tone: "success" },
    { status: "submitted", label: "提交验收", tone: "success" },
    { status: "cancelled", label: "取消任务", tone: "danger" },
  ],
  in_progress: [
    { status: "submitted", label: "提交验收", tone: "success" },
    { status: "blocked", label: "标记阻塞", tone: "warning" },
    { status: "cancelled", label: "取消任务", tone: "danger" },
  ],
  submitted: [
    { status: "completed", label: "通过验收", tone: "success" },
    { status: "revision", label: "退回修改", tone: "warning" },
    { status: "blocked", label: "标记阻塞", tone: "warning" },
    { status: "cancelled", label: "取消任务", tone: "danger" },
  ],
  completed: [],
  revision: [
    { status: "in_progress", label: "重新开始", tone: "success" },
    { status: "submitted", label: "提交验收", tone: "success" },
    { status: "cancelled", label: "归档取消", tone: "danger" },
  ],
  blocked: [],
  cancelled: [],
};

const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "cancelled",
  "blocked",
]);

function isTerminalTaskStatus(status: string): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

const NON_THREAD_ORIGIN_PREFIXES: ReadonlySet<string> = new Set([
  "board",
  "room",
  "bot",
  "subagent",
  "worker",
  "http",
  "https",
]);

function extractOriginThreadKey(originId: string | null | undefined): string | null {
  const raw = typeof originId === "string" ? originId.trim() : "";
  if (!raw || /\s/u.test(raw)) return null;
  const candidate = raw.startsWith("thread:") ? raw.slice("thread:".length).trim() : raw;
  const sep = candidate.indexOf(":");
  if (sep <= 0 || sep >= candidate.length - 1) return null;
  const envId = candidate.slice(0, sep).trim();
  const threadId = candidate.slice(sep + 1).trim();
  if (!envId || !threadId || threadId.includes(":")) return null;
  if (NON_THREAD_ORIGIN_PREFIXES.has(envId.toLowerCase())) return null;
  if (envId.includes("/") || threadId.includes("/")) return null;
  return `${envId}:${threadId}`;
}

/** 看板可选的 Bot 选项（由宿主 Dock 注入）。 */
export interface KanbanBotOption {
  readonly botId: string;
  readonly displayName: string;
  readonly handle?: string | undefined;
  readonly threadId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly roleSnapshot?: string | undefined;
}

function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABELS[status] ?? status;
}

function decisionStatusLabel(status: string): string {
  return DECISION_STATUS_LABELS[status] ?? status;
}

function isBlockingDecision(status: string): boolean {
  return status === "frozen" || status === "blocked";
}

/** 把数值优先级映射为直观的「高 / 中 / 低」（高=10 / 中=50 / 低=90）。 */
export function taskPriorityLabel(priority: number): "高" | "中" | "低" {
  if (!Number.isFinite(priority) || priority <= 0) return "中";
  if (priority <= 25) return "高";
  if (priority <= 65) return "中";
  return "低";
}

function nearestPriorityOption(priority: number): number {
  if (!Number.isFinite(priority) || priority <= 0) return 50;
  if (priority <= 25) return 10;
  if (priority <= 65) return 50;
  return 90;
}

function effectiveAssignee(task: V3TaskItem): string {
  return (task.assignee || task.assigneeBotId || "").trim();
}

/** 认领人展示名：`operator-ui` → 「我」，其余 botKey 经 availableBots 映射为昵称。 */
export function formatAssigneeLabel(
  assignee: string | null | undefined,
  botNameById?: ReadonlyMap<string, string>,
): string {
  const key = typeof assignee === "string" ? assignee.trim() : "";
  if (!key) return "未认领";
  if (key === "operator-ui") return "我";
  return botNameById?.get(key) ?? key;
}

/** 对齐网关 `prProgressLevel`：值越小越阻塞（most-behind）。 */
function prLevel(pr: V3PrCheck): number {
  if (pr.ci === "failing") return 0;
  if (pr.ci === "pending") return 1;
  if (pr.review === "changes_requested") return 2;
  if (pr.review === "approved" && pr.ci === "passing") return 4;
  return 3;
}

function prDotClass(level: number): string {
  switch (level) {
    case 0:
      return "bg-red-500";
    case 1:
      return "bg-amber-400";
    case 2:
      return "bg-orange-500";
    case 4:
      return "bg-emerald-500";
    default:
      return "bg-muted-foreground/40";
  }
}

function prWorstLabel(level: number): string {
  switch (level) {
    case 0:
      return "CI 失败";
    case 1:
      return "CI 待定";
    case 2:
      return "需修改";
    case 4:
      return "可合并";
    default:
      return "待评审";
  }
}

function dockIsRunning(task: V3DockTask): boolean {
  return task.status === "pending" || task.status === "running";
}

function dockIsFailed(task: V3DockTask): boolean {
  return task.status === "error";
}

function dockProgress(task: V3DockTask): number | null {
  if (typeof task.progress !== "number" || !Number.isFinite(task.progress)) return null;
  return Math.min(1, Math.max(0, task.progress));
}

// ============================================================================
// 纯函数（供复用与测试）
// ============================================================================

export interface KanbanCountSummary {
  readonly building: number;
  readonly validating: number;
  readonly needsReview: number;
  readonly ready: number;
  readonly archive: number;
  readonly total: number;
}

/** 统计 5 列任务数量（含总数），供看板头部与列头复用。 */
export function summarizeKanbanCounts(board: V3KanbanBoard): KanbanCountSummary {
  const building = board.building.length;
  const validating = board.validating.length;
  const needsReview = board.needs_review.length;
  const ready = board.ready.length;
  const archive = board.archive.length;
  return {
    building,
    validating,
    needsReview,
    ready,
    archive,
    total: building + validating + needsReview + ready + archive,
  };
}

/** 按 `groupLabel` 分组（保持首次出现顺序）。 */
export function groupDockTasksByLabel(tasks: readonly V3DockTask[]): Map<string, V3DockTask[]> {
  const groups = new Map<string, V3DockTask[]>();
  for (const task of tasks) {
    const label = task.groupLabel || "未分组";
    const bucket = groups.get(label);
    if (bucket) bucket.push(task);
    else groups.set(label, [task]);
  }
  return groups;
}

// ============================================================================
// 看板内部展示组件
// ============================================================================

function PrBadges(props: { readonly prs: readonly V3PrCheck[] }) {
  const { prs } = props;
  if (prs.length === 0) return null;

  let worstLevel = 3;
  for (const pr of prs) {
    const level = prLevel(pr);
    if (level < worstLevel) worstLevel = level;
  }
  const blocking = worstLevel < 4;

  return (
    <div className="flex items-center gap-1">
      <GitBranchIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="flex items-center gap-0.5">
        {prs.map((pr, index) => (
          <span
            key={`${index}-${pr.prId}`}
            title={`${pr.prId || "PR"} · CI ${pr.ci || "?"} · ${pr.review || "?"}`}
            className={cn("size-1.5 rounded-full", prDotClass(prLevel(pr)))}
          />
        ))}
      </span>
      {blocking ? (
        <span
          className={cn(
            "text-[10px] font-medium",
            worstLevel <= 1 ? "text-red-500" : "text-orange-500",
          )}
        >
          {prWorstLabel(worstLevel)}
        </span>
      ) : null}
    </div>
  );
}

function StatusBadge(props: { readonly status: string }) {
  return (
    <span className="inline-flex items-center rounded-full border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
      {taskStatusLabel(props.status)}
    </span>
  );
}

function PriorityBadge(props: { readonly priority: number }) {
  const label = taskPriorityLabel(props.priority);
  return (
    <span
      title={`优先级：${label}`}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
        label === "高"
          ? "border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400"
          : label === "中"
            ? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
            : "border-border/60 bg-muted/60 text-muted-foreground",
      )}
    >
      {label}
    </span>
  );
}

function DecisionBadge(props: { readonly decisionStatus: string }) {
  const { decisionStatus } = props;
  if (!decisionStatus || decisionStatus === "open" || decisionStatus === "none") return null;
  const blocking = isBlockingDecision(decisionStatus);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold",
        blocking
          ? "border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-400"
          : "border border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      )}
    >
      {blocking ? <CircleAlertIcon className="size-2.5" /> : null}
      {decisionStatusLabel(decisionStatus)}
    </span>
  );
}

function QuickAction(props: {
  readonly label: string;
  readonly tone: "default" | "success" | "warning" | "danger";
  readonly disabled?: boolean | undefined;
  readonly busy?: boolean | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  const { label, tone, disabled, busy, onClick, children } = props;
  return (
    <button
      type="button"
      disabled={disabled ?? false}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        tone === "success" &&
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400",
        tone === "warning" &&
          "border-amber-500/40 bg-amber-500/10 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400",
        tone === "danger" &&
          "border-red-500/40 bg-red-500/10 text-red-600 hover:bg-red-500/15 dark:text-red-400",
        tone === "default" &&
          "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {busy ? <LoaderCircleIcon className="size-3 animate-spin" /> : children}
      <span>{label}</span>
    </button>
  );
}

function TaskCard(props: {
  readonly task: V3TaskItem;
  readonly busy: boolean;
  readonly claimable: boolean;
  readonly selected: boolean;
  readonly assigneeLabel: string;
  readonly rejecting: boolean;
  readonly rejectReason: string;
  readonly onSelect?: ((task: V3TaskItem) => void) | undefined;
  readonly onApprove: (task: V3TaskItem) => void;
  readonly onReject: (task: V3TaskItem) => void;
  readonly onRejectReasonChange: (value: string) => void;
  readonly onRejectSubmit: (task: V3TaskItem) => void;
  readonly onRejectCancel: () => void;
  readonly onUnfreeze: (task: V3TaskItem) => void;
  readonly onClaim: (task: V3TaskItem) => void;
}) {
  const { task, busy, claimable, onSelect, selected, assigneeLabel, rejecting, rejectReason } = props;
  const isSubmitted = task.status === "submitted";
  const isFrozen = task.decisionStatus === "frozen" || task.decisionStatus === "blocked";
  const showClaim = claimable && !effectiveAssignee(task);

  return (
    <article
      data-task-card={task.taskId}
      {...(onSelect ? { onClick: () => onSelect(task) } : {})}
      className={cn(
        "rounded-lg border border-border/60 bg-card p-2.5 text-left transition-colors",
        onSelect ? "cursor-pointer hover:border-border" : undefined,
        selected && "border-primary/50 ring-1 ring-primary/40",
      )}
    >
      <div className="flex items-start gap-1.5">
        <h4 className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" dir="auto" title={task.title}>
          {task.title}
        </h4>
        <PriorityBadge priority={task.priority} />
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <StatusBadge status={task.status} />
        <DecisionBadge decisionStatus={task.decisionStatus} />
        <span className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground">
          <UserRoundIcon className="size-2.5" />
          {assigneeLabel}
        </span>
      </div>

      <div className="mt-1.5">
        <PrBadges prs={task.prChecks} />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1">
        {isSubmitted ? (
          <>
            <QuickAction
              label="通过验收"
              tone="success"
              disabled={busy}
              busy={busy && !rejecting}
              onClick={() => props.onApprove(task)}
            >
              <CheckIcon className="size-3" />
            </QuickAction>
            <QuickAction
              label="退回修改"
              tone="default"
              disabled={busy}
              onClick={() => props.onReject(task)}
            >
              <Undo2Icon className="size-3" />
            </QuickAction>
          </>
        ) : null}
        {isFrozen ? (
          <QuickAction
            label={
              task.allowedApprovalId
                ? "确认解冻"
                : task.pendingApprovalId
                  ? "等待上方审批"
                  : "申请解冻"
            }
            tone={task.allowedApprovalId ? "success" : "warning"}
            disabled={busy || Boolean(task.pendingApprovalId && !task.allowedApprovalId)}
            busy={busy && !rejecting}
            onClick={() => props.onUnfreeze(task)}
          >
            {task.pendingApprovalId && !task.allowedApprovalId ? (
              <CircleAlertIcon className="size-3" />
            ) : (
              <PlayIcon className="size-3" />
            )}
          </QuickAction>
        ) : null}
        {showClaim ? (
          <QuickAction
            label="认领"
            tone="default"
            disabled={busy}
            busy={busy && !rejecting}
            onClick={() => props.onClaim(task)}
          >
            <UserPlusIcon className="size-3" />
          </QuickAction>
        ) : null}
      </div>

      {rejecting ? (
        <div
          className="mt-2 flex items-center gap-1"
          onClick={(event) => event.stopPropagation()}
        >
          <input
            type="text"
            autoFocus
            value={rejectReason}
            onChange={(event) => props.onRejectReasonChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                props.onRejectSubmit(task);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                event.nativeEvent.stopImmediatePropagation();
                props.onRejectCancel();
              }
            }}
            placeholder="退回原因（可选）"
            aria-label="退回原因"
            disabled={busy}
            className="h-6 min-w-0 flex-1 rounded-md border border-border/70 bg-background px-1.5 text-[11px] text-foreground outline-none focus:ring-2 focus:ring-ring"
          />
          <button
            type="button"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              props.onRejectSubmit(task);
            }}
            className="h-6 cursor-pointer rounded-md bg-destructive px-2 text-[11px] font-medium text-destructive-foreground disabled:opacity-50"
          >
            确认退回
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              props.onRejectCancel();
            }}
            className="h-6 cursor-pointer rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent"
          >
            取消
          </button>
        </div>
      ) : null}
    </article>
  );
}

function TransitionButton(props: {
  readonly option: TaskTransitionOption;
  readonly busy: boolean;
  readonly onClick: () => void;
}) {
  const { option, busy, onClick } = props;
  return (
    <button
      type="button"
      disabled={busy}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        option.tone === "success" &&
          "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400",
        option.tone === "warning" &&
          "border-amber-500/40 bg-amber-500/10 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400",
        option.tone === "danger" &&
          "border-red-500/40 bg-red-500/10 text-red-600 hover:bg-red-500/15 dark:text-red-400",
        option.tone === "default" &&
          "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {option.status === "completed" ? (
        <CheckIcon className="size-3" />
      ) : option.status === "cancelled" ? (
        <XIcon className="size-3" />
      ) : (
        <PlayIcon className="size-3" />
      )}
      <span>{option.label}</span>
    </button>
  );
}

// ============================================================================
// MissionKanbanBoard
// ============================================================================

export function MissionKanbanBoard(props: {
  readonly operatorId?: string | undefined;
  readonly operatorRole?: "operator" | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onSelectTask?: ((task: V3TaskItem) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly className?: string | undefined;
  readonly availableBots?: ReadonlyArray<KanbanBotOption> | undefined;
  readonly onJumpToBot?: ((botKey: string) => void) | undefined;
}) {
  const {
    operatorId = "operator-ui",
    operatorRole = "operator",
    onClose,
    onSelectTask,
    pollIntervalMs,
    className,
    availableBots,
    onJumpToBot,
  } = props;

  const [board, setBoard] = useState<V3KanbanBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [createOpen, setCreateOpen] = useState(false);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskDescription, setNewTaskDescription] = useState("");
  const [newTaskAssignee, setNewTaskAssignee] = useState("");
  const [newTaskPriority, setNewTaskPriority] = useState(50);
  const [creatingTask, setCreatingTask] = useState(false);
  const [rejectingTaskId, setRejectingTaskId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [drawerBusy, setDrawerBusy] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [confirmDeleteSelected, setConfirmDeleteSelected] = useState(false);
  const [editTitle, setEditTitle] = useState("");
  const [editSpec, setEditSpec] = useState("");
  const [editAssignee, setEditAssignee] = useState("");
  const [editPriority, setEditPriority] = useState(50);
  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);

  const botOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: KanbanBotOption[] = [];
    for (const bot of availableBots ?? []) {
      const botId = bot.botId.trim();
      if (!botId || seen.has(botId)) continue;
      seen.add(botId);
      list.push({ ...bot, botId, displayName: bot.displayName.trim() || botId });
    }
    return list;
  }, [availableBots]);
  const botNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of botOptions) map.set(bot.botId, bot.displayName);
    return map;
  }, [botOptions]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (kind: "initial" | "refresh" | "poll") => {
    const gen = ++loadGenRef.current;
    if (kind === "initial") setLoading(true);
    if (kind === "refresh") setRefreshing(true);
    try {
      const next = await fetchV3KanbanBoard();
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      setBoard(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!mountedRef.current || gen !== loadGenRef.current) return;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const intervalMs = Math.max(1000, pollIntervalMs ?? 15_000);
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let loadedOnce = false;

    const stopPolling = () => {
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startPolling = () => {
      if (intervalId !== null) return;
      intervalId = setInterval(() => {
        if (typeof document === "undefined" || document.visibilityState !== "hidden") {
          void load("poll");
        }
      }, intervalMs);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        stopPolling();
      } else {
        void load(loadedOnce ? "poll" : "initial");
        loadedOnce = true;
        startPolling();
      }
    };

    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      loadedOnce = true;
      void load("initial");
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
  }, [load, pollIntervalMs]);

  const withBusy = useCallback(
    async (taskId: string, action: () => Promise<unknown>) => {
      setBusyTaskIds((prev) => new Set(prev).add(taskId));
      setActionError(null);
      try {
        await action();
        await load("poll");
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyTaskIds((prev) => {
          const next = new Set(prev);
          next.delete(taskId);
          return next;
        });
      }
    },
    [load],
  );

  const handleApprove = useCallback(
    (task: V3TaskItem) => {
      void withBusy(task.taskId, () =>
        reviewV3Task(task.taskId, {
          reviewerId: operatorId,
          reviewerRole: operatorRole,
          submissionId: task.submissionId ?? "",
          approve: true,
        }),
      );
    },
    [operatorId, operatorRole, withBusy],
  );

  const openReject = useCallback((task: V3TaskItem) => {
    setRejectingTaskId(task.taskId);
    setRejectReason("");
  }, []);

  const cancelReject = useCallback(() => {
    setRejectingTaskId(null);
    setRejectReason("");
  }, []);

  const submitReject = useCallback(
    (task: V3TaskItem) => {
      const reason = rejectReason.trim() || "operator rejected for rework";
      setRejectingTaskId(null);
      setRejectReason("");
      void withBusy(task.taskId, () =>
        reviewV3Task(task.taskId, {
          reviewerId: operatorId,
          reviewerRole: operatorRole,
          submissionId: task.submissionId ?? "",
          approve: false,
          reason,
        }),
      );
    },
    [operatorId, operatorRole, rejectReason, withBusy],
  );

  // Frozen task three-state real approval flow:
  //   1. 申请解冻  → POST /api/v3/approvals (kind: "task.unfreeze", sourceSessionKey: "board:global")
  //   2. 等待上方审批 → board shows pendingApprovalId; ApprovalBannerTray("board:global") lets a human decide it
  //   3. 确认解冻  → POST /api/v3/tasks/:taskId/unfreeze with task.allowedApprovalId
  // `withBusy` refreshes the board (and thus pendingApprovalId / allowedApprovalId) as soon as
  // each request resolves; approvals themselves stream live through ApprovalBannerTray.
  const handleUnfreeze = useCallback(
    (task: V3TaskItem) => {
      if (!task.allowedApprovalId && task.pendingApprovalId) return;
      void withBusy(task.taskId, async () => {
        if (task.allowedApprovalId) {
          await unfreezeV3Task(task.taskId, {
            humanActor: { id: operatorId, role: operatorRole },
            approvalId: task.allowedApprovalId,
          });
          return;
        }
        await requestV3Approval({
          kind: "task.unfreeze",
          botKey: task.assignee?.trim() || "board",
          sourceSessionKey: "board:global",
          actionType: "task.unfreeze",
          targetId: task.taskId,
          taskId: task.taskId,
          summary:
            task.decisionStatus === "blocked"
              ? "该任务当前处于阻塞状态，需要人工确认后解冻继续执行。"
              : "该任务因连续停滞被冻结，需要人工确认后解冻继续执行。",
          riskLevel: "high",
          actionPayload: { taskId: task.taskId },
          presentation: { title: `解冻任务「${task.title}」` },
        });
      });
    },
    [operatorId, operatorRole, withBusy],
  );

  const handleClaim = useCallback(
    (task: V3TaskItem) => {
      void withBusy(task.taskId, () => claimV3Task(task.taskId, operatorId));
    },
    [operatorId, withBusy],
  );

  const handleCreateTask = useCallback(async () => {
    const title = newTaskTitle.trim();
    if (!title || creatingTask) return;
    setCreatingTask(true);
    setActionError(null);
    try {
      const description = newTaskDescription.trim();
      await createV3Task({
        title,
        ...(description ? { description } : {}),
        ...(newTaskAssignee ? { assigneeBotId: newTaskAssignee } : {}),
        priority: newTaskPriority,
      });
      if (!mountedRef.current) return;
      setNewTaskTitle("");
      setNewTaskDescription("");
      setNewTaskAssignee("");
      setNewTaskPriority(50);
      setCreateOpen(false);
      await load("refresh");
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setCreatingTask(false);
    }
  }, [creatingTask, load, newTaskAssignee, newTaskDescription, newTaskPriority, newTaskTitle]);

  const counts = useMemo(() => (board ? summarizeKanbanCounts(board) : null), [board]);

  const selectedTask = useMemo(() => {
    if (!selectedTaskId || !board) return null;
    for (const column of KANBAN_COLUMNS) {
      const found = (board[column.key] ?? EMPTY_TASKS).find((task) => task.taskId === selectedTaskId);
      if (found) return found;
    }
    return null;
  }, [board, selectedTaskId]);

  const selectedTaskRowVersion = selectedTask?.rowVersion;
  const selectedTaskUpdatedAtMs = selectedTask?.updatedAtMs;
  useEffect(() => {
    if (!selectedTaskId) {
      setDrawerError(null);
      setConfirmDeleteSelected(false);
      return;
    }
    const task = board
      ? KANBAN_COLUMNS.flatMap((column) => board[column.key] ?? EMPTY_TASKS).find(
          (item) => item.taskId === selectedTaskId,
        )
      : undefined;
    if (!task) return;
    setEditTitle(task.title);
    setEditSpec(task.spec ?? "");
    setEditAssignee(effectiveAssignee(task));
    setEditPriority(nearestPriorityOption(task.priority));
    setDrawerError(null);
    setConfirmDeleteSelected(false);
    // Only re-sync the editable draft when switching task or when the server row actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTaskId, selectedTaskRowVersion, selectedTaskUpdatedAtMs]);

  const handleSelectTask = useCallback(
    (task: V3TaskItem) => {
      setSelectedTaskId(task.taskId);
      onSelectTask?.(task);
    },
    [onSelectTask],
  );

  const runDrawerAction = useCallback(
    async (taskId: string, action: () => Promise<unknown>) => {
      setDrawerBusy(true);
      setDrawerError(null);
      try {
        await action();
        await load("poll");
      } catch (err) {
        setDrawerError(err instanceof Error ? err.message : String(err));
      } finally {
        if (mountedRef.current) setDrawerBusy(false);
      }
    },
    [load],
  );

  const saveTaskEdits = useCallback(() => {
    if (!selectedTask || drawerBusy || isTerminalTaskStatus(selectedTask.status)) return;
    const title = editTitle.trim();
    if (!title) {
      setDrawerError("任务标题不能为空");
      return;
    }
    const assignee = editAssignee.trim() || null;
    void runDrawerAction(selectedTask.taskId, () =>
      updateV3Task(selectedTask.taskId, {
        title,
        spec: editSpec,
        assignee,
        priority: editPriority,
      }),
    );
  }, [drawerBusy, editAssignee, editPriority, editSpec, editTitle, runDrawerAction, selectedTask]);

  const runTransition = useCallback(
    (toStatus: string) => {
      if (!selectedTask || drawerBusy || isTerminalTaskStatus(selectedTask.status)) return;
      if (toStatus === "submitted") {
        const summary =
          editSpec.trim() || selectedTask.spec.trim() || selectedTask.title || "提交验收";
        void runDrawerAction(selectedTask.taskId, () =>
          submitV3Task(selectedTask.taskId, {
            workerId: operatorId,
            summary,
          }),
        );
        return;
      }
      void runDrawerAction(selectedTask.taskId, () =>
        transitionV3Task(selectedTask.taskId, { toStatus, actor: operatorId }),
      );
    },
    [drawerBusy, editSpec, operatorId, runDrawerAction, selectedTask],
  );

  const removeSelectedTask = useCallback(async () => {
    if (!selectedTask || drawerBusy || isTerminalTaskStatus(selectedTask.status)) return;
    const taskId = selectedTask.taskId;
    setDrawerBusy(true);
    setDrawerError(null);
    try {
      await deleteV3Task(taskId);
      if (!mountedRef.current) return;
      setSelectedTaskId(null);
      setConfirmDeleteSelected(false);
      await load("poll");
    } catch (err) {
      if (mountedRef.current) setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setDrawerBusy(false);
    }
  }, [drawerBusy, load, selectedTask]);

  const handleJumpToApprovalSource = useCallback(
    (sourceSessionKey: string) => {
      if (!onJumpToBot) return;
      const trimmed = sourceSessionKey.trim();
      if (!trimmed || trimmed === "board:global" || trimmed.startsWith("board:")) return;
      if (trimmed.startsWith("bot:")) {
        onJumpToBot(trimmed.slice("bot:".length));
        return;
      }
      if (trimmed.startsWith("thread:")) {
        onJumpToBot(trimmed.slice("thread:".length));
        return;
      }
      onJumpToBot(trimmed);
    },
    [onJumpToBot],
  );

  const filteredCount = useMemo(() => {
    if (!board) return 0;
    if (!assigneeFilter) return summarizeKanbanCounts(board).total;
    let total = 0;
    for (const column of KANBAN_COLUMNS) {
      for (const task of board[column.key] ?? EMPTY_TASKS) {
        if (effectiveAssignee(task) === assigneeFilter) total += 1;
      }
    }
    return total;
  }, [assigneeFilter, board]);

  const editDirty =
    selectedTask !== null &&
    (editTitle.trim() !== selectedTask.title ||
      editSpec !== (selectedTask.spec ?? "") ||
      (editAssignee.trim() || null) !== (effectiveAssignee(selectedTask) || null) ||
      editPriority !== nearestPriorityOption(selectedTask.priority));

  const selectedIsTerminal = selectedTask !== null && isTerminalTaskStatus(selectedTask.status);
  const selectedTransitions =
    selectedTask && !selectedIsTerminal ? (TASK_NEXT_TRANSITIONS[selectedTask.status] ?? []) : [];
  const selectedAssignee = selectedTask ? effectiveAssignee(selectedTask) : "";
  const selectedAssigneeLabel = formatAssigneeLabel(selectedAssignee, botNameById);
  const selectedOriginThreadKey = selectedTask ? extractOriginThreadKey(selectedTask.originId) : null;
  const canJumpToAssignee = Boolean(
    selectedAssignee && onJumpToBot && (selectedAssignee !== "operator-ui" || botNameById.has(selectedAssignee)),
  );

  return (
    <div className={cn("flex h-full min-h-0 flex-col", className)}>
      <header className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <h2 className="text-sm font-semibold text-foreground">幕僚长看板</h2>
        {counts ? (
          <span className="text-xs text-muted-foreground">
            {assigneeFilter ? `${filteredCount} / ${counts.total} 项任务` : `${counts.total} 项任务`}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCreateOpen((open) => !open)}
            className={cn(
              "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs font-medium transition-colors",
              createOpen
                ? "border-primary/40 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-foreground hover:bg-accent",
            )}
          >
            <PlusIcon className="size-3.5" />
            <span>新建任务</span>
          </button>
          <button
            type="button"
            title="刷新"
            aria-label="刷新"
            disabled={refreshing}
            onClick={() => void load("refresh")}
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCwIcon className={cn("size-3.5", refreshing && "animate-spin")} />
          </button>
          {onClose ? (
            <button
              type="button"
              title="关闭"
              aria-label="关闭"
              onClick={onClose}
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>
      </header>

      {botOptions.length > 0 ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border/50 px-3 py-1.5">
          <span className="mr-0.5 text-[11px] text-muted-foreground">按 Bot 筛选</span>
          <button
            type="button"
            aria-pressed={assigneeFilter === null}
            onClick={() => setAssigneeFilter(null)}
            className={cn(
              "inline-flex h-5 cursor-pointer items-center rounded-full border px-2 text-[11px] transition-colors",
              assigneeFilter === null
                ? "border-primary/50 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            全部
          </button>
          {botOptions.map((bot) => (
            <button
              key={bot.botId}
              type="button"
              aria-pressed={assigneeFilter === bot.botId}
              onClick={() =>
                setAssigneeFilter((current) => (current === bot.botId ? null : bot.botId))
              }
              className={cn(
                "inline-flex h-5 cursor-pointer items-center rounded-full border px-2 text-[11px] transition-colors",
                assigneeFilter === bot.botId
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {bot.displayName}
            </button>
          ))}
        </div>
      ) : null}

      {createOpen ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreateTask();
          }}
          className="mx-3 mt-2 flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/25 p-2.5"
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              autoFocus
              value={newTaskTitle}
              onChange={(event) => setNewTaskTitle(event.target.value)}
              placeholder="输入任务标题（必填）"
              aria-label="新任务标题"
              disabled={creatingTask}
              className="h-7 min-w-0 flex-1 rounded-md border border-border/70 bg-background px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
            />
            <button
              type="submit"
              disabled={creatingTask || !newTaskTitle.trim()}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {creatingTask ? <LoaderCircleIcon className="size-3 animate-spin" /> : null}
              <span>{creatingTask ? "创建中…" : "创建"}</span>
            </button>
            <button
              type="button"
              disabled={creatingTask}
              onClick={() => setCreateOpen(false)}
              className="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
          </div>
          <textarea
            rows={2}
            value={newTaskDescription}
            onChange={(event) => setNewTaskDescription(event.target.value)}
            placeholder="补充任务描述或验收要求（可选）"
            aria-label="新任务描述"
            disabled={creatingTask}
            className="w-full resize-none rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
          />
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>负责 Bot</span>
              <select
                aria-label="新任务负责 Bot"
                value={newTaskAssignee}
                disabled={creatingTask}
                onChange={(event) => setNewTaskAssignee(event.target.value)}
                className="h-7 rounded-md border border-border/70 bg-background px-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="">暂不指派</option>
                {botOptions.map((bot) => (
                  <option key={bot.botId} value={bot.botId}>
                    {bot.displayName}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>优先级</span>
              <select
                aria-label="新任务优先级"
                value={String(newTaskPriority)}
                disabled={creatingTask}
                onChange={(event) => setNewTaskPriority(Number(event.target.value))}
                className="h-7 rounded-md border border-border/70 bg-background px-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
              >
                {PRIORITY_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </form>
      ) : null}

      <div className="shrink-0 px-3 pt-2">
        <ApprovalBannerTray
          sessionKey="board:global"
          botNameMap={Object.fromEntries(botNameById)}
          onJumpToSource={onJumpToBot ? handleJumpToApprovalSource : undefined}
          onDecided={() => {
            void load("refresh");
          }}
          onExpired={() => {
            void load("refresh");
          }}
        />
      </div>

      {error || actionError ? (
        <div className="mx-3 mt-2 flex shrink-0 items-start gap-1.5 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-600 dark:text-red-400">
          <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{actionError ?? error}</span>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="min-h-0 min-w-0 flex-1 overflow-x-auto overflow-y-hidden">
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
              <LoaderCircleIcon className="size-4 animate-spin" />
              正在加载看板…
            </div>
          ) : board === null ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              暂无看板数据
            </div>
          ) : (
            <div className="flex h-full gap-3 p-3">
              {KANBAN_COLUMNS.map((column) => {
                const allTasks = board[column.key] ?? EMPTY_TASKS;
                const tasks = assigneeFilter
                  ? allTasks.filter((task) => effectiveAssignee(task) === assigneeFilter)
                  : allTasks;
                return (
                  <section
                    key={column.key}
                    className="flex min-w-[14rem] flex-1 flex-col rounded-xl border border-border/60 bg-muted/30"
                  >
                    <header className="flex items-center gap-1.5 border-b border-border/50 px-2.5 py-2">
                      <span className="text-xs font-semibold text-foreground">{column.label}</span>
                      <span className="ml-auto rounded-full bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        {tasks.length}
                      </span>
                    </header>
                    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
                      {tasks.length === 0 ? (
                        <p className="px-1 pt-3 text-center text-[11px] text-muted-foreground/60">
                          暂无任务
                        </p>
                      ) : (
                        tasks.map((task) => (
                          <TaskCard
                            key={task.taskId}
                            task={task}
                            busy={busyTaskIds.has(task.taskId)}
                            selected={selectedTaskId === task.taskId}
                            assigneeLabel={formatAssigneeLabel(effectiveAssignee(task), botNameById)}
                            rejecting={rejectingTaskId === task.taskId}
                            rejectReason={rejectReason}
                            claimable={
                              column.key === "building" &&
                              !task.assignee &&
                              !task.assigneeBotId &&
                              (task.status === "planned" ||
                                task.status === "prepared" ||
                                task.status === "assigned")
                            }
                            onSelect={handleSelectTask}
                            onApprove={handleApprove}
                            onReject={openReject}
                            onRejectReasonChange={setRejectReason}
                            onRejectSubmit={submitReject}
                            onRejectCancel={cancelReject}
                            onUnfreeze={handleUnfreeze}
                            onClaim={handleClaim}
                          />
                        ))
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        {selectedTask ? (
          <aside
            data-task-drawer="true"
            className="flex w-80 shrink-0 flex-col border-border/60 border-l bg-background"
          >
            <header className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
              <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">任务详情</h3>
              <button
                type="button"
                title="关闭任务详情"
                aria-label="关闭任务详情"
                onClick={() => setSelectedTaskId(null)}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </header>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
              <div className="flex flex-wrap items-center gap-1">
                <StatusBadge status={selectedTask.status} />
                <DecisionBadge decisionStatus={selectedTask.decisionStatus} />
                <PriorityBadge priority={selectedTask.priority} />
                {selectedIsTerminal ? (
                  <span className="inline-flex items-center rounded-full border border-border/60 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                    只读
                  </span>
                ) : null}
                {canJumpToAssignee && onJumpToBot ? (
                  <button
                    type="button"
                    onClick={() => onJumpToBot(selectedAssignee)}
                    className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border border-border/70 bg-background px-2 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ExternalLinkIcon className="size-2.5" />
                    <span>跳到 {selectedAssigneeLabel} 的线程</span>
                  </button>
                ) : null}
                {selectedOriginThreadKey && onJumpToBot ? (
                  <button
                    type="button"
                    data-open-origin-thread="true"
                    onClick={() => onJumpToBot(selectedOriginThreadKey)}
                    className="inline-flex h-5 cursor-pointer items-center gap-1 rounded-full border border-border/70 bg-background px-2 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <ExternalLinkIcon className="size-2.5" />
                    <span>打开执行线程</span>
                  </button>
                ) : null}
              </div>

              {selectedIsTerminal ? (
                <>
                  <div className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">标题</span>
                    <p
                      className="rounded-md border border-border/50 bg-muted/30 px-2 py-1.5 text-xs text-foreground"
                      dir="auto"
                    >
                      {selectedTask.title}
                    </p>
                  </div>

                  <div className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">描述 / 验收要求</span>
                    <div
                      className="min-h-16 whitespace-pre-wrap break-words rounded-md border border-border/50 bg-muted/30 px-2 py-1.5 text-xs text-foreground/90"
                      dir="auto"
                    >
                      {selectedTask.spec?.trim() ? selectedTask.spec : "无描述"}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">负责 Bot</span>
                      <p className="rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-xs text-foreground">
                        {selectedAssigneeLabel}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <span className="text-[11px] text-muted-foreground">优先级</span>
                      <p className="rounded-md border border-border/50 bg-muted/30 px-2 py-1 text-xs text-foreground">
                        {taskPriorityLabel(selectedTask.priority)}
                      </p>
                    </div>
                  </div>

                  <p className="border-t border-border/50 pt-3 text-[11px] text-muted-foreground">
                    该任务已处于终态（{taskStatusLabel(selectedTask.status)}），仅支持只读查看。
                  </p>
                </>
              ) : (
                <>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-muted-foreground">标题</span>
                    <input
                      type="text"
                      value={editTitle}
                      disabled={drawerBusy}
                      onChange={(event) => setEditTitle(event.target.value)}
                      aria-label="任务标题"
                      className="h-7 w-full rounded-md border border-border/70 bg-background px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="text-[11px] text-muted-foreground">描述 / 验收要求</span>
                    <textarea
                      rows={6}
                      value={editSpec}
                      disabled={drawerBusy}
                      onChange={(event) => setEditSpec(event.target.value)}
                      placeholder="补充任务描述或验收要求"
                      aria-label="任务描述"
                      className="w-full resize-y rounded-md border border-border/70 bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
                    />
                  </label>

                  <div className="grid grid-cols-2 gap-2">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">负责 Bot</span>
                      <select
                        aria-label="负责 Bot"
                        value={editAssignee}
                        disabled={drawerBusy}
                        onChange={(event) => setEditAssignee(event.target.value)}
                        className="h-7 w-full rounded-md border border-border/70 bg-background px-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
                      >
                        <option value="">未指派</option>
                        {botOptions.map((bot) => (
                          <option key={bot.botId} value={bot.botId}>
                            {bot.displayName}
                          </option>
                        ))}
                        {editAssignee &&
                        !botOptions.some((bot) => bot.botId === editAssignee) ? (
                          <option value={editAssignee}>
                            {editAssignee === "operator-ui" ? "我" : editAssignee}
                          </option>
                        ) : null}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-muted-foreground">优先级</span>
                      <select
                        aria-label="优先级"
                        value={String(editPriority)}
                        disabled={drawerBusy}
                        onChange={(event) => setEditPriority(Number(event.target.value))}
                        className="h-7 w-full rounded-md border border-border/70 bg-background px-1.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring disabled:opacity-60"
                      >
                        {PRIORITY_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={drawerBusy || !editTitle.trim()}
                      onClick={saveTaskEdits}
                      className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {drawerBusy ? <LoaderCircleIcon className="size-3 animate-spin" /> : <CheckIcon className="size-3" />}
                      <span>保存修改</span>
                    </button>
                    {editDirty ? (
                      <span className="text-[11px] text-muted-foreground">有未保存修改</span>
                    ) : null}
                  </div>

                  <div className="border-t border-border/50 pt-3">
                    <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">推进 / 变更状态</p>
                    {selectedTransitions.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground/70">当前状态没有可变更的下一阶段</p>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {selectedTransitions.map((option) => (
                          <TransitionButton
                            key={option.status}
                            option={option}
                            busy={drawerBusy}
                            onClick={() => runTransition(option.status)}
                          />
                        ))}
                      </div>
                    )}
                  </div>

                  {drawerError ? (
                    <p
                      role="alert"
                      className="rounded-md border border-red-500/30 bg-red-500/10 px-2 py-1 text-[11px] text-red-600 dark:text-red-400"
                    >
                      {drawerError}
                    </p>
                  ) : null}

                  <div className="border-t border-border/50 pt-3">
                    {confirmDeleteSelected ? (
                      <div className="flex items-center gap-1.5 text-xs">
                        <span className="min-w-0 flex-1 text-muted-foreground">确认归档取消此任务？</span>
                        <button
                          type="button"
                          disabled={drawerBusy}
                          onClick={() => void removeSelectedTask()}
                          className="inline-flex h-6 cursor-pointer items-center rounded-md bg-destructive px-2 text-[11px] font-medium text-destructive-foreground disabled:opacity-50"
                        >
                          确认归档
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteSelected(false)}
                          className="inline-flex h-6 cursor-pointer items-center rounded-md px-1.5 text-[11px] text-muted-foreground hover:bg-accent"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={drawerBusy}
                        onClick={() => setConfirmDeleteSelected(true)}
                        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border border-destructive/40 px-2 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                      >
                        <Trash2Icon className="size-3" />
                        <span>归档取消</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

// ============================================================================
// FloatingTaskDock
// ============================================================================

function DockIconButton(props: {
  readonly title: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={props.title}
      aria-label={props.title}
      onClick={props.onClick}
      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {props.children}
    </button>
  );
}

function DockTaskRow(props: {
  readonly task: V3DockTask;
  readonly onRetry?: ((id: string) => void) | undefined;
  readonly onCancel?: ((id: string) => void) | undefined;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onOpenThread?: ((url: string) => void) | undefined;
}) {
  const { task, onRetry, onCancel, onDismiss, onOpenThread } = props;
  const running = dockIsRunning(task);
  const failed = dockIsFailed(task);
  const progress = dockProgress(task);
  const threadUrl = task.threadUrl;

  return (
    <div className="rounded-md border border-border/50 bg-card px-2.5 py-2">
      <div className="flex items-center gap-1.5">
        <span
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            running
              ? "animate-pulse bg-sky-500"
              : failed
                ? "bg-red-500"
                : task.status === "success"
                  ? "bg-emerald-500"
                  : "bg-muted-foreground/50",
          )}
        />
        {threadUrl && onOpenThread ? (
          <button
            type="button"
            title="打开对应 Bot 线程"
            onClick={() => onOpenThread(threadUrl)}
            className="min-w-0 flex-1 cursor-pointer truncate text-left text-xs text-foreground hover:underline"
            dir="auto"
          >
            {task.title || task.id}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs text-foreground" dir="auto">
            {task.title || task.id}
          </span>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {failed && onRetry ? (
            <DockIconButton title="重试" onClick={() => onRetry(task.id)}>
              <RotateCwIcon className="size-3.5" />
            </DockIconButton>
          ) : null}
          {running && onCancel ? (
            <DockIconButton title="取消" onClick={() => onCancel(task.id)}>
              <CircleStopIcon className="size-3.5" />
            </DockIconButton>
          ) : null}
          {threadUrl && onOpenThread ? (
            <DockIconButton title="打开" onClick={() => onOpenThread(threadUrl)}>
              <ExternalLinkIcon className="size-3.5" />
            </DockIconButton>
          ) : null}
          {!running && onDismiss ? (
            <DockIconButton title="移除" onClick={() => onDismiss(task.id)}>
              <XIcon className="size-3.5" />
            </DockIconButton>
          ) : null}
        </div>
      </div>

      {progress !== null ? (
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={cn("h-full rounded-full", failed ? "bg-red-500" : "bg-sky-500")}
            style={{ width: `${Math.round(progress * 100)}%` }}
          />
        </div>
      ) : running ? (
        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
          <div className="h-full w-1/3 animate-pulse rounded-full bg-sky-500" />
        </div>
      ) : null}

      {failed && typeof task.error === "string" && task.error.trim().length > 0 ? (
        <div className="mt-1.5 flex items-start gap-1 text-[11px] text-red-600 dark:text-red-400">
          <CircleAlertIcon className="mt-0.5 size-3 shrink-0" />
          <span className="line-clamp-2">{task.error}</span>
        </div>
      ) : null}
    </div>
  );
}

function DockGroup(props: {
  readonly label: string;
  readonly tasks: readonly V3DockTask[];
  readonly collapsed: boolean;
  readonly onToggle: () => void;
  readonly onRetry?: ((id: string) => void) | undefined;
  readonly onCancel?: ((id: string) => void) | undefined;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onOpenThread?: ((url: string) => void) | undefined;
}) {
  const { label, tasks, collapsed, onToggle, onRetry, onCancel, onDismiss, onOpenThread } = props;
  const running = tasks.filter(dockIsRunning).length;
  const failed = tasks.filter(dockIsFailed).length;

  return (
    <div className="rounded-lg border border-border/60 bg-background/60">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-2 text-left"
      >
        {collapsed ? (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" dir="auto">
          {label}
        </span>
        {running > 0 ? (
          <span className="rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
            {running} 运行中
          </span>
        ) : null}
        {failed > 0 ? (
          <span className="rounded-full bg-red-500/10 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:text-red-400">
            {failed} 失败
          </span>
        ) : null}
      </button>
      {collapsed ? null : (
        <div className="space-y-1.5 border-t border-border/50 p-1.5">
          {tasks.map((task) => (
            <DockTaskRow
              key={task.id}
              task={task}
              onRetry={onRetry}
              onCancel={onCancel}
              onDismiss={onDismiss}
              onOpenThread={onOpenThread}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function FloatingTaskDock(props: {
  readonly tasks: readonly V3DockTask[];
  readonly onRetry?: ((id: string) => void) | undefined;
  readonly onCancel?: ((id: string) => void) | undefined;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onOpenThread?: ((url: string) => void) | undefined;
}) {
  const { tasks, onRetry, onCancel, onDismiss, onOpenThread } = props;
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const nextAutoDismissAtMs = useMemo(
    () => getNextDockAutoDismissAtMs(tasks, nowMs),
    [tasks, nowMs],
  );

  useEffect(() => {
    if (nextAutoDismissAtMs === null) return;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    };

    const schedule = () => {
      clearTimer();
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const delayMs = Math.max(0, nextAutoDismissAtMs - Date.now());
      timerId = setTimeout(() => {
        timerId = null;
        setNowMs(Math.max(Date.now(), nextAutoDismissAtMs));
      }, delayMs);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearTimer();
      } else {
        schedule();
      }
    };

    schedule();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    return () => {
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [nextAutoDismissAtMs]);

  const visible = useMemo(
    () => tasks.filter((task) => !shouldAutoDismissDockTask(task, nowMs)),
    [tasks, nowMs],
  );
  const groups = useMemo(() => groupDockTasksByLabel(visible), [visible]);
  const runningCount = useMemo(() => visible.filter(dockIsRunning).length, [visible]);

  if (visible.length === 0) return null;

  const toggleGroup = (label: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  const dockContent = !open ? (
    <button
      type="button"
      data-floating-task-dock="true"
      onClick={() => setOpen(true)}
      className="fixed right-4 bottom-20 z-50 flex cursor-pointer items-center gap-2 rounded-full border border-border/70 bg-card/95 px-3 py-2 text-xs shadow-lg backdrop-blur-sm transition-colors hover:bg-card"
    >
      <span
        className={cn(
          "size-2 rounded-full",
          runningCount > 0 ? "animate-pulse bg-emerald-500" : "bg-muted-foreground/50",
        )}
      />
      <span className="font-medium text-foreground">任务坞</span>
      <span className="text-muted-foreground">
        {visible.length} 项{runningCount > 0 ? ` · ${runningCount} 运行中` : ""}
      </span>
    </button>
  ) : (
    <div
      data-floating-task-dock="true"
      className="fixed right-4 bottom-20 z-50 flex max-h-[70vh] w-[340px] flex-col overflow-hidden rounded-xl border border-border/70 bg-card/95 shadow-xl backdrop-blur-sm"
    >
      <header className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2">
        <span className="text-sm font-semibold text-foreground">任务坞</span>
        {runningCount > 0 ? (
          <span className="rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
            {runningCount} 运行中
          </span>
        ) : null}
        <span className="ml-auto text-[11px] text-muted-foreground">{visible.length} 项</span>
        <button
          type="button"
          title="折叠"
          aria-label="折叠"
          onClick={() => setOpen(false)}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <ChevronDownIcon className="size-3.5" />
        </button>
      </header>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
        {[...groups.entries()].map(([label, groupTasks]) => (
          <DockGroup
            key={label}
            label={label}
            tasks={groupTasks}
            collapsed={collapsedGroups.has(label)}
            onToggle={() => toggleGroup(label)}
            onRetry={onRetry}
            onCancel={onCancel}
            onDismiss={onDismiss}
            onOpenThread={onOpenThread}
          />
        ))}
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(dockContent, document.body);
  }
  return dockContent;
}

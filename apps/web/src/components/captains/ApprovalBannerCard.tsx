/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import {
  ArrowUpRightIcon,
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleXIcon,
  ClockIcon,
  HourglassIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  ServerIcon,
  ShieldAlertIcon,
  TerminalIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  decideV3Approval,
  listPendingApprovals,
  subscribeApprovalCards,
  type V3ApprovalCard,
} from "./v3Client";

/** 风险等级（与 V3ApprovalCard.presentation.riskLevel 对齐）。 */
export type ApprovalRiskLevel = "low" | "medium" | "high";

const RISK_RANK: Record<ApprovalRiskLevel, number> = { high: 3, medium: 2, low: 1 };

const RISK_META: Record<ApprovalRiskLevel, { label: string; className: string }> = {
  low: {
    label: "低风险",
    className: "border-emerald-500/30 bg-success/10 text-success-foreground ",
  },
  medium: {
    label: "中风险",
    className: "border-warning/35 bg-warning/10 text-warning-foreground ",
  },
  high: {
    label: "高风险",
    className: "border-destructive/40 bg-destructive/10 text-destructive-foreground ",
  },
};

const STATUS_META: Record<V3ApprovalCard["status"], { label: string; className: string }> = {
  pending: {
    label: "待确认",
    className: "border-warning/35 bg-warning/10 text-warning-foreground ",
  },
  allowed: {
    label: "已批准",
    className: "border-emerald-500/30 bg-success/10 text-success-foreground ",
  },
  denied: {
    label: "已拒绝",
    className: "border-destructive/35 bg-destructive/10 text-destructive-foreground ",
  },
  expired: {
    label: "已过期",
    className: "border-border bg-muted text-muted-foreground",
  },
  cancelled: {
    label: "已取消",
    className: "border-border bg-muted text-muted-foreground",
  },
};

type DecisionTone = "primary" | "secondary" | "danger";

interface DecisionSpec {
  decision: string;
  label: string;
  tone: DecisionTone;
}

const KNOWN_DECISIONS: readonly DecisionSpec[] = [
  { decision: "allow-once", label: "批准一次", tone: "primary" },
  { decision: "allow-always", label: "始终允许", tone: "secondary" },
  { decision: "deny", label: "拒绝", tone: "danger" },
];

const DECISION_TONE_CLASS: Record<DecisionTone, string> = {
  primary: "border border-transparent bg-primary text-primary-foreground hover:bg-primary/90",
  secondary: "border border-border bg-background text-foreground hover:bg-accent",
  danger: "border border-destructive/40 bg-background text-destructive hover:bg-destructive/10",
};

/** 操作员 UI 审批身份（后端会拒绝 env-worker 角色）。 */
const OPERATOR_UI_ROLE = "operator-ui";

const FAST_TICK_INTERVAL_MS = 1000;
const SLOW_TICK_INTERVAL_MS = 10_000;
/** 最近到期时间超过 120s 时放宽为 10s 刷新，进入最后 120s 切回 1s 读秒。 */
const FAST_TICK_THRESHOLD_MS = 120_000;
/** 本地到期后保留「已过期」禁点态的宽限时长，随后从队列移除。 */
const LOCAL_EXPIRY_GRACE_MS = 6000;
/** 剩余时间进入该阈值后倒计时切换为醒目色。 */
const URGENT_TTL_THRESHOLD_MS = 60_000;
/** SSE 断开或出错期间的低频降级轮询间隔。 */
const DEGRADED_POLL_INTERVAL_MS = 15_000;

/**
 * 根据待处理审批卡中最近的到期时间计算下一次心跳延迟：
 * - 无 pending 卡片：返回 `null`（不启动定时器）；
 * - 最近到期剩余时间 > 120s：放宽至 10s（且不跨越 120s 切换边界）；
 * - 最近到期剩余时间 <= 120s（含已到期处于本地宽限期内）：1s 读秒。
 */
function computeApprovalTickDelayMs(
  cards: readonly V3ApprovalCard[],
  nowMs: number = Date.now(),
): number | null {
  let hasPending = false;
  let soonestExpiry = Number.POSITIVE_INFINITY;
  for (const card of cards) {
    if (!card || card.status !== "pending") continue;
    hasPending = true;
    if (Number.isFinite(card.expiresAtMs) && card.expiresAtMs < soonestExpiry) {
      soonestExpiry = card.expiresAtMs;
    }
  }
  if (!hasPending) return null;
  if (!Number.isFinite(soonestExpiry)) return SLOW_TICK_INTERVAL_MS;
  const remainingMs = soonestExpiry - nowMs;
  if (remainingMs > FAST_TICK_THRESHOLD_MS) {
    const untilThreshold = remainingMs - FAST_TICK_THRESHOLD_MS;
    return Math.min(SLOW_TICK_INTERVAL_MS, Math.max(FAST_TICK_INTERVAL_MS, untilThreshold));
  }
  return FAST_TICK_INTERVAL_MS;
}

/**
 * 返回卡片在当前时刻的有效状态：`pending` 且已超过 `expiresAtMs` 时视为 `expired`，
 * 从而在无需等待后端推送的情况下即时切换为「已过期」禁点态。
 */
function getEffectiveApprovalStatus(
  card: V3ApprovalCard,
  nowMs: number = Date.now(),
): V3ApprovalCard["status"] {
  if (!card || card.status !== "pending") return card?.status ?? "pending";
  if (Number.isFinite(card.expiresAtMs) && Number.isFinite(nowMs) && nowMs >= card.expiresAtMs) {
    return "expired";
  }
  return "pending";
}

/**
 * 将到期时间格式化为人类可读的剩余倒计时。
 * 已过期返回「已过期」；不足 1 分钟按秒向上取整；更大单位依次为「分 / 小时 / 天」。
 */
function formatRemainingTtl(expiresAtMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(expiresAtMs)) return "-";
  const reference = Number.isFinite(nowMs) ? nowMs : Date.now();
  const remainingMs = expiresAtMs - reference;
  if (remainingMs <= 0) return "已过期";

  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0 ? `${totalMinutes} 分钟` : `${totalMinutes} 分 ${seconds} 秒`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes === 0 ? `${totalHours} 小时` : `${totalHours} 小时 ${minutes} 分`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours === 0 ? `${days} 天` : `${days} 天 ${hours} 小时`;
}

function normalizeRiskLevel(value: unknown): ApprovalRiskLevel | null {
  return value === "low" || value === "medium" || value === "high" ? value : null;
}

function compareApprovalIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * 审批队列排序：待处理（pending）优先；同组内按到期时间升序（最紧急在前），
 * 再按风险等级降序（高 → 中 → 低），最后按 approvalId 字典序稳定排序。
 * 不修改入参。
 */
function sortApprovalCards(cards: readonly V3ApprovalCard[]): V3ApprovalCard[] {
  return [...cards].sort((a, b) => {
    const pendingDelta = (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1);
    if (pendingDelta !== 0) return pendingDelta;

    const expiryA = Number.isFinite(a.expiresAtMs) ? a.expiresAtMs : Number.POSITIVE_INFINITY;
    const expiryB = Number.isFinite(b.expiresAtMs) ? b.expiresAtMs : Number.POSITIVE_INFINITY;
    if (expiryA !== expiryB) return expiryA - expiryB;

    const riskDelta =
      RISK_RANK[normalizeRiskLevel(b.presentation?.riskLevel) ?? "low"] -
      RISK_RANK[normalizeRiskLevel(a.presentation?.riskLevel) ?? "low"];
    if (riskDelta !== 0) return riskDelta;

    return compareApprovalIds(a.approvalId ?? "", b.approvalId ?? "");
  });
}

export type ApprovalCardWithOptimistic = V3ApprovalCard & {
  readonly optimistic?: boolean;
};

function shouldAcceptIncoming(
  existing: ApprovalCardWithOptimistic,
  incoming: ApprovalCardWithOptimistic,
): boolean {
  if (existing === incoming) return false;
  const epochDelta = (incoming.runtimeEpoch ?? 0) - (existing.runtimeEpoch ?? 0);
  if (epochDelta !== 0) return epochDelta > 0;
  const revisionDelta = (incoming.revision ?? 0) - (existing.revision ?? 0);
  if (revisionDelta !== 0) return revisionDelta > 0;
  // 同一 (runtimeEpoch, revision) 下，允许权威服务端卡片覆盖本地乐观终态，
  // 避免服务端实际仍为 pending 时被本地乐观态误隐藏。
  if (existing.optimistic === true && incoming.optimistic !== true) {
    return true;
  }
  // 同一 revision 下，绝不允许迟到的 pending 回声把权威终态卡片「复活」。
  return !(existing.status !== "pending" && incoming.status === "pending");
}

/**
 * 按 approvalId 合并审批卡片，并按 (runtimeEpoch, revision) 拒绝过期事件，
 * 保证多端并发批准/拒绝时最终收敛到更高 revision 的权威状态。
 * 无变化时返回原数组引用（便于 React 状态跳过重渲染）。
 */
function mergeApprovalCards(
  current: readonly ApprovalCardWithOptimistic[],
  incoming: readonly ApprovalCardWithOptimistic[],
): ApprovalCardWithOptimistic[] {
  if (!incoming || incoming.length === 0) return current as ApprovalCardWithOptimistic[];
  const byId = new Map<string, ApprovalCardWithOptimistic>();
  for (const card of current ?? []) {
    if (card && typeof card.approvalId === "string" && card.approvalId) {
      byId.set(card.approvalId, card);
    }
  }
  let changed = false;
  for (const card of incoming) {
    if (!card || typeof card.approvalId !== "string" || !card.approvalId) continue;
    const existing = byId.get(card.approvalId);
    if (!existing || shouldAcceptIncoming(existing, card)) {
      byId.set(card.approvalId, card);
      changed = true;
    }
  }
  return changed ? [...byId.values()] : (current as ApprovalCardWithOptimistic[]);
}

/**
 * 以服务端权威 pending 快照执行差集收敛：
 * - 清除本地不在快照里的旧 pending 僵尸卡；
 * - 合并快照中的待处理卡片（遵循 runtimeEpoch / revision 单调约束）。
 */
function reconcileApprovalSnapshot(
  current: readonly ApprovalCardWithOptimistic[],
  snapshot: readonly V3ApprovalCard[],
): ApprovalCardWithOptimistic[] {
  const snapshotIds = new Set<string>();
  const validSnapshot: V3ApprovalCard[] = [];
  for (const card of snapshot ?? []) {
    if (card && typeof card.approvalId === "string" && card.approvalId) {
      snapshotIds.add(card.approvalId);
      validSnapshot.push(card);
    }
  }
  let removedAny = false;
  const surviving = (current ?? []).filter((card) => {
    const isZombiePending = card.status === "pending" && !snapshotIds.has(card.approvalId);
    if (isZombiePending) removedAny = true;
    return !isZombiePending;
  });
  const merged = mergeApprovalCards(surviving, validSnapshot);
  if (!removedAny && merged === surviving) {
    return current as ApprovalCardWithOptimistic[];
  }
  return merged;
}

function pruneStaleCards(
  cards: readonly ApprovalCardWithOptimistic[],
  nowMs: number,
): ApprovalCardWithOptimistic[] {
  let changed = false;
  const next = cards.filter((card) => {
    const stale =
      card.status === "pending" &&
      Number.isFinite(card.expiresAtMs) &&
      nowMs >= card.expiresAtMs + LOCAL_EXPIRY_GRACE_MS;
    if (stale) changed = true;
    return !stale;
  });
  return changed ? next : (cards as ApprovalCardWithOptimistic[]);
}

function resolveDecisionSpecs(allowedDecisions: readonly string[] | undefined): DecisionSpec[] {
  const allowed = new Set<string>();
  for (const decision of allowedDecisions ?? []) {
    if (typeof decision === "string" && decision.trim() !== "") allowed.add(decision);
  }
  const specs: DecisionSpec[] = [];
  for (const spec of KNOWN_DECISIONS) {
    if (allowed.has(spec.decision)) {
      specs.push(spec);
      allowed.delete(spec.decision);
    }
  }
  // 未知但后端允许的决策按原顺序兜底展示，避免静默丢操作。
  for (const extra of allowed) {
    specs.push({ decision: extra, label: extra.trim(), tone: "secondary" });
  }
  return specs;
}

function isApprovalCardLike(value: unknown): value is V3ApprovalCard {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.approvalId === "string" && typeof record.status === "string";
}

function extractApprovalCards(payload: unknown): V3ApprovalCard[] {
  if (Array.isArray(payload)) return payload.filter(isApprovalCardLike);
  if (isApprovalCardLike(payload)) return [payload];
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (isApprovalCardLike(record.approval)) return [record.approval];
    if (isApprovalCardLike(record.card)) return [record.card];
  }
  return [];
}

function extractResyncSnapshot(payload: unknown): {
  readonly hasSnapshot: boolean;
  readonly cards: V3ApprovalCard[];
} {
  if (Array.isArray(payload)) {
    return { hasSnapshot: true, cards: payload.filter(isApprovalCardLike) };
  }
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    for (const key of ["pending", "approvals", "cards", "items"] as const) {
      const candidate = record[key];
      if (Array.isArray(candidate)) {
        return { hasSnapshot: true, cards: candidate.filter(isApprovalCardLike) };
      }
    }
  }
  return { hasSnapshot: false, cards: [] };
}

function extractConflictApprovalFromError(error: unknown): V3ApprovalCard | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { status?: unknown; details?: unknown };
  if (record.status !== 409 && record.status !== 410) return null;
  const details = record.details;
  if (!details || typeof details !== "object") return null;
  const approval = (details as Record<string, unknown>).approval;
  return extractApprovalCards(approval)[0] ?? null;
}

function optimisticTerminalCard(
  card: V3ApprovalCard,
  decision: string,
): ApprovalCardWithOptimistic {
  const status: V3ApprovalCard["status"] = decision === "deny" ? "denied" : "allowed";
  return {
    ...card,
    status,
    decision,
    resolvedAtMs: Date.now(),
    optimistic: true,
  };
}

interface DecisionResolution {
  card: ApprovalCardWithOptimistic | null;
  error: string | null;
}

function resolveDecisionResult(
  result: unknown,
  previous: V3ApprovalCard,
  decision: string,
): DecisionResolution {
  const returned = extractApprovalCards(result)[0] ?? null;
  if (returned) {
    if (returned.status === "pending") {
      // 服务端没有推进状态（冲突/绑定不匹配），保留卡片并提示重试。
      return { card: returned, error: "审批尚未生效，请确认后重试" };
    }
    return { card: returned, error: null };
  }
  if (result && typeof result === "object" && (result as Record<string, unknown>).ok === false) {
    return { card: null, error: "审批未生效，请重试" };
  }
  // 成功但未回传卡片：先本地落终态防重复点击，订阅事件随后校准为权威状态。
  return { card: optimisticTerminalCard(previous, decision), error: null };
}

function describeDecisionError(error: unknown): string {
  let raw = "";
  let status: number | null = null;
  let code = "";
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; status?: unknown; code?: unknown };
    if (typeof record.message === "string") raw = record.message;
    if (typeof record.status === "number") status = record.status;
    if (typeof record.code === "string") code = record.code;
  } else if (typeof error === "string") {
    raw = error;
  }
  const message = raw.trim();
  const haystack = `${code} ${message}`.toLowerCase();
  if (status === 403 || haystack.includes("forbidden") || haystack.includes("无权")) {
    return "当前身份无权审批";
  }
  if (haystack.includes("expired") || haystack.includes("过期")) return "审批已过期";
  if (haystack.includes("404") || haystack.includes("not found")) return "审批不存在或已失效";
  if (
    haystack.includes("already") ||
    haystack.includes("conflict") ||
    haystack.includes("binding") ||
    haystack.includes("已处理")
  ) {
    return "审批状态已变化，请确认后重试";
  }
  if (message) return message.length > 96 ? `${message.slice(0, 96)}…` : message;
  return "操作失败，请重试";
}

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatDetailsLines(details: V3ApprovalCard["presentation"]["details"]): string[] {
  if (!details || typeof details !== "object") return [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(details)) {
    if (key.trim() === "" || value === undefined || value === null || value === "") continue;
    lines.push(`${key}: ${formatDetailValue(value)}`);
  }
  return lines;
}

function formatClockTime(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function omitRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next: Record<string, T> = {};
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) next[entryKey] = value;
  }
  return next;
}

export interface ApprovalCardItemProps {
  /** 审批卡片数据（V3ApprovalCard 冻结契约）。 */
  card: V3ApprovalCard;
  /** 当前时间（毫秒），驱动倒计时与本地过期判定；缺省取 Date.now()。 */
  nowMs?: number | undefined;
  /** 正在提交的决策：非空时所有按钮乐观禁用防双击。 */
  pendingDecision?: string | null | undefined;
  /** 内联错误文案。 */
  error?: string | null | undefined;
  /** 点击决策按钮回调；缺省时仅作纯展示（按钮禁用）。 */
  onDecide?: ((card: V3ApprovalCard, decision: string) => void) | undefined;
  /** 失败后的「重试」回调。 */
  onRetry?: (() => void) | undefined;
  /** 点击「跳到来源线程」。 */
  onJumpToSource?: ((sourceSessionKey: string) => void) | undefined;
  /** 可选：把原始 `card.botKey` 映射为 Bot 昵称（未命中时回退原始 botKey）。 */
  botNameMap?: Readonly<Record<string, string>> | undefined;
  className?: string | undefined;
}

function ApprovalStatusIcon(props: {
  status: V3ApprovalCard["status"];
  className?: string | undefined;
}) {
  const { status, className } = props;
  if (status === "allowed") return <CircleCheckIcon className={className} />;
  if (status === "denied") return <CircleXIcon className={className} />;
  if (status === "cancelled") return <BanIcon className={className} />;
  return <HourglassIcon className={className} />;
}

/**
 * 单张结构化审批卡片：标题、风险徽章、命令/主机预览、来源跳转、实时倒计时与决策按钮。
 * 卡片本身无状态（除命令展开外），可直接用于纯展示与测试。
 */
function ApprovalCardItem(props: ApprovalCardItemProps) {
  const {
    card,
    nowMs: nowMsProp,
    pendingDecision = null,
    error = null,
    onDecide,
    onRetry,
    onJumpToSource,
    botNameMap,
    className,
  } = props;

  const [fallbackNowMs] = useState(() => Date.now());
  const nowMs = nowMsProp ?? fallbackNowMs;
  const [commandExpanded, setCommandExpanded] = useState(false);

  const presentation: V3ApprovalCard["presentation"] = card.presentation ?? {};
  const effectiveStatus = getEffectiveApprovalStatus(card, nowMs);
  const isPending = effectiveStatus === "pending";
  const isBusy = pendingDecision !== null;
  const canDecide = isPending && !isBusy && typeof onDecide === "function";

  const risk = normalizeRiskLevel(presentation.riskLevel);
  const riskMeta = risk ? RISK_META[risk] : null;
  const statusMeta = STATUS_META[effectiveStatus];

  const title = presentation.title?.trim() || card.kind?.trim() || "待确认操作";
  const botLabel = card.botKey ? botNameMap?.[card.botKey]?.trim() || card.botKey : "";
  const summary = presentation.summary?.trim() || "";
  const command = presentation.command?.trim() || "";
  const host = presentation.host?.trim() || "";
  const detailLines = formatDetailsLines(presentation.details);
  const hasCodeBlock = command !== "" || host !== "";
  const commandIsLong = command.includes("\n") || command.length > 56;

  const ttlText = formatRemainingTtl(card.expiresAtMs, nowMs);
  const resolvedClock = formatClockTime(card.resolvedAtMs);
  const ttlUrgent =
    isPending &&
    Number.isFinite(card.expiresAtMs) &&
    card.expiresAtMs - nowMs <= URGENT_TTL_THRESHOLD_MS;

  const decisionSpecs = isPending ? resolveDecisionSpecs(card.allowedDecisions) : [];
  const hasTerminalMeta = !isPending && (Boolean(card.resolvedBy) || Boolean(resolvedClock));
  const showFooter = isPending || Boolean(error) || hasTerminalMeta;
  const canJump = typeof onJumpToSource === "function" && card.sourceSessionKey !== "";

  return (
    <article
      data-approval-card="true"
      data-approval-id={card.approvalId}
      data-approval-status={effectiveStatus}
      aria-busy={isBusy || undefined}
      className={cn(
        "rounded-lg border border-border/70 bg-background px-3 py-2.5 transition-opacity",
        !isPending && "opacity-75",
        className,
      )}
    >
      <header className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {riskMeta && risk ? (
            <span
              data-approval-risk={risk}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 font-medium text-3xs leading-none",
                riskMeta.className,
              )}
            >
              <ShieldAlertIcon className="size-2.5" />
              <span>{riskMeta.label}</span>
            </span>
          ) : null}
          <h3
            className="min-w-0 break-words font-medium text-foreground text-sm leading-snug"
            dir="auto"
          >
            {title}
          </h3>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isPending ? (
            <span
              data-approval-countdown="true"
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-2xs tabular-nums",
                ttlUrgent
                  ? "bg-destructive/10 text-destructive-foreground "
                  : "bg-muted text-muted-foreground",
              )}
            >
              <ClockIcon className={cn("size-3", ttlUrgent && "animate-pulse")} />
              <span>{ttlText}</span>
            </span>
          ) : (
            <span
              data-approval-status-pill={effectiveStatus}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium text-2xs",
                statusMeta.className,
              )}
            >
              <ApprovalStatusIcon status={effectiveStatus} className="size-3" />
              <span>{statusMeta.label}</span>
            </span>
          )}
        </div>
      </header>

      <div className="mt-1.5 space-y-2">
        {summary ? (
          <p className="break-words text-muted-foreground text-xs leading-relaxed" dir="auto">
            {summary}
          </p>
        ) : null}

        {card.botKey || canJump ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {card.botKey ? (
              <span className="rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground">
                {botLabel}
              </span>
            ) : null}
            {canJump && onJumpToSource ? (
              <button
                type="button"
                data-approval-jump="true"
                onClick={() => onJumpToSource(card.sourceSessionKey)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/70 bg-background px-2 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ArrowUpRightIcon className="size-3" />
                <span>跳到来源线程</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {hasCodeBlock ? (
          <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-2 font-mono text-2xs">
            {host ? (
              <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <ServerIcon className="size-3 shrink-0" />
                <span className="truncate" dir="ltr">
                  {host}
                </span>
              </div>
            ) : null}
            {command ? (
              <div className="flex min-w-0 items-start gap-1.5 text-foreground/90">
                <TerminalIcon className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                <code
                  data-approval-command="true"
                  className={cn(
                    "min-w-0 flex-1",
                    commandExpanded
                      ? "whitespace-pre-wrap break-all"
                      : "block truncate whitespace-pre",
                  )}
                  dir="ltr"
                >
                  {command}
                </code>
              </div>
            ) : null}
            {command && commandIsLong ? (
              <button
                type="button"
                aria-expanded={commandExpanded}
                onClick={() => setCommandExpanded((value) => !value)}
                className="inline-flex cursor-pointer items-center gap-0.5 font-sans text-2xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <ChevronDownIcon
                  className={cn("size-3 transition-transform", commandExpanded && "rotate-180")}
                />
                <span>{commandExpanded ? "收起命令" : "展开完整命令"}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {detailLines.length > 0 ? (
          <ul className="space-y-0.5 rounded-lg border border-border/50 bg-muted/20 px-2.5 py-1.5 font-mono text-2xs text-muted-foreground">
            {detailLines.map((line) => (
              <li
                key={`${line.length}-${line}`}
                className="whitespace-pre-wrap break-all"
                dir="auto"
              >
                {line}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {showFooter ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-border/50 border-t pt-2">
          {error ? (
            <div
              role="alert"
              className="flex min-w-0 flex-1 basis-40 items-center gap-1.5 text-destructive text-xs"
            >
              <TriangleAlertIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{error}</span>
              {onRetry ? (
                <button
                  type="button"
                  data-approval-retry="true"
                  disabled={isBusy || !isPending}
                  onClick={onRetry}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-destructive/40 px-1.5 py-0.5 font-medium text-2xs text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RotateCwIcon className={cn("size-3", isBusy && "animate-spin")} />
                  <span>重试</span>
                </button>
              ) : null}
            </div>
          ) : (
            <div className="min-w-0 flex-1" />
          )}

          {isPending ? (
            <div className="flex flex-wrap items-center justify-end gap-1.5">
              {decisionSpecs.length === 0 ? (
                <span className="text-2xs text-muted-foreground">当前没有可执行的审批操作</span>
              ) : (
                decisionSpecs.map((spec) => {
                  const isThisDecision = pendingDecision === spec.decision;
                  return (
                    <button
                      key={spec.decision}
                      type="button"
                      data-approval-decision={spec.decision}
                      disabled={!canDecide}
                      aria-busy={isThisDecision || undefined}
                      onClick={() => onDecide?.(card, spec.decision)}
                      className={cn(
                        "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2.5 font-medium text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                        DECISION_TONE_CLASS[spec.tone],
                      )}
                    >
                      {isThisDecision ? (
                        <LoaderCircleIcon className="size-3.5 animate-spin" />
                      ) : spec.tone === "primary" ? (
                        <CheckIcon className="size-3.5" />
                      ) : spec.tone === "danger" ? (
                        <XIcon className="size-3.5" />
                      ) : null}
                      <span>{isThisDecision ? `${spec.label}…` : spec.label}</span>
                    </button>
                  );
                })
              )}
            </div>
          ) : hasTerminalMeta ? (
            <div className="flex flex-wrap items-center gap-1 text-2xs text-muted-foreground">
              {card.resolvedBy ? <span>操作人：{card.resolvedBy}</span> : null}
              {card.resolvedBy && resolvedClock ? <span aria-hidden="true">·</span> : null}
              {resolvedClock ? <span>{resolvedClock}</span> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

export interface ApprovalBannerTrayProps {
  sessionKey: string;
  className?: string | undefined;
  onJumpToSource?: ((sourceSessionKey: string) => void) | undefined;
  readonly onDecided?: ((approvalId: string, decision: string) => void) | undefined;
  /** 本地过期卡片被清理时的回调（未提供时回退触发 onDecided(id, "expired")）。 */
  readonly onExpired?: ((approvalIds: readonly string[]) => void) | undefined;
  /** 初始卡片快照（纯展示与测试用）；后续仍以实时订阅为准。 */
  initialCards?: readonly V3ApprovalCard[] | undefined;
  /** 可选：把原始 `card.botKey` 映射为 Bot 昵称。 */
  botNameMap?: Readonly<Record<string, string>> | undefined;
}

interface ApprovalCardError {
  message: string;
  decision: string;
}

/** `Needs You` 聚合审批横幅： */
export function ApprovalBannerTray(props: ApprovalBannerTrayProps) {
  const { sessionKey, className, onJumpToSource, onDecided, onExpired, initialCards, botNameMap } =
    props;

  const initialCardsRef = useRef<readonly V3ApprovalCard[] | undefined>(initialCards);
  const onDecidedRef = useRef(onDecided);
  const onExpiredRef = useRef(onExpired);

  const mountedRef = useRef(true);
  const busyRef = useRef<Set<string>>(new Set());
  const notifiedExpiredRef = useRef<Set<string>>(new Set());

  const [cards, setCards] = useState<ApprovalCardWithOptimistic[]>(() =>
    mergeApprovalCards([], initialCards ?? []),
  );
  const cardsRef = useRef<readonly ApprovalCardWithOptimistic[]>(cards);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState(true);
  const [busyDecisions, setBusyDecisions] = useState<Record<string, string>>({});
  const [cardErrors, setCardErrors] = useState<Record<string, ApprovalCardError>>({});

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest props and card refs current for SSE and countdown callbacks
  useLayoutEffect(() => {
    initialCardsRef.current = initialCards;
    onDecidedRef.current = onDecided;
    onExpiredRef.current = onExpired;
    cardsRef.current = cards;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mounted lifecycle ref for async approval decision callbacks
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // —— 初始快照 + 实时订阅（三台 Mac 通过网关 SSE 同步同一份审批状态；断线期间 15s 降级轮询） ——
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Gateway approval cards SSE stream and cleans up on unmount
  useEffect(() => {
    setCards(mergeApprovalCards([], initialCardsRef.current ?? []));
    setBusyDecisions({});
    setCardErrors({});
    busyRef.current.clear();
    notifiedExpiredRef.current.clear();
    setNowMs(Date.now());
    if (!sessionKey) return;

    let disposed = false;
    let degraded = false;
    let degradedPollTimer: number | null = null;

    const applyIncoming = (payload: unknown) => {
      if (disposed) return;
      const incoming = extractApprovalCards(payload);
      if (incoming.length === 0) return;
      setCards((previous) => mergeApprovalCards(previous, incoming));
      setNowMs(Date.now());
    };
    const applySnapshot = (snapshot: readonly V3ApprovalCard[]) => {
      if (disposed) return;
      setCards((previous) => reconcileApprovalSnapshot(previous, snapshot));
      setNowMs(Date.now());
    };
    const refreshPending = () => {
      if (disposed) return;
      void listPendingApprovals(sessionKey).then(
        (list) => {
          applySnapshot(list);
        },
        () => undefined,
      );
    };
    const clearDegradedPollTimer = () => {
      if (degradedPollTimer === null) return;
      window.clearInterval(degradedPollTimer);
      degradedPollTimer = null;
    };
    const stopDegradedPolling = () => {
      degraded = false;
      clearDegradedPollTimer();
    };
    const scheduleDegradedPollTimer = () => {
      if (disposed || !degraded || degradedPollTimer !== null) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      degradedPollTimer = window.setInterval(() => {
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        refreshPending();
      }, DEGRADED_POLL_INTERVAL_MS);
    };
    const startDegradedPolling = () => {
      if (disposed) return;
      degraded = true;
      scheduleDegradedPollTimer();
    };
    const handleDegradedVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        clearDegradedPollTimer();
      } else if (degraded) {
        refreshPending();
        scheduleDegradedPollTimer();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleDegradedVisibilityChange);
    }

    refreshPending();

    let unsubscribe: (() => void) | null = null;
    try {
      unsubscribe = subscribeApprovalCards(
        sessionKey,
        (event) => {
          stopDegradedPolling();
          applyIncoming(event.approval);
        },
        {
          onOpen: () => {
            stopDegradedPolling();
          },
          onResync: (info) => {
            stopDegradedPolling();
            const parsed = extractResyncSnapshot(info);
            if (parsed.hasSnapshot) {
              applySnapshot(parsed.cards);
            } else {
              refreshPending();
            }
          },
          onError: () => {
            startDegradedPolling();
          },
        },
      );
    } catch {
      unsubscribe = null;
      startDegradedPolling();
    }

    return () => {
      disposed = true;
      stopDegradedPolling();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleDegradedVisibilityChange);
      }
      try {
        unsubscribe?.();
      } catch {
        // 取消订阅失败不应影响卸载。
      }
    };
  }, [sessionKey]);

  // [B02-001] Only tick while some raw-pending card carries a finite deadline:
  // cards inside the 6s grace window still need ticks to prune + notify, while
  // deadline-less cards have nothing to count down (the old timer keyed off
  // `hasRawPending` alone and spun forever when no deadline was finite).
  const hasTickingDeadline = cards.some(
    (card) => card.status === "pending" && Number.isFinite(card.expiresAtMs),
  );
  const soonestPendingExpiryMs = (() => {
    let soonest = Number.POSITIVE_INFINITY;
    for (const card of cards) {
      if (
        card.status === "pending" &&
        Number.isFinite(card.expiresAtMs) &&
        card.expiresAtMs < soonest
      ) {
        soonest = card.expiresAtMs;
      }
    }
    return soonest;
  })();

  // —— 自适应心跳：最近到期 >120s 放宽至 10s，进入最后 120s 切回 1s 读秒；隐藏标签页暂停并在切回可见时立刻对齐 Date.now() ——
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs 1s countdown timer while approval cards have ticking deadlines
  useEffect(() => {
    if (!hasTickingDeadline) return;
    let disposed = false;
    let timerId: number | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const runTick = (): number => {
      const tickNow = Date.now();
      setNowMs(tickNow);
      const newlyExpired: string[] = [];
      for (const card of cardsRef.current) {
        if (
          card.status === "pending" &&
          Number.isFinite(card.expiresAtMs) &&
          tickNow >= card.expiresAtMs + LOCAL_EXPIRY_GRACE_MS &&
          !notifiedExpiredRef.current.has(card.approvalId)
        ) {
          notifiedExpiredRef.current.add(card.approvalId);
          newlyExpired.push(card.approvalId);
        }
      }
      setCards((previous) => pruneStaleCards(previous, tickNow));
      if (newlyExpired.length > 0) {
        if (onExpiredRef.current) {
          onExpiredRef.current(newlyExpired);
        } else if (onDecidedRef.current) {
          for (const id of newlyExpired) {
            onDecidedRef.current(id, "expired");
          }
        }
      }
      return tickNow;
    };

    const scheduleNext = (referenceNowMs: number) => {
      clearTimer();
      if (disposed) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const delayMs = computeApprovalTickDelayMs(cardsRef.current, referenceNowMs);
      if (delayMs === null) return;
      timerId = window.setTimeout(() => {
        timerId = null;
        if (disposed) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        const tickNow = runTick();
        scheduleNext(tickNow);
      }, delayMs);
    };

    const handleVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        clearTimer();
      } else {
        const tickNow = runTick();
        scheduleNext(tickNow);
      }
    };

    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      const tickNow = Date.now();
      setNowMs(tickNow);
      scheduleNext(tickNow);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    return () => {
      disposed = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [hasTickingDeadline, soonestPendingExpiryMs]);

  // [B02-001] Keep rendering through the 6s "已过期" grace window: cards whose raw
  // status is still `pending` but whose effective status is `expired` stay in the
  const visibleCards = sortApprovalCards(
    cards.filter(
      (card) =>
        card.status === "pending" &&
        !(Number.isFinite(card.expiresAtMs) && nowMs >= card.expiresAtMs + LOCAL_EXPIRY_GRACE_MS),
    ),
  );

  const pendingCards = visibleCards.filter(
    (card) => getEffectiveApprovalStatus(card, nowMs) === "pending",
  );

  const graceCards = visibleCards.filter(
    (card) => getEffectiveApprovalStatus(card, nowMs) !== "pending",
  );

  const handleDecide = (card: V3ApprovalCard, decision: string) => {
    const approvalId = card?.approvalId;
    if (!approvalId || busyRef.current.has(approvalId)) return;
    if (getEffectiveApprovalStatus(card, Date.now()) !== "pending") return;

    busyRef.current.add(approvalId);
    setBusyDecisions((previous) => ({ ...previous, [approvalId]: decision }));
    setCardErrors((previous) => omitRecordKey(previous, approvalId));

    void (async () => {
      try {
        const result = await decideV3Approval(approvalId, {
          decision,
          expectedRequestBinding: card.requestBinding,
          resolvedRole: OPERATOR_UI_ROLE,
        });
        if (!mountedRef.current) return;
        const { card: nextCard, error: errorMessage } = resolveDecisionResult(
          result,
          card,
          decision,
        );
        if (nextCard) {
          setCards((previous) => mergeApprovalCards(previous, [nextCard]));
          setNowMs(Date.now());
        }
        if (errorMessage) {
          setCardErrors((previous) => ({
            ...previous,
            [approvalId]: { message: errorMessage, decision },
          }));
        } else {
          onDecided?.(approvalId, decision);
        }
      } catch (error) {
        if (!mountedRef.current) return;
        const conflictApproval = extractConflictApprovalFromError(error);
        if (conflictApproval) {
          setCards((previous) => mergeApprovalCards(previous, [conflictApproval]));
          setNowMs(Date.now());
          if (conflictApproval.status !== "pending") {
            setCardErrors((previous) => omitRecordKey(previous, approvalId));
            onDecided?.(approvalId, conflictApproval.decision ?? conflictApproval.status);
            return;
          }
        }
        setCardErrors((previous) => ({
          ...previous,
          [approvalId]: { message: describeDecisionError(error), decision },
        }));
      }
    })().finally(() => {
      busyRef.current.delete(approvalId);
      if (mountedRef.current) {
        setBusyDecisions((previous) => omitRecordKey(previous, approvalId));
      }
    });
  };

  const pendingCount = pendingCards.length;
  const graceCount = graceCards.length;
  // [B02-001] Stay mounted while cards are pending OR inside the 6s expired grace
  // window; only unmount once pruneStaleCards has emptied the queue.
  if (visibleCards.length === 0) return null;

  const soonestPending = pendingCards[0];
  const collapsedTtl = soonestPending ? formatRemainingTtl(soonestPending.expiresAtMs, nowMs) : "";
  const collapsedUrgent = Boolean(
    soonestPending &&
    Number.isFinite(soonestPending.expiresAtMs) &&
    soonestPending.expiresAtMs - nowMs <= URGENT_TTL_THRESHOLD_MS,
  );

  return (
    <section
      data-w9-approval-tray="true"
      data-session-key={sessionKey}
      aria-label="待确认审批"
      className={cn("w-full", className)}
    >
      <div className="overflow-hidden rounded-xl border border-warning/35 bg-warning-surface shadow-sm backdrop-blur-sm  ">
        <button
          type="button"
          data-approval-banner-toggle="true"
          onClick={() => setExpanded((value) => !value)}
          aria-expanded={expanded}
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-warning/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-inset"
        >
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning-foreground ">
            <ShieldAlertIcon className="size-3.5" />
          </span>
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <span className="font-semibold text-xs text-warning-foreground tracking-tight ">
              待你确认
            </span>
            <span aria-hidden="true" className="text-warning-foreground/70 ">
              ·
            </span>
            <span className="text-warning-foreground/90 text-xs ">
              {pendingCount > 0 ? `${pendingCount} 项待确认` : `${graceCount} 项已过期`}
            </span>
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2">
            {!expanded && soonestPending ? (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-2xs tabular-nums",
                  collapsedUrgent
                    ? "bg-destructive/10 text-destructive-foreground "
                    : "bg-warning/10 text-warning-foreground ",
                )}
              >
                <ClockIcon className="size-3" />
                <span>{collapsedTtl}</span>
              </span>
            ) : null}
            <span className="inline-flex items-center gap-0.5 text-2xs text-warning-foreground/80 ">
              <span>{expanded ? "收起" : "展开"}</span>
              <ChevronDownIcon
                className={cn("size-3.5 transition-transform", expanded && "rotate-180")}
              />
            </span>
          </span>
        </button>

        {expanded ? (
          <div
            data-approval-queue="true"
            className="max-h-[min(70vh,36rem)] space-y-2 overflow-y-auto border-warning/20 border-t px-2.5 py-2.5"
          >
            {visibleCards.map((card) => {
              const cardError = cardErrors[card.approvalId];
              return (
                <ApprovalCardItem
                  key={card.approvalId}
                  card={card}
                  nowMs={nowMs}
                  pendingDecision={busyDecisions[card.approvalId] ?? null}
                  error={cardError?.message ?? null}
                  onDecide={handleDecide}
                  onRetry={
                    cardError
                      ? () => {
                          handleDecide(card, cardError.decision);
                        }
                      : undefined
                  }
                  onJumpToSource={onJumpToSource}
                  botNameMap={botNameMap}
                />
              );
            })}
          </div>
        ) : null}
      </div>
    </section>
  );
}

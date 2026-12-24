/**
 * Pure logic for the sidebar vertical insight carousel (Activity / GitHub / Usage).
 *
 * Keeps all carousel index math, keyboard/wheel/swipe gesture rules, GitHub payload parsing,
 * and Usage SVG curve geometry framework-free so every edge case can be exhaustively unit-tested.
 */

import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { DailyTotals } from "@t3tools/shared/usageMerge";

import {
  activityHeatmapWindowStart,
  addLocalDays,
  dateFromLocalKey,
  formatHeatmapDay,
  HEATMAP_DAYS_PER_WEEK,
  HEATMAP_WEEKS,
  levelForCount,
  localDateKey,
  startOfLocalDay,
  type HeatmapDay,
  type HeatmapLevel,
} from "./activityHeatmap.logic";

export type SidebarInsightSlideId = "activity" | "github" | "usage";
export type SidebarUsageMetric = "tokens" | "cost";

export interface SidebarInsightSlideMeta {
  readonly id: SidebarInsightSlideId;
  readonly label: string;
}

export const SIDEBAR_INSIGHT_SLIDES: ReadonlyArray<SidebarInsightSlideMeta> = [
  { id: "activity", label: "Activity" },
  { id: "github", label: "GitHub" },
  { id: "usage", label: "Usage" },
];

export const INSIGHT_SLIDE_STORAGE_KEY = "w9bots:sidebar-insight-slide:v1";
export const GITHUB_USERNAME_STORAGE_KEY = "w9bots:sidebar-github-username:v1";
export const GITHUB_CACHE_STORAGE_KEY_PREFIX = "w9bots:sidebar-github-cache:v1:";
export const USAGE_METRIC_STORAGE_KEY = "w9bots:sidebar-usage-metric:v1";

/** Default daily window for the sidebar Usage curve (matches Usage page default). */
export const SIDEBAR_USAGE_WINDOW_DAYS = 30;
/** Public GitHub contributions API cache TTL (respects 10 req / 10s rate limit). */
export const GITHUB_CACHE_TTL_MS = 60 * 60 * 1000;

/** Gesture tuning constants. */
export const WHEEL_STEP_THRESHOLD_PX = 36;
export const WHEEL_COOLDOWN_MS = 320;
export const WHEEL_IDLE_RESET_MS = 180;
export const SWIPE_MIN_DISTANCE_PX = 28;
export const SWIPE_VERTICAL_RATIO = 1.2;

const VALID_SLIDE_IDS = new Set<string>(SIDEBAR_INSIGHT_SLIDES.map((slide) => slide.id));
const GITHUB_USERNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Clamps a slide index to `[0, count - 1]` (or `0` when empty). */
export function clampCarouselIndex(index: number, count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const max = Math.trunc(count) - 1;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(0, Math.trunc(index)), max);
}

/** Steps the active slide by `delta`; clamps at boundaries unless `loop` is explicitly true. */
export function stepCarouselIndex(
  currentIndex: number,
  delta: number,
  count: number,
  options: { readonly loop?: boolean } = {},
): number {
  if (!Number.isFinite(count) || count <= 0) return 0;
  const total = Math.trunc(count);
  const current = clampCarouselIndex(currentIndex, total);
  if (!Number.isFinite(delta) || delta === 0) return current;
  const raw = current + Math.trunc(delta);
  if (options.loop === true) {
    return ((raw % total) + total) % total;
  }
  return clampCarouselIndex(raw, total);
}

/**
 * Resolves the target slide index for vertical carousel keyboard navigation.
 * Returns `null` when `key` is not a vertical carousel navigation key.
 */
export function nextCarouselIndexForKey(
  currentIndex: number,
  key: string,
  count: number,
  options: { readonly loop?: boolean } = {},
): number | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const total = Math.trunc(count);
  switch (key) {
    case "ArrowUp":
      return stepCarouselIndex(currentIndex, -1, total, options);
    case "ArrowDown":
      return stepCarouselIndex(currentIndex, 1, total, options);
    case "Home":
      return 0;
    case "End":
      return total - 1;
    default:
      return null;
  }
}

export function parseStoredSlideId(raw: string | null | undefined): SidebarInsightSlideId {
  if (typeof raw !== "string") return "activity";
  const trimmed = raw.trim().toLowerCase();
  return VALID_SLIDE_IDS.has(trimmed) ? (trimmed as SidebarInsightSlideId) : "activity";
}

export function slideIndexForId(
  slides: ReadonlyArray<Pick<SidebarInsightSlideMeta, "id">>,
  id: string,
): number {
  const found = slides.findIndex((slide) => slide.id === id);
  return found >= 0 ? found : 0;
}

export function parseStoredUsageMetric(raw: string | null | undefined): SidebarUsageMetric {
  return raw?.trim().toLowerCase() === "cost" ? "cost" : "tokens";
}

/** Validates and normalizes a GitHub username; returns `null` when empty or unsafe. */
export function sanitizeGitHubUsername(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!GITHUB_USERNAME_PATTERN.test(cleaned)) return null;
  return cleaned;
}

/** Normalizes WheelEvent `deltaY` across pixel (0), line (1), and page (2) delta modes. */
export function normalizeWheelDeltaY(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  if (deltaMode === 1) return deltaY * 16;
  if (deltaMode === 2) return deltaY * 100;
  return deltaY;
}

export interface WheelGestureState {
  readonly accumulatedY: number;
  readonly lastEventMs: number;
  readonly cooldownUntilMs: number;
}

export const INITIAL_WHEEL_GESTURE_STATE: WheelGestureState = Object.freeze({
  accumulatedY: 0,
  lastEventMs: 0,
  cooldownUntilMs: 0,
});

export interface WheelGestureInput {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  readonly ctrlKey?: boolean | undefined;
  readonly nowMs: number;
  readonly currentIndex: number;
  readonly count: number;
}

export interface WheelGestureOutcome {
  readonly nextState: WheelGestureState;
  readonly delta: -1 | 0 | 1;
  readonly shouldPreventDefault: boolean;
}

/**
 * Pure wheel/trackpad gesture state machine:
 * - ignores pinch-zoom (`ctrlKey`) and predominantly horizontal trackpad scrolls
 * - swallows macOS inertial tail events during cooldown so one flick moves exactly one slide
 * - passes through boundary scrolls (up on first slide / down on last slide) outside cooldown
 */
export function processWheelGesture(
  state: WheelGestureState,
  input: WheelGestureInput,
): WheelGestureOutcome {
  const { deltaX, deltaY, deltaMode, ctrlKey, nowMs, currentIndex, count } = input;
  if (ctrlKey === true || !Number.isFinite(count) || count <= 1) {
    return { nextState: state, delta: 0, shouldPreventDefault: false };
  }

  const dy = normalizeWheelDeltaY(deltaY, deltaMode);
  const dx = normalizeWheelDeltaY(deltaX, deltaMode);
  if (dy === 0 || Math.abs(dx) > Math.abs(dy)) {
    return { nextState: state, delta: 0, shouldPreventDefault: false };
  }

  if (nowMs < state.cooldownUntilMs) {
    return {
      nextState: {
        accumulatedY: 0,
        lastEventMs: nowMs,
        cooldownUntilMs: state.cooldownUntilMs,
      },
      delta: 0,
      shouldPreventDefault: true,
    };
  }

  const clamped = clampCarouselIndex(currentIndex, count);
  const atBoundary = (dy < 0 && clamped === 0) || (dy > 0 && clamped === Math.trunc(count) - 1);
  if (atBoundary) {
    return {
      nextState: {
        accumulatedY: 0,
        lastEventMs: nowMs,
        cooldownUntilMs: 0,
      },
      delta: 0,
      shouldPreventDefault: false,
    };
  }

  const idleExpired = nowMs - state.lastEventMs > WHEEL_IDLE_RESET_MS;
  const reversed = state.accumulatedY !== 0 && state.accumulatedY * dy < 0;
  const baseAcc = idleExpired || reversed ? 0 : state.accumulatedY;
  const nextAcc = baseAcc + dy;

  if (Math.abs(nextAcc) >= WHEEL_STEP_THRESHOLD_PX) {
    return {
      nextState: {
        accumulatedY: 0,
        lastEventMs: nowMs,
        cooldownUntilMs: nowMs + WHEEL_COOLDOWN_MS,
      },
      delta: nextAcc > 0 ? 1 : -1,
      shouldPreventDefault: true,
    };
  }

  return {
    nextState: {
      accumulatedY: nextAcc,
      lastEventMs: nowMs,
      cooldownUntilMs: 0,
    },
    delta: 0,
    shouldPreventDefault: true,
  };
}

/**
 * Resolves a completed vertical touch/pointer swipe:
 * - Swipe UP (`dy < 0`) advances to the next slide (`+1`).
 * - Swipe DOWN (`dy > 0`) returns to the previous slide (`-1`).
 * - Horizontal or too-short drags return `0`.
 */
export function resolveVerticalSwipeDelta(dx: number, dy: number): -1 | 0 | 1 {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return 0;
  const absY = Math.abs(dy);
  const absX = Math.abs(dx);
  if (absY < SWIPE_MIN_DISTANCE_PX) return 0;
  if (absY < absX * SWIPE_VERTICAL_RATIO) return 0;
  return dy < 0 ? 1 : -1;
}

/** Softly clamps live vertical drag feedback with rubber-band resistance at carousel ends. */
export function clampDragPreviewOffset(
  dy: number,
  currentIndex: number,
  count: number,
  maxOffsetPx = 24,
): number {
  if (!Number.isFinite(dy) || count <= 1) return 0;
  const clamped = clampCarouselIndex(currentIndex, count);
  const pushingPastStart = dy > 0 && clamped === 0;
  const pushingPastEnd = dy < 0 && clamped === Math.trunc(count) - 1;
  const damped = pushingPastStart || pushingPastEnd ? dy * 0.22 : dy * 0.55;
  return Math.max(-maxOffsetPx, Math.min(maxOffsetPx, damped));
}

// ---------------------------------------------------------------------------
// GitHub 20-week contribution heatmap pure logic
// ---------------------------------------------------------------------------

export interface GitHubContributionEntry {
  readonly date: string;
  readonly count: number;
  readonly level?: HeatmapLevel | undefined;
}

export interface ParsedGitHubPayload {
  readonly username: string | null;
  readonly updatedAt: string | null;
  readonly entries: ReadonlyArray<GitHubContributionEntry>;
}

export interface GitHubHeatmapModel {
  readonly weeks: ReadonlyArray<ReadonlyArray<HeatmapDay>>;
  readonly days: ReadonlyArray<HeatmapDay>;
  readonly totalContributions: number;
  readonly activeDays: number;
  readonly todayKey: string;
  readonly rangeStartKey: string;
  readonly rangeEndKey: string;
}

function asHeatmapLevel(raw: unknown): HeatmapLevel | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return undefined;
  if (raw < 0 || raw > 4) return undefined;
  return raw as HeatmapLevel;
}

/**
 * Safely parses either same-origin `/github-activity.json` (`{ username?, days | contributions }`)
 * or public contributions API (`{ total, contributions }`). Returns `null` on invalid payloads.
 */
export function parseGitHubPayload(raw: unknown): ParsedGitHubPayload | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const list = Array.isArray(record.contributions)
    ? record.contributions
    : Array.isArray(record.days)
      ? record.days
      : null;
  if (list === null) return null;

  const entries: GitHubContributionEntry[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const date = typeof row.date === "string" ? row.date.trim() : "";
    if (!DATE_KEY_PATTERN.test(date)) continue;
    const rawCount = typeof row.count === "number" && Number.isFinite(row.count) ? row.count : 0;
    const count = Math.max(0, Math.trunc(rawCount));
    const level = asHeatmapLevel(row.level);
    entries.push(level === undefined ? { date, count } : { date, count, level });
  }

  return {
    username: sanitizeGitHubUsername(typeof record.username === "string" ? record.username : null),
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
    entries,
  };
}

/** Builds a 20-week GitHub contribution heatmap aligned to the exact same local Sun–Sat window. */
export function buildGitHubHeatmapModel(
  entries: ReadonlyArray<GitHubContributionEntry>,
  now: Date | string | number = new Date(),
): GitHubHeatmapModel {
  const reference = now instanceof Date ? now : new Date(now);
  const today = startOfLocalDay(Number.isNaN(reference.getTime()) ? new Date() : reference);
  const todayKey = localDateKey(today);
  const windowStart = activityHeatmapWindowStart(today);
  const startKey = localDateKey(windowStart);

  const byDate = new Map<string, { count: number; level?: HeatmapLevel | undefined }>();
  for (const entry of entries) {
    if (!DATE_KEY_PATTERN.test(entry.date)) continue;
    if (entry.date < startKey || entry.date > todayKey) continue;
    const count = Number.isFinite(entry.count) ? Math.max(0, Math.trunc(entry.count)) : 0;
    const prev = byDate.get(entry.date);
    if (prev === undefined) {
      byDate.set(entry.date, { count, level: entry.level });
    } else {
      const mergedCount = prev.count + count;
      byDate.set(entry.date, {
        count: mergedCount,
        level:
          prev.level !== undefined && entry.level !== undefined
            ? (Math.max(prev.level, entry.level) as HeatmapLevel)
            : levelForCount(mergedCount),
      });
    }
  }

  const weeks: HeatmapDay[][] = [];
  const days: HeatmapDay[] = [];
  let totalContributions = 0;
  let activeDays = 0;

  for (let weekIndex = 0; weekIndex < HEATMAP_WEEKS; weekIndex++) {
    const week: HeatmapDay[] = [];
    for (let dayIndex = 0; dayIndex < HEATMAP_DAYS_PER_WEEK; dayIndex++) {
      const date = addLocalDays(windowStart, weekIndex * 7 + dayIndex);
      const key = localDateKey(date);
      const isFuture = key > todayKey;
      const stored = isFuture ? undefined : byDate.get(key);
      const count = stored?.count ?? 0;
      const level: HeatmapLevel = isFuture
        ? 0
        : stored?.level !== undefined
          ? count === 0
            ? 0
            : stored.level
          : levelForCount(count);
      if (count > 0) {
        totalContributions += count;
        activeDays += 1;
      }
      const day: HeatmapDay = {
        key,
        date,
        weekIndex,
        dayIndex,
        count,
        level,
        isToday: key === todayKey,
        isFuture,
      };
      week.push(day);
      days.push(day);
    }
    weeks.push(week);
  }

  const lastDay = days[days.length - 1]!;
  return {
    weeks,
    days,
    totalContributions,
    activeDays,
    todayKey,
    rangeStartKey: startKey,
    rangeEndKey: lastDay.key,
  };
}

export function contributionCountLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return `${safe} ${safe === 1 ? "contribution" : "contributions"}`;
}

export function githubDayTooltip(day: Pick<HeatmapDay, "date" | "count">): string {
  return `${formatHeatmapDay(day.date)} · ${contributionCountLabel(day.count)}`;
}

export function githubSummaryLabel(totalContributions: number): string {
  return `${contributionCountLabel(totalContributions)} · ${HEATMAP_WEEKS} weeks`;
}

// ---------------------------------------------------------------------------
// Usage daily curve pure logic (mirrors T3 UsagePage / UsageProviderChart口径)
// ---------------------------------------------------------------------------

export interface CompactUsageDayPoint {
  readonly day: string;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly value: number;
  readonly x: number;
  readonly y: number;
  readonly xPercent: number;
  readonly yPercent: number;
}

export interface CompactUsageChartModel {
  readonly points: ReadonlyArray<CompactUsageDayPoint>;
  readonly totalTokens: number;
  readonly totalCostUsd: number;
  readonly peakValue: number;
  readonly activeDays: number;
  readonly linePath: string;
  readonly areaPath: string;
  readonly viewWidth: number;
  readonly viewHeight: number;
}

const CHART_VIEW_WIDTH = 260;
const CHART_VIEW_HEIGHT = 76;
const CHART_PAD_TOP = 8;
const CHART_PAD_BOTTOM = 4;

interface XYPoint {
  readonly x: number;
  readonly y: number;
}

function monotoneTangents(points: readonly XYPoint[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let i = 0; i < count - 1; i += 1) {
    const dx = points[i + 1]!.x - points[i]!.x;
    const dy = points[i + 1]!.y - points[i]!.y;
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let i = 1; i < count - 1; i += 1) {
    const prev = slopes[i - 1] ?? 0;
    const next = slopes[i] ?? 0;
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2;
  }

  for (let i = 0; i < count - 1; i += 1) {
    const slope = slopes[i] ?? 0;
    if (slope === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const a = (tangents[i] ?? 0) / slope;
    const b = (tangents[i + 1] ?? 0) / slope;
    const magSq = a * a + b * b;
    if (magSq > 9) {
      const scale = 3 / Math.sqrt(magSq);
      tangents[i] = scale * a * slope;
      tangents[i + 1] = scale * b * slope;
    }
  }
  return tangents;
}

function buildSmoothCurvePath(points: readonly XYPoint[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const only = points[0]!;
    return `M0,${only.y.toFixed(2)} L${CHART_VIEW_WIDTH},${only.y.toFixed(2)}`;
  }
  const tangents = monotoneTangents(points);
  let path = `M${points[0]!.x.toFixed(2)},${points[0]!.y.toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i]!;
    const to = points[i + 1]!;
    const dx = to.x - from.x;
    const c1x = from.x + dx / 3;
    const c1y = from.y + ((tangents[i] ?? 0) * dx) / 3;
    const c2x = to.x - dx / 3;
    const c2y = to.y - ((tangents[i + 1] ?? 0) * dx) / 3;
    path += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${to.x.toFixed(2)},${to.y.toFixed(2)}`;
  }
  return path;
}

/**
 * Builds the compact Usage SVG area/line curve model directly from T3's `DailyTotals` series.
 * Missing days in `days` are zero-filled so the curve always aligns with `/usage` page buckets.
 */
export function buildCompactUsageChartModel(
  days: ReadonlyArray<string>,
  daily: ReadonlyArray<Pick<DailyTotals, "day" | "totalTokens" | "costUsd">>,
  metric: SidebarUsageMetric,
): CompactUsageChartModel {
  const byDay = new Map<string, { totalTokens: number; costUsd: number }>();
  for (const row of daily) {
    const totalTokens = Number.isFinite(row.totalTokens) ? Math.max(0, row.totalTokens) : 0;
    const costUsd = Number.isFinite(row.costUsd) ? Math.max(0, row.costUsd) : 0;
    byDay.set(row.day, { totalTokens, costUsd });
  }

  let totalTokens = 0;
  let totalCostUsd = 0;
  let peakValue = 0;
  let activeDays = 0;

  const rawPoints = days.map((day) => {
    const entry = byDay.get(day);
    const tokens = entry?.totalTokens ?? 0;
    const cost = entry?.costUsd ?? 0;
    const value = metric === "cost" ? cost : tokens;
    totalTokens += tokens;
    totalCostUsd += cost;
    if (value > peakValue) peakValue = value;
    if (tokens > 0 || cost > 0) activeDays += 1;
    return { day, totalTokens: tokens, costUsd: cost, value };
  });

  const baselineY = CHART_VIEW_HEIGHT - CHART_PAD_BOTTOM;
  const usableHeight = CHART_VIEW_HEIGHT - CHART_PAD_TOP - CHART_PAD_BOTTOM;
  const count = rawPoints.length;
  const stepX = count < 2 ? 0 : CHART_VIEW_WIDTH / (count - 1);

  const points: CompactUsageDayPoint[] = rawPoints.map((entry, index) => {
    const x = count === 1 ? CHART_VIEW_WIDTH / 2 : index * stepX;
    const y =
      peakValue <= 0
        ? baselineY
        : baselineY - (entry.value / peakValue) * usableHeight;
    return {
      ...entry,
      x,
      y,
      xPercent: (x / CHART_VIEW_WIDTH) * 100,
      yPercent: (y / CHART_VIEW_HEIGHT) * 100,
    };
  });

  const linePath = buildSmoothCurvePath(points);
  const areaPath =
    linePath === "" || peakValue <= 0
      ? ""
      : `${linePath} L${CHART_VIEW_WIDTH},${baselineY.toFixed(2)} L0,${baselineY.toFixed(2)} Z`;

  return {
    points,
    totalTokens,
    totalCostUsd,
    peakValue,
    activeDays,
    linePath,
    areaPath,
    viewWidth: CHART_VIEW_WIDTH,
    viewHeight: CHART_VIEW_HEIGHT,
  };
}

/** Tooltip text for one Usage day: `Dec 24, 2026 · 1.2M · $2.40`. */
export function usageDayTooltip(
  point: Pick<CompactUsageDayPoint, "day" | "totalTokens" | "costUsd">,
): string {
  const parsed = dateFromLocalKey(point.day);
  const dateLabel = parsed !== null ? formatHeatmapDay(parsed) : point.day;
  return `${dateLabel} · ${formatTokens(point.totalTokens)} · ${formatUsd(point.costUsd)}`;
}

/** Header meta summary for Usage slide: `12.4M · 30d` or `$18.40 · 30d`. */
export function usageSummaryLabel(
  totalTokens: number,
  totalCostUsd: number,
  metric: SidebarUsageMetric,
  windowDays = SIDEBAR_USAGE_WINDOW_DAYS,
): string {
  const primary = metric === "cost" ? formatUsd(totalCostUsd) : formatTokens(totalTokens);
  return `${primary} · ${windowDays}d`;
}

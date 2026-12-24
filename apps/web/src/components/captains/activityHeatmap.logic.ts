/**
 * Pure date/grid logic for the sidebar Activity heatmap (20 weeks × 7 days, GitHub style).
 *
 * Everything here works in the *local* calendar: days are bucketed and rendered by the
 * viewer's local timezone (`YYYY-MM-DD` keys built from local getFullYear/getMonth/getDate).
 */

import {
  isListedThreadLineage,
  type OrchestrationV2AppThreadLineage,
} from "@t3tools/contracts";
import {
  filterVisibleThreadListThreads,
  type VisibleThreadListThread,
} from "@t3tools/client-runtime/state/thread-list";

export const HEATMAP_WEEKS = 20;
export const HEATMAP_DAYS_PER_WEEK = 7;
export const HEATMAP_COLLAPSED_STORAGE_KEY = "w9bots:activity-heatmap-collapsed:v1";
/** Page size for the read-only older-settled backfill (contract maximum is 50). */
export const HEATMAP_OLDER_PAGE_LIMIT = 50;
/** Hard stop for the older-settled backfill: 60 pages × 50 rows = 3,000 rows per environment. */
export const HEATMAP_OLDER_MAX_PAGES = 60;

/** Minimum daily thread count needed for levels 1, 2, 3 and 4 (anything above the last is 4). */
export const LEVEL_THRESHOLDS = [1, 2, 4, 7] as const;

export type HeatmapLevel = 0 | 1 | 2 | 3 | 4;

export interface HeatmapDay {
  /** Local calendar date key, `YYYY-MM-DD`. */
  readonly key: string;
  /** Local midnight of the day. */
  readonly date: Date;
  /** 0 = oldest (leftmost) week, 19 = the current week (rightmost). */
  readonly weekIndex: number;
  /** 0 = Sunday … 6 = Saturday (top to bottom). */
  readonly dayIndex: number;
  readonly count: number;
  readonly level: HeatmapLevel;
  readonly isToday: boolean;
  readonly isFuture: boolean;
}

export interface ActivityHeatmapModel {
  /** `[weekIndex][dayIndex]`; weeks are columns, days are rows. */
  readonly weeks: ReadonlyArray<ReadonlyArray<HeatmapDay>>;
  /** The same 140 cells in column-major order (week by week). */
  readonly days: ReadonlyArray<HeatmapDay>;
  /** Threads created inside the window up to and including today. */
  readonly totalThreads: number;
  /** Days in the window (up to today) with at least one thread. */
  readonly activeDays: number;
  readonly todayKey: string;
  readonly rangeStartKey: string;
  readonly rangeEndKey: string;
}

/**
 * Minimal thread shape the heatmap reads. Threads are counted by `createdAt` regardless of
 * settled/pinned state. Soft-deleted rows and archived rows are skipped (archived rows are
 * outside the sidebar's settled/listed counts), as are subagents, side chats and delegated
 * tasks so the heatmap shares the sidebar's top-level listing scope.
 */
export interface HeatmapHandoffLike {
  readonly state?: string | null;
  readonly environmentId?: string | null;
  readonly threadId?: string | null;
}

export interface HeatmapThreadLike {
  readonly id?: string | null;
  readonly environmentId?: string | null;
  readonly projectId?: string | null;
  readonly createdAt?: string | null;
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
  readonly lineage?: Partial<OrchestrationV2AppThreadLineage> | null;
  readonly delegatedFrom?: unknown;
  readonly handoff?: HeatmapHandoffLike | null;
}

const MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const DATE_KEY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad2 = (value: number): string => (value < 10 ? `0${value}` : `${value}`);

function asDate(input: Date | string | number): Date {
  return input instanceof Date ? input : new Date(input);
}

/** Local calendar date key (`YYYY-MM-DD`) for an instant. */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Today's local calendar date key for a Date, epoch milliseconds or ISO timestamp. */
export function todayKeyFor(now: Date | string | number = new Date()): string {
  return localDateKey(asDate(now));
}

/** Parses a `YYYY-MM-DD` key into local midnight, or `null` when it is not a real date. */
export function dateFromLocalKey(key: string): Date | null {
  const match = DATE_KEY_PATTERN.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

/** Local midnight of the given instant. */
export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** Local midnight of the Sunday that starts the week containing `date`. */
export function startOfLocalWeek(date: Date): Date {
  const day = startOfLocalDay(date);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - day.getDay());
}

/** Adds whole local calendar days (DST-safe: month/day overflow is normalized by Date). */
export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** Maps a day's thread count onto the five-level intensity scale (0 = none). */
export function levelForCount(count: number): HeatmapLevel {
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (count >= LEVEL_THRESHOLDS[3]) return 4;
  if (count >= LEVEL_THRESHOLDS[2]) return 3;
  if (count >= LEVEL_THRESHOLDS[1]) return 2;
  return 1;
}

function parseTimestamp(value: string | null | undefined): Date | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Local midnight of the first day in the 20-week window that ends with `anchor`'s week. */
export function activityHeatmapWindowStart(anchor: Date): Date {
  return addLocalDays(
    startOfLocalWeek(anchor),
    -(HEATMAP_WEEKS - 1) * HEATMAP_DAYS_PER_WEEK,
  );
}

/**
 * Whether a thread belongs in the heatmap: top-level listed threads only. Mirrors the
 * older-settled server query (`deletedAt`/`archivedAt` null, listed lineage, no
 * `delegatedFrom`) and the sidebar's settled count so live and backfilled rows agree.
 */
export function isCountableHeatmapThread(thread: HeatmapThreadLike | null | undefined): boolean {
  if (!thread) return false;
  if (thread.deletedAt != null) return false;
  if (thread.archivedAt != null) return false;
  if (thread.delegatedFrom != null) return false;
  if (thread.lineage != null && !isListedThreadLineage(thread.lineage as OrchestrationV2AppThreadLineage)) {
    return false;
  }
  return true;
}

/**
 * Merges live shells with backfilled older settled rows. Rows are keyed by
 * `${environmentId}:${id}`; live rows win. Both sides pass the same top-level filter.
 */
export function mergeActivityHeatmapThreads<
  T extends HeatmapThreadLike & { readonly id: string; readonly environmentId: string },
>(live: ReadonlyArray<T>, older: ReadonlyArray<T>): ReadonlyArray<T> {
  const byKey = new Map<string, T>();
  for (const thread of live) {
    if (!isCountableHeatmapThread(thread)) continue;
    byKey.set(`${thread.environmentId}:${thread.id}`, thread);
  }
  for (const thread of older) {
    if (!isCountableHeatmapThread(thread)) continue;
    const key = `${thread.environmentId}:${thread.id}`;
    if (!byKey.has(key)) byKey.set(key, thread);
  }
  return [...byKey.values()];
}

export interface HeatmapScopeOptions {
  /**
   * Sidebar project scope keys (`environmentId:projectId`). `null`/omitted lists every project,
   * matching `filterVisibleThreadListThreads`; a set restricts rows to the scoped projects.
   */
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  /** Tasks linked environments run for a listed thread; they stay under their parent. */
  readonly delegatedUnderParent?: ReadonlySet<string> | undefined;
}

/**
 * Applies the sidebar's own thread-list visibility rules to an already merged heatmap thread
 * set: top-level listed rows only, the optional project scope, delegated-under-parent tasks,
 * and departed handoff copies whose continuation is also listed (so one conversation is never
 * counted twice). Returns the original thread references.
 */
export function filterVisibleHeatmapThreads<
  T extends HeatmapThreadLike & { readonly id: string; readonly environmentId: string },
>(
  threads: ReadonlyArray<T>,
  scope: HeatmapScopeOptions = {},
): ReadonlyArray<T> {
  const originals = new Map<object, T>();
  const wrappers = threads.map((thread) => {
    const wrapper = {
      ...thread,
      archivedAt: thread.archivedAt ?? null,
      projectId: thread.projectId ?? "",
      lineage:
        thread.lineage ?? {
          rootThreadId: thread.id,
          parentThreadId: null,
          relationshipToParent: null,
        },
    };
    originals.set(wrapper, thread);
    return wrapper;
  });
  const visible = filterVisibleThreadListThreads(
    wrappers as unknown as ReadonlyArray<VisibleThreadListThread>,
    {
      ...(scope.scopedProjectKeys == null
        ? {}
        : { scopedProjectKeys: scope.scopedProjectKeys }),
      ...(scope.delegatedUnderParent === undefined
        ? {}
        : { delegatedUnderParent: scope.delegatedUnderParent }),
    },
  );
  return visible.map((wrapper) => originals.get(wrapper) ?? (wrapper as unknown as T));
}

/**
 * Final heatmap input for the sidebar: live shells + backfilled older rows, restricted to the
 * environments the sidebar's environment filter leaves visible, then filtered through the same
 * visible-thread-list rules (project scope, delegated tasks, departed handoff copies).
 */
export function heatmapThreadsForHeatmap<
  T extends HeatmapThreadLike & { readonly id: string; readonly environmentId: string },
>(
  live: ReadonlyArray<T>,
  older: ReadonlyArray<T>,
  excludedEnvironmentIds: ReadonlyArray<string>,
  scope: HeatmapScopeOptions = {},
): ReadonlyArray<T> {
  const excluded = new Set(excludedEnvironmentIds);
  const visibleInEnvironment = <R extends { readonly environmentId: string }>(thread: R) =>
    !excluded.has(thread.environmentId);
  const merged = mergeActivityHeatmapThreads(
    excluded.size === 0 ? live : live.filter(visibleInEnvironment),
    excluded.size === 0 ? older : older.filter(visibleInEnvironment),
  );
  return filterVisibleHeatmapThreads(merged, scope);
}

/** Minimal shape of `olderSettledAtom(environmentId)` needed for cache invalidation. */
export interface OlderSettledCountsLike<K extends string = string> {
  readonly before: string;
  readonly counts: ReadonlyMap<K, number>;
}

/**
 * Version fingerprint of an environment's older-settled cut: its `before` cursor plus the
 * project counts (sorted by project id, restricted to `projectIds` when scoped). Any archived,
 * unsettled or newly older-settled thread that changes the counts changes this fingerprint, so
 * query and completed-result caches built with it refetch instead of serving stale rows.
 */
export function olderSettledFingerprint<K extends string>(
  older: OlderSettledCountsLike<K> | null,
  projectIds?: ReadonlyArray<K> | null,
): string {
  if (older === null) return "none";
  const scope = projectIds == null ? null : new Set<string>(projectIds);
  const counts = [...older.counts.entries()]
    .filter(([projectId]) => scope === null || scope.has(projectId))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([projectId, count]) => [projectId as string, count] as const);
  return JSON.stringify([older.before, counts]);
}

export interface OlderSettledSourceKey {
  readonly environmentId: string;
  readonly generation: number;
  readonly before: string;
  readonly projectIds: ReadonlyArray<string> | null;
  readonly fingerprint: string;
}

/**
 * Stable cache key for a heatmap older-settled read set: window start plus each environment's
 * generation, cut, project scope and counts fingerprint. The fingerprint is part of the key so
 * thread state changes (archive, unsettle, new older settled row) invalidate completed results.
 */
export function olderSettledCacheKey(
  windowStartMs: number,
  sources: ReadonlyArray<OlderSettledSourceKey>,
): string {
  return JSON.stringify([
    windowStartMs,
    [...sources]
      .sort((left, right) => left.environmentId.localeCompare(right.environmentId))
      .map((source) => [
        source.environmentId,
        source.generation,
        source.before,
        source.projectIds === null ? null : [...source.projectIds].sort(),
        source.fingerprint,
      ]),
  ]);
}

export type OlderSettledStopReason =
  | "empty-page"
  | "short-page"
  | "max-pages"
  | "missing-settled-at"
  | "before-window"
  | "duplicate-cursor";

export interface OlderSettledCursorLike {
  readonly settledAt: string;
  readonly threadId: string;
}

export interface OlderSettledPageStep {
  readonly stop: boolean;
  readonly reason: OlderSettledStopReason | null;
  readonly nextCursor: OlderSettledCursorLike | null;
}

export interface OlderSettledPageStepInput {
  /** Number of rows returned by this page. */
  readonly count: number;
  /** Last row of this page (server order: settledAt desc, id asc), if any. */
  readonly last: { readonly id: string; readonly settledAt?: string | null } | null | undefined;
  /** 0-based index of this page in the environment's backfill. */
  readonly pageIndex: number;
  /** Local-midnight epoch ms of the first heatmap day; `createdAt <= settledAt`. */
  readonly windowStartMs: number;
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly seenCursors?: ReadonlySet<string>;
}

/**
 * Decides whether the older-settled backfill should request another page and, if so, which
 * cursor to use. Pure so the stop conditions are unit-tested independently of RPC plumbing.
 */
export function nextOlderSettledPageStep(input: OlderSettledPageStepInput): OlderSettledPageStep {
  const pageLimit = input.pageLimit ?? HEATMAP_OLDER_PAGE_LIMIT;
  const maxPages = input.maxPages ?? HEATMAP_OLDER_MAX_PAGES;
  const stop = (reason: OlderSettledStopReason): OlderSettledPageStep => ({
    stop: true,
    reason,
    nextCursor: null,
  });

  if (input.count === 0) return stop("empty-page");
  if (input.count < pageLimit) return stop("short-page");
  if (input.pageIndex + 1 >= maxPages) return stop("max-pages");

  const last = input.last;
  if (last == null || typeof last.settledAt !== "string" || last.settledAt.length === 0) {
    return stop("missing-settled-at");
  }
  const settledMs = Date.parse(last.settledAt);
  if (!Number.isFinite(settledMs)) return stop("missing-settled-at");
  // Older pages only move further back; threads created before the window start (and
  // created <= settled) cannot contribute to the 20-week grid.
  if (settledMs < input.windowStartMs) return stop("before-window");

  const cursorKey = `${last.settledAt}|${last.id}`;
  if (input.seenCursors?.has(cursorKey) === true) return stop("duplicate-cursor");

  return {
    stop: false,
    reason: null,
    nextCursor: { settledAt: last.settledAt, threadId: last.id },
  };
}

export type HeatmapNavigationKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End";

/** Index of the last focusable (non-future) cell, i.e. today. */
export function lastFocusableHeatmapIndex(
  days: ReadonlyArray<Pick<HeatmapDay, "isFuture">>,
): number {
  for (let index = days.length - 1; index >= 0; index--) {
    if (!days[index]!.isFuture) return index;
  }
  return 0;
}

/**
 * Roving-focus target for one key press. The grid is column-major (index = week * 7 + day),
 * so ArrowUp/Down move one day and cross week columns naturally. Future cells and out-of-range
 * targets keep focus on the current cell.
 */
export function nextHeatmapFocusIndex(
  days: ReadonlyArray<Pick<HeatmapDay, "isFuture">>,
  currentIndex: number,
  key: HeatmapNavigationKey,
): number {
  const last = lastFocusableHeatmapIndex(days);
  const current = Math.min(Math.max(0, Math.trunc(currentIndex)), last);
  let target = current;
  switch (key) {
    case "ArrowLeft":
      target = current - HEATMAP_DAYS_PER_WEEK;
      break;
    case "ArrowRight":
      target = current + HEATMAP_DAYS_PER_WEEK;
      break;
    case "ArrowUp":
      target = current - 1;
      break;
    case "ArrowDown":
      target = current + 1;
      break;
    case "Home":
      target = 0;
      break;
    case "End":
      target = last;
      break;
  }
  if (target < 0 || target > last) return current;
  if (days[target]?.isFuture === true) return current;
  return target;
}

/**
 * Builds the 20-week activity model for `threads` as of `now`.
 *
 * Window: the 19 weeks before the current week plus the current Sun–Sat week, so the
 * rightmost column is always this week. Cells after today in that column are flagged
 * `isFuture` and never counted.
 */
export function buildActivityHeatmap(
  threads: ReadonlyArray<HeatmapThreadLike | null | undefined>,
  now: Date | string | number = new Date(),
): ActivityHeatmapModel {
  const reference = asDate(now);
  const today = startOfLocalDay(
    Number.isNaN(reference.getTime()) ? new Date() : reference,
  );
  const todayKey = localDateKey(today);
  const windowStart = activityHeatmapWindowStart(today);
  const startKey = localDateKey(windowStart);

  const counts = new Map<string, number>();
  let totalThreads = 0;
  for (const thread of threads) {
    if (!isCountableHeatmapThread(thread)) continue;
    const createdAt = parseTimestamp(thread!.createdAt);
    if (createdAt === null) continue;
    const key = localDateKey(createdAt);
    // `YYYY-MM-DD` keys sort chronologically, so string bounds are exact day bounds.
    if (key < startKey || key > todayKey) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    totalThreads += 1;
  }

  const weeks: HeatmapDay[][] = [];
  const days: HeatmapDay[] = [];
  let activeDays = 0;
  for (let weekIndex = 0; weekIndex < HEATMAP_WEEKS; weekIndex++) {
    const week: HeatmapDay[] = [];
    for (let dayIndex = 0; dayIndex < HEATMAP_DAYS_PER_WEEK; dayIndex++) {
      const date = addLocalDays(windowStart, weekIndex * 7 + dayIndex);
      const key = localDateKey(date);
      const isFuture = key > todayKey;
      const count = isFuture ? 0 : (counts.get(key) ?? 0);
      if (count > 0) activeDays += 1;
      const day: HeatmapDay = {
        key,
        date,
        weekIndex,
        dayIndex,
        count,
        level: levelForCount(count),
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
    totalThreads,
    activeDays,
    todayKey,
    rangeStartKey: startKey,
    rangeEndKey: lastDay.key,
  };
}

/** `Dec 24, 2026` — stable, locale-independent label for tooltips and screen readers. */
export function formatHeatmapDay(date: Date): string {
  return `${MONTHS_SHORT[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

export function threadCountLabel(count: number): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return `${safe} ${safe === 1 ? "thread" : "threads"}`;
}

/** Tooltip text for one day cell: date plus that day's thread count. */
export function heatmapDayTooltip(day: Pick<HeatmapDay, "date" | "count">): string {
  return `${formatHeatmapDay(day.date)} · ${threadCountLabel(day.count)}`;
}

/** Header meta label, e.g. `627 threads · 20 weeks`. */
export function heatmapSummaryLabel(totalThreads: number): string {
  return `${threadCountLabel(totalThreads)} · ${HEATMAP_WEEKS} weeks`;
}

/** Collapsed state is opt-in: anything other than an explicit truthy flag stays expanded. */
export function parseCollapsedFlag(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "collapsed";
}

export function serializeCollapsedFlag(collapsed: boolean): string {
  return collapsed ? "1" : "0";
}

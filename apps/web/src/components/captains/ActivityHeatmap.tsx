import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { memo, useCallback, useMemo, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";
import { useUiStateStore } from "../../uiStateStore";
import {
  buildActivityHeatmap,
  dateFromLocalKey,
  heatmapDayTooltip,
  heatmapSummaryLabel,
  HEATMAP_WEEKS,
  heatmapThreadsForHeatmap,
  todayKeyFor,
  type HeatmapThreadLike,
} from "./activityHeatmap.logic";
import {
  activityHeatmapWindowStartMs,
  HeatmapCarouselSizer,
  HeatmapGridBody,
} from "./ActivityHeatmapView";
import {
  SidebarGitHubHeatmapSlide,
  useGitHubContributions,
  useGitHubSlideSummary,
} from "./SidebarGitHubHeatmapSlide";
import {
  SidebarInsightCarousel,
  type SidebarCarouselSlideItem,
} from "./SidebarInsightCarousel";
import {
  buildCompactUsageChartModel,
  INSIGHT_SLIDE_STORAGE_KEY,
  parseStoredSlideId,
  parseStoredUsageMetric,
  SIDEBAR_INSIGHT_SLIDES,
  slideIndexForId,
  USAGE_METRIC_STORAGE_KEY,
  usageSummaryLabel,
  type GitHubContributionEntry,
  type SidebarInsightSlideId,
  type SidebarUsageMetric,
} from "./sidebarInsightCarousel.logic";
import {
  buildExplicitUsageSnapshot,
  ConnectedSidebarUsageBridge,
  SidebarUsageChartSlide,
  type SidebarUsageSnapshot,
} from "./SidebarUsageChartSlide";
import { useActivityHeatmapOlderThreads } from "./useActivityHeatmapThreads";

export interface ActivityHeatmapProps {
  /**
   * Optional explicit thread list (previews/tests). When omitted the heatmap reads live quiet
   * shells plus the older-settled backfill itself, independent of the sidebar's search state.
   */
  readonly threads?: ReadonlyArray<HeatmapThreadLike>;
  /** Fixed reference time for previews and tests; defaults to the live wall clock. */
  readonly now?: Date | string | number | undefined;
  readonly className?: string | undefined;
  /**
   * Sidebar project scope keys (`environmentId:projectId`). When set, the heatmap counts only
   * those projects and asks the older-settled backfill for their `projectIds`; null/omitted
   * lists every project.
   */
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  /** Optional explicit initial slide for previews and tests. */
  readonly initialSlide?: SidebarInsightSlideId | undefined;
  /** Optional explicit GitHub entries for previews and tests. */
  readonly githubEntries?: ReadonlyArray<GitHubContributionEntry> | undefined;
  /** Optional explicit GitHub username for previews and tests. */
  readonly githubUsername?: string | undefined;
  /** Optional explicit Usage daily totals for previews and tests. */
  readonly usageDaily?:
    | ReadonlyArray<Pick<DailyTotals, "day" | "totalTokens" | "costUsd">>
    | undefined;
  /** Optional collapsed state override for previews and tests. */
  readonly defaultCollapsed?: boolean | undefined;
}

/** ISO minute (`YYYY-MM-DDTHH:mm`, UTC) from the shared clock, as an instant. */
function instantFromMinuteTick(minuteIso: string): Date {
  const parsed = new Date(`${minuteIso}:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function readStoredSlideIndex(): number {
  try {
    if (typeof window === "undefined") return 0;
    const id = parseStoredSlideId(window.localStorage.getItem(INSIGHT_SLIDE_STORAGE_KEY));
    return slideIndexForId(SIDEBAR_INSIGHT_SLIDES, id);
  } catch {
    return 0;
  }
}

function writeStoredSlideId(id: SidebarInsightSlideId): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(INSIGHT_SLIDE_STORAGE_KEY, id);
  } catch {
    // Storage may be unavailable; in-memory state still works.
  }
}

function readStoredUsageMetric(): SidebarUsageMetric {
  try {
    if (typeof window === "undefined") return "tokens";
    return parseStoredUsageMetric(window.localStorage.getItem(USAGE_METRIC_STORAGE_KEY));
  } catch {
    return "tokens";
  }
}

function writeStoredUsageMetric(metric: SidebarUsageMetric): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(USAGE_METRIC_STORAGE_KEY, metric);
  } catch {
    // Ignore storage failures.
  }
}

const EMPTY_USAGE_SNAPSHOT: SidebarUsageSnapshot = Object.freeze({
  days: [],
  daily: [],
  pending: true,
});

interface InsightCarouselShellProps {
  readonly threads: ReadonlyArray<HeatmapThreadLike>;
  readonly activityLoading: boolean;
  readonly todayKey: string;
  readonly className?: string | undefined;
  readonly connectedUsage: boolean;
  readonly initialSlide?: SidebarInsightSlideId | undefined;
  readonly githubEntries?: ReadonlyArray<GitHubContributionEntry> | undefined;
  readonly githubUsername?: string | undefined;
  readonly usageDaily?:
    | ReadonlyArray<Pick<DailyTotals, "day" | "totalTokens" | "costUsd">>
    | undefined;
  readonly defaultCollapsed?: boolean | undefined;
}

const SidebarInsightCarouselShell = memo(function SidebarInsightCarouselShell({
  threads,
  activityLoading,
  todayKey,
  className,
  connectedUsage,
  initialSlide,
  githubEntries,
  githubUsername,
  usageDaily,
  defaultCollapsed,
}: InsightCarouselShellProps) {
  const anchor = useMemo(() => dateFromLocalKey(todayKey) ?? new Date(), [todayKey]);

  const [activeIndex, setActiveIndex] = useState(() =>
    initialSlide !== undefined
      ? slideIndexForId(SIDEBAR_INSIGHT_SLIDES, initialSlide)
      : readStoredSlideIndex(),
  );
  const [visitedGitHub, setVisitedGitHub] = useState(
    () => SIDEBAR_INSIGHT_SLIDES[activeIndex]?.id === "github",
  );
  const [visitedUsage, setVisitedUsage] = useState(
    () => SIDEBAR_INSIGHT_SLIDES[activeIndex]?.id === "usage",
  );
  const [usageMetric, setUsageMetric] = useState<SidebarUsageMetric>(readStoredUsageMetric);
  const [githubEditing, setGithubEditing] = useState(false);
  const [liveUsageSnapshot, setLiveUsageSnapshot] =
    useState<SidebarUsageSnapshot>(EMPTY_USAGE_SNAPSHOT);

  const handleSlideChange = useCallback((nextIndex: number) => {
    setActiveIndex(nextIndex);
    setGithubEditing(false);
    const slide = SIDEBAR_INSIGHT_SLIDES[nextIndex];
    if (slide === undefined) return;
    if (slide.id === "github") setVisitedGitHub(true);
    if (slide.id === "usage") setVisitedUsage(true);
    if (initialSlide === undefined) {
      writeStoredSlideId(slide.id);
    }
  }, [initialSlide]);

  const handleUsageMetricChange = useCallback((nextMetric: SidebarUsageMetric) => {
    setUsageMetric(nextMetric);
    writeStoredUsageMetric(nextMetric);
  }, []);

  // Activity model: identical calculation &口径 to standalone ActivityHeatmapView.
  const activityModel = useMemo(
    () => buildActivityHeatmap(threads, anchor),
    [threads, anchor],
  );

  // GitHub contributions: lazy-loaded when the GitHub slide is visited (or explicit in tests).
  const githubData = useGitHubContributions({
    enabled: visitedGitHub || githubEntries !== undefined,
    explicitEntries: githubEntries,
    explicitUsername: githubUsername,
  });
  const { model: githubModel, metaLabel: githubMetaLabel } = useGitHubSlideSummary(
    githubData,
    anchor,
  );

  // Usage daily curve: reuses T3's native useUsage snapshot (lazy-mounted once Usage slide visited).
  const usageSnapshot = useMemo(() => {
    if (usageDaily !== undefined) return buildExplicitUsageSnapshot(anchor, usageDaily);
    if (!connectedUsage) return buildExplicitUsageSnapshot(anchor, []);
    return liveUsageSnapshot;
  }, [anchor, usageDaily, connectedUsage, liveUsageSnapshot]);

  const usageModel = useMemo(
    () => buildCompactUsageChartModel(usageSnapshot.days, usageSnapshot.daily, usageMetric),
    [usageSnapshot.days, usageSnapshot.daily, usageMetric],
  );
  const usageMetaLabel =
    usageSnapshot.pending && usageModel.activeDays === 0
      ? "Loading…"
      : usageSummaryLabel(usageModel.totalTokens, usageModel.totalCostUsd, usageMetric);

  const slides: ReadonlyArray<SidebarCarouselSlideItem> = useMemo(
    () => [
      {
        id: "activity",
        label: "Activity",
        meta: heatmapSummaryLabel(activityModel.totalThreads),
        syncing: activityLoading,
        render: (helpers, isActive) => (
          <HeatmapGridBody
            days={activityModel.days}
            todayKey={todayKey}
            gridAriaLabel={`Threads created per day over the last ${HEATMAP_WEEKS} weeks, ${heatmapSummaryLabel(activityModel.totalThreads)}`}
            tooltipForDay={heatmapDayTooltip}
            isActive={isActive}
            onShowTooltip={helpers.showForElement}
            onHideTooltip={helpers.hide}
          />
        ),
      },
      {
        id: "github",
        label: "GitHub",
        meta: githubMetaLabel,
        syncing: githubData.loading,
        headerAction:
          githubData.username && !githubEditing ? (
            <button
              type="button"
              className="ah-gh-handle"
              title={`切换 GitHub 账号 (@${githubData.username})`}
              aria-label={`切换 GitHub 账号 (@${githubData.username})`}
              onClick={() => setGithubEditing(true)}
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                width="11"
                height="11"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="4" />
                <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
              </svg>
            </button>
          ) : undefined,
        render: (helpers, isActive) => (
          <SidebarGitHubHeatmapSlide
            data={githubData}
            model={githubModel}
            todayKey={todayKey}
            isActive={isActive}
            editing={githubEditing}
            onEditingChange={setGithubEditing}
            onShowTooltip={helpers.showForElement}
            onHideTooltip={helpers.hide}
          />
        ),
      },
      {
        id: "usage",
        label: "Usage",
        meta: usageMetaLabel,
        syncing: usageSnapshot.pending,
        render: (helpers, isActive) => (
          <SidebarUsageChartSlide
            snapshot={usageSnapshot}
            metric={usageMetric}
            onChangeMetric={handleUsageMetricChange}
            isActive={isActive}
            onShowTooltipAt={helpers.showAtPoint}
            onHideTooltip={helpers.hide}
          />
        ),
      },
    ],
    [
      activityModel,
      activityLoading,
      todayKey,
      githubMetaLabel,
      githubData,
      githubModel,
      githubEditing,
      usageMetaLabel,
      usageSnapshot,
      usageMetric,
      handleUsageMetricChange,
    ],
  );

  return (
    <>
      {connectedUsage && visitedUsage && usageDaily === undefined ? (
        <ConnectedSidebarUsageBridge anchor={anchor} onSnapshot={setLiveUsageSnapshot} />
      ) : null}
      <SidebarInsightCarousel
        slides={slides}
        activeIndex={activeIndex}
        onActiveIndexChange={handleSlideChange}
        sizer={<HeatmapCarouselSizer />}
        className={className}
        defaultCollapsed={defaultCollapsed}
      />
    </>
  );
});

/**
 * Self-sourced sidebar insight card: preserves Activity's live quiet shells + older-settled
 * backfill untouched while adding vertical carousel switching to GitHub & Usage.
 */
const ConnectedActivityHeatmap = memo(function ConnectedActivityHeatmap({
  now,
  className,
  scopedProjectKeys,
  initialSlide,
  githubEntries,
  githubUsername,
  usageDaily,
  defaultCollapsed,
}: Omit<ActivityHeatmapProps, "threads">) {
  const minuteIso = useNowMinute();
  const todayKey =
    now === undefined ? todayKeyFor(instantFromMinuteTick(minuteIso)) : todayKeyFor(now);
  const excludedEnvironmentIds = useUiStateStore((store) => store.sidebarExcludedEnvironmentIds);
  const delegatedUnderParent = useDelegatedUnderParent();
  const liveShells = useQuietThreadShells();
  const windowStartMs = useMemo(() => activityHeatmapWindowStartMs(todayKey), [todayKey]);
  const older = useActivityHeatmapOlderThreads({
    enabled: true,
    excludedEnvironmentIds,
    scopedProjectKeys: scopedProjectKeys ?? null,
    windowStartMs,
  });

  const threads = useMemo(
    () =>
      heatmapThreadsForHeatmap(liveShells, older.threads, excludedEnvironmentIds, {
        scopedProjectKeys: scopedProjectKeys ?? null,
        delegatedUnderParent,
      }),
    [liveShells, older.threads, excludedEnvironmentIds, scopedProjectKeys, delegatedUnderParent],
  );

  return (
    <SidebarInsightCarouselShell
      threads={threads}
      activityLoading={older.pending}
      todayKey={todayKey}
      className={className}
      connectedUsage
      initialSlide={initialSlide}
      githubEntries={githubEntries}
      githubUsername={githubUsername}
      usageDaily={usageDaily}
      defaultCollapsed={defaultCollapsed}
    />
  );
});

/**
 * Sidebar insight vertical carousel card (Activity / GitHub / Usage) sitting between the
 * Settled row and the sidebar's bottom icon bar. Click the header to fold it; switch vertically
 * via right-side indicator dots, ArrowUp/ArrowDown, mouse wheel, or touch swipe (no auto-play).
 */
export const ActivityHeatmap = memo(function ActivityHeatmap({
  threads,
  now,
  className,
  scopedProjectKeys,
  initialSlide,
  githubEntries,
  githubUsername,
  usageDaily,
  defaultCollapsed,
}: ActivityHeatmapProps) {
  if (threads !== undefined) {
    const todayKey = now === undefined ? todayKeyFor(new Date()) : todayKeyFor(now);
    return (
      <SidebarInsightCarouselShell
        threads={threads}
        activityLoading={false}
        todayKey={todayKey}
        className={className}
        connectedUsage={false}
        initialSlide={initialSlide}
        githubEntries={githubEntries}
        githubUsername={githubUsername}
        usageDaily={usageDaily}
        defaultCollapsed={defaultCollapsed}
      />
    );
  }
  return (
    <ConnectedActivityHeatmap
      now={now}
      className={className}
      scopedProjectKeys={scopedProjectKeys}
      initialSlide={initialSlide}
      githubEntries={githubEntries}
      githubUsername={githubUsername}
      usageDaily={usageDaily}
      defaultCollapsed={defaultCollapsed}
    />
  );
});

import { memo, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  activityHeatmapWindowStart,
  buildActivityHeatmap,
  dateFromLocalKey,
  heatmapDayTooltip,
  heatmapSummaryLabel,
  HEATMAP_COLLAPSED_STORAGE_KEY,
  HEATMAP_DAYS_PER_WEEK,
  HEATMAP_WEEKS,
  lastFocusableHeatmapIndex,
  nextHeatmapFocusIndex,
  parseCollapsedFlag,
  serializeCollapsedFlag,
  todayKeyFor,
  type HeatmapDay,
  type HeatmapNavigationKey,
  type HeatmapThreadLike,
} from "./activityHeatmap.logic";
import "./activity-heatmap.css";

export interface ActivityHeatmapViewProps {
  readonly threads: ReadonlyArray<HeatmapThreadLike>;
  /** Fixed reference time for previews and tests; defaults to the live wall clock. */
  readonly now?: Date | string | number | undefined;
  readonly className?: string | undefined;
  /** True while the older-settled backfill is paging; shows the subtle header dot only. */
  readonly loading?: boolean | undefined;
}

export interface HeatmapGridBodyProps {
  readonly days: ReadonlyArray<HeatmapDay>;
  readonly todayKey: string;
  readonly gridAriaLabel: string;
  readonly tooltipForDay: (day: HeatmapDay) => string;
  readonly isActive?: boolean | undefined;
  readonly onShowTooltip: (text: string, cell: HTMLElement) => void;
  readonly onHideTooltip: () => void;
  readonly legendLeading?: ReactNode | undefined;
}

interface TooltipState {
  readonly text: string;
  readonly left: number;
  readonly bottom: number;
}

const LEGEND_LEVELS = [0, 1, 2, 3, 4] as const;
const SIZER_CELLS = Array.from({ length: HEATMAP_WEEKS * HEATMAP_DAYS_PER_WEEK }, (_, i) => i);
const TOOLTIP_HALF_WIDTH = 82;
const NAVIGATION_KEYS: ReadonlySet<string> = new Set<HeatmapNavigationKey>([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
]);

function readCollapsedPreference(): boolean {
  try {
    if (typeof window === "undefined") return false;
    return parseCollapsedFlag(window.localStorage.getItem(HEATMAP_COLLAPSED_STORAGE_KEY));
  } catch {
    return false;
  }
}

function writeCollapsedPreference(collapsed: boolean): void {
  try {
    if (typeof window === "undefined") return;
    window.localStorage.setItem(
      HEATMAP_COLLAPSED_STORAGE_KEY,
      serializeCollapsedFlag(collapsed),
    );
  } catch {
    // Storage may be unavailable (private mode, quota); the in-memory state still works.
  }
}

/** ISO minute (`YYYY-MM-DDTHH:mm`, UTC) from the shared clock, as an instant. */
function instantFromMinuteTick(minuteIso: string): Date {
  const parsed = new Date(`${minuteIso}:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * Shared 20-week × 7-day heatmap grid + legend with roving keyboard focus.
 * Used by standalone `ActivityHeatmapView`, the Activity carousel slide, and the GitHub slide.
 */
export const HeatmapGridBody = memo(function HeatmapGridBody({
  days,
  todayKey,
  gridAriaLabel,
  tooltipForDay,
  isActive = true,
  onShowTooltip,
  onHideTooltip,
  legendLeading,
}: HeatmapGridBodyProps) {
  const cellRefs = useRef<Array<HTMLSpanElement | null>>([]);
  // Roving-focus cell; null (and a new day) falls back to today, the last non-future cell.
  const [activeCell, setActiveCell] = useState<{
    readonly todayKey: string;
    readonly index: number;
  } | null>(null);

  const lastIndex = lastFocusableHeatmapIndex(days);
  const activeIndex =
    activeCell !== null && activeCell.todayKey === todayKey
      ? Math.min(Math.max(0, activeCell.index), lastIndex)
      : lastIndex;

  const handleCellFocus = (index: number, day: HeatmapDay, cell: HTMLElement) => {
    setActiveCell({ todayKey, index });
    if (!day.isFuture) onShowTooltip(tooltipForDay(day), cell);
  };

  const handleCellKeyDown = (event: KeyboardEvent<HTMLSpanElement>, index: number) => {
    if (!NAVIGATION_KEYS.has(event.key)) return;
    const key = event.key as HeatmapNavigationKey;
    event.preventDefault();
    event.stopPropagation();
    const nextIndex = nextHeatmapFocusIndex(days, index, key);
    if (nextIndex === index) return;
    setActiveCell({ todayKey, index: nextIndex });
    // Focusing the target cell fires its onFocus, which updates the roving cell and tooltip.
    cellRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="ah-body">
      <div className="ah-grid" role="grid" aria-label={gridAriaLabel}>
        {days.map((day, index) =>
          day.isFuture ? (
            <span key={day.key} className="ah-cell ah-cell--future" aria-hidden="true" />
          ) : (
            <span
              key={day.key}
              ref={(element) => {
                cellRefs.current[index] = element;
              }}
              role="gridcell"
              className="ah-cell"
              data-level={day.level}
              data-date={day.key}
              data-today={day.isToday ? "true" : undefined}
              tabIndex={isActive && index === activeIndex ? 0 : -1}
              aria-label={tooltipForDay(day)}
              aria-current={day.isToday ? "date" : undefined}
              onPointerEnter={(event) => onShowTooltip(tooltipForDay(day), event.currentTarget)}
              onPointerLeave={onHideTooltip}
              onFocus={(event) => handleCellFocus(index, day, event.currentTarget)}
              onBlur={onHideTooltip}
              onKeyDown={(event) => handleCellKeyDown(event, index)}
            />
          ),
        )}
      </div>
      <div className="ah-legend-row">
        {legendLeading ? <div className="ah-legend-leading">{legendLeading}</div> : null}
        <div className="ah-legend" aria-hidden="true">
          <span className="ah-legend-label">Less</span>
          {LEGEND_LEVELS.map((level) => (
            <span key={level} className="ah-legend-swatch" data-level={level} />
          ))}
          <span className="ah-legend-label">More</span>
        </div>
      </div>
    </div>
  );
});

/**
 * Invisible responsive height reference mirroring the 20-week grid + legend footprint so every
 * vertical carousel slide shares the exact same height without clipping or layout jump.
 */
export const HeatmapCarouselSizer = memo(function HeatmapCarouselSizer() {
  return (
    <div className="ah-body">
      <div className="ah-grid">
        {SIZER_CELLS.map((idx) => (
          <span key={idx} className="ah-cell" />
        ))}
      </div>
      <div className="ah-legend-row">
        <div className="ah-legend">
          <span className="ah-legend-label">Less</span>
          {LEGEND_LEVELS.map((level) => (
            <span key={level} className="ah-legend-swatch" data-level={level} />
          ))}
          <span className="ah-legend-label">More</span>
        </div>
      </div>
    </div>
  );
});

/**
 * Presentational 20-week heatmap: no app-level data hooks, so previews and tests can render it
 * with an explicit thread list. `ActivityHeatmap` wires it to live shells and the backfill.
 */
export const ActivityHeatmapView = memo(function ActivityHeatmapView({
  threads,
  now,
  className,
  loading = false,
}: ActivityHeatmapViewProps) {
  const minuteIso = useNowMinute();
  // Bucket by the viewer's local calendar day, so the grid rolls over at local midnight.
  const todayKey =
    now === undefined ? todayKeyFor(instantFromMinuteTick(minuteIso)) : todayKeyFor(now);
  const [collapsed, setCollapsed] = useState(readCollapsedPreference);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  const anchor = useMemo(() => dateFromLocalKey(todayKey) ?? new Date(), [todayKey]);

  // Rebuilt only when the thread list or the calendar day changes — never per stream tick.
  const model = useMemo(() => buildActivityHeatmap(threads, anchor), [threads, anchor]);
  const syncing = loading && !collapsed;

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsedPreference(next);
    if (next) setTooltip(null);
  };

  const showTooltip = (text: string, cell: HTMLElement) => {
    const card = cardRef.current;
    if (card === null) return;
    const cardRect = card.getBoundingClientRect();
    const cellRect = cell.getBoundingClientRect();
    const rawLeft = cellRect.left + cellRect.width / 2 - cardRect.left;
    const maxLeft = Math.max(TOOLTIP_HALF_WIDTH, cardRect.width - TOOLTIP_HALF_WIDTH);
    const left = Math.min(Math.max(rawLeft, TOOLTIP_HALF_WIDTH), maxLeft);
    const bottom = cardRect.bottom - cellRect.top + 5;
    setTooltip({ text, left, bottom });
  };

  const hideTooltip = () => setTooltip(null);

  return (
    <section
      className={className ? `activity-heatmap ${className}` : "activity-heatmap"}
      data-activity-heatmap=""
      data-collapsed={collapsed ? "true" : "false"}
      data-loading={syncing ? "true" : undefined}
      aria-label="Thread activity"
      aria-busy={syncing || undefined}
    >
      <div ref={cardRef} className="ah-card">
        <button
          type="button"
          className="ah-header"
          onClick={toggleCollapsed}
          aria-expanded={!collapsed}
          aria-controls="ah-grid-body"
          title={collapsed ? "Expand activity" : "Collapse activity"}
        >
          <span className="ah-title">Activity</span>
          <span className="ah-header-meta">
            <span
              className="ah-sync"
              data-active={syncing ? "true" : "false"}
              aria-hidden="true"
            />
            <span className="ah-meta">{heatmapSummaryLabel(model.totalThreads)}</span>
          </span>
        </button>
        {collapsed ? null : (
          <div id="ah-grid-body">
            <HeatmapGridBody
              days={model.days}
              todayKey={todayKey}
              gridAriaLabel={`Threads created per day over the last ${HEATMAP_WEEKS} weeks, ${heatmapSummaryLabel(model.totalThreads)}`}
              tooltipForDay={heatmapDayTooltip}
              onShowTooltip={showTooltip}
              onHideTooltip={hideTooltip}
            />
          </div>
        )}
        {tooltip === null ? null : (
          <div
            className="ah-tooltip"
            role="tooltip"
            style={{ left: `${tooltip.left}px`, bottom: `${tooltip.bottom}px` }}
          >
            {tooltip.text}
          </div>
        )}
      </div>
    </section>
  );
});

/** Local-midnight epoch ms of the first heatmap day for a local today key. */
export function activityHeatmapWindowStartMs(todayKey: string): number {
  const anchor = dateFromLocalKey(todayKey) ?? new Date();
  return activityHeatmapWindowStart(anchor).getTime();
}

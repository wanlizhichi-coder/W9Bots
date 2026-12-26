import { memo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import {
  activityHeatmapWindowStart,
  dateFromLocalKey,
  HEATMAP_DAYS_PER_WEEK,
  HEATMAP_WEEKS,
  lastFocusableHeatmapIndex,
  nextHeatmapFocusIndex,
  type HeatmapDay,
  type HeatmapNavigationKey,
} from "./activityHeatmap.logic";
import "./activity-heatmap.css";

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

const SIZER_CELLS = Array.from({ length: HEATMAP_WEEKS * HEATMAP_DAYS_PER_WEEK }, (_, i) => i);
const NAVIGATION_KEYS: ReadonlySet<string> = new Set<HeatmapNavigationKey>([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
]);

/**
 * Shared 20-week × 7-day heatmap grid + legend with roving keyboard focus.
 * Used by the Activity carousel slide and the GitHub slide.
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
      {legendLeading ? (
        <div className="ah-legend-row">
          <div className="ah-legend-leading">{legendLeading}</div>
        </div>
      ) : null}
    </div>
  );
});

/**
 * Invisible responsive height reference mirroring the 20-week grid footprint so every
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
    </div>
  );
});

/** Local-midnight epoch ms of the first heatmap day for a local today key. */
export function activityHeatmapWindowStartMs(todayKey: string): number {
  const anchor = dateFromLocalKey(todayKey) ?? new Date();
  return activityHeatmapWindowStart(anchor).getTime();
}

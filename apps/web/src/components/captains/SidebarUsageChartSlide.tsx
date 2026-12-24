import type { UsageProviderKind } from "@t3tools/contracts";
import { enumerateDays, formatDayShort, makeWindow } from "@t3tools/shared/usageFormat";
import type { DailyTotals } from "@t3tools/shared/usageMerge";
import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import { useUsage } from "../../state/usage";
import { readUsagePagePreferences } from "../usage/usagePagePreferences";
import {
  buildCompactUsageChartModel,
  SIDEBAR_USAGE_WINDOW_DAYS,
  usageDayTooltip,
  usageSummaryLabel,
  type CompactUsageDayPoint,
  type SidebarUsageMetric,
} from "./sidebarInsightCarousel.logic";

export interface SidebarUsageSnapshot {
  readonly days: ReadonlyArray<string>;
  readonly daily: ReadonlyArray<Pick<DailyTotals, "day" | "totalTokens" | "costUsd">>;
  readonly pending: boolean;
}

/**
 * Subscribes to T3's native multi-environment Usage summary (identical data口径 to `/usage`).
 * Mounted lazily only once the Usage slide is activated so initial boot stays zero-cost.
 */
export const ConnectedSidebarUsageBridge = memo(function ConnectedSidebarUsageBridge({
  anchor,
  onSnapshot,
}: {
  readonly anchor: Date;
  readonly onSnapshot: (snapshot: SidebarUsageSnapshot) => void;
}) {
  const hiddenProviders = useMemo<ReadonlySet<UsageProviderKind>>(
    () => new Set(readUsagePagePreferences().hiddenProviders ?? []),
    [],
  );
  const window = useMemo(
    () => makeWindow(SIDEBAR_USAGE_WINDOW_DAYS, anchor, "day"),
    [anchor],
  );
  const usage = useUsage(window, null, hiddenProviders);
  const shownWindow = usage.shown?.window ?? window;
  const merged = usage.shown?.merged ?? usage.merged;
  const days = useMemo(
    () => enumerateDays(shownWindow.sinceDay, shownWindow.untilDay),
    [shownWindow.sinceDay, shownWindow.untilDay],
  );

  const next: SidebarUsageSnapshot = useMemo(
    () => ({
      days,
      daily: merged.daily,
      pending: usage.isPending,
    }),
    [days, merged.daily, usage.isPending],
  );

  useEffect(() => {
    onSnapshot(next);
  }, [next, onSnapshot]);

  return null;
});

export function buildExplicitUsageSnapshot(
  anchor: Date,
  daily: ReadonlyArray<Pick<DailyTotals, "day" | "totalTokens" | "costUsd">>,
): SidebarUsageSnapshot {
  const window = makeWindow(SIDEBAR_USAGE_WINDOW_DAYS, anchor, "day");
  return {
    days: enumerateDays(window.sinceDay, window.untilDay),
    daily,
    pending: false,
  };
}

export interface SidebarUsageChartSlideProps {
  readonly snapshot: SidebarUsageSnapshot;
  readonly metric: SidebarUsageMetric;
  readonly onChangeMetric: (next: SidebarUsageMetric) => void;
  readonly isActive: boolean;
  readonly onShowTooltipAt: (text: string, clientX: number, clientY: number) => void;
  readonly onHideTooltip: () => void;
}

export const SidebarUsageChartSlide = memo(function SidebarUsageChartSlide({
  snapshot,
  metric,
  onChangeMetric,
  isActive,
  onShowTooltipAt,
  onHideTooltip,
}: SidebarUsageChartSlideProps) {
  const gradientId = useId();
  const plotRef = useRef<HTMLDivElement | null>(null);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const model = useMemo(
    () => buildCompactUsageChartModel(snapshot.days, snapshot.daily, metric),
    [snapshot.days, snapshot.daily, metric],
  );

  const showPointTooltip = (point: CompactUsageDayPoint) => {
    const plot = plotRef.current;
    if (plot === null) return;
    const rect = plot.getBoundingClientRect();
    const clientX = rect.left + (point.xPercent / 100) * rect.width;
    const clientY = rect.top + (point.yPercent / 100) * rect.height;
    onShowTooltipAt(usageDayTooltip(point), clientX, clientY);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (model.points.length === 0) return;
    const plot = plotRef.current;
    if (plot === null) return;
    const rect = plot.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const idx = Math.round(ratio * (model.points.length - 1));
    const point = model.points[idx];
    if (point === undefined) return;
    setHoveredIndex(idx);
    showPointTooltip(point);
  };

  const handlePointerLeave = () => {
    setHoveredIndex(null);
    onHideTooltip();
  };

  const handlePlotKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (model.points.length === 0) return;
    let nextIdx: number | null = null;
    const current = hoveredIndex ?? model.points.length - 1;
    if (event.key === "ArrowLeft") nextIdx = Math.max(0, current - 1);
    else if (event.key === "ArrowRight") nextIdx = Math.min(model.points.length - 1, current + 1);
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = model.points.length - 1;
    if (nextIdx === null) return;
    // ArrowUp / ArrowDown are intentionally left unhandled so they switch vertical carousel slides.
    event.preventDefault();
    event.stopPropagation();
    setHoveredIndex(nextIdx);
    const point = model.points[nextIdx];
    if (point !== undefined) showPointTooltip(point);
  };

  const activePoint = hoveredIndex !== null ? model.points[hoveredIndex] ?? null : null;
  const firstDay = snapshot.days[0];
  const lastDay = snapshot.days[snapshot.days.length - 1];
  const rangeLabel =
    firstDay !== undefined && lastDay !== undefined
      ? `${formatDayShort(firstDay)} – ${formatDayShort(lastDay)}`
      : `${SIDEBAR_USAGE_WINDOW_DAYS}d`;

  return (
    <div className="ah-usage" data-usage-slide="true">
      <div
        ref={plotRef}
        className="ah-usage-plot"
        tabIndex={isActive ? 0 : -1}
        role="img"
        aria-label={`Daily usage ${metric} curve over ${SIDEBAR_USAGE_WINDOW_DAYS} days, ${usageSummaryLabel(model.totalTokens, model.totalCostUsd, metric)}`}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onFocus={() => {
          const lastIdx = model.points.length - 1;
          if (lastIdx >= 0) {
            setHoveredIndex(lastIdx);
            const point = model.points[lastIdx];
            if (point !== undefined) showPointTooltip(point);
          }
        }}
        onBlur={handlePointerLeave}
        onKeyDown={handlePlotKeyDown}
      >
        {snapshot.pending && model.activeDays === 0 ? (
          <div className="ah-usage-empty">Loading usage…</div>
        ) : model.peakValue <= 0 ? (
          <div className="ah-usage-empty">No usage in last {SIDEBAR_USAGE_WINDOW_DAYS}d</div>
        ) : (
          <>
            <svg
              className="ah-usage-svg"
              viewBox={`0 0 ${model.viewWidth} ${model.viewHeight}`}
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--ah-usage-stroke)" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="var(--ah-usage-stroke)" stopOpacity="0.01" />
                </linearGradient>
              </defs>
              <line
                x1="0"
                y1={model.viewHeight / 2}
                x2={model.viewWidth}
                y2={model.viewHeight / 2}
                className="ah-usage-guide"
              />
              <line
                x1="0"
                y1={model.viewHeight - 4}
                x2={model.viewWidth}
                y2={model.viewHeight - 4}
                className="ah-usage-baseline"
              />
              {model.areaPath ? (
                <path d={model.areaPath} fill={`url(#${gradientId})`} className="ah-usage-area" />
              ) : null}
              {model.linePath ? (
                <path
                  d={model.linePath}
                  fill="none"
                  className="ah-usage-line"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
            {activePoint !== null ? (
              <>
                <span
                  aria-hidden="true"
                  className="ah-usage-crosshair"
                  style={{ left: `${activePoint.xPercent}%` }}
                />
                <span
                  aria-hidden="true"
                  className="ah-usage-dot"
                  style={{
                    left: `${activePoint.xPercent}%`,
                    top: `${activePoint.yPercent}%`,
                  }}
                />
              </>
            ) : null}
          </>
        )}
      </div>
      <div className="ah-usage-footer">
        <span className="ah-legend-label">{rangeLabel}</span>
        <div className="ah-usage-toggle" role="group" aria-label="Usage metric">
          <button
            type="button"
            className="ah-usage-toggle-btn"
            data-active={metric === "tokens" ? "true" : "false"}
            aria-pressed={metric === "tokens"}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChangeMetric("tokens")}
          >
            Tokens
          </button>
          <button
            type="button"
            className="ah-usage-toggle-btn"
            data-active={metric === "cost" ? "true" : "false"}
            aria-pressed={metric === "cost"}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChangeMetric("cost")}
          >
            Cost
          </button>
        </div>
      </div>
    </div>
  );
});

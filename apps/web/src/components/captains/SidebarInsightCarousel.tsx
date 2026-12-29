/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type TouchEvent,
} from "react";
import { useStableCallback } from "../../hooks/useStableCallback";

import {
  HEATMAP_COLLAPSED_STORAGE_KEY,
  parseCollapsedFlag,
  serializeCollapsedFlag,
} from "./activityHeatmap.logic";
import {
  clampCarouselIndex,
  clampDragPreviewOffset,
  INITIAL_WHEEL_GESTURE_STATE,
  nextCarouselIndexForKey,
  processWheelGesture,
  resolveVerticalSwipeDelta,
  stepCarouselIndex,
  type SidebarInsightSlideId,
  type WheelGestureState,
} from "./sidebarInsightCarousel.logic";
import "./activity-heatmap.css";

export interface CarouselTooltipHelpers {
  readonly showForElement: (text: string, element: HTMLElement) => void;
  readonly showAtPoint: (text: string, clientX: number, clientY: number) => void;
  readonly hide: () => void;
}

export interface SidebarCarouselSlideItem {
  readonly id: SidebarInsightSlideId;
  readonly label: string;
  readonly meta: string;
  readonly syncing?: boolean | undefined;
  readonly headerAction?: ReactNode | undefined;
  readonly render: (helpers: CarouselTooltipHelpers, isActive: boolean) => ReactNode;
}

export interface SidebarInsightCarouselProps {
  readonly slides: ReadonlyArray<SidebarCarouselSlideItem>;
  readonly activeIndex: number;
  readonly onActiveIndexChange: (nextIndex: number) => void;
  /** Optional sizing reference rendered invisibly in the grid to lock responsive slide height. */
  readonly sizer?: ReactNode | undefined;
  readonly className?: string | undefined;
  /** Initial collapsed state override for tests; defaults to localStorage preference. */
  readonly defaultCollapsed?: boolean | undefined;
}

interface TooltipState {
  readonly text: string;
  readonly left: number;
  readonly bottom: number;
}

interface SwipeTracker {
  readonly source: "pointer" | "touch";
  readonly pointerId: number | null;
  readonly startX: number;
  readonly startY: number;
  readonly lastX: number;
  readonly lastY: number;
}

const TOOLTIP_HALF_WIDTH = 82;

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
    window.localStorage.setItem(HEATMAP_COLLAPSED_STORAGE_KEY, serializeCollapsedFlag(collapsed));
  } catch {
    // Storage may be unavailable (private mode, quota); the in-memory state still works.
  }
}

function isInteractiveInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

function isGridCellTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.closest("[role='gridcell']") !== null;
}

/** Vertical insight carousel card with right-side indicator dots. */
export const SidebarInsightCarousel = memo(function SidebarInsightCarousel({
  slides,
  activeIndex: rawActiveIndex,
  onActiveIndexChange,
  sizer,
  className,
  defaultCollapsed,
}: SidebarInsightCarouselProps) {
  const baseId = useId();
  const [collapsed, setCollapsed] = useState(() =>
    defaultCollapsed !== undefined ? defaultCollapsed : readCollapsedPreference(),
  );
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [dragOffsetPx, setDragOffsetPx] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const wheelStateRef = useRef<WheelGestureState>(INITIAL_WHEEL_GESTURE_STATE);
  const swipeRef = useRef<SwipeTracker | null>(null);

  const slideCount = slides.length;
  const activeIndex = clampCarouselIndex(rawActiveIndex, slideCount);
  const activeSlide = slides[activeIndex];

  const activeIndexRef = useRef(activeIndex);
  const slideCountRef = useRef(slideCount);
  const onChangeRef = useRef(onActiveIndexChange);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors active slide props into refs for non-passive DOM wheel listener
  useEffect(() => {
    activeIndexRef.current = activeIndex;
    slideCountRef.current = slideCount;
    onChangeRef.current = onActiveIndexChange;
  }, [activeIndex, slideCount, onActiveIndexChange]);

  const hideTooltip = () => setTooltip(null);

  const showTooltipAt = (text: string, clientX: number, clientY: number) => {
    const card = cardRef.current;
    if (card === null) return;
    const cardRect = card.getBoundingClientRect();
    const rawLeft = clientX - cardRect.left;
    const maxLeft = Math.max(TOOLTIP_HALF_WIDTH, cardRect.width - TOOLTIP_HALF_WIDTH);
    const left = Math.min(Math.max(rawLeft, TOOLTIP_HALF_WIDTH), maxLeft);
    const bottom = Math.max(8, cardRect.bottom - clientY + 5);
    setTooltip({ text, left, bottom });
  };

  const showTooltipForElement = (text: string, element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    showTooltipAt(text, rect.left + rect.width / 2, rect.top);
  };

  // Use a stable callback object passed to slide render functions so React Compiler
  // knows tooltip handlers are event callbacks rather than render-time ref reads.
  const [tooltipHelpers] = useState<CarouselTooltipHelpers>(() => ({
    showForElement: (text, element) => {
      const card = cardRef.current;
      if (card === null) return;
      const rect = element.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const rawLeft = rect.left + rect.width / 2 - cardRect.left;
      const maxLeft = Math.max(TOOLTIP_HALF_WIDTH, cardRect.width - TOOLTIP_HALF_WIDTH);
      const left = Math.min(Math.max(rawLeft, TOOLTIP_HALF_WIDTH), maxLeft);
      const bottom = Math.max(8, cardRect.bottom - rect.top + 5);
      setTooltip({ text, left, bottom });
    },
    showAtPoint: (text, clientX, clientY) => {
      const card = cardRef.current;
      if (card === null) return;
      const cardRect = card.getBoundingClientRect();
      const rawLeft = clientX - cardRect.left;
      const maxLeft = Math.max(TOOLTIP_HALF_WIDTH, cardRect.width - TOOLTIP_HALF_WIDTH);
      const left = Math.min(Math.max(rawLeft, TOOLTIP_HALF_WIDTH), maxLeft);
      const bottom = Math.max(8, cardRect.bottom - clientY + 5);
      setTooltip({ text, left, bottom });
    },
    hide: () => setTooltip(null),
  }));

  const selectSlide = useStableCallback((nextIndex: number) => {
    const clamped = clampCarouselIndex(nextIndex, slideCountRef.current);
    if (clamped === activeIndexRef.current) return;
    setTooltip(null);
    onChangeRef.current(clamped);
  });

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeCollapsedPreference(next);
    if (next) setTooltip(null);
  };

  // Non-passive wheel listener so vertical slide switching prevents outer sidebar jump cleanly.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches non-passive DOM wheel listener to carousel stage element
  useEffect(() => {
    const stage = stageRef.current;
    if (stage === null || collapsed || slideCount <= 1) return;

    const handleWheel = (event: WheelEvent) => {
      if (isInteractiveInputTarget(event.target)) return;
      const outcome = processWheelGesture(wheelStateRef.current, {
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        deltaMode: event.deltaMode,
        ctrlKey: event.ctrlKey,
        nowMs: Date.now(),
        currentIndex: activeIndexRef.current,
        count: slideCountRef.current,
      });
      wheelStateRef.current = outcome.nextState;
      if (outcome.shouldPreventDefault) {
        event.preventDefault();
      }
      if (outcome.delta !== 0) {
        selectSlide(
          stepCarouselIndex(activeIndexRef.current, outcome.delta, slideCountRef.current),
        );
      }
    };

    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", handleWheel);
    };
  }, [collapsed, slideCount, selectSlide]);

  const handleCardKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (collapsed || slideCount <= 1) return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (isInteractiveInputTarget(event.target) || isGridCellTarget(event.target)) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const next = nextCarouselIndexForKey(activeIndex, event.key, slideCount);
    if (next === null) return;
    event.preventDefault();
    selectSlide(next);
  };

  const handleDotKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (slideCount <= 1) return;
    const mappedKey =
      event.key === "ArrowLeft" ? "ArrowUp" : event.key === "ArrowRight" ? "ArrowDown" : event.key;
    const next = nextCarouselIndexForKey(activeIndex, mappedKey, slideCount);
    if (next === null) return;
    event.preventDefault();
    event.stopPropagation();
    selectSlide(next);
    dotRefs.current[next]?.focus();
  };

  // Pointer swipe (touch / pen) + TouchEvent fallback for environments dispatching TouchEvent directly.
  const startSwipe = (
    source: "pointer" | "touch",
    pointerId: number | null,
    x: number,
    y: number,
    target: EventTarget | null,
  ) => {
    if (collapsed || slideCount <= 1) return;
    if (isInteractiveInputTarget(target)) return;
    if (target instanceof HTMLElement && target.closest(".ah-dots") !== null) return;
    if (swipeRef.current !== null && swipeRef.current.source !== source) return;
    swipeRef.current = { source, pointerId, startX: x, startY: y, lastX: x, lastY: y };
    setIsDragging(true);
  };

  const moveSwipe = (
    source: "pointer" | "touch",
    pointerId: number | null,
    x: number,
    y: number,
  ) => {
    const tracker = swipeRef.current;
    if (tracker === null || tracker.source !== source) return;
    if (pointerId !== null && tracker.pointerId !== pointerId) return;
    swipeRef.current = { ...tracker, lastX: x, lastY: y };
    const dy = y - tracker.startY;
    const dx = x - tracker.startX;
    if (Math.abs(dy) > Math.abs(dx)) {
      setDragOffsetPx(clampDragPreviewOffset(dy, activeIndexRef.current, slideCountRef.current));
    }
  };

  const endSwipe = (
    source: "pointer" | "touch",
    pointerId: number | null,
    x: number,
    y: number,
    cancelled: boolean,
  ) => {
    const tracker = swipeRef.current;
    if (tracker === null || tracker.source !== source) return;
    if (pointerId !== null && tracker.pointerId !== pointerId) return;
    swipeRef.current = null;
    setIsDragging(false);
    setDragOffsetPx(0);
    if (cancelled) return;
    const delta = resolveVerticalSwipeDelta(x - tracker.startX, y - tracker.startY);
    if (delta !== 0) {
      selectSlide(stepCarouselIndex(activeIndexRef.current, delta, slideCountRef.current));
    }
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    startSwipe("pointer", event.pointerId, event.clientX, event.clientY, event.target);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    moveSwipe("pointer", event.pointerId, event.clientX, event.clientY);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    endSwipe("pointer", event.pointerId, event.clientX, event.clientY, false);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    endSwipe("pointer", event.pointerId, event.clientX, event.clientY, true);
  };

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (touch === undefined) return;
    startSwipe("touch", null, touch.clientX, touch.clientY, event.target);
  };

  const handleTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (touch === undefined) return;
    moveSwipe("touch", null, touch.clientX, touch.clientY);
  };

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const touch = event.changedTouches[0];
    const tracker = swipeRef.current;
    const x = touch?.clientX ?? tracker?.lastX ?? 0;
    const y = touch?.clientY ?? tracker?.lastY ?? 0;
    endSwipe("touch", null, x, y, false);
  };

  const handleTouchCancel = () => {
    const tracker = swipeRef.current;
    endSwipe("touch", null, tracker?.lastX ?? 0, tracker?.lastY ?? 0, true);
  };

  if (activeSlide === undefined) return null;

  const syncing = Boolean(activeSlide.syncing) && !collapsed;
  const bodyId = `${baseId}-body`;
  const trackTransform =
    dragOffsetPx === 0
      ? `translate3d(0, ${-activeIndex * 100}%, 0)`
      : `translate3d(0, calc(${-activeIndex * 100}% + ${dragOffsetPx.toFixed(1)}px), 0)`;

  return (
    <section
      className={className ? `activity-heatmap ${className}` : "activity-heatmap"}
      data-activity-heatmap=""
      data-insight-carousel=""
      data-active-slide={activeSlide.id}
      data-collapsed={collapsed ? "true" : "false"}
      data-loading={syncing ? "true" : undefined}
      aria-label="侧边栏统计"
      aria-busy={syncing || undefined}
    >
      <div
        ref={cardRef}
        className={slideCount > 1 ? "ah-card ah-card--carousel" : "ah-card"}
        onKeyDown={handleCardKeyDown}
      >
        <div className="ah-header-bar">
          <button
            type="button"
            className="ah-header"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            aria-label={collapsed ? `展开 ${activeSlide.label}` : `收起 ${activeSlide.label}`}
          >
            <span className="ah-title">{activeSlide.label}</span>
            <span className="ah-header-meta">
              <span
                className="ah-sync"
                data-active={syncing ? "true" : "false"}
                aria-hidden="true"
              />
              <span className="ah-meta">{activeSlide.meta}</span>
            </span>
          </button>

          {!collapsed && activeSlide.headerAction ? (
            <span className="ah-header-action">{activeSlide.headerAction}</span>
          ) : null}

          {slideCount > 1 ? (
            <div
              className="ah-dots"
              role="tablist"
              aria-orientation="horizontal"
              aria-label="切换统计视图"
            >
              {slides.map((slide, index) => {
                const isSelected = index === activeIndex;
                return (
                  <button
                    key={slide.id}
                    ref={(el) => {
                      dotRefs.current[index] = el;
                    }}
                    id={`${baseId}-tab-${slide.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    aria-controls={`${baseId}-panel-${slide.id}`}
                    aria-label={slide.label}
                    tabIndex={isSelected ? 0 : -1}
                    data-carousel-dot={slide.id}
                    data-active={isSelected ? "true" : "false"}
                    className="ah-dot-btn"
                    onClick={() => selectSlide(index)}
                    onKeyDown={handleDotKeyDown}
                    onPointerEnter={(event) =>
                      showTooltipForElement(slide.label, event.currentTarget)
                    }
                    onPointerLeave={hideTooltip}
                    onFocus={(event) => showTooltipForElement(slide.label, event.currentTarget)}
                    onBlur={hideTooltip}
                  >
                    <span className="ah-dot" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>

        {collapsed ? null : (
          <div ref={stageRef} id={bodyId} className="ah-stage">
            <div
              className="ah-carousel-viewport"
              role="region"
              aria-roledescription="carousel"
              aria-label={`${activeSlide.label}（第 ${activeIndex + 1} / ${slideCount} 项）`}
              tabIndex={0}
              data-carousel-viewport="true"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onTouchStart={handleTouchStart}
              onTouchMove={handleTouchMove}
              onTouchEnd={handleTouchEnd}
              onTouchCancel={handleTouchCancel}
            >
              <div className="ah-carousel-frame">
                {sizer !== undefined ? (
                  <div className="ah-carousel-sizer" aria-hidden="true">
                    {sizer}
                  </div>
                ) : null}
                <div
                  className="ah-carousel-track"
                  data-dragging={isDragging ? "true" : "false"}
                  style={{ transform: trackTransform }}
                >
                  {slides.map((slide, index) => {
                    const isSlideActive = index === activeIndex;
                    return (
                      <div
                        key={slide.id}
                        id={`${baseId}-panel-${slide.id}`}
                        role="tabpanel"
                        aria-labelledby={`${baseId}-tab-${slide.id}`}
                        aria-hidden={!isSlideActive}
                        data-carousel-slide={slide.id}
                        data-active={isSlideActive ? "true" : "false"}
                        className="ah-carousel-slide"
                      >
                        {slide.render(tooltipHelpers, isSlideActive)}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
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

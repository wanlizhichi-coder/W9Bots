import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ActivityHeatmap } from "./ActivityHeatmap";
import {
  GITHUB_USERNAME_STORAGE_KEY,
  INSIGHT_SLIDE_STORAGE_KEY,
  USAGE_METRIC_STORAGE_KEY,
} from "./sidebarInsightCarousel.logic";
import { HEATMAP_COLLAPSED_STORAGE_KEY } from "./activityHeatmap.logic";

const FIXED_NOW = new Date(2026, 11, 24, 14, 0, 0, 0);

const SAMPLE_THREADS = [
  { id: "t1", environmentId: "env1", createdAt: new Date(2026, 11, 24, 9, 0).toISOString() },
  { id: "t2", environmentId: "env1", createdAt: new Date(2026, 11, 24, 11, 0).toISOString() },
  { id: "t3", environmentId: "env1", createdAt: new Date(2026, 11, 23, 10, 0).toISOString() },
  { id: "t4", environmentId: "env1", createdAt: new Date(2026, 11, 18, 16, 0).toISOString() },
  { id: "t5", environmentId: "env1", createdAt: new Date(2026, 10, 29, 12, 0).toISOString() },
];

const SAMPLE_GITHUB = [
  { date: "2026-12-24", count: 7, level: 4 as const },
  { date: "2026-12-23", count: 3, level: 2 as const },
  { date: "2026-12-20", count: 5, level: 3 as const },
  { date: "2026-12-10", count: 2, level: 1 as const },
];

const SAMPLE_USAGE = [
  { day: "2026-12-18", totalTokens: 420_000, costUsd: 1.1 },
  { day: "2026-12-20", totalTokens: 1_150_000, costUsd: 2.85 },
  { day: "2026-12-22", totalTokens: 890_000, costUsd: 2.1 },
  { day: "2026-12-23", totalTokens: 1_640_000, costUsd: 4.2 },
  { day: "2026-12-24", totalTokens: 1_280_000, costUsd: 3.15 },
];

function renderCarousel(extraProps: Partial<Parameters<typeof ActivityHeatmap>[0]> = {}) {
  window.localStorage.removeItem(INSIGHT_SLIDE_STORAGE_KEY);
  window.localStorage.removeItem(HEATMAP_COLLAPSED_STORAGE_KEY);
  window.localStorage.removeItem(GITHUB_USERNAME_STORAGE_KEY);
  window.localStorage.removeItem(USAGE_METRIC_STORAGE_KEY);
  return render(
    <div style={{ width: 268, padding: 12, background: "#f8fafc" }}>
      <ActivityHeatmap
        threads={SAMPLE_THREADS}
        githubEntries={SAMPLE_GITHUB}
        githubUsername="wanlizhichi-coder"
        usageDaily={SAMPLE_USAGE}
        now={FIXED_NOW}
        {...extraProps}
      />
    </div>,
  );
}

describe("SidebarInsightCarousel vertical switching", () => {
  it("renders right-side indicator dots with active highlight and switches on click without auto-play", async () => {
    await using screen = await renderCarousel();

    const section = screen.container.querySelector("[data-insight-carousel]")!;
    expect(section.getAttribute("data-active-slide")).toBe("activity");

    const activityDot = screen.container.querySelector<HTMLButtonElement>(
      '[data-carousel-dot="activity"]',
    )!;
    const githubDot = screen.container.querySelector<HTMLButtonElement>(
      '[data-carousel-dot="github"]',
    )!;
    const usageDot = screen.container.querySelector<HTMLButtonElement>(
      '[data-carousel-dot="usage"]',
    )!;

    expect(activityDot.getAttribute("aria-selected")).toBe("true");
    expect(githubDot.getAttribute("aria-selected")).toBe("false");
    expect(usageDot.getAttribute("aria-selected")).toBe("false");

    // Click GitHub dot -> switches to GitHub slide and highlights GitHub dot.
    await userEvent.click(githubDot);
    expect(section.getAttribute("data-active-slide")).toBe("github");
    expect(githubDot.getAttribute("aria-selected")).toBe("true");
    expect(activityDot.getAttribute("aria-selected")).toBe("false");
    expect(screen.container.querySelector(".ah-title")?.textContent).toBe("GitHub");
    expect(screen.container.querySelector(".ah-meta")?.textContent).toBe(
      "17 contributions · 20 weeks",
    );

    // Click Usage dot -> switches to Usage slide and renders curve + metric toggle.
    await userEvent.click(usageDot);
    expect(section.getAttribute("data-active-slide")).toBe("usage");
    expect(usageDot.getAttribute("aria-selected")).toBe("true");
    expect(screen.container.querySelector(".ah-title")?.textContent).toBe("Usage");
    expect(screen.container.querySelector(".ah-usage-line")).not.toBeNull();
    expect(window.localStorage.getItem(INSIGHT_SLIDE_STORAGE_KEY)).toBe("usage");

    // Toggle Usage metric between Tokens and Cost.
    const costBtn = screen.getByRole("button", { name: "Cost" });
    await userEvent.click(costBtn);
    expect(screen.container.querySelector(".ah-meta")?.textContent).toBe("$13.40 · 30d");

    // Default: NO auto-play after waiting.
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- verifying absence of auto-play timer in real browser DOM
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(section.getAttribute("data-active-slide")).toBe("usage");
  });

  it("supports ArrowUp/ArrowDown on viewport & dot rail without breaking heatmap cell arrow navigation", async () => {
    await using screen = await renderCarousel();

    const section = screen.container.querySelector("[data-insight-carousel]")!;
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-carousel-viewport="true"]',
    )!;

    // Focusing the carousel viewport allows ArrowDown / ArrowUp to switch slides.
    viewport.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(section.getAttribute("data-active-slide")).toBe("github");
    await userEvent.keyboard("{ArrowDown}");
    expect(section.getAttribute("data-active-slide")).toBe("usage");
    // Clamped at bottom boundary.
    await userEvent.keyboard("{ArrowDown}");
    expect(section.getAttribute("data-active-slide")).toBe("usage");
    await userEvent.keyboard("{ArrowUp}");
    expect(section.getAttribute("data-active-slide")).toBe("github");
    await userEvent.keyboard("{ArrowUp}");
    expect(section.getAttribute("data-active-slide")).toBe("activity");

    // Focusing a heatmap gridcell preserves Activity cell navigation on ArrowUp/ArrowDown.
    const todayCell = screen.container.querySelector<HTMLElement>(
      '[data-carousel-slide="activity"] [data-today="true"]',
    )!;
    todayCell.focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(section.getAttribute("data-active-slide")).toBe("activity");
    expect(document.activeElement?.getAttribute("data-date")).toBe("2026-12-23");

    // ArrowDown on the right dot tablist switches slides and moves focus to the newly selected dot.
    const activityDot = screen.container.querySelector<HTMLButtonElement>(
      '[data-carousel-dot="activity"]',
    )!;
    activityDot.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(section.getAttribute("data-active-slide")).toBe("github");
    expect(document.activeElement).toBe(
      screen.container.querySelector('[data-carousel-dot="github"]'),
    );
  });

  it("switches on vertical mouse wheel and suppresses inertial double-skips", async () => {
    await using screen = await renderCarousel();

    const section = screen.container.querySelector("[data-insight-carousel]")!;
    const stage = screen.container.querySelector<HTMLElement>(".ah-stage")!;

    // Horizontal wheel is ignored.
    stage.dispatchEvent(
      new WheelEvent("wheel", { deltaX: 80, deltaY: 10, bubbles: true, cancelable: true }),
    );
    expect(section.getAttribute("data-active-slide")).toBe("activity");

    // Deliberate downward wheel advances one slide and prevents default.
    const downEvent = new WheelEvent("wheel", { deltaY: 54, bubbles: true, cancelable: true });
    stage.dispatchEvent(downEvent);
    expect(downEvent.defaultPrevented).toBe(true);
    await expect.poll(() => section.getAttribute("data-active-slide")).toBe("github");

    // Immediate inertial wheel tail does NOT skip straight to usage.
    stage.dispatchEvent(new WheelEvent("wheel", { deltaY: 90, bubbles: true, cancelable: true }));
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- verifying wheel inertial cooldown suppression in real browser DOM
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(section.getAttribute("data-active-slide")).toBe("github");

    // After cooldown expires, scrolling up returns to activity.
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- waiting for wheel cooldown window to elapse in real browser DOM
    await new Promise((resolve) => setTimeout(resolve, 340));
    stage.dispatchEvent(new WheelEvent("wheel", { deltaY: -54, bubbles: true, cancelable: true }));
    await expect.poll(() => section.getAttribute("data-active-slide")).toBe("activity");
  });

  it("switches on vertical touch/pointer swipe and ignores horizontal drags", async () => {
    await using screen = await renderCarousel();

    const section = screen.container.querySelector("[data-insight-carousel]")!;
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-carousel-viewport="true"]',
    )!;

    // Horizontal touch swipe does not switch.
    viewport.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 100,
        clientY: 100,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 40,
        clientY: 90,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 40,
        clientY: 90,
        bubbles: true,
      }),
    );
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, t3code/no-frame-waits-in-browser-tests -- verifying horizontal pointer swipe does not switch slides in real browser DOM
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(section.getAttribute("data-active-slide")).toBe("activity");

    // Vertical swipe UP advances to GitHub.
    viewport.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 100,
        clientY: 120,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 102,
        clientY: 70,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 2,
        pointerType: "touch",
        clientX: 102,
        clientY: 70,
        bubbles: true,
      }),
    );
    await expect.poll(() => section.getAttribute("data-active-slide")).toBe("github");

    // Vertical swipe DOWN returns to Activity.
    viewport.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 100,
        clientY: 60,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointermove", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 98,
        clientY: 115,
        bubbles: true,
      }),
    );
    viewport.dispatchEvent(
      new PointerEvent("pointerup", {
        pointerId: 3,
        pointerType: "touch",
        clientX: 98,
        clientY: 115,
        bubbles: true,
      }),
    );
    await expect.poll(() => section.getAttribute("data-active-slide")).toBe("activity");
  });

  it("keeps identical card height across all slides and fits narrow sidebars cleanly", async () => {
    await using screen = await render(
      <div style={{ width: 212, padding: 8, background: "#0b0c0e" }} className="dark">
        <ActivityHeatmap
          threads={SAMPLE_THREADS}
          githubEntries={SAMPLE_GITHUB}
          githubUsername="wanlizhichi-coder"
          usageDaily={SAMPLE_USAGE}
          now={FIXED_NOW}
        />
      </div>,
    );

    const card = screen.container.querySelector<HTMLElement>(".ah-card")!;
    const heightActivity = Math.round(card.getBoundingClientRect().height);

    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>('[data-carousel-dot="github"]')!,
    );
    const heightGitHub = Math.round(card.getBoundingClientRect().height);

    await userEvent.click(
      screen.container.querySelector<HTMLButtonElement>('[data-carousel-dot="usage"]')!,
    );
    const heightUsage = Math.round(card.getBoundingClientRect().height);

    // Sub-pixel layout rounding can differ by 1px between slides; anything larger is a real layout jump.
    expect(Math.abs(heightGitHub - heightActivity)).toBeLessThanOrEqual(1);
    expect(Math.abs(heightUsage - heightActivity)).toBeLessThanOrEqual(1);
    // No horizontal overflow at narrow sidebar width.
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);
  });
});

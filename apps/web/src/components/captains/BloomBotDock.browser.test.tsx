import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { BloomBotDock } from "./BloomBotDock";
import { BLOOM_BOT_ORDER_STORAGE_KEY } from "./bloomBotOrder.logic";
import { captainGroup } from "./captains.logic";

const NOW = "2026-12-24T05:00:00.000Z";

function makeBotThread(input: {
  readonly id: string;
  readonly environmentId: string;
  readonly title: string;
  readonly role: string;
  readonly icon: string;
  readonly color: "violet" | "rose" | "indigo" | "amber" | "teal";
  readonly createdAt: string;
  readonly working?: boolean;
}): EnvironmentThreadShell {
  return {
    id: ThreadId.make(input.id),
    environmentId: EnvironmentId.make(input.environmentId),
    projectId: ProjectId.make("proj-w9"),
    title: input.title,
    group: captainGroup(ThreadId.make(input.id), {
      name: input.title,
      role: input.role,
      look: { name: input.icon, color: input.color },
      section: null,
    }),
    lineage: { parentThreadId: null, relationshipToParent: null },
    delegatedFrom: null,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    lastVisitedAt: NOW,
    latestRun: input.working ? { runId: "run-1", status: "running" } : null,
    runtime: input.working ? { status: "running" } : null,
    createdAt: input.createdAt,
    updatedAt: NOW,
  } as unknown as EnvironmentThreadShell;
}

const SAMPLE_BOTS: ReadonlyArray<EnvironmentThreadShell> = [
  makeBotThread({
    id: "bot-musk",
    environmentId: "env-server",
    title: "Musk",
    role: "Boss",
    icon: "hard-hat",
    color: "violet",
    createdAt: "2026-12-23T08:00:00.000Z",
    working: true,
  }),
  makeBotThread({
    id: "bot-poteto",
    environmentId: "env-client",
    title: "Poteto",
    role: "PM-OAFS",
    icon: "flame",
    color: "rose",
    createdAt: "2026-12-23T08:01:00.000Z",
  }),
  makeBotThread({
    id: "bot-linxiao",
    environmentId: "env-macbook",
    title: "LinXiao",
    role: "Personal assistant",
    icon: "sun",
    color: "indigo",
    createdAt: "2026-12-23T08:02:00.000Z",
  }),
  makeBotThread({
    id: "bot-kitty",
    environmentId: "env-client",
    title: "Kitty",
    role: "Work Assistant",
    icon: "cat",
    color: "amber",
    createdAt: "2026-12-23T08:03:00.000Z",
    working: true,
  }),
  makeBotThread({
    id: "bot-tibo",
    environmentId: "env-client",
    title: "Tibo",
    role: "PM-DemoApp",
    icon: "compass",
    color: "teal",
    createdAt: "2026-12-23T08:04:00.000Z",
  }),
];

const ENVIRONMENTS = [
  { environmentId: EnvironmentId.make("env-server"), label: "Mac mini Server" },
  { environmentId: EnvironmentId.make("env-client"), label: "Mac mini Client" },
  { environmentId: EnvironmentId.make("env-macbook"), label: "MacBook" },
] as const;

function makeSidebarContainer() {
  const container = document.createElement("div");
  container.style.width = "312px";
  container.style.padding = "8px";
  container.style.background = "var(--sidebar, #f8fafc)";
  return container;
}

function tileTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>("[data-bloom-bot-tile] button")].map((el) =>
    (el.textContent ?? "").trim(),
  );
}

function tileButtonByTitle(container: HTMLElement, title: string): HTMLButtonElement {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>("[data-bloom-bot-tile] button"),
  ].find((el) => (el.textContent ?? "").trim() === title);
  if (!found) throw new Error(`Bot tile not found: ${title}`);
  return found;
}

function centerOf(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

async function waitFrame() {
  // oxlint-disable-next-line t3code/no-frame-waits-in-browser-tests -- synthetic KeyboardEvent non-reorder assertion waits one paint frame to confirm no state change
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function hasNonZeroTranslate(transform: string): boolean {
  const match =
    /translate(?:3d)?\(\s*(-?\d+(?:\.\d+)?)(?:px)?\s*,\s*(-?\d+(?:\.\d+)?)(?:px)?/u.exec(transform);
  if (!match) return false;
  return Number(match[1]) !== 0 || Number(match[2]) !== 0;
}

async function pointerDrag(
  source: HTMLElement,
  target: HTMLElement,
  options: { readonly pointerType: "mouse" | "touch"; readonly cancelWithEscape?: boolean },
) {
  const start = centerOf(source);
  const end = centerOf(target);
  const pointerId = options.pointerType === "touch" ? 7 : 1;
  const init = (x: number, y: number, buttons: number): PointerEventInit => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    isPrimary: true,
    pointerId,
    pointerType: options.pointerType,
    button: 0,
    buttons,
    clientX: x,
    clientY: y,
  });

  source.dispatchEvent(new PointerEvent("pointerdown", init(start.x, start.y, 1)));
  // Cross the 6px activation threshold smoothly before gliding to the target tile.
  document.dispatchEvent(new PointerEvent("pointermove", init(start.x + 10, start.y, 1)));

  await vi.waitFor(() => {
    expect(document.querySelector("[data-bloom-bot-drag-overlay]")).not.toBeNull();
    expect(document.querySelector("[data-bloom-bot-grid]")?.getAttribute("data-dragging")).toBe(
      "true",
    );
    expect(document.documentElement.hasAttribute("data-bloom-bot-dragging")).toBe(true);
  });

  document.dispatchEvent(
    new PointerEvent("pointermove", init((start.x + end.x) / 2, (start.y + end.y) / 2, 1)),
  );
  document.dispatchEvent(new PointerEvent("pointermove", init(end.x, end.y, 1)));

  if (source !== target) {
    const targetTile = target.closest<HTMLElement>("[data-bloom-bot-tile]");
    if (!targetTile) throw new Error("Target bot tile container not found");
    let nudge = 0;
    await vi.waitFor(() => {
      if (!hasNonZeroTranslate(targetTile.style.transform)) {
        nudge = nudge === 0 ? 1 : 0;
        document.dispatchEvent(new PointerEvent("pointermove", init(end.x + nudge, end.y, 1)));
      }
      expect(hasNonZeroTranslate(targetTile.style.transform)).toBe(true);
    });
  }

  const midDragState = {
    gridDragging:
      document.querySelector("[data-bloom-bot-grid]")?.getAttribute("data-dragging") ?? null,
    rootDragging: document.documentElement.hasAttribute("data-bloom-bot-dragging"),
    placeholderCount: document.querySelectorAll('[data-bot-drag-placeholder="true"]').length,
    overlayKey:
      document
        .querySelector("[data-bloom-bot-drag-overlay]")
        ?.getAttribute("data-bloom-bot-drag-overlay") ?? null,
  };

  if (options.cancelWithEscape) {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  } else {
    document.dispatchEvent(new PointerEvent("pointerup", init(end.x, end.y, 0)));
  }

  await vi.waitFor(() => {
    expect(document.documentElement.hasAttribute("data-bloom-bot-dragging")).toBe(false);
    expect(
      document.querySelector("[data-bloom-bot-grid]")?.getAttribute("data-dragging"),
    ).toBeNull();
  });

  return midDragState;
}

describe("BloomBotDock drag-and-drop sorting", () => {
  it("supports mouse drag across rows with placeholder/overlay feedback, persists order, and preserves active/presence badges", async () => {
    localStorage.clear();
    const onOpen = vi.fn();
    const container = makeSidebarContainer();
    await using screen = await render(
      <SharedTooltipProvider>
        <BloomBotDock
          threads={SAMPLE_BOTS}
          routeThreadKey="env-server:bot-musk"
          environments={ENVIRONMENTS}
          connectedEnvironmentIds={[]}
          primaryEnvironmentId={EnvironmentId.make("env-server")}
          onOpen={onOpen}
          onNewThread={vi.fn()}
          onArchive={vi.fn()}
        />
      </SharedTooltipProvider>,
      { container },
    );

    expect(tileTitles(screen.container)).toEqual(["Musk", "Poteto", "LinXiao", "Kitty", "Tibo"]);

    const tiboBtn = tileButtonByTitle(screen.container, "Tibo");
    const muskBtn = tileButtonByTitle(screen.container, "Musk");
    expect(muskBtn.getAttribute("aria-current")).toBe("page");
    expect(muskBtn.querySelector('[aria-label="Working"]')).not.toBeNull();

    const mid = await pointerDrag(tiboBtn, muskBtn, { pointerType: "mouse" });
    expect(mid.gridDragging).toBe("true");
    expect(mid.rootDragging).toBe(true);
    expect(mid.placeholderCount).toBe(1);
    expect(mid.overlayKey).toBe("env-client:bot-tibo");

    // Reordered DOM + cleared drag state + preserved selected & working indicators
    expect(tileTitles(screen.container)).toEqual(["Tibo", "Musk", "Poteto", "LinXiao", "Kitty"]);
    expect(document.documentElement.hasAttribute("data-bloom-bot-dragging")).toBe(false);
    expect(onOpen).not.toHaveBeenCalled();

    const muskAfter = tileButtonByTitle(screen.container, "Musk");
    const kittyAfter = tileButtonByTitle(screen.container, "Kitty");
    expect(muskAfter.getAttribute("aria-current")).toBe("page");
    expect(muskAfter.querySelector('[aria-label="Working"]')).not.toBeNull();
    expect(kittyAfter.querySelector('[aria-label="Working"]')).not.toBeNull();

    const persisted = JSON.parse(localStorage.getItem(BLOOM_BOT_ORDER_STORAGE_KEY) ?? "[]");
    expect(persisted).toEqual([
      "env-client:bot-tibo",
      "env-server:bot-musk",
      "env-client:bot-poteto",
      "env-macbook:bot-linxiao",
      "env-client:bot-kitty",
    ]);

    // Simulate reload: fresh mount restores persisted order immediately
    await screen.unmount();
    const reloadContainer = makeSidebarContainer();
    await using reloaded = await render(
      <SharedTooltipProvider>
        <BloomBotDock
          threads={SAMPLE_BOTS}
          routeThreadKey="env-server:bot-musk"
          environments={ENVIRONMENTS}
          connectedEnvironmentIds={[]}
          primaryEnvironmentId={EnvironmentId.make("env-server")}
          onOpen={onOpen}
          onNewThread={vi.fn()}
          onArchive={vi.fn()}
        />
      </SharedTooltipProvider>,
      { container: reloadContainer },
    );
    expect(tileTitles(reloaded.container)).toEqual(["Tibo", "Musk", "Poteto", "LinXiao", "Kitty"]);
  });

  it("supports touch pointer dragging and keeps normal clicks opening bots", async () => {
    localStorage.clear();
    const onOpen = vi.fn();
    const container = makeSidebarContainer();
    await using screen = await render(
      <SharedTooltipProvider>
        <BloomBotDock
          threads={SAMPLE_BOTS}
          routeThreadKey="env-server:bot-musk"
          environments={ENVIRONMENTS}
          connectedEnvironmentIds={[]}
          primaryEnvironmentId={EnvironmentId.make("env-server")}
          onOpen={onOpen}
          onNewThread={vi.fn()}
          onArchive={vi.fn()}
        />
      </SharedTooltipProvider>,
      { container },
    );

    const kittyBtn = tileButtonByTitle(screen.container, "Kitty");
    const potetoBtn = tileButtonByTitle(screen.container, "Poteto");

    const mid = await pointerDrag(kittyBtn, potetoBtn, { pointerType: "touch" });
    expect(mid.placeholderCount).toBe(1);
    expect(mid.overlayKey).toBe("env-client:bot-kitty");
    expect(tileTitles(screen.container)).toEqual(["Musk", "Kitty", "Poteto", "LinXiao", "Tibo"]);
    expect(onOpen).not.toHaveBeenCalled();

    // Normal click still opens the Bot cleanly
    await page.elementLocator(tileButtonByTitle(screen.container, "Poteto")).click();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("env-client"),
      threadId: ThreadId.make("bot-poteto"),
    });
  });

  it("supports Alt+Arrow reordering without hijacking plain ArrowUp/ArrowDown, and cancels cleanly on Escape", async () => {
    localStorage.clear();
    const onOpen = vi.fn();
    const container = makeSidebarContainer();
    await using screen = await render(
      <SharedTooltipProvider>
        <BloomBotDock
          threads={SAMPLE_BOTS}
          routeThreadKey="env-server:bot-musk"
          environments={ENVIRONMENTS}
          connectedEnvironmentIds={[]}
          primaryEnvironmentId={EnvironmentId.make("env-server")}
          onOpen={onOpen}
          onNewThread={vi.fn()}
          onArchive={vi.fn()}
        />
      </SharedTooltipProvider>,
      { container },
    );

    const muskBtn = tileButtonByTitle(screen.container, "Musk");
    muskBtn.focus();

    // Plain ArrowDown must NOT reorder (preserves compatibility with vertical carousel navigation)
    muskBtn.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    await waitFrame();
    expect(tileTitles(screen.container)).toEqual(["Musk", "Poteto", "LinXiao", "Kitty", "Tibo"]);

    // Alt+ArrowRight moves Musk right by one slot and persists
    muskBtn.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await waitFrame();
    expect(tileTitles(screen.container)).toEqual(["Poteto", "Musk", "LinXiao", "Kitty", "Tibo"]);

    // Escape during drag reverts without persisting changes
    const beforeCancel = localStorage.getItem(BLOOM_BOT_ORDER_STORAGE_KEY);
    const potetoBtn = tileButtonByTitle(screen.container, "Poteto");
    const linxiaoBtn = tileButtonByTitle(screen.container, "LinXiao");
    const mid = await pointerDrag(potetoBtn, linxiaoBtn, {
      pointerType: "mouse",
      cancelWithEscape: true,
    });
    expect(mid.placeholderCount).toBe(1);
    expect(tileTitles(screen.container)).toEqual(["Poteto", "Musk", "LinXiao", "Kitty", "Tibo"]);
    expect(localStorage.getItem(BLOOM_BOT_ORDER_STORAGE_KEY)).toBe(beforeCancel);
    expect(onOpen).not.toHaveBeenCalled();

    await commands.resetPointer();
  });
});

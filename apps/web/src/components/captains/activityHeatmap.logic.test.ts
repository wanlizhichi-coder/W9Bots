import { describe, expect, it } from "vite-plus/test";

import {
  buildCompactUsageChartModel,
  buildGitHubHeatmapModel,
  clampCarouselIndex,
  clampDragPreviewOffset,
  contributionCountLabel,
  githubDayTooltip,
  githubSummaryLabel,
  INITIAL_WHEEL_GESTURE_STATE,
  nextCarouselIndexForKey,
  normalizeWheelDeltaY,
  parseGitHubPayload,
  parseStoredSlideId,
  parseStoredUsageMetric,
  processWheelGesture,
  resolveVerticalSwipeDelta,
  sanitizeGitHubUsername,
  SIDEBAR_INSIGHT_SLIDES,
  slideIndexForId,
  stepCarouselIndex,
  usageDayTooltip,
  usageSummaryLabel,
  WHEEL_COOLDOWN_MS,
  WHEEL_IDLE_RESET_MS,
  WHEEL_STEP_THRESHOLD_PX,
} from "./sidebarInsightCarousel.logic";
import {
  activityHeatmapWindowStart,
  buildActivityHeatmap,
  dateFromLocalKey,
  formatHeatmapDay,
  HEATMAP_COLLAPSED_STORAGE_KEY,
  HEATMAP_DAYS_PER_WEEK,
  HEATMAP_OLDER_MAX_PAGES,
  HEATMAP_OLDER_PAGE_LIMIT,
  HEATMAP_WEEKS,
  heatmapDayTooltip,
  heatmapSummaryLabel,
  heatmapThreadsForHeatmap,
  isCountableHeatmapThread,
  lastFocusableHeatmapIndex,
  levelForCount,
  localDateKey,
  mergeActivityHeatmapThreads,
  nextHeatmapFocusIndex,
  nextOlderSettledPageStep,
  olderSettledCacheKey,
  olderSettledFingerprint,
  parseCollapsedFlag,
  serializeCollapsedFlag,
  threadCountLabel,
  todayKeyFor,
  type HeatmapNavigationKey,
  type HeatmapThreadLike,
} from "./activityHeatmap.logic";

/** Local-time date, so the assertions hold in any machine timezone. */
const local = (y: number, m: number, d: number, h = 12, min = 0) =>
  new Date(y, m - 1, d, h, min, 0, 0);

const created = (y: number, m: number, d: number, h = 12, min = 0) => ({
  createdAt: local(y, m, d, h, min).toISOString(),
});

const expectConsecutiveLocalDays = (days: ReadonlyArray<{ readonly date: Date }>) => {
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1]!.date;
    const cur = days[i]!.date;
    const expected = new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 1);
    expect([cur.getFullYear(), cur.getMonth(), cur.getDate()]).toEqual([
      expected.getFullYear(),
      expected.getMonth(),
      expected.getDate(),
    ]);
  }
};

describe("activity heatmap window", () => {
  it("lays out 20 columns of Sun–Sat weeks ending in the week that holds today", () => {
    // 2026-12-24 is a Thursday; its week runs Sun 2026-12-20 … Sat 2026-12-26.
    const model = buildActivityHeatmap([], local(2026, 12, 24, 10, 30));

    expect(HEATMAP_WEEKS).toBe(20);
    expect(HEATMAP_DAYS_PER_WEEK).toBe(7);
    expect(model.weeks).toHaveLength(20);
    expect(model.weeks.every((week) => week.length === 7)).toBe(true);
    expect(model.days).toHaveLength(140);
    expect(new Set(model.days.map((day) => day.key)).size).toBe(140);
    expectConsecutiveLocalDays(model.days);

    // Columns start on Sunday and end on Saturday (GitHub-style rows).
    expect(model.weeks[0]![0]!.date.getDay()).toBe(0);
    expect(model.weeks[19]![6]!.date.getDay()).toBe(6);
    expect(model.weeks[0]![0]!.key).toBe("2026-08-09");
    expect(model.weeks[19]![6]!.key).toBe("2026-12-26");

    // Index bookkeeping matches the flattened column-major list.
    model.weeks.forEach((week, weekIndex) => {
      week.forEach((day, dayIndex) => {
        expect(day.weekIndex).toBe(weekIndex);
        expect(day.dayIndex).toBe(dayIndex);
        expect(model.days[weekIndex * 7 + dayIndex]).toBe(day);
      });
    });

    // Today sits in the last column, on its weekday row.
    const today = model.weeks[19]!.find((day) => day.isToday);
    expect(today?.key).toBe("2026-12-24");
    expect(today?.dayIndex).toBe(4);
    expect(model.todayKey).toBe("2026-12-24");
    expect(model.rangeStartKey).toBe("2026-08-09");
    expect(model.rangeEndKey).toBe("2026-12-26");
  });

  it("marks days after today as future and leaves them out of counts", () => {
    // Thursday: Fri 25th and Sat 26th of the current week have not happened yet.
    const model = buildActivityHeatmap([], local(2026, 12, 24, 10, 30));

    const future = model.days.filter((day) => day.isFuture);
    expect(future.map((day) => day.key)).toEqual(["2026-12-25", "2026-12-26"]);
    expect(future.every((day) => day.count === 0 && day.level === 0 && !day.isToday)).toBe(true);

    const visible = model.days.filter((day) => !day.isFuture);
    expect(visible).toHaveLength(19 * 7 + 5); // 19 full weeks + Sun..Thu
    expect(visible.at(-1)?.isToday).toBe(true);
    expect(visible.filter((day) => day.isToday)).toHaveLength(1);
  });

  it("handles weeks that start or end on today", () => {
    const sunday = buildActivityHeatmap([], local(2026, 12, 20, 8, 0));
    expect(sunday.weeks[19]![0]!.isToday).toBe(true);
    expect(sunday.days.filter((day) => day.isFuture)).toHaveLength(6);

    const saturday = buildActivityHeatmap([], local(2026, 12, 26, 23, 59));
    expect(saturday.weeks[19]![6]!.isToday).toBe(true);
    expect(saturday.days.filter((day) => day.isFuture)).toHaveLength(0);
    expect(saturday.days.filter((day) => !day.isFuture)).toHaveLength(140);
  });

  it("crosses year boundaries and DST changes without skipping or duplicating a day", () => {
    const newYear = buildActivityHeatmap([], local(2027, 1, 1, 9, 0));
    expect(newYear.days).toHaveLength(140);
    expect(new Set(newYear.days.map((day) => day.key)).size).toBe(140);
    expectConsecutiveLocalDays(newYear.days);
    expect(newYear.weeks[0]![0]!.key).toBe("2026-08-16");
    expect(newYear.days.some((day) => day.key === "2026-12-31")).toBe(true);
    expect(newYear.weeks[19]![5]!.key).toBe("2027-01-01");

    // March 2026 contains a US DST transition; local calendar days must stay contiguous.
    const dstSpring = buildActivityHeatmap([], new Date(2026, 2, 15, 12));
    expect(dstSpring.days).toHaveLength(140);
    expect(new Set(dstSpring.days.map((day) => day.key)).size).toBe(140);
    expectConsecutiveLocalDays(dstSpring.days);
  });
});

describe("activity heatmap counting", () => {
  it("buckets threads by the local calendar day of createdAt", () => {
    const now = local(2026, 12, 24, 12, 0);
    const model = buildActivityHeatmap(
      [
        created(2026, 12, 24, 0, 5), // today, just after local midnight
        created(2026, 12, 24, 9, 30), // today
        created(2026, 12, 24, 23, 55), // today, just before local midnight
        created(2026, 12, 23, 23, 59), // yesterday
        created(2026, 12, 20, 12), // Sunday of the current week
        created(2026, 8, 9, 0, 0), // first day of the window
        created(2026, 8, 8, 23, 59), // the day before the window
      ],
      now,
    );

    const counts = Object.fromEntries(
      model.days.filter((day) => day.count > 0).map((day) => [day.key, day.count]),
    );
    expect(counts).toEqual({
      "2026-12-24": 3,
      "2026-12-23": 1,
      "2026-12-20": 1,
      "2026-08-09": 1,
    });
    expect(model.totalThreads).toBe(6);
    expect(model.activeDays).toBe(4);
    expect(model.days.find((day) => day.key === "2026-12-24")?.isToday).toBe(true);
    // The bucket key always equals the local date of the parsed timestamp.
    const iso = created(2026, 12, 24, 0, 5).createdAt;
    expect(localDateKey(new Date(iso))).toBe("2026-12-24");
  });

  it("counts settled top-level threads, but skips deleted, archived, subagent and delegated rows", () => {
    const model = buildActivityHeatmap(
      [
        { createdAt: local(2026, 12, 22, 9).toISOString() },
        {
          createdAt: local(2026, 12, 22, 10).toISOString(),
          archivedAt: local(2026, 12, 23).toISOString(),
        },
        {
          createdAt: local(2026, 12, 22, 11).toISOString(),
          deletedAt: local(2026, 12, 23).toISOString(),
        },
        {
          createdAt: local(2026, 12, 22, 12).toISOString(),
          lineage: { relationshipToParent: "subagent" },
        },
        {
          createdAt: local(2026, 12, 22, 13).toISOString(),
          lineage: { relationshipToParent: null, sideChat: true },
        },
        {
          createdAt: local(2026, 12, 22, 14).toISOString(),
          delegatedFrom: { environmentId: "env-1", threadId: "parent" },
        },
      ],
      local(2026, 12, 24, 12),
    );

    expect(model.days.find((day) => day.key === "2026-12-22")?.count).toBe(1);
    expect(model.totalThreads).toBe(1);
  });

  it("ignores invalid, missing and future timestamps", () => {
    const model = buildActivityHeatmap(
      [
        created(2026, 12, 24, 9),
        { createdAt: "not-a-date" },
        { createdAt: "" },
        { createdAt: null },
        {},
        created(2026, 12, 25, 9), // tomorrow inside the current week
        created(2027, 2, 1, 9), // beyond the grid
      ],
      local(2026, 12, 24, 12),
    );

    expect(model.totalThreads).toBe(1);
    expect(model.days.find((day) => day.key === "2026-12-24")?.count).toBe(1);
    const tomorrow = model.days.find((day) => day.key === "2026-12-25");
    expect(tomorrow?.isFuture).toBe(true);
    expect(tomorrow?.count).toBe(0);
    expect(model.days.find((day) => day.key === "2026-12-25")?.level).toBe(0);
  });

  it("returns a quiet zeroed grid for empty data", () => {
    const model = buildActivityHeatmap([], local(2026, 12, 24, 12));

    expect(model.totalThreads).toBe(0);
    expect(model.activeDays).toBe(0);
    expect(model.days.every((day) => day.count === 0 && day.level === 0)).toBe(true);
    expect(heatmapSummaryLabel(model.totalThreads)).toBe("0 threads · 20 weeks");
  });

  it("accepts Date, epoch milliseconds and ISO strings as the reference time", () => {
    const instant = local(2026, 12, 24, 10, 30);
    const expected = buildActivityHeatmap([], instant).todayKey;
    expect(buildActivityHeatmap([], instant.getTime()).todayKey).toBe(expected);
    expect(buildActivityHeatmap([], instant.toISOString()).todayKey).toBe(expected);
    expect(todayKeyFor(instant)).toBe("2026-12-24");
    expect(todayKeyFor(instant.getTime())).toBe("2026-12-24");
    expect(todayKeyFor("2026-12-24T10:30")).toBe("2026-12-24");
    expect(todayKeyFor(local(2026, 12, 24, 23, 59))).toBe("2026-12-24");
    expect(todayKeyFor(local(2026, 12, 25, 0, 0))).toBe("2026-12-25");
  });
});

describe("activity heatmap older-settled merge", () => {
  type TestRow = HeatmapThreadLike & { readonly id: string; readonly environmentId: string };
  const row = (environmentId: string, id: string, extra: Partial<TestRow> = {}): TestRow => ({
    environmentId,
    id,
    createdAt: local(2026, 12, 22, 9).toISOString(),
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null },
    delegatedFrom: null,
    ...extra,
  });

  it("shares one top-level filter across live and older rows", () => {
    expect(isCountableHeatmapThread(row("env-1", "ok"))).toBe(true);
    expect(
      isCountableHeatmapThread(row("env-1", "deleted", { deletedAt: "2026-12-23T00:00:00.000Z" })),
    ).toBe(false);
    expect(
      isCountableHeatmapThread(
        row("env-1", "archived", { archivedAt: "2026-12-23T00:00:00.000Z" }),
      ),
    ).toBe(false);
    expect(
      isCountableHeatmapThread(
        row("env-1", "subagent", { lineage: { relationshipToParent: "subagent" } }),
      ),
    ).toBe(false);
    expect(
      isCountableHeatmapThread(
        row("env-1", "side-chat", { lineage: { relationshipToParent: null, sideChat: true } }),
      ),
    ).toBe(false);
    expect(
      isCountableHeatmapThread(
        row("env-1", "workflow-step", {
          lineage: { relationshipToParent: null, workflowStep: true },
        }),
      ),
    ).toBe(false);
    expect(
      isCountableHeatmapThread(
        row("env-1", "delegated", { delegatedFrom: { environmentId: "env-1", threadId: "p" } }),
      ),
    ).toBe(false);
    expect(isCountableHeatmapThread(null)).toBe(false);
  });

  it("dedupes by environmentId:id with live rows winning", () => {
    const liveRow = row("env-1", "shared", { createdAt: local(2026, 12, 24, 9).toISOString() });
    const olderRow = row("env-1", "shared", { createdAt: local(2026, 12, 1, 9).toISOString() });
    const otherEnvSameId = row("env-2", "shared");
    const olderOnly = row("env-1", "older-only");
    const subagent = row("env-1", "subagent", { lineage: { relationshipToParent: "subagent" } });
    const archivedOlder = row("env-1", "archived-older", {
      archivedAt: "2026-12-23T00:00:00.000Z",
    });

    const merged = mergeActivityHeatmapThreads(
      [liveRow, subagent],
      [olderRow, otherEnvSameId, olderOnly, archivedOlder],
    );

    expect(merged.map((thread) => `${thread.environmentId}:${thread.id}`)).toEqual([
      "env-1:shared",
      "env-2:shared",
      "env-1:older-only",
    ]);
    expect(merged[0]!.createdAt).toBe(liveRow.createdAt);
  });

  it("drops environments hidden by the sidebar filter from both live and older rows", () => {
    const live = [
      row("env-1", "live-1", { createdAt: local(2026, 12, 24, 9).toISOString() }),
      row("env-2", "live-2", { createdAt: local(2026, 12, 24, 9).toISOString() }),
    ];
    const older = [
      row("env-1", "older-1", { createdAt: local(2026, 12, 20, 9).toISOString() }),
      row("env-2", "older-2", { createdAt: local(2026, 12, 20, 9).toISOString() }),
    ];
    const filtered = heatmapThreadsForHeatmap(live, older, ["env-2"]);
    expect(filtered.map((thread) => `${thread.environmentId}:${thread.id}`)).toEqual([
      "env-1:live-1",
      "env-1:older-1",
    ]);
    expect(heatmapThreadsForHeatmap(live, older, [])).toHaveLength(4);
  });

  it("counts merged live + older rows inside the 20-week window", () => {
    // Live rows: recent settled + a stale older copy. Older rows: 2026-12-01 + one outside window.
    const merged = mergeActivityHeatmapThreads(
      [
        row("env-1", "today", { createdAt: local(2026, 12, 24, 9).toISOString() }),
        row("env-1", "dupe", { createdAt: local(2026, 12, 23, 9).toISOString() }),
      ],
      [
        row("env-1", "dupe", { createdAt: local(2026, 12, 23, 10).toISOString() }),
        row("env-1", "older", { createdAt: local(2026, 12, 1, 9).toISOString() }),
        row("env-1", "pre-window", { createdAt: local(2026, 8, 8, 9).toISOString() }),
      ],
    );
    const model = buildActivityHeatmap(merged, local(2026, 12, 24, 12));
    expect(model.totalThreads).toBe(3);
    expect(model.days.find((day) => day.key === "2026-12-23")?.count).toBe(1);
    expect(model.days.find((day) => day.key === "2026-12-01")?.count).toBe(1);
  });
});

describe("activity heatmap project scope and handoff visibility", () => {
  type TestRow = HeatmapThreadLike & { readonly id: string; readonly environmentId: string };
  const row = (environmentId: string, id: string, extra: Partial<TestRow> = {}): TestRow => ({
    environmentId,
    id,
    projectId: "project-1",
    createdAt: local(2026, 12, 22, 9).toISOString(),
    archivedAt: null,
    deletedAt: null,
    lineage: { relationshipToParent: null },
    delegatedFrom: null,
    handoff: null,
    ...extra,
  });
  const keys = (rows: ReadonlyArray<TestRow>) =>
    rows.map((thread) => `${thread.environmentId}:${thread.id}`);

  it("restricts both live and older rows to the sidebar project scope", () => {
    const live = [
      row("env-1", "live-p1", { projectId: "project-1" }),
      row("env-1", "live-p2", { projectId: "project-2" }),
      row("env-2", "live-env2", { projectId: "project-1" }),
    ];
    const older = [
      row("env-1", "older-p1", { projectId: "project-1" }),
      row("env-1", "older-p2", { projectId: "project-2" }),
      row("env-2", "older-env2", { projectId: "project-1" }),
    ];

    expect(keys(heatmapThreadsForHeatmap(live, older, []))).toHaveLength(6);
    expect(
      keys(
        heatmapThreadsForHeatmap(live, older, [], {
          scopedProjectKeys: new Set(["env-1:project-1"]),
        }),
      ),
    ).toEqual(["env-1:live-p1", "env-1:older-p1"]);
    // Environment filter and project scope compose.
    expect(
      keys(
        heatmapThreadsForHeatmap(live, older, ["env-2"], {
          scopedProjectKeys: new Set(["env-1:project-1", "env-2:project-1", "env-1:project-2"]),
        }),
      ),
    ).toEqual(["env-1:live-p1", "env-1:live-p2", "env-1:older-p1", "env-1:older-p2"]);
    expect(
      keys(
        heatmapThreadsForHeatmap(live, older, [], {
          scopedProjectKeys: new Set(["env-1:missing-project"]),
        }),
      ),
    ).toEqual([]);
  });

  it("drops a departed handoff copy when its continuation is listed, even across live/older", () => {
    const copy = row("env-1", "copy", {
      handoff: { state: "departed", environmentId: "env-2", threadId: "continuation" },
    });
    const continuation = row("env-2", "continuation");

    // Continuation backfilled from the older-settled read: still listed, so the copy is hidden.
    expect(keys(heatmapThreadsForHeatmap([copy], [continuation], []))).toEqual([
      "env-2:continuation",
    ]);
    // Both live.
    expect(keys(heatmapThreadsForHeatmap([copy, continuation], [], []))).toEqual([
      "env-2:continuation",
    ]);
    // Continuation absent or archived: the copy stays, matching filterVisibleThreadListThreads.
    expect(keys(heatmapThreadsForHeatmap([copy], [], []))).toEqual(["env-1:copy"]);
    const archivedContinuation = row("env-2", "continuation", {
      archivedAt: "2026-12-23T00:00:00.000Z",
    });
    expect(keys(heatmapThreadsForHeatmap([copy], [archivedContinuation], []))).toEqual([
      "env-1:copy",
    ]);
    // Continuation hidden by the environment filter does not hide the visible copy.
    expect(keys(heatmapThreadsForHeatmap([copy], [continuation], ["env-2"]))).toEqual([
      "env-1:copy",
    ]);
    // Continuation outside the project scope does not hide the scoped copy.
    expect(
      keys(
        heatmapThreadsForHeatmap([copy], [continuation], [], {
          scopedProjectKeys: new Set(["env-1:project-1"]),
        }),
      ),
    ).toEqual(["env-1:copy"]);
  });

  it("keeps delegated tasks under their parent out of the count", () => {
    const delegated = row("env-1", "task");
    expect(
      keys(
        heatmapThreadsForHeatmap([delegated], [], [], {
          // `threadKey(ref)` is `${environmentId}\u0000${threadId}`.
          delegatedUnderParent: new Set(["env-1\u0000task"]),
        }),
      ),
    ).toEqual([]);
  });
});

describe("activity heatmap older-settled cache fingerprint", () => {
  const counts = (entries: ReadonlyArray<[string, number]>) => new Map(entries);
  const base = {
    before: "2026-08-01T00:00:00.000Z",
    counts: counts([
      ["project-1", 3],
      ["project-2", 1],
    ]),
  };
  const source = (fingerprint: string, projectIds: ReadonlyArray<string> | null = null) => ({
    environmentId: "env-1",
    generation: 2,
    before: base.before,
    projectIds,
    fingerprint,
  });

  it("changes when older-settled counts or the cut change, ignoring map order", () => {
    const fingerprint = olderSettledFingerprint(base);
    expect(
      olderSettledFingerprint({
        ...base,
        counts: counts([
          ["project-1", 2],
          ["project-2", 1],
        ]),
      }),
    ).not.toBe(fingerprint);
    expect(olderSettledFingerprint({ ...base, before: "2026-07-01T00:00:00.000Z" })).not.toBe(
      fingerprint,
    );
    expect(
      olderSettledFingerprint({
        ...base,
        counts: counts([
          ["project-2", 1],
          ["project-1", 3],
        ]),
      }),
    ).toBe(fingerprint);
    expect(olderSettledFingerprint(null)).toBe("none");
  });

  it("scopes the fingerprint to the selected project ids", () => {
    const scoped = olderSettledFingerprint(base, ["project-1"]);
    // A change in an unscoped project does not invalidate the scoped read.
    expect(
      olderSettledFingerprint(
        {
          ...base,
          counts: counts([
            ["project-1", 3],
            ["project-2", 9],
          ]),
        },
        ["project-1"],
      ),
    ).toBe(scoped);
    // A change in a scoped project does.
    expect(
      olderSettledFingerprint(
        {
          ...base,
          counts: counts([
            ["project-1", 4],
            ["project-2", 1],
          ]),
        },
        ["project-1"],
      ),
    ).not.toBe(scoped);
  });

  it("changes the read/cache key when the counts fingerprint or project scope changes", () => {
    const baseKey = olderSettledCacheKey(1000, [source(olderSettledFingerprint(base))]);
    const changedCountsKey = olderSettledCacheKey(1000, [
      source(
        olderSettledFingerprint({
          ...base,
          counts: counts([
            ["project-1", 4],
            ["project-2", 1],
          ]),
        }),
      ),
    ]);
    const scopedKey = olderSettledCacheKey(1000, [
      source(olderSettledFingerprint(base, ["project-1"]), ["project-1"]),
    ]);
    expect(changedCountsKey).not.toBe(baseKey);
    expect(scopedKey).not.toBe(baseKey);
    expect(olderSettledCacheKey(1000, [source(olderSettledFingerprint(base))])).toBe(baseKey);
  });
});

describe("activity heatmap older-settled pagination", () => {
  const windowStart = local(2026, 8, 9, 0, 0);
  const windowStartMs = windowStart.getTime();
  const iso = (d: Date) => d.toISOString();
  const pageOf = (count: number, lastSettledAt: string | null, lastId = "t-last") => ({
    count,
    last: lastSettledAt === null ? null : { id: lastId, settledAt: lastSettledAt },
  });

  it("continues with a (settledAt, threadId) cursor while the last row is inside the window", () => {
    const lastSettledAt = iso(local(2026, 12, 20, 8, 0));
    const step = nextOlderSettledPageStep({
      pageIndex: 0,
      windowStartMs,
      ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, lastSettledAt, "t-50"),
    });
    expect(step).toEqual({
      stop: false,
      reason: null,
      nextCursor: { settledAt: lastSettledAt, threadId: "t-50" },
    });
    expect(HEATMAP_OLDER_PAGE_LIMIT).toBe(50);
    expect(HEATMAP_OLDER_MAX_PAGES).toBe(60);
  });

  it("stops on a short or empty page", () => {
    const lastSettledAt = iso(local(2026, 12, 20, 8, 0));
    expect(
      nextOlderSettledPageStep({ pageIndex: 0, windowStartMs, ...pageOf(49, lastSettledAt) }),
    ).toMatchObject({ stop: true, reason: "short-page", nextCursor: null });
    expect(
      nextOlderSettledPageStep({ pageIndex: 0, windowStartMs, ...pageOf(1, lastSettledAt) }),
    ).toMatchObject({ stop: true, reason: "short-page" });
    expect(
      nextOlderSettledPageStep({ pageIndex: 0, windowStartMs, count: 0, last: null }),
    ).toMatchObject({ stop: true, reason: "empty-page" });
  });

  it("stops when the last row has no settledAt or a settledAt earlier than the window start", () => {
    expect(
      nextOlderSettledPageStep({
        pageIndex: 0,
        windowStartMs,
        count: HEATMAP_OLDER_PAGE_LIMIT,
        last: { id: "t-50", settledAt: null },
      }),
    ).toMatchObject({ stop: true, reason: "missing-settled-at", nextCursor: null });
    expect(
      nextOlderSettledPageStep({
        pageIndex: 0,
        windowStartMs,
        count: HEATMAP_OLDER_PAGE_LIMIT,
        last: null,
      }),
    ).toMatchObject({ stop: true, reason: "missing-settled-at" });

    // One millisecond before the local window start stops; exactly at the start continues.
    const beforeWindow = nextOlderSettledPageStep({
      pageIndex: 0,
      windowStartMs,
      ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, iso(new Date(windowStartMs - 1))),
    });
    expect(beforeWindow).toMatchObject({ stop: true, reason: "before-window", nextCursor: null });

    const atWindowStart = nextOlderSettledPageStep({
      pageIndex: 0,
      windowStartMs,
      ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, iso(windowStart)),
    });
    expect(atWindowStart.stop).toBe(false);
  });

  it("enforces the hard page cap (60 pages = 3,000 rows) and duplicate cursors", () => {
    const lastSettledAt = iso(local(2026, 12, 20, 8, 0));
    expect(
      nextOlderSettledPageStep({
        pageIndex: HEATMAP_OLDER_MAX_PAGES - 1,
        windowStartMs,
        ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, lastSettledAt),
      }),
    ).toMatchObject({ stop: true, reason: "max-pages", nextCursor: null });
    expect(
      nextOlderSettledPageStep({
        pageIndex: HEATMAP_OLDER_MAX_PAGES - 2,
        windowStartMs,
        ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, lastSettledAt),
      }).stop,
    ).toBe(false);

    const seenCursors = new Set([`${lastSettledAt}|t-50`]);
    expect(
      nextOlderSettledPageStep({
        pageIndex: 0,
        windowStartMs,
        seenCursors,
        ...pageOf(HEATMAP_OLDER_PAGE_LIMIT, lastSettledAt, "t-50"),
      }),
    ).toMatchObject({ stop: true, reason: "duplicate-cursor", nextCursor: null });
  });

  it("uses the shared local window start helper", () => {
    const start = activityHeatmapWindowStart(local(2026, 12, 24, 10, 30));
    expect(localDateKey(start)).toBe("2026-08-09");
    expect(start.getHours()).toBe(0);
    expect(activityHeatmapWindowStart(local(2026, 12, 20, 0, 0)).getDate()).toBe(9);
  });
});

describe("activity heatmap keyboard navigation", () => {
  // 2026-12-24 is Thursday: last valid index is 19*7 + 4 = 137 (today); 138/139 are future.
  const model = buildActivityHeatmap([], local(2026, 12, 24, 12));
  const todayIndex = lastFocusableHeatmapIndex(model.days);
  const move = (index: number, key: HeatmapNavigationKey) =>
    nextHeatmapFocusIndex(model.days, index, key);

  it("defaults focus to today (the last non-future cell)", () => {
    expect(todayIndex).toBe(137);
    expect(model.days[todayIndex]!.isToday).toBe(true);
    expect(model.days[todayIndex]!.key).toBe("2026-12-24");
    expect(model.days.filter((day) => day.isFuture).map((day) => day.key)).toEqual([
      "2026-12-25",
      "2026-12-26",
    ]);
  });

  it("moves within a week row and across week columns", () => {
    expect(move(todayIndex, "ArrowLeft")).toBe(130); // Thu, previous week
    expect(move(130, "ArrowLeft")).toBe(123);
    expect(move(todayIndex, "ArrowUp")).toBe(136); // Wed 2026-12-23
    expect(move(136, "ArrowDown")).toBe(137);
    expect(move(137, "ArrowLeft")).toBe(130);
    expect(move(130, "ArrowRight")).toBe(137);
  });

  it("crosses week columns with ArrowUp/ArrowDown on Sunday/Saturday", () => {
    const saturdayIdx = 19 * 7 + 5; // 2026-12-26 would be future -> use an earlier Saturday: week 18 day 6
    const saturday = 18 * 7 + 6; // 2026-12-19
    expect(model.days[saturday]!.dayIndex).toBe(6);
    expect(move(saturday, "ArrowDown")).toBe(19 * 7 + 0); // Sun 2026-12-20
    const sunday = 19 * 7 + 0;
    expect(move(sunday, "ArrowUp")).toBe(saturday);
    // index 138/139 are future; focus never enters them.
    expect(move(todayIndex, "ArrowDown")).toBe(todayIndex);
    expect(move(todayIndex, "ArrowRight")).toBe(todayIndex);
    expect(saturdayIdx).toBe(138); // sanity: the future Saturday index
  });

  it("clamps at the first/last valid cells and supports Home/End", () => {
    expect(move(0, "ArrowLeft")).toBe(0);
    expect(move(0, "ArrowUp")).toBe(0);
    expect(move(3, "ArrowLeft")).toBe(3);
    expect(move(todayIndex, "End")).toBe(todayIndex);
    expect(move(0, "End")).toBe(todayIndex);
    expect(move(todayIndex, "Home")).toBe(0);
    expect(move(50, "Home")).toBe(0);
    expect(move(0, "ArrowDown")).toBe(1);
    expect(move(1, "ArrowRight")).toBe(8);
  });

  it("handles a full Saturday week (no future cells) and clamps out-of-range active index", () => {
    const saturdayModel = buildActivityHeatmap([], local(2026, 12, 26, 23, 59));
    const last = lastFocusableHeatmapIndex(saturdayModel.days);
    expect(last).toBe(139);
    expect(nextHeatmapFocusIndex(saturdayModel.days, 999, "ArrowUp")).toBe(138);
    expect(nextHeatmapFocusIndex(saturdayModel.days, 999, "Home")).toBe(0);
    expect(nextHeatmapFocusIndex(saturdayModel.days, -5, "ArrowDown")).toBe(1);
    expect(nextHeatmapFocusIndex(saturdayModel.days, 139, "ArrowDown")).toBe(139);
  });
});

describe("activity heatmap intensity levels", () => {
  it("maps daily counts onto five GitHub-style levels", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 12, 100].map(levelForCount)).toEqual([
      0, 1, 2, 2, 3, 3, 3, 4, 4, 4,
    ]);
    expect(levelForCount(-3)).toBe(0);
    expect(levelForCount(Number.NaN)).toBe(0);
  });

  it("colors each day cell from its own count", () => {
    const model = buildActivityHeatmap(
      [
        ...Array.from({ length: 1 }, () => created(2026, 12, 21, 9)),
        ...Array.from({ length: 3 }, () => created(2026, 12, 22, 9)),
        ...Array.from({ length: 6 }, () => created(2026, 12, 23, 9)),
        ...Array.from({ length: 8 }, () => created(2026, 12, 24, 9)),
      ],
      local(2026, 12, 24, 20),
    );

    const levelOn = (key: string) => model.days.find((day) => day.key === key)?.level;
    expect(levelOn("2026-12-20")).toBe(0);
    expect(levelOn("2026-12-21")).toBe(1);
    expect(levelOn("2026-12-22")).toBe(2);
    expect(levelOn("2026-12-23")).toBe(3);
    expect(levelOn("2026-12-24")).toBe(4);
  });
});

describe("activity heatmap labels & persistence", () => {
  it("formats dates, thread counts and tooltips", () => {
    expect(formatHeatmapDay(local(2026, 12, 24))).toBe("Dec 24, 2026");
    expect(formatHeatmapDay(local(2026, 1, 5))).toBe("Jan 5, 2026");
    expect(threadCountLabel(0)).toBe("0 threads");
    expect(threadCountLabel(1)).toBe("1 thread");
    expect(threadCountLabel(627)).toBe("627 threads");
    expect(heatmapDayTooltip({ date: local(2026, 12, 24), count: 0 })).toBe(
      "Dec 24, 2026 · 0 threads",
    );
    expect(heatmapDayTooltip({ date: local(2026, 12, 24), count: 1 })).toBe(
      "Dec 24, 2026 · 1 thread",
    );
    expect(heatmapDayTooltip({ date: local(2026, 12, 24), count: 12 })).toBe(
      "Dec 24, 2026 · 12 threads",
    );
    expect(heatmapSummaryLabel(627)).toBe("627 threads · 20 weeks");
    expect(heatmapSummaryLabel(1)).toBe("1 thread · 20 weeks");
  });

  it("round-trips the local date key helper and rejects invalid keys", () => {
    expect(localDateKey(local(2026, 1, 5))).toBe("2026-01-05");
    const parsed = dateFromLocalKey("2026-12-24");
    expect(parsed).not.toBeNull();
    expect(localDateKey(parsed!)).toBe("2026-12-24");
    expect(parsed!.getHours()).toBe(0);
    expect(dateFromLocalKey("2026-02-31")).toBeNull();
    expect(dateFromLocalKey("2026-13-01")).toBeNull();
    expect(dateFromLocalKey("nope")).toBeNull();
  });

  it("defaults to expanded and parses persisted collapse flags", () => {
    expect(HEATMAP_COLLAPSED_STORAGE_KEY).toBe("w9bots:activity-heatmap-collapsed:v1");
    expect(parseCollapsedFlag(null)).toBe(false);
    expect(parseCollapsedFlag(undefined)).toBe(false);
    expect(parseCollapsedFlag("")).toBe(false);
    expect(parseCollapsedFlag("0")).toBe(false);
    expect(parseCollapsedFlag("false")).toBe(false);
    expect(parseCollapsedFlag("1")).toBe(true);
    expect(parseCollapsedFlag("true")).toBe(true);
    expect(parseCollapsedFlag(" TRUE ")).toBe(true);
    expect(serializeCollapsedFlag(true)).toBe("1");
    expect(serializeCollapsedFlag(false)).toBe("0");
  });
});

describe("sidebar insight vertical carousel navigation & gestures", () => {
  it("clamps and steps indices safely with optional looping", () => {
    expect(clampCarouselIndex(-3, 3)).toBe(0);
    expect(clampCarouselIndex(1.9, 3)).toBe(1);
    expect(clampCarouselIndex(99, 3)).toBe(2);
    expect(clampCarouselIndex(1, 0)).toBe(0);

    // Default: clamp at boundaries (no wrap jump).
    expect(stepCarouselIndex(0, -1, 3)).toBe(0);
    expect(stepCarouselIndex(0, 1, 3)).toBe(1);
    expect(stepCarouselIndex(2, 1, 3)).toBe(2);
    expect(stepCarouselIndex(2, -1, 3)).toBe(1);

    // Optional wrap mode when requested.
    expect(stepCarouselIndex(0, -1, 3, { loop: true })).toBe(2);
    expect(stepCarouselIndex(2, 1, 3, { loop: true })).toBe(0);
  });

  it("maps ArrowUp/ArrowDown/Home/End keys cleanly and ignores unrelated keys", () => {
    expect(nextCarouselIndexForKey(0, "ArrowDown", 3)).toBe(1);
    expect(nextCarouselIndexForKey(1, "ArrowUp", 3)).toBe(0);
    expect(nextCarouselIndexForKey(0, "ArrowUp", 3)).toBe(0);
    expect(nextCarouselIndexForKey(2, "ArrowDown", 3)).toBe(2);
    expect(nextCarouselIndexForKey(2, "Home", 3)).toBe(0);
    expect(nextCarouselIndexForKey(0, "End", 3)).toBe(2);
    expect(nextCarouselIndexForKey(1, "ArrowLeft", 3)).toBeNull();
    expect(nextCarouselIndexForKey(1, "Enter", 3)).toBeNull();
  });

  it("normalizes wheel delta modes and accumulates vertical wheel steps with inertia cooldown", () => {
    expect(normalizeWheelDeltaY(3, 1)).toBe(48);
    expect(normalizeWheelDeltaY(1, 2)).toBe(100);
    expect(normalizeWheelDeltaY(24, 0)).toBe(24);

    // Sub-threshold vertical scroll accumulates and prevents outer scroll jitter.
    const first = processWheelGesture(INITIAL_WHEEL_GESTURE_STATE, {
      deltaX: 0,
      deltaY: 20,
      deltaMode: 0,
      nowMs: 1000,
      currentIndex: 0,
      count: 3,
    });
    expect(first.delta).toBe(0);
    expect(first.shouldPreventDefault).toBe(true);
    expect(first.nextState.accumulatedY).toBe(20);

    // Crossing threshold emits exactly +1 and activates cooldown.
    const second = processWheelGesture(first.nextState, {
      deltaX: 0,
      deltaY: WHEEL_STEP_THRESHOLD_PX - 15,
      deltaMode: 0,
      nowMs: 1040,
      currentIndex: 0,
      count: 3,
    });
    expect(second.delta).toBe(1);
    expect(second.shouldPreventDefault).toBe(true);
    expect(second.nextState.cooldownUntilMs).toBe(1040 + WHEEL_COOLDOWN_MS);

    // Inertial tail events during cooldown are swallowed without double-skipping.
    const inertia = processWheelGesture(second.nextState, {
      deltaX: 0,
      deltaY: 120,
      deltaMode: 0,
      nowMs: 1040 + 80,
      currentIndex: 1,
      count: 3,
    });
    expect(inertia.delta).toBe(0);
    expect(inertia.shouldPreventDefault).toBe(true);

    // After cooldown expires, a fresh flick advances again.
    const afterCooldown = processWheelGesture(inertia.nextState, {
      deltaX: 0,
      deltaY: 45,
      deltaMode: 0,
      nowMs: 1040 + WHEEL_COOLDOWN_MS + 10,
      currentIndex: 1,
      count: 3,
    });
    expect(afterCooldown.delta).toBe(1);
    expect(afterCooldown.shouldPreventDefault).toBe(true);

    // Idle timeout resets partial accumulation.
    const idleReset = processWheelGesture(first.nextState, {
      deltaX: 0,
      deltaY: 20,
      deltaMode: 0,
      nowMs: 1000 + WHEEL_IDLE_RESET_MS + 20,
      currentIndex: 0,
      count: 3,
    });
    expect(idleReset.delta).toBe(0);
    expect(idleReset.nextState.accumulatedY).toBe(20);
  });

  it("ignores pinch-zoom, horizontal wheel, and passes through boundary wheel scrolls", () => {
    const pinch = processWheelGesture(INITIAL_WHEEL_GESTURE_STATE, {
      deltaX: 0,
      deltaY: 80,
      deltaMode: 0,
      ctrlKey: true,
      nowMs: 1000,
      currentIndex: 1,
      count: 3,
    });
    expect(pinch.delta).toBe(0);
    expect(pinch.shouldPreventDefault).toBe(false);

    const horizontal = processWheelGesture(INITIAL_WHEEL_GESTURE_STATE, {
      deltaX: 60,
      deltaY: 20,
      deltaMode: 0,
      nowMs: 1000,
      currentIndex: 1,
      count: 3,
    });
    expect(horizontal.delta).toBe(0);
    expect(horizontal.shouldPreventDefault).toBe(false);

    // Scrolling up at slide 0 or down at last slide does not trap outer scroll.
    const topBoundary = processWheelGesture(INITIAL_WHEEL_GESTURE_STATE, {
      deltaX: 0,
      deltaY: -60,
      deltaMode: 0,
      nowMs: 1000,
      currentIndex: 0,
      count: 3,
    });
    expect(topBoundary.delta).toBe(0);
    expect(topBoundary.shouldPreventDefault).toBe(false);

    const bottomBoundary = processWheelGesture(INITIAL_WHEEL_GESTURE_STATE, {
      deltaX: 0,
      deltaY: 60,
      deltaMode: 0,
      nowMs: 1000,
      currentIndex: 2,
      count: 3,
    });
    expect(bottomBoundary.delta).toBe(0);
    expect(bottomBoundary.shouldPreventDefault).toBe(false);
  });

  it("resolves vertical touch swipes and applies rubber-band preview clamping", () => {
    // Swipe UP -> next slide (+1); swipe DOWN -> previous slide (-1).
    expect(resolveVerticalSwipeDelta(4, -40)).toBe(1);
    expect(resolveVerticalSwipeDelta(-5, 42)).toBe(-1);
    // Too short or mostly horizontal -> no switch.
    expect(resolveVerticalSwipeDelta(0, -18)).toBe(0);
    expect(resolveVerticalSwipeDelta(50, -35)).toBe(0);

    // Rubber-band resists pulling past top/bottom bounds.
    expect(clampDragPreviewOffset(40, 0, 3)).toBeLessThan(clampDragPreviewOffset(40, 1, 3));
    expect(Math.abs(clampDragPreviewOffset(-40, 2, 3))).toBeLessThan(
      Math.abs(clampDragPreviewOffset(-40, 1, 3)),
    );
    expect(clampDragPreviewOffset(200, 1, 3, 24)).toBe(24);
    expect(clampDragPreviewOffset(-200, 1, 3, 24)).toBe(-24);
  });

  it("parses persisted slide IDs, usage metrics, and sanitizes GitHub usernames", () => {
    expect(parseStoredSlideId("github")).toBe("github");
    expect(parseStoredSlideId(" USAGE ")).toBe("usage");
    expect(parseStoredSlideId("unknown")).toBe("activity");
    expect(parseStoredSlideId(null)).toBe("activity");
    expect(slideIndexForId(SIDEBAR_INSIGHT_SLIDES, "usage")).toBe(2);
    expect(slideIndexForId(SIDEBAR_INSIGHT_SLIDES, "missing")).toBe(0);

    expect(parseStoredUsageMetric("cost")).toBe("cost");
    expect(parseStoredUsageMetric("tokens")).toBe("tokens");
    expect(parseStoredUsageMetric(null)).toBe("tokens");

    expect(sanitizeGitHubUsername("@wanlizhichi-coder")).toBe("wanlizhichi-coder");
    expect(sanitizeGitHubUsername("octocat")).toBe("octocat");
    expect(sanitizeGitHubUsername("bad/user?x=1")).toBeNull();
    expect(sanitizeGitHubUsername("-leading-dash")).toBeNull();
    expect(sanitizeGitHubUsername("")).toBeNull();
  });
});

describe("sidebar GitHub & Usage insight slide models", () => {
  it("parses static and public GitHub contribution payloads and rejects invalid data", () => {
    expect(parseGitHubPayload(null)).toBeNull();
    expect(parseGitHubPayload("<html>fallback</html>")).toBeNull();
    expect(parseGitHubPayload({ username: "octocat" })).toBeNull();

    const parsed = parseGitHubPayload({
      username: "wanlizhichi-coder",
      updatedAt: "2026-12-24T04:00:00Z",
      contributions: [
        { date: "2026-12-23", count: 4, level: 2 },
        { date: "2026-12-24", count: 9, level: 4 },
        { date: "not-a-date", count: 5, level: 2 },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.username).toBe("wanlizhichi-coder");
    expect(parsed!.entries).toHaveLength(2);
  });

  it("builds a 20-week GitHub heatmap aligned to the same local window and formats labels", () => {
    const model = buildGitHubHeatmapModel(
      [
        { date: "2026-12-22", count: 1, level: 1 },
        { date: "2026-12-24", count: 6, level: 3 },
        // Future day after today is ignored.
        { date: "2026-12-25", count: 10, level: 4 },
        // Day before window start is ignored.
        { date: "2025-01-01", count: 20, level: 4 },
      ],
      local(2026, 12, 24, 15, 0),
    );

    expect(model.days).toHaveLength(140);
    expect(model.totalContributions).toBe(7);
    expect(model.activeDays).toBe(2);
    expect(model.days.find((d) => d.key === "2026-12-24")?.level).toBe(3);
    expect(model.days.find((d) => d.key === "2026-12-25")?.isFuture).toBe(true);
    expect(model.days.find((d) => d.key === "2026-12-25")?.count).toBe(0);

    expect(contributionCountLabel(1)).toBe("1 contribution");
    expect(contributionCountLabel(7)).toBe("7 contributions");
    expect(githubSummaryLabel(7)).toBe("7 contributions · 20 weeks");
    expect(githubDayTooltip({ date: local(2026, 12, 24), count: 6 })).toBe(
      "Dec 24, 2026 · 6 contributions",
    );
  });

  it("builds Usage daily SVG curve with zero-filled days and exact token/cost formatting", () => {
    const days = ["2026-12-22", "2026-12-23", "2026-12-24"];
    const daily = [
      { day: "2026-12-22", totalTokens: 500_000, costUsd: 1.25 },
      { day: "2026-12-24", totalTokens: 1_500_000, costUsd: 3.75 },
    ];

    const tokenModel = buildCompactUsageChartModel(days, daily, "tokens");
    expect(tokenModel.points).toHaveLength(3);
    expect(tokenModel.points[1]!.totalTokens).toBe(0);
    expect(tokenModel.totalTokens).toBe(2_000_000);
    expect(tokenModel.totalCostUsd).toBeCloseTo(5.0, 5);
    expect(tokenModel.peakValue).toBe(1_500_000);
    expect(tokenModel.activeDays).toBe(2);
    expect(tokenModel.linePath.startsWith("M")).toBe(true);
    expect(tokenModel.areaPath.endsWith("Z")).toBe(true);
    expect(tokenModel.linePath).not.toContain("NaN");

    const costModel = buildCompactUsageChartModel(days, daily, "cost");
    expect(costModel.peakValue).toBe(3.75);
    expect(usageSummaryLabel(2_000_000, 5, "tokens", 30)).toBe("2M · 30d");
    expect(usageSummaryLabel(2_000_000, 5, "cost", 30)).toBe("$5.00 · 30d");
    expect(usageDayTooltip({ day: "2026-12-24", totalTokens: 1_500_000, costUsd: 3.75 })).toBe(
      "Dec 24, 2026 · 1.50M · $3.75",
    );

    // All-zero series renders flat baseline without NaN or area fill.
    const emptyModel = buildCompactUsageChartModel(days, [], "tokens");
    expect(emptyModel.peakValue).toBe(0);
    expect(emptyModel.areaPath).toBe("");
    expect(emptyModel.linePath).not.toContain("NaN");
  });
});

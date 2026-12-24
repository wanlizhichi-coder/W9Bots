import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  createEnvironmentQueryAtomFamily,
  selectEnvironmentQueryData,
} from "@t3tools/client-runtime/state/runtime";
import { request } from "@t3tools/client-runtime/rpc";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  type EnvironmentId,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentShell } from "../../state/shell";
import { olderSettledThreads } from "../../state/threads";
import {
  HEATMAP_OLDER_MAX_PAGES,
  HEATMAP_OLDER_PAGE_LIMIT,
  nextOlderSettledPageStep,
  olderSettledCacheKey,
  olderSettledFingerprint,
} from "./activityHeatmap.logic";

/**
 * Read-only backfill for the Activity heatmap.
 *
 * Older settled threads that the shell snapshot omitted (`olderSettled` cut) are paged from
 * `orchestration.getOlderSettledThreads` (limit 50, all projects) until the page leaves the
 * 20-week window. This module deliberately never touches `useOlderSettledShelf` or
 * `threadFamilies.mountRows`: results stay local to the heatmap, so the sidebar's Settled
 * shelf, thread list and scroll position are unaffected.
 */

interface OlderSettledReadInput {
  readonly generation: number;
  readonly before: string;
  readonly windowStartMs: number;
  /** Scoped projects (`projectIds`) to read, or null for every project of the environment. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  /**
   * `olderSettledFingerprint` of the environment's cut and project counts. Part of the query key
   * so an archive / unsettle / newly older-settled row starts a fresh read instead of reusing
   * the permanently-fresh cached result.
   */
  readonly countsFingerprint: string;
}

const olderSettledReadAtom = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "web:activity-heatmap:older-settled",
  staleTimeMs: Number.POSITIVE_INFINITY,
  idleTtlMs: 0,
  execute: Effect.fn("ActivityHeatmap.readOlderSettled")(function* (input: OlderSettledReadInput) {
    const rows: OrchestrationV2ThreadShell[] = [];
    const seenCursors = new Set<string>();
    let cursor: OrchestrationV2OlderSettledCursor = { settledAt: input.before };

    for (let pageIndex = 0; pageIndex < HEATMAP_OLDER_MAX_PAGES; pageIndex += 1) {
      const page = yield* request(ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads, {
        before: cursor,
        // Scoped projects follow the sidebar's project scope; null reads every project.
        ...(input.projectIds === null ? {} : { projectIds: input.projectIds }),
        limit: HEATMAP_OLDER_PAGE_LIMIT,
        compactShell: true,
        compactIds: true,
      });
      rows.push(...page.threads);

      const lastRaw = page.threads.at(-1);
      const step = nextOlderSettledPageStep({
        count: page.threads.length,
        last:
          lastRaw === undefined
            ? null
            : {
                id: lastRaw.id,
                settledAt:
                  lastRaw.settledAt === null ? null : DateTime.formatIso(lastRaw.settledAt),
              },
        pageIndex,
        windowStartMs: input.windowStartMs,
        seenCursors,
      });
      if (step.stop || step.nextCursor === null) break;

      seenCursors.add(`${step.nextCursor.settledAt}|${step.nextCursor.threadId}`);
      cursor = {
        settledAt: step.nextCursor.settledAt as OrchestrationV2OlderSettledCursor["settledAt"],
        threadId: step.nextCursor.threadId as NonNullable<
          OrchestrationV2OlderSettledCursor["threadId"]
        >,
      };
    }

    return rows;
  }),
});

export interface ActivityHeatmapOlderState {
  /** Presented rows from every environment whose backfill finished. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly pending: boolean;
  /** At least one environment's read failed; its rows are quietly left out. */
  readonly failed: boolean;
}

const EMPTY_OLDER_STATE: ActivityHeatmapOlderState = Object.freeze({
  threads: Object.freeze([] as EnvironmentThreadShell[]),
  pending: false,
  failed: false,
});
const EMPTY_OLDER_ATOM = Atom.make(EMPTY_OLDER_STATE);

const presentedBySource = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ReadonlyArray<EnvironmentThreadShell>
>();

function presentRows(
  environmentId: EnvironmentId,
  rows: ReadonlyArray<OrchestrationV2ThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  let presented = presentedBySource.get(rows);
  if (presented === undefined) {
    presented = rows.map((thread) => presentThreadShell(environmentId, thread, null));
    presentedBySource.set(rows, presented);
  }
  return presented;
}

/**
 * Completed results keyed by window start + each environment's generation/cut. A collapse and
 * re-expand with unchanged inputs reuses the cached rows instead of re-reading; a reconnect
 * (generation), new cut (`older.before`), midnight rollover or environment-filter change misses.
 */
const completedCache = new Map<string, ActivityHeatmapOlderState>();
const MAX_COMPLETED_CACHE_ENTRIES = 8;

function rememberCompleted(key: string, state: ActivityHeatmapOlderState): void {
  completedCache.delete(key);
  completedCache.set(key, state);
  while (completedCache.size > MAX_COMPLETED_CACHE_ENTRIES) {
    const oldest = completedCache.keys().next().value;
    if (oldest === undefined) break;
    completedCache.delete(oldest);
  }
}

interface OlderStateKey {
  readonly windowStartMs: number;
  readonly excluded: ReadonlyArray<EnvironmentId>;
  /** Sorted sidebar project scope keys (`environmentId:projectId`), or null for all projects. */
  readonly scoped: ReadonlyArray<string> | null;
}

const olderStateAtom = Atom.family((key: string) => {
  const { windowStartMs, excluded, scoped } = JSON.parse(key) as OlderStateKey;
  const excludedSet = new Set<EnvironmentId>(excluded);

  return Atom.make((get): ActivityHeatmapOlderState => {
    const catalog = get(environmentCatalog.catalogValueAtom);
    const enabledIds = [...enabledEnvironmentIds(catalog)];
    // Per-environment project scope, mirroring the sidebar's `resolveOlderSettledScopes`:
    // null lists every project; a scoped set omits environments with no scoped project.
    const scopeByEnvironment = new Map<EnvironmentId, ReadonlyArray<ProjectId> | null>();
    if (scoped === null) {
      for (const environmentId of enabledIds) scopeByEnvironment.set(environmentId, null);
    } else {
      for (const scope of resolveOlderSettledScopes({
        environmentIds: enabledIds,
        scopedProjectKeys: new Set(scoped),
      })) {
        scopeByEnvironment.set(scope.environmentId, scope.projectIds);
      }
    }

    const sources: Array<{
      readonly environmentId: EnvironmentId;
      readonly generation: number;
      readonly before: string;
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      readonly fingerprint: string;
    }> = [];

    for (const environmentId of enabledIds) {
      if (excludedSet.has(environmentId)) continue;
      if (!scopeByEnvironment.has(environmentId)) continue;
      const projectIds = scopeByEnvironment.get(environmentId) ?? null;
      const older = get(olderSettledThreads.olderSettledAtom(environmentId));
      // No cut, or every omitted thread settled before the window (createdAt <= settledAt).
      if (older === null || older.beforeMs <= windowStartMs) continue;
      const shell = get(environmentShell.stateValueAtom(environmentId));
      // A cached shell (generation 0) has no authoritative snapshot yet; wait for the next one.
      if (shell.generation === 0) continue;
      sources.push({
        environmentId,
        generation: shell.generation,
        before: older.before,
        projectIds,
        fingerprint: olderSettledFingerprint(older, projectIds),
      });
    }

    if (sources.length === 0) return EMPTY_OLDER_STATE;
    sources.sort((left, right) => left.environmentId.localeCompare(right.environmentId));

    // The per-environment counts fingerprint is part of the key: archiving, unsettling or a
    // newly older-settled row changes it and invalidates both the query atom and completed cache.
    const cacheKey = olderSettledCacheKey(windowStartMs, sources);
    const cached = completedCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const threads: EnvironmentThreadShell[] = [];
    let pending = false;
    let failed = false;

    for (const source of sources) {
      const result = get(
        olderSettledReadAtom({
          environmentId: source.environmentId,
          input: {
            generation: source.generation,
            before: source.before,
            windowStartMs,
            projectIds: source.projectIds,
            countsFingerprint: source.fingerprint,
          },
        }),
      );
      const page = selectEnvironmentQueryData(result);
      if (page === null) {
        if (!result.waiting && AsyncResult.isFailure(result)) failed = true;
        else pending = true;
        continue;
      }
      if (result.waiting) pending = true;
      threads.push(...presentRows(source.environmentId, page));
    }

    if (pending || failed) {
      return { threads: Object.freeze(threads), pending, failed };
    }
    const complete: ActivityHeatmapOlderState = Object.freeze({
      threads: Object.freeze(threads),
      pending: false,
      failed: false,
    });
    rememberCompleted(cacheKey, complete);
    return complete;
  }).pipe(Atom.withLabel(`web-activity-heatmap-older:${key}`));
});

export interface UseActivityHeatmapOlderOptions {
  /** False while collapsed or when the caller supplies its own thread list. */
  readonly enabled: boolean;
  /** Sidebar environment filter: hidden environments are left out of the heatmap too. */
  readonly excludedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** Sidebar project scope keys (`environmentId:projectId`); null/undefined lists all projects. */
  readonly scopedProjectKeys?: ReadonlySet<string> | null | undefined;
  /** Local-midnight epoch ms of the first heatmap day. */
  readonly windowStartMs: number;
}

/**
 * Subscribes the heatmap to the older-settled backfill for every enabled, non-excluded
 * environment. Unsubscribing (collapse, unmount, key change) drops the query atoms; their
 * `idleTtlMs: 0` interrupts in-flight page reads and discards stale results.
 */
export function useActivityHeatmapOlderThreads(
  options: UseActivityHeatmapOlderOptions,
): ActivityHeatmapOlderState {
  const { enabled, excludedEnvironmentIds, scopedProjectKeys, windowStartMs } = options;
  const excluded = useMemo(
    () => [...new Set(excludedEnvironmentIds)].sort(),
    [excludedEnvironmentIds],
  );
  const scoped = useMemo(
    () =>
      scopedProjectKeys == null ? null : [...new Set(scopedProjectKeys)].sort(),
    [scopedProjectKeys],
  );
  const key = useMemo(
    () => JSON.stringify({ windowStartMs, excluded, scoped } satisfies OlderStateKey),
    [windowStartMs, excluded, scoped],
  );
  const active = enabled && Number.isFinite(windowStartMs);
  return useAtomValue(active ? olderStateAtom(key) : EMPTY_OLDER_ATOM);
}

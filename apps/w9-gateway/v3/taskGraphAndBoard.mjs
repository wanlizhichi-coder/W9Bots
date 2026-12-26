/**
 * W9Bots v3 — Task Graph, Board & File Leases (Phase 2 · Wave A / S6)
 *
 * Zero external npm dependencies (Node.js v26 built-ins only).
 *
 * Implements:
 *   1. AgentTeams 9-state Chief-of-Staff task machine + Beads DAG dependency
 *      graph with cycle/deadlock detection, optimistic-locking leases
 *      (claim / heartbeat / CAS release / expiry reclaim).
 *   2. Symphony dual-track exponential backoff calculator.
 *   3. Agent-Orchestrator derived Kanban reducer (multi-PR "most-behind" rule).
 *   4. Advisory file & memory lease manager (glob-prefix conflict detection).
 *
 * Clean-room implementation. Only the shared `contracts.mjs` helpers and the
 * `db.mjs` schema/tables are reused; no third-party or restricted code.
 */

import crypto from "node:crypto";
import {
  TASK_STATUS,
  TASK_TERMINAL_STATUSES,
  TASK_TRANSITIONS,
  DEP_TYPE,
  KANBAN_COLUMN,
  sha256Hex,
  canonicalJson,
  randomId,
  W9Error,
} from "./contracts.mjs";

/** Structural dependency edge types that participate in cycle detection. */
const STRUCTURAL_DEP_TYPES = new Set([
  DEP_TYPE.BLOCKS,
  DEP_TYPE.CONDITIONAL_BLOCKS,
  DEP_TYPE.PARENT_CHILD,
]);

const ALL_DEP_TYPES = new Set([
  DEP_TYPE.BLOCKS,
  DEP_TYPE.CONDITIONAL_BLOCKS,
  DEP_TYPE.RELATES_TO,
  DEP_TYPE.PARENT_CHILD,
]);

/** Columns that `transitionTask` may safely mutate via its `patch` argument. */
const PATCHABLE_COLUMNS = new Set([
  "kind",
  "parent_task_id",
  "room_id",
  "origin_kind",
  "origin_id",
  "title",
  "spec",
  "priority",
  "pinned",
  "decision_status",
  "assignee",
  "execution_run_id",
  // External worker sync may set/clear the lease window through a transition patch.
  "lease_expires_at_ms",
  "heartbeat_at_ms",
]);

/** Roles considered "human" for `unfreezeWithHumanApproval`. */
const HUMAN_ROLES = new Set(["human", "operator", "admin", "operator-ui"]);

/** Orphaned in_progress tasks without a lease are reclaimed after 6 hours. */
const DEFAULT_STALE_NO_LEASE_MS = 6 * 60 * 60 * 1000;

const CLAIMABLE_STATUSES = new Set([
  TASK_STATUS.PLANNED,
  TASK_STATUS.PREPARED,
  TASK_STATUS.ASSIGNED,
  TASK_STATUS.IN_PROGRESS,
  TASK_STATUS.REVISION,
]);

function fail(code, message, status = 400, details = undefined) {
  return new W9Error(code, message, status, details);
}

function parseJson(text, fallback) {
  if (text == null || text === "") return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function normalizePrChecks(prChecks) {
  if (Array.isArray(prChecks)) return prChecks;
  return parseJson(prChecks, []);
}

/**
 * Symphony dual-track exponential backoff.
 *
 * - "continuation"  → 1000 ms (steady continuation cadence).
 * - "failure"       → 10_000 * 2^min(max(attempt-1,0),10), capped at maxBackoffMs.
 * - "blocked" | "approval" | "waiting_input" → null (never blind-retry).
 *
 * Pure function.
 */
export function computeRetryDelayMs({ kind, attempt, maxBackoffMs = 3_600_000 } = {}) {
  switch (kind) {
    case "continuation":
      return 1000;
    case "failure": {
      const exp = Math.min(Math.max((attempt ?? 1) - 1, 0), 10);
      return Math.min(maxBackoffMs, 10_000 * Math.pow(2, exp));
    }
    case "blocked":
    case "approval":
    case "waiting_input":
      return null;
    default:
      return null;
  }
}

/**
 * Derive the Agent-Orchestrator Kanban column for a single task.
 *
 * Rules (first match wins):
 *   1. archive       — terminal status (completed/cancelled/blocked) or
 *                      absorbed decision (frozen/paused).
 *   2. needs_review  — human decision gate (decision spec_conflict/blocked).
 *   3. building      — rejected for rework (status revision).
 *   4. Open PR signal (authoritative when any open PR exists) using the
 *      "most-behind" rule so a single green PR can never mask a failing one.
 *   5. Fallback      — submitted → needs_review; otherwise building.
 *
 * Pure function. `pr_checks_json` may be an array or a JSON string.
 */
export function deriveKanbanColumn(task) {
  const status = task?.status;
  const decision = task?.decision_status;
  const prs = normalizePrChecks(task?.pr_checks_json);

  // 1. Archive: terminal or absorbed.
  if (
    status === TASK_STATUS.COMPLETED ||
    status === TASK_STATUS.CANCELLED ||
    status === TASK_STATUS.BLOCKED
  ) {
    return KANBAN_COLUMN.ARCHIVE;
  }
  if (decision === "frozen" || decision === "paused") {
    return KANBAN_COLUMN.ARCHIVE;
  }

  // 2. Human decision gates.
  if (decision === "spec_conflict" || decision === "blocked") {
    return KANBAN_COLUMN.NEEDS_REVIEW;
  }

  // 3. Rejected → rework.
  if (status === TASK_STATUS.REVISION) {
    return KANBAN_COLUMN.BUILDING;
  }

  // 4. Open PR signal (most-behind among open PRs).
  const openPrs = prs.filter((p) => p && p.state === "open");
  if (openPrs.length > 0) {
    let level = Infinity;
    for (const pr of openPrs) {
      level = Math.min(level, prProgressLevel(pr));
    }
    return PR_LEVEL_TO_COLUMN[level];
  }

  // 5. Fallback: workflow status → column.
  if (status === TASK_STATUS.SUBMITTED) return KANBAN_COLUMN.NEEDS_REVIEW;
  return KANBAN_COLUMN.BUILDING;
}

// Lower = more behind ("most behind" = min progress level).
const PR_LEVEL_TO_COLUMN = {
  0: KANBAN_COLUMN.BUILDING,
  1: KANBAN_COLUMN.VALIDATING,
  2: KANBAN_COLUMN.NEEDS_REVIEW,
  3: KANBAN_COLUMN.NEEDS_REVIEW,
  4: KANBAN_COLUMN.READY,
};

function prProgressLevel(pr) {
  if (pr.ci === "failing") return 0;
  if (pr.ci === "pending") return 1;
  if (pr.review === "changes_requested") return 2;
  if (pr.review === "approved" && pr.ci === "passing") return 4;
  return 3; // review === "none" (awaiting review) or anything else
}

/**
 * Create the task graph / board engine. All state lives in `store` (db.mjs).
 */
export function createTaskGraphEngine({
  store,
  defaultLeaseMs = 300_000,
  now = () => Date.now(),
} = {}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw fail("INVALID_STORE", "store must be an openV3Database() handle", 500);
  }
  const db = store.db;

  function getTask(taskId) {
    return db.prepare("SELECT * FROM v3_tasks WHERE task_id = ?").get(taskId) ?? undefined;
  }

  function applyUpdates(taskId, fields) {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    const setClause = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => fields[k]);
    values.push(taskId);
    db.prepare(`UPDATE v3_tasks SET ${setClause} WHERE task_id = ?`).run(...values);
  }

  function pushHistory(historyJson, entry) {
    const arr = parseJson(historyJson, []);
    arr.push(entry);
    return JSON.stringify(arr);
  }

  function blockDepsOf(taskId) {
    return db
      .prepare(
        "SELECT depends_on_id FROM v3_task_dependencies WHERE source_id = ? AND dep_type = ?",
      )
      .all(taskId, DEP_TYPE.BLOCKS)
      .map((r) => r.depends_on_id);
  }

  function unmetBlocks(taskId) {
    return blockDepsOf(taskId).filter((depId) => {
      const dep = getTask(depId);
      return !dep || dep.status !== TASK_STATUS.COMPLETED;
    });
  }

  function blocksSatisfied(taskId) {
    return unmetBlocks(taskId).length === 0;
  }

  /**
   * DFS over structural edges to detect whether adding `sourceId → dependsOnId`
   * would create a cycle (i.e. `dependsOnId` already transitively depends on
   * `sourceId`). Returns true when a cycle would be introduced.
   */
  function wouldCreateCycle(sourceId, dependsOnId) {
    const stack = [dependsOnId];
    const visited = new Set();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === sourceId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const deps = db
        .prepare(
          "SELECT depends_on_id FROM v3_task_dependencies WHERE source_id = ? AND dep_type IN ('blocks','conditional_blocks','parent_child')",
        )
        .all(cur);
      for (const d of deps) stack.push(d.depends_on_id);
    }
    return false;
  }

  const engine = {
    getTask,

    createTask({
      taskId,
      kind = "execution",
      parentTaskId = null,
      roomId = null,
      originKind = "manual",
      originId = null,
      title,
      spec = "",
      description = undefined,
      priority = 50,
      pinned = false,
      assignee = null,
      assigneeBotId = undefined,
    } = {}) {
      if (!taskId) throw fail("TASK_ID_REQUIRED", "taskId is required", 400);
      if (!title || String(title).trim() === "") {
        throw fail("TITLE_REQUIRED", "title is required", 400);
      }
      if (kind !== "main" && kind !== "execution") {
        throw fail("INVALID_KIND", "kind must be 'main' or 'execution'", 400);
      }
      const assigneeRaw = assignee ?? assigneeBotId ?? null;
      if (assigneeRaw !== null && typeof assigneeRaw !== "string") {
        throw fail("INVALID_ASSIGNEE", "assignee must be a string or null", 400);
      }
      const normalizedAssignee = typeof assigneeRaw === "string" && assigneeRaw.trim() ? assigneeRaw.trim() : null;
      const effectiveSpec = spec === undefined || spec === null || spec === "" ? description ?? "" : spec;
      const dedupeOriginId =
        originKind === "group_room" && typeof originId === "string" && originId.trim() ? originId.trim() : null;
      const effectiveOriginId = dedupeOriginId ?? originId;
      return store.withWriteTx(() => {
        if (dedupeOriginId) {
          const existingByOrigin = db
            .prepare(
              "SELECT * FROM v3_tasks WHERE origin_kind = 'group_room' AND origin_id = ? ORDER BY created_at_ms ASC, task_id ASC LIMIT 1",
            )
            .get(dedupeOriginId);
          if (existingByOrigin) {
            return { ...existingByOrigin, deduplicated: true };
          }
        }
        if (getTask(taskId)) {
          throw fail("TASK_EXISTS", `task ${taskId} already exists`, 409);
        }
        const ts = now();
        db.prepare(
          `INSERT INTO v3_tasks (
             task_id, kind, parent_task_id, room_id, origin_kind, origin_id,
             title, spec, status, decision_status, stall_count, assignee,
             execution_run_id, claim_epoch, lease_expires_at_ms, heartbeat_at_ms,
             row_version, priority, pinned, submission_id, result_digest,
             deliverables_json, conclusions_json, pr_checks_json, retry_attempt,
             retry_not_before_ms, history_json, created_at_ms, updated_at_ms
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          taskId,
          kind,
          parentTaskId,
          roomId,
          originKind,
          effectiveOriginId,
          title,
          effectiveSpec ?? "",
          TASK_STATUS.PLANNED,
          "open",
          0,
          normalizedAssignee,
          null,
          0,
          null,
          null,
          1,
          priority,
          pinned ? 1 : 0,
          null,
          null,
          "[]",
          "[]",
          "[]",
          0,
          null,
          "[]",
          ts,
          ts,
        );
        return getTask(taskId);
      });
    },

    /**
     * Edit a task's title / spec (description) / priority / assignee from the
     * board detail drawer. Terminal tasks are immutable; only supplied fields
     * change. `assignee: null` clears the assignee.
     */
    updateTask(taskId, { title, spec, description, priority, assignee, assigneeBotId, actor = null, actorRole = null, note = "" } = {}) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (TASK_TERMINAL_STATUSES.has(task.status)) {
          throw fail("TASK_TERMINAL", `task ${taskId} is terminal (${task.status}) and cannot be edited`, 409);
        }
        const fields = {};
        const patch = {};
        if (title !== undefined) {
          if (typeof title !== "string" || title.trim() === "") {
            throw fail("TITLE_REQUIRED", "title must be a non-empty string", 400);
          }
          fields.title = title;
          patch.title = title;
        }
        const specInput = spec !== undefined ? spec : description;
        if (specInput !== undefined) {
          if (specInput !== null && typeof specInput !== "string") {
            throw fail("INVALID_SPEC", "spec/description must be a string", 400);
          }
          fields.spec = specInput ?? "";
          patch.spec = fields.spec;
        }
        if (priority !== undefined) {
          const n = Number(priority);
          if (!Number.isFinite(n)) throw fail("INVALID_PRIORITY", "priority must be a finite number", 400);
          fields.priority = Math.trunc(n);
          patch.priority = fields.priority;
        }
        const assigneeInput = assignee !== undefined ? assignee : assigneeBotId;
        if (assigneeInput !== undefined) {
          if (assigneeInput !== null && typeof assigneeInput !== "string") {
            throw fail("INVALID_ASSIGNEE", "assignee must be a string or null", 400);
          }
          fields.assignee = typeof assigneeInput === "string" && assigneeInput.trim() ? assigneeInput.trim() : null;
          patch.assignee = fields.assignee;
        }
        if (Object.keys(fields).length === 0) return task;
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.status,
          to: task.status,
          actor: actor ?? null,
          actorRole: actorRole ?? null,
          note: note ?? "",
          patch,
        };
        applyUpdates(taskId, {
          ...fields,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return getTask(taskId);
      });
    },

    /**
     * Archive a task by moving it to the terminal `cancelled` state. Already
     * terminal tasks are an idempotent no-op (`alreadyTerminal: true`).
     */
    deleteTask(taskId, { actor = null, actorRole = null, reason = "" } = {}) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (TASK_TERMINAL_STATUSES.has(task.status)) {
          return { task, deleted: false, archived: false, alreadyTerminal: true };
        }
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.status,
          to: TASK_STATUS.CANCELLED,
          actor: actor ?? null,
          actorRole: actorRole ?? null,
          note: reason ?? "",
          patch: { archived: true },
        };
        applyUpdates(taskId, {
          status: TASK_STATUS.CANCELLED,
          lease_expires_at_ms: null,
          heartbeat_at_ms: null,
          claim_epoch: (task.claim_epoch ?? 0) + 1,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return { task: getTask(taskId), deleted: true, archived: true, alreadyTerminal: false };
      });
    },

    /**
     * Lightweight external lease setter/clearer (`null` clears the lease).
     * Used by external worker sync so orphaned `in_progress` rows without a
     * lease can still be reclaimed by `reclaimExpiredLeases`.
     */
    setTaskLease(taskId, leaseExpiresAtMs) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        let lease = null;
        if (leaseExpiresAtMs !== null && leaseExpiresAtMs !== undefined) {
          const n = Number(leaseExpiresAtMs);
          if (!Number.isFinite(n)) throw fail("INVALID_LEASE", "leaseExpiresAtMs must be a finite number or null", 400);
          lease = Math.trunc(n);
        }
        const ts = now();
        applyUpdates(taskId, {
          lease_expires_at_ms: lease,
          updated_at_ms: ts,
          row_version: task.row_version + 1,
        });
        return getTask(taskId);
      });
    },

    addDependency({ sourceId, dependsOnId, depType = DEP_TYPE.BLOCKS } = {}) {
      if (!sourceId || !dependsOnId) {
        throw fail("DEPENDENCY_IDS_REQUIRED", "sourceId and dependsOnId are required", 400);
      }
      if (!ALL_DEP_TYPES.has(depType)) {
        throw fail("INVALID_DEP_TYPE", `invalid depType: ${depType}`, 400);
      }
      if (sourceId === dependsOnId) {
        throw fail("SELF_DEPENDENCY", "a task cannot depend on itself", 400);
      }
      return store.withWriteTx(() => {
        if (!getTask(sourceId)) throw fail("NOT_FOUND", `task ${sourceId} not found`, 404);
        if (!getTask(dependsOnId)) throw fail("NOT_FOUND", `task ${dependsOnId} not found`, 404);
        if (STRUCTURAL_DEP_TYPES.has(depType) && wouldCreateCycle(sourceId, dependsOnId)) {
          throw fail(
            "DEPENDENCY_CYCLE",
            `adding ${sourceId} depends_on ${dependsOnId} would create a cycle/deadlock`,
            409,
          );
        }
        const ts = now();
        db.prepare(
          "INSERT OR IGNORE INTO v3_task_dependencies (source_id, depends_on_id, dep_type, created_at_ms) VALUES (?,?,?,?)",
        ).run(sourceId, dependsOnId, depType, ts);
        return { sourceId, dependsOnId, depType, createdAtMs: ts };
      });
    },

    removeDependency({ sourceId, dependsOnId, depType = DEP_TYPE.BLOCKS } = {}) {
      if (!sourceId || !dependsOnId) {
        throw fail("DEPENDENCY_IDS_REQUIRED", "sourceId and dependsOnId are required", 400);
      }
      return store.withWriteTx(() => {
        const res = db
          .prepare(
            "DELETE FROM v3_task_dependencies WHERE source_id = ? AND depends_on_id = ? AND dep_type = ?",
          )
          .run(sourceId, dependsOnId, depType);
        return res.changes > 0;
      });
    },

    getReadyTasks({ assignee = null, limit = 50 } = {}) {
      let rows;
      if (assignee != null) {
        rows = db
          .prepare(
            `SELECT * FROM v3_tasks
             WHERE status IN ('planned','prepared','assigned','revision')
               AND pinned = 0 AND decision_status = 'open' AND assignee = ?
             ORDER BY priority ASC, created_at_ms ASC`,
          )
          .all(assignee);
      } else {
        rows = db
          .prepare(
            `SELECT * FROM v3_tasks
             WHERE status IN ('planned','prepared','assigned','revision')
               AND pinned = 0 AND decision_status = 'open'
             ORDER BY priority ASC, created_at_ms ASC`,
          )
          .all();
      }
      return rows.filter((t) => blocksSatisfied(t.task_id)).slice(0, limit);
    },

    /**
     * Single canonical status write entry point with the TASK_TRANSITIONS
     * whitelist, optimistic-lock `expectedRowVersion`, atomic row_version bump
     * and history append.
     */
    transitionTask(taskId, nextStatus, { actor = null, actorRole = null, expectedRowVersion = null, patch = {}, note = "" } = {}) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (TASK_TERMINAL_STATUSES.has(task.status)) {
          throw fail("INVALID_TRANSITION", `task ${taskId} is terminal (${task.status})`, 409);
        }
        const allowed = TASK_TRANSITIONS[task.status];
        if (!allowed || !allowed.has(nextStatus)) {
          throw fail("INVALID_TRANSITION", `cannot transition ${task.status} -> ${nextStatus}`, 409);
        }
        if (expectedRowVersion != null && task.row_version !== expectedRowVersion) {
          throw fail(
            "VERSION_MISMATCH",
            `VERSION_MISMATCH: expected row_version ${expectedRowVersion}, got ${task.row_version}`,
            409,
          );
        }
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.status,
          to: nextStatus,
          actor: actor ?? null,
          actorRole: actorRole ?? null,
          note,
          patch,
        };
        const fields = {
          status: nextStatus,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        };
        if (nextStatus === TASK_STATUS.SUBMITTED && (task.submission_id == null || task.submission_id === "")) {
          fields.submission_id = randomId("sub");
        }
        for (const key of Object.keys(patch)) {
          if (PATCHABLE_COLUMNS.has(key)) fields[key] = patch[key];
        }
        applyUpdates(taskId, fields);
        return getTask(taskId);
      });
    },

    /** Beads-style claim: atomic assign + in_progress + epoch/lease/version bump. */
    claimTask(taskId, { workerId, leaseMs } = {}) {
      if (!workerId) throw fail("WORKER_ID_REQUIRED", "workerId is required", 400);
      const lease = leaseMs ?? defaultLeaseMs;
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        const unmet = unmetBlocks(taskId);
        if (unmet.length > 0) {
          throw fail(
            "DEPENDENCIES_NOT_MET",
            `task ${taskId} still blocked by: ${unmet.join(", ")}`,
            409,
            { unmetTaskIds: unmet },
          );
        }
        if (!CLAIMABLE_STATUSES.has(task.status)) {
          throw fail("INVALID_TRANSITION", `cannot claim task in status ${task.status}`, 409);
        }
        if (task.assignee && task.assignee !== workerId) {
          throw fail("ALREADY_CLAIMED", `task ${taskId} is held by ${task.assignee}`, 409);
        }
        const ts = now();
        const fields = {
          assignee: workerId,
          status: TASK_STATUS.IN_PROGRESS,
          claim_epoch: (task.claim_epoch ?? 0) + 1,
          lease_expires_at_ms: ts + lease,
          heartbeat_at_ms: ts,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
        };
        applyUpdates(taskId, fields);
        return getTask(taskId);
      });
    },

    /** Renew lease, gated on ownership and the current claim epoch. */
    heartbeatTask(taskId, { workerId, expectedClaimEpoch, leaseMs } = {}) {
      if (!workerId) throw fail("WORKER_ID_REQUIRED", "workerId is required", 400);
      const lease = leaseMs ?? defaultLeaseMs;
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (task.assignee !== workerId) {
          throw fail("ASSIGNEE_MISMATCH", `ASSIGNEE_MISMATCH: ${taskId} is held by ${task.assignee}`, 409);
        }
        if (expectedClaimEpoch != null && task.claim_epoch !== expectedClaimEpoch) {
          throw fail(
            "CLAIM_EPOCH_MISMATCH",
            `CLAIM_EPOCH_MISMATCH: expected ${expectedClaimEpoch}, got ${task.claim_epoch}`,
            409,
          );
        }
        const ts = now();
        applyUpdates(taskId, {
          lease_expires_at_ms: ts + lease,
          heartbeat_at_ms: ts,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
        });
        return getTask(taskId);
      });
    },

    /** CAS release: only the current assignee may release (prevents A freeing B). */
    unclaimTaskIfAssignee(taskId, { workerId } = {}) {
      if (!workerId) throw fail("WORKER_ID_REQUIRED", "workerId is required", 400);
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (task.assignee !== workerId) {
          throw fail("ASSIGNEE_MISMATCH", `ASSIGNEE_MISMATCH: ${taskId} is held by ${task.assignee}`, 409);
        }
        const ts = now();
        applyUpdates(taskId, {
          assignee: null,
          lease_expires_at_ms: null,
          heartbeat_at_ms: null,
          status: TASK_STATUS.PREPARED,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
        });
        return getTask(taskId);
      });
    },

    /**
     * Reap expired in_progress leases back to `prepared`, minting a fresh
     * `claim_epoch` + `row_version` so a waking zombie worker is fenced out by
     * optimistic locking.
     *
     * Orphaned `in_progress` tasks with NO lease (`lease_expires_at_ms IS NULL`)
     * whose `updated_at_ms` is older than `staleNoLeaseMs` (default 6h) are
     * reclaimed to the terminal `blocked` state instead, so a restart or a
     * missed terminal event can never leave them stuck in the `building` column.
     */
    reclaimExpiredLeases({ graceMs = 0, dryRun = false, staleNoLeaseMs = DEFAULT_STALE_NO_LEASE_MS } = {}) {
      const ts = now();
      const cutoff = ts - graceMs;
      const noLeaseCutoff = ts - Math.max(0, Number(staleNoLeaseMs) || 0);
      const expiredIds = () =>
        db
          .prepare(
            "SELECT task_id FROM v3_tasks WHERE status = 'in_progress' AND lease_expires_at_ms IS NOT NULL AND lease_expires_at_ms < ? ORDER BY lease_expires_at_ms ASC",
          )
          .all(cutoff)
          .map((r) => r.task_id);
      const orphanIds = () =>
        db
          .prepare(
            "SELECT task_id FROM v3_tasks WHERE status = 'in_progress' AND lease_expires_at_ms IS NULL AND updated_at_ms < ? ORDER BY updated_at_ms ASC, task_id ASC",
          )
          .all(noLeaseCutoff)
          .map((r) => r.task_id);
      const ids = expiredIds();
      const orphans = orphanIds();
      if (dryRun) return [...ids, ...orphans];
      store.withWriteTx(() => {
        for (const id of expiredIds()) {
          const task = getTask(id);
          if (!task || task.status !== TASK_STATUS.IN_PROGRESS) continue;
          if (task.lease_expires_at_ms == null || task.lease_expires_at_ms >= cutoff) continue;
          if (task.origin_kind === "w9bots_chat") {
            // Chat-originated tasks cannot safely fall back to an unassigned
            // `prepared` state (no bot owns the reply thread); park them in
            // `blocked` so a human can re-dispatch or archive them.
            const entry = {
              at_ms: ts,
              from: task.status,
              to: TASK_STATUS.BLOCKED,
              actor: null,
              actorRole: "system",
              note: "expired_lease_chat_task",
              patch: { reason: "expired_lease_chat_task" },
            };
            applyUpdates(id, {
              status: TASK_STATUS.BLOCKED,
              assignee: null,
              lease_expires_at_ms: null,
              heartbeat_at_ms: null,
              claim_epoch: (task.claim_epoch ?? 0) + 1,
              row_version: task.row_version + 1,
              updated_at_ms: ts,
              history_json: pushHistory(task.history_json, entry),
            });
            continue;
          }
          applyUpdates(id, {
            status: TASK_STATUS.PREPARED,
            assignee: null,
            lease_expires_at_ms: null,
            heartbeat_at_ms: null,
            claim_epoch: (task.claim_epoch ?? 0) + 1,
            row_version: task.row_version + 1,
            updated_at_ms: ts,
          });
        }
        for (const id of orphanIds()) {
          const task = getTask(id);
          if (!task || task.status !== TASK_STATUS.IN_PROGRESS) continue;
          if (task.lease_expires_at_ms != null || Number(task.updated_at_ms) >= noLeaseCutoff) continue;
          const entry = {
            at_ms: ts,
            from: task.status,
            to: TASK_STATUS.BLOCKED,
            actor: null,
            actorRole: "system",
            note: "orphan_in_progress_no_lease",
            patch: { reason: "stale_no_lease" },
          };
          applyUpdates(id, {
            status: TASK_STATUS.BLOCKED,
            assignee: null,
            lease_expires_at_ms: null,
            heartbeat_at_ms: null,
            claim_epoch: (task.claim_epoch ?? 0) + 1,
            row_version: task.row_version + 1,
            updated_at_ms: ts,
            history_json: pushHistory(task.history_json, entry),
          });
        }
      });
      return [...ids, ...orphans];
    },

    /** Chief-of-staff submission with idempotent submissionId + result digest. */
    submitTask(taskId, { workerId, expectedRowVersion, submissionId, summary, deliverables = [], conclusions = [] } = {}) {
      if (!summary || String(summary).trim() === "") {
        throw fail("SUMMARY_REQUIRED", "summary must be non-empty", 400);
      }
      if (!submissionId || String(submissionId).trim() === "") {
        throw fail("SUBMISSION_ID_REQUIRED", "submissionId must be non-empty", 400);
      }
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (expectedRowVersion != null && task.row_version !== expectedRowVersion) {
          throw fail(
            "VERSION_MISMATCH",
            `VERSION_MISMATCH: expected row_version ${expectedRowVersion}, got ${task.row_version}`,
            409,
          );
        }
        if (task.submission_id === submissionId && task.status === TASK_STATUS.SUBMITTED) {
          return getTask(taskId); // idempotent replay
        }
        if (task.submission_id && task.submission_id !== submissionId) {
          throw fail("SUBMISSION_ID_CONFLICT", `task ${taskId} already has a different submission`, 409);
        }
        const allowed = TASK_TRANSITIONS[task.status];
        if (!allowed || !allowed.has(TASK_STATUS.SUBMITTED)) {
          throw fail("INVALID_TRANSITION", `cannot submit from ${task.status}`, 409);
        }
        const ts = now();
        const digest = sha256Hex(canonicalJson({ submissionId, summary, deliverables, conclusions }));
        const entry = {
          at_ms: ts,
          from: task.status,
          to: TASK_STATUS.SUBMITTED,
          actor: workerId ?? null,
          actorRole: null,
          note: "",
          patch: { submissionId, summary },
        };
        applyUpdates(taskId, {
          status: TASK_STATUS.SUBMITTED,
          submission_id: submissionId,
          result_digest: digest,
          deliverables_json: JSON.stringify(deliverables ?? []),
          conclusions_json: JSON.stringify(conclusions ?? []),
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return getTask(taskId);
      });
    },

    /**
     * Review gate. Approve → completed and auto-unlock downstream; reject →
     * terminal revision. Returns newly-unblocked downstream task ids.
     */
    reviewTask(taskId, { reviewerId, reviewerRole, submissionId, approve, reason = "" } = {}) {
      if (!reviewerId) throw fail("REVIEWER_ID_REQUIRED", "reviewerId is required", 400);
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        // Humans who manually claimed a task from the operator UI may review
        // it themselves; ordinary bot/worker self-review stays strictly banned.
        const humanOperatorReview = reviewerRole === "operator-ui" || reviewerId === "operator-ui";
        if (task.assignee && reviewerId === task.assignee && !humanOperatorReview) {
          throw fail("SELF_REVIEW", "a task assignee cannot review their own submission", 400);
        }
        if (task.status !== TASK_STATUS.SUBMITTED) {
          throw fail("INVALID_TRANSITION", `task ${taskId} is not submitted`, 409);
        }
        if (!submissionId || task.submission_id !== submissionId) {
          throw fail("SUBMISSION_ID_MISMATCH", `submission fence mismatch for ${taskId}`, 409);
        }
        const nextStatus = approve ? TASK_STATUS.COMPLETED : TASK_STATUS.REVISION;
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.status,
          to: nextStatus,
          actor: reviewerId,
          actorRole: reviewerRole ?? null,
          note: reason,
          patch: { approve: !!approve },
        };
        const fields = {
          status: nextStatus,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        };
        if (!approve) {
          // Revision returns to the editable "building" lane: release the old
          // claim/lease and clear the submission fence so a new worker can
          // reclaim and submit a fresh submission_id.
          fields.assignee = null;
          fields.lease_expires_at_ms = null;
          fields.heartbeat_at_ms = null;
          fields.submission_id = null;
        }
        applyUpdates(taskId, fields);
        const newlyUnblocked = approve ? computeNewlyUnblocked(taskId) : [];
        return { task: getTask(taskId), newlyUnblockedTaskIds: newlyUnblocked };
      });
    },

    /** Count a stall: 2 unanswered attentions → decision blocked; 3 → frozen. */
    recordAttentionStall(taskId, { reason = "" } = {}) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        const stall = (task.stall_count ?? 0) + 1;
        let decision = task.decision_status;
        if (decision === "frozen" || decision === "paused" || decision === "spec_conflict") {
          decision = task.decision_status; // absorbed / other gates keep their state
        } else {
          decision = stall >= 3 ? "frozen" : stall >= 2 ? "blocked" : "open";
        }
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.decision_status,
          to: decision,
          actor: null,
          actorRole: null,
          note: reason,
          patch: { stallCount: stall },
        };
        applyUpdates(taskId, {
          stall_count: stall,
          decision_status: decision,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return getTask(taskId);
      });
    },

    /** Only a human with a valid approvalId may unfreeze a frozen/blocked task. */
    unfreezeWithHumanApproval(taskId, { humanActor, approvalId } = {}) {
      if (!approvalId || String(approvalId).trim() === "") {
        throw fail("APPROVAL_REQUIRED", "approvalId is required", 400);
      }
      const role = humanActor && typeof humanActor === "object" ? humanActor.role : null;
      if (!HUMAN_ROLES.has(role)) {
        throw fail("HUMAN_ACTOR_REQUIRED", "a human role is required to unfreeze", 403);
      }
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        if (task.decision_status !== "frozen" && task.decision_status !== "blocked") {
          throw fail("NOT_FROZEN", `task ${taskId} is not frozen/blocked`, 409);
        }
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.decision_status,
          to: "open",
          actor: humanActor?.id ?? null,
          actorRole: role,
          note: "",
          patch: { approvalId },
        };
        applyUpdates(taskId, {
          decision_status: "open",
          stall_count: 0,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return getTask(taskId);
      });
    },

    /** Persist a retry window per the Symphony backoff; blocked never retries. */
    scheduleTaskRetry(taskId, { kind, error } = {}) {
      return store.withWriteTx(() => {
        const task = getTask(taskId);
        if (!task) throw fail("NOT_FOUND", `task ${taskId} not found`, 404);
        const attempt = (task.retry_attempt ?? 0) + 1;
        const delayMs = computeRetryDelayMs({ kind, attempt });
        let retryNotBefore = null;
        let decision = task.decision_status;
        if (kind === "blocked") {
          decision = "blocked";
          retryNotBefore = null;
        } else if (delayMs === null) {
          retryNotBefore = null; // approval / waiting_input: no blind retry
        } else {
          retryNotBefore = now() + delayMs;
        }
        const ts = now();
        const entry = {
          at_ms: ts,
          from: task.retry_attempt ?? 0,
          to: attempt,
          actor: null,
          actorRole: null,
          note: String(error ?? ""),
          patch: { kind, delayMs },
        };
        applyUpdates(taskId, {
          retry_attempt: attempt,
          retry_not_before_ms: retryNotBefore,
          decision_status: decision,
          row_version: task.row_version + 1,
          updated_at_ms: ts,
          history_json: pushHistory(task.history_json, entry),
        });
        return { task: getTask(taskId), delayMs };
      });
    },

    /** Full derived board grouped by the 5 Kanban columns. */
    getKanbanBoard() {
      const rows = db
        .prepare("SELECT * FROM v3_tasks ORDER BY priority ASC, created_at_ms ASC")
        .all();
      const board = {
        [KANBAN_COLUMN.BUILDING]: [],
        [KANBAN_COLUMN.VALIDATING]: [],
        [KANBAN_COLUMN.NEEDS_REVIEW]: [],
        [KANBAN_COLUMN.READY]: [],
        [KANBAN_COLUMN.ARCHIVE]: [],
      };
      for (const task of rows) {
        board[deriveKanbanColumn(task)].push(task);
      }
      return board;
    },
  };

  function computeNewlyUnblocked(closedTaskId) {
    const downstream = db
      .prepare(
        "SELECT source_id FROM v3_task_dependencies WHERE depends_on_id = ? AND dep_type = ?",
      )
      .all(closedTaskId, DEP_TYPE.BLOCKS)
      .map((r) => r.source_id);
    const result = [];
    for (const sid of downstream) {
      const deps = blockDepsOf(sid);
      const allDone = deps.every((depId) => {
        const dep = getTask(depId);
        return dep && dep.status === TASK_STATUS.COMPLETED;
      });
      if (allDone) result.push(sid);
    }
    return result;
  }

  return engine;
}

/**
 * Create the advisory file & memory reservation manager.
 */
export function createFileReservationManager({
  store,
  defaultTtlMs = 300_000,
  now = () => Date.now(),
} = {}) {
  if (!store || !store.db || typeof store.withWriteTx !== "function") {
    throw fail("INVALID_STORE", "store must be an openV3Database() handle", 500);
  }
  const db = store.db;

  function toReservation(row) {
    if (!row) return row;
    return {
      reservationId: row.reservation_id,
      projectId: row.project_id,
      holderId: row.holder_id,
      pathPattern: row.path_pattern,
      exclusive: row.exclusive === 1 || row.exclusive === true,
      reason: row.reason,
      revision: row.revision,
      createdAtMs: row.created_at_ms,
      expiresAtMs: row.expires_at_ms,
      releasedAtMs: row.released_at_ms,
    };
  }

  function getReservation(reservationId) {
    return db.prepare("SELECT * FROM file_reservations WHERE reservation_id = ?").get(reservationId) ?? undefined;
  }

  function activeRows(projectId, ts) {
    return db
      .prepare(
        "SELECT * FROM file_reservations WHERE project_id = ? AND released_at_ms IS NULL AND expires_at_ms > ? ORDER BY created_at_ms ASC",
      )
      .all(projectId, ts);
  }

  const manager = {
    /** Returns conflicting active reservations (empty = no conflict). */
    checkConflicts({ projectId = "default", holderId, pathPattern, exclusive = true } = {}) {
      if (!pathPattern) throw fail("INVALID_PATTERN", "pathPattern is required", 400);
      const ts = now();
      const out = [];
      for (const row of activeRows(projectId, ts)) {
        if (holderId != null && row.holder_id === holderId) continue; // self never conflicts
        if (!patternsOverlap(pathPattern, row.path_pattern)) continue;
        const existingExclusive = row.exclusive === 1 || row.exclusive === true;
        if (existingExclusive || exclusive) out.push(toReservation(row));
      }
      return out;
    },

    /** Advisory reserve: records the lease (cooperative; use checkConflicts to gate). */
    reserve({ projectId = "default", holderId, pathPattern, exclusive = true, reason = "", ttlMs } = {}) {
      if (!holderId) throw fail("HOLDER_ID_REQUIRED", "holderId is required", 400);
      if (!pathPattern) throw fail("INVALID_PATTERN", "pathPattern is required", 400);
      const ts = now();
      const ttl = ttlMs ?? defaultTtlMs;
      const reservationId = `res_${crypto.randomUUID()}`;
      db.prepare(
        `INSERT INTO file_reservations (reservation_id, project_id, holder_id, path_pattern, exclusive, reason, revision, created_at_ms, expires_at_ms, released_at_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        reservationId,
        projectId,
        holderId,
        pathPattern,
        exclusive ? 1 : 0,
        reason,
        1,
        ts,
        ts + ttl,
        null,
      );
      return toReservation(getReservation(reservationId));
    },

    renew(reservationId, { holderId, ttlMs } = {}) {
      if (!holderId) throw fail("HOLDER_ID_REQUIRED", "holderId is required", 400);
      return store.withWriteTx(() => {
        const row = getReservation(reservationId);
        if (!row) throw fail("NOT_FOUND", `reservation ${reservationId} not found`, 404);
        if (row.holder_id !== holderId) {
          throw fail("HOLDER_MISMATCH", `reservation ${reservationId} is held by ${row.holder_id}`, 409);
        }
        if (row.released_at_ms != null) {
          throw fail("INVALID_STATE", `reservation ${reservationId} is already released`, 409);
        }
        const ttl = ttlMs ?? defaultTtlMs;
        db.prepare(
          "UPDATE file_reservations SET expires_at_ms = ?, revision = revision + 1 WHERE reservation_id = ?",
        ).run(now() + ttl, reservationId);
        return toReservation(getReservation(reservationId));
      });
    },

    release(reservationId, { holderId, force = false } = {}) {
      return store.withWriteTx(() => {
        const row = getReservation(reservationId);
        if (!row) throw fail("NOT_FOUND", `reservation ${reservationId} not found`, 404);
        if (!force && row.holder_id !== holderId) {
          throw fail("HOLDER_MISMATCH", `reservation ${reservationId} is held by ${row.holder_id}`, 409);
        }
        if (row.released_at_ms != null) return toReservation(row); // idempotent
        db.prepare("UPDATE file_reservations SET released_at_ms = ? WHERE reservation_id = ?").run(
          now(),
          reservationId,
        );
        return toReservation(getReservation(reservationId));
      });
    },

    listActive(projectId = "default") {
      const ts = now();
      return activeRows(projectId, ts).map(toReservation);
    },
  };

  return manager;
}

/**
 * Detect whether two glob path patterns can match a common path.
 * Supports `*` (one segment) and `**` (zero-or-more segments); other characters
 * are matched literally. Recursive segment overlap decides mutual compatibility.
 */
function patternsOverlap(patternA, patternB) {
  const sa = String(patternA).split("/");
  const sb = String(patternB).split("/");
  return segmentsOverlap(sa, sb);
}

function segmentsOverlap(sa, sb) {
  if (sa.length === 0 && sb.length === 0) return true;
  if (sa.length === 0) return sb.every((s) => s === "**");
  if (sb.length === 0) return sa.every((s) => s === "**");
  const a = sa[0];
  const b = sb[0];
  if (a === "**") {
    return segmentsOverlap(sa.slice(1), sb) || segmentsOverlap(sa, sb.slice(1));
  }
  if (b === "**") {
    return segmentsOverlap(sa, sb.slice(1)) || segmentsOverlap(sa.slice(1), sb);
  }
  if (a === "*" || b === "*") {
    return segmentsOverlap(sa.slice(1), sb.slice(1));
  }
  if (a === b) return segmentsOverlap(sa.slice(1), sb.slice(1));
  return false;
}

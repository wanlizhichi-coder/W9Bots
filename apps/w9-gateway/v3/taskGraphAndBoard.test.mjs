import test from "node:test";
import assert from "node:assert/strict";
import { openV3Database } from "./db.mjs";
import {
  createTaskGraphEngine,
  createFileReservationManager,
  computeRetryDelayMs,
  deriveKanbanColumn,
} from "./taskGraphAndBoard.mjs";

function makeEngine(initialMs = 1_000_000) {
  const store = openV3Database(":memory:");
  const clock = { ms: initialMs };
  const engine = createTaskGraphEngine({
    store,
    defaultLeaseMs: 300_000,
    now: () => clock.ms,
  });
  return { store, clock, engine };
}

function isError(code, status) {
  return (e) => {
    assert.equal(e.code, code, `expected code ${code}, got ${e.code}: ${e.message}`);
    if (status != null) assert.equal(e.status, status, `expected status ${status}`);
    return true;
  };
}

// ---------------------------------------------------------------------------
// 1. 9-state transition machine + optimistic lock + history
// ---------------------------------------------------------------------------
test("transitionTask enforces the 9-state whitelist, version fencing, and history", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "Task 1" });

  // legal path: planned → prepared → assigned → in_progress → submitted → completed
  const prepared = engine.transitionTask("t1", "prepared", { actor: "a", actorRole: "operator" });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.row_version, 2);

  // illegal: prepared -> completed
  assert.throws(() => engine.transitionTask("t1", "completed", { actor: "a" }), isError("INVALID_TRANSITION", 409));
  // illegal: planned -> revision
  assert.throws(() => engine.transitionTask("t1", "cancelled", { actor: "a", expectedRowVersion: 999 }), isError("VERSION_MISMATCH", 409));

  engine.transitionTask("t1", "assigned", { actor: "a" });
  engine.transitionTask("t1", "in_progress", { actor: "a" });
  // illegal: in_progress -> completed (must go through submitted)
  assert.throws(() => engine.transitionTask("t1", "completed", { actor: "a" }), isError("INVALID_TRANSITION", 409));

  engine.transitionTask("t1", "submitted", { actor: "a" });
  engine.transitionTask("t1", "completed", { actor: "a" });
  // terminal can never change again
  assert.throws(() => engine.transitionTask("t1", "cancelled", { actor: "a" }), isError("INVALID_TRANSITION", 409));

  // history was appended
  const t = engine.getTask("t1");
  const hist = JSON.parse(t.history_json);
  assert.equal(hist.length, 5);
  assert.equal(hist[0].from, "planned");
  assert.equal(hist[0].to, "prepared");
  assert.equal(hist[0].actorRole, "operator");
});

// ---------------------------------------------------------------------------
// 2. DAG cycle detection + diamond allowed
// ---------------------------------------------------------------------------
test("addDependency rejects self/cycles and allows diamond DAGs", () => {
  const { engine } = makeEngine();
  for (const id of ["a", "b", "c", "d"]) engine.createTask({ taskId: id, title: id.toUpperCase() });

  assert.throws(() => engine.addDependency({ sourceId: "a", dependsOnId: "a" }), isError("SELF_DEPENDENCY", 400));

  // diamond: a -> b -> d and a -> c -> d
  engine.addDependency({ sourceId: "b", dependsOnId: "d" });
  engine.addDependency({ sourceId: "c", dependsOnId: "d" });
  engine.addDependency({ sourceId: "a", dependsOnId: "b" });
  engine.addDependency({ sourceId: "a", dependsOnId: "c" });

  // closing the diamond into a cycle must be rejected
  assert.throws(() => engine.addDependency({ sourceId: "d", dependsOnId: "a" }), isError("DEPENDENCY_CYCLE", 409));
  assert.throws(() => engine.addDependency({ sourceId: "d", dependsOnId: "b" }), isError("DEPENDENCY_CYCLE", 409));

  // removal
  assert.equal(engine.removeDependency({ sourceId: "a", dependsOnId: "b" }), true);
  assert.equal(engine.removeDependency({ sourceId: "a", dependsOnId: "b" }), false);
});

// ---------------------------------------------------------------------------
// 3. Claim / heartbeat / unclaim / reclaim with optimistic-lock zombie fencing
// ---------------------------------------------------------------------------
test("claim/heartbeat/unclaim/reclaim enforce optimistic locking against zombies", () => {
  const { engine, clock } = makeEngine();
  engine.createTask({ taskId: "t1", title: "T" });

  const claimed = engine.claimTask("t1", { workerId: "w1", leaseMs: 1000 });
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assignee, "w1");
  assert.equal(claimed.claim_epoch, 1);
  assert.ok(claimed.lease_expires_at_ms > clock.ms);

  // heartbeat renews and requires epoch
  clock.ms += 500;
  const hb = engine.heartbeatTask("t1", { workerId: "w1", expectedClaimEpoch: 1, leaseMs: 1000 });
  assert.ok(hb.lease_expires_at_ms >= clock.ms + 1000);
  assert.throws(
    () => engine.heartbeatTask("t1", { workerId: "w1", expectedClaimEpoch: 2, leaseMs: 1000 }),
    isError("CLAIM_EPOCH_MISMATCH", 409),
  );

  // unclaim: wrong worker blocked, right worker releases
  assert.throws(() => engine.unclaimTaskIfAssignee("t1", { workerId: "w2" }), isError("ASSIGNEE_MISMATCH", 409));
  const un = engine.unclaimTaskIfAssignee("t1", { workerId: "w1" });
  assert.equal(un.status, "prepared");
  assert.equal(un.assignee, null);

  // reclaim path: w2 claims, lease expires, reclaim mints fresh epoch/version
  const c2 = engine.claimTask("t1", { workerId: "w2", leaseMs: 1000 });
  assert.equal(c2.claim_epoch, 2);
  clock.ms += 2000; // lease (1s) expired
  const reclaimed = engine.reclaimExpiredLeases({});
  assert.deepEqual(reclaimed, ["t1"]);

  const after = engine.getTask("t1");
  assert.equal(after.status, "prepared");
  assert.equal(after.assignee, null);
  assert.equal(after.claim_epoch, 3); // minted

  // zombie w2 write-back is fenced by optimistic locking
  assert.throws(() => engine.heartbeatTask("t1", { workerId: "w2", expectedClaimEpoch: 2, leaseMs: 1000 }), isError("ASSIGNEE_MISMATCH", 409));

  // a new claim by w3 bumps epoch again; zombie w2 heartbeat with stale epoch fails
  engine.claimTask("t1", { workerId: "w3", leaseMs: 1000 });
  assert.throws(
    () => engine.heartbeatTask("t1", { workerId: "w2", expectedClaimEpoch: 2, leaseMs: 1000 }),
    isError("ASSIGNEE_MISMATCH", 409),
  );
});

test("claimTask blocks tasks whose block dependencies are incomplete", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "dep", title: "D" });
  engine.createTask({ taskId: "child", title: "C" });
  engine.addDependency({ sourceId: "child", dependsOnId: "dep" });
  assert.throws(() => engine.claimTask("child", { workerId: "w1", leaseMs: 1000 }), isError("DEPENDENCIES_NOT_MET", 409));
  engine.transitionTask("dep", "prepared", { actor: "a" });
  engine.transitionTask("dep", "assigned", { actor: "a" });
  engine.transitionTask("dep", "in_progress", { actor: "a" });
  engine.transitionTask("dep", "submitted", { actor: "a" });
  engine.transitionTask("dep", "completed", { actor: "a" });
  const claimed = engine.claimTask("child", { workerId: "w1", leaseMs: 1000 });
  assert.equal(claimed.status, "in_progress");
});

// ---------------------------------------------------------------------------
// 4. submit idempotency + self-review fence
// ---------------------------------------------------------------------------
test("submitTask is idempotent and reviewTask forbids self-review", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "T" });
  const claimed = engine.claimTask("t1", { workerId: "w1", leaseMs: 1000 });

  const sub = engine.submitTask("t1", {
    workerId: "w1",
    expectedRowVersion: claimed.row_version,
    submissionId: "sub-1",
    summary: "done",
    deliverables: ["x"],
    conclusions: ["y"],
  });
  assert.equal(sub.status, "submitted");
  assert.ok(sub.result_digest && sub.result_digest.length === 64);

  // idempotent replay with same submissionId does not bump version
  const replay = engine.submitTask("t1", { workerId: "w1", submissionId: "sub-1", summary: "done", deliverables: ["x"], conclusions: ["y"] });
  assert.equal(replay.row_version, sub.row_version);

  // a different submissionId conflicts
  assert.throws(() => engine.submitTask("t1", { workerId: "w1", submissionId: "sub-2", summary: "done" }), isError("SUBMISSION_ID_CONFLICT", 409));

  // empty summary / empty submissionId rejected
  engine.createTask({ taskId: "t2", title: "T2" });
  assert.throws(() => engine.submitTask("t2", { workerId: "w1", submissionId: "s", summary: "" }), isError("SUMMARY_REQUIRED", 400));
  assert.throws(() => engine.submitTask("t2", { workerId: "w1", submissionId: "", summary: "x" }), isError("SUBMISSION_ID_REQUIRED", 400));

  // self-review forbidden
  assert.throws(() => engine.reviewTask("t1", { reviewerId: "w1", reviewerRole: "reviewer", submissionId: "sub-1", approve: true }), isError("SELF_REVIEW", 400));

  // submission fence mismatch forbidden
  assert.throws(() => engine.reviewTask("t1", { reviewerId: "r1", reviewerRole: "reviewer", submissionId: "wrong", approve: true }), isError("SUBMISSION_ID_MISMATCH", 409));
});

// ---------------------------------------------------------------------------
// 5. review approval auto-unblocks downstream tasks
// ---------------------------------------------------------------------------
test("review approval returns newlyUnblockedTaskIds and unblocks getReadyTasks", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "blocker", title: "B" });
  engine.createTask({ taskId: "child1", title: "C1" });
  engine.createTask({ taskId: "child2", title: "C2" });
  engine.createTask({ taskId: "other", title: "O" });
  engine.addDependency({ sourceId: "child1", dependsOnId: "blocker" });
  engine.addDependency({ sourceId: "child2", dependsOnId: "blocker" });
  engine.addDependency({ sourceId: "child2", dependsOnId: "other" });

  engine.claimTask("blocker", { workerId: "w1", leaseMs: 1000 });
  engine.submitTask("blocker", { workerId: "w1", submissionId: "s1", summary: "done" });
  const res = engine.reviewTask("blocker", { reviewerId: "r1", reviewerRole: "human", submissionId: "s1", approve: true, reason: "lg" });

  assert.equal(res.task.status, "completed");
  // child1 fully unblocked; child2 still blocked by "other"
  assert.deepEqual(res.newlyUnblockedTaskIds, ["child1"]);

  const readyIds = engine.getReadyTasks({}).map((t) => t.task_id);
  assert.ok(readyIds.includes("child1"));
  assert.ok(!readyIds.includes("child2"));
});

test("review rejection moves task to revision and keeps it editable/claimable until re-submitted", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "T" });
  engine.claimTask("t1", { workerId: "w1", leaseMs: 1000 });
  engine.submitTask("t1", { workerId: "w1", submissionId: "s1", summary: "done" });
  const res = engine.reviewTask("t1", { reviewerId: "r1", reviewerRole: "human", submissionId: "s1", approve: false, reason: "redo" });
  assert.equal(res.task.status, "revision");
  assert.deepEqual(res.newlyUnblockedTaskIds, []);
  // Revision exited the terminal set: the claim/lease/submission fence is released.
  assert.equal(res.task.assignee, null);
  assert.equal(res.task.lease_expires_at_ms, null);
  assert.equal(res.task.heartbeat_at_ms, null);
  assert.equal(res.task.submission_id, null);
  assert.equal(deriveKanbanColumn(res.task), "building");
  // Still editable, cancellable, and cannot jump straight to completed.
  const edited = engine.updateTask("t1", { title: "Rework title" });
  assert.equal(edited.title, "Rework title");
  assert.throws(() => engine.transitionTask("t1", "completed", { actor: "a" }), isError("INVALID_TRANSITION", 409));
  // A new worker can reclaim the revised task; revision is also listed as ready.
  assert.ok(engine.getReadyTasks({}).some((t) => t.task_id === "t1"));
  const reclaimed = engine.claimTask("t1", { workerId: "w2", leaseMs: 1000 });
  assert.equal(reclaimed.status, "in_progress");
  assert.equal(reclaimed.assignee, "w2");
  // Transitioning to submitted after revision mints a fresh submission_id.
  const resubmitted = engine.transitionTask("t1", "submitted", { actor: "w2" });
  assert.equal(resubmitted.status, "submitted");
  assert.match(resubmitted.submission_id, /^sub_[0-9a-f]+$/);
  assert.notEqual(resubmitted.submission_id, "s1");
  // Revised tasks can also be archived directly.
  engine.createTask({ taskId: "t2", title: "Rework cancel" });
  engine.claimTask("t2", { workerId: "w1", leaseMs: 1000 });
  engine.submitTask("t2", { workerId: "w1", submissionId: "s2", summary: "done" });
  engine.reviewTask("t2", { reviewerId: "r1", reviewerRole: "human", submissionId: "s2", approve: false });
  assert.equal(engine.transitionTask("t2", "cancelled", { actor: "op" }).status, "cancelled");
  assert.equal(engine.deleteTask("t2").alreadyTerminal, true);
});

// ---------------------------------------------------------------------------
// 6. attention stall: 2x blocked, 3x frozen, human-only unfreeze
// ---------------------------------------------------------------------------
test("recordAttentionStall blocks at 2 and freezes at 3; only humans can unfreeze", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "T" });

  engine.recordAttentionStall("t1", { reason: "no answer" });
  assert.equal(engine.getTask("t1").decision_status, "open");
  engine.recordAttentionStall("t1", { reason: "no answer" });
  assert.equal(engine.getTask("t1").decision_status, "blocked");
  engine.recordAttentionStall("t1", { reason: "no answer" });
  assert.equal(engine.getTask("t1").decision_status, "frozen");

  // frozen is absorbing
  engine.recordAttentionStall("t1", { reason: "no answer" });
  assert.equal(engine.getTask("t1").decision_status, "frozen");

  // unfreeze requires approvalId + human role
  assert.throws(
    () => engine.unfreezeWithHumanApproval("t1", { humanActor: { id: "h", role: "human" }, approvalId: "" }),
    isError("APPROVAL_REQUIRED", 400),
  );
  assert.throws(
    () => engine.unfreezeWithHumanApproval("t1", { humanActor: { id: "b", role: "bot-run" }, approvalId: "a1" }),
    isError("HUMAN_ACTOR_REQUIRED", 403),
  );

  const u = engine.unfreezeWithHumanApproval("t1", { humanActor: { id: "h", role: "human" }, approvalId: "a1" });
  assert.equal(u.decision_status, "open");
  assert.equal(u.stall_count, 0);
});

// ---------------------------------------------------------------------------
// 7. Symphony dual-track backoff + blocked never retries
// ---------------------------------------------------------------------------
test("computeRetryDelayMs implements the dual-track backoff", () => {
  assert.equal(computeRetryDelayMs({ kind: "continuation", attempt: 5 }), 1000);
  assert.equal(computeRetryDelayMs({ kind: "failure", attempt: 1 }), 10_000);
  assert.equal(computeRetryDelayMs({ kind: "failure", attempt: 2 }), 20_000);
  assert.equal(computeRetryDelayMs({ kind: "failure", attempt: 3 }), 40_000);
  assert.equal(computeRetryDelayMs({ kind: "failure", attempt: 12, maxBackoffMs: 3_600_000 }), 3_600_000);
  assert.equal(computeRetryDelayMs({ kind: "failure", attempt: 100, maxBackoffMs: 1_000_000 }), 1_000_000);
  assert.equal(computeRetryDelayMs({ kind: "blocked", attempt: 1 }), null);
  assert.equal(computeRetryDelayMs({ kind: "approval", attempt: 1 }), null);
  assert.equal(computeRetryDelayMs({ kind: "waiting_input", attempt: 1 }), null);
});

test("scheduleTaskRetry persists retry windows and never retries blocked", () => {
  const { engine, clock } = makeEngine();
  engine.createTask({ taskId: "t1", title: "T" });
  const r1 = engine.scheduleTaskRetry("t1", { kind: "failure", error: "boom" });
  assert.equal(r1.task.retry_attempt, 1);
  assert.equal(r1.delayMs, 10_000);
  assert.equal(r1.task.retry_not_before_ms, clock.ms + 10_000);

  engine.createTask({ taskId: "t2", title: "T2" });
  const r2 = engine.scheduleTaskRetry("t2", { kind: "blocked", error: "stuck" });
  assert.equal(r2.task.decision_status, "blocked");
  assert.equal(r2.task.retry_not_before_ms, null);
  assert.equal(r2.delayMs, null);

  engine.createTask({ taskId: "t3", title: "T3" });
  const r3 = engine.scheduleTaskRetry("t3", { kind: "approval", error: "needs human" });
  assert.equal(r3.task.retry_not_before_ms, null);
  assert.equal(r3.delayMs, null);
});

// ---------------------------------------------------------------------------
// 8. derived Kanban: multi-PR "most-behind" rule
// ---------------------------------------------------------------------------
test("deriveKanbanColumn applies the multi-PR most-behind rule", () => {
  // single green PR → ready
  assert.equal(
    deriveKanbanColumn({ status: "in_progress", decision_status: "open", pr_checks_json: [{ prId: "p1", state: "open", ci: "passing", review: "approved" }] }),
    "ready",
  );
  // ready + failing → building (never masked by the single green PR)
  assert.equal(
    deriveKanbanColumn({
      status: "in_progress",
      decision_status: "open",
      pr_checks_json: [
        { prId: "p1", state: "open", ci: "passing", review: "approved" },
        { prId: "p2", state: "open", ci: "failing", review: "none" },
      ],
    }),
    "building",
  );
  // ready + changes_requested → needs_review
  assert.equal(
    deriveKanbanColumn({
      status: "in_progress",
      decision_status: "open",
      pr_checks_json: [
        { prId: "p1", state: "open", ci: "passing", review: "approved" },
        { prId: "p2", state: "open", ci: "passing", review: "changes_requested" },
      ],
    }),
    "needs_review",
  );
  // pending → validating
  assert.equal(
    deriveKanbanColumn({ status: "in_progress", decision_status: "open", pr_checks_json: [{ prId: "p1", state: "open", ci: "pending", review: "none" }] }),
    "validating",
  );
  // terminal → archive
  assert.equal(deriveKanbanColumn({ status: "completed", decision_status: "open", pr_checks_json: [] }), "archive");
  assert.equal(deriveKanbanColumn({ status: "cancelled", decision_status: "open", pr_checks_json: [] }), "archive");
  // frozen absorbed → archive; blocked decision → needs_review
  assert.equal(deriveKanbanColumn({ status: "in_progress", decision_status: "frozen", pr_checks_json: [] }), "archive");
  assert.equal(deriveKanbanColumn({ status: "in_progress", decision_status: "blocked", pr_checks_json: [] }), "needs_review");
  // JSON string form is accepted
  assert.equal(
    deriveKanbanColumn({ status: "in_progress", decision_status: "open", pr_checks_json: JSON.stringify([{ prId: "p1", state: "open", ci: "passing", review: "approved" }]) }),
    "ready",
  );
});

test("getKanbanBoard groups tasks into the five columns", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "A" }); // planned → building
  engine.createTask({ taskId: "t2", title: "B" });
  for (const s of ["prepared", "assigned", "in_progress", "submitted"]) {
    engine.transitionTask("t2", s, { actor: "a" });
  }
  const board = engine.getKanbanBoard();
  assert.ok(board.building.some((t) => t.task_id === "t1"));
  assert.ok(board.needs_review.some((t) => t.task_id === "t2"));
  assert.ok(Array.isArray(board.archive) && Array.isArray(board.ready) && Array.isArray(board.validating));
});

// ---------------------------------------------------------------------------
// 9. advisory file & memory leases: conflict + shared read
// ---------------------------------------------------------------------------
test("file reservation manager detects exclusive conflicts and allows shared reads", () => {
  const store = openV3Database(":memory:");
  const mgr = createFileReservationManager({ store, defaultTtlMs: 300_000, now: () => 1_000_000 });

  const a = mgr.reserve({ projectId: "p1", holderId: "h1", pathPattern: "apps/w9-gateway/*", exclusive: true });

  // glob prefix overlap with a nested concrete file → conflict
  const conflicts = mgr.checkConflicts({ projectId: "p1", holderId: "h2", pathPattern: "apps/w9-gateway/server.mjs", exclusive: true });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].holderId, "h1");

  // shared reader still conflicts against the exclusive holder
  const shared = mgr.reserve({ projectId: "p1", holderId: "h3", pathPattern: "apps/w9-gateway/server.mjs", exclusive: false });
  assert.equal(mgr.checkConflicts({ projectId: "p1", holderId: "h3", pathPattern: "apps/w9-gateway/server.mjs", exclusive: false }).length, 1);

  // two shared reads never conflict
  mgr.reserve({ projectId: "p2", holderId: "h1", pathPattern: "src/*", exclusive: false });
  mgr.reserve({ projectId: "p2", holderId: "h2", pathPattern: "src/a.mjs", exclusive: false });
  assert.equal(mgr.checkConflicts({ projectId: "p2", holderId: "h3", pathPattern: "src/a.mjs", exclusive: false }).length, 0);

  // renew gated on holder + revision bump
  const renewed = mgr.renew(a.reservationId, { holderId: "h1", ttlMs: 5000 });
  assert.equal(renewed.revision, 2);
  assert.throws(() => mgr.renew(a.reservationId, { holderId: "hX", ttlMs: 1000 }), isError("HOLDER_MISMATCH", 409));

  // release + listActive
  mgr.release(a.reservationId, { holderId: "h1" });
  const active = mgr.listActive("p1");
  assert.ok(!active.some((r) => r.reservationId === a.reservationId));
  assert.ok(active.some((r) => r.reservationId === shared.reservationId));
});

// ---------------------------------------------------------------------------
// 10. Wave 2 / Slice M2 — board CRUD, initial assignee, lease setter, orphan reclaim
// ---------------------------------------------------------------------------
test("createTask accepts an initial assignee and description mapped to spec", () => {
  const { engine } = makeEngine();
  const task = engine.createTask({
    taskId: "t-assign",
    title: "Assigned on create",
    description: "Detailed description",
    assignee: "bot:builder",
    priority: 10,
  });
  assert.equal(task.assignee, "bot:builder");
  assert.equal(task.spec, "Detailed description");
  assert.equal(task.status, "planned");
  assert.equal(task.priority, 10);
  // assigneeBotId alias works too; blank assignee normalises to null.
  const viaAlias = engine.createTask({ taskId: "t-alias", title: "Alias", assigneeBotId: "bot:alias" });
  assert.equal(viaAlias.assignee, "bot:alias");
  const blank = engine.createTask({ taskId: "t-blank", title: "Blank", assignee: "   " });
  assert.equal(blank.assignee, null);
  // Ready tasks can be filtered by the initial assignee.
  const ready = engine.getReadyTasks({ assignee: "bot:builder" });
  assert.deepEqual(ready.map((t) => t.task_id), ["t-assign"]);
});

test("updateTask edits title/spec/priority/assignee with history and rejects terminal tasks", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "Original", spec: "old", priority: 50, assignee: "bot:a" });

  const updated = engine.updateTask("t1", { title: "Renamed", description: "new description", priority: 5, assignee: "bot:b", actor: "op", actorRole: "operator-ui" });
  assert.equal(updated.title, "Renamed");
  assert.equal(updated.spec, "new description");
  assert.equal(updated.priority, 5);
  assert.equal(updated.assignee, "bot:b");
  assert.equal(updated.row_version, 2);
  const hist = JSON.parse(updated.history_json);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].patch.title, "Renamed");
  assert.equal(hist[0].actor, "op");

  // Clearing the assignee with null.
  const cleared = engine.updateTask("t1", { assignee: null });
  assert.equal(cleared.assignee, null);
  assert.equal(cleared.title, "Renamed", "unspecified fields stay untouched");
  assert.equal(cleared.row_version, 3);

  assert.throws(() => engine.updateTask("missing", { title: "x" }), isError("NOT_FOUND", 404));
  assert.throws(() => engine.updateTask("t1", { title: "   " }), isError("TITLE_REQUIRED", 400));
  assert.throws(() => engine.updateTask("t1", { priority: "abc" }), isError("INVALID_PRIORITY", 400));
  assert.throws(() => engine.updateTask("t1", { assignee: 42 }), isError("INVALID_ASSIGNEE", 400));

  // Terminal tasks are immutable.
  engine.transitionTask("t1", "cancelled", { actor: "op" });
  assert.throws(() => engine.updateTask("t1", { title: "nope" }), isError("TASK_TERMINAL", 409));
});

test("deleteTask archives non-terminal tasks as cancelled and is idempotent on terminal tasks", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t1", title: "Active" });
  engine.claimTask("t1", { workerId: "w1", leaseMs: 1000 });
  const first = engine.deleteTask("t1", { actor: "op", reason: "cleanup" });
  assert.equal(first.deleted, true);
  assert.equal(first.archived, true);
  assert.equal(first.alreadyTerminal, false);
  assert.equal(first.task.status, "cancelled");
  assert.equal(first.task.lease_expires_at_ms, null);
  assert.equal(first.task.heartbeat_at_ms, null);
  assert.equal(first.task.claim_epoch, 2);
  const hist = JSON.parse(first.task.history_json);
  assert.equal(hist[hist.length - 1].to, "cancelled");
  assert.equal(hist[hist.length - 1].note, "cleanup");

  // Idempotent on an already-terminal task (no version bump, no extra history).
  const second = engine.deleteTask("t1");
  assert.equal(second.deleted, false);
  assert.equal(second.alreadyTerminal, true);
  assert.equal(second.task.row_version, first.task.row_version);
  assert.equal(JSON.parse(second.task.history_json).length, hist.length);

  // Completed tasks are terminal too.
  engine.createTask({ taskId: "t2", title: "Done" });
  engine.transitionTask("t2", "prepared", {});
  engine.transitionTask("t2", "assigned", {});
  engine.transitionTask("t2", "in_progress", {});
  engine.transitionTask("t2", "submitted", {});
  engine.transitionTask("t2", "completed", {});
  const doneDelete = engine.deleteTask("t2");
  assert.equal(doneDelete.deleted, false);
  assert.equal(doneDelete.task.status, "completed");

  assert.throws(() => engine.deleteTask("missing"), isError("NOT_FOUND", 404));
});

test("setTaskLease sets/clears lease_expires_at_ms and reclaimExpiredLeases reaps stale no-lease orphans to blocked", () => {
  const { engine, clock } = makeEngine(10_000_000);
  engine.createTask({ taskId: "t-lease", title: "Lease" });
  engine.claimTask("t-lease", { workerId: "w1", leaseMs: 1000 });
  const cleared = engine.setTaskLease("t-lease", null);
  assert.equal(cleared.lease_expires_at_ms, null);
  const setAgain = engine.setTaskLease("t-lease", clock.ms + 5000);
  assert.equal(setAgain.lease_expires_at_ms, clock.ms + 5000);
  assert.throws(() => engine.setTaskLease("missing", 1), isError("NOT_FOUND", 404));
  assert.throws(() => engine.setTaskLease("t-lease", "soon"), isError("INVALID_LEASE", 400));
  engine.unclaimTaskIfAssignee("t-lease", { workerId: "w1" });
  assert.equal(engine.getTask("t-lease").status, "prepared");

  // Simulate an orphaned in_progress task with NO lease (restart / missed terminal event).
  engine.createTask({ taskId: "t-orphan", title: "Orphan" });
  engine.transitionTask("t-orphan", "assigned", { patch: { assignee: "w2" } });
  engine.transitionTask("t-orphan", "in_progress", {});
  assert.equal(engine.getTask("t-orphan").lease_expires_at_ms, null);

  // Not stale yet (default 6h): reclaim leaves it alone.
  clock.ms += 60 * 60 * 1000;
  assert.deepEqual(engine.reclaimExpiredLeases(), []);
  assert.equal(engine.getTask("t-orphan").status, "in_progress");

  // After 6h+ the orphan is reclaimed to terminal blocked (archived column, never stuck building).
  clock.ms += 6 * 60 * 60 * 1000;
  const reclaimed = engine.reclaimExpiredLeases();
  assert.deepEqual(reclaimed, ["t-orphan"]);
  const orphan = engine.getTask("t-orphan");
  assert.equal(orphan.status, "blocked");
  assert.equal(orphan.assignee, null);
  assert.equal(orphan.claim_epoch, 1);
  const hist = JSON.parse(orphan.history_json);
  assert.equal(hist[hist.length - 1].note, "orphan_in_progress_no_lease");
  assert.equal(deriveKanbanColumn(orphan), "archive");
  // dryRun reports but does not mutate.
  engine.createTask({ taskId: "t-dry", title: "Dry" });
  engine.transitionTask("t-dry", "assigned", {});
  engine.transitionTask("t-dry", "in_progress", {});
  clock.ms += 7 * 60 * 60 * 1000;
  assert.deepEqual(engine.reclaimExpiredLeases({ dryRun: true }), ["t-dry"]);
  assert.equal(engine.getTask("t-dry").status, "in_progress");
  // A custom staleNoLeaseMs threshold is honoured.
  assert.deepEqual(engine.reclaimExpiredLeases({ staleNoLeaseMs: 1000 }), ["t-dry"]);
  assert.equal(engine.getTask("t-dry").status, "blocked");
});

// ---------------------------------------------------------------------------
// Wave 2 / Slice W2 — revision flow, auto submission_id, operator review,
// chat lease reclaim, and group_room createTask deduplication
// ---------------------------------------------------------------------------

test("P0-5 transitionTask to submitted auto-mints sub_<random> when submission_id is NULL", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t-auto", title: "Auto sub" });
  const submitted = engine.transitionTask("t-auto", "submitted", { actor: "w1" });
  assert.equal(submitted.status, "submitted");
  assert.match(submitted.submission_id, /^sub_[0-9a-f]{16}$/);
  const sid = submitted.submission_id;
  // Existing submission_id is preserved on later transitions.
  const reviewed = engine.reviewTask("t-auto", {
    reviewerId: "human-1",
    reviewerRole: "human",
    submissionId: sid,
    approve: true,
  });
  assert.equal(reviewed.task.status, "completed");
  assert.equal(reviewed.task.submission_id, sid);

  // submitTask keeps its explicitly supplied submissionId.
  engine.createTask({ taskId: "t-explicit", title: "Explicit" });
  const explicit = engine.submitTask("t-explicit", { workerId: "w1", submissionId: "sub_explicit", summary: "done" });
  assert.equal(explicit.submission_id, "sub_explicit");
});

test("P0-5 reviewTask permits operator-ui human review of manually claimed tasks but still forbids bot self-review", () => {
  const { engine } = makeEngine();
  engine.createTask({ taskId: "t-op", title: "Manual claim" });
  engine.claimTask("t-op", { workerId: "operator-ui", leaseMs: 1000 });
  engine.submitTask("t-op", { workerId: "operator-ui", submissionId: "s-op", summary: "done" });
  const reviewed = engine.reviewTask("t-op", {
    reviewerId: "operator-ui",
    reviewerRole: "operator-ui",
    submissionId: "s-op",
    approve: true,
  });
  assert.equal(reviewed.task.status, "completed");

  // reviewerId === "operator-ui" also qualifies even when reviewerRole is omitted.
  engine.createTask({ taskId: "t-op2", title: "Manual claim 2" });
  engine.claimTask("t-op2", { workerId: "operator-ui", leaseMs: 1000 });
  engine.submitTask("t-op2", { workerId: "operator-ui", submissionId: "s-op2", summary: "done" });
  const rejected = engine.reviewTask("t-op2", {
    reviewerId: "operator-ui",
    reviewerRole: null,
    submissionId: "s-op2",
    approve: false,
    reason: "not yet",
  });
  assert.equal(rejected.task.status, "revision");

  // Ordinary bot workers are still strictly barred from self-review.
  engine.createTask({ taskId: "t-bot", title: "Bot claim" });
  engine.claimTask("t-bot", { workerId: "bot:builder", leaseMs: 1000 });
  engine.submitTask("t-bot", { workerId: "bot:builder", submissionId: "s-bot", summary: "done" });
  assert.throws(
    () => engine.reviewTask("t-bot", { reviewerId: "bot:builder", reviewerRole: "bot-run", submissionId: "s-bot", approve: true }),
    isError("SELF_REVIEW", 400),
  );
});

test("P0-5 reclaimExpiredLeases parks expired w9bots_chat leases in blocked and clears lease", () => {
  const { engine, clock } = makeEngine();
  engine.createTask({ taskId: "t-chat", title: "Chat task", originKind: "w9bots_chat", originId: "chat-42" });
  engine.claimTask("t-chat", { workerId: "bot:chat", leaseMs: 1000 });
  engine.createTask({ taskId: "t-normal", title: "Normal task", originKind: "manual" });
  engine.claimTask("t-normal", { workerId: "bot:normal", leaseMs: 1000 });
  clock.ms += 2_000;
  const reclaimed = engine.reclaimExpiredLeases();
  assert.deepEqual(reclaimed.sort(), ["t-chat", "t-normal"]);
  const chat = engine.getTask("t-chat");
  assert.equal(chat.status, "blocked");
  assert.equal(chat.assignee, null);
  assert.equal(chat.lease_expires_at_ms, null);
  assert.equal(chat.heartbeat_at_ms, null);
  assert.equal(chat.claim_epoch, 2);
  assert.equal(deriveKanbanColumn(chat), "archive");
  const hist = JSON.parse(chat.history_json);
  assert.equal(hist[hist.length - 1].to, "blocked");
  assert.equal(hist[hist.length - 1].note, "expired_lease_chat_task");
  // Non-chat tasks keep the previous prepared fallback.
  assert.equal(engine.getTask("t-normal").status, "prepared");
  assert.equal(engine.getTask("t-normal").assignee, null);
});

test("P2-1 createTask deduplicates group_room originId idempotently with deduplicated: true", () => {
  const { engine } = makeEngine();
  const first = engine.createTask({
    taskId: "t-room-1",
    originKind: "group_room",
    originId: "room:msg-1",
    title: "From group chat",
  });
  assert.equal(first.deduplicated, undefined);
  const duplicate = engine.createTask({
    taskId: "t-room-2",
    originKind: "group_room",
    originId: "room:msg-1",
    title: "Should be ignored",
  });
  assert.equal(duplicate.task_id, "t-room-1");
  assert.equal(duplicate.title, "From group chat");
  assert.equal(duplicate.deduplicated, true);
  assert.equal(engine.getTask("t-room-2"), undefined);
  assert.equal(
    Number(engine.getTask("t-room-1") ? 1 : 0),
    1,
  );
  // Different originId is a fresh task; manual origin is never deduped.
  const other = engine.createTask({ taskId: "t-room-3", originKind: "group_room", originId: "room:msg-2", title: "Other" });
  assert.equal(other.deduplicated, undefined);
  const manual1 = engine.createTask({ taskId: "t-manual-1", originKind: "manual", originId: "same", title: "M1" });
  const manual2 = engine.createTask({ taskId: "t-manual-2", originKind: "manual", originId: "same", title: "M2" });
  assert.equal(manual1.task_id, "t-manual-1");
  assert.equal(manual2.task_id, "t-manual-2");
  // Empty originId disables group_room dedup.
  const emptyA = engine.createTask({ taskId: "t-empty-1", originKind: "group_room", originId: "", title: "EA" });
  const emptyB = engine.createTask({ taskId: "t-empty-2", originKind: "group_room", originId: "", title: "EB" });
  assert.equal(emptyA.task_id, "t-empty-1");
  assert.equal(emptyB.task_id, "t-empty-2");
});

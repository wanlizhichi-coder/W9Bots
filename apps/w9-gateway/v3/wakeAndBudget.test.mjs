import test from "node:test";
import assert from "node:assert/strict";
import { openV3Database } from "./db.mjs";
import { W9Error, SIGNAL_COVERAGE } from "./contracts.mjs";
import {
  deriveRunJwtKey,
  signRunJwt,
  verifyRunJwt,
  assertReportingChainValid,
  decideWakeAdmission,
  createWakeQueue,
  createBudgetController,
  createActiveRunWatchdog,
  computeNextRunAtMs,
  createRoutineScheduler,
} from "./wakeAndBudget.mjs";

function seedBot(store, overrides = {}) {
  const now = 1_700_000_000_000;
  const bot = {
    bot_id: "bot_1",
    name: "Worker Bot",
    role: "engineer",
    reports_to: null,
    status: "ready",
    max_concurrent_runs: 1,
    daily_budget_cents: 0,
    monthly_budget_cents: 0,
    signal_coverage: "partial",
    created_at_ms: now,
    updated_at_ms: now,
    ...overrides,
  };
  store.db
    .prepare(
      `INSERT INTO v3_bots
         (bot_id, name, role, reports_to, status, max_concurrent_runs, daily_budget_cents, monthly_budget_cents, signal_coverage, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bot.bot_id,
      bot.name,
      bot.role,
      bot.reports_to,
      bot.status,
      bot.max_concurrent_runs,
      bot.daily_budget_cents,
      bot.monthly_budget_cents,
      bot.signal_coverage,
      bot.created_at_ms,
      bot.updated_at_ms,
    );
  return bot;
}

function seedTask(store, overrides = {}) {
  const now = 1_700_000_000_000;
  const task = {
    task_id: "task_1",
    title: "Test Task",
    status: "in_progress",
    assignee: "bot_1",
    execution_run_id: null,
    created_at_ms: now,
    updated_at_ms: now,
    ...overrides,
  };
  store.db
    .prepare(
      `INSERT INTO v3_tasks
         (task_id, title, status, assignee, execution_run_id, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      task.task_id,
      task.title,
      task.status,
      task.assignee,
      task.execution_run_id,
      task.created_at_ms,
      task.updated_at_ms,
    );
  return task;
}

// ============================================================================
// 1. HS256 Run JWT & Reporting Chain Validation
// ============================================================================

test("signRunJwt & verifyRunJwt isolate keys across instances/bots and enforce run_id & expiry", () => {
  const masterSecret = "super-secret-master-key-for-v3";
  const nowSec = 1_750_000_000;

  // Derived keys differ across instanceId and botId
  const k1 = deriveRunJwtKey(masterSecret, "inst-a", "bot-1");
  const k2 = deriveRunJwtKey(masterSecret, "inst-b", "bot-1");
  const k3 = deriveRunJwtKey(masterSecret, "inst-a", "bot-2");
  assert.notDeepEqual(k1, k2);
  assert.notDeepEqual(k1, k3);

  const token = signRunJwt({
    masterSecret,
    instanceId: "inst-a",
    botId: "bot-1",
    runId: "run-100",
    scopes: ["bot:self", "task:write"],
    ttlSec: 3600,
    nowSec,
  });

  // Valid verification
  const claims = verifyRunJwt({
    token,
    masterSecret,
    instanceId: "inst-a",
    expectedRunId: "run-100",
    nowSec: nowSec + 100,
  });
  assert.equal(claims.bot_id, "bot-1");
  assert.equal(claims.run_id, "run-100");
  assert.equal(claims.instance_id, "inst-a");
  assert.deepEqual(claims.scopes, ["bot:self", "task:write"]);

  // Cross-instance misuse MUST fail signature verification
  assert.throws(
    () =>
      verifyRunJwt({
        token,
        masterSecret,
        instanceId: "inst-b",
        expectedRunId: "run-100",
        nowSec: nowSec + 100,
      }),
    (err) => err instanceof W9Error && err.code === "INVALID_JWT_SIGNATURE" && err.status === 401,
  );

  // Wrong masterSecret fails
  assert.throws(
    () =>
      verifyRunJwt({
        token,
        masterSecret: "wrong-secret",
        instanceId: "inst-a",
        nowSec: nowSec + 100,
      }),
    (err) => err instanceof W9Error && err.code === "INVALID_JWT_SIGNATURE" && err.status === 401,
  );

  // Mismatched expectedRunId throws W9Error("RUN_ID_MISMATCH", ..., 403)
  assert.throws(
    () =>
      verifyRunJwt({
        token,
        masterSecret,
        instanceId: "inst-a",
        expectedRunId: "run-999",
        nowSec: nowSec + 100,
      }),
    (err) => err instanceof W9Error && err.code === "RUN_ID_MISMATCH" && err.status === 403,
  );

  // Expired token rejected
  assert.throws(
    () =>
      verifyRunJwt({
        token,
        masterSecret,
        instanceId: "inst-a",
        expectedRunId: "run-100",
        nowSec: nowSec + 3600,
      }),
    (err) => err instanceof W9Error && err.code === "JWT_EXPIRED" && err.status === 401,
  );

  // Tampered payload rejected
  const [h, p, s] = token.split(".");
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...claims, run_id: "run-999" }),
    "utf8",
  ).toString("base64url");
  assert.throws(
    () =>
      verifyRunJwt({
        token: `${h}.${tamperedPayload}.${s}`,
        masterSecret,
        instanceId: "inst-a",
        nowSec: nowSec + 100,
      }),
    (err) => err instanceof W9Error && err.code === "INVALID_JWT_SIGNATURE",
  );
});

test("assertReportingChainValid rejects cycles, broken links, and terminated/paused_budget managers", () => {
  const store = openV3Database(":memory:");
  try {
    seedBot(store, { bot_id: "ceo", reports_to: null, status: "ready" });
    seedBot(store, { bot_id: "vp", reports_to: "ceo", status: "ready" });
    seedBot(store, { bot_id: "ic", reports_to: "vp", status: "ready" });

    // Valid chain
    const ok = assertReportingChainValid(store, "ic");
    assert.equal(ok.valid, true);
    assert.deepEqual(ok.chain, ["ic", "vp", "ceo"]);

    // Upstream paused_budget rejected
    store.db.prepare("UPDATE v3_bots SET status = 'paused_budget' WHERE bot_id = 'vp'").run();
    assert.throws(
      () => assertReportingChainValid(store, "ic"),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_UPSTREAM_INACTIVE",
    );

    // Upstream terminated rejected
    store.db.prepare("UPDATE v3_bots SET status = 'ready' WHERE bot_id = 'vp'").run();
    store.db.prepare("UPDATE v3_bots SET status = 'terminated' WHERE bot_id = 'ceo'").run();
    assert.throws(
      () => assertReportingChainValid(store, "ic"),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_UPSTREAM_INACTIVE",
    );

    // Cycle detection (ceo -> ic -> vp -> ceo)
    store.db.prepare("UPDATE v3_bots SET status = 'ready', reports_to = 'ic' WHERE bot_id = 'ceo'").run();
    assert.throws(
      () => assertReportingChainValid(store, "ic"),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_CYCLE",
    );

    // Broken link detection
    seedBot(store, { bot_id: "orphan", reports_to: "missing_boss", status: "ready" });
    assert.throws(
      () => assertReportingChainValid(store, "orphan"),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_BROKEN",
    );
  } finally {
    store.close();
  }
});

// ============================================================================
// 2. Wake Queue Pure Admission, Coalesce/Defer Folding & CAS Release Drain
// ============================================================================

test("decideWakeAdmission pure policy covers proceed, coalesce, and defer accurately", () => {
  assert.equal(decideWakeAdmission({ activeRunStatus: null, sameAgent: true, allowCoalesce: true }), "proceed");
  assert.equal(decideWakeAdmission({ activeRunStatus: "succeeded", sameAgent: true, allowCoalesce: true }), "proceed");
  assert.equal(decideWakeAdmission({ activeRunStatus: "running", sameAgent: false, allowCoalesce: true }), "proceed");
  assert.equal(decideWakeAdmission({ activeRunStatus: "queued", sameAgent: false, allowCoalesce: true }), "proceed");

  assert.equal(
    decideWakeAdmission({ activeRunStatus: "queued", sameAgent: true, allowCoalesce: true, isFollowUpComment: false }),
    "coalesce",
  );
  assert.equal(
    decideWakeAdmission({ activeRunStatus: "queued", sameAgent: true, allowCoalesce: false, isFollowUpComment: false }),
    "defer",
  );
  assert.equal(
    decideWakeAdmission({ activeRunStatus: "queued", sameAgent: true, allowCoalesce: true, isFollowUpComment: true }),
    "defer",
  );
  assert.equal(
    decideWakeAdmission({ activeRunStatus: "running", sameAgent: true, allowCoalesce: true, isFollowUpComment: false }),
    "defer",
  );
  assert.equal(
    decideWakeAdmission({ activeRunStatus: "running", sameAgent: true, allowCoalesce: true, isFollowUpComment: true }),
    "defer",
  );
});

test("WakeQueue coalesces queued wakes, folds deferred wakes, honors idempotency, and CAS-drains FIFO skipping terminal tasks & disabled bots", () => {
  const store = openV3Database(":memory:");
  let clock = 1_700_000_000_000;
  const wq = createWakeQueue({ store, now: () => clock });
  try {
    seedBot(store, { bot_id: "bot_w", max_concurrent_runs: 1 });
    seedTask(store, { task_id: "t_done", status: "assigned" });
    seedTask(store, { task_id: "t_open", status: "assigned" });

    // 1. First wake proceeds
    const r1 = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_main",
      reason: "assign",
      payload: { step: 1, tag: "init" },
      idempotencyKey: "idem-1",
    });
    assert.equal(r1.decision, "proceed");
    assert.ok(r1.runId);
    assert.equal(r1.wakeup.status, "queued");

    // 2. Idempotency hit returns existing wake without incrementing coalesced_count
    const rIdem = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_main",
      reason: "assign",
      payload: { step: 99 },
      idempotencyKey: "idem-1",
    });
    assert.equal(rIdem.decision, "idempotent_hit");
    assert.equal(rIdem.deduplicated, true);
    assert.equal(rIdem.wakeup.coalesced_count, 0);

    // 3. Second wake while queued coalesces and merges payload
    clock += 1000;
    const r2 = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_main",
      reason: "ping",
      payload: { step: 2, extra: true },
    });
    assert.equal(r2.decision, "coalesce");
    assert.equal(r2.wakeup.coalesced_count, 1);
    assert.deepEqual(JSON.parse(r2.wakeup.payload_json), { step: 2, tag: "init", extra: true });

    // 4. Transition run 1 to running
    clock += 1000;
    const running = wq.markRunRunning(r1.runId, { pid: 1234 });
    assert.equal(running.status, "running");

    // 5. Wakeups while running become deferred; same task folds into existing deferred record
    clock += 1000;
    const d1 = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_done",
      reason: "follow_up",
      payload: { note: "first" },
      isFollowUpComment: true,
    });
    assert.equal(d1.decision, "defer");
    assert.equal(d1.coalescedIntoDeferred, false);
    assert.equal(d1.wakeup.status, "deferred");

    clock += 1000;
    const d1Fold = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_done",
      reason: "follow_up",
      payload: { note2: "second" },
      isFollowUpComment: true,
    });
    assert.equal(d1Fold.decision, "defer");
    assert.equal(d1Fold.coalescedIntoDeferred, true);
    assert.equal(d1Fold.wakeup.coalesced_count, 1);
    assert.deepEqual(JSON.parse(d1Fold.wakeup.payload_json), { note: "first", note2: "second" });

    // Enqueue a later deferred wake for t_open
    clock += 1000;
    const d2 = wq.enqueueWakeup({
      botId: "bot_w",
      taskId: "t_open",
      reason: "next_task",
      payload: { work: "open" },
    });
    assert.equal(d2.decision, "defer");
    assert.equal(d2.coalescedIntoDeferred, false);

    // Mark t_done as completed BEFORE releaseAndDrain so it gets skipped automatically
    store.db.prepare("UPDATE v3_tasks SET status = 'completed' WHERE task_id = 't_done'").run();

    // 6. Release run 1 -> skips t_done (cancelled) and promotes t_open (queued Run)
    clock += 1000;
    const drained = wq.releaseAndDrain(r1.runId, { finalStatus: "succeeded" });
    assert.equal(drained.releasedRun.status, "succeeded");
    assert.equal(drained.skipped.length, 1);
    assert.equal(drained.skipped[0].taskId, "t_done");
    assert.ok(drained.promoted);
    assert.equal(drained.promoted.wakeup.task_id, "t_open");
    assert.equal(drained.promoted.wakeup.status, "queued");
    assert.equal(drained.promoted.run.status, "queued");

    // 7. Pause bot and enqueue another deferred (via direct DB) then release -> must NOT promote
    const rPromotedId = drained.promoted.runId;
    wq.markRunRunning(rPromotedId);
    clock += 1000;
    wq.enqueueWakeup({ botId: "bot_w", taskId: null, reason: "after_pause", payload: {} });
    store.db.prepare("UPDATE v3_bots SET status = 'paused_budget' WHERE bot_id = 'bot_w'").run();

    const drainedPaused = wq.releaseAndDrain(rPromotedId, { finalStatus: "succeeded" });
    assert.equal(drainedPaused.promoted, null);
    assert.equal(drainedPaused.drainBlockedReason, "bot_paused_budget");
  } finally {
    store.close();
  }
});

// ============================================================================
// 3. Three-Layer Budget Hard-Stop Engine
// ============================================================================

test("BudgetController prevents concurrent daily/monthly overcommit, guards unpriced blackholes, records idempotently, async-sweeps hard stops, and resumes on raise", async () => {
  const store = openV3Database(":memory:");
  let clock = Date.UTC(2026, 5, 10, 12, 0, 0);
  const wq = createWakeQueue({ store, now: () => clock });
  const budget = createBudgetController({
    store,
    defaultUnpricedReserveCents: 25,
    now: () => clock,
  });

  try {
    // Bot with daily=100, monthly=150, max_concurrent_runs=2
    seedBot(store, {
      bot_id: "bot_b",
      max_concurrent_runs: 2,
      daily_budget_cents: 100,
      monthly_budget_cents: 150,
    });

    const w1 = wq.enqueueWakeup({ botId: "bot_b", reason: "r1" });
    const w2 = wq.enqueueWakeup({ botId: "bot_b", reason: "r2" });

    // Run 1 reserves 60 cents -> allowed
    const res1 = budget.reserveBudget({ botId: "bot_b", runId: w1.runId, estimatedCents: 60 });
    assert.equal(res1.allowed, true);
    assert.equal(res1.reservedCents, 60);

    // Run 2 tries to reserve 50 cents -> 60 + 50 = 110 > 100 daily -> rejected & bot paused_budget
    const res2 = budget.reserveBudget({ botId: "bot_b", runId: w2.runId, estimatedCents: 50 });
    assert.equal(res2.allowed, false);
    assert.equal(res2.reason, "daily_budget_exceeded");
    assert.equal(
      store.db.prepare("SELECT status FROM v3_bots WHERE bot_id = 'bot_b'").get().status,
      "paused_budget",
    );

    // Raise budget to daily=100, monthly=150 and resume
    const resumed = budget.raiseBudgetAndResume("bot_b", {
      dailyBudgetCents: 100,
      monthlyBudgetCents: 150,
    });
    assert.equal(resumed.status, "ready");

    // Unpriced black-hole guard: bot with daily=20 rejects unpriced (default 25 > 20)
    seedBot(store, { bot_id: "bot_tiny", daily_budget_cents: 20, monthly_budget_cents: 0 });
    const wTiny = wq.enqueueWakeup({ botId: "bot_tiny", reason: "unpriced" });
    const tinyRes = budget.reserveBudget({ botId: "bot_tiny", runId: wTiny.runId });
    assert.equal(tinyRes.allowed, false);
    assert.equal(tinyRes.reason, "daily_budget_exceeded");

    // Start w1 & w2 running; record cost idempotently
    wq.markRunRunning(w1.runId);
    wq.markRunRunning(w2.runId);

    const c1 = budget.recordCostAndCheckHardStop({
      botId: "bot_b",
      runId: w1.runId,
      provider: "openai",
      model: "gpt-5.4",
      inputTokens: 1000,
      outputTokens: 500,
      costCents: 60,
      idempotencyKey: "cost-evt-1",
    });
    assert.equal(c1.recorded, true);
    assert.equal(c1.hardStopTriggered, false);
    assert.equal(wq.getRun(w1.runId).actual_cents, 60);
    assert.equal(wq.getRun(w1.runId).reserved_cents, 0);

    // Duplicate idempotencyKey MUST be ignored without double-charging
    const c1Dup = budget.recordCostAndCheckHardStop({
      botId: "bot_b",
      runId: w1.runId,
      provider: "openai",
      model: "gpt-5.4",
      costCents: 60,
      idempotencyKey: "cost-evt-1",
    });
    assert.equal(c1Dup.recorded, false);
    assert.equal(c1Dup.deduplicated, true);
    assert.equal(wq.getRun(w1.runId).actual_cents, 60);

    // Second cost event pushes daily spent to 105 >= 100 -> hard stop flags in-flight runs WITHOUT killing them synchronously
    const c2 = budget.recordCostAndCheckHardStop({
      botId: "bot_b",
      runId: w2.runId,
      provider: "openai",
      model: "gpt-5.4",
      costCents: 45,
      idempotencyKey: "cost-evt-2",
    });
    assert.equal(c2.recorded, true);
    assert.equal(c2.hardStopTriggered, true);
    assert.equal(c2.hardStopReason, "daily_budget_exceeded");
    assert.deepEqual(c2.flaggedRunIds.sort(), [w1.runId, w2.runId].sort());

    // Runs are still 'running' (not synchronously killed), only flagged with cancel_requested_at_ms
    const r1Flagged = wq.getRun(w1.runId);
    assert.equal(r1Flagged.status, "running");
    assert.ok(r1Flagged.cancel_requested_at_ms > 0);
    assert.equal(r1Flagged.cancel_reason, "budget_hard_stop");

    // Async enforcement sweep invokes cancelExecutor and marks runs cancelled
    const killedIds = [];
    const sweepRes = await budget.runBudgetEnforcementSweep({
      cancelExecutor: async (run) => {
        killedIds.push(run.run_id);
      },
    });
    assert.equal(sweepRes.scanned, 2);
    assert.deepEqual(killedIds.sort(), [w1.runId, w2.runId].sort());
    assert.equal(wq.getRun(w1.runId).status, "cancelled");
    assert.equal(wq.getRun(w2.runId).status, "cancelled");

    // Monthly budget check on next day (daily resets, monthly still carries 105 spent)
    budget.raiseBudgetAndResume("bot_b", { dailyBudgetCents: 200, monthlyBudgetCents: 150 });
    clock += 24 * 3600 * 1000; // Next UTC day, same month
    const w3 = wq.enqueueWakeup({ botId: "bot_b", reason: "next_day" });
    const resMonthly = budget.reserveBudget({ botId: "bot_b", runId: w3.runId, estimatedCents: 50 });
    assert.equal(resMonthly.allowed, false);
    assert.equal(resMonthly.reason, "monthly_budget_exceeded");
  } finally {
    store.close();
  }
});

// ============================================================================
// 4. Signal-Coverage-Graded Watchdog & Source-Resolved Terminal Fold
// ============================================================================

test("Watchdog never kills partial/none coverage, honors snooze, folds source-resolved complete runs to succeeded, times out unresolved complete runs, and reaps boot orphans", async () => {
  const store = openV3Database(":memory:");
  let clock = 1_700_000_000_000;
  const wq = createWakeQueue({ store, now: () => clock });
  const watchdog = createActiveRunWatchdog({
    store,
    softSilenceMs: 180_000,
    hardSilenceMs: 600_000,
    now: () => clock,
  });

  try {
    seedBot(store, {
      bot_id: "bot_partial",
      signal_coverage: SIGNAL_COVERAGE.PARTIAL,
      max_concurrent_runs: 5,
    });
    seedBot(store, {
      bot_id: "bot_complete",
      signal_coverage: SIGNAL_COVERAGE.COMPLETE,
      max_concurrent_runs: 5,
    });

    // 1. Partial coverage run (should NEVER be killed even past hardSilenceMs)
    const wPartial = wq.enqueueWakeup({ botId: "bot_partial", reason: "p1" });
    wq.markRunRunning(wPartial.runId, { pid: 1001, signalCoverage: "partial" });

    // 2. Complete coverage run with snooze
    const wSnoozed = wq.enqueueWakeup({ botId: "bot_complete", reason: "c_snooze" });
    wq.markRunRunning(wSnoozed.runId, { pid: 1002, signalCoverage: "complete" });
    watchdog.snoozeRun(wSnoozed.runId, 900_000); // snooze for 15 min

    // 3. Complete coverage run whose task finishes (Source-Resolved Fold)
    const wFold = wq.enqueueWakeup({ botId: "bot_complete", taskId: "t_fold", reason: "c_fold" });
    wq.markRunRunning(wFold.runId, { pid: 1003, signalCoverage: "complete" });
    seedTask(store, {
      task_id: "t_fold",
      status: "completed",
      assignee: "bot_complete",
      execution_run_id: wFold.runId,
    });

    // 4. Complete coverage run with unresolved task (hard timeout + retry)
    const wTimeout = wq.enqueueWakeup({ botId: "bot_complete", taskId: "t_stuck", reason: "c_stuck" });
    wq.markRunRunning(wTimeout.runId, { pid: 1004, signalCoverage: "complete" });
    seedTask(store, {
      task_id: "t_stuck",
      status: "in_progress",
      assignee: "bot_complete",
      execution_run_id: wTimeout.runId,
    });

    // Advance past hardSilenceMs (700s > 600s, still < 900s snooze)
    clock += 700_000;

    const cleaned = [];
    const report = await watchdog.sweep({
      cleanupProcess: async (run, meta) => {
        cleaned.push({ runId: run.run_id, reason: meta.reason });
      },
      maxRetryAttempts: 2,
      retryBackoffMs: 10_000,
    });

    // Partial run was observed ONLY, still running
    assert.equal(report.observedSilent.length, 1);
    assert.equal(report.observedSilent[0].runId, wPartial.runId);
    assert.equal(report.observedSilent[0].exceedsHard, true);
    assert.equal(wq.getRun(wPartial.runId).status, "running");

    // Snoozed run skipped
    assert.equal(report.snoozed.length, 1);
    assert.equal(report.snoozed[0].runId, wSnoozed.runId);
    assert.equal(wq.getRun(wSnoozed.runId).status, "running");

    // Source-Resolved Fold run folded to succeeded AND cleanupProcess called
    assert.equal(report.foldedSucceeded.length, 1);
    assert.equal(report.foldedSucceeded[0].runId, wFold.runId);
    assert.equal(wq.getRun(wFold.runId).status, "succeeded");

    // Unresolved complete run timed_out AND retry scheduled
    assert.equal(report.timedOut.length, 1);
    assert.equal(report.timedOut[0].runId, wTimeout.runId);
    assert.ok(report.timedOut[0].retryRunId);
    assert.equal(wq.getRun(wTimeout.runId).status, "timed_out");
    const retryRun = wq.getRun(report.timedOut[0].retryRunId);
    assert.equal(retryRun.status, "scheduled_retry");
    assert.equal(retryRun.attempt, 2);

    assert.deepEqual(
      cleaned.sort((a, b) => a.runId.localeCompare(b.runId)),
      [
        { runId: wFold.runId, reason: "source_resolved_fold" },
        { runId: wTimeout.runId, reason: "hard_silence_timeout" },
      ].sort((a, b) => a.runId.localeCompare(b.runId)),
    );

    // 5. Boot orphan reaper: pid 1001 alive, pid 1002 dead
    const reap = watchdog.reapOrphanRunsOnBoot({
      isPidAlive: (pid) => pid === 1001,
    });
    assert.deepEqual(reap.aliveRunIds, [wPartial.runId]);
    assert.deepEqual(reap.reapedRunIds, [wSnoozed.runId]);
    assert.equal(wq.getRun(wPartial.runId).status, "running");
    assert.equal(wq.getRun(wSnoozed.runId).status, "failed");
    assert.equal(wq.getRun(wSnoozed.runId).cancel_reason, "orphan_reaped_on_boot");
  } finally {
    store.close();
  }
});

// ============================================================================
// 5. Unified SQLite Routine Scheduler
// ============================================================================

test("RoutineScheduler enforces skip_if_active, coalesce_if_active, and always_enqueue via uq_open_routine_task and advances interval & fixed_time schedules", () => {
  const store = openV3Database(":memory:");
  let clock = Date.UTC(2026, 5, 1, 9, 0, 0); // 2026-06-01T09:00:00Z
  const wq = createWakeQueue({ store, now: () => clock });
  const scheduler = createRoutineScheduler({ store, wakeQueue: wq, now: () => clock });

  try {
    seedBot(store, { bot_id: "bot_r1", max_concurrent_runs: 1 });
    seedBot(store, { bot_id: "bot_r2", max_concurrent_runs: 1 });
    seedBot(store, { bot_id: "bot_r3", max_concurrent_runs: 2 });

    // fixed_time helper check
    const nextFixed = computeNextRunAtMs("fixed_time", "09:30", clock);
    assert.equal(nextFixed, Date.UTC(2026, 5, 1, 9, 30, 0));
    const nextFixedTomorrow = computeNextRunAtMs("fixed_time", "09:00", clock);
    assert.equal(nextFixedTomorrow, Date.UTC(2026, 5, 2, 9, 0, 0));

    // Upsert 3 routines with each concurrency policy
    scheduler.upsertRoutine({
      routineId: "rtn_skip",
      botId: "bot_r1",
      title: "Skip Routine",
      prompt: "Check health",
      scheduleKind: "interval",
      scheduleExpr: "60",
      concurrencyPolicy: "skip_if_active",
      nextRunAtMs: clock,
    });
    scheduler.upsertRoutine({
      routineId: "rtn_coalesce",
      botId: "bot_r2",
      title: "Coalesce Routine",
      prompt: "Sync inbox",
      scheduleKind: "interval",
      scheduleExpr: "60",
      concurrencyPolicy: "coalesce_if_active",
      nextRunAtMs: clock,
    });
    scheduler.upsertRoutine({
      routineId: "rtn_always",
      botId: "bot_r3",
      title: "Always Routine",
      prompt: "Daily digest",
      scheduleKind: "fixed_time",
      scheduleExpr: "09:00",
      concurrencyPolicy: "always_enqueue",
      nextRunAtMs: clock,
    });

    assert.equal(scheduler.listRoutines().length, 3);

    // Tick 1: all 3 enqueue cleanly
    const t1 = scheduler.tickDueRoutines();
    assert.equal(t1.dueCount, 3);
    for (const r of t1.results) {
      assert.equal(r.outcome, "enqueued");
      assert.ok(r.taskId);
      assert.equal(r.wakeResult.decision, "proceed");
    }

    // Verify fixed_time advanced by 24h to next day 09:00Z
    const alwaysRow = scheduler.listRoutines({ botId: "bot_r3" })[0];
    assert.equal(alwaysRow.next_run_at_ms, Date.UTC(2026, 5, 2, 9, 0, 0));

    // Tick 2: advance +60s -> rtn_skip and rtn_coalesce are due while their tasks are still 'planned'
    clock += 60_000;
    const t2 = scheduler.tickDueRoutines();
    assert.equal(t2.dueCount, 2);

    const skipRes = t2.results.find((r) => r.routineId === "rtn_skip");
    assert.equal(skipRes.outcome, "skipped");
    assert.equal(skipRes.reason, "active_task_exists");

    const coalRes = t2.results.find((r) => r.routineId === "rtn_coalesce");
    assert.equal(coalRes.outcome, "coalesced");
    assert.equal(coalRes.wakeResult.decision, "coalesce");
    assert.equal(coalRes.wakeResult.wakeup.coalesced_count, 1);

    // Tick 3: advance to next day 09:00Z -> rtn_always fires again even though first task is still open
    clock = Date.UTC(2026, 5, 2, 9, 0, 0);
    const t3 = scheduler.tickDueRoutines();
    const alwaysRes2 = t3.results.find((r) => r.routineId === "rtn_always");
    assert.equal(alwaysRes2.outcome, "enqueued");
    assert.notEqual(alwaysRes2.taskId, t1.results.find((r) => r.routineId === "rtn_always").taskId);

    // Complete rtn_skip's first task -> next tick should enqueue a fresh task cleanly
    const firstSkipTaskId = t1.results.find((r) => r.routineId === "rtn_skip").taskId;
    const firstSkipRunId = t1.results.find((r) => r.routineId === "rtn_skip").wakeResult.runId;
    store.db.prepare("UPDATE v3_tasks SET status = 'completed' WHERE task_id = ?").run(firstSkipTaskId);
    wq.releaseAndDrain(firstSkipRunId, { finalStatus: "succeeded" });

    clock += 60_000;
    const t4 = scheduler.tickDueRoutines();
    const skipResFresh = t4.results.find((r) => r.routineId === "rtn_skip");
    assert.equal(skipResFresh.outcome, "enqueued");
    assert.notEqual(skipResFresh.taskId, firstSkipTaskId);

    // Verify v3_routine_runs audit history recorded every outcome
    const skipHistory = scheduler.listRoutineRuns("rtn_skip");
    assert.ok(skipHistory.some((h) => h.outcome === "enqueued"));
    assert.ok(skipHistory.some((h) => h.outcome === "skipped"));
    const coalHistory = scheduler.listRoutineRuns("rtn_coalesce");
    assert.ok(coalHistory.some((h) => h.outcome === "coalesced"));
  } finally {
    store.close();
  }
});

test("Edge cases: none coverage & soft warning & recordOutput, self-cycle/upstream wake rejection, boot fold, and cron/webhook schedule computation", async () => {
  const store = openV3Database(":memory:");
  let clock = Date.UTC(2026, 5, 1, 10, 0, 0);
  const wq = createWakeQueue({ store, now: () => clock });
  const watchdog = createActiveRunWatchdog({
    store,
    softSilenceMs: 180_000,
    hardSilenceMs: 600_000,
    now: () => clock,
  });

  try {
    // Self-cycle rejected
    seedBot(store, { bot_id: "self_loop", reports_to: "self_loop" });
    assert.throws(
      () => assertReportingChainValid(store, "self_loop"),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_CYCLE",
    );

    // Enqueue rejects when upstream is paused_budget
    seedBot(store, { bot_id: "boss_paused", status: "paused_budget" });
    seedBot(store, { bot_id: "sub_bot", reports_to: "boss_paused", status: "ready" });
    assert.throws(
      () => wq.enqueueWakeup({ botId: "sub_bot", reason: "test" }),
      (err) => err instanceof W9Error && err.code === "REPORTING_CHAIN_UPSTREAM_INACTIVE",
    );

    // Watchdog: 'none' coverage never killed; 'complete' in soft window only warns; recordOutput resets clock
    seedBot(store, { bot_id: "bot_none", signal_coverage: SIGNAL_COVERAGE.NONE });
    seedBot(store, { bot_id: "bot_soft", signal_coverage: SIGNAL_COVERAGE.COMPLETE, max_concurrent_runs: 3 });

    const wNone = wq.enqueueWakeup({ botId: "bot_none", reason: "n1" });
    wq.markRunRunning(wNone.runId, { pid: 2001, signalCoverage: "none" });

    const wSoft = wq.enqueueWakeup({ botId: "bot_soft", reason: "s1" });
    wq.markRunRunning(wSoft.runId, { pid: 2002, signalCoverage: "complete" });

    const wActive = wq.enqueueWakeup({ botId: "bot_soft", reason: "s2" });
    wq.markRunRunning(wActive.runId, { pid: 2003, signalCoverage: "complete" });

    // Advance 300s (in soft warning window: 180s <= 300s < 600s) and refresh output on wActive
    clock += 300_000;
    watchdog.recordOutput(wActive.runId, clock - 10_000);

    const softReport = await watchdog.sweep();
    assert.equal(softReport.observedSilent.length, 1);
    assert.equal(softReport.observedSilent[0].runId, wNone.runId);
    assert.equal(softReport.softWarned.length, 1);
    assert.equal(softReport.softWarned[0].runId, wSoft.runId);
    assert.equal(softReport.timedOut.length, 0);
    assert.equal(wq.getRun(wNone.runId).status, "running");
    assert.equal(wq.getRun(wSoft.runId).status, "running");
    assert.equal(wq.getRun(wActive.runId).status, "running");

    // Boot reaper folds dead PID whose task is already cancelled with matching execution_run_id
    const wBootFold = wq.enqueueWakeup({ botId: "bot_soft", taskId: "t_cancelled", reason: "bf" });
    wq.markRunRunning(wBootFold.runId, { pid: 2004, signalCoverage: "complete" });
    seedTask(store, {
      task_id: "t_cancelled",
      status: "cancelled",
      assignee: "bot_soft",
      execution_run_id: wBootFold.runId,
    });

    const bootRes = watchdog.reapOrphanRunsOnBoot({ isPidAlive: (pid) => pid !== 2004 });
    assert.deepEqual(bootRes.foldedRunIds, [wBootFold.runId]);
    assert.equal(wq.getRun(wBootFold.runId).status, "succeeded");

    // Cron, webhook, and fixed_time+offset schedule computations
    assert.equal(computeNextRunAtMs("webhook", "", clock), null);
    assert.equal(
      computeNextRunAtMs("cron", "15 10 * * *", Date.UTC(2026, 5, 1, 10, 0, 0)),
      Date.UTC(2026, 5, 1, 10, 15, 0),
    );
    assert.equal(
      computeNextRunAtMs("fixed_time", "19:00+08:00", Date.UTC(2026, 5, 1, 10, 0, 0)),
      Date.UTC(2026, 5, 1, 11, 0, 0),
    );
  } finally {
    store.close();
  }
});

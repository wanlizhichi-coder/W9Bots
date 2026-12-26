import test from "node:test";
import assert from "node:assert/strict";
import { openV3Database } from "./db.mjs";
import { canonicalJson, sha256Hex, W9Error, CHECKPOINT_CHANNELS, APPROVAL_STATUS } from "./contracts.mjs";
import {
  createLineageTracker,
  createApprovalManager,
  createRunCheckpointer,
  GraphInterruptSignal,
  isGraphInterruptSignal,
  MAX_LINEAGE_DEPTH,
  MAX_AUDIENCE_SESSIONS,
  DEFAULT_HANDOFF_TTL_MS,
} from "./approvalsAndLineage.mjs";

function setup(opts = {}) {
  const store = openV3Database(":memory:");
  let t = 1_800_000_000_000;
  const clock = {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    set: (v) => {
      t = v;
    },
    get: () => t,
  };
  const lineage = createLineageTracker({ store, now: clock.now, ...(opts.lineage || {}) });
  const approvals = createApprovalManager({
    store,
    lineageTracker: lineage,
    now: clock.now,
    ...(opts.approvals || {}),
  });
  const cp = createRunCheckpointer({ store, now: clock.now });
  return { store, clock, lineage, approvals, cp, close: () => store.close() };
}

function assertW9(fn, code, status) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof W9Error, `expected W9Error, got ${err?.name}: ${err?.message}`);
    assert.equal(err.code, code);
    if (status !== undefined) assert.equal(err.status, status);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 1. Execution lineage
// ---------------------------------------------------------------------------

test("lineage: records tree, derives depth, inherits parent session, enforces max depth 16", () => {
  assert.equal(MAX_LINEAGE_DEPTH, 16);
  const s = setup();
  try {
    const root = s.lineage.recordLineage({
      runId: "run-root",
      instanceId: "inst-1",
      botId: "bot:root",
      sessionKey: "sess:root",
      toolPolicy: { allow: ["read"] },
    });
    assert.equal(root.depth, 0);
    assert.equal(root.relation, "root");
    assert.equal(root.parentSessionKey, null);
    assert.deepEqual(root.toolPolicy, { allow: ["read"] });
    assert.equal(root.createdAtMs, s.clock.get());

    const child = s.lineage.recordLineage({
      runId: "run-child",
      instanceId: "inst-1",
      botId: "bot:child",
      sessionKey: "sess:child",
      parentRunId: "run-root",
      claimId: "claim-1",
      lifecycleGeneration: 2,
    });
    assert.equal(child.depth, 1);
    assert.equal(child.relation, "child");
    assert.equal(child.parentSessionKey, "sess:root", "parent session inherited from parent run");
    assert.equal(child.claimId, "claim-1");
    assert.equal(child.lifecycleGeneration, 2);

    const explicit = s.lineage.recordLineage({
      runId: "run-child-2",
      instanceId: "inst-1",
      botId: "bot:child",
      sessionKey: "sess:child-2",
      parentRunId: "run-root",
      parentSessionKey: "sess:custom-parent",
      relation: "handoff",
    });
    assert.equal(explicit.parentSessionKey, "sess:custom-parent");
    assert.equal(explicit.relation, "handoff");
    assert.equal(explicit.depth, 1);

    assert.equal(s.lineage.getLineage("run-child").depth, 1);
    assert.equal(s.lineage.getLineage("nope"), null);

    // Duplicate run id rejected
    assertW9(
      () =>
        s.lineage.recordLineage({
          runId: "run-root",
          instanceId: "inst-1",
          botId: "bot:root",
          sessionKey: "sess:root",
        }),
      "LINEAGE_ALREADY_EXISTS",
      409,
    );

    // Unknown parent rejected
    assertW9(
      () =>
        s.lineage.recordLineage({
          runId: "run-orphan",
          instanceId: "inst-1",
          botId: "bot:child",
          sessionKey: "sess:orphan",
          parentRunId: "run-missing",
        }),
      "LINEAGE_PARENT_NOT_FOUND",
      404,
    );

    // Invalid args
    assertW9(() => s.lineage.recordLineage({ runId: "", instanceId: "i", botId: "b", sessionKey: "s" }), "INVALID_ARGUMENT", 400);
    assertW9(
      () => s.lineage.recordLineage({ runId: "r", instanceId: "i", botId: "b", sessionKey: "s", lifecycleGeneration: 0 }),
      "INVALID_ARGUMENT",
      400,
    );

    // Max depth: 0..16 allowed, 17 rejected
    let prev = "run-root";
    for (let d = 1; d <= MAX_LINEAGE_DEPTH; d++) {
      const rec = s.lineage.recordLineage({
        runId: `run-d${d}`,
        instanceId: "inst-1",
        botId: "bot:chain",
        sessionKey: `sess:d${d}`,
        parentRunId: prev,
      });
      assert.equal(rec.depth, d);
      prev = rec.runId;
    }
    assertW9(
      () =>
        s.lineage.recordLineage({
          runId: "run-d17",
          instanceId: "inst-1",
          botId: "bot:chain",
          sessionKey: "sess:d17",
          parentRunId: prev,
        }),
      "LINEAGE_DEPTH_EXCEEDED",
      400,
    );
    assert.equal(s.lineage.getLineage("run-d17"), null);
  } finally {
    s.close();
  }
});

test("lineage: resolveAudienceSessions walks ancestors, dedupes, stops on cycles and caps at 64", () => {
  assert.equal(MAX_AUDIENCE_SESSIONS, 64);
  const s = setup();
  try {
    // Unknown session resolves to itself only
    assert.deepEqual(s.lineage.resolveAudienceSessions("sess:unknown"), ["sess:unknown"]);

    // root -> child -> grandchild
    s.lineage.recordLineage({ runId: "r0", instanceId: "i", botId: "b0", sessionKey: "sess:root" });
    s.lineage.recordLineage({ runId: "r1", instanceId: "i", botId: "b1", sessionKey: "sess:child", parentRunId: "r0" });
    s.lineage.recordLineage({ runId: "r2", instanceId: "i", botId: "b2", sessionKey: "sess:grand", parentRunId: "r1" });
    // Duplicate session in tree (another run for the same child session)
    s.lineage.recordLineage({ runId: "r3", instanceId: "i", botId: "b3", sessionKey: "sess:grand", parentRunId: "r1" });

    assert.deepEqual(s.lineage.resolveAudienceSessions("sess:grand"), [
      "sess:grand",
      "sess:child",
      "sess:root",
    ]);
    assert.deepEqual(s.lineage.resolveAudienceSessions("sess:grand", { maxDepth: 2 }), [
      "sess:grand",
      "sess:child",
    ]);
    assert.deepEqual(s.lineage.resolveAudienceSessions("sess:root"), ["sess:root"]);

    // Cycle: make sess:root's parent point back to sess:grand
    s.store.db
      .prepare("UPDATE execution_lineage SET parent_session_key = 'sess:grand' WHERE run_id = 'r0'")
      .run();
    const cyc = s.lineage.resolveAudienceSessions("sess:grand");
    assert.deepEqual(cyc, ["sess:grand", "sess:child", "sess:root"]);
    assert.equal(new Set(cyc).size, cyc.length);

    // Self-parent cycle terminates
    s.store.db
      .prepare("UPDATE execution_lineage SET parent_session_key = 'sess:root' WHERE run_id = 'r0'")
      .run();
    assert.deepEqual(s.lineage.resolveAudienceSessions("sess:root"), ["sess:root"]);

    // Long chain of 70 sessions (deep legacy rows inserted directly, beyond recordLineage's
    // depth-16 guard) -> audience walk itself is capped at 64.
    const ins = s.store.db.prepare(
      `INSERT INTO execution_lineage
        (run_id, instance_id, bot_id, session_key, claim_id, lifecycle_generation,
         parent_run_id, parent_session_key, relation, depth, tool_policy_json, created_at_ms)
       VALUES (?, 'i', 'b', ?, NULL, 1, ?, ?, 'child', ?, '{}', ?)`,
    );
    for (let i = 0; i < 70; i++) {
      ins.run(
        `chain-${i}`,
        `sess:c${i}`,
        i === 0 ? null : `chain-${i - 1}`,
        i === 0 ? null : `sess:c${i - 1}`,
        i,
        s.clock.get() + i,
      );
    }
    const audience = s.lineage.resolveAudienceSessions("sess:c69");
    assert.equal(audience.length, 64);
    assert.equal(audience[0], "sess:c69");
    assert.equal(audience[63], "sess:c6");
    assert.equal(new Set(audience).size, 64);

    // Asking for more than the hard cap still caps at 64
    assert.equal(s.lineage.resolveAudienceSessions("sess:c69", { maxDepth: 500 }).length, 64);

    assertW9(() => s.lineage.resolveAudienceSessions(""), "INVALID_ARGUMENT", 400);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// 2. One-time handoff tokens
// ---------------------------------------------------------------------------

test("handoff: issues 60s TTL token, redeems once atomically, rejects replay / expiry / mismatch", () => {
  assert.equal(DEFAULT_HANDOFF_TTL_MS, 60_000);
  const s = setup();
  try {
    const t0 = s.clock.get();
    const h = s.lineage.createHandoff({
      runId: "run-1",
      botId: "bot:a",
      sessionKey: "sess:a",
      instanceId: "inst-1",
      claimId: "claim-9",
      lifecycleGeneration: 3,
      spawnContext: { reason: "fanout" },
    });
    assert.match(h.handoffToken, /^ho_[0-9a-f]{48}$/);
    assert.equal(h.expiresAtMs, t0 + 60_000);
    assert.equal(h.consumedAtMs, null);
    assert.deepEqual(h.spawnContext, { reason: "fanout" });

    const expect = {
      expectedBotId: "bot:a",
      expectedSessionKey: "sess:a",
      expectedInstanceId: "inst-1",
      expectedGeneration: 3,
    };

    // Mismatches fail closed and do NOT consume the token
    for (const [field, bad] of [
      ["botId", { ...expect, expectedBotId: "bot:b" }],
      ["sessionKey", { ...expect, expectedSessionKey: "sess:b" }],
      ["instanceId", { ...expect, expectedInstanceId: "inst-2" }],
      ["generation", { ...expect, expectedGeneration: 2 }],
      ["generation", { ...expect, expectedGeneration: undefined }],
    ]) {
      const r = s.lineage.redeemHandoff(h.handoffToken, bad);
      assert.equal(r.ok, false);
      assert.equal(r.code, "HANDOFF_MISMATCH");
      assert.ok(r.fields.includes(field), `expected mismatch on ${field}`);
      assert.equal(r.handoff, null);
    }

    // Still redeemable just before expiry
    s.clock.set(t0 + 59_999);
    const ok = s.lineage.redeemHandoff(h.handoffToken, expect);
    assert.equal(ok.ok, true);
    assert.equal(ok.code, "HANDOFF_REDEEMED");
    assert.equal(ok.handoff.consumedAtMs, t0 + 59_999);
    assert.equal(ok.handoff.botId, "bot:a");

    // One-time: second redemption MUST fail
    const replay = s.lineage.redeemHandoff(h.handoffToken, expect);
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "HANDOFF_ALREADY_CONSUMED");

    // Unknown token
    const missing = s.lineage.redeemHandoff("ho_does_not_exist", expect);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "HANDOFF_NOT_FOUND");

    // Expiry boundary: valid at expiresAt - 1, expired at expiresAt
    const h2 = s.lineage.createHandoff({
      runId: "run-2",
      botId: "bot:a",
      sessionKey: "sess:a",
      instanceId: "inst-1",
    });
    s.clock.set(h2.expiresAtMs - 1);
    assert.equal(
      s.lineage.redeemHandoff(h2.handoffToken, { ...expect, expectedGeneration: 1 }).ok,
      true,
    );

    const h3 = s.lineage.createHandoff({
      runId: "run-3",
      botId: "bot:a",
      sessionKey: "sess:a",
      instanceId: "inst-1",
    });
    s.clock.set(h3.expiresAtMs);
    const exp = s.lineage.redeemHandoff(h3.handoffToken, { ...expect, expectedGeneration: 1 });
    assert.equal(exp.ok, false);
    assert.equal(exp.code, "HANDOFF_EXPIRED");

    // Custom TTL
    const custom = createLineageTracker({ store: s.store, handoffTtlMs: 5_000, now: s.clock.now });
    const h4 = custom.createHandoff({
      runId: "run-4",
      botId: "bot:a",
      sessionKey: "sess:a",
      instanceId: "inst-1",
    });
    assert.equal(h4.expiresAtMs - s.clock.get(), 5_000);

    // Argument validation
    assertW9(() => s.lineage.redeemHandoff(""), "INVALID_ARGUMENT", 400);
    assertW9(() => s.lineage.createHandoff({ runId: "", botId: "b", sessionKey: "s", instanceId: "i" }), "INVALID_ARGUMENT", 400);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 5-state CAS approvals + audience escalation
// ---------------------------------------------------------------------------

test("approvals: canonical requestBinding is key-order independent, audience escalates, pending cap enforced", () => {
  const s = setup({ approvals: { maxPendingPerBot: 2 } });
  try {
    s.lineage.recordLineage({ runId: "r0", instanceId: "i", botId: "bot:root", sessionKey: "sess:root" });
    s.lineage.recordLineage({ runId: "r1", instanceId: "i", botId: "bot:child", sessionKey: "sess:child", parentRunId: "r0" });

    const payloadA = { command: "rm -rf /tmp/x", nested: { b: 2, a: [1, { z: true, y: null }] } };
    const payloadB = { nested: { a: [1, { y: null, z: true }], b: 2 }, command: "rm -rf /tmp/x" };
    const expectedBinding = sha256Hex(canonicalJson(payloadA));

    const a1 = s.approvals.createApproval({
      kind: "shell.exec",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      runId: "r1",
      taskId: "task-1",
      actionPayload: payloadA,
      presentation: { title: "Run shell command", detail: "rm -rf /tmp/x" },
      runtimeEpoch: 4,
    });
    assert.equal(a1.status, APPROVAL_STATUS.PENDING);
    assert.equal(a1.revision, 1);
    assert.equal(a1.requestBinding, expectedBinding);
    assert.deepEqual(a1.audienceSessions, ["sess:child", "sess:root"]);
    assert.deepEqual(a1.allowedDecisions, ["allow-once", "deny"]);
    assert.deepEqual(a1.actionPayload, payloadA);
    assert.deepEqual(a1.presentation, { title: "Run shell command", detail: "rm -rf /tmp/x" });
    assert.equal(a1.runtimeEpoch, 4);
    assert.equal(a1.expiresAtMs, s.clock.get() + 600_000);
    assert.equal(a1.resolvedBy, null);
    assert.equal(a1.consumedAtMs, null);

    // Different key order => identical requestBinding
    const a2 = s.approvals.createApproval({
      kind: "shell.exec",
      botKey: "bot:other",
      sourceSessionKey: "sess:orphan",
      actionPayload: payloadB,
      presentation: { title: "same payload, reordered keys" },
    });
    assert.equal(a2.requestBinding, expectedBinding);
    assert.deepEqual(a2.audienceSessions, ["sess:orphan"], "source session always included");

    // Tampered payload => different binding
    const a3payload = { command: "rm -rf /tmp/y", nested: payloadA.nested };
    assert.notEqual(sha256Hex(canonicalJson(a3payload)), expectedBinding);

    // Pending cap for bot:child (limit 2): third pending for the same bot is rejected
    s.approvals.createApproval({
      kind: "shell.exec",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      actionPayload: { n: 2 },
      presentation: { title: "second" },
    });
    assertW9(
      () =>
        s.approvals.createApproval({
          kind: "shell.exec",
          botKey: "bot:child",
          sourceSessionKey: "sess:child",
          actionPayload: { n: 3 },
          presentation: { title: "third" },
        }),
      "APPROVAL_LIMIT_EXCEEDED",
      429,
    );
    // Other bots unaffected
    const otherBot = s.approvals.createApproval({
      kind: "shell.exec",
      botKey: "bot:gamma",
      sourceSessionKey: "sess:gamma",
      actionPayload: { n: 1 },
      presentation: { title: "ok" },
    });
    assert.equal(otherBot.status, "pending");

    // After expiry sweep the cap frees up
    s.clock.advance(600_001);
    const afterExpiry = s.approvals.createApproval({
      kind: "shell.exec",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      actionPayload: { n: 4 },
      presentation: { title: "after expiry" },
    });
    assert.equal(afterExpiry.status, "pending");
    assert.equal(s.approvals.getApproval(a1.approvalId).status, "expired");
    assert.equal(s.approvals.getApproval(a2.approvalId).status, "expired");

    // Validation
    assertW9(
      () =>
        s.approvals.createApproval({
          kind: "x",
          botKey: "b",
          sourceSessionKey: "s",
          allowedDecisions: [],
          presentation: {},
          actionPayload: {},
        }),
      "INVALID_ARGUMENT",
      400,
    );
    assertW9(
      () =>
        s.approvals.createApproval({
          kind: "x",
          botKey: "b",
          sourceSessionKey: "s",
          allowedDecisions: ["allow-once", "bogus"],
          presentation: {},
          actionPayload: {},
        }),
      "INVALID_ARGUMENT",
      400,
    );
    assertW9(
      () =>
        s.approvals.createApproval({
          kind: "x",
          botKey: "b",
          sourceSessionKey: "s",
          allowedDecisions: ["allow-once"],
          ttlMs: 0,
          presentation: {},
          actionPayload: {},
        }),
      "INVALID_ARGUMENT",
      400,
    );
  } finally {
    s.close();
  }
});

test("approvals: 5-state transitions, CAS revision, idempotency and expiry auto-convergence", () => {
  const s = setup();
  try {
    const mk = (extra = {}) =>
      s.approvals.createApproval({
        kind: "tool.call",
        botKey: "bot:alpha",
        sourceSessionKey: "sess:alpha",
        actionPayload: { tool: "write_file", path: "a.txt" },
        presentation: { title: "Write file" },
        ...extra,
      });

    // pending -> allowed (allow-once)
    const a1 = mk();
    const binding = a1.requestBinding;
    const r1 = s.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
      expectedRequestBinding: binding,
      expectedRuntimeEpoch: 1,
    });
    assert.equal(r1.outcome, "resolved");
    assert.equal(r1.approval.status, "allowed");
    assert.equal(r1.approval.decision, "allow-once");
    assert.equal(r1.approval.resolvedBy, "user:alice");
    assert.equal(r1.approval.resolvedRole, "operator-ui");
    assert.equal(r1.approval.revision, 2);
    assert.equal(r1.approval.resolvedAtMs, s.clock.get());
    assert.equal(r1.approval.consumedAtMs, null);

    // Idempotent repeat: already_resolved, revision unchanged
    const r1again = s.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "deny",
      resolvedBy: "user:bob",
      resolvedRole: "operator-ui",
    });
    assert.equal(r1again.outcome, "already_resolved");
    assert.equal(r1again.approval.status, "allowed");
    assert.equal(r1again.approval.decision, "allow-once");
    assert.equal(r1again.approval.revision, 2);
    assert.equal(r1again.approval.resolvedBy, "user:alice");

    // pending -> denied
    const a2 = mk();
    const r2 = s.approvals.decideApproval({
      approvalId: a2.approvalId,
      decision: "deny",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
      terminalReason: "too risky",
    });
    assert.equal(r2.outcome, "resolved");
    assert.equal(r2.approval.status, "denied");
    assert.equal(r2.approval.decision, "deny");
    assert.equal(r2.approval.terminalReason, "too risky");
    assert.equal(r2.approval.revision, 2);

    // conflict: decision not in allowedDecisions
    const a3 = mk({ allowedDecisions: ["allow-once", "deny"] });
    const c1 = s.approvals.decideApproval({
      approvalId: a3.approvalId,
      decision: "allow-always",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(c1.outcome, "conflict");
    assert.equal(c1.reason, "decision_not_allowed");
    assert.equal(c1.approval.status, "pending");
    assert.equal(c1.approval.revision, 1);

    // conflict: request binding mismatch (tampered params)
    const c2 = s.approvals.decideApproval({
      approvalId: a3.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
      expectedRequestBinding: "0".repeat(64),
    });
    assert.equal(c2.outcome, "conflict");
    assert.equal(c2.reason, "request_binding_mismatch");
    assert.equal(c2.approval.status, "pending");

    // conflict: runtime epoch mismatch (stale actor)
    const c3 = s.approvals.decideApproval({
      approvalId: a3.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
      expectedRuntimeEpoch: 9,
    });
    assert.equal(c3.outcome, "conflict");
    assert.equal(c3.reason, "runtime_epoch_mismatch");
    assert.equal(c3.approval.status, "pending");

    // Still pending and decidable with allow-always when permitted
    const a4 = mk({ allowedDecisions: ["allow-always", "deny"], runtimeEpoch: 7 });
    const r4 = s.approvals.decideApproval({
      approvalId: a4.approvalId,
      decision: "allow-always",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
      expectedRuntimeEpoch: 7,
    });
    assert.equal(r4.outcome, "resolved");
    assert.equal(r4.approval.status, "allowed");
    assert.equal(r4.approval.decision, "allow-always");

    // Expiry boundary: valid at now === expires_at_ms
    const a5 = mk({ ttlMs: 1_000 });
    s.clock.set(a5.expiresAtMs);
    const r5 = s.approvals.decideApproval({
      approvalId: a5.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(r5.outcome, "resolved");

    // Expiry auto-convergence: now > expires_at_ms => expired on decide
    const a6 = mk({ ttlMs: 1_000 });
    s.clock.set(a6.expiresAtMs + 1);
    const r6 = s.approvals.decideApproval({
      approvalId: a6.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(r6.outcome, "expired");
    assert.equal(r6.approval.status, "expired");
    assert.equal(r6.approval.terminalReason, "ttl_expired");
    assert.equal(r6.approval.revision, 2);
    assert.equal(r6.approval.decision, null);
    // Re-deciding an expired approval is idempotent and stays expired
    const r6again = s.approvals.decideApproval({
      approvalId: a6.approvalId,
      decision: "deny",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(r6again.outcome, "expired");
    assert.equal(r6again.approval.revision, 2);

    // expireStaleApprovals sweeps remaining stale pending rows
    const a7 = mk({ ttlMs: 500 });
    const a8 = mk({ ttlMs: 500 });
    s.clock.advance(501);
    const expired = s.approvals.expireStaleApprovals();
    const expiredIds = expired.map((x) => x.approvalId).sort();
    assert.deepEqual(expiredIds, [a7.approvalId, a8.approvalId].sort());
    assert.ok(expired.every((x) => x.status === "expired" && x.terminalReason === "ttl_expired"));
    assert.equal(s.approvals.expireStaleApprovals().length, 0);

    // cancel pending
    const a9 = mk();
    const c9 = s.approvals.cancelApproval(a9.approvalId, { reason: "user withdrew request" });
    assert.equal(c9.outcome, "cancelled");
    assert.equal(c9.approval.status, "cancelled");
    assert.equal(c9.approval.terminalReason, "user withdrew request");
    assert.equal(c9.approval.revision, 2);
    const c9again = s.approvals.cancelApproval(a9.approvalId, { reason: "again" });
    assert.equal(c9again.outcome, "already_resolved");
    assert.equal(c9again.approval.status, "cancelled");
    assert.equal(c9again.approval.revision, 2);

    // cancel on a stale pending approval converges to expired
    const a10 = mk({ ttlMs: 100 });
    s.clock.advance(200);
    const c10 = s.approvals.cancelApproval(a10.approvalId, { reason: "late cancel" });
    assert.equal(c10.outcome, "expired");
    assert.equal(c10.approval.status, "expired");

    // cancel on resolved approval
    const c1again = s.approvals.cancelApproval(a1.approvalId, { reason: "nope" });
    assert.equal(c1again.outcome, "already_resolved");
    assert.equal(c1again.approval.status, "allowed");

    // Unknown approval / invalid inputs
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: "apr_missing",
          decision: "allow-once",
          resolvedBy: "u",
          resolvedRole: "operator-ui",
        }),
      "APPROVAL_NOT_FOUND",
      404,
    );
    assertW9(() => s.approvals.cancelApproval("apr_missing"), "APPROVAL_NOT_FOUND", 404);
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a3.approvalId,
          decision: "maybe",
          resolvedBy: "u",
          resolvedRole: "operator-ui",
        }),
      "INVALID_DECISION",
      400,
    );
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a3.approvalId,
          decision: "allow-once",
          resolvedBy: "",
          resolvedRole: "operator-ui",
        }),
      "INVALID_ARGUMENT",
      400,
    );

    // listPendingForSession only returns live pending approvals
    const pendingAlpha = s.approvals.listPendingForSession("sess:alpha");
    assert.ok(pendingAlpha.every((x) => x.status === "pending"));
    assert.ok(!pendingAlpha.some((x) => x.approvalId === a6.approvalId));
  } finally {
    s.close();
  }
});

test("approvals: forbids env-worker role and self-approval by the requesting bot", () => {
  const s = setup();
  try {
    const a = s.approvals.createApproval({
      kind: "tool.call",
      botKey: "bot:alpha",
      sourceSessionKey: "sess:alpha",
      actionPayload: { tool: "shell" },
      presentation: { title: "Run shell" },
    });

    // env-worker principal cannot decide
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "worker-1",
          resolvedRole: "env-worker",
        }),
      "FORBIDDEN_APPROVER",
      403,
    );
    // Case-insensitive role guard
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "worker-1",
          resolvedRole: " ENV-WORKER ",
        }),
      "FORBIDDEN_APPROVER",
      403,
    );
    // The bot that owns the request cannot approve itself
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "bot:alpha",
          resolvedRole: "operator-ui",
        }),
      "FORBIDDEN_APPROVER",
      403,
    );

    // Approval untouched by all rejected attempts
    const still = s.approvals.getApproval(a.approvalId);
    assert.equal(still.status, "pending");
    assert.equal(still.revision, 1);
    assert.equal(still.resolvedBy, null);

    // Missing approver identity
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "user:alice",
          resolvedRole: "",
        }),
      "INVALID_ARGUMENT",
      400,
    );

    // Legitimate operator can still decide
    const ok = s.approvals.decideApproval({
      approvalId: a.approvalId,
      decision: "deny",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(ok.outcome, "resolved");

    // Forbidden principals stay forbidden even after resolution
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "bot:alpha",
          resolvedRole: "operator-ui",
        }),
      "FORBIDDEN_APPROVER",
      403,
    );
    assertW9(
      () =>
        s.approvals.decideApproval({
          approvalId: a.approvalId,
          decision: "allow-once",
          resolvedBy: "worker-1",
          resolvedRole: "env-worker",
        }),
      "FORBIDDEN_APPROVER",
      403,
    );
  } finally {
    s.close();
  }
});

test("approvals: allow-once CAS consume is single-use, binding-checked and rejects replay", () => {
  const s = setup();
  try {
    const mk = (extra = {}) =>
      s.approvals.createApproval({
        kind: "tool.call",
        botKey: "bot:alpha",
        sourceSessionKey: "sess:alpha",
        actionPayload: { tool: "exec", cmd: "ls" },
        presentation: { title: "Exec" },
        ...extra,
      });

    const a1 = mk();
    // Pending approval cannot be consumed
    const c0 = s.approvals.consumeAllowOnce(a1.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a1.requestBinding,
    });
    assert.equal(c0.outcome, "not_allowed");
    assert.equal(c0.approval.consumedAtMs, null);

    s.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });

    // Wrong binding is a conflict and does not consume
    const cBad = s.approvals.consumeAllowOnce(a1.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: "f".repeat(64),
    });
    assert.equal(cBad.outcome, "conflict");
    assert.equal(cBad.reason, "request_binding_mismatch");
    assert.equal(cBad.approval.consumedAtMs, null);
    assert.equal(cBad.approval.revision, 2);

    // First valid consumption succeeds
    const c1 = s.approvals.consumeAllowOnce(a1.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a1.requestBinding,
    });
    assert.equal(c1.outcome, "consumed");
    assert.equal(c1.approval.consumedAtMs, s.clock.get());
    assert.equal(c1.approval.consumedBy, "worker-1");
    assert.equal(c1.approval.revision, 3);

    // Replay of the same allow-once approval MUST fail
    const c2 = s.approvals.consumeAllowOnce(a1.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a1.requestBinding,
    });
    assert.equal(c2.outcome, "already_consumed");
    assert.equal(c2.approval.consumedBy, "worker-1");
    assert.equal(c2.approval.revision, 3);

    // allow-always is not consumable as allow-once
    const a2 = mk({ allowedDecisions: ["allow-always", "deny"] });
    s.approvals.decideApproval({
      approvalId: a2.approvalId,
      decision: "allow-always",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    const c3 = s.approvals.consumeAllowOnce(a2.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a2.requestBinding,
    });
    assert.equal(c3.outcome, "not_allow_once");

    // denied is not consumable
    const a3 = mk();
    s.approvals.decideApproval({
      approvalId: a3.approvalId,
      decision: "deny",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    const c4 = s.approvals.consumeAllowOnce(a3.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a3.requestBinding,
    });
    assert.equal(c4.outcome, "not_allowed");

    // Validation
    assertW9(
      () => s.approvals.consumeAllowOnce(a1.approvalId, { consumedBy: "worker-1" }),
      "INVALID_ARGUMENT",
      400,
    );
    assertW9(
      () =>
        s.approvals.consumeAllowOnce(a1.approvalId, {
          consumedBy: "",
          expectedRequestBinding: a1.requestBinding,
        }),
      "INVALID_ARGUMENT",
      400,
    );
    assertW9(
      () =>
        s.approvals.consumeAllowOnce("apr_missing", {
          consumedBy: "worker-1",
          expectedRequestBinding: "x",
        }),
      "APPROVAL_NOT_FOUND",
      404,
    );
  } finally {
    s.close();
  }
});

test("approvals: subscribe replays pending cards first, then pushes revision-ordered increments with audience fan-out", () => {
  const s = setup();
  try {
    s.lineage.recordLineage({ runId: "r0", instanceId: "i", botId: "bot:root", sessionKey: "sess:root" });
    s.lineage.recordLineage({ runId: "r1", instanceId: "i", botId: "bot:child", sessionKey: "sess:child", parentRunId: "r0" });

    const a1 = s.approvals.createApproval({
      kind: "tool.call",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      runId: "r1",
      actionPayload: { tool: "deploy", env: "prod" },
      presentation: { title: "Deploy to prod" },
    });

    // Subscribe from the parent/control session: replay arrives synchronously
    const rootEvents = [];
    const unsubRoot = s.approvals.subscribeApprovals("sess:root", (e) => rootEvents.push(e));
    assert.equal(rootEvents.length, 1);
    const replay = rootEvents[0];
    assert.equal(replay.type, "session.approval");
    assert.equal(replay.action, "replay");
    assert.equal(replay.sessionKey, "sess:root");
    assert.equal(replay.approvalId, a1.approvalId);
    assert.equal(replay.revision, 1);
    assert.equal(replay.approval.status, "pending");
    assert.equal(replay.card.type, "session.approval.card");
    assert.equal(replay.card.approvalId, a1.approvalId);
    assert.equal(replay.card.status, "pending");
    assert.deepEqual(replay.card.presentation, { title: "Deploy to prod" });
    assert.deepEqual(replay.card.actionPayload, { tool: "deploy", env: "prod" });
    assert.equal(replay.card.requestBinding, a1.requestBinding);
    assert.deepEqual(replay.card.allowedDecisions, ["allow-once", "deny"]);
    assert.deepEqual(replay.card.audienceSessions, ["sess:child", "sess:root"]);

    // Source session also gets the replay
    const childEvents = [];
    const unsubChild = s.approvals.subscribeApprovals("sess:child", (e) => childEvents.push(e));
    assert.equal(childEvents.length, 1);
    assert.equal(childEvents[0].action, "replay");

    // Unrelated session gets nothing
    const otherEvents = [];
    const unsubOther = s.approvals.subscribeApprovals("sess:other", (e) => otherEvents.push(e));
    assert.equal(otherEvents.length, 0);

    // Resolve => incremental event with bumped revision on all audience subscribers
    const dec = s.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "allow-once",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(dec.outcome, "resolved");
    assert.equal(rootEvents.length, 2);
    assert.equal(rootEvents[1].action, "resolved");
    assert.equal(rootEvents[1].revision, 2);
    assert.equal(rootEvents[1].approval.status, "allowed");
    assert.equal(rootEvents[1].card.status, "allowed");
    assert.equal(rootEvents[1].card.decision, "allow-once");
    assert.equal(rootEvents[1].card.resolvedBy, "user:alice");
    assert.equal(childEvents.length, 2);
    assert.equal(childEvents[1].revision, 2);
    assert.equal(otherEvents.length, 0);

    // Repeat decide is idempotent => no duplicate push
    s.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "deny",
      resolvedBy: "user:bob",
      resolvedRole: "operator-ui",
    });
    assert.equal(rootEvents.length, 2);

    // Consume => revision 3
    s.approvals.consumeAllowOnce(a1.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: a1.requestBinding,
    });
    assert.equal(rootEvents.length, 3);
    assert.equal(rootEvents[2].action, "consumed");
    assert.equal(rootEvents[2].revision, 3);
    assert.equal(rootEvents[2].approval.consumedBy, "worker-1");

    // New approval created after subscription => live "created" event
    const a2 = s.approvals.createApproval({
      kind: "tool.call",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      actionPayload: { tool: "write" },
      presentation: { title: "Write" },
    });
    assert.equal(rootEvents.length, 4);
    assert.equal(rootEvents[3].action, "created");
    assert.equal(rootEvents[3].approvalId, a2.approvalId);
    assert.equal(rootEvents[3].revision, 1);
    assert.equal(rootEvents[3].card.status, "pending");
    assert.equal(otherEvents.length, 0);

    // Cancel => cancelled event revision 2
    s.approvals.cancelApproval(a2.approvalId, { reason: "withdrawn" });
    assert.equal(rootEvents.length, 5);
    assert.equal(rootEvents[4].action, "cancelled");
    assert.equal(rootEvents[4].revision, 2);
    assert.equal(rootEvents[4].approval.terminalReason, "withdrawn");

    // Revisions per approval are strictly increasing
    const a1Revs = rootEvents.filter((e) => e.approvalId === a1.approvalId).map((e) => e.revision);
    assert.deepEqual(a1Revs, [1, 2, 3]);

    // Unsubscribe stops delivery
    unsubRoot();
    const a3 = s.approvals.createApproval({
      kind: "tool.call",
      botKey: "bot:child",
      sourceSessionKey: "sess:child",
      actionPayload: { tool: "noop" },
      presentation: { title: "Noop" },
    });
    assert.equal(rootEvents.length, 5);
    assert.equal(childEvents.length, 6);
    assert.equal(childEvents[5].approvalId, a3.approvalId);

    // A throwing listener must not break state transitions or other subscribers
    const boom = [];
    const unsubBoom = s.approvals.subscribeApprovals("sess:child", () => {
      throw new Error("listener exploded");
    });
    const okEvents = [];
    const unsubOk = s.approvals.subscribeApprovals("sess:child", (e) => okEvents.push(e));
    const dec3 = s.approvals.decideApproval({
      approvalId: a3.approvalId,
      decision: "deny",
      resolvedBy: "user:alice",
      resolvedRole: "operator-ui",
    });
    assert.equal(dec3.outcome, "resolved");
    assert.ok(boom.length === 0);
    assert.ok(okEvents.some((e) => e.action === "resolved" && e.approvalId === a3.approvalId));

    unsubBoom();
    unsubOk();
    unsubChild();
    unsubOther();

    // Subscription argument validation
    assertW9(() => s.approvals.subscribeApprovals("", () => {}), "INVALID_ARGUMENT", 400);
    assertW9(() => s.approvals.subscribeApprovals("sess:child", null), "INVALID_ARGUMENT", 400);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// 4. LangGraphJS-style dual-table checkpointer + interrupt()/resume()
// ---------------------------------------------------------------------------

test("checkpointer: saveCheckpoint / getLatestCheckpoint / listCheckpoints with namespaces and parent linkage", () => {
  const s = setup();
  try {
    const cp1 = s.cp.saveCheckpoint({
      threadId: "th-1",
      checkpointId: "cp-1",
      step: 0,
      state: { messages: [{ role: "user", content: "hi" }], count: 0 },
      metadata: { source: "input" },
    });
    assert.equal(cp1.step, 0);
    assert.equal(cp1.parentCheckpointId, null);
    assert.equal(cp1.createdAtMs, s.clock.get());
    assert.deepEqual(cp1.state, { messages: [{ role: "user", content: "hi" }], count: 0 });

    s.clock.advance(10);
    s.cp.saveCheckpoint({
      threadId: "th-1",
      checkpointId: "cp-2",
      parentCheckpointId: "cp-1",
      step: 1,
      state: { messages: [{ role: "user", content: "hi" }], count: 1 },
    });
    s.clock.advance(10);
    s.cp.saveCheckpoint({
      threadId: "th-1",
      checkpointId: "cp-3",
      parentCheckpointId: "cp-2",
      step: 1,
      state: { messages: [{ role: "user", content: "hi" }], count: 2 },
      metadata: { source: "loop" },
    });

    // Different namespace is isolated
    s.cp.saveCheckpoint({
      threadId: "th-1",
      checkpointNs: "sub",
      checkpointId: "cp-ns-1",
      step: 9,
      state: { sub: true },
    });

    const latest = s.cp.getLatestCheckpoint("th-1");
    assert.equal(latest.checkpointId, "cp-3", "highest step, then newest insert");
    assert.equal(latest.parentCheckpointId, "cp-2");
    assert.deepEqual(latest.metadata, { source: "loop" });
    assert.deepEqual(latest.state, { messages: [{ role: "user", content: "hi" }], count: 2 });

    const list = s.cp.listCheckpoints("th-1");
    assert.deepEqual(
      list.map((c) => c.checkpointId),
      ["cp-1", "cp-2", "cp-3"],
    );
    assert.deepEqual(
      list.map((c) => c.step),
      [0, 1, 1],
    );

    const nsLatest = s.cp.getLatestCheckpoint("th-1", "sub");
    assert.equal(nsLatest.checkpointId, "cp-ns-1");
    assert.deepEqual(s.cp.listCheckpoints("th-1", "sub").map((c) => c.checkpointId), ["cp-ns-1"]);

    assert.equal(s.cp.getLatestCheckpoint("th-unknown"), null);
    assert.deepEqual(s.cp.listCheckpoints("th-unknown"), []);
    assert.equal(s.cp.getCheckpoint("th-1", "cp-2").parentCheckpointId, "cp-1");
    assert.equal(s.cp.getCheckpoint("th-1", "cp-missing"), null);

    // Duplicate checkpoint id is rejected
    assertW9(
      () => s.cp.saveCheckpoint({ threadId: "th-1", checkpointId: "cp-1", step: 0, state: {} }),
      "CHECKPOINT_ALREADY_EXISTS",
      409,
    );
    // Validation
    assertW9(() => s.cp.saveCheckpoint({ threadId: "", checkpointId: "x", step: 0, state: {} }), "INVALID_ARGUMENT", 400);
    assertW9(() => s.cp.saveCheckpoint({ threadId: "th-1", checkpointId: "x", step: -1, state: {} }), "INVALID_ARGUMENT", 400);
    assertW9(() => s.cp.saveCheckpoint({ threadId: "th-1", checkpointId: "x", step: 0 }), "INVALID_ARGUMENT", 400);
  } finally {
    s.close();
  }
});

test("checkpointer: putWrites uses OR IGNORE for regular channels and OR REPLACE for negative system channels; getWrites sorts by code point", () => {
  const s = setup();
  try {
    assert.deepEqual(CHECKPOINT_CHANNELS, { ERROR: -1, SCHEDULED: -2, INTERRUPT: -3, RESUME: -4 });
    s.cp.saveCheckpoint({ threadId: "th", checkpointId: "cp-1", step: 0, state: {} });

    // Regular writes get auto idx 0, 1
    const w1 = s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-1",
      writes: [
        { channel: "messages", value: { text: "first" } },
        { channel: "messages", value: { text: "second" } },
      ],
    });
    assert.deepEqual(
      w1.map((w) => [w.channel, w.idx, w.value.text]),
      [
        ["messages", 0, "first"],
        ["messages", 1, "second"],
      ],
    );

    // Same (task, idx) regular write with explicit idx: INSERT OR IGNORE keeps the first value
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-1",
      writes: [{ channel: "messages", idx: 0, value: { text: "CONCURRENT OVERWRITE" } }],
    });
    let rows = s.cp.getWrites("th", "", "cp-1", { taskId: "task-1" });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].value, { text: "first" }, "OR IGNORE must not overwrite existing regular write");

    // Auto idx continues after the max existing idx (no clobbering)
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-1",
      writes: [{ channel: "messages", value: { text: "third" } }],
    });
    rows = s.cp.getWrites("th", "", "cp-1", { taskId: "task-1" });
    assert.deepEqual(
      rows.map((w) => [w.idx, w.value.text]),
      [
        [0, "first"],
        [1, "second"],
        [2, "third"],
      ],
    );

    // System channel (ERROR = -1): INSERT OR REPLACE overwrites same slot
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-1",
      writes: [{ channel: CHECKPOINT_CHANNELS.ERROR, value: { msg: "err-1" } }],
    });
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-1",
      writes: [{ channel: "__error__", value: { msg: "err-2" } }],
    });
    rows = s.cp.getWrites("th", "", "cp-1", { taskId: "task-1" });
    const errRows = rows.filter((w) => w.channel === String(CHECKPOINT_CHANNELS.ERROR));
    assert.equal(errRows.length, 1);
    assert.equal(errRows[0].idx, CHECKPOINT_CHANNELS.ERROR);
    assert.equal(errRows[0].channelCode, CHECKPOINT_CHANNELS.ERROR);
    assert.deepEqual(errRows[0].value, { msg: "err-2" });
    // System writes use negative idx and sort before regular writes
    assert.deepEqual(
      rows.map((w) => w.idx),
      [-1, 0, 1, 2],
    );

    // All four system channels are accepted as numbers and aliases
    for (const [alias, code] of [
      ["__error__", -1],
      ["__scheduled__", -2],
      ["__interrupt__", -3],
      ["__resume__", -4],
    ]) {
      const out = s.cp.putWrites({
        threadId: "th",
        checkpointId: "cp-1",
        taskId: "task-sys",
        writes: [{ channel: alias, value: { code } }],
      });
      const sys = out.find((w) => w.channelCode === code);
      assert.ok(sys, `system channel ${alias} stored`);
      assert.equal(sys.channel, String(code));
      assert.equal(sys.idx, code);
    }

    // RESUME (-4) replaces a prior RESUME (OR REPLACE) and supersedes pending INTERRUPT at later time
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-r",
      writes: [{ channel: CHECKPOINT_CHANNELS.INTERRUPT, value: { prompt: "q?" } }],
    });
    s.clock.advance(1);
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-1",
      taskId: "task-r",
      writes: [{ channel: CHECKPOINT_CHANNELS.RESUME, value: { answer: "yes" } }],
    });
    const rRows = s.cp.getWrites("th", "", "cp-1", { taskId: "task-r" });
    const resumeRows = rRows.filter((w) => w.channelCode === CHECKPOINT_CHANNELS.RESUME);
    assert.equal(resumeRows.length, 1);
    assert.deepEqual(resumeRows[0].value, { answer: "yes" });

    // Invalid channels
    assertW9(
      () =>
        s.cp.putWrites({
          threadId: "th",
          checkpointId: "cp-1",
          taskId: "task-1",
          writes: [{ channel: -9, value: 1 }],
        }),
      "INVALID_CHANNEL",
      400,
    );
    assertW9(
      () =>
        s.cp.putWrites({
          threadId: "th",
          checkpointId: "cp-1",
          taskId: "task-1",
          writes: [{ channel: "-9", value: 1 }],
        }),
      "INVALID_CHANNEL",
      400,
    );
    assertW9(
      () =>
        s.cp.putWrites({
          threadId: "th",
          checkpointId: "cp-1",
          taskId: "task-1",
          writes: [{ channel: "  ", value: 1 }],
        }),
      "INVALID_CHANNEL",
      400,
    );
    // Unknown checkpoint / bad writes
    assertW9(
      () =>
        s.cp.putWrites({
          threadId: "th",
          checkpointId: "cp-missing",
          taskId: "task-1",
          writes: [{ channel: "x", value: 1 }],
        }),
      "CHECKPOINT_NOT_FOUND",
      404,
    );
    assertW9(
      () => s.cp.putWrites({ threadId: "th", checkpointId: "cp-1", taskId: "task-1", writes: "nope" }),
      "INVALID_ARGUMENT",
      400,
    );

    // Deterministic Unicode code-point ordering of taskId, then numeric idx
    s.cp.saveCheckpoint({ threadId: "th", checkpointId: "cp-sort", step: 1, state: {} });
    for (const taskId of ["a", "Z", "\uFF5E", "\u{1F600}"]) {
      s.cp.putWrites({
        threadId: "th",
        checkpointId: "cp-sort",
        taskId,
        writes: [
          { channel: "c", value: { taskId, n: 0 } },
          { channel: "c", value: { taskId, n: 1 } },
        ],
      });
    }
    s.cp.putWrites({
      threadId: "th",
      checkpointId: "cp-sort",
      taskId: "a",
      writes: [{ channel: CHECKPOINT_CHANNELS.SCHEDULED, value: { sched: true } }],
    });
    const sorted = s.cp.getWrites("th", "", "cp-sort");
    assert.deepEqual(
      sorted.map((w) => w.taskId),
      ["Z", "Z", "a", "a", "a", "\uFF5E", "\uFF5E", "\u{1F600}", "\u{1F600}"],
    );
    const aRows = sorted.filter((w) => w.taskId === "a");
    assert.deepEqual(
      aRows.map((w) => w.idx),
      [-2, 0, 1],
    );
    // Code point order differs from UTF-16 code unit order here:
    assert.ok("\uFF5E".codePointAt(0) < "\u{1F600}".codePointAt(0));
    assert.ok("\uFF5E".charCodeAt(0) > "\u{1F600}".charCodeAt(0));
  } finally {
    s.close();
  }
});

test("checkpointer: interrupt() suspends with GraphInterruptSignal and resume() deterministically restores", () => {
  const s = setup();
  try {
    s.cp.saveCheckpoint({
      threadId: "th-run",
      checkpointId: "cp-step-1",
      step: 1,
      state: { messages: ["plan"], pendingTool: "deploy" },
    });

    // No interrupt yet
    assert.equal(s.cp.getPendingInterrupt("th-run"), null);

    // interrupt() writes INTERRUPT (-3) and throws GraphInterruptSignal
    let signal = null;
    try {
      s.cp.interruptRun({
        threadId: "th-run",
        checkpointId: "cp-step-1",
        taskId: "task-deploy",
        prompt: "Approve production deploy?",
        questions: [{ id: "q1", text: "Allow deploy to prod?", options: ["allow-once", "deny"] }],
        approvalId: "apr_123",
      });
      assert.fail("interruptRun must throw GraphInterruptSignal");
    } catch (err) {
      signal = err;
    }
    assert.ok(signal instanceof GraphInterruptSignal);
    assert.ok(isGraphInterruptSignal(signal));
    assert.equal(signal.name, "GraphInterruptSignal");
    assert.equal(signal.code, "GRAPH_INTERRUPT");
    assert.match(signal.message, /Approve production deploy\?/);
    assert.equal(signal.threadId, "th-run");
    assert.equal(signal.checkpointId, "cp-step-1");
    assert.equal(signal.taskId, "task-deploy");
    assert.equal(signal.prompt, "Approve production deploy?");
    assert.equal(signal.approvalId, "apr_123");
    assert.equal(signal.questions.length, 1);
    assert.match(signal.interruptId, /^intr_[0-9a-f]{20}$/);
    assert.equal(signal.value.type, "interrupt");

    // INTERRUPT write persisted in negative system slot
    let writes = s.cp.getWrites("th-run", "", "cp-step-1", { taskId: "task-deploy" });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].channel, String(CHECKPOINT_CHANNELS.INTERRUPT));
    assert.equal(writes[0].channelCode, CHECKPOINT_CHANNELS.INTERRUPT);
    assert.equal(writes[0].idx, CHECKPOINT_CHANNELS.INTERRUPT);
    assert.equal(writes[0].value.type, "interrupt");
    assert.equal(writes[0].value.interruptId, signal.interruptId);

    // Thread is suspended
    const pending = s.cp.getPendingInterrupt("th-run");
    assert.ok(pending);
    assert.equal(pending.pending, true);
    assert.equal(pending.threadId, "th-run");
    assert.equal(pending.checkpointId, "cp-step-1");
    assert.equal(pending.checkpointStep, 1);
    assert.equal(pending.taskId, "task-deploy");
    assert.equal(pending.interruptId, signal.interruptId);
    assert.equal(pending.prompt, "Approve production deploy?");
    assert.deepEqual(pending.questions, [{ id: "q1", text: "Allow deploy to prod?", options: ["allow-once", "deny"] }]);
    assert.equal(pending.approvalId, "apr_123");

    // Resume on a task with no pending interrupt fails closed
    assertW9(
      () =>
        s.cp.resumeRun({
          threadId: "th-run",
          checkpointId: "cp-step-1",
          taskId: "task-other",
          resumePayload: { decision: "allow-once" },
        }),
      "NO_PENDING_INTERRUPT",
      409,
    );
    assertW9(
      () =>
        s.cp.resumeRun({
          threadId: "th-run",
          checkpointId: "cp-step-1",
          taskId: "task-deploy",
        }),
      "INVALID_ARGUMENT",
      400,
    );

    // resume() writes RESUME (-4), supersedes the INTERRUPT, returns resume context
    s.clock.advance(5_000);
    const ctx = s.cp.resumeRun({
      threadId: "th-run",
      checkpointId: "cp-step-1",
      taskId: "task-deploy",
      resumePayload: { decision: "allow-once", approvedBy: "user:alice" },
    });
    assert.equal(ctx.threadId, "th-run");
    assert.equal(ctx.checkpointId, "cp-step-1");
    assert.equal(ctx.checkpointStep, 1);
    assert.equal(ctx.taskId, "task-deploy");
    assert.equal(ctx.interruptId, signal.interruptId);
    assert.equal(ctx.prompt, "Approve production deploy?");
    assert.equal(ctx.approvalId, "apr_123");
    assert.deepEqual(ctx.resumePayload, { decision: "allow-once", approvedBy: "user:alice" });
    assert.equal(ctx.channel, CHECKPOINT_CHANNELS.RESUME);
    assert.equal(ctx.resumedAtMs, s.clock.get());
    assert.match(ctx.resumeId, /^res_[0-9a-f]{20}$/);
    assert.equal(ctx.resumeWrite.type, "resume");
    assert.equal(ctx.resumeWrite.resumeId, ctx.resumeId);
    assert.deepEqual(ctx.resumeWrite.resumePayload, ctx.resumePayload);
    assert.equal(ctx.resumeWrite.interruptId, signal.interruptId);

    // Pending interrupt cleared; RESUME row occupies the negative slot
    assert.equal(s.cp.getPendingInterrupt("th-run"), null);
    writes = s.cp.getWrites("th-run", "", "cp-step-1", { taskId: "task-deploy" });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].channel, String(CHECKPOINT_CHANNELS.RESUME));
    assert.equal(writes[0].channelCode, CHECKPOINT_CHANNELS.RESUME);
    assert.equal(writes[0].idx, CHECKPOINT_CHANNELS.RESUME);
    assert.deepEqual(writes[0].value.resumePayload, ctx.resumePayload);

    // Second resume MUST fail (no replay)
    assertW9(
      () =>
        s.cp.resumeRun({
          threadId: "th-run",
          checkpointId: "cp-step-1",
          taskId: "task-deploy",
          resumePayload: { decision: "allow-once" },
        }),
      "INTERRUPT_ALREADY_RESUMED",
      409,
    );

    // Actor continues: next checkpoint supersedes the resumed one
    s.clock.advance(1_000);
    s.cp.saveCheckpoint({
      threadId: "th-run",
      checkpointId: "cp-step-2",
      parentCheckpointId: "cp-step-1",
      step: 2,
      state: { messages: ["plan", "deployed"], pendingTool: null },
    });
    const latest = s.cp.getLatestCheckpoint("th-run");
    assert.equal(latest.checkpointId, "cp-step-2");
    assert.equal(latest.parentCheckpointId, "cp-step-1");
    assert.equal(s.cp.getPendingInterrupt("th-run"), null);

    // Direct putWrites RESUME without deleting INTERRUPT still supersedes by recency,
    // and a newer INTERRUPT re-suspends the thread.
    s.cp.saveCheckpoint({ threadId: "th-run", checkpointId: "cp-step-3", parentCheckpointId: "cp-step-2", step: 3, state: {} });
    s.cp.putWrites({
      threadId: "th-run",
      checkpointId: "cp-step-3",
      taskId: "t",
      writes: [{ channel: CHECKPOINT_CHANNELS.INTERRUPT, value: { prompt: "first?" } }],
    });
    assert.equal(s.cp.getPendingInterrupt("th-run").prompt, "first?");
    s.clock.advance(10);
    s.cp.putWrites({
      threadId: "th-run",
      checkpointId: "cp-step-3",
      taskId: "t",
      writes: [{ channel: CHECKPOINT_CHANNELS.RESUME, value: { ok: true } }],
    });
    assert.equal(s.cp.getPendingInterrupt("th-run"), null);
    s.clock.advance(10);
    s.cp.putWrites({
      threadId: "th-run",
      checkpointId: "cp-step-3",
      taskId: "t",
      writes: [{ channel: CHECKPOINT_CHANNELS.INTERRUPT, value: { prompt: "second?" } }],
    });
    assert.equal(s.cp.getPendingInterrupt("th-run").prompt, "second?");
    // Same-millisecond re-interrupt after resume (constant clock) also re-suspends via rowid ordering
    s.clock.advance(10);
    const ctx3 = s.cp.resumeRun({
      threadId: "th-run",
      checkpointId: "cp-step-3",
      taskId: "t",
      resumePayload: { ok: 2 },
    });
    assert.equal(ctx3.prompt, "second?");
    assert.equal(s.cp.getPendingInterrupt("th-run"), null);

    // Interrupt on missing checkpoint
    assertW9(
      () =>
        s.cp.interruptRun({
          threadId: "th-run",
          checkpointId: "cp-missing",
          taskId: "t",
          prompt: "?",
        }),
      "CHECKPOINT_NOT_FOUND",
      404,
    );
    // Validation
    assertW9(
      () => s.cp.interruptRun({ threadId: "th-run", checkpointId: "cp-step-3", taskId: "t" }),
      "INVALID_ARGUMENT",
      400,
    );
    assertW9(
      () => s.cp.interruptRun({ threadId: "th-run", checkpointId: "cp-step-3", taskId: "t", prompt: "q", questions: "bad" }),
      "INVALID_ARGUMENT",
      400,
    );
    assert.equal(isGraphInterruptSignal(new Error("plain")), false);
    assert.equal(isGraphInterruptSignal(null), false);
  } finally {
    s.close();
  }
});

// ---------------------------------------------------------------------------
// P1-3: allow-once TTL enforcement + single-use atomic CAS
// ---------------------------------------------------------------------------
test("approvals: consumeAllowOnce enforces TTL and returns expired without consuming (P1-3)", () => {
  const s = setup();
  try {
    const mk = (ttlMs) => {
      const a = s.approvals.createApproval({
        kind: "tool.call",
        botKey: "bot:alpha",
        sourceSessionKey: "sess:alpha",
        actionPayload: { tool: "exec" },
        presentation: { title: "Exec" },
        ttlMs,
      });
      const decided = s.approvals.decideApproval({
        approvalId: a.approvalId,
        decision: "allow-once",
        resolvedBy: "user:alice",
        resolvedRole: "operator-ui",
      });
      assert.equal(decided.outcome, "resolved");
      return a;
    };

    // Expired approval (now > expires_at_ms) is never consumable.
    const expired = mk(1_000);
    s.clock.advance(1_001);
    const cExpired = s.approvals.consumeAllowOnce(expired.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: expired.requestBinding,
    });
    assert.equal(cExpired.outcome, "expired");
    assert.equal(cExpired.reason, "ttl_expired");
    assert.equal(cExpired.approval.consumedAtMs, null);
    assert.equal(cExpired.approval.consumedBy, null);
    // A second attempt at the same expired approval stays expired (never consumed).
    const cExpiredAgain = s.approvals.consumeAllowOnce(expired.approvalId, {
      consumedBy: "worker-1",
      expectedRequestBinding: expired.requestBinding,
    });
    assert.equal(cExpiredAgain.outcome, "expired");
    assert.equal(s.approvals.getApproval(expired.approvalId).consumedAtMs, null);

    // Valid at the exact expiry boundary (expires_at_ms >= now).
    const boundary = mk(1_000);
    s.clock.advance(1_000);
    const cBoundary = s.approvals.consumeAllowOnce(boundary.approvalId, {
      consumedBy: "worker-2",
      expectedRequestBinding: boundary.requestBinding,
    });
    assert.equal(cBoundary.outcome, "consumed");
    assert.equal(cBoundary.approval.consumedBy, "worker-2");

    // Single-use: a consumed approval can never be replayed even before expiry.
    const cReplay = s.approvals.consumeAllowOnce(boundary.approvalId, {
      consumedBy: "worker-3",
      expectedRequestBinding: boundary.requestBinding,
    });
    assert.equal(cReplay.outcome, "already_consumed");
    assert.equal(cReplay.approval.consumedBy, "worker-2");
  } finally {
    s.close();
  }
});

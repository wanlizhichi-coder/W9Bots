/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { createV3Runtime } from "./router.mjs";
import { sha256Hex } from "./contracts.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;

function mockReq({
  method = "GET",
  url = "/",
  headers = {},
  remoteAddress = "127.0.0.1",
  body = null,
} = {}) {
  const req = {
    method,
    url,
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), v]),
    ),
    socket: { remoteAddress },
  };
  if (body !== null && body !== undefined) {
    const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
    req[Symbol.asyncIterator] = async function* () {
      yield payload;
    };
  }
  return req;
}

function mockRes() {
  const state = { status: 0, headers: {}, body: "" };
  return {
    state,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(k, v) {
      state.headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return state.headers[String(k).toLowerCase()];
    },
    writeHead(status, headers = {}) {
      state.status = status;
      for (const [k, v] of Object.entries(headers || {}))
        state.headers[String(k).toLowerCase()] = v;
      this.headersSent = true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        state.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      this.writableEnded = true;
    },
    json() {
      return state.body ? JSON.parse(state.body) : null;
    },
  };
}

async function call(rt, opts) {
  const url = opts.url || "/";
  const req = mockReq({ ...opts, url });
  const res = mockRes();
  await rt.handleRequest(req, res, new URL(url, "http://w9.local"));
  return res;
}

function createRuntime(extra = {}) {
  let clock = 1_800_000_000_000;
  const rt = createV3Runtime({
    dbPath: ":memory:",
    authMode: "permissive",
    now: () => clock,
    ...extra,
  });
  return {
    rt,
    now: () => clock,
    advance(ms) {
      clock += ms;
    },
  };
}

/** Seed an auth_devices row directly (bypasses pairing) for token-based tests. */
function seedDevice(rt, { token, role, allowedBots = ["*"], label = role, deviceId = null }) {
  const generation = Number(
    rt.store.db.prepare("SELECT policy_generation FROM auth_meta WHERE id = 1").get()
      ?.policy_generation || 1,
  );
  const id = deviceId || `dev_${role}_${Math.random().toString(16).slice(2)}`;
  rt.store.db
    .prepare(
      `INSERT INTO auth_devices (device_id, token_hash, role, label, allowed_bots_json, policy_generation, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, sha256Hex(token), role, label, JSON.stringify(allowedBots), generation, Date.now());
  return { deviceId: id, token, role, label, allowedBots };
}

async function createFrozenTask(rt, taskId) {
  const res = await call(rt, {
    method: "POST",
    url: "/api/v3/tasks",
    headers: { "content-type": "application/json" },
    body: { taskId, title: taskId },
  });
  assert.equal(res.state.status, 201, `create task ${taskId}: ${res.state.body}`);
  rt.store.db
    .prepare("UPDATE v3_tasks SET decision_status = 'frozen', stall_count = 3 WHERE task_id = ?")
    .run(taskId);
  return taskId;
}

function createTaskApproval(rt, taskId, { ttlMs = 600_000, kind = "task.unfreeze" } = {}) {
  return rt.approvals.createApproval({
    kind,
    botKey: "bot:alpha",
    sourceSessionKey: "sess:alpha",
    taskId,
    actionPayload: { taskId },
    presentation: { title: "unfreeze?" },
    ttlMs,
  });
}

function allowOnce(rt, approvalId) {
  return rt.approvals.decideApproval({
    approvalId,
    decision: "allow-once",
    resolvedBy: "operator-local",
    resolvedRole: "operator-ui",
  });
}

function findTask(kanban, taskId) {
  for (const [column, tasks] of Object.entries(kanban)) {
    if (!Array.isArray(tasks)) continue;
    const task = tasks.find((t) => (t.task_id ?? t.taskId) === taskId);
    if (task) return { column, task };
  }
  return null;
}

test("unfreeze rejects a missing approvalId and a non-existent approvalId (P1-3)", async () => {
  const { rt } = createRuntime();
  try {
    await createFrozenTask(rt, "t-missing");
    const noId = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-missing/unfreeze",
      body: { humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(noId.state.status, 400);
    assert.equal(noId.json().code, "APPROVAL_REQUIRED");
    assert.equal(rt.taskGraph.getTask("t-missing").decision_status, "frozen");

    const bogus = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-missing/unfreeze",
      body: { approvalId: "apr_does_not_exist", humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(bogus.state.status, 404);
    assert.equal(bogus.json().code, "APPROVAL_NOT_FOUND");
    assert.equal(
      rt.taskGraph.getTask("t-missing").decision_status,
      "frozen",
      "task must stay frozen",
    );
  } finally {
    rt.close();
  }
});

test("unfreeze rejects pending/denied approvals with APPROVAL_NOT_ALLOWED (P1-3)", async () => {
  const { rt } = createRuntime();
  try {
    await createFrozenTask(rt, "t-pending");
    const pending = createTaskApproval(rt, "t-pending");
    const r1 = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-pending/unfreeze",
      body: { approvalId: pending.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(r1.state.status, 409);
    assert.equal(r1.json().code, "APPROVAL_NOT_ALLOWED");
    assert.equal(rt.taskGraph.getTask("t-pending").decision_status, "frozen");

    await createFrozenTask(rt, "t-denied");
    const deniedApproval = createTaskApproval(rt, "t-denied");
    rt.approvals.decideApproval({
      approvalId: deniedApproval.approvalId,
      decision: "deny",
      resolvedBy: "operator-local",
      resolvedRole: "operator-ui",
    });
    const r2 = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-denied/unfreeze",
      body: { approvalId: deniedApproval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(r2.state.status, 409);
    assert.equal(r2.json().code, "APPROVAL_NOT_ALLOWED");
    assert.equal(rt.taskGraph.getTask("t-denied").decision_status, "frozen");
  } finally {
    rt.close();
  }
});

test("unfreeze rejects expired, cross-task, already-consumed approvals and clears kanban allowedApprovalId (P1-3)", async () => {
  const { rt, advance } = createRuntime();
  try {
    await createFrozenTask(rt, "t-exp");
    const expiring = createTaskApproval(rt, "t-exp", { ttlMs: 1_000 });
    allowOnce(rt, expiring.approvalId);
    advance(1_001);
    const expiredRes = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-exp/unfreeze",
      body: { approvalId: expiring.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(expiredRes.state.status, 409);
    assert.equal(expiredRes.json().code, "APPROVAL_EXPIRED");
    assert.equal(rt.taskGraph.getTask("t-exp").decision_status, "frozen");
    assert.equal(
      rt.approvals.getApproval(expiring.approvalId).consumedAtMs,
      null,
      "expired approval not consumed",
    );
    // Expired approval must not be advertised on the board either.
    const kanbanExpired = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    assert.equal(findTask(kanbanExpired, "t-exp").task.allowedApprovalId, null);

    await createFrozenTask(rt, "t-owner");
    await createFrozenTask(rt, "t-other");
    const ownerApproval = createTaskApproval(rt, "t-owner");
    allowOnce(rt, ownerApproval.approvalId);
    const mismatch = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-other/unfreeze",
      body: { approvalId: ownerApproval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(mismatch.state.status, 403);
    assert.equal(mismatch.json().code, "APPROVAL_TASK_MISMATCH");
    assert.equal(rt.taskGraph.getTask("t-other").decision_status, "frozen");
    assert.equal(
      rt.approvals.getApproval(ownerApproval.approvalId).consumedAtMs,
      null,
      "cross-task attempt must not consume",
    );

    const before = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    const beforeOwner = findTask(before, "t-owner").task;
    assert.equal(beforeOwner.allowedApprovalId, ownerApproval.approvalId);
    assert.equal(beforeOwner.pendingApprovalId, null);
    // t-other is frozen too, but has no approval for it.
    assert.equal(findTask(before, "t-other").task.allowedApprovalId, null);

    const ok = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-owner/unfreeze",
      body: { approvalId: ownerApproval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(ok.state.status, 200, ok.state.body);
    assert.equal(ok.json().task.decision_status, "open");
    const consumed = rt.approvals.getApproval(ownerApproval.approvalId);
    assert.notEqual(consumed.consumedAtMs, null);
    assert.equal(consumed.consumedBy, "h");

    const reuse = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-owner/unfreeze",
      body: { approvalId: ownerApproval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(reuse.state.status, 409);
    assert.equal(reuse.json().code, "APPROVAL_ALREADY_CONSUMED");

    const after = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    const afterOwner = findTask(after, "t-owner").task;
    assert.equal(afterOwner.decision_status, "open");
    assert.equal(afterOwner.pendingApprovalId, null);
    assert.equal(afterOwner.allowedApprovalId, null);
  } finally {
    rt.close();
  }
});

test("unfreeze failure rolls back approval consumption and board hides approvals on non-gated tasks (P1-3)", async () => {
  const { rt } = createRuntime();
  try {
    // Task that is NOT frozen: unfreeze fails NOT_FROZEN, approval must survive.
    const created = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks",
      body: { taskId: "t-open", title: "open task" },
    });
    assert.equal(created.state.status, 201);
    const approval = createTaskApproval(rt, "t-open");
    allowOnce(rt, approval.approvalId);

    // Non-gated task must never advertise allowedApprovalId on the board.
    const boardOpen = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    const openEntry = findTask(boardOpen, "t-open");
    assert.ok(openEntry);
    assert.equal(
      openEntry.task.allowedApprovalId,
      null,
      "open task must not expose allowedApprovalId",
    );
    assert.equal(openEntry.task.pendingApprovalId, null);

    const notFrozen = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-open/unfreeze",
      body: { approvalId: approval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(notFrozen.state.status, 409);
    assert.equal(notFrozen.json().code, "NOT_FROZEN");
    assert.equal(
      rt.approvals.getApproval(approval.approvalId).consumedAtMs,
      null,
      "consumption must roll back when unfreeze fails",
    );

    // Once the task becomes frozen, the untouched approval can still be used once.
    rt.store.db
      .prepare("UPDATE v3_tasks SET decision_status = 'blocked', stall_count = 2 WHERE task_id = ?")
      .run("t-open");
    const boardBlocked = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    assert.equal(findTask(boardBlocked, "t-open").task.allowedApprovalId, approval.approvalId);
    const ok = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-open/unfreeze",
      body: { approvalId: approval.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(ok.state.status, 200, ok.state.body);
    assert.equal(ok.json().task.decision_status, "open");
  } finally {
    rt.close();
  }
});

test("unfreeze rejects anonymous body-spoofed humanActor in enforce mode and non-human principals (P1-3/P2-6)", async () => {
  const { rt } = createRuntime({ authMode: "enforce" });
  try {
    rt.taskGraph.createTask({ taskId: "t-enf", title: "enforced task" });
    rt.store.db
      .prepare("UPDATE v3_tasks SET decision_status = 'frozen', stall_count = 3 WHERE task_id = ?")
      .run("t-enf");
    const approval = createTaskApproval(rt, "t-enf");
    allowOnce(rt, approval.approvalId);

    // Anonymous request claiming a humanActor in body → 401 (never reaches unfreeze).
    const anon = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-enf/unfreeze",
      body: { approvalId: approval.approvalId, humanActor: { id: "spoof", role: "human" } },
    });
    assert.equal(anon.state.status, 401);
    assert.equal(anon.json().code, "AUTH_REQUIRED");
    assert.equal(rt.taskGraph.getTask("t-enf").decision_status, "frozen");
    assert.equal(rt.approvals.getApproval(approval.approvalId).consumedAtMs, null);

    // Paired env-worker token cannot spoof humanActor.role=human either.
    const worker = seedDevice(rt, {
      token: "tok-worker-enf",
      role: "env-worker",
      allowedBots: ["*"],
      label: "worker",
    });
    const workerRes = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-enf/unfreeze",
      headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
      body: { approvalId: approval.approvalId, humanActor: { id: "spoof", role: "human" } },
    });
    assert.equal(workerRes.state.status, 403);
    assert.notEqual(workerRes.json().code, undefined);
    assert.equal(rt.taskGraph.getTask("t-enf").decision_status, "frozen");
    assert.equal(rt.approvals.getApproval(approval.approvalId).consumedAtMs, null);

    // Authenticated operator-ui's role wins over body humanActor.role.
    const operator = seedDevice(rt, {
      token: "tok-op-enf",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "real-op",
    });
    const ok = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-enf/unfreeze",
      headers: { authorization: `Bearer ${operator.token}`, "content-type": "application/json" },
      body: { approvalId: approval.approvalId, humanActor: { id: "spoof", role: "env-worker" } },
    });
    assert.equal(ok.state.status, 200, ok.state.body);
    assert.equal(ok.json().task.decision_status, "open");
    const consumed = rt.approvals.getApproval(approval.approvalId);
    assert.equal(consumed.consumedBy, "real-op", "acted as authenticated operator, not body actor");
  } finally {
    rt.close();
  }
});

test("restricted operator-ui cannot mint wildcard/out-of-scope or machine-role pair codes (P1-5)", async () => {
  const { rt } = createRuntime();
  const remoteIp = "100.64.0.5";
  try {
    // Loopback mints a restricted operator-ui pairing code.
    const minted = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: "127.0.0.1",
      body: { role: "operator-ui", label: "restricted-op", allowedBots: ["kckj:*"] },
    });
    assert.equal(minted.state.status, 201, minted.state.body);
    const paired = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair",
      remoteAddress: remoteIp,
      body: { code: minted.json().code },
    });
    assert.equal(paired.state.status, 200, paired.state.body);
    const token = paired.json().token;
    assert.deepEqual(paired.json().allowedBots, ["kckj:*"]);
    const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    // 1) Requesting wildcard → 403 PAIR_CODE_SCOPE_EXCEEDED.
    const wildcard = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["*"] },
    });
    assert.equal(wildcard.state.status, 403, wildcard.state.body);
    assert.equal(wildcard.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    // 2) Requesting an unauthorized bot pattern → 403 PAIR_CODE_SCOPE_EXCEEDED.
    const outOfScope = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["other:*"] },
    });
    assert.equal(outOfScope.state.status, 403);
    assert.equal(outOfScope.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    // 3) Mixed in-scope + wildcard → still rejected.
    const mixed = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["kckj:foo", "*"] },
    });
    assert.equal(mixed.state.status, 403);
    assert.equal(mixed.json().code, "PAIR_CODE_SCOPE_EXCEEDED");

    // 4) Restricted device cannot mint machine-role codes.
    for (const machineRole of ["env-worker", "server-poller", "bench-runner"]) {
      const res = await call(rt, {
        method: "POST",
        url: "/api/v3/auth/pair-code",
        remoteAddress: remoteIp,
        headers: authHeaders,
        body: { role: machineRole, allowedBots: ["kckj:*"] },
      });
      assert.equal(res.state.status, 403, `${machineRole}: ${res.state.body}`);
      assert.equal(res.json().code, "PAIR_CODE_SCOPE_EXCEEDED");
    }

    // 5) A narrower bot pattern within scope is allowed.
    const narrow = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui", allowedBots: ["kckj:foo"] },
    });
    assert.equal(narrow.state.status, 201, narrow.state.body);
    assert.deepEqual(narrow.json().allowedBots, ["kckj:foo"]);

    // 6) Omitting allowedBots inherits the caller's own scope, never ["*"].
    const inherited = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: authHeaders,
      body: { role: "operator-ui" },
    });
    assert.equal(inherited.state.status, 201, inherited.state.body);
    assert.deepEqual(inherited.json().allowedBots, ["kckj:*"]);

    // 7) A wildcard operator-ui may mint machine-role codes from remote.
    const wildMint = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: "127.0.0.1",
      body: { role: "operator-ui", label: "wild-op", allowedBots: ["*"] },
    });
    const wildPaired = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair",
      remoteAddress: remoteIp,
      body: { code: wildMint.json().code },
    });
    const wildToken = wildPaired.json().token;
    const machineMint = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      headers: { authorization: `Bearer ${wildToken}`, "content-type": "application/json" },
      body: { role: "env-worker", allowedBots: ["bench:*"] },
    });
    assert.equal(machineMint.state.status, 201, machineMint.state.body);
    assert.equal(machineMint.json().role, "env-worker");
    assert.deepEqual(machineMint.json().allowedBots, ["bench:*"]);

    // 8) Anonymous remote caller still gets PAIR_CODE_FORBIDDEN.
    const anon = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/pair-code",
      remoteAddress: remoteIp,
      body: { role: "operator-ui" },
    });
    assert.equal(anon.state.status, 403);
    assert.equal(anon.json().code, "PAIR_CODE_FORBIDDEN");
  } finally {
    rt.close();
  }
});

test("auth revoke requires loopback or authenticated operator, and all:true requires loopback or wildcard (P2-6)", async () => {
  const { rt } = createRuntime();
  const remoteIp = "100.64.0.6";
  try {
    // Anonymous remote → 403 REVOKE_FORBIDDEN.
    const anon = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: remoteIp,
      body: { all: true },
    });
    assert.equal(anon.state.status, 403);
    assert.equal(anon.json().code, "REVOKE_FORBIDDEN");

    // Restricted operator-ui can revoke one device but not all.
    const restricted = seedDevice(rt, {
      token: "tok-restricted-revoke",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "restricted",
    });
    const victim = seedDevice(rt, {
      token: "tok-victim",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "victim",
    });
    const restrictedAll = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: remoteIp,
      headers: { authorization: `Bearer ${restricted.token}`, "content-type": "application/json" },
      body: { all: true },
    });
    assert.equal(restrictedAll.state.status, 403);
    assert.equal(restrictedAll.json().code, "REVOKE_FORBIDDEN");
    assert.equal(
      rt.store.db
        .prepare("SELECT revoked_at_ms FROM auth_devices WHERE device_id = ?")
        .get(victim.deviceId).revoked_at_ms,
      null,
      "all:true must not revoke when denied",
    );

    const single = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: remoteIp,
      headers: { authorization: `Bearer ${restricted.token}`, "content-type": "application/json" },
      body: { deviceId: victim.deviceId },
    });
    assert.equal(single.state.status, 200, single.state.body);
    assert.equal(single.json().revoked, true);

    // Wildcard operator-ui remote can revoke all.
    const wildcard = seedDevice(rt, {
      token: "tok-wildcard-revoke",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "wildcard",
    });
    const wildAll = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: remoteIp,
      headers: { authorization: `Bearer ${wildcard.token}`, "content-type": "application/json" },
      body: { all: true },
    });
    assert.equal(wildAll.state.status, 200, wildAll.state.body);
    assert.ok(Number(wildAll.json().revoked) >= 1, "wildcard operator revokes all devices");

    // Loopback can always revoke.
    const local = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: "127.0.0.1",
      body: { all: true },
    });
    assert.equal(local.state.status, 200);
  } finally {
    rt.close();
  }
});

test("authenticated decideApproval ignores body resolvedRole/resolvedBy escalation (P2-6)", async () => {
  const { rt } = createRuntime();
  try {
    const operator = seedDevice(rt, {
      token: "tok-decide-op",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "real-op",
    });
    const approval = rt.approvals.createApproval({
      kind: "deploy",
      botKey: "bot:alpha",
      sourceSessionKey: "sess:alpha",
      actionPayload: { target: "prod" },
      presentation: { title: "deploy?" },
    });
    const res = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(approval.approvalId)}/decide`,
      headers: { authorization: `Bearer ${operator.token}`, "content-type": "application/json" },
      body: { decision: "allow-once", resolvedBy: "spoofed", resolvedRole: "human" },
    });
    assert.equal(res.state.status, 200, res.state.body);
    const decided = rt.approvals.getApproval(approval.approvalId);
    assert.equal(
      decided.resolvedRole,
      "operator-ui",
      "authenticated role must not be overridden via body",
    );
    assert.equal(
      decided.resolvedBy,
      "real-op",
      "authenticated identity must not be overridden via body",
    );

    // Sanity: a restricted operator-ui token cannot reach an unrelated bot's approval.
    const restricted = seedDevice(rt, {
      token: "tok-decide-restricted",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "restricted",
    });
    const approval2 = rt.approvals.createApproval({
      kind: "deploy",
      botKey: "bot:alpha",
      sourceSessionKey: "sess:alpha",
      actionPayload: { target: "prod" },
      presentation: { title: "deploy?" },
    });
    const denied = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(approval2.approvalId)}/decide`,
      headers: { authorization: `Bearer ${restricted.token}`, "content-type": "application/json" },
      body: { decision: "allow-once", resolvedRole: "operator-ui" },
    });
    assert.equal(denied.state.status, 403);
    assert.equal(rt.approvals.getApproval(approval2.approvalId).status, "pending");
  } finally {
    rt.close();
  }
});

test("group room routes return 400 INVALID_INPUT for malformed fields and 404 for missing rooms (P2-6)", async () => {
  const { rt } = createRuntime();
  try {
    const created = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-validate", title: "Validate" },
    });
    assert.equal(created.state.status, 201, created.state.body);

    // Missing room → 404 ROOM_NOT_FOUND.
    const missingMember = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-does-not-exist/members",
      body: { memberId: "m1", threadId: "t1", botId: "b1" },
    });
    assert.equal(missingMember.state.status, 404);
    assert.equal(missingMember.json().code, "ROOM_NOT_FOUND");
    const missingMessage = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-does-not-exist/messages",
      body: { senderType: "human", content: "hi" },
    });
    assert.equal(missingMessage.state.status, 404);
    assert.equal(missingMessage.json().code, "ROOM_NOT_FOUND");

    // Malformed member payloads → 400 INVALID_INPUT (not 500).
    const badMemberCases = [
      { memberId: { bad: true }, threadId: "t1", botId: "b1" },
      { memberId: "m1", threadId: 42, botId: "b1" },
      { memberId: "m1", threadId: "t1", botId: "" },
      { memberId: "m1", threadId: "t1", botId: "b1", displayName: ["x"] },
      { memberId: "m1", threadId: "t1", botId: "b1", handle: 123 },
      { memberId: "m1", threadId: "t1", botId: "b1", displayName: "d".repeat(129) },
    ];
    for (const payload of badMemberCases) {
      const res = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-validate/members",
        body: payload,
      });
      assert.equal(res.state.status, 400, `payload ${JSON.stringify(payload)}: ${res.state.body}`);
      assert.equal(res.json().code, "INVALID_INPUT");
    }

    const goodMember = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-validate/members",
      body: { memberId: "m1", threadId: "t1", botId: "b1", displayName: "Alice", handle: "@alice" },
    });
    assert.equal(goodMember.state.status, 201, goodMember.state.body);
    assert.equal(goodMember.json().member.handle, "alice");

    // Malformed message payloads → 400 INVALID_INPUT.
    const badMessageCases = [
      { senderType: "robot", content: "hi" },
      { senderType: "human", content: { bad: true } },
      { senderType: "human", senderName: 12, content: "hi" },
      { senderType: "human", content: "hi", hopCount: -1 },
      { senderType: "human", content: "hi", hopCount: 1.5 },
      { senderType: "human", content: "hi", hopCount: "2" },
      { senderType: "human", content: "hi", hopCount: 65 },
      { senderType: "human", content: "hi", replyToSeq: "1" },
      { senderType: "human", content: "hi", visibleToMemberIds: "m1" },
      { senderType: "human", content: "hi", metadata: "nope" },
    ];
    for (const payload of badMessageCases) {
      const res = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-validate/messages",
        body: payload,
      });
      assert.equal(res.state.status, 400, `payload ${JSON.stringify(payload)}: ${res.state.body}`);
      assert.equal(res.json().code, "INVALID_INPUT");
    }

    const goodMessage = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-validate/messages",
      body: { senderType: "human", senderName: "Alice", content: "hello", hopCount: 0 },
    });
    assert.equal(goodMessage.state.status, 201, goodMessage.state.body);
    assert.equal(goodMessage.json().seq, 1);

    // Authenticated machine principals cannot post as senderType human.
    for (const role of ["env-worker", "server-poller"]) {
      const machine = seedDevice(rt, {
        token: `tok-machine-${role}`,
        role,
        allowedBots: ["*"],
        label: role,
      });
      const res = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-validate/messages",
        headers: { authorization: `Bearer ${machine.token}`, "content-type": "application/json" },
        body: { senderType: "human", senderName: "Bob", content: "spoofed human" },
      });
      assert.equal(res.state.status, 403, `${role}: ${res.state.body}`);
      assert.ok(["FORBIDDEN", "FORBIDDEN_SENDER_TYPE"].includes(res.json().code), res.json().code);
    }
    // No spoofed human message was persisted.
    const rows = rt.store.db
      .prepare(
        "SELECT COUNT(*) AS c FROM group_room_messages WHERE room_id = ? AND sender_name = 'Bob'",
      )
      .get("room-validate");
    assert.equal(Number(rows.c), 0);
  } finally {
    rt.close();
  }
});

test("delta route returns trimmedBeforeSeq/gapDetected, clamps limit and forwards updatedAfterSeq (P2-5)", async () => {
  let clock = 1000;
  let messageStore = null;
  const { createIncrementalMessageStore } = await import("./syncAndPerf.mjs");
  const { rt } = createRuntime({
    now: () => clock,
    syncAndPerf: (runtime) => {
      messageStore = createIncrementalMessageStore({
        store: runtime.store,
        now: () => clock,
        maxMessagesPerBot: 3,
      });
      return { messageStore };
    },
  });
  try {
    for (let i = 1; i <= 5; i++) {
      messageStore.appendMessage({ botKey: "bot:delta", messageId: `m${i}`, content: `c${i}` });
    }
    const res = await call(rt, {
      method: "GET",
      url: "/api/v3/bots/bot%3Adelta/messages/delta?afterSeq=1&limit=9999",
    });
    assert.equal(res.state.status, 200, res.state.body);
    const body = res.json();
    assert.equal(body.trimmedBeforeSeq, 3);
    assert.equal(body.gapDetected, true);
    assert.deepEqual(
      body.messages.map((m) => m.seq),
      [3, 4, 5],
    );

    // limit=0 clamps to 1 instead of returning an empty window.
    const clamped = await call(rt, {
      method: "GET",
      url: "/api/v3/bots/bot%3Adelta/messages/delta?afterSeq=0&limit=0",
    });
    assert.equal(clamped.json().messages.length, 1);

    // updatedAfterSeq cursor is forwarded to the store.
    clock = 2000;
    messageStore.patchMessage({ botKey: "bot:delta", messageId: "m3", content: "c3x" });
    const upAfter3 = await call(rt, {
      method: "GET",
      url: "/api/v3/bots/bot%3Adelta/messages/delta?afterSeq=5&updatedSinceMs=1500&updatedAfterSeq=3",
    });
    assert.deepEqual(
      upAfter3.json().updatedMessages.map((m) => m.seq),
      [],
    );
    const upAfter2 = await call(rt, {
      method: "GET",
      url: "/api/v3/bots/bot%3Adelta/messages/delta?afterSeq=5&updatedSinceMs=1500&updatedAfterSeq=2",
    });
    assert.deepEqual(
      upAfter2.json().updatedMessages.map((m) => m.seq),
      [3],
    );
  } finally {
    rt.close();
  }
});

test("restricted operator-ui cannot revoke unknown, wildcard, or out-of-scope devices; single revoke never bumps policy_generation (P1-1)", async () => {
  const { rt } = createRuntime();
  const remoteIp = "100.64.0.7";
  try {
    const restricted = seedDevice(rt, {
      token: "tok-restricted-p11",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "restricted",
    });
    const peer = seedDevice(rt, {
      token: "tok-peer-p11",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "peer",
    });
    const outsider = seedDevice(rt, {
      token: "tok-outsider-p11",
      role: "operator-ui",
      allowedBots: ["other:*"],
      label: "outsider",
    });
    const wildcard = seedDevice(rt, {
      token: "tok-wildcard-p11",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "wildcard",
    });
    const machine = seedDevice(rt, {
      token: "tok-machine-p11",
      role: "env-worker",
      allowedBots: ["kckj:*"],
      label: "machine",
    });
    const generation = () =>
      Number(
        rt.store.db.prepare("SELECT policy_generation FROM auth_meta WHERE id = 1").get()
          .policy_generation,
      );
    const tokenValid = (token) =>
      Boolean(
        rt.security.authenticateRequest(
          { method: "GET", headers: { authorization: `Bearer ${token}` } },
          { pathname: "/api/v3/auth/revoke", method: "POST" },
        ).principal?.authenticated,
      );
    const revokeAs = (token, body) =>
      call(rt, {
        method: "POST",
        url: "/api/v3/auth/revoke",
        remoteAddress: remoteIp,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
      });
    const genBefore = generation();

    // Unknown deviceId → 403 (never bumps the global generation).
    const missing = await revokeAs(restricted.token, { deviceId: "dev_does_not_exist" });
    assert.equal(missing.state.status, 403, missing.state.body);
    assert.equal(missing.json().code, "REVOKE_FORBIDDEN");
    assert.equal(generation(), genBefore);

    // Wildcard device → 403; wildcard device and fleet stay healthy.
    const wildTarget = await revokeAs(restricted.token, { deviceId: wildcard.deviceId });
    assert.equal(wildTarget.state.status, 403);
    assert.equal(wildTarget.json().code, "REVOKE_FORBIDDEN");
    assert.equal(generation(), genBefore);
    assert.equal(tokenValid(wildcard.token), true, "wildcard device must stay valid");
    const wildOk = await call(rt, {
      method: "POST",
      url: "/api/v3/auth/revoke",
      remoteAddress: remoteIp,
      headers: { authorization: `Bearer ${wildcard.token}`, "content-type": "application/json" },
      body: { deviceId: machine.deviceId },
    });
    assert.equal(
      wildOk.state.status,
      200,
      "other wildcard device continues to work after denied attempt",
    );

    // Out-of-scope operator-ui device and non-operator-ui device → 403.
    const outScope = await revokeAs(restricted.token, { deviceId: outsider.deviceId });
    assert.equal(outScope.state.status, 403);
    assert.equal(outScope.json().code, "REVOKE_FORBIDDEN");
    const nonOperator = await revokeAs(restricted.token, { deviceId: "dev_not_operator" });
    assert.equal(nonOperator.state.status, 403);
    assert.equal(nonOperator.json().code, "REVOKE_FORBIDDEN");
    assert.equal(generation(), genBefore);

    // A machine (non-operator-ui) target in the same bot scope is also refused.
    const machineTarget = seedDevice(rt, {
      token: "tok-machine2-p11",
      role: "server-poller",
      allowedBots: ["kckj:*"],
      label: "poller",
    });
    const machineDenied = await revokeAs(restricted.token, { deviceId: machineTarget.deviceId });
    assert.equal(machineDenied.state.status, 403);
    assert.equal(machineDenied.json().code, "REVOKE_FORBIDDEN");
    assert.equal(generation(), genBefore);

    // all:true still refused for restricted devices and leaves the peer intact.
    const allDenied = await revokeAs(restricted.token, { all: true });
    assert.equal(allDenied.state.status, 403);
    assert.equal(allDenied.json().code, "REVOKE_FORBIDDEN");
    assert.equal(generation(), genBefore);
    assert.equal(tokenValid(peer.token), true);

    // Revoking an in-scope operator-ui device succeeds without bumping generation.
    const single = await revokeAs(restricted.token, { deviceId: peer.deviceId });
    assert.equal(single.state.status, 200, single.state.body);
    assert.equal(single.json().revoked, true);
    assert.equal(single.json().policyGeneration, genBefore);
    assert.equal(generation(), genBefore, "single-device revoke must not invalidate the fleet");
    assert.equal(tokenValid(peer.token), false, "revoked device is rejected immediately");
    assert.equal(tokenValid(restricted.token), true, "caller and innocent devices stay valid");
    assert.equal(tokenValid(outsider.token), true);
    assert.equal(tokenValid(wildcard.token), true);

    // Only revoke-all bumps the generation and invalidates every remaining device.
    const all = await revokeAs(wildcard.token, { all: true });
    assert.equal(all.state.status, 200, all.state.body);
    assert.equal(all.json().policyGeneration, genBefore + 1);
    assert.equal(generation(), genBefore + 1);
    assert.equal(tokenValid(restricted.token), false);
    assert.equal(tokenValid(outsider.token), false);
  } finally {
    rt.close();
  }
});

test("allowedOrigins ['*'] permits legal cross-origin writes without credentials and default config still blocks evil origins (P2-1)", async () => {
  const strict = createRuntime();
  const wildcard = createRuntime({ allowedOrigins: ["*"] });
  try {
    const evil = "https://evil.example";
    const denied = await call(strict.rt, {
      method: "POST",
      url: "/api/v3/tasks",
      headers: { origin: evil, "content-type": "application/json" },
      body: { taskId: "t-origin-denied", title: "denied" },
    });
    assert.equal(denied.state.status, 403);
    assert.equal(denied.json().code, "ORIGIN_FORBIDDEN");
    assert.equal(denied.state.headers["access-control-allow-origin"], undefined);

    const allowed = await call(wildcard.rt, {
      method: "POST",
      url: "/api/v3/tasks",
      headers: { origin: evil, "content-type": "application/json" },
      body: { taskId: "t-origin-wildcard", title: "allowed" },
    });
    assert.equal(allowed.state.status, 201, allowed.state.body);
    assert.equal(allowed.state.headers["access-control-allow-origin"], evil);
    assert.equal(allowed.state.headers["access-control-allow-credentials"], undefined);
    assert.equal(allowed.state.headers["vary"], "Origin");

    // Opaque "null" and malformed Origin values are never legal, even under "*".
    for (const bad of ["null", "not an origin"]) {
      const res = await call(wildcard.rt, {
        method: "POST",
        url: "/api/v3/tasks",
        headers: { origin: bad, "content-type": "application/json" },
        body: { taskId: `t-origin-bad-${bad.length}`, title: "bad" },
      });
      assert.equal(res.state.status, 403, bad);
      assert.equal(res.json().code, "ORIGIN_FORBIDDEN", bad);
    }

    // Legacy helper semantics match v3 for legal origins when "*" is configured.
    const { isAllowedLegacyOrigin } = await import("../server.mjs");
    for (const origin of ["https://partner.example", "http://localhost:5173", "t3code://app"]) {
      assert.equal(isAllowedLegacyOrigin(origin, ["*"]), true, origin);
      const res = await call(wildcard.rt, {
        method: "POST",
        url: "/api/v3/tasks",
        headers: { origin, "content-type": "application/json" },
        body: { taskId: `t-origin-${origin.length}-${origin.charCodeAt(0)}`, title: "ok" },
      });
      assert.equal(res.state.status, 201, `${origin}: ${res.state.body}`);
    }
  } finally {
    strict.rt.close();
    wildcard.rt.close();
  }
});

test("unfreeze rejects allowed approvals of another kind (403 APPROVAL_KIND_MISMATCH) and hides them from kanban (P2-4)", async () => {
  const { rt } = createRuntime();
  try {
    await createFrozenTask(rt, "t-kind");
    const wrongPending = createTaskApproval(rt, "t-kind", { kind: "some.other.kind" });
    const boardPending = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    assert.equal(
      findTask(boardPending, "t-kind").task.pendingApprovalId,
      null,
      "wrong-kind pending approval must not drive the board",
    );
    allowOnce(rt, wrongPending.approvalId);

    const boardAllowed = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    assert.equal(
      findTask(boardAllowed, "t-kind").task.allowedApprovalId,
      null,
      "wrong-kind allowed approval must not appear on the board",
    );

    const rejected = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-kind/unfreeze",
      body: { approvalId: wrongPending.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(rejected.state.status, 403, rejected.state.body);
    assert.equal(rejected.json().code, "APPROVAL_KIND_MISMATCH");
    assert.equal(rt.taskGraph.getTask("t-kind").decision_status, "frozen");
    assert.equal(
      rt.approvals.getApproval(wrongPending.approvalId).consumedAtMs,
      null,
      "wrong-kind approval must not be consumed",
    );

    // A proper task.unfreeze approval still drives the board and unfreezes.
    const good = createTaskApproval(rt, "t-kind", { kind: "task.unfreeze" });
    allowOnce(rt, good.approvalId);
    const boardGood = (await call(rt, { method: "GET", url: "/api/v3/kanban" })).json();
    assert.equal(findTask(boardGood, "t-kind").task.allowedApprovalId, good.approvalId);
    const ok = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-kind/unfreeze",
      body: { approvalId: good.approvalId, humanActor: { id: "h", role: "operator-ui" } },
    });
    assert.equal(ok.state.status, 200, ok.state.body);
    assert.equal(ok.json().task.decision_status, "open");
  } finally {
    rt.close();
  }
});

test("group room @Bot mentions auto-register the bot and drain real replies back into the room (incl. multi-hop LoopGuard)", async () => {
  const executed = [];
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ member, message, contextText }) => {
      executed.push({
        memberId: member.memberId,
        botId: member.botId,
        content: message?.content ?? "",
        contextText: contextText ?? "",
      });
      const captainTurns = executed.filter((e) => e.memberId === "m-captain").length;
      const builderTurns = executed.filter((e) => e.memberId === "m-builder").length;
      if (member.memberId === "m-captain") {
        return captainTurns === 1
          ? {
              replyText: "@Builder start build",
              model: "test-model",
              usage: { costUsd: 0.05, inputTokens: 12, outputTokens: 8 },
            }
          : { replyText: "@Builder step three" };
      }
      if (member.memberId === "m-builder") {
        return builderTurns === 1
          ? { replyText: "@Captain build step two" }
          : { replyText: "@Captain step four" };
      }
      return null;
    },
  });
  try {
    // Sanity: v3_bots is empty before anyone is added to a room.
    assert.equal(Number(rt.store.db.prepare("SELECT COUNT(*) AS c FROM v3_bots").get().c), 0);

    const roomRes = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-wake", maxAgentHops: 10, allowAgentMentions: true },
    });
    assert.equal(roomRes.state.status, 201, roomRes.state.body);

    // Add members whose botIds are NOT registered in v3_bots → auto-registration.
    const addCaptain = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-wake/members",
      body: {
        memberId: "m-captain",
        threadId: "t-captain",
        botId: "bot:captain",
        displayName: "Captain",
        handle: "captain",
        roleSnapshot: "captain",
      },
    });
    assert.equal(addCaptain.state.status, 201, addCaptain.state.body);
    assert.equal(addCaptain.json().botRegistered, true, "member route must auto-register the bot");
    const addBuilder = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-wake/members",
      body: {
        memberId: "m-builder",
        threadId: "t-builder",
        botId: "bot:builder",
        displayName: "Builder",
        handle: "builder",
        roleSnapshot: "builder",
      },
    });
    assert.equal(addBuilder.state.status, 201, addBuilder.state.body);

    const bots = (await call(rt, { method: "GET", url: "/api/v3/bots" })).json().bots;
    assert.deepEqual(bots.map((b) => b.botId).sort(), ["bot:builder", "bot:captain"]);
    const captainBot = bots.find((b) => b.botId === "bot:captain");
    assert.equal(captainBot.name, "Captain");
    assert.equal(captainBot.role, "captain");
    assert.equal(captainBot.status, "ready");

    // Human mentions @Captain → wake queued for the (now registered) bot + executor active.
    const post = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-wake/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Captain please coordinate" },
    });
    assert.equal(post.state.status, 201, post.state.body);
    const postJson = post.json();
    assert.equal(postJson.executorActive, true);
    assert.equal(postJson.wakeupsQueued.length, 1);
    assert.equal(postJson.wakeupsQueued[0].botId, "bot:captain");
    assert.equal(postJson.wakeupsQueued[0].decision, "proceed");
    assert.ok(postJson.wakeupsQueued[0].runId);
    assert.ok(postJson.wakeupsQueued[0].wakeId);

    await rt.whenIdle();

    // Room maxAgentHops=10 (no longer hard-capped at 4) allows Captain's 5th
    // turn; LoopGuard's duplicate detection then suppresses its repeated
    // "@Builder step three" mention, stopping the chain without a 6th wake.
    assert.deepEqual(
      executed.map((e) => e.memberId),
      ["m-captain", "m-builder", "m-captain", "m-builder", "m-captain"],
    );
    assert.match(executed[0].contextText, /Alice: @Captain please coordinate/);
    assert.match(
      executed[1].contextText,
      /Captain: @Builder start build/,
      "next hop receives incremental context",
    );

    const msgs = (await call(rt, { method: "GET", url: "/api/v3/rooms/room-wake/messages" })).json()
      .messages;
    const agentMsgs = msgs.filter((m) => m.senderType === "agent");
    assert.equal(
      agentMsgs.length,
      5,
      "each bot reply must be posted back into group_room_messages",
    );
    assert.deepEqual(
      agentMsgs.map((m) => [m.senderName, m.hopCount]),
      [
        ["Captain", 1],
        ["Builder", 2],
        ["Captain", 3],
        ["Builder", 4],
        ["Captain", 5],
      ],
    );
    assert.equal(agentMsgs[0].senderMemberId, "m-captain");
    assert.equal(agentMsgs[0].content, "@Builder start build");
    assert.equal(agentMsgs[3].content, "@Captain step four");
    assert.equal(agentMsgs[3].metadata.botId, "bot:builder");

    const wakeCount = Number(
      rt.store.db
        .prepare("SELECT COUNT(*) AS c FROM wakeup_requests WHERE payload_json LIKE '%room-wake%'")
        .get().c,
    );
    assert.equal(
      wakeCount,
      5,
      "LoopGuard duplicate detection intercepts the repeated 5th-hop mention",
    );
    const runs = rt.store.db.prepare("SELECT status FROM bot_runs").all();
    assert.equal(runs.length, 5);
    assert.ok(
      runs.every((r) => r.status === "succeeded"),
      JSON.stringify(runs),
    );

    // Usage from the executor is accounted against the bot budget ledger.
    const cost = rt.store.db
      .prepare(
        "SELECT COALESCE(SUM(cost_cents), 0) AS c, COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o FROM cost_events WHERE bot_id = 'bot:captain'",
      )
      .get();
    assert.equal(Number(cost.c), 5, "0.05 USD → 5 cents");
    assert.equal(Number(cost.i), 12);
    assert.equal(Number(cost.o), 8);

    // Room-level max_agent_hops=1 pauses the relay after the first bot reply.
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-hop1", maxAgentHops: 1, allowAgentMentions: true },
    });
    for (const [memberId, threadId, botId, displayName, handle] of [
      ["m-captain", "t-captain", "bot:captain", "Captain", "captain"],
      ["m-builder", "t-builder", "bot:builder", "Builder", "builder"],
    ]) {
      const added = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-hop1/members",
        body: { memberId, threadId, botId, displayName, handle },
      });
      assert.equal(added.state.status, 201, added.state.body);
    }
    const beforeHop1 = executed.length;
    const hop1Post = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-hop1/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Captain again please" },
    });
    assert.equal(hop1Post.state.status, 201, hop1Post.state.body);
    await rt.whenIdle();
    assert.equal(
      executed.length,
      beforeHop1 + 1,
      "relay pause at max_agent_hops must block the next hop",
    );
    const hop1Room = (await call(rt, { method: "GET", url: "/api/v3/rooms/room-hop1" })).json();
    assert.equal(hop1Room.relayPaused, true);
    assert.equal(hop1Room.relayPauseReason, "max_agent_hops");

    // A member row inserted directly into SQLite (bypassing the member route) is
    // STILL auto-registered inside enqueueRoomWakeups — the wake is never dropped.
    rt.store.db
      .prepare(
        `INSERT INTO group_room_members
           (room_id, member_id, host_id, thread_id, bot_id, display_name, handle, role_snapshot,
            power_level, status, joined_at_seq, created_at_ms, updated_at_ms)
         VALUES ('room-hop1', 'm-ghost', 'local', 't-ghost', 'bot:ghost', 'Ghost', 'ghost', '', 0, 'active', 1, 0, 0)`,
      )
      .run();
    const ghostPost = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-hop1/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Ghost are you there?" },
    });
    assert.equal(ghostPost.state.status, 201, ghostPost.state.body);
    assert.equal(ghostPost.json().wakeupsQueued.length, 1);
    assert.equal(ghostPost.json().wakeupsQueued[0].botId, "bot:ghost");
    assert.equal(ghostPost.json().wakeupsQueued[0].decision, "proceed");
    await rt.whenIdle();
    assert.equal(executed.length, beforeHop1 + 2);
    assert.equal(executed[executed.length - 1].memberId, "m-ghost");
    assert.ok(
      rt.store.db.prepare("SELECT bot_id FROM v3_bots WHERE bot_id = 'bot:ghost'").get(),
      "enqueueRoomWakeups must auto-register unregistered room bots",
    );
  } finally {
    rt.close();
  }
});

test("room wakeup executor stays silent on null reply and survives executor failures without stuck runs", async () => {
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ member }) => {
      if (member.memberId === "m-boom") throw new Error("llm unavailable");
      return null;
    },
  });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-silent", maxAgentHops: 4 },
    });
    for (const [memberId, threadId, botId, displayName] of [
      ["m-quiet", "t-q", "bot:quiet", "Quiet"],
      ["m-boom", "t-x", "bot:boom", "Boom"],
    ]) {
      const added = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-silent/members",
        body: { memberId, threadId, botId, displayName, handle: memberId },
      });
      assert.equal(added.state.status, 201, added.state.body);
    }
    const quiet = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-silent/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Quiet hello" },
    });
    assert.equal(quiet.state.status, 201);
    const boom = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-silent/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Boom hello" },
    });
    assert.equal(boom.state.status, 201);
    await rt.whenIdle();
    const msgs = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/room-silent/messages" })
    ).json().messages;
    assert.equal(
      msgs.filter((m) => m.senderType === "agent").length,
      0,
      "no reply posted when executor returns null or throws",
    );
    const runs = rt.store.db
      .prepare("SELECT bot_id, status FROM bot_runs ORDER BY bot_id ASC")
      .all()
      .map((r) => ({ bot_id: r.bot_id, status: r.status }));
    assert.deepEqual(runs, [
      { bot_id: "bot:boom", status: "failed" },
      { bot_id: "bot:quiet", status: "succeeded" },
    ]);
  } finally {
    rt.close();
  }
});

test("enableBackgroundLoops reaps boot orphans, ticks maintenance each interval and close() clears the timer", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-v3-bg-"));
  const dbPath = path.join(dir, "v3.sqlite");
  let clock = 1_800_000_000_000;
  try {
    const rt1 = createV3Runtime({ dbPath, authMode: "permissive", now: () => clock });
    try {
      rt1.ensureBotRegistered({ botId: "bot:bg", name: "BG", role: "worker" });
      rt1.store.db
        .prepare(
          `INSERT INTO bot_runs (run_id, bot_id, status, attempt, pid, signal_coverage, created_at_ms, updated_at_ms)
           VALUES ('run-orphan', 'bot:bg', 'running', 1, 999999, 'partial', ?, ?)`,
        )
        .run(clock, clock);
    } finally {
      rt1.close();
    }

    const rt2 = createV3Runtime({
      dbPath,
      authMode: "permissive",
      now: () => clock,
      enableBackgroundLoops: true,
      backgroundLoopIntervalMs: 25,
    });
    try {
      const orphan = rt2.store.db
        .prepare("SELECT status, cancel_reason FROM bot_runs WHERE run_id = 'run-orphan'")
        .get();
      assert.equal(orphan.status, "failed", "boot orphan reap must run at startup");
      assert.equal(orphan.cancel_reason, "orphan_reaped_on_boot");

      // Seed one item per maintenance tick (synchronously, before the first interval fires):
      // 1. expired in_progress lease
      rt2.taskGraph.createTask({ taskId: "t-lease", title: "leased task" });
      const claimed = rt2.taskGraph.claimTask("t-lease", { workerId: "w1", leaseMs: 1_000 });
      assert.equal(claimed.claim_epoch, 1);
      // 2. budget-flagged running run
      rt2.store.db
        .prepare(
          `INSERT INTO bot_runs (run_id, bot_id, status, attempt, signal_coverage, cancel_requested_at_ms, cancel_reason, started_at_ms, created_at_ms, updated_at_ms)
           VALUES ('run-flagged', 'bot:bg', 'running', 1, 'partial', ?, 'budget_hard_stop', ?, ?, ?)`,
        )
        .run(clock, clock, clock, clock);
      // 3. due routine
      rt2.routines.upsertRoutine({
        routineId: "rt-bg",
        botId: "bot:bg",
        title: "BG Routine",
        prompt: "Check health",
        scheduleKind: "interval",
        scheduleExpr: "60",
        concurrencyPolicy: "always_enqueue",
        nextRunAtMs: clock,
      });
      // Expire the lease.
      clock += 5_000;

      // Wait until each maintenance subsystem has run at least once.
      const deadline = Date.now() + 2_000;
      const done = () => {
        const task = rt2.taskGraph.getTask("t-lease");
        const flagged = rt2.store.db
          .prepare("SELECT status FROM bot_runs WHERE run_id = 'run-flagged'")
          .get();
        const routine = rt2.store.db
          .prepare("SELECT next_run_at_ms FROM v3_routines WHERE routine_id = 'rt-bg'")
          .get();
        return (
          task.status === "prepared" &&
          flagged?.status === "cancelled" &&
          Number(routine?.next_run_at_ms) > clock
        );
      };
      while (!done() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(
        done(),
        "background loop must run watchdog/routines/lease/budget maintenance on its interval",
      );

      const reclaimed = rt2.taskGraph.getTask("t-lease");
      assert.equal(reclaimed.status, "prepared");
      assert.equal(reclaimed.assignee, null);
      assert.equal(reclaimed.claim_epoch, 2, "reclaim fences zombies with a fresh claim epoch");
      const routineRuns = Number(
        rt2.store.db
          .prepare("SELECT COUNT(*) AS c FROM v3_routine_runs WHERE routine_id = 'rt-bg'")
          .get().c,
      );
      assert.ok(routineRuns >= 1, "due routine must tick");

      // close() clears the maintenance interval (and is idempotent).
      const realClearInterval = globalThis.clearInterval;
      let cleared = 0;
      globalThis.clearInterval = (handle) => {
        cleared += 1;
        return realClearInterval(handle);
      };
      try {
        rt2.close();
        rt2.close();
      } finally {
        globalThis.clearInterval = realClearInterval;
      }
      assert.equal(cleared, 1, "close() must clearInterval exactly once");
    } finally {
      rt2.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("wiring status is honest: unwired by default, active when executors and loops are configured", async () => {
  const plain = createRuntime();
  try {
    const status = (await call(plain.rt, { method: "GET", url: "/api/v3/status" })).json();
    assert.equal(status.subsystems.groupRooms, true, "legacy boolean subsystems stay intact");
    assert.equal(status.subsystems.watchdog, true);
    assert.deepEqual(status.wiringStatus, {
      groupRoomExecutor: "unwired",
      memoryDreamLlm: "unwired",
      backgroundLoops: "disabled",
      a2aExecutor: "protocol_only",
      multiImDispatcher: "protocol_only",
      deliveryLedger: "legacy_outbox_active",
      lineageAndCheckpointer: "protocol_only",
    });
  } finally {
    plain.rt.close();
  }

  const wired = createRuntime({
    executeRoomWakeup: async () => null,
    executeMemoryDream: async () => ({}),
    enableBackgroundLoops: true,
    backgroundLoopIntervalMs: 60_000,
  });
  try {
    const status = (await call(wired.rt, { method: "GET", url: "/api/v3/status" })).json();
    assert.equal(status.wiringStatus.groupRoomExecutor, "active");
    assert.equal(status.wiringStatus.memoryDreamLlm, "active");
    assert.equal(status.wiringStatus.backgroundLoops, "active");
    assert.equal(status.wiringStatus.a2aExecutor, "protocol_only");
  } finally {
    wired.rt.close();
  }
});

test("POST /api/v3/memory/dream uses executeMemoryDream when wired and honestly skips when unwired", async () => {
  const { createIncrementalMessageStore } = await import("./syncAndPerf.mjs");

  const unwired = createRuntime();
  try {
    const before = unwired.rt.memory.getCursor("bot:dream");
    const res = await call(unwired.rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: { botKey: "bot:dream", trigger: "manual" },
    });
    assert.equal(res.state.status, 200, res.state.body);
    const json = res.json();
    assert.equal(json.skipped, true);
    assert.equal(json.reason, "dream_llm_unconfigured");
    assert.deepEqual(
      unwired.rt.memory.getCursor("bot:dream"),
      before,
      "unwired dream must not move the cursor",
    );
    const runCount = Number(
      unwired.rt.store.db.prepare("SELECT COUNT(*) AS c FROM memory_consolidation_runs").get().c,
    );
    assert.equal(runCount, 0, "no consolidation run may be recorded when nothing ran");
  } finally {
    unwired.rt.close();
  }

  const dreamCalls = [];
  let messageStore = null;
  const wired = createRuntime({
    syncAndPerf: (runtime) => {
      messageStore = createIncrementalMessageStore({ store: runtime.store });
      return { messageStore };
    },
    executeMemoryDream: async (input) => {
      dreamCalls.push(input);
      return {
        plan: {
          adds: [
            {
              subject: "user",
              predicate: "timezone",
              value: "Asia/Shanghai",
              factText: "用户所在时区为 Asia/Shanghai",
              sourceRef: `dream:${input.messages[input.messages.length - 1]?.messageId ?? "none"}`,
            },
          ],
        },
      };
    },
  });
  try {
    messageStore.appendMessage({
      botKey: "bot:dream",
      messageId: "m1",
      role: "user",
      content: "I live in Shanghai",
    });
    messageStore.appendMessage({
      botKey: "bot:dream",
      messageId: "m2",
      role: "assistant",
      content: "Noted!",
    });

    const res = await call(wired.rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: { botKey: "bot:dream", trigger: "manual" },
    });
    assert.equal(res.state.status, 200, res.state.body);
    const json = res.json();
    assert.notEqual(json.skipped, true);
    assert.equal(json.dreamLlm, "active");
    assert.equal(dreamCalls.length, 1);
    assert.deepEqual(
      dreamCalls[0].messages.map((m) => m.content),
      ["I live in Shanghai", "Noted!"],
    );
    assert.deepEqual(
      dreamCalls[0].messages.map((m) => m.messageId),
      ["m1", "m2"],
    );
    assert.equal(dreamCalls[0].namespace, "private:bot:dream");
    assert.equal(json.factsAdded, 1, `dream should land the planned fact: ${res.state.body}`);

    const facts = wired.rt.memory.queryActiveFacts({
      namespace: "private:bot:dream",
      query: "",
      limit: 10,
    });
    assert.equal(facts.length, 1);
    assert.equal(facts[0].value, "Asia/Shanghai");
    const cursor = wired.rt.memory.getCursor("bot:dream");
    assert.equal(cursor.last_compacted_message_id, "m2");
  } finally {
    wired.rt.close();
  }
});

test("task transition / heartbeat and file-reservation release routes are mounted", async () => {
  const { rt } = createRuntime();
  try {
    const created = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks",
      body: { taskId: "t-route", title: "route task" },
    });
    assert.equal(created.state.status, 201, created.state.body);

    // transition: new tasks start in planned → prepared via the explicit state machine.
    const taskRow = rt.taskGraph.getTask("t-route");
    assert.equal(taskRow.status, "planned", "new tasks start in planned");
    const bad = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/transition",
      body: { status: "not_a_real_status" },
    });
    assert.equal(bad.state.status, 409, bad.state.body);
    assert.equal(bad.json().code, "INVALID_TRANSITION");

    let tr = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/transition",
      body: { status: "prepared", note: "promote", expectedRowVersion: taskRow.row_version },
    });
    assert.equal(tr.state.status, 200, tr.state.body);
    assert.equal(tr.json().task.status, "prepared");
    assert.equal(tr.json().task.row_version, taskRow.row_version + 1);

    // version fence: stale expectedRowVersion → 409 VERSION_MISMATCH, current version succeeds.
    const stale = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/transition",
      body: { status: "assigned", expectedRowVersion: taskRow.row_version },
    });
    assert.equal(stale.state.status, 409);
    assert.equal(stale.json().code, "VERSION_MISMATCH");
    tr = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/transition",
      body: { status: "assigned" },
    });
    assert.equal(tr.state.status, 200, tr.state.body);
    assert.equal(tr.json().task.status, "assigned");

    // claim (via engine) then heartbeat through the route.
    const claimed = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/claim",
      body: { workerId: "worker-1", leaseMs: 5_000 },
    });
    assert.equal(claimed.state.status, 200, claimed.state.body);
    const claimedTask = claimed.json().task;

    const hbBad = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/heartbeat",
      body: { workerId: "someone-else", expectedClaimEpoch: claimedTask.claim_epoch },
    });
    assert.equal(hbBad.state.status, 409, hbBad.state.body);
    const hb = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks/t-route/heartbeat",
      body: { workerId: "worker-1", expectedClaimEpoch: claimedTask.claim_epoch, leaseMs: 9_000 },
    });
    assert.equal(hb.state.status, 200, hb.state.body);
    assert.equal(hb.json().task.assignee, "worker-1");
    assert.ok(hb.json().task.lease_expires_at_ms >= claimedTask.lease_expires_at_ms + 4_000);

    // file reservation create → DELETE release.
    const resv = await call(rt, {
      method: "POST",
      url: "/api/v3/reservations",
      body: { projectId: "proj-1", holderId: "worker-1", pathPattern: "src/**", reason: "edit" },
    });
    assert.equal(resv.state.status, 201, resv.state.body);
    const reservationId = resv.json().reservationId;
    assert.ok(reservationId);
    const released = await call(rt, {
      method: "DELETE",
      url: `/api/v3/file-reservations/${encodeURIComponent(reservationId)}?holderId=worker-1`,
    });
    assert.equal(released.state.status, 200, released.state.body);
    assert.equal(released.json().released, true);
    assert.equal(released.json().reservation.reservationId, reservationId);
    assert.ok(released.json().reservation.releasedAtMs != null);
    const active = (
      await call(rt, { method: "GET", url: "/api/v3/reservations?projectId=proj-1" })
    ).json();
    assert.equal(active.count, 0);

    // Unknown reservation → 404; wrong holder without force → 409.
    const missing = await call(rt, {
      method: "DELETE",
      url: "/api/v3/file-reservations/res_does_not_exist?holderId=worker-1",
    });
    assert.equal(missing.state.status, 404, missing.state.body);
    const resv2 = await call(rt, {
      method: "POST",
      url: "/api/v3/reservations",
      body: { projectId: "proj-1", holderId: "worker-2", pathPattern: "lib/**", reason: "edit" },
    });
    const wrongHolder = await call(rt, {
      method: "DELETE",
      url: `/api/v3/file-reservations/${encodeURIComponent(resv2.json().reservationId)}?holderId=worker-1`,
    });
    assert.equal(wrongHolder.state.status, 409, wrongHolder.state.body);
  } finally {
    rt.close();
  }
});

test("permissive human-actor guard: external anonymous unfreeze/decide is 403, loopback and Tailscale CGNAT pass", async () => {
  const { rt } = createRuntime(); // permissive auth mode
  try {
    const setupPending = async (taskId) => {
      await createFrozenTask(rt, taskId);
      const approval = createTaskApproval(rt, taskId);
      allowOnce(rt, approval.approvalId);
      return approval;
    };
    const unfreeze = (taskId, approvalId, remoteAddress) =>
      call(rt, {
        method: "POST",
        url: `/api/v3/tasks/${taskId}/unfreeze`,
        remoteAddress,
        body: { approvalId, humanActor: { id: "spoof", role: "human" } },
      });

    // 1) External public IP anonymous caller → 403 HUMAN_ACTOR_REQUIRED, approval untouched.
    const a1 = await setupPending("t-ext");
    const ext = await unfreeze("t-ext", a1.approvalId, "203.0.113.9");
    assert.equal(ext.state.status, 403, ext.state.body);
    assert.equal(ext.json().code, "HUMAN_ACTOR_REQUIRED");
    assert.equal(rt.taskGraph.getTask("t-ext").decision_status, "frozen");
    assert.equal(rt.approvals.getApproval(a1.approvalId).consumedAtMs, null);

    // 2) IPv6-mapped external address is also refused (not CGNAT / loopback).
    const ext6 = await unfreeze("t-ext", a1.approvalId, "::ffff:203.0.113.9");
    assert.equal(ext6.state.status, 403, ext6.state.body);
    assert.equal(ext6.json().code, "HUMAN_ACTOR_REQUIRED");

    // 3) Loopback (local dashboard) → allowed.
    const local = await unfreeze("t-ext", a1.approvalId, "127.0.0.1");
    assert.equal(local.state.status, 200, local.state.body);
    assert.equal(local.json().task.decision_status, "open");

    // 4) Tailscale CGNAT peers (Mac mini Client 100.64.0.11, MacBook 100.64.0.12) → allowed.
    for (const [taskId, tailscaleIp] of [
      ["t-ts-client", "100.64.0.11"],
      ["t-ts-macbook", "100.64.0.12"],
      ["t-ts-mapped", "::ffff:100.64.0.7"],
    ]) {
      const approval = await setupPending(taskId);
      const ok = await unfreeze(taskId, approval.approvalId, tailscaleIp);
      assert.equal(ok.state.status, 200, `${tailscaleIp}: ${ok.state.body}`);
      assert.equal(ok.json().task.decision_status, "open");
    }

    // 5) Outside CGNAT (100.128.x is public, not Tailscale) → refused.
    const aBoundary = await setupPending("t-cgnat-edge");
    const outOfRange = await unfreeze("t-cgnat-edge", aBoundary.approvalId, "100.128.0.1");
    assert.equal(outOfRange.state.status, 403, outOfRange.state.body);
    assert.equal(outOfRange.json().code, "HUMAN_ACTOR_REQUIRED");
    const inRange = await unfreeze("t-cgnat-edge", aBoundary.approvalId, "100.127.255.254");
    assert.equal(inRange.state.status, 200, inRange.state.body);

    // 6) decideApproval: external anonymous → 403; Tailscale → 200.
    const mkApproval = () =>
      rt.approvals.createApproval({
        kind: "deploy",
        botKey: "bot:alpha",
        sourceSessionKey: "sess:alpha",
        actionPayload: { target: "prod" },
        presentation: { title: "deploy?" },
      });
    const decision1 = mkApproval();
    const decideExternal = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(decision1.approvalId)}/decide`,
      remoteAddress: "203.0.113.77",
      body: { decision: "allow-once", resolvedBy: "spoof", resolvedRole: "human" },
    });
    assert.equal(decideExternal.state.status, 403, decideExternal.state.body);
    assert.equal(decideExternal.json().code, "HUMAN_ACTOR_REQUIRED");
    assert.equal(rt.approvals.getApproval(decision1.approvalId).status, "pending");

    // Machine role self-reporting as human in permissive mode → 403.
    const decision2 = mkApproval();
    const decideMachine = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(decision2.approvalId)}/decide`,
      remoteAddress: "100.64.0.11",
      body: { decision: "allow-once", resolvedRole: "env-worker" },
    });
    assert.equal(decideMachine.state.status, 403, decideMachine.state.body);
    assert.equal(decideMachine.json().code, "HUMAN_ACTOR_REQUIRED");
    assert.equal(rt.approvals.getApproval(decision2.approvalId).status, "pending");

    const decideTailnet = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(decision1.approvalId)}/decide`,
      remoteAddress: "100.64.0.11",
      body: { decision: "allow-once", resolvedBy: "operator-local", resolvedRole: "operator-ui" },
    });
    assert.equal(decideTailnet.state.status, 200, decideTailnet.state.body);
    assert.equal(rt.approvals.getApproval(decision1.approvalId).status, "allowed");

    // 7) Authenticated machine principals are refused on decide even from loopback.
    const worker = seedDevice(rt, {
      token: "tok-decide-worker",
      role: "env-worker",
      allowedBots: ["*"],
      label: "worker",
    });
    const decision3 = mkApproval();
    const decideWorker = await call(rt, {
      method: "POST",
      url: `/api/v3/approvals/${encodeURIComponent(decision3.approvalId)}/decide`,
      headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
      body: { decision: "allow-once", resolvedRole: "human" },
    });
    assert.equal(decideWorker.state.status, 403, decideWorker.state.body);
    // Authenticated machine role is blocked by the ACL (FORBIDDEN) before the handler's HUMAN_ACTOR_REQUIRED check.
    assert.ok(
      ["FORBIDDEN", "HUMAN_ACTOR_REQUIRED"].includes(decideWorker.json().code),
      `unexpected rejection code: ${decideWorker.json().code}`,
    );
    assert.equal(rt.approvals.getApproval(decision3.approvalId).status, "pending");
  } finally {
    rt.close();
  }
});

test("DELETE /api/v3/bots/:botKey/messages clears incremental messages via clearBotMessages", async () => {
  const { createIncrementalMessageStore } = await import("./syncAndPerf.mjs");
  let messageStore = null;
  const { rt } = createRuntime({
    syncAndPerf: (runtime) => {
      messageStore = createIncrementalMessageStore({ store: runtime.store });
      return { messageStore };
    },
  });
  try {
    messageStore.appendMessage({
      botKey: "bot:k3",
      messageId: "m1",
      role: "assistant",
      content: "one",
    });
    messageStore.appendMessage({
      botKey: "bot:k3",
      messageId: "m2",
      role: "assistant",
      content: "two",
    });
    messageStore.appendMessage({
      botKey: "bot:other",
      messageId: "o1",
      role: "assistant",
      content: "keep",
    });
    const before = (
      await call(rt, { method: "GET", url: "/api/v3/bots/bot%3Ak3/messages/delta" })
    ).json();
    assert.equal(before.latestSeq, 2);

    const cleared = await call(rt, { method: "DELETE", url: "/api/v3/bots/bot%3Ak3/messages" });
    assert.equal(cleared.state.status, 200, cleared.state.body);
    assert.equal(cleared.json().deleted, 2);

    const after = (
      await call(rt, { method: "GET", url: "/api/v3/bots/bot%3Ak3/messages/delta" })
    ).json();
    assert.equal(after.latestSeq, 0);
    assert.deepEqual(after.messages, []);
    // Other bots are untouched.
    const other = (
      await call(rt, { method: "GET", url: "/api/v3/bots/bot%3Aother/messages/delta" })
    ).json();
    assert.equal(other.latestSeq, 1);

    // Legacy-shaped path (`/api/bots/:botKey/messages`) is routed to the same clearer.
    const legacy = await call(rt, { method: "DELETE", url: "/api/bots/bot%3Aother/messages" });
    assert.equal(legacy.state.status, 200, legacy.state.body);
    assert.equal(legacy.json().deleted, 1);
  } finally {
    rt.close();
  }
});

test("room wakeup budget pre-flight blocks capped bots (no executor call) while uncapped bots pass", async () => {
  const calls = [];
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ botId }) => {
      calls.push(botId);
      return { replyText: "ok" };
    },
  });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-budget", maxAgentHops: 4 },
    });
    // Capped bot: daily cap 30 cents, already 10 cents spent today → 10 + 25 default reserve > 30.
    const capped = await call(rt, {
      method: "POST",
      url: "/api/v3/bots",
      body: { botId: "bot:capped", name: "Capped", role: "worker", dailyBudgetCents: 30 },
    });
    assert.equal(capped.state.status, 201, capped.state.body);
    const firstCost = rt.budget.recordCostAndCheckHardStop({ botId: "bot:capped", costCents: 10 });
    assert.equal(firstCost.hardStopTriggered, false, "bot is still ready before the reserve check");
    // Uncapped bot: no budget limits → always allowed.
    const uncapped = await call(rt, {
      method: "POST",
      url: "/api/v3/bots",
      body: { botId: "bot:uncapped", name: "Uncapped", role: "worker" },
    });
    assert.equal(uncapped.state.status, 201, uncapped.state.body);

    // Adding members auto-registers (idempotent) without clobbering existing status/budgets.
    for (const [memberId, botId, displayName] of [
      ["m-capped", "bot:capped", "Capped"],
      ["m-uncapped", "bot:uncapped", "Uncapped"],
    ]) {
      const added = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-budget/members",
        body: { memberId, threadId: `t-${memberId}`, botId, displayName, handle: memberId },
      });
      assert.equal(added.state.status, 201, added.state.body);
    }
    const cappedBot = (await call(rt, { method: "GET", url: "/api/v3/bots" }))
      .json()
      .bots.find((b) => b.botId === "bot:capped");
    assert.equal(cappedBot.dailyBudgetCents, 30, "auto-registration must not reset budgets");

    const post = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-budget/messages",
      body: {
        senderType: "human",
        senderName: "Alice",
        content: "@Capped @Uncapped report please",
      },
    });
    assert.equal(post.state.status, 201, post.state.body);
    assert.equal(post.json().wakeupsQueued.length, 2);
    await rt.whenIdle();

    assert.deepEqual(calls, ["bot:uncapped"], "budget-blocked bot must not invoke the executor");
    const runs = rt.store.db
      .prepare("SELECT bot_id, status FROM bot_runs ORDER BY bot_id")
      .all()
      .map((r) => ({ bot_id: r.bot_id, status: r.status }));
    assert.deepEqual(runs, [
      { bot_id: "bot:capped", status: "failed" },
      { bot_id: "bot:uncapped", status: "succeeded" },
    ]);
    const cappedRow = rt.store.db
      .prepare("SELECT status FROM v3_bots WHERE bot_id = 'bot:capped'")
      .get();
    assert.equal(cappedRow.status, "paused_budget");
    const msgs = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/room-budget/messages" })
    ).json().messages;
    assert.equal(msgs.filter((m) => m.senderType === "agent").length, 1);
    assert.equal(msgs.find((m) => m.senderType === "agent").senderName, "Uncapped");
  } finally {
    rt.close();
  }
});

test("close() during an in-flight room wakeup drain never throws or touches the closed store", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let rejection = null;
  const onUnhandled = (err) => {
    rejection = err;
  };
  process.on("unhandledRejection", onUnhandled);
  const { rt } = createRuntime({
    executeRoomWakeup: async () => {
      await gate;
      return { replyText: "late reply" };
    },
  });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-close", maxAgentHops: 4 },
    });
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-close/members",
      body: {
        memberId: "m-late",
        threadId: "t-late",
        botId: "bot:late",
        displayName: "Late",
        handle: "late",
      },
    });
    const post = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-close/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Late hello" },
    });
    assert.equal(post.state.status, 201, post.state.body);
    // Let the drain start and park inside executeRoomWakeup, then close the runtime.
    await new Promise((r) => setTimeout(r, 10));
    rt.close();
    release();
    await rt.whenIdle();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(rejection, null, `no unhandled rejection expected: ${rejection}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rt.close();
  }
});

function mockSseRes() {
  const listeners = {};
  const res = mockRes();
  res.writableLength = 0;
  res.bodyChunks = [];
  res.write = function write(chunk) {
    res.state.body += String(chunk ?? "");
    res.bodyChunks.push(String(chunk ?? ""));
    return true;
  };
  res.flushHeaders = function flushHeaders() {};
  res.on = function on(event, fn) {
    (listeners[event] ||= []).push(fn);
  };
  res.destroyCalls = 0;
  res.destroy = function destroy() {
    res.destroyed = true;
    res.destroyCalls += 1;
    for (const fn of listeners.close || []) fn();
  };
  return res;
}

test("PATCH/DELETE /api/v3/rooms/:roomId rename, replyPolicy, maxAgentHops, archive and hard delete", async () => {
  const { rt } = createRuntime();
  try {
    const created = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "r-m2", title: "Old Title", maxAgentHops: 4 },
    });
    assert.equal(created.state.status, 201, created.state.body);

    const patched = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/r-m2",
      body: { title: "New Title", replyPolicy: "leader", maxAgentHops: 2 },
    });
    assert.equal(patched.state.status, 200, patched.state.body);
    const pj = patched.json();
    assert.equal(pj.room.title, "New Title");
    assert.equal(pj.title, "New Title");
    assert.equal(pj.unmentionedPolicy, "leader");
    assert.equal(pj.maxAgentHops, 2);

    // Object replyPolicy form.
    const patched2 = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/r-m2",
      body: { replyPolicy: { unmentionedPolicy: "all", allowAgentMentions: false } },
    });
    assert.equal(patched2.state.status, 200, patched2.state.body);
    assert.equal(patched2.json().unmentionedPolicy, "all");
    assert.equal(patched2.json().allowAgentMentions, false);

    // Invalid values → 400; missing room → 404.
    const badPolicy = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/r-m2",
      body: { replyPolicy: "shout" },
    });
    assert.equal(badPolicy.state.status, 400, badPolicy.state.body);
    const badHops = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/r-m2",
      body: { maxAgentHops: 999 },
    });
    assert.equal(badHops.state.status, 400, badHops.state.body);
    const badTitle = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/r-m2",
      body: { title: "  " },
    });
    assert.equal(badTitle.state.status, 400, badTitle.state.body);
    const missing = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/nope",
      body: { title: "x" },
    });
    assert.equal(missing.state.status, 404, missing.state.body);

    // DELETE archives by default (non-destructive).
    const archived = await call(rt, { method: "DELETE", url: "/api/v3/rooms/r-m2" });
    assert.equal(archived.state.status, 200, archived.state.body);
    const aj = archived.json();
    assert.equal(aj.archived, true);
    assert.equal(aj.deleted, false);
    assert.equal(aj.room.relayPaused, true);
    assert.equal(aj.room.relayPauseReason, "archived");
    assert.equal(
      (await call(rt, { method: "GET", url: "/api/v3/rooms/r-m2" })).state.status,
      200,
      "archived room is still readable",
    );

    // Hard delete removes the room and its rows.
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/r-m2/members",
      body: { memberId: "m1", threadId: "t1", botId: "bot:m1", displayName: "M1", handle: "m1" },
    });
    const hard = await call(rt, { method: "DELETE", url: "/api/v3/rooms/r-m2?hard=true" });
    assert.equal(hard.state.status, 200, hard.state.body);
    assert.equal(hard.json().deleted, true);
    assert.equal(hard.json().archived, false);
    assert.equal((await call(rt, { method: "GET", url: "/api/v3/rooms/r-m2" })).state.status, 404);
    assert.equal(
      Number(
        rt.store.db
          .prepare("SELECT COUNT(*) AS c FROM group_room_members WHERE room_id = 'r-m2'")
          .get().c,
      ),
      0,
    );
    assert.equal(
      (await call(rt, { method: "DELETE", url: "/api/v3/rooms/r-m2" })).state.status,
      404,
    );
  } finally {
    rt.close();
  }
});

test("room wakeup injects ROSTER on every wake, passes roster+message, supports @全体, bills OpenAI token usage and releases reserved_cents", async () => {
  const calls = [];
  const reservedDuringExec = [];
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ runId, member, message, contextText, roster }) => {
      reservedDuringExec.push(
        Number(
          rt.store.db.prepare("SELECT reserved_cents FROM bot_runs WHERE run_id = ?").get(runId)
            ?.reserved_cents ?? 0,
        ),
      );
      calls.push({
        memberId: member.memberId,
        content: message?.content ?? "",
        contextText,
        roster,
      });
      return { replyText: "", usage: { prompt_tokens: 30, completion_tokens: 12, cost_usd: 0.02 } };
    },
  });
  try {
    // Capped bots so the pre-flight reserveBudget path actually reserves cents.
    for (const botId of ["bot:lead", "bot:worker"]) {
      const bot = await call(rt, {
        method: "POST",
        url: "/api/v3/bots",
        body: { botId, name: botId, role: "worker", dailyBudgetCents: 1000 },
      });
      assert.equal(bot.state.status, 201, bot.state.body);
    }
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-m2", maxAgentHops: 4, allowAgentMentions: true },
    });
    for (const [memberId, botId, displayName, handle, roleSnapshot] of [
      ["m-lead", "bot:lead", "Lead", "lead", "captain"],
      ["m-worker", "bot:worker", "Worker", "worker", "builder"],
    ]) {
      const added = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/room-m2/members",
        body: { memberId, threadId: `t-${memberId}`, botId, displayName, handle, roleSnapshot },
      });
      assert.equal(added.state.status, 201, added.state.body);
    }
    // The leader is the first member; set it explicitly through the new PATCH route.
    const leadPatch = await call(rt, {
      method: "PATCH",
      url: "/api/v3/rooms/room-m2",
      body: { leaderMemberId: "m-lead" },
    });
    assert.equal(leadPatch.state.status, 200, leadPatch.state.body);
    assert.equal(leadPatch.json().leaderMemberId, "m-lead");

    // @全体 wakes every active member.
    const broadcast = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-m2/messages",
      body: { senderType: "human", senderName: "Alice", content: "@全体 请汇报进展" },
    });
    assert.equal(broadcast.state.status, 201, broadcast.state.body);
    assert.equal(broadcast.json().wakeupsQueued.length, 2, "@全体 must wake every member");
    assert.deepEqual(broadcast.json().wakeTargets.slice().sort(), ["m-lead", "m-worker"]);
    await rt.whenIdle();

    assert.deepEqual(calls.map((c) => c.memberId).sort(), ["m-lead", "m-worker"]);
    for (const c of calls) {
      assert.equal(c.content, "@全体 请汇报进展", "trigger message is passed to executeRoomWakeup");
      assert.ok(
        Array.isArray(c.roster) && c.roster.length === 2,
        "roster array is passed to executeRoomWakeup",
      );
      const lead = c.roster.find((m) => m.memberId === "m-lead");
      const worker = c.roster.find((m) => m.memberId === "m-worker");
      assert.equal(lead.isLeader, true);
      assert.equal(lead.roleSnapshot, "captain");
      assert.equal(lead.displayName, "Lead");
      assert.equal(lead.handle, "lead");
      assert.equal(worker.roleSnapshot, "builder");
      assert.match(c.contextText, /ROSTER \(leader: @lead\)/);
      assert.match(c.contextText, /Lead \(@lead\) \[m-lead\] role=captain \[leader\]/);
      assert.match(c.contextText, /Worker \(@worker\) \[m-worker\] role=builder/);
    }

    // Reservation happened before execution and was released after drain.
    assert.ok(
      reservedDuringExec.some((v) => v > 0),
      `budget reservation must be held during execution: ${JSON.stringify(reservedDuringExec)}`,
    );
    const reservedAfter = rt.store.db
      .prepare("SELECT COALESCE(SUM(reserved_cents), 0) AS c FROM bot_runs")
      .get().c;
    assert.equal(
      Number(reservedAfter),
      0,
      "reserved_cents must be released after the wakeup drain",
    );

    // OpenAI-style prompt_tokens / completion_tokens are accounted to the budget ledger.
    const cost = rt.store.db
      .prepare(
        "SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o, COALESCE(SUM(cost_cents), 0) AS c FROM cost_events WHERE bot_id = 'bot:lead'",
      )
      .get();
    assert.equal(Number(cost.i), 30, "prompt_tokens → input_tokens");
    assert.equal(Number(cost.o), 12, "completion_tokens → output_tokens");
    assert.equal(Number(cost.c), 2, "cost_usd 0.02 → 2 cents");

    // A second wakeup also receives the ROSTER (injected every time, not version-gated).
    const followUp = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-m2/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Lead follow-up question" },
    });
    assert.equal(followUp.state.status, 201, followUp.state.body);
    await rt.whenIdle();
    const leadCalls = calls.filter((c) => c.memberId === "m-lead");
    assert.equal(leadCalls.length, 2);
    assert.match(
      leadCalls[1].contextText,
      /ROSTER \(leader: @lead\)/,
      "ROSTER must be re-injected on follow-up wakeups",
    );
    assert.ok(Array.isArray(leadCalls[1].roster) && leadCalls[1].roster.length === 2);
  } finally {
    rt.close();
  }
});

test("POST/PATCH/DELETE /api/v3/tasks support initial assignee/description, editing and idempotent archive", async () => {
  const { rt } = createRuntime();
  try {
    const created = await call(rt, {
      method: "POST",
      url: "/api/v3/tasks",
      body: {
        taskId: "t-m2",
        title: "Build feature",
        description: "Long description",
        assigneeBotId: "bot:builder",
        priority: 10,
      },
    });
    assert.equal(created.state.status, 201, created.state.body);
    const cj = created.json();
    assert.equal(cj.task.assignee, "bot:builder");
    assert.equal(cj.task.spec, "Long description");
    assert.equal(cj.task.priority, 10);

    const ready = await call(rt, {
      method: "GET",
      url: "/api/v3/tasks/ready?assignee=bot%3Abuilder",
    });
    assert.deepEqual(
      ready.json().tasks.map((t) => t.task_id),
      ["t-m2"],
      "initial assignee is filterable via /tasks/ready",
    );

    const patched = await call(rt, {
      method: "PATCH",
      url: "/api/v3/tasks/t-m2",
      body: {
        title: "Build feature v2",
        description: "Updated description",
        priority: 5,
        assignee: "bot:reviewer",
      },
    });
    assert.equal(patched.state.status, 200, patched.state.body);
    const pj = patched.json();
    assert.equal(pj.task.title, "Build feature v2");
    assert.equal(pj.task.spec, "Updated description");
    assert.equal(pj.task.priority, 5);
    assert.equal(pj.task.assignee, "bot:reviewer");
    assert.equal(pj.task.row_version, 2);

    const cleared = await call(rt, {
      method: "PATCH",
      url: "/api/v3/tasks/t-m2",
      body: { assignee: null },
    });
    assert.equal(cleared.state.status, 200, cleared.state.body);
    assert.equal(cleared.json().task.assignee, null);
    assert.equal(cleared.json().task.title, "Build feature v2", "unspecified fields untouched");

    const bad = await call(rt, { method: "PATCH", url: "/api/v3/tasks/t-m2", body: { title: "" } });
    assert.equal(bad.state.status, 400, bad.state.body);
    assert.equal(
      (await call(rt, { method: "PATCH", url: "/api/v3/tasks/missing", body: { title: "x" } }))
        .state.status,
      404,
    );

    const deleted = await call(rt, { method: "DELETE", url: "/api/v3/tasks/t-m2" });
    assert.equal(deleted.state.status, 200, deleted.state.body);
    assert.equal(deleted.json().deleted, true);
    assert.equal(deleted.json().task.status, "cancelled");
    // Idempotent on terminal tasks.
    const again = await call(rt, { method: "DELETE", url: "/api/v3/tasks/t-m2" });
    assert.equal(again.state.status, 200, again.state.body);
    assert.equal(again.json().deleted, false);
    assert.equal(again.json().alreadyTerminal, true);
    assert.equal(again.json().task.status, "cancelled");
    // Terminal tasks cannot be edited.
    const editTerminal = await call(rt, {
      method: "PATCH",
      url: "/api/v3/tasks/t-m2",
      body: { title: "nope" },
    });
    assert.equal(editTerminal.state.status, 409, editTerminal.state.body);
    assert.equal(
      (await call(rt, { method: "DELETE", url: "/api/v3/tasks/missing" })).state.status,
      404,
    );

    // Archived task lands in the kanban archive column.
    const kanban = (await call(rt, { method: "GET", url: "/api/v3/board/kanban" })).json();
    assert.ok(kanban.archive.some((t) => t.task_id === "t-m2"));
  } finally {
    rt.close();
  }
});

test("POST /api/v3/memory/dream applies retracts and proposalDecisions from inline plan and body, rolling back invalid input", async () => {
  const { rt } = createRuntime();
  try {
    const ns = "private:bot:m2";
    const remembered = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/remember",
      body: {
        namespace: ns,
        subject: "user",
        predicate: "city",
        value: "Shanghai",
        factText: "用户住在上海",
        sourceRef: "msg-1",
      },
    });
    assert.equal(remembered.state.status, 201, remembered.state.body);
    const factId = remembered.json().fact.id;
    const proposal = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/proposals",
      body: {
        namespace: ns,
        branchId: "w1",
        subject: "user",
        predicate: "editor",
        value: "vim",
        factText: "用户使用 vim",
        sourceRef: "w1:t1",
      },
    });
    assert.equal(proposal.state.status, 201, proposal.state.body);
    const proposalId =
      proposal.json().proposalId ?? proposal.json().id ?? proposal.json().proposal?.id;

    const dream = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: {
        botKey: "bot:m2",
        plan: {
          retracts: [{ factId, reason: "user moved" }],
          proposalDecisions: [{ proposalId, decision: "accept", reason: "confirmed" }],
        },
      },
    });
    assert.equal(dream.state.status, 200, dream.state.body);
    const dj = dream.json();
    assert.notEqual(dj.skipped, true);
    assert.equal(dj.factsRetracted, 1);
    assert.equal(dj.proposalsAccepted, 1);

    const facts = (
      await call(rt, {
        method: "GET",
        url: `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`,
      })
    ).json().facts;
    assert.ok(!facts.some((f) => f.factId === factId), "retracted fact must no longer be active");
    assert.ok(
      facts.some((f) => f.predicate === "editor" && f.value === "vim"),
      "accepted proposal must land as an active fact",
    );
    const proposals = (
      await call(rt, {
        method: "GET",
        url: `/api/v3/memory/proposals?namespace=${encodeURIComponent(ns)}`,
      })
    ).json().proposals;
    assert.equal(proposals.find((p) => (p.proposalId ?? p.id) === proposalId).status, "accepted");

    // Invalid retract (already retracted) → 422 and no partial writes.
    const bad = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: {
        botKey: "bot:m2",
        plan: {
          adds: [{ subject: "user", predicate: "x", value: "y", factText: "不应落库" }],
          retracts: [{ factId, reason: "again" }],
        },
      },
    });
    assert.equal(bad.state.status, 422, bad.state.body);
    const afterBad = (
      await call(rt, {
        method: "GET",
        url: `/api/v3/memory/active?namespace=${encodeURIComponent(ns)}`,
      })
    ).json().facts;
    assert.ok(!afterBad.some((f) => f.predicate === "x"), "invalid dream batch must roll back");

    // Top-level body.retracts with a consolidator function (body path) works too.
    const remembered2 = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/remember",
      body: {
        namespace: ns,
        subject: "user",
        predicate: "drink",
        value: "tea",
        factText: "用户喜欢喝茶",
        sourceRef: "msg-2",
      },
    });
    const fact2 = remembered2.json().fact.id;
    const retractOnly = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: { botKey: "bot:m2", plan: {}, retracts: [{ factId: fact2, reason: "stale" }] },
    });
    assert.equal(retractOnly.state.status, 200, retractOnly.state.body);
    assert.equal(retractOnly.json().factsRetracted, 1);
    const bodyBad = await call(rt, {
      method: "POST",
      url: "/api/v3/memory/dream",
      body: { botKey: "bot:m2", plan: {}, retracts: "nope" },
    });
    assert.equal(bodyBad.state.status, 400, bodyBad.state.body);
  } finally {
    rt.close();
  }
});

test("GET /api/v3/status exposes abnormalBots; maintenance loop logs failures via logger.warn instead of swallowing them", async () => {
  const plain = createRuntime();
  try {
    const status = (await call(plain.rt, { method: "GET", url: "/api/v3/status" })).json();
    assert.deepEqual(status.abnormalBots, []);
    assert.equal(status.counts.abnormalBots, 0);
  } finally {
    plain.rt.close();
  }

  const withAbnormal = createRuntime({
    getAbnormalBots: () => [
      { botId: "bot:stuck", status: "running", reason: "no heartbeat" },
      "bot:silent",
    ],
  });
  try {
    const status = (await call(withAbnormal.rt, { method: "GET", url: "/api/v3/status" })).json();
    assert.equal(status.counts.abnormalBots, 2);
    assert.equal(status.abnormalBots.length, 2);
    assert.equal(status.abnormalBots[0].botId, "bot:stuck");
    assert.equal(status.abnormalBots[1].botId, "bot:silent");
  } finally {
    withAbnormal.rt.close();
  }

  // Maintenance loop: a sync throw and an async rejection are both logged with "[v3 maintenance]".
  const warnings = [];
  const logged = createRuntime({
    enableBackgroundLoops: true,
    backgroundLoopIntervalMs: 15,
    logger: { warn: (...args) => warnings.push(args) },
  });
  try {
    logged.rt.watchdog.sweep = () => {
      throw new Error("sweep boom");
    };
    logged.rt.budget.runBudgetEnforcementSweep = async () => {
      throw new Error("async sweep boom");
    };
    const deadline = Date.now() + 2000;
    const sawSync = () =>
      warnings.some(
        (w) =>
          String(w[0]).includes("[v3 maintenance]") &&
          String(w[0]).includes("watchdog.sweep") &&
          w[1]?.message === "sweep boom",
      );
    const sawAsync = () =>
      warnings.some(
        (w) =>
          String(w[0]).includes("[v3 maintenance]") &&
          String(w[0]).includes("budget.runBudgetEnforcementSweep") &&
          w[1]?.message === "async sweep boom",
      );
    while (!(sawSync() && sawAsync()) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(sawSync(), `sync maintenance failure must be logged: ${JSON.stringify(warnings)}`);
    assert.ok(
      sawAsync(),
      `async maintenance rejection must be logged: ${JSON.stringify(warnings)}`,
    );
  } finally {
    logged.rt.close();
  }
});

test("v3 SSE cap returns 503 beyond maxSseConnections and approvals SSE drops slow clients over 1MB buffered", async () => {
  const { rt } = createRuntime({ maxSseConnections: 2, maxSseBufferedBytes: 1024 * 1024 });
  try {
    // Create a stream for the stream-SSE 503 check after the cap is reached.
    const stream = await call(rt, {
      method: "POST",
      url: "/api/v3/streams",
      body: { streamId: "s-m2", botKey: "bot:m2" },
    });
    assert.equal(stream.state.status, 201, stream.state.body);

    const sseReq = (url) => mockReq({ method: "GET", url });
    const r1 = mockSseRes();
    await rt.handleRequest(
      sseReq("/api/v3/approvals/stream?sessionKey=sess%3Am2"),
      r1,
      new URL("/api/v3/approvals/stream?sessionKey=sess%3Am2", "http://w9.local"),
    );
    assert.equal(r1.state.status, 200, r1.state.body);
    assert.match(r1.state.body, /: connected/);
    const r2 = mockSseRes();
    await rt.handleRequest(
      sseReq("/api/v3/approvals/stream?sessionKey=sess%3Am2"),
      r2,
      new URL("/api/v3/approvals/stream?sessionKey=sess%3Am2", "http://w9.local"),
    );
    assert.equal(r2.state.status, 200, r2.state.body);

    // Third SSE connection of any v3 kind is refused with 503 SSE_CAPACITY_EXCEEDED.
    const r3 = mockSseRes();
    await rt.handleRequest(
      sseReq("/api/v3/approvals/stream?sessionKey=sess%3Am2"),
      r3,
      new URL("/api/v3/approvals/stream?sessionKey=sess%3Am2", "http://w9.local"),
    );
    assert.equal(r3.state.status, 503, r3.state.body);
    assert.equal(r3.json().code, "SSE_CAPACITY_EXCEEDED");

    const streamSse = mockSseRes();
    await rt.handleRequest(
      sseReq("/api/v3/streams/s-m2/events"),
      streamSse,
      new URL("/api/v3/streams/s-m2/events", "http://w9.local"),
    );
    assert.equal(streamSse.state.status, 503, streamSse.state.body);
    assert.equal(streamSse.json().code, "SSE_CAPACITY_EXCEEDED");

    // Slow client backpressure: r1's buffered bytes exceed 1MB → destroyed on the next event.
    r1.writableLength = 1024 * 1024 + 1;
    const approval = rt.approvals.createApproval({
      kind: "task.unfreeze",
      botKey: "bot:m2",
      sourceSessionKey: "sess:m2",
      actionPayload: { taskId: "t1" },
      presentation: { title: "unfreeze?" },
      ttlMs: 600_000,
    });
    assert.equal(r1.destroyed, true, "slow approvals SSE client must be destroyed");
    assert.equal(r1.destroyCalls, 1);
    assert.equal(r1.writableEnded, true);
    assert.ok(
      r2.bodyChunks.join("").includes(approval.approvalId ?? ""),
      "healthy approvals client still receives the event",
    );

    // Closing the healthy client frees its slot; the destroyed slow one was already released.
    r2.destroy();
  } finally {
    rt.close();
  }
});

test("handleAddRoomMember warns once via logger for a non-canonical botId without breaking member creation", async () => {
  const warnings = [];
  const { rt } = createRuntime({ logger: { warn: (...args) => warnings.push(args) } });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-warn", title: "Warn" },
    });
    const legacy = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-warn/members",
      body: {
        memberId: "m-legacy",
        threadId: "t-legacy",
        botId: "legacy-bot",
        displayName: "Legacy",
        handle: "legacy",
      },
    });
    assert.equal(legacy.state.status, 201, legacy.state.body);
    assert.equal(legacy.json().botRegistered, true, "fixture must still auto-register");
    const botWarnings = warnings.filter((w) => String(w[0]).includes("non-canonical botId"));
    assert.equal(
      botWarnings.length,
      1,
      `expected exactly one non-canonical botId warning: ${JSON.stringify(warnings)}`,
    );
    assert.match(String(botWarnings[0][0]), /legacy-bot/);

    // Canonical botId → no warning. Re-adding the same legacy bot (already registered) → no new warning.
    const canonical = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-warn/members",
      body: {
        memberId: "m-canon",
        threadId: "t-canon",
        botId: "bot:canonical",
        displayName: "Canon",
        handle: "canon",
      },
    });
    assert.equal(canonical.state.status, 201, canonical.state.body);
    const legacyAgain = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-warn/members",
      body: {
        memberId: "m-legacy",
        threadId: "t-legacy",
        botId: "legacy-bot",
        displayName: "Legacy",
        handle: "legacy",
      },
    });
    assert.equal(legacyAgain.state.status, 201, legacyAgain.state.body);
    assert.equal(warnings.filter((w) => String(w[0]).includes("non-canonical botId")).length, 1);
  } finally {
    rt.close();
  }
});

test("P0-4 router: archived rooms are hidden unless includeArchived=1; posting returns 409 ROOM_ARCHIVED; handle conflicts map to 409", async () => {
  const { rt } = createRuntime();
  try {
    assert.equal(
      (await call(rt, { method: "POST", url: "/api/v3/rooms", body: { roomId: "w2-keep" } })).state
        .status,
      201,
    );
    assert.equal(
      (await call(rt, { method: "POST", url: "/api/v3/rooms", body: { roomId: "w2-arch" } })).state
        .status,
      201,
    );
    assert.equal(
      (await call(rt, { method: "DELETE", url: "/api/v3/rooms/w2-arch" })).state.status,
      200,
    );

    const listDefault = (await call(rt, { method: "GET", url: "/api/v3/rooms" })).json();
    assert.deepEqual(
      listDefault.rooms.map((r) => r.roomId),
      ["w2-keep"],
    );
    const listAll = (
      await call(rt, { method: "GET", url: "/api/v3/rooms?includeArchived=1" })
    ).json();
    assert.deepEqual(listAll.rooms.map((r) => r.roomId).sort(), ["w2-arch", "w2-keep"]);

    const posted = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-arch/messages",
      body: { senderType: "human", senderName: "Alice", content: "are you back?" },
    });
    assert.equal(posted.state.status, 409, posted.state.body);
    assert.equal(posted.json().code, "ROOM_ARCHIVED");
    const archived = (await call(rt, { method: "GET", url: "/api/v3/rooms/w2-arch" })).json();
    assert.equal(archived.relayPaused, true);
    assert.equal(archived.relayPauseReason, "archived");

    const first = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-keep/members",
      body: {
        memberId: "m-one",
        threadId: "t1",
        botId: "bot:one",
        displayName: "One",
        handle: "dup",
      },
    });
    assert.equal(first.state.status, 201, first.state.body);
    const conflict = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-keep/members",
      body: {
        memberId: "m-two",
        threadId: "t2",
        botId: "bot:two",
        displayName: "Two",
        handle: "dup",
      },
    });
    assert.equal(conflict.state.status, 409, conflict.state.body);
    assert.equal(conflict.json().code, "HANDLE_CONFLICT");

    const removed = await call(rt, {
      method: "DELETE",
      url: "/api/v3/rooms/w2-keep/members/m-one",
    });
    assert.equal(removed.state.status, 200, removed.state.body);
    const reused = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-keep/members",
      body: {
        memberId: "m-two",
        threadId: "t2",
        botId: "bot:two",
        displayName: "Two",
        handle: "dup",
      },
    });
    assert.equal(reused.state.status, 201, reused.state.body);
  } finally {
    rt.close();
  }
});

test("P0-4 router: GET /rooms/:id exposes activeWakeups and recentWakeupOutcomes for replied/suppressed/failed drains", async () => {
  let releaseReply;
  let replyGate = new Promise((resolve) => {
    releaseReply = resolve;
  });
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ member }) => {
      if (member.memberId === "m-reply") {
        await replyGate;
        return { replyText: "Captain replied" };
      }
      if (member.memberId === "m-silent") return { replyText: "  `[[NO_REPLY]]`。 " };
      if (member.memberId === "m-fail") throw new Error("executor boom");
      return null;
    },
  });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "w2-wake-state", maxAgentHops: 4 },
    });
    for (const [memberId, displayName, handle] of [
      ["m-reply", "Reply", "reply"],
      ["m-silent", "Silent", "silent"],
      ["m-fail", "Fail", "fail"],
    ]) {
      const added = await call(rt, {
        method: "POST",
        url: "/api/v3/rooms/w2-wake-state/members",
        body: {
          memberId,
          threadId: `t-${memberId}`,
          botId: `bot:${memberId}`,
          displayName,
          handle,
        },
      });
      assert.equal(added.state.status, 201, added.state.body);
    }

    const posted = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-wake-state/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Reply please respond" },
    });
    assert.equal(posted.state.status, 201, posted.state.body);
    // Executor is parked inside the drain: activeWakeups must show the member id.
    const during = (await call(rt, { method: "GET", url: "/api/v3/rooms/w2-wake-state" })).json();
    assert.ok(Array.isArray(during.activeWakeups));
    assert.ok(during.activeWakeups.includes("m-reply"), JSON.stringify(during.activeWakeups));
    assert.equal(during.room.activeWakeups.includes("m-reply"), true);

    releaseReply();
    await rt.whenIdle();
    const afterReply = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/w2-wake-state" })
    ).json();
    assert.deepEqual(afterReply.activeWakeups, []);
    const replyOutcome = afterReply.recentWakeupOutcomes.find((o) => o.memberId === "m-reply");
    assert.equal(replyOutcome.status, "replied");
    assert.equal(typeof replyOutcome.atMs, "number");

    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-wake-state/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Silent anything to add?" },
    });
    await rt.whenIdle();
    const afterSilent = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/w2-wake-state" })
    ).json();
    const silentOutcome = afterSilent.recentWakeupOutcomes
      .filter((o) => o.memberId === "m-silent")
      .pop();
    assert.equal(silentOutcome.status, "suppressed");
    assert.equal(silentOutcome.reason, "no_reply_marker");
    const messages = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/w2-wake-state/messages" })
    ).json().messages;
    assert.equal(
      messages.some((m) => m.senderMemberId === "m-silent"),
      false,
      "NO_REPLY marker must never be posted",
    );
    assert.equal(
      messages.some((m) => String(m.content).includes("[[NO_REPLY]]")),
      false,
    );

    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-wake-state/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Fail please run" },
    });
    await rt.whenIdle();
    const afterFail = (
      await call(rt, { method: "GET", url: "/api/v3/rooms/w2-wake-state" })
    ).json();
    const failOutcome = afterFail.recentWakeupOutcomes.filter((o) => o.memberId === "m-fail").pop();
    assert.equal(failOutcome.status, "failed");
    assert.match(failOutcome.reason, /boom/);
    assert.deepEqual(afterFail.activeWakeups, []);
    assert.ok(afterFail.recentWakeupOutcomes.length <= 20);
  } finally {
    rt.close();
  }
});

test("P0-4 router: deferred room wakeup promoted after a busy run is drained automatically (no permanent deadlock)", async () => {
  const started = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const { rt } = createRuntime({
    executeRoomWakeup: async ({ member, message }) => {
      started.push({ memberId: member.memberId, content: message?.content ?? "" });
      if (started.length === 1) await firstGate;
      return { replyText: `ack-${started.length}` };
    },
  });
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "w2-busy", maxAgentHops: 4 },
    });
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-busy/members",
      body: {
        memberId: "m-busy",
        threadId: "t-busy",
        botId: "bot:busy",
        displayName: "Busy",
        handle: "busy",
      },
    });
    const first = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-busy/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Busy first job" },
    });
    assert.equal(first.state.status, 201, first.state.body);
    assert.equal(first.json().wakeupsQueued[0].decision, "proceed");
    const deadline = Date.now() + 1000;
    while (started.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    assert.equal(started.length, 1);

    const second = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/w2-busy/messages",
      body: { senderType: "human", senderName: "Alice", content: "@Busy second job while busy" },
    });
    assert.equal(second.state.status, 201, second.state.body);
    assert.equal(second.json().wakeupsQueued[0].decision, "defer");
    assert.equal(started.length, 1, "second wakeup stays deferred while the first run is active");

    releaseFirst();
    await rt.whenIdle();
    assert.equal(
      started.length,
      2,
      "promoted deferred wakeup must be drained after the busy run releases",
    );
    assert.match(started[1].content, /second job while busy/);
    const runs = rt.store.db
      .prepare("SELECT status FROM bot_runs ORDER BY created_at_ms ASC")
      .all();
    assert.equal(runs.length, 2);
    assert.ok(
      runs.every((r) => r.status === "succeeded"),
      JSON.stringify(runs),
    );
    const outcomes = (await call(rt, { method: "GET", url: "/api/v3/rooms/w2-busy" })).json()
      .recentWakeupOutcomes;
    assert.equal(
      outcomes.filter((o) => o.memberId === "m-busy" && o.status === "replied").length,
      2,
    );
  } finally {
    rt.close();
  }
});

test("P0-4 router: maintenance pass times out orphaned queued runs but leaves fresh queued runs alone", async () => {
  const { rt, now } = createRuntime({ orphanQueuedRunTimeoutMs: 60_000 });
  try {
    rt.ensureBotRegistered({ botId: "bot:sweep", name: "Sweep", role: "worker" });
    const old = now() - 61_000;
    const fresh = now() - 1_000;
    rt.store.db
      .prepare(
        `INSERT INTO bot_runs (run_id, bot_id, status, attempt, signal_coverage, reserved_cents, created_at_ms, updated_at_ms)
         VALUES ('run-stale-queued', 'bot:sweep', 'queued', 1, 'partial', 0, ?, ?)`,
      )
      .run(old, old);
    rt.store.db
      .prepare(
        `INSERT INTO bot_runs (run_id, bot_id, status, attempt, signal_coverage, reserved_cents, created_at_ms, updated_at_ms)
         VALUES ('run-fresh-queued', 'bot:sweep', 'queued', 1, 'partial', 0, ?, ?)`,
      )
      .run(fresh, fresh);
    rt.runMaintenancePass();
    const stale = rt.store.db
      .prepare("SELECT status FROM bot_runs WHERE run_id = 'run-stale-queued'")
      .get();
    const freshRow = rt.store.db
      .prepare("SELECT status FROM bot_runs WHERE run_id = 'run-fresh-queued'")
      .get();
    assert.equal(stale.status, "timed_out");
    assert.equal(freshRow.status, "queued");
  } finally {
    rt.close();
  }
});

function parseSseFrames(text) {
  const frames = [];
  for (const block of String(text).split("\n\n")) {
    let event = "message";
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    let data = null;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      data = null;
    }
    frames.push({ event, data });
  }
  return frames;
}

test("P1-5 approvals SSE sends event: resync snapshot on first connect and reconnect, eliminating remote-decided zombie cards", async () => {
  const { rt } = createRuntime();
  try {
    const mk = (taskId) =>
      rt.approvals.createApproval({
        kind: "task.unfreeze",
        botKey: "bot:alpha",
        sourceSessionKey: "sess:resync",
        taskId,
        actionPayload: { taskId },
        presentation: { title: `approve ${taskId}` },
        ttlMs: 600_000,
      });
    const a1 = mk("t-sse-1");
    const a2 = mk("t-sse-2");
    rt.approvals.createApproval({
      kind: "task.unfreeze",
      botKey: "bot:alpha",
      sourceSessionKey: "sess:other",
      taskId: "t-other-session",
      actionPayload: { taskId: "t-other-session" },
      presentation: { title: "approve other" },
      ttlMs: 600_000,
    });

    const r1 = mockSseRes();
    const url1 = "/api/v3/approvals/stream?sessionKey=sess%3Aresync";
    await rt.handleRequest(
      mockReq({ method: "GET", url: url1 }),
      r1,
      new URL(url1, "http://w9.local"),
    );
    assert.equal(r1.state.status, 200);
    const frames1 = parseSseFrames(r1.state.body);
    const resync1 = frames1.find((f) => f.event === "resync");
    assert.ok(resync1, "first connect must emit event: resync");
    assert.equal(resync1.data.sessionKey, "sess:resync");
    assert.deepEqual(
      resync1.data.approvals.map((a) => a.approvalId).sort(),
      [a1.approvalId, a2.approvalId].sort(),
    );
    assert.equal(resync1.data.count, 2);
    assert.equal(
      frames1.filter((f) => f.event === "session.approval").length,
      0,
      "snapshot replaces legacy replay duplicates",
    );

    // Another client resolves a1 while r1 is connected: live increment arrives.
    rt.approvals.decideApproval({
      approvalId: a1.approvalId,
      decision: "allow-once",
      resolvedBy: "operator-other",
      resolvedRole: "operator-ui",
    });
    const liveFrames = parseSseFrames(r1.state.body).filter((f) => f.event === "session.approval");
    assert.equal(liveFrames.length, 1);
    assert.equal(liveFrames[0].data.action, "resolved");
    assert.equal(liveFrames[0].data.approvalId, a1.approvalId);

    // Reconnect: resync snapshot must contain only a2 (no zombie a1 card).
    const r2 = mockSseRes();
    await rt.handleRequest(
      mockReq({ method: "GET", url: url1 }),
      r2,
      new URL(url1, "http://w9.local"),
    );
    const frames2 = parseSseFrames(r2.state.body);
    const resync2 = frames2.find((f) => f.event === "resync");
    assert.ok(resync2, "reconnect must emit event: resync again");
    assert.deepEqual(
      resync2.data.approvals.map((a) => a.approvalId),
      [a2.approvalId],
    );
    assert.equal(resync2.data.count, 1);

    r1.destroy();
    r2.destroy();
  } finally {
    rt.close();
  }
});

test("P1-5 handleListApprovals caps results at LIMIT 200", async () => {
  const { rt } = createRuntime();
  try {
    for (let i = 0; i < 205; i++) {
      const approval = await call(rt, {
        method: "POST",
        url: "/api/v3/approvals",
        body: {
          kind: "task.unfreeze",
          botKey: `bot:cap-${i}`,
          sourceSessionKey: "sess:cap",
          actionPayload: { i },
          presentation: { title: `cap ${i}` },
          ttlMs: 600_000,
        },
      });
      assert.equal(approval.state.status, 201, approval.state.body);
    }
    const listed = (
      await call(rt, { method: "GET", url: "/api/v3/approvals?status=pending" })
    ).json();
    assert.equal(listed.approvals.length, 200);
    assert.equal(listed.count, 200);
    const bySession = (
      await call(rt, { method: "GET", url: "/api/v3/approvals?sessionKey=sess%3Acap" })
    ).json();
    assert.equal(bySession.approvals.length, 200);
    assert.equal(bySession.count, 200);
  } finally {
    rt.close();
  }
});

test("P0-7 router: /a2a/message:send rejects private/http webhook URLs with 400 WEBHOOK_URL_FORBIDDEN", async () => {
  const { rt } = createRuntime();
  try {
    for (const webhookUrl of [
      "http://127.0.0.1:9000/hook",
      "https://127.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.2/hook",
      "https://192.168.1.5/hook",
      "https://100.64.0.1/hook",
      "https://localhost/hook",
    ]) {
      const res = await call(rt, {
        method: "POST",
        url: "/a2a/message:send",
        body: { targetBotId: "bot:a2a", message: "hi", webhookUrl },
      });
      assert.equal(res.state.status, 400, `${webhookUrl}: ${res.state.body}`);
      assert.equal(res.json().code, "WEBHOOK_URL_FORBIDDEN");
    }
  } finally {
    rt.close();
  }
});

test("P1 router: auth runs before body reading, oversized bodies destroy the request and return 413", async () => {
  const { rt } = createRuntime();
  try {
    // Explicit invalid Authorization must reject before consuming the body.
    let consumed = false;
    const unauthReq = mockReq({
      method: "POST",
      url: "/api/v3/tasks",
      headers: { authorization: "Bearer invalid-token" },
      body: { taskId: "never-created", title: "never" },
    });
    unauthReq[Symbol.asyncIterator] = async function* () {
      consumed = true;
      yield Buffer.from("{}");
    };
    const unauthRes = mockRes();
    await rt.handleRequest(unauthReq, unauthRes, new URL("/api/v3/tasks", "http://w9.local"));
    assert.equal(unauthRes.state.status, 401);
    assert.equal(unauthRes.json().code, "AUTH_INVALID");
    assert.equal(consumed, false, "body must not be read after auth failure");

    // Oversized payload: destroyed immediately and answered 413 PAYLOAD_TOO_LARGE.
    const bigReq = mockReq({
      method: "POST",
      url: "/api/v3/tasks",
      headers: { "content-type": "application/json" },
      body: "x".repeat(4 * 1024 * 1024 + 64),
    });
    let destroyCount = 0;
    bigReq.destroy = () => {
      destroyCount += 1;
      bigReq.destroyed = true;
    };
    const bigRes = mockRes();
    await rt.handleRequest(bigReq, bigRes, new URL("/api/v3/tasks", "http://w9.local"));
    assert.equal(bigRes.state.status, 413, bigRes.state.body);
    assert.equal(bigRes.json().code, "PAYLOAD_TOO_LARGE");
    assert.equal(bigReq.destroyed, true);
    assert.ok(destroyCount >= 1);
  } finally {
    rt.close();
  }
});

test("CW-06 router: listRoomMessages short-circuits SQLite query when afterSeq >= room.lastSeq", async () => {
  const { rt } = createRuntime();
  try {
    await call(rt, {
      method: "POST",
      url: "/api/v3/rooms",
      body: { roomId: "room-cw06", title: "CW-06 Short Circuit" },
    });
    const posted = await call(rt, {
      method: "POST",
      url: "/api/v3/rooms/room-cw06/messages",
      body: { senderType: "human", senderName: "user", content: "hello cw06" },
    });
    assert.equal(posted.state.status, 201, posted.state.body);
    const lastSeq = posted.json().seq;
    assert.equal(lastSeq, 1);

    let messageSelectCount = 0;
    const origPrepare = rt.store.db.prepare.bind(rt.store.db);
    rt.store.db.prepare = (sql) => {
      if (typeof sql === "string" && sql.includes("FROM group_room_messages")) {
        messageSelectCount += 1;
      }
      return origPrepare(sql);
    };

    const upToDate = await call(rt, {
      method: "GET",
      url: `/api/v3/rooms/room-cw06/messages?afterSeq=${lastSeq}`,
    });
    assert.equal(upToDate.state.status, 200, upToDate.state.body);
    assert.deepEqual(upToDate.json(), {
      roomId: "room-cw06",
      messages: [],
      count: 0,
      lastSeq: 1,
      hasMore: false,
    });
    assert.equal(
      messageSelectCount,
      0,
      "should skip group_room_messages query when afterSeq >= room.lastSeq",
    );

    const behind = await call(rt, {
      method: "GET",
      url: "/api/v3/rooms/room-cw06/messages?afterSeq=0",
    });
    assert.equal(behind.state.status, 200, behind.state.body);
    assert.equal(behind.json().count, 1);
    assert.equal(behind.json().messages[0].content, "hello cw06");
    assert.equal(
      messageSelectCount,
      1,
      "should query group_room_messages when afterSeq < room.lastSeq",
    );
  } finally {
    rt.close();
  }
});

test("B11-003 restricted operator-ui reaches in-scope approvals, rooms, kanban, tasks, bots, routines and reservations while out-of-scope resources stay 403", async () => {
  const { rt } = createRuntime();
  const remoteIp = "100.64.0.5";
  try {
    const restricted = seedDevice(rt, {
      token: "tok-b11-003-restricted",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "restricted-op",
    });
    const wildcard = seedDevice(rt, {
      token: "tok-b11-003-wildcard",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "wildcard-op",
    });
    const authHeaders = (token) => ({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    });
    const asRestricted = (method, url, body) =>
      call(rt, {
        method,
        url,
        remoteAddress: remoteIp,
        headers: authHeaders(restricted.token),
        ...(body !== undefined ? { body } : {}),
      });
    const asWildcard = (method, url, body) =>
      call(rt, {
        method,
        url,
        remoteAddress: remoteIp,
        headers: authHeaders(wildcard.token),
        ...(body !== undefined ? { body } : {}),
      });
    const asLoopback = (method, url, body) =>
      call(rt, {
        method,
        url,
        remoteAddress: "127.0.0.1",
        ...(body !== undefined ? { body } : {}),
      });

    for (const roomId of ["room-kckj", "room-other", "room-mixed", "room-empty"]) {
      const created = await asLoopback("POST", "/api/v3/rooms", { roomId, title: roomId });
      assert.equal(created.state.status, 201, created.state.body);
    }
    const addMember = (roomId, memberId, botId) =>
      asLoopback("POST", `/api/v3/rooms/${roomId}/members`, {
        memberId,
        threadId: `thr-${memberId}`,
        botId,
        displayName: memberId,
      });
    assert.equal((await addMember("room-kckj", "m-kckj", "kckj:alpha")).state.status, 201);
    assert.equal((await addMember("room-other", "m-other", "other:beta")).state.status, 201);
    assert.equal((await addMember("room-mixed", "m-kckj-mix", "kckj:alpha")).state.status, 201);
    assert.equal((await addMember("room-mixed", "m-other-mix", "other:beta")).state.status, 201);

    const createTask = (taskId, extra = {}) =>
      asLoopback("POST", "/api/v3/tasks", { taskId, title: taskId, ...extra });
    assert.equal((await createTask("t-kckj", { assignee: "kckj:alpha" })).state.status, 201);
    assert.equal((await createTask("t-other", { assignee: "other:beta" })).state.status, 201);
    assert.equal((await createTask("t-room-kckj", { roomId: "room-kckj" })).state.status, 201);
    assert.equal((await createTask("t-room-other", { roomId: "room-other" })).state.status, 201);
    assert.equal((await createTask("t-unassigned")).state.status, 201);

    const approvalKckj = rt.approvals.createApproval({
      kind: "deploy",
      botKey: "kckj:alpha",
      sourceSessionKey: "sess:shared",
      actionPayload: {},
      presentation: { title: "kckj?" },
    });
    const approvalOther = rt.approvals.createApproval({
      kind: "deploy",
      botKey: "other:beta",
      sourceSessionKey: "sess:shared",
      actionPayload: {},
      presentation: { title: "other?" },
    });

    const routineKckj = await asLoopback("POST", "/api/v3/routines", {
      botId: "kckj:alpha",
      title: "kckj routine",
      prompt: "p",
      scheduleKind: "interval",
      scheduleExpr: "60000",
    });
    assert.equal(routineKckj.state.status, 201, routineKckj.state.body);
    const routineOther = await asLoopback("POST", "/api/v3/routines", {
      botId: "other:beta",
      title: "other routine",
      prompt: "p",
      scheduleKind: "interval",
      scheduleExpr: "60000",
    });
    assert.equal(routineOther.state.status, 201, routineOther.state.body);

    const resKckj = await asLoopback("POST", "/api/v3/reservations", {
      holderId: "kckj:alpha",
      pathPattern: "apps/a/*",
    });
    const resOther = await asLoopback("POST", "/api/v3/reservations", {
      holderId: "other:beta",
      pathPattern: "apps/b/*",
    });
    assert.equal(resKckj.state.status, 201, resKckj.state.body);
    assert.equal(resOther.state.status, 201, resOther.state.body);

    const pendingRestricted = await asRestricted("GET", "/api/v3/approvals?status=pending");
    assert.equal(pendingRestricted.state.status, 200, pendingRestricted.state.body);
    assert.deepEqual(
      pendingRestricted.json().approvals.map((a) => a.approvalId),
      [approvalKckj.approvalId],
      "restricted operator only lists in-scope approvals",
    );
    const sessionPendingRestricted = await asRestricted(
      "GET",
      "/api/v3/approvals/pending?sessionKey=sess:shared",
    );
    assert.equal(sessionPendingRestricted.state.status, 200, sessionPendingRestricted.state.body);
    assert.deepEqual(
      sessionPendingRestricted.json().approvals.map((a) => a.approvalId),
      [approvalKckj.approvalId],
    );
    const decideKckj = await asRestricted(
      "POST",
      `/api/v3/approvals/${encodeURIComponent(approvalKckj.approvalId)}/decide`,
      { decision: "allow-once" },
    );
    assert.equal(decideKckj.state.status, 200, decideKckj.state.body);
    const decideOther = await asRestricted(
      "POST",
      `/api/v3/approvals/${encodeURIComponent(approvalOther.approvalId)}/decide`,
      { decision: "allow-once" },
    );
    assert.equal(decideOther.state.status, 403);
    assert.equal(decideOther.json().code, "BOT_FORBIDDEN");
    assert.equal(rt.approvals.getApproval(approvalOther.approvalId).status, "pending");

    const roomsRestricted = await asRestricted("GET", "/api/v3/rooms");
    assert.equal(roomsRestricted.state.status, 200, roomsRestricted.state.body);
    assert.deepEqual(
      roomsRestricted
        .json()
        .rooms.map((r) => r.roomId)
        .sort(),
      ["room-empty", "room-kckj"],
      "mixed/out-of-scope rooms must be filtered out",
    );
    assert.equal((await asRestricted("GET", "/api/v3/rooms/room-kckj")).state.status, 200);
    assert.equal((await asRestricted("GET", "/api/v3/rooms/room-empty")).state.status, 200);
    for (const deniedRoom of ["room-other", "room-mixed"]) {
      const denied = await asRestricted("GET", `/api/v3/rooms/${deniedRoom}`);
      assert.equal(denied.state.status, 403, `${deniedRoom}: ${denied.state.body}`);
      assert.equal(denied.json().code, "BOT_FORBIDDEN");
    }
    const patchKckj = await asRestricted("PATCH", "/api/v3/rooms/room-kckj", { title: "renamed" });
    assert.equal(patchKckj.state.status, 200, patchKckj.state.body);
    assert.equal(
      (await asRestricted("PATCH", "/api/v3/rooms/room-other", { title: "hack" })).state.status,
      403,
    );
    const postKckj = await asRestricted("POST", "/api/v3/rooms/room-kckj/messages", {
      senderType: "human",
      content: "hello in-scope room",
    });
    assert.equal(postKckj.state.status, 201, postKckj.state.body);
    const postOther = await asRestricted("POST", "/api/v3/rooms/room-other/messages", {
      senderType: "human",
      content: "should be denied",
    });
    assert.equal(postOther.state.status, 403);
    const inviteOther = await asRestricted("POST", "/api/v3/rooms/room-kckj/members", {
      memberId: "m-other-invite",
      threadId: "thr-other-invite",
      botId: "other:beta",
      displayName: "other",
    });
    assert.equal(
      inviteOther.state.status,
      403,
      "restricted operator cannot invite an out-of-scope bot",
    );
    const inviteKckj = await asRestricted("POST", "/api/v3/rooms/room-kckj/members", {
      memberId: "m-kckj-beta",
      threadId: "thr-kckj-beta",
      botId: "kckj:beta",
      displayName: "kckj-beta",
    });
    assert.equal(inviteKckj.state.status, 201, inviteKckj.state.body);
    const createRoom = await asRestricted("POST", "/api/v3/rooms", {
      roomId: "room-created-by-restricted",
      title: "new",
    });
    assert.equal(createRoom.state.status, 201, createRoom.state.body);
    assert.equal((await asRestricted("DELETE", "/api/v3/rooms/room-other")).state.status, 403);

    const kanbanRestricted = await asRestricted("GET", "/api/v3/kanban");
    assert.equal(kanbanRestricted.state.status, 200, kanbanRestricted.state.body);
    const restrictedBoard = kanbanRestricted.json();
    assert.ok(findTask(restrictedBoard, "t-kckj"), "in-scope assignee task is visible");
    assert.ok(findTask(restrictedBoard, "t-room-kckj"), "in-scope room task is visible");
    assert.ok(findTask(restrictedBoard, "t-unassigned"), "unassociated task is visible");
    assert.equal(
      findTask(restrictedBoard, "t-other"),
      null,
      "out-of-scope assignee task must be hidden",
    );
    assert.equal(
      findTask(restrictedBoard, "t-room-other"),
      null,
      "out-of-scope room task must be hidden",
    );
    const boardAlias = await asRestricted("GET", "/api/v3/board/kanban");
    assert.equal(boardAlias.state.status, 200);
    assert.equal(findTask(boardAlias.json(), "t-other"), null);

    const readyRestricted = await asRestricted("GET", "/api/v3/tasks/ready");
    assert.equal(readyRestricted.state.status, 200, readyRestricted.state.body);
    const readyIds = readyRestricted.json().tasks.map((t) => t.task_id);
    assert.ok(readyIds.includes("t-kckj"));
    assert.ok(readyIds.includes("t-room-kckj"));
    assert.equal(readyIds.includes("t-other"), false);
    assert.equal(readyIds.includes("t-room-other"), false);
    assert.equal(
      (await asRestricted("GET", "/api/v3/tasks/ready?assignee=other:beta")).state.status,
      403,
    );
    const readyKckj = await asRestricted("GET", "/api/v3/tasks/ready?assignee=kckj:alpha");
    assert.equal(readyKckj.state.status, 200, readyKckj.state.body);
    assert.deepEqual(
      readyKckj.json().tasks.map((t) => t.task_id),
      ["t-kckj"],
    );

    assert.equal(
      (
        await asRestricted("POST", "/api/v3/tasks", {
          taskId: "t-new-other",
          title: "x",
          assignee: "other:beta",
        })
      ).state.status,
      403,
    );
    assert.equal(
      (
        await asRestricted("POST", "/api/v3/tasks", {
          taskId: "t-new-kckj",
          title: "x",
          assignee: "kckj:alpha",
        })
      ).state.status,
      201,
    );
    assert.equal(
      (await asRestricted("PATCH", "/api/v3/tasks/t-kckj", { title: "renamed" })).state.status,
      200,
    );
    assert.equal(
      (await asRestricted("PATCH", "/api/v3/tasks/t-kckj", { assignee: "other:beta" })).state
        .status,
      403,
      "restricted operator cannot reassign a task to an out-of-scope bot",
    );
    assert.equal(
      (await asRestricted("PATCH", "/api/v3/tasks/t-other", { title: "hack" })).state.status,
      403,
    );
    assert.equal((await asRestricted("DELETE", "/api/v3/tasks/t-other")).state.status, 403);
    assert.equal((await asRestricted("DELETE", "/api/v3/tasks/t-room-kckj")).state.status, 200);
    assert.equal(
      (await asRestricted("POST", "/api/v3/tasks/t-kckj/dependencies", { dependsOnId: "t-other" }))
        .state.status,
      403,
      "cannot depend on an out-of-scope task",
    );
    assert.equal(
      (
        await asRestricted("POST", "/api/v3/tasks/t-kckj/dependencies", {
          dependsOnId: "t-new-kckj",
        })
      ).state.status,
      201,
    );

    const botsRestricted = await asRestricted("GET", "/api/v3/bots");
    assert.equal(botsRestricted.state.status, 200, botsRestricted.state.body);
    const restrictedBotIds = botsRestricted.json().bots.map((b) => b.botId);
    assert.ok(restrictedBotIds.includes("kckj:alpha"));
    assert.equal(
      restrictedBotIds.includes("other:beta"),
      false,
      "out-of-scope bot must be filtered out",
    );
    assert.equal(
      restrictedBotIds.every((id) => id.startsWith("kckj:")),
      true,
    );
    assert.equal(
      (await asRestricted("POST", "/api/v3/bots", { botId: "other:gamma", name: "Gamma" })).state
        .status,
      403,
    );
    assert.equal(
      (await asRestricted("POST", "/api/v3/bots", { botId: "kckj:gamma", name: "Gamma" })).state
        .status,
      201,
    );

    const routinesRestricted = await asRestricted("GET", "/api/v3/routines");
    assert.equal(routinesRestricted.state.status, 200, routinesRestricted.state.body);
    assert.deepEqual(
      routinesRestricted.json().routines.map((r) => r.bot_id ?? r.botId),
      ["kckj:alpha"],
    );
    assert.equal(
      (await asRestricted("GET", "/api/v3/routines?botId=other:beta")).state.status,
      403,
    );
    assert.equal(
      (
        await asRestricted("POST", "/api/v3/routines", {
          botId: "other:beta",
          title: "r",
          prompt: "p",
          scheduleKind: "interval",
          scheduleExpr: "60000",
        })
      ).state.status,
      403,
    );
    assert.equal(
      (
        await asRestricted("POST", "/api/v3/routines", {
          botId: "kckj:alpha",
          title: "r2",
          prompt: "p",
          scheduleKind: "interval",
          scheduleExpr: "60000",
        })
      ).state.status,
      201,
    );

    const reservationsRestricted = await asRestricted("GET", "/api/v3/reservations");
    assert.equal(reservationsRestricted.state.status, 200, reservationsRestricted.state.body);
    assert.deepEqual(
      reservationsRestricted.json().reservations.map((r) => r.holderId),
      ["kckj:alpha"],
    );
    assert.equal(
      (
        await asRestricted("POST", "/api/v3/reservations", {
          holderId: "other:beta",
          pathPattern: "apps/c/*",
        })
      ).state.status,
      403,
    );
    assert.equal(
      (
        await asRestricted(
          "DELETE",
          `/api/v3/file-reservations/${resOther.json().reservationId}`,
          {},
        )
      ).state.status,
      403,
    );
    assert.equal(
      (
        await asRestricted("DELETE", `/api/v3/file-reservations/${resKckj.json().reservationId}`, {
          holderId: "kckj:alpha",
        })
      ).state.status,
      200,
    );

    assert.equal((await asRestricted("GET", "/api/v3/status")).state.status, 403);
    assert.equal((await asRestricted("GET", "/api/v3/metrics")).state.status, 403);
    assert.equal((await asRestricted("POST", "/api/v3/routines/tick", {})).state.status, 403);

    const roomsWildcard = await asWildcard("GET", "/api/v3/rooms");
    assert.equal(roomsWildcard.state.status, 200);
    assert.deepEqual(
      roomsWildcard
        .json()
        .rooms.map((r) => r.roomId)
        .sort(),
      ["room-created-by-restricted", "room-empty", "room-kckj", "room-mixed", "room-other"],
    );
    const kanbanWildcard = await asWildcard("GET", "/api/v3/kanban");
    assert.ok(
      findTask(kanbanWildcard.json(), "t-other"),
      "wildcard operator still sees out-of-scope tasks",
    );
    const approvalsWildcard = await asWildcard("GET", "/api/v3/approvals?status=pending");
    assert.deepEqual(
      approvalsWildcard.json().approvals.map((a) => a.approvalId),
      [approvalOther.approvalId],
    );
    const botsWildcard = await asWildcard("GET", "/api/v3/bots");
    assert.ok(botsWildcard.json().bots.some((b) => b.botId === "other:beta"));
    const routinesWildcard = await asWildcard("GET", "/api/v3/routines");
    assert.ok(routinesWildcard.json().routines.some((r) => (r.bot_id ?? r.botId) === "other:beta"));
  } finally {
    rt.close();
  }
});

test("B11-001 restricted operator-ui revoke uses scope coverage (kckj:* covers narrower kckj:foo device)", async () => {
  const { rt } = createRuntime();
  const remoteIp = "100.64.0.8";
  try {
    const restricted = seedDevice(rt, {
      token: "tok-b11-001-restricted",
      role: "operator-ui",
      allowedBots: ["kckj:*"],
      label: "restricted",
    });
    const narrower = seedDevice(rt, {
      token: "tok-b11-001-narrower",
      role: "operator-ui",
      allowedBots: ["kckj:foo"],
      label: "narrower-in-scope",
    });
    const outsider = seedDevice(rt, {
      token: "tok-b11-001-outsider",
      role: "operator-ui",
      allowedBots: ["other:bar"],
      label: "outsider",
    });
    const wildcard = seedDevice(rt, {
      token: "tok-b11-001-wildcard",
      role: "operator-ui",
      allowedBots: ["*"],
      label: "wildcard",
    });
    const revoke = (body) =>
      call(rt, {
        method: "POST",
        url: "/api/v3/auth/revoke",
        remoteAddress: remoteIp,
        headers: {
          authorization: `Bearer ${restricted.token}`,
          "content-type": "application/json",
        },
        body,
      });

    // Out-of-scope and wildcard devices remain refused.
    assert.equal((await revoke({ deviceId: outsider.deviceId })).state.status, 403);
    assert.equal((await revoke({ deviceId: wildcard.deviceId })).state.status, 403);
    assert.equal(
      rt.store.db
        .prepare("SELECT revoked_at_ms FROM auth_devices WHERE device_id = ?")
        .get(outsider.deviceId).revoked_at_ms,
      null,
    );

    // A narrower device fully covered by `kckj:*` can now be revoked.
    const covered = await revoke({ deviceId: narrower.deviceId });
    assert.equal(covered.state.status, 200, covered.state.body);
    assert.equal(covered.json().revoked, true);
    assert.notEqual(
      rt.store.db
        .prepare("SELECT revoked_at_ms FROM auth_devices WHERE device_id = ?")
        .get(narrower.deviceId).revoked_at_ms,
      null,
    );
  } finally {
    rt.close();
  }
});

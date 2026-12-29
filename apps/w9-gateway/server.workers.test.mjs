/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
/**
 * Gateway server tests — workers shard: worker polling + background bookkeeping: poller circuit breakers, auto-settle retries, zombie reconciliation, subagent runner and v3 board sync.
 *
 * Split from the former single server.test.mjs so node --test runs the shards in parallel;
 * shared imports and helpers live in _helpers/serverTestHarness.mjs.
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import {
  createGatewayServer,
  classifyWorkerReadError,
  createT3McpClient,
  createT3CliBridge,
  buildRemoteShellCommand,
  buildSubagentCommandSpec,
  createSubagentManager,
  buildSubagentLocalPath,
  truncateUtf8Tail,
  reapOrphanedSubagentProcess,
  waitForCondition,
  registerDispatchedWorker,
  patchBotJson,
  getTrackedWorker,
} from "./_helpers/serverTestHarness.mjs";

const assert = NodeAssert.default;
const fs = NodeFSP;
const http = NodeHttp;
const os = NodeOS;
const path = NodePath;
const test = NodeTest.default;

test("workerPoller status + lock are shared via the data-dir pool across dual-NIC listeners", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-poller-shared-"));
  const { createHash } = await import("node:crypto");
  const botKey = "bot-poller-lock";
  const clean = botKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const botFile = path.join(
    testDir,
    "bots",
    `${clean}__${createHash("sha256").update(botKey).digest("hex").slice(0, 10)}.json`,
  );
  await fs.mkdir(path.join(testDir, "bots"), { recursive: true });
  const nowIso = new Date().toISOString();
  await fs.writeFile(
    botFile,
    JSON.stringify({
      botKey,
      name: "锁测试",
      role: "助手",
      messages: [],
      memory: [],
      dispatchedWorkers: [
        {
          threadId: "w-lock-1",
          environmentId: "env-x",
          title: "锁测试任务",
          sourceAction: "dispatch_task",
          status: "dispatched",
          dispatchedAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    }),
  );

  let blockReads = false;
  let releaseRead = null;
  let gate = null;
  let readHits = 0;
  const readWorkerThread = async (args) => {
    readHits += 1;
    if (blockReads && gate) await gate;
    return {
      thread: {
        threadId: args.threadId,
        archived: false,
        settled: false,
        activeRunId: "run-lock-1",
        latestRunId: "run-lock-1",
        pendingRequestCount: 0,
        status: "running",
      },
      recentRuns: [],
      items: [],
    };
  };
  const common = {
    dataDir: testDir,
    sharedState: true,
    apiKey: "",
    enableMemoryReviewer: false,
    enableOutboxRestore: false,
    readWorkerThread,
  };
  const srvA = createGatewayServer({ ...common, workerPollIntervalMs: 60000 });
  const srvB = createGatewayServer({ ...common });
  await new Promise((resolve) => srvA.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => srvB.listen(0, "127.0.0.1", resolve));
  const baseA = `http://127.0.0.1:${srvA.address().port}`;
  const baseB = `http://127.0.0.1:${srvB.address().port}`;
  try {
    // Only the primary instance owns the timer (same as main() starting the poller on one listener).
    srvA.startWorkerPoller();
    const healthA0 = await (await fetch(`${baseA}/health`)).json();
    const healthB0 = await (await fetch(`${baseB}/health`)).json();
    assert.equal(healthA0.workerPoller.timerActive, true);
    assert.equal(healthA0.workerPoller.running, true);
    assert.equal(
      healthB0.workerPoller.timerActive,
      true,
      "shared timer state must be visible on the second listener",
    );
    assert.equal(
      healthB0.workerPoller.running,
      true,
      "second listener must not report running:false",
    );
    assert.equal(healthB0.workerPoller.intervalMs, healthA0.workerPoller.intervalMs);

    // Reconcile fired on B updates the shared snapshot visible on A too.
    const before = Date.now();
    const rec = await (await fetch(`${baseB}/api/reconcile-workers`, { method: "POST" })).json();
    assert.equal(rec.ok, true);
    assert.equal(typeof rec.workerPoller.lastTickAt, "string");
    assert.ok(Date.parse(rec.workerPoller.lastTickAt) >= before - 1000);
    const healthA1 = await (await fetch(`${baseA}/health`)).json();
    const healthB1 = await (await fetch(`${baseB}/health`)).json();
    assert.equal(healthA1.workerPoller.lastTickAt, rec.workerPoller.lastTickAt);
    assert.equal(healthB1.workerPoller.lastTickAt, rec.workerPoller.lastTickAt);
    assert.equal(healthA1.workerPoller.lastChecked, rec.workerPoller.lastChecked);
    assert.equal(healthA1.workerPoller.running, true);
    assert.equal(healthB1.workerPoller.running, true);

    // Shared poll lock: while A is mid-poll (blocked on the read), B's reconcile must short-circuit.
    gate = new Promise((resolve) => (releaseRead = resolve));
    blockReads = true;
    const hitsBefore = readHits;
    const pollA = srvA.pollActiveDispatchedWorkersOnce();
    const started = Date.now();
    while (readHits === hitsBefore && Date.now() - started < 3000)
      await new Promise((r) => setTimeout(r, 10));
    assert.ok(readHits > hitsBefore, "poll A must reach the worker read");
    const healthDuringA = await (await fetch(`${baseA}/health`)).json();
    const healthDuringB = await (await fetch(`${baseB}/health`)).json();
    assert.equal(healthDuringA.workerPoller.running, true);
    assert.equal(healthDuringB.workerPoller.running, true);
    const concurrentB = await (
      await fetch(`${baseB}/api/reconcile-workers`, { method: "POST" })
    ).json();
    assert.deepEqual(
      {
        checked: concurrentB.checked,
        reported: concurrentB.reported,
        settled: concurrentB.settled,
      },
      { checked: 0, reported: 0, settled: 0 },
      "in-flight poll lock must be shared across listeners",
    );
    releaseRead();
    const resA = await pollA;
    assert.ok(resA.checked >= 1, "server A's own poll must complete once the read returns");
    const healthAfterA = await (await fetch(`${baseA}/health`)).json();
    assert.equal(
      healthAfterA.workerPoller.running,
      true,
      "timer still active -> running stays true",
    );
    assert.equal(healthAfterA.workerPoller.timerActive, true);
  } finally {
    blockReads = false;
    releaseRead?.();
    await new Promise((resolve) => srvA.close(resolve));
    await new Promise((resolve) => srvB.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("H1-5 worker poller circuit-breaks offline environments, polls online envs concurrently, and dedups same-thread reads", async () => {
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-poll-backoff-"));
  const readCounts = new Map();
  let gate = null;
  let releaseGate = null;
  const readWorkerThread = async ({ environmentId, threadId }) => {
    readCounts.set(environmentId, (readCounts.get(environmentId) || 0) + 1);
    if (environmentId === "env-off") throw new Error("ssh connect timeout");
    await gate;
    return {
      thread: {
        threadId,
        archived: false,
        settled: false,
        activeRunId: "run-live",
        latestRunId: "run-live",
        pendingRequestCount: 0,
        status: "running",
      },
      recentRuns: [],
      items: [],
    };
  };
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    envPollBackoffMs: 200,
    readWorkerThread,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Offline environment: 3 workers -> only 2 reads may happen before the circuit opens.
    await registerDispatchedWorker(base, "env-off:bot-off", {
      messageId: "m-off-1",
      actionId: "a-off-1",
      threadId: "w-off-1",
      environmentId: "env-off",
      title: "离线任务1",
    });
    await registerDispatchedWorker(base, "env-off:bot-off", {
      messageId: "m-off-2",
      actionId: "a-off-2",
      threadId: "w-off-2",
      environmentId: "env-off",
      title: "离线任务2",
    });
    await registerDispatchedWorker(base, "env-off:bot-off", {
      messageId: "m-off-3",
      actionId: "a-off-3",
      threadId: "w-off-3",
      environmentId: "env-off",
      title: "离线任务3",
    });
    // Two online environments, each polled concurrently.
    await registerDispatchedWorker(base, "env-on-a:bot-a", {
      messageId: "m-a-1",
      actionId: "a-a-1",
      threadId: "w-on-a",
      environmentId: "env-on-a",
      title: "在线A",
    });
    // A second bot watching the SAME (environmentId, threadId): the read must be reused, not repeated.
    await registerDispatchedWorker(base, "env-on-a:bot-a2", {
      messageId: "m-a2-1",
      actionId: "a-a2-1",
      threadId: "w-on-a",
      environmentId: "env-on-a",
      title: "在线A复用",
    });
    await registerDispatchedWorker(base, "env-on-b:bot-b", {
      messageId: "m-b-1",
      actionId: "a-b-1",
      threadId: "w-on-b",
      environmentId: "env-on-b",
      title: "在线B",
    });

    gate = new Promise((resolve) => {
      releaseGate = resolve;
    });

    const pollPromise = server.pollActiveDispatchedWorkersOnce();
    const started = Date.now();
    while (
      !((readCounts.get("env-on-a") || 0) >= 1 && (readCounts.get("env-on-b") || 0) >= 1) &&
      Date.now() - started < 3000
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok((readCounts.get("env-on-a") || 0) >= 1, "env-on-a read must start");
    assert.ok(
      (readCounts.get("env-on-b") || 0) >= 1,
      "env-on-b read must start while env-on-a is still blocked (concurrent env polling, not serial)",
    );
    releaseGate();
    const poll1 = await pollPromise;

    assert.equal(
      readCounts.get("env-off"),
      2,
      "circuit must open after 2 consecutive failures and skip the 3rd worker",
    );
    assert.equal(
      readCounts.get("env-on-a"),
      1,
      "same (env, thread) read must be reused across tasks in one round",
    );
    assert.equal(readCounts.get("env-on-b"), 1);
    assert.equal(poll1.checked, 4, "2 offline attempts + 1 env-on-a read + 1 env-on-b read");

    // Round 2: offline env stays open (skipped, not blocking); online envs keep polling.
    const poll2 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(
      readCounts.get("env-off"),
      2,
      "open circuit must skip the offline env without waiting",
    );
    assert.equal(readCounts.get("env-on-a"), 2);
    assert.equal(readCounts.get("env-on-b"), 2);
    assert.equal(poll2.checked, 2);

    // After the backoff window expires, the offline env is retried once on the next round.
    // Sleeping past envPollBackoffMs (200ms) is monotonic: a late wakeup only makes the retry due.
    await new Promise((r) => setTimeout(r, 230));
    const poll3 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(
      readCounts.get("env-off"),
      3,
      "offline env must be retried after envPollBackoffMs",
    );
    assert.equal(readCounts.get("env-on-a"), 3);
    assert.equal(readCounts.get("env-on-b"), 3);
    assert.equal(poll3.checked, 3);
  } finally {
    releaseGate?.();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("I1 P1-4 thread-level read errors back off only that thread and never open the env circuit", async () => {
  assert.equal(
    classifyWorkerReadError(
      Object.assign(new Error("T3 MCP t3_thread_read tool error: thread not found"), {
        code: "THREAD_NOT_FOUND",
      }),
    ),
    "thread",
  );
  assert.equal(
    classifyWorkerReadError(new Error("Invalid threadId for t3 CLI bridge: abc")),
    "thread",
  );
  assert.equal(classifyWorkerReadError(new Error("T3 MCP HTTP 404: thread not found")), "thread");
  assert.equal(
    classifyWorkerReadError(
      Object.assign(new Error("t3 CLI not configured"), { code: "T3_CLI_UNCONFIGURED" }),
    ),
    "thread",
  );
  assert.equal(
    classifyWorkerReadError(new Error("t3 CLI returned non-JSON output: <html>")),
    "thread",
  );
  assert.equal(
    classifyWorkerReadError(
      Object.assign(new Error("ssh: connect to host 100.1.1.1 port 22: Connection timed out"), {
        code: "ETIMEDOUT",
      }),
    ),
    "transport",
  );
  assert.equal(
    classifyWorkerReadError(Object.assign(new Error("execFile killed"), { killed: true })),
    "transport",
  );
  assert.equal(classifyWorkerReadError(new Error("T3 MCP HTTP 503: busy")), "transport");
  assert.equal(
    classifyWorkerReadError(new Error("fetch failed: connect ECONNREFUSED 100.1.1.1:9")),
    "transport",
  );

  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-i1-poll-err-"));
  const reads = new Map();
  const readWorkerThread = async ({ threadId }) => {
    reads.set(threadId, (reads.get(threadId) || 0) + 1);
    if (threadId === "w-bad") {
      const err = new Error(`T3 MCP t3_thread_read tool error: thread not found: ${threadId}`);
      err.code = "THREAD_NOT_FOUND";
      throw err;
    }
    return {
      thread: {
        threadId,
        archived: false,
        settled: false,
        activeRunId: "run-live",
        latestRunId: "run-live",
        pendingRequestCount: 0,
        status: "running",
      },
      recentRuns: [{ runId: "run-live", status: "running" }],
      items: [],
    };
  };
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    envPollBackoffMs: 200,
    readWorkerThread,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await registerDispatchedWorker(base, "env-one:bot-i1-a", {
      messageId: "m-i1-bad",
      actionId: "a-i1-bad",
      threadId: "w-bad",
      environmentId: "env-one",
      title: "坏线程",
    });
    await registerDispatchedWorker(base, "env-one:bot-i1-b", {
      messageId: "m-i1-ok1",
      actionId: "a-i1-ok1",
      threadId: "w-ok-1",
      environmentId: "env-one",
      title: "健康线程1",
    });
    await registerDispatchedWorker(base, "env-one:bot-i1-c", {
      messageId: "m-i1-ok2",
      actionId: "a-i1-ok2",
      threadId: "w-ok-2",
      environmentId: "env-one",
      title: "健康线程2",
    });

    // Round 1: bad thread errors, but the healthy threads in the SAME env are still polled.
    const poll1 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(reads.get("w-bad"), 1);
    assert.equal(reads.get("w-ok-1"), 1, "thread-level error must not circuit-break the env");
    assert.equal(reads.get("w-ok-2"), 1, "thread-level error must not circuit-break the env");
    assert.equal(poll1.checked, 3);

    // Round 2: only the bad thread is backed off; healthy threads keep being read.
    const poll2 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(reads.get("w-bad"), 1, "bad thread must be backed off individually");
    assert.equal(reads.get("w-ok-1"), 2);
    assert.equal(reads.get("w-ok-2"), 2);
    assert.equal(poll2.checked, 2);

    // After the per-thread backoff expires, the bad thread is retried; healthy threads unaffected.
    // Sleeping past envPollBackoffMs (200ms) is monotonic: a late wakeup only makes the retry due.
    await new Promise((resolve) => setTimeout(resolve, 230));
    const poll3 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(reads.get("w-bad"), 2, "bad thread must be retried after backoff");
    assert.equal(reads.get("w-ok-1"), 3);
    assert.equal(reads.get("w-ok-2"), 3);
    assert.equal(poll3.checked, 3);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("J1 P2-7 environment-wide auth/path read errors classify as transport while thread-level errors stay thread", () => {
  assert.equal(classifyWorkerReadError(new Error("T3 MCP HTTP 401: Unauthorized")), "transport");
  assert.equal(classifyWorkerReadError(new Error("T3 MCP HTTP 403: Forbidden")), "transport");
  assert.equal(
    classifyWorkerReadError(Object.assign(new Error("spawn t3 ENOENT"), { code: "ENOENT" })),
    "transport",
  );
  assert.equal(
    classifyWorkerReadError(Object.assign(new Error("Command failed"), { code: 127 })),
    "transport",
  );
  assert.equal(
    classifyWorkerReadError(Object.assign(new Error("Command failed"), { code: "127" })),
    "transport",
  );
  assert.equal(classifyWorkerReadError(new Error("sh: t3: command not found")), "transport");
  assert.equal(classifyWorkerReadError(new Error("exit 127")), "transport");
  assert.equal(classifyWorkerReadError(new Error("exited with code 127")), "transport");
  assert.equal(
    classifyWorkerReadError(new Error("T3 Code has moved or been removed; reinstall it")),
    "transport",
  );

  assert.equal(
    classifyWorkerReadError(new Error("Thread nonexistent is no longer available")),
    "thread",
  );
  assert.equal(
    classifyWorkerReadError(new Error("Thread abc-123 is no longer available")),
    "thread",
  );
  assert.equal(classifyWorkerReadError(new Error("T3 MCP HTTP 404: thread not found")), "thread");
  assert.equal(classifyWorkerReadError(new Error("something totally unknown happened")), "thread");
});

test("M1 poller: v3 task lease set on in_progress and cleared at terminal, quiet interrupted syncs board to cancelled, already_done on a settled T3 thread backfills lastSettledAt", async () => {
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-board-"));
  const readStates = new Map();
  const settleCalls = [];
  const readStatesInit = (threadId, { settled = false, runId, runStatus, text = "输出" }) => ({
    thread: {
      threadId,
      title: threadId,
      archived: false,
      settled,
      activeRunId: null,
      latestRunId: runId,
      pendingRequestCount: 0,
    },
    recentRuns: [{ runId, ordinal: 1, status: runStatus }],
    items: [{ type: "assistant_message", runId, text }],
  });
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    readWorkerThread: async ({ environmentId, threadId }) =>
      JSON.parse(JSON.stringify(readStates.get(`${environmentId}:${threadId}`))),
    settleWorkerThread: async (args) => {
      settleCalls.push(args);
      return { ok: true, via: "t3-mcp", sequence: 1 };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = "env-board:home-board";
    const encoded = encodeURIComponent(botKey);
    const taskIdFor = (workerId) =>
      `w9task_${createHash("sha256").update(`${botKey}:${workerId}`).digest("hex").slice(0, 16)}`;
    await registerDispatchedWorker(base, botKey, {
      messageId: "m-b1",
      actionId: "a-b1",
      threadId: "w-int-1",
      environmentId: "env-board",
      title: "被中断任务",
    });
    await registerDispatchedWorker(base, botKey, {
      messageId: "m-b2",
      actionId: "a-b2",
      threadId: "w-settled-1",
      environmentId: "env-board",
      title: "已结算任务",
    });

    // Lease: in_progress carries lease_expires_at_ms = now + WORKER_POLL_MAX_AGE_MS (24h default).
    let intTask = server.v3Runtime.taskGraph.getTask(taskIdFor("env-board:w-int-1"));
    assert.ok(intTask, "dispatch must create a v3 task");
    assert.equal(intTask.status, "in_progress");
    assert.equal(typeof intTask.lease_expires_at_ms, "number");
    assert.ok(
      intTask.lease_expires_at_ms > Date.now() + 23 * 60 * 60 * 1000,
      "lease must be ~24h in the future",
    );
    assert.equal(typeof intTask.heartbeat_at_ms, "number");

    readStates.set(
      "env-board:w-int-1",
      readStatesInit("w-int-1", {
        runId: "run-int-1",
        runStatus: "interrupted",
        text: "被中断前的输出",
      }),
    );
    readStates.set(
      "env-board:w-settled-1",
      readStatesInit("w-settled-1", { settled: true, runId: "run-set-1", runStatus: "completed" }),
    );

    const p1 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(p1.reported, 0, "quiet interrupted / already_done must not synthesize reports");
    assert.equal(p1.settled, 0);
    assert.equal(settleCalls.length, 0, "already settled threads must never call the settle RPC");

    const bot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    const intEntry = bot.dispatchedWorkers.find((w) => w.threadId === "w-int-1");
    assert.equal(intEntry.status, "interrupted");
    assert.equal(intEntry.lastRunId, "run-int-1");
    intTask = server.v3Runtime.taskGraph.getTask(taskIdFor("env-board:w-int-1"));
    assert.equal(
      intTask.status,
      "cancelled",
      "quiet interrupted must sync the v3 board to cancelled",
    );
    assert.equal(intTask.lease_expires_at_ms, null, "terminal task must clear its lease");
    assert.equal(intTask.heartbeat_at_ms, null);

    const settledEntry = bot.dispatchedWorkers.find((w) => w.threadId === "w-settled-1");
    assert.equal(settledEntry.status, "completed");
    assert.ok(typeof settledEntry.watchStoppedAt === "string");
    assert.ok(
      typeof settledEntry.lastSettledAt === "string" && settledEntry.lastSettledAt.length > 0,
      "already_done settled threads must backfill lastSettledAt",
    );
    assert.equal(settledEntry.lastSettledRunId, "run-set-1");

    // Completed task clears its lease too.
    server.syncWorkerToV3Task({
      botKey,
      workerId: "env-board:w-settled-1",
      title: "已结算任务",
      eventKind: "completed",
    });
    const doneTask = server.v3Runtime.taskGraph.getTask(taskIdFor("env-board:w-settled-1"));
    assert.equal(doneTask.status, "completed");
    assert.equal(doneTask.lease_expires_at_ms, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("M1 poller: completed-but-unsettled worker retries settle by nextSettleRetryAtMs (legacy record), and zombie reconcile quota skips circuit-open environments", async () => {
  const completedThread = (threadId, runId, text = "任务已完成") => ({
    thread: {
      threadId,
      title: "任务",
      archived: false,
      settled: false,
      activeRunId: null,
      latestRunId: runId,
      pendingRequestCount: 0,
    },
    recentRuns: [{ runId, ordinal: 1, status: "completed" }],
    items: [{ type: "assistant_message", runId, text }],
  });

  const dir1 = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-legacy-retry-"));
  const readStates = new Map();
  const settleCalls = [];
  let failSettle = true;
  const server = createGatewayServer({
    dataDir: dir1,
    apiKey: "",
    enableMemoryReviewer: false,
    readWorkerThread: async ({ environmentId, threadId }) =>
      JSON.parse(JSON.stringify(readStates.get(`${environmentId}:${threadId}`))),
    settleWorkerThread: async (args) => {
      settleCalls.push(args);
      if (failSettle) throw new Error("T3 MCP HTTP 503: temporarily unavailable");
      return { ok: true, via: "t3-mcp", sequence: 7 };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = "env-retry2:home-retry2";
    const encoded = encodeURIComponent(botKey);
    readStates.set("env-retry2:w-legacy-1", completedThread("w-legacy-1", "run-leg-1"));
    await registerDispatchedWorker(base, botKey, {
      messageId: "m-leg-1",
      actionId: "a-leg-1",
      threadId: "w-legacy-1",
      environmentId: "env-retry2",
      title: "旧记录重试结算",
    });

    const p1 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(p1.reported, 1);
    assert.equal(p1.settled, 0);
    assert.equal(settleCalls.length, 1);
    let entry = await getTrackedWorker(base, encoded, "w-legacy-1");
    assert.equal(entry.status, "completed");
    assert.equal(entry.lastSettledAt, null);
    assert.ok(entry.nextSettleRetryAtMs > Date.now());

    // Simulate a legacy record (no explicit lastReportedState / lastReportId) whose retry window is due.
    await patchBotJson(dir1, botKey, (bot) => {
      const w = bot.dispatchedWorkers.find((x) => x.threadId === "w-legacy-1");
      delete w.lastReportedState;
      w.lastReportId = null;
      w.nextSettleRetryAtMs = Date.now() - 10;
      w.settleRetryCount = 0;
    });
    failSettle = false;
    const p2 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(p2.reported, 0, "retry must never duplicate the proactive report");
    assert.equal(p2.settled, 1);
    assert.equal(settleCalls.length, 2);
    entry = await getTrackedWorker(base, encoded, "w-legacy-1");
    assert.equal(entry.status, "completed");
    assert.ok(typeof entry.lastSettledAt === "string" && entry.lastSettledAt.length > 0);
    assert.equal(entry.lastSettledRunId, "run-leg-1");
    assert.equal(entry.settleRetryCount, 0);
    assert.equal(entry.nextSettleRetryAtMs, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir1, { recursive: true, force: true });
  }

  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), "w9-m1-zombie-circ-"));
  const zStates = new Map();
  const reads = [];
  const server2 = createGatewayServer({
    dataDir: dir2,
    apiKey: "",
    enableMemoryReviewer: false,
    readWorkerThread: async ({ environmentId, threadId }) => {
      reads.push(`${environmentId}:${threadId}`);
      return JSON.parse(JSON.stringify(zStates.get(`${environmentId}:${threadId}`)));
    },
  });
  await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
  const base2 = `http://127.0.0.1:${server2.address().port}`;
  try {
    const circBotKey = "env-circ:home-circ";
    const okBotKey = "env-ok:home-ok";
    for (let i = 1; i <= 3; i += 1) {
      zStates.set(`env-circ:w-circ-${i}`, completedThread(`w-circ-${i}`, `run-circ-${i}`));
      await registerDispatchedWorker(base2, circBotKey, {
        messageId: `m-circ-${i}`,
        actionId: `a-circ-${i}`,
        threadId: `w-circ-${i}`,
        environmentId: "env-circ",
        title: `熔断环境僵尸-${i}`,
      });
    }
    zStates.set("env-ok:w-ok-1", completedThread("w-ok-1", "run-ok-1"));
    await registerDispatchedWorker(base2, okBotKey, {
      messageId: "m-ok-1",
      actionId: "a-ok-1",
      threadId: "w-ok-1",
      environmentId: "env-ok",
      title: "正常环境僵尸",
    });
    const oldIso = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await patchBotJson(dir2, circBotKey, (bot) => {
      for (const w of bot.dispatchedWorkers) {
        w.dispatchedAt = oldIso;
        w.updatedAt = oldIso;
      }
    });
    await patchBotJson(dir2, okBotKey, (bot) => {
      for (const w of bot.dispatchedWorkers) {
        w.dispatchedAt = oldIso;
        w.updatedAt = oldIso;
      }
    });
    // Open the circuit for env-circ only.
    server2.pollerShared.envBackoff.set("env-circ", {
      failures: 2,
      openUntilMs: Date.now() + 600_000,
    });

    const p = await server2.pollActiveDispatchedWorkersOnce();
    assert.equal(p.reconciled, 1, "only the non-circuit env zombie may be reconciled");
    assert.deepEqual(
      reads,
      ["env-ok:w-ok-1"],
      "circuit-open environments must be skipped by the zombie quota",
    );
    const circBot = (
      await fetch(`${base2}/api/bots/${encodeURIComponent(circBotKey)}`).then((r) => r.json())
    ).bot;
    for (const w of circBot.dispatchedWorkers) {
      assert.equal(w.status, "dispatched", "circuit-open zombies must stay untouched this tick");
      assert.ok(!w.watchStoppedAt, "circuit-open zombies must not be marked stopped this tick");
    }
    const okBot = (
      await fetch(`${base2}/api/bots/${encodeURIComponent(okBotKey)}`).then((r) => r.json())
    ).bot;
    const okEntry = okBot.dispatchedWorkers.find((w) => w.threadId === "w-ok-1");
    assert.equal(okEntry.status, "completed");
    assert.ok(typeof okEntry.watchStoppedAt === "string");
  } finally {
    await new Promise((resolve) => server2.close(resolve));
    await fs.rm(dir2, { recursive: true, force: true });
  }
});

test("W1 P0-3 delegate_to_home_thread uses a per-dispatch unique v3 worker id (no collision with historical terminal tasks)", async () => {
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-delegate-v3-"));
  const homeThreadId = "home-w1-v3";
  const botKey = `env-w1v3:${homeThreadId}`;
  const encoded = encodeURIComponent(botKey);
  let dispatchSeq = 0;
  const sendCalls = [];
  let threadState = {
    thread: {
      threadId: homeThreadId,
      title: "常驻主线程",
      archived: false,
      settled: false,
      activeRunId: null,
      latestRunId: "run-base",
      pendingRequestCount: 0,
      status: "completed",
      runCount: 1,
    },
    messages: [{ role: "assistant", runId: "run-base", text: "历史回复" }],
    recentRuns: [{ runId: "run-base", status: "completed" }],
    items: [{ type: "assistant_message", text: "历史回复" }],
  };
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      dispatchSeq += 1;
      const seq = dispatchSeq;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `tc-dispatch-${seq}`,
                  function: {
                    name: "delegate_to_home_thread",
                    arguments: JSON.stringify({
                      title: `看板派发${seq}`,
                      instruction: `检查三台 Mac 的磁盘 ${seq}`,
                    }),
                  },
                },
              ],
            },
          },
        ],
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const server = createGatewayServer({
    dataDir: testDir,
    cliproxyBase: `http://127.0.0.1:${upstream.address().port}`,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    readWorkerThread: async () => JSON.parse(JSON.stringify(threadState)),
    sendWorkerThread: async (args) => {
      sendCalls.push(args);
      return { ok: true, via: "test-send", runId: `run-disp-${sendCalls.length}` };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const taskIdFor = (workerId) =>
    `w9task_${createHash("sha256").update(`${botKey}:${workerId}`).digest("hex").slice(0, 16)}`;
  const chat = async () => {
    const res = await fetch(`${base}/api/bots/${encoded}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "帮我巡检三台 Mac 的磁盘" }),
    });
    const sse = await res.text();
    const done = JSON.parse(sse.match(/event: done\ndata: ([^\n]+)/)[1]);
    return done.message.actions.find((a) => a.name === "delegate_to_home_thread");
  };
  try {
    const act1 = await chat();
    assert.equal(act1.status, "dispatched");
    const v3WorkerId1 = `env-w1v3:${homeThreadId}:tc-dispatch-1`;
    assert.equal(act1.v3WorkerId, v3WorkerId1, "action must record the per-dispatch v3 worker id");
    let bot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    let homeEntry = bot.dispatchedWorkers.find((w) => w.threadId === homeThreadId);
    assert.equal(
      homeEntry.v3WorkerId,
      v3WorkerId1,
      "tracked dispatchedWorker entry must persist v3WorkerId",
    );
    const taskId1 = taskIdFor(v3WorkerId1);
    let task1 = server.v3Runtime.taskGraph.getTask(taskId1);
    assert.ok(task1, "dispatch #1 must create its own v3 task");
    assert.equal(task1.status, "in_progress");
    assert.equal(task1.origin_kind, "w9bots_chat");
    assert.equal(task1.origin_id, v3WorkerId1);
    assert.ok(
      typeof task1.lease_expires_at_ms === "number" && task1.lease_expires_at_ms > Date.now(),
    );
    assert.equal(
      server.v3Runtime.taskGraph.getTask(taskIdFor(`env-w1v3:${homeThreadId}`)),
      undefined,
      "must not write the legacy fixed-hash task id",
    );

    // Poller completes run #1 → the SAME v3 task transitions to completed.
    threadState = {
      thread: {
        threadId: homeThreadId,
        title: "常驻主线程",
        archived: false,
        settled: false,
        activeRunId: null,
        latestRunId: "run-disp-1",
        pendingRequestCount: 0,
        status: "completed",
        runCount: 2,
      },
      messages: [{ role: "assistant", runId: "run-disp-1", text: "第一轮完成" }],
      recentRuns: [{ runId: "run-disp-1", status: "completed" }],
      items: [{ type: "assistant_message", text: "第一轮完成" }],
    };
    const poll1 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(poll1.reported, 1);
    task1 = server.v3Runtime.taskGraph.getTask(taskId1);
    assert.equal(
      task1.status,
      "completed",
      "proactive-report must update the SAME per-dispatch v3 task",
    );
    assert.equal(task1.lease_expires_at_ms, null, "terminal state clears the v3 task lease");

    const act2 = await chat();
    assert.equal(act2.status, "dispatched");
    const v3WorkerId2 = `env-w1v3:${homeThreadId}:tc-dispatch-2`;
    assert.equal(act2.v3WorkerId, v3WorkerId2);
    assert.notEqual(v3WorkerId2, v3WorkerId1);
    const taskId2 = taskIdFor(v3WorkerId2);
    assert.notEqual(taskId2, taskId1);
    let task2 = server.v3Runtime.taskGraph.getTask(taskId2);
    assert.ok(
      task2,
      "second dispatch must create a fresh v3 task (not collide with the historical terminal one)",
    );
    assert.equal(task2.status, "in_progress");
    assert.equal(
      server.v3Runtime.taskGraph.getTask(taskId1).status,
      "completed",
      "historical task stays completed",
    );
    bot = (await fetch(`${base}/api/bots/${encoded}`).then((r) => r.json())).bot;
    homeEntry = bot.dispatchedWorkers.find((w) => w.threadId === homeThreadId);
    assert.equal(
      homeEntry.v3WorkerId,
      v3WorkerId2,
      "re-armed home entry points at the newest dispatch's v3 task",
    );

    // Poller completes run #2 → task #2 completed.
    threadState = {
      thread: {
        threadId: homeThreadId,
        title: "常驻主线程",
        archived: false,
        settled: false,
        activeRunId: null,
        latestRunId: "run-disp-2",
        pendingRequestCount: 0,
        status: "completed",
        runCount: 3,
      },
      messages: [{ role: "assistant", runId: "run-disp-2", text: "第二轮完成" }],
      recentRuns: [{ runId: "run-disp-2", status: "completed" }],
      items: [{ type: "assistant_message", text: "第二轮完成" }],
    };
    const poll2 = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(poll2.reported, 1);
    task2 = server.v3Runtime.taskGraph.getTask(taskId2);
    assert.equal(task2.status, "completed");
    assert.equal(server.v3Runtime.taskGraph.getTask(taskId1).status, "completed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P0-3 orphaned subagents reconcile their v3 tasks to blocked (hook + sweep + startup, live subagents skipped)", async () => {
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-orphan-v3-"));
  const orphanBotKey = "env-w1orphan:home-orphan";
  const cleaned = orphanBotKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const botFile = path.join(
    testDir,
    "bots",
    `${cleaned}__${createHash("sha256").update(orphanBotKey).digest("hex").slice(0, 10)}.json`,
  );
  await fs.mkdir(path.dirname(botFile), { recursive: true });
  await fs.writeFile(
    botFile,
    JSON.stringify({
      botKey: orphanBotKey,
      messages: [],
      subagents: [
        {
          subagentId: "subagent_orphan_w1",
          status: "running",
          title: "孤儿任务一",
          agent: "claude",
        },
        {
          subagentId: "subagent_orphan_w2",
          status: "running",
          title: "孤儿任务二",
          agent: "claude",
        },
      ],
    }),
    "utf8",
  );
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    subagentExecutor: async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { status: "cancelled" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const taskIdFor = (botKey, workerId) =>
    `w9task_${createHash("sha256").update(`${botKey}:${workerId}`).digest("hex").slice(0, 16)}`;
  try {
    // Orphan task (never reported) + a phantom task with no subagent at all.
    server.syncWorkerToV3Task({
      botKey: orphanBotKey,
      workerId: "subagent_orphan_w1",
      title: "孤儿任务一",
      eventKind: "dispatched",
    });
    const ghostBotKey = "env-w1orphan:ghost-bot";
    server.syncWorkerToV3Task({
      botKey: ghostBotKey,
      workerId: "subagent_ghost_w1",
      title: "幽灵任务",
      eventKind: "dispatched",
    });
    const orphanTask1Id = taskIdFor(orphanBotKey, "subagent_orphan_w1");
    const ghostTaskId = taskIdFor(ghostBotKey, "subagent_ghost_w1");
    assert.equal(server.v3Runtime.taskGraph.getTask(orphanTask1Id).status, "in_progress");
    assert.equal(server.v3Runtime.taskGraph.getTask(ghostTaskId).status, "in_progress");

    // A live in-memory subagent (spawned via REST) keeps its own in_progress v3 task through the sweep.
    const liveBotKey = "env-w1orphan:live-bot";
    const spawned = await fetch(`${base}/api/bots/${encodeURIComponent(liveBotKey)}/subagents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "活着的任务", brief: "等待取消", timeoutSec: 600 }),
    }).then((r) => r.json());
    assert.equal(spawned.ok, true);
    const liveSubagentId = spawned.subagent.subagentId;
    assert.ok(liveSubagentId.startsWith("subagent_"));
    const liveTaskId = taskIdFor(liveBotKey, liveSubagentId);
    const liveTask = server.v3Runtime.taskGraph.getTask(liveTaskId);
    assert.ok(
      liveTask,
      "POST /subagents must write the subagent onto the v3 Kanban board at start",
    );
    assert.equal(liveTask.status, "in_progress");
    assert.equal(liveTask.origin_kind, "w9bots_chat");
    assert.equal(liveTask.origin_id, liveSubagentId);

    // Sweep: tasks with no running subagent → blocked + lease cleared. The orphan is still
    // recorded `running` on disk at this point (reconcileOrphanedSubagents has not run yet), so
    // it counts as alive; the phantom task with no matching subagent is blocked; the live
    // in-memory subagent task is untouched.
    const sweep = server.reconcileSubagentV3Tasks();
    assert.equal(
      sweep.blocked,
      1,
      `expected exactly the phantom task blocked, got ${sweep.blocked}`,
    );
    assert.equal(
      server.v3Runtime.taskGraph.getTask(orphanTask1Id).status,
      "in_progress",
      "a subagent still recorded running on disk is not treated as an orphan by the sweep",
    );
    assert.equal(server.v3Runtime.taskGraph.getTask(ghostTaskId).status, "blocked");
    assert.equal(server.v3Runtime.taskGraph.getTask(ghostTaskId).lease_expires_at_ms, null);
    assert.equal(
      server.v3Runtime.taskGraph.getTask(liveTaskId).status,
      "in_progress",
      "a running subagent's task must never be blocked",
    );

    // Cleanly cancel the live subagent (its task ends cancelled via the normal completion path).
    const cancelled = await fetch(
      `${base}/api/bots/${encodeURIComponent(liveBotKey)}/subagents/${encodeURIComponent(liveSubagentId)}/cancel`,
      { method: "POST" },
    ).then((r) => r.json());
    assert.equal(cancelled.subagent.status, "cancelled");

    // Hook: reconcileOrphanedSubagents marks disk orphans failed AND mirrors onto their v3 tasks
    // (w1 was still `running` on disk so its task is still in_progress; w2 gets a fresh task).
    server.syncWorkerToV3Task({
      botKey: orphanBotKey,
      workerId: "subagent_orphan_w2",
      title: "孤儿任务二",
      eventKind: "dispatched",
    });
    const orphanTask2Id = taskIdFor(orphanBotKey, "subagent_orphan_w2");
    assert.equal(server.v3Runtime.taskGraph.getTask(orphanTask2Id).status, "in_progress");
    const reconciled = await server.reconcileOrphanedSubagents();
    assert.equal(reconciled.changed, 1);
    const saved = JSON.parse(await fs.readFile(botFile, "utf8"));
    for (const sub of saved.subagents) {
      assert.equal(sub.status, "failed");
      assert.match(sub.error, /Gateway 进程已重启/);
    }
    const orphan1After = server.v3Runtime.taskGraph.getTask(orphanTask1Id);
    assert.equal(
      orphan1After.status,
      "blocked",
      "orphan hook must move the orphaned subagent's v3 task to blocked",
    );
    assert.equal(orphan1After.lease_expires_at_ms, null);
    const orphan2 = server.v3Runtime.taskGraph.getTask(orphanTask2Id);
    assert.equal(
      orphan2.status,
      "blocked",
      "orphan hook must move the orphaned subagent's v3 task to blocked",
    );
    assert.equal(orphan2.lease_expires_at_ms, null);
    // The hook never fabricates a v3 task for an orphan that had none.
    assert.equal(
      server.v3Runtime.taskGraph.getTask(
        taskIdFor("env-w1orphan:no-such-bot", "subagent_never_existed"),
      ),
      undefined,
    );

    // Startup sweep: a phantom in_progress subagent task is blocked when a new gateway boots.
    const startupBotKey = "env-w1orphan:startup-bot";
    server.syncWorkerToV3Task({
      botKey: startupBotKey,
      workerId: "subagent_startup_ghost",
      title: "重启幽灵",
      eventKind: "dispatched",
    });
    const startupTaskId = taskIdFor(startupBotKey, "subagent_startup_ghost");
    assert.equal(server.v3Runtime.taskGraph.getTask(startupTaskId).status, "in_progress");
    const second = createGatewayServer({
      dataDir: testDir,
      apiKey: "",
      enableMemoryReviewer: false,
    });
    await new Promise((resolve) => second.listen(0, "127.0.0.1", resolve));
    try {
      const startupTask = second.v3Runtime.taskGraph.getTask(startupTaskId);
      assert.equal(
        startupTask.status,
        "blocked",
        "createGatewayServer startup sweep must block phantom subagent tasks",
      );
      assert.equal(startupTask.lease_expires_at_ms, null);
    } finally {
      await new Promise((resolve) => second.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("W1 P0-3 subagentRunner hardening: UTF-8 safe truncation, PATH, process-group reap, provider warn, grace-before-remote-cleanup, redaction", async () => {
  assert.equal(truncateUtf8Tail("甲乙丙丁", 5), "丁");
  assert.equal(truncateUtf8Tail("甲乙", 4), "乙");
  assert.equal(truncateUtf8Tail("甲a", 2), "a");
  assert.equal(truncateUtf8Tail("abc", 10), "abc");
  assert.equal(truncateUtf8Tail("甲乙丙丁", 0), "");
  assert.equal(truncateUtf8Tail("甲乙丙丁", 12), "甲乙丙丁");

  const localPath = buildSubagentLocalPath({
    HOME: "/tmp/nonexistent-w1-home",
    PATH: "/usr/bin:/bin",
  });
  assert.ok(localPath.split(":").includes("/usr/bin"));
  assert.ok(localPath.split(":").includes("/bin"));
  assert.ok(localPath.split(":").every((p) => p.length > 0));
  const remoteCmd = buildRemoteShellCommand({
    bin: "codex",
    args: ["exec", "-C", "/tmp", "--json", "-"],
    cwd: "/tmp",
    pidfile: "/tmp/w9_subagent_w1.pid",
  });
  for (const dir of ["$HOME/.npm-global/bin", "$HOME/.local/share/pnpm", "$HOME/.bun/bin"]) {
    assert.ok(remoteCmd.includes(dir), `remote PATH must include ${dir}`);
  }
  assert.match(remoteCmd, /\[ -d "\$_w9d" \] && PATH="\$_w9d:\$PATH"/);
  // Independent process group (perl setpgid + exec, sub-shell fallback) + group kill in trap.
  assert.match(remoteCmd, /POSIX::setpgid\(0,0\); exec @ARGV/);
  assert.match(remoteCmd, /exec 3<&0/);
  assert.match(remoteCmd, /child=\$!/);
  assert.match(remoteCmd, /kill -TERM -- -"\$child"/);
  assert.match(remoteCmd, /rm -f/);

  const sshCalls = [];
  const reapRes = await reapOrphanedSubagentProcess(
    {
      expectedCmd: "claude",
      remotePidFile: "/tmp/w9_subagent_sub_x.pid",
      sshTarget: "remote-worker-1",
    },
    {
      execFileFn: async (file, args) => {
        sshCalls.push({ file, args });
        return { stdout: "", stderr: "" };
      },
    },
  );
  assert.equal(reapRes.ok, true);
  assert.equal(reapRes.remote, true);
  assert.equal(sshCalls.length, 1);
  assert.equal(sshCalls[0].file, "ssh");
  const remoteReap = sshCalls[0].args.at(-1);
  assert.match(remoteReap, /kill -TERM -- -"\$pid" 2>\/dev\/null \|\| kill -TERM "\$pid"/);
  assert.match(remoteReap, /sleep 0\.2; kill -KILL -- -"\$pid"/);

  const prevProviderMap = process.env.W9_SUBAGENT_CODEX_PROVIDER_BY_HOST;
  const prevWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.map(String).join(" "));
  try {
    process.env.W9_SUBAGENT_CODEX_PROVIDER_BY_HOST = "{not valid json";
    const spec = buildSubagentCommandSpec({
      subagentId: "prov-1",
      title: "t",
      brief: "b",
      agent: "codex",
      model: "gpt-6.3-astra",
      targetMachine: "Mac mini Server",
      cwd: "/tmp",
    });
    assert.equal(spec.agent, "codex");
    assert.ok(
      warned.some(
        (w) => w.includes("W9_SUBAGENT_CODEX_PROVIDER_BY_HOST") && w.includes("not valid JSON"),
      ),
      `expected provider JSON warn, got ${JSON.stringify(warned)}`,
    );
  } finally {
    console.warn = prevWarn;
    if (prevProviderMap === undefined) delete process.env.W9_SUBAGENT_CODEX_PROVIDER_BY_HOST;
    else process.env.W9_SUBAGENT_CODEX_PROVIDER_BY_HOST = prevProviderMap;
  }

  const manager = createSubagentManager({
    executor: async ({ writeStdout, writeStderr }) => {
      writeStdout("甲".repeat(700_000));
      writeStdout("\n完成 secret=sk-proj-abcdefghijklmnopqrstuvwxyz\n");
      writeStderr("stderr secret=sk-proj-abcdefghijklmnopqrstuvwxyz");
      return { exitCode: 0 };
    },
  });
  const captured = await manager.spawn({ title: "捕获", brief: "x", timeoutSec: 20 }).promise;
  assert.equal(captured.status, "completed");
  assert.equal(
    captured.summary.includes("\uFFFD"),
    false,
    "UTF-8 tail truncation must not produce replacement chars",
  );
  assert.equal(captured.outputPreview.includes("\uFFFD"), false);
  assert.ok(captured.outputPreview.includes("完成"), "tail output must be preserved");
  assert.equal(
    captured.summary.includes("sk-proj-"),
    false,
    "summary must be redacted by the runner",
  );
  assert.equal(
    captured.outputPreview.includes("sk-proj-"),
    false,
    "outputPreview must be redacted by the runner",
  );
  manager.dispose();

  const managerErr = createSubagentManager({
    executor: async ({ writeStderr }) => {
      writeStderr("boom secret=sk-proj-abcdefghijklmnopqrstuvwxyz");
      return { status: "failed", error: "失败 secret=sk-proj-abcdefghijklmnopqrstuvwxyz" };
    },
  });
  const failedRun = await managerErr.spawn({ title: "失败", brief: "x", timeoutSec: 20 }).promise;
  assert.equal(failedRun.status, "failed");
  assert.equal(
    String(failedRun.error || "").includes("sk-proj-"),
    false,
    "error must be redacted by the runner",
  );
  assert.equal(String(failedRun.summary || "").includes("sk-proj-"), false);
  managerErr.dispose();

  const prevSubagentRoutes = process.env.W9_SUBAGENT_SSH_MAP;
  process.env.W9_SUBAGENT_SSH_MAP = JSON.stringify({
    "Demo Worker": { mode: "ssh", sshHost: "demo-worker", defaultCwd: "/home/dev" },
  });
  const reapCalls = [];
  const cleanupWarns = [];
  const manager2 = createSubagentManager({
    minTimeoutMs: 30,
    timeoutGraceMs: 70,
    executor: async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { status: "timeout" };
    },
    reapFn: async (args) => {
      reapCalls.push({ at: Date.now(), args });
      return { ok: false, reason: "remote_reap_failed", error: "ssh: connect timeout" };
    },
    warn: (...args) => cleanupWarns.push(args.map(String).join(" ")),
  });
  try {
    const spawnedAt = Date.now();
    const timedOut = await manager2.spawn({
      title: "远端超时",
      brief: "x",
      targetMachine: "Demo Worker",
      cwd: "/home/dev",
      timeoutSec: 0.03,
    }).promise;
    assert.equal(timedOut.status, "timeout");
    assert.equal(
      reapCalls.length,
      0,
      "remote cleanup must NOT run immediately (old 0.2s race left remote orphans)",
    );
    // Deterministic wait: poll until the grace timer fires instead of guessing a fixed sleep.
    await waitForCondition(() => reapCalls.length >= 1, 3000);
    assert.equal(reapCalls.length, 1, "remote cleanup must run after graceMs");
    assert.ok(
      reapCalls[0].at - spawnedAt >= 65,
      `remote cleanup must wait graceMs (elapsed ${reapCalls[0].at - spawnedAt}ms)`,
    );
    assert.match(reapCalls[0].args.remotePidFile, /^\/tmp\/w9_subagent_/);
    assert.equal(reapCalls[0].args.sshTarget, "demo-worker");
    assert.equal(reapCalls[0].args.expectedCmd, "codex");
    assert.ok(
      cleanupWarns.some(
        (w) => w.includes("remote cleanup incomplete") && w.includes("remote_reap_failed"),
      ),
      `cleanup failure must be logged as a warning, got ${JSON.stringify(cleanupWarns)}`,
    );

    // cancel path: also waits graceMs before remote reap.
    reapCalls.length = 0;
    const cancelPending = manager2.spawn({
      title: "远端取消",
      brief: "x",
      targetMachine: "Demo Worker",
      cwd: "/home/dev",
      timeoutSec: 600,
    });
    await new Promise((r) => setTimeout(r, 20));
    const cancelAt = Date.now();
    const cancelRes = manager2.cancel(cancelPending.subagentId);
    assert.equal(cancelRes.cancelled, true);
    await cancelPending.promise.catch(() => {});
    assert.equal(reapCalls.length, 0, "cancel must also wait graceMs before remote reap");
    await waitForCondition(() => reapCalls.length >= 1, 3000);
    assert.equal(reapCalls.length, 1);
    assert.ok(
      reapCalls[0].at - cancelAt >= 65,
      `cancel remote reap must wait graceMs (elapsed ${reapCalls[0].at - cancelAt}ms)`,
    );
  } finally {
    manager2.dispose();
    if (prevSubagentRoutes === undefined) {
      delete process.env.W9_SUBAGENT_SSH_MAP;
    } else {
      process.env.W9_SUBAGENT_SSH_MAP = prevSubagentRoutes;
    }
  }
});

test("W1 P0-3 subagent start via REST lands on the v3 board and persistSubagentState redacts running/completed output on disk", async () => {
  const { createHash } = await import("node:crypto");
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-w1-subagent-redact-"));
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    subagentExecutor: async () => ({
      exitCode: 0,
      output: "结论 secret=sk-proj-abcdefghijklmnopqrstuvwxyz",
    }),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = "env-w1sub:home-sub";
    const created = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/subagents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "REST 子代理", brief: "整理报告" }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    const subagentId = created.subagent.subagentId;
    const taskId = `w9task_${createHash("sha256").update(`${botKey}:${subagentId}`).digest("hex").slice(0, 16)}`;
    assert.ok(
      server.v3Runtime.taskGraph.getTask(taskId),
      "REST subagent start must create a v3 task",
    );
    // Wait for the subagent to finish and persist.
    const drainStart = Date.now();
    let entry = null;
    while (Date.now() - drainStart < 3000) {
      const subs = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/subagents`).then(
        (r) => r.json(),
      );
      entry = subs.subagents.find((s) => s.subagentId === subagentId);
      if (entry && entry.status === "completed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(entry && entry.status === "completed");
    // Read the raw bot JSON straight from disk (bypasses GET redaction).
    const cleaned = botKey.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
    const file = path.join(
      testDir,
      "bots",
      `${cleaned}__${createHash("sha256").update(botKey).digest("hex").slice(0, 10)}.json`,
    );
    const raw = await fs.readFile(file, "utf8");
    assert.equal(
      raw.includes("sk-proj-"),
      false,
      "persistSubagentState must redact output/summary/error before disk write",
    );
    const saved = JSON.parse(raw);
    const stored = saved.subagents.find((s) => s.subagentId === subagentId);
    assert.ok(stored);
    assert.ok(String(stored.summary || "").includes("[REDACTED]"));
    assert.equal(String(stored.outputPreview || "").includes("sk-proj-"), false);
    assert.equal(
      saved.messages.some((m) => String(m.content || "").includes("sk-proj-")),
      false,
      "subagent report message must be redacted",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test("P5 MCP session pool: reuses session across sequential + concurrent RPCs, auto-reconnects once on 404/transport error, and respects W9_T3_MCP_POOL=0", async () => {
  let initCount = 0;
  let initializedCount = 0;
  let toolCallCount = 0;
  let deleteCount = 0;
  let sessionSeq = 0;
  const activeSessionIds = new Set();
  let forceAll404 = false;

  const mockMcp = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      deleteCount += 1;
      const sid = req.headers["mcp-session-id"];
      if (sid) activeSessionIds.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (body.method === "initialize") {
      initCount += 1;
      const sid = `pooled-sess-${++sessionSeq}`;
      activeSessionIds.add(sid);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "mock-t3", version: "1.0" },
          },
        }),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      initializedCount += 1;
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/call") {
      toolCallCount += 1;
      const sid = req.headers["mcp-session-id"];
      if (forceAll404 || !sid || !activeSessionIds.has(sid)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              thread: {
                threadId: body.params?.arguments?.threadId,
                status: "completed",
                settled: false,
              },
              recentRuns: [],
              items: [],
              sessionUsed: sid,
            },
          },
        }),
      );
      return;
    }
    res.writeHead(400);
    res.end();
  });

  await new Promise((resolve) => mockMcp.listen(0, "127.0.0.1", resolve));
  const mcpUrl = `http://127.0.0.1:${mockMcp.address().port}/mcp`;
  const prevPoolEnv = process.env.W9_T3_MCP_POOL;

  try {
    delete process.env.W9_T3_MCP_POOL;
    const client = createT3McpClient({ mcpUrl, token: "tok-pool", localEnvironmentId: "env-a" });

    // 1. Concurrent cold calls coalesce onto a SINGLE initialize handshake
    const batch = await Promise.all([
      client.readThread({ environmentId: "env-a", threadId: "t-1" }),
      client.readThread({ environmentId: "env-a", threadId: "t-2" }),
      client.readThread({ environmentId: "env-a", threadId: "t-3" }),
    ]);
    assert.equal(initCount, 1, "concurrent cold calls must coalesce into 1 initialize");
    assert.equal(
      initializedCount,
      1,
      "concurrent cold calls must coalesce into 1 notifications/initialized",
    );
    assert.equal(toolCallCount, 3);
    assert.equal(deleteCount, 0, "pooled session must stay open");
    assert.deepEqual(
      batch.map((r) => r.sessionUsed),
      ["pooled-sess-1", "pooled-sess-1", "pooled-sess-1"],
    );

    // 2. Subsequent RPC reuses cached session (1 HTTP request, 0 extra initialize)
    const r4 = await client.readThread({ environmentId: "env-a", threadId: "t-4" });
    assert.equal(r4.sessionUsed, "pooled-sess-1");
    assert.equal(initCount, 1);
    assert.equal(toolCallCount, 4);

    // 3. Server expires session (404) -> client auto-invalidates and reconnects ONCE
    activeSessionIds.clear();
    const r5 = await client.readThread({ environmentId: "env-a", threadId: "t-5" });
    assert.equal(r5.sessionUsed, "pooled-sess-2", "expired session must seamlessly reconnect");
    assert.equal(initCount, 2, "404 expiry must trigger exactly 1 re-initialize");
    assert.equal(client.getPoolStats().reconnects, 1);

    // 4. Persistent 404 stops after 1 retry (never loops infinitely)
    forceAll404 = true;
    await assert.rejects(
      () => client.readThread({ environmentId: "env-a", threadId: "t-fail" }),
      /T3 MCP HTTP 404/,
    );
    assert.equal(initCount, 3, "persistent 404 must retry at most once");
    forceAll404 = false;

    // 5. Explicit close() sends DELETE for cached session
    await client.readThread({ environmentId: "env-a", threadId: "t-6" });
    await client.close();
    assert.equal(deleteCount, 1, "close() must DELETE the active pooled session");
    assert.equal(client.getPoolStats().size, 0);

    // 6. Transport error on cached session triggers 1 reconnect
    let failFirstTransport = true;
    let transportInits = 0;
    const flakyFetch = async (url, init) => {
      const parsed = init?.body ? JSON.parse(init.body) : null;
      if (parsed?.method === "initialize") transportInits += 1;
      if (parsed?.method === "tools/call" && failFirstTransport) {
        failFirstTransport = false;
        throw new TypeError("fetch failed: socket hang up");
      }
      return fetch(url, init);
    };
    const flakyClient = createT3McpClient({
      mcpUrl,
      token: "tok-pool",
      localEnvironmentId: "env-a",
      fetchImpl: flakyFetch,
    });
    const f1 = await flakyClient.readThread({ environmentId: "env-a", threadId: "t-flaky" });
    assert.equal(f1.thread.threadId, "t-flaky");
    assert.equal(transportInits, 2, "transport error on tools/call must trigger 1 reconnect");
    await flakyClient.close();

    // 7. W9_T3_MCP_POOL=0 reverts immediately to legacy 4-HTTP-per-call mode
    process.env.W9_T3_MCP_POOL = "0";
    const beforeInit = initCount;
    const beforeDel = deleteCount;
    const unpooled = createT3McpClient({ mcpUrl, token: "tok-pool", localEnvironmentId: "env-a" });
    await unpooled.readThread({ environmentId: "env-a", threadId: "u-1" });
    await unpooled.readThread({ environmentId: "env-a", threadId: "u-2" });
    assert.equal(initCount - beforeInit, 2, "W9_T3_MCP_POOL=0 must initialize on every call");
    assert.equal(deleteCount - beforeDel, 2, "W9_T3_MCP_POOL=0 must DELETE after every call");
    assert.equal(unpooled.getPoolStats().enabled, false);
  } finally {
    if (prevPoolEnv === undefined) delete process.env.W9_T3_MCP_POOL;
    else process.env.W9_T3_MCP_POOL = prevPoolEnv;
    mockMcp.closeAllConnections?.();
    await new Promise((resolve) => mockMcp.close(resolve));
  }
});

test("P5 SSH ControlMaster: enables safe per-process ControlPath under tmpdir and disables cleanly with W9_T3_MCP_POOL=0", async () => {
  const prevPoolEnv = process.env.W9_T3_MCP_POOL;
  const calls = [];
  const execFileImpl = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    return {
      stdout: JSON.stringify({ thread: { threadId: "t-1", status: "running" }, messages: [] }),
      stderr: "",
    };
  };
  try {
    delete process.env.W9_T3_MCP_POOL;
    const bridge = createT3CliBridge({
      localEnvironmentId: "env-local",
      cliHosts: {
        "env-r1": { ssh: "runner@192.0.2.10", t3Bin: "/usr/local/bin/t3" },
        "env-r2": { ssh: "runner@192.0.2.20", t3Bin: "/usr/local/bin/t3" },
      },
      execFileImpl,
    });
    await bridge.readThread({ environmentId: "env-r1", threadId: "t-1" });
    await bridge.readThread({ environmentId: "env-r1", threadId: "t-2" });
    await bridge.readThread({ environmentId: "env-r2", threadId: "t-3" });

    const cp1 = calls[0].args.find((a) => a.startsWith("ControlPath="));
    const cp2 = calls[1].args.find((a) => a.startsWith("ControlPath="));
    const cp3 = calls[2].args.find((a) => a.startsWith("ControlPath="));
    assert.ok(calls[0].args.includes("ControlMaster=auto"));
    assert.ok(calls[0].args.includes("ControlPersist=120s"));
    assert.ok(cp1 && cp1 === cp2, "same SSH host must reuse the same ControlPath");
    assert.notEqual(cp1, cp3, "different SSH hosts must use distinct ControlPaths");
    const rawPath = cp1.slice("ControlPath=".length);
    assert.ok(rawPath.includes(`w9s-${process.pid}-`), "ControlPath must be scoped per process");
    assert.ok(Buffer.byteLength(rawPath, "utf8") <= 96, "ControlPath must stay <= 96 bytes");
    assert.ok(
      rawPath.startsWith(os.tmpdir()) || rawPath.startsWith("/tmp/"),
      "ControlPath must reside under os.tmpdir() (or /tmp fallback)",
    );

    // W9_T3_MCP_POOL=0 omits ControlMaster/ControlPath/ControlPersist
    process.env.W9_T3_MCP_POOL = "0";
    await bridge.readThread({ environmentId: "env-r1", threadId: "t-rollback" });
    assert.equal(
      calls[3].args.some(
        (a) =>
          a.startsWith("ControlMaster=") ||
          a.startsWith("ControlPath=") ||
          a.startsWith("ControlPersist="),
      ),
      false,
      "W9_T3_MCP_POOL=0 must disable SSH ControlMaster multiplexing",
    );
  } finally {
    if (prevPoolEnv === undefined) delete process.env.W9_T3_MCP_POOL;
    else process.env.W9_T3_MCP_POOL = prevPoolEnv;
  }
});

test("P5 bounded concurrent intra-env worker polling (concurrency=3): parallelizes same-env reads, isolates errors, and reverts to serial with W9_T3_MCP_POOL=0", async () => {
  const prevPoolEnv = process.env.W9_T3_MCP_POOL;
  const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-p5-poll-conc-"));
  let inFlight = 0;
  let maxInFlight = 0;
  const seenThreads = [];

  const readWorkerThread = async ({ threadId }) => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    seenThreads.push(threadId);
    try {
      await new Promise((r) => setTimeout(r, 35));
      if (threadId === "w-bad-thread") {
        throw new Error("T3 MCP t3_thread_read tool error: thread not found");
      }
      return {
        thread: {
          threadId,
          title: `Task ${threadId}`,
          archived: false,
          settled: false,
          activeRunId: null,
          latestRunId: `run-${threadId}`,
          pendingRequestCount: 0,
          status: "completed",
        },
        recentRuns: [{ runId: `run-${threadId}`, status: "completed", ordinal: 1 }],
        items: [{ type: "assistant_message", runId: `run-${threadId}`, text: `Done ${threadId}` }],
      };
    } finally {
      inFlight -= 1;
    }
  };

  const settledIds = [];
  const server = createGatewayServer({
    dataDir: testDir,
    apiKey: "",
    enableMemoryReviewer: false,
    readWorkerThread,
    settleWorkerThread: async ({ threadId }) => {
      settledIds.push(threadId);
      return { ok: true, settled: true, via: "mock" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    delete process.env.W9_T3_MCP_POOL;
    // Register 8 healthy workers + 1 failing worker in the SAME environment
    const workerIds = ["w-1", "w-2", "w-3", "w-bad-thread", "w-4", "w-5", "w-6", "w-7", "w-8"];
    for (let i = 0; i < workerIds.length; i += 1) {
      const tid = workerIds[i];
      await registerDispatchedWorker(base, "env-same:home-main", {
        messageId: `m-${i}`,
        actionId: `a-${i}`,
        threadId: tid,
        environmentId: "env-same",
        title: `Worker ${tid}`,
      });
    }

    const summary = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(summary.checked, 9, "all 9 same-env workers must be checked");
    assert.equal(
      summary.reported,
      8,
      "all 8 healthy workers must report despite 1 failing sibling",
    );
    assert.equal(summary.settled, 8, "all 8 healthy workers must auto-settle");
    assert.equal(maxInFlight, 3, "intra-env concurrency must ramp to 3 and never exceed 3");
    assert.equal(settledIds.length, 8);
    assert.ok(!settledIds.includes("w-bad-thread"));

    // Rollback switch: W9_T3_MCP_POOL=0 forces serial intra-env polling (maxInFlight === 1)
    process.env.W9_T3_MCP_POOL = "0";
    maxInFlight = 0;
    for (let i = 0; i < 4; i += 1) {
      await registerDispatchedWorker(base, "env-same:home-main", {
        messageId: `m-ser-${i}`,
        actionId: `a-ser-${i}`,
        threadId: `w-ser-${i}`,
        environmentId: "env-same",
        title: `Serial ${i}`,
      });
    }
    const serialSummary = await server.pollActiveDispatchedWorkersOnce();
    assert.equal(serialSummary.checked, 4);
    assert.equal(serialSummary.reported, 4);
    assert.equal(maxInFlight, 1, "W9_T3_MCP_POOL=0 must revert intra-env polling to concurrency=1");
  } finally {
    if (prevPoolEnv === undefined) delete process.env.W9_T3_MCP_POOL;
    else process.env.W9_T3_MCP_POOL = prevPoolEnv;
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

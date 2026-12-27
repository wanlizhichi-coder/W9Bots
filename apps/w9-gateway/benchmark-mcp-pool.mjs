#!/usr/bin/env node
/**
 * Reproducible local mock micro-benchmark for P5 (TOOL CALL WINS):
 * Compares legacy unpooled/serial behavior (`W9_T3_MCP_POOL=0`) vs pooled/concurrent
 * behavior (`W9_T3_MCP_POOL=1`) using the real `createT3McpClient` and
 * `createGatewayServer().pollActiveDispatchedWorkersOnce()` against a local mock
 * Streamable HTTP MCP server with configurable per-request RTT.
 *
 * Usage:
 *   node apps/w9-gateway/benchmark-mcp-pool.mjs
 *   BENCH_RTT_MS=15 node apps/w9-gateway/benchmark-mcp-pool.mjs
 */

import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createT3McpClient } from "./autoSettle.mjs";
import { createGatewayServer } from "./server.mjs";

const RTT_MS = Math.max(1, Number(process.env.BENCH_RTT_MS ?? 15));
const WORKER_COUNT = 9;
const RPC_CALLS = 20;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockMcpServer(rttMs) {
  const counters = { httpRequests: 0, initialize: 0, initialized: 0, toolCalls: 0, deletes: 0 };
  let sessionSeq = 0;
  const activeSessions = new Set();

  const server = http.createServer(async (req, res) => {
    counters.httpRequests += 1;
    await sleep(rttMs);

    if (req.method === "DELETE") {
      counters.deletes += 1;
      const sid = req.headers["mcp-session-id"];
      if (sid) activeSessions.delete(sid);
      res.writeHead(204);
      res.end();
      return;
    }

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (body.method === "initialize") {
      counters.initialize += 1;
      const sid = `bench-sess-${++sessionSeq}`;
      activeSessions.add(sid);
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock-t3", version: "1.0" } },
        }),
      );
      return;
    }

    if (body.method === "notifications/initialized") {
      counters.initialized += 1;
      res.writeHead(202);
      res.end();
      return;
    }

    if (body.method === "tools/call") {
      counters.toolCalls += 1;
      const sid = req.headers["mcp-session-id"];
      if (!sid || !activeSessions.has(sid)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Session not found" }));
        return;
      }
      const tid = body.params?.arguments?.threadId || "thr-unknown";
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            structuredContent: {
              thread: {
                threadId: tid,
                title: `Bench ${tid}`,
                archived: false,
                settled: false,
                activeRunId: "run-live",
                latestRunId: "run-live",
                pendingRequestCount: 0,
                status: "running",
              },
              recentRuns: [],
              items: [],
            },
          },
        }),
      );
      return;
    }

    res.writeHead(400);
    res.end();
  });

  const resetCounters = () => {
    counters.httpRequests = 0;
    counters.initialize = 0;
    counters.initialized = 0;
    counters.toolCalls = 0;
    counters.deletes = 0;
  };

  return { server, counters, resetCounters };
}

async function benchRpcSeries(mcpUrl, pooled) {
  const prev = process.env.W9_T3_MCP_POOL;
  process.env.W9_T3_MCP_POOL = pooled ? "1" : "0";
  const client = createT3McpClient({ mcpUrl, token: "bench-token", localEnvironmentId: "env-bench" });
  try {
    // Cold-to-warm batch (RPC_CALLS sequential calls)
    const t0 = performance.now();
    for (let i = 0; i < RPC_CALLS; i += 1) {
      await client.readThread({ environmentId: "env-bench", threadId: `rpc-${i}` });
    }
    const coldBatchMs = performance.now() - t0;

    // Steady-state batch (warm session already established when pooled=true)
    const t1 = performance.now();
    for (let i = 0; i < RPC_CALLS; i += 1) {
      await client.readThread({ environmentId: "env-bench", threadId: `rpc-warm-${i}` });
    }
    const warmBatchMs = performance.now() - t1;
    await client.close();
    return {
      coldBatchMs: Number(coldBatchMs.toFixed(1)),
      warmBatchMs: Number(warmBatchMs.toFixed(1)),
      avgWarmRpcMs: Number((warmBatchMs / RPC_CALLS).toFixed(1)),
    };
  } finally {
    if (prev === undefined) delete process.env.W9_T3_MCP_POOL;
    else process.env.W9_T3_MCP_POOL = prev;
  }
}

async function benchMultiWorkerPoll(mcpUrl, mock, pooled) {
  const prev = process.env.W9_T3_MCP_POOL;
  process.env.W9_T3_MCP_POOL = pooled ? "1" : "0";
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-bench-poll-"));
  const server = createGatewayServer({
    dataDir,
    apiKey: "",
    enableMemoryReviewer: false,
    t3McpOptions: {
      mcpUrl,
      token: "bench-token",
      localEnvironmentId: "env-bench",
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const botKey = encodeURIComponent("env-bench:home-bench");
    for (let i = 0; i < WORKER_COUNT; i += 1) {
      const addRes = await fetch(`${base}/api/bots/${botKey}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: `msg-${i}`,
          role: "assistant",
          content: `Dispatched Worker ${i}`,
          actions: [{ id: `act-${i}`, name: "dispatch_task", args: { title: `Worker ${i}` }, status: "pending" }],
        }),
      });
      if (!addRes.ok) throw new Error(`add message failed: HTTP ${addRes.status}`);

      const updRes = await fetch(`${base}/api/bots/${botKey}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageId: `msg-${i}`,
          actionUpdate: {
            id: `act-${i}`,
            status: "dispatched",
            linkedThreadId: `worker-${i}`,
            linkedEnvironmentId: "env-bench",
            linkedTitle: `Worker ${i}`,
          },
        }),
      });
      if (!updRes.ok) throw new Error(`register worker failed: HTTP ${updRes.status}`);
    }

    // Tick 1 (cold session + cold env)
    mock.resetCounters();
    const tCold0 = performance.now();
    const coldSummary = await server.pollActiveDispatchedWorkersOnce();
    const coldTickMs = performance.now() - tCold0;
    const coldCounts = { ...mock.counters };

    // Tick 2 & Tick 3 (steady-state)
    const warmTicks = [];
    let warmCounts = null;
    for (let round = 0; round < 2; round += 1) {
      mock.resetCounters();
      const t0 = performance.now();
      const summary = await server.pollActiveDispatchedWorkersOnce();
      const elapsed = performance.now() - t0;
      warmTicks.push(elapsed);
      warmCounts = { ...mock.counters };
      if (summary.checked !== WORKER_COUNT) {
        throw new Error(`Expected ${WORKER_COUNT} checked workers, got ${summary.checked}`);
      }
    }
    const avgWarmTickMs = warmTicks.reduce((a, b) => a + b, 0) / warmTicks.length;
    return {
      workers: WORKER_COUNT,
      checkedCold: coldSummary.checked,
      coldTickMs: Number(coldTickMs.toFixed(1)),
      coldHttpRequests: coldCounts.httpRequests,
      coldInitializeCalls: coldCounts.initialize,
      avgWarmTickMs: Number(avgWarmTickMs.toFixed(1)),
      warmHttpRequestsPerTick: warmCounts.httpRequests,
      warmInitializePerTick: warmCounts.initialize,
    };
  } finally {
    if (prev === undefined) delete process.env.W9_T3_MCP_POOL;
    else process.env.W9_T3_MCP_POOL = prev;
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

const mock = createMockMcpServer(RTT_MS);
await new Promise((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
const mcpUrl = `http://127.0.0.1:${mock.server.address().port}/mcp`;

try {
  mock.resetCounters();
  const rpcBefore = await benchRpcSeries(mcpUrl, false);
  const rpcBeforeCounts = { ...mock.counters };

  mock.resetCounters();
  const rpcAfter = await benchRpcSeries(mcpUrl, true);
  const rpcAfterCounts = { ...mock.counters };

  const pollBefore = await benchMultiWorkerPoll(mcpUrl, mock, false);
  const pollAfter = await benchMultiWorkerPoll(mcpUrl, mock, true);

  const report = {
    simulatedRttMs: RTT_MS,
    rpcSeries: {
      callsPerPhase: RPC_CALLS,
      before: { ...rpcBefore, totalHttpRequests: rpcBeforeCounts.httpRequests, initializeCalls: rpcBeforeCounts.initialize },
      after: { ...rpcAfter, totalHttpRequests: rpcAfterCounts.httpRequests, initializeCalls: rpcAfterCounts.initialize },
      warmRpcSpeedupX: Number((rpcBefore.warmBatchMs / rpcAfter.warmBatchMs).toFixed(2)),
      httpReductionX: Number((rpcBeforeCounts.httpRequests / rpcAfterCounts.httpRequests).toFixed(2)),
    },
    multiWorkerPoll: {
      before: pollBefore,
      after: pollAfter,
      coldTickSpeedupX: Number((pollBefore.coldTickMs / pollAfter.coldTickMs).toFixed(2)),
      warmTickSpeedupX: Number((pollBefore.avgWarmTickMs / pollAfter.avgWarmTickMs).toFixed(2)),
      warmHttpReductionX: Number((pollBefore.warmHttpRequestsPerTick / pollAfter.warmHttpRequestsPerTick).toFixed(2)),
    },
  };

  console.log(JSON.stringify(report, null, 2));
} finally {
  mock.server.closeAllConnections?.();
  await new Promise((resolve) => mock.server.close(resolve));
}

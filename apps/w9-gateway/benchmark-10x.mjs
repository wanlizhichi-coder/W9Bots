#!/usr/bin/env node
/**
 * Reproducible live benchmark for W9Bots Gateway v2.5 (/w9-find-10x verification).
 * Runs strictly against an isolated `bench:*` botKey and deletes it on exit so real
 * Bot histories are never touched.
 *
 * Usage:
 *   node benchmark-10x.mjs [http://127.0.0.1:8319]
 */
const BASE = (process.argv[2] || process.env.W9_GATEWAY_URL || "http://127.0.0.1:8319").replace(/\/+$/, "");
const BOT_KEY = `bench:find10x_${Date.now()}`;
const BOT_KEY_ENC = encodeURIComponent(BOT_KEY);

async function streamChatOnce(text, botContext) {
  const t0 = Date.now();
  let ttftMs = null;
  let statusMs = null;
  let content = "";
  const actions = [];

  const res = await fetch(`${BASE}/api/bots/${BOT_KEY_ENC}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messageId: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text,
      model: "gpt-6.2-sol",
      botContext,
    }),
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let curEv = "message";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (line.startsWith("event:")) curEv = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        const data = JSON.parse(line.slice(5).trim());
        if (curEv === "delta" && data.text) {
          if (ttftMs === null) ttftMs = Date.now() - t0;
          content += data.text;
        } else if (curEv === "status") {
          if (statusMs === null) statusMs = Date.now() - t0;
          if (ttftMs === null) ttftMs = statusMs;
        } else if (curEv === "action") {
          actions.push(data);
        }
      }
    }
  }
  return { ttftMs: ttftMs ?? Date.now() - t0, statusMs, totalMs: Date.now() - t0, content, actions };
}

function avg(arr) {
  return Math.round(arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length));
}

try {
  const health = await fetch(`${BASE}/health`).then((r) => r.json());
  console.log(`Gateway: ${BASE} | version=${health.version} | defaultModel=${health.defaultModel}`);

  const baseCtx = {
    name: "BenchBot",
    role: "研发助理",
    machine: "Mac mini Client",
    projectTitle: "W9Bots",
    workers: [],
  };

  // 1. Pure chat latency (3 runs)
  const purePrompts = ["今天下午两点提醒我看一下进度，先简单答应我一句", "好的，1+1等于几？只答数字", "收到，简短打个招呼"];
  const pureResults = [];
  for (const p of purePrompts) {
    pureResults.push(await streamChatOnce(p, baseCtx));
  }

  // 2. Tool dispatch latency (3 runs, clean messages between runs)
  const dispatchPrompts = [
    "帮我在仓库里检查下 gateway/server.mjs 的错误处理并写一份优化建议，派给后台执行",
    "帮我写个脚本扫描项目里所有未使用的图片资源，丢到后台跑一下",
    "去后台跑一下全套前端单测并总结失败项",
  ];
  const dispatchResults = [];
  for (const p of dispatchPrompts) {
    await fetch(`${BASE}/api/bots/${BOT_KEY_ENC}/messages`, { method: "DELETE" });
    dispatchResults.push(await streamChatOnce(p, baseCtx));
  }

  // 3. Worker status inquiry with injected latestOutput (3 runs — verify 0 blind message_worker calls!)
  await fetch(`${BASE}/api/bots/${BOT_KEY_ENC}/messages`, { method: "DELETE" });
  const ctxWithWorker = {
    ...baseCtx,
    workers: [
      {
        threadId: "worker-test-01",
        environmentId: "env-client",
        title: "核对 iOS 和 Android 打包状态",
        status: "completed",
        updatedAt: new Date().toISOString(),
        latestOutput:
          "三端构建核查完毕：iOS Xcode Archive 通过（耗时 84s）；Android APK 在 wstation 构建成功（38.4MB）；鸿蒙 HAP 待签证书，需要你在 DevEco 确认签名密码。",
      },
    ],
  };
  const statusInquiry = await streamChatOnce("那个核对打包状态的后台任务现在怎么样了？", ctxWithWorker);
  const blindDispatches = statusInquiry.actions.filter((a) => a.name === "message_worker").length;
  const mentionsRealFact =
    statusInquiry.content.includes("38.4") ||
    statusInquiry.content.includes("84") ||
    statusInquiry.content.includes("鸿蒙");

  // 4. Proactive report loop + 3-Mac concurrent dedup + live SSE push latency
  const sseAbort = new AbortController();
  let ssePushReceivedAt = 0;
  let ssePushCount = 0;
  let sseReadyResolve;
  const sseReady = new Promise((r) => {
    sseReadyResolve = r;
  });
  const sseTask = (async () => {
    try {
      const res = await fetch(`${BASE}/api/events`, { signal: sseAbort.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let curEv = "message";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("event:")) curEv = line.slice(6).trim();
          else if (line.startsWith("data:")) {
            const payload = JSON.parse(line.slice(5).trim());
            if (curEv === "ready") sseReadyResolve();
            if (curEv === "bot_updated" && payload.botKey === BOT_KEY && payload.kind === "proactive-report") {
              ssePushCount += 1;
              if (!ssePushReceivedAt) ssePushReceivedAt = Date.now();
            }
          }
        }
      }
    } catch {
      // expected on abort
    }
  })();
  await sseReady;

  const reportPayload = {
    reportId: `worker-report:w1:${Date.now()}:completed`,
    eventKind: "completed",
    worker: {
      threadId: "w1",
      environmentId: "env-client",
      title: "检查 CLIProxyAPI 延迟",
      latestAssistantReply:
        "实测 3 轮：gpt-6.2-sol 首字延迟 1120ms，gpt-6.1-sol 首字延迟 980ms，全部 HTTP 200 无报错。",
    },
    botContext: { name: "BenchBot", role: "研发助理" },
  };

  const tPro0 = Date.now();
  const [p1, p2, p3] = await Promise.all(
    [0, 1, 2].map(() =>
      fetch(`${BASE}/api/bots/${BOT_KEY_ENC}/proactive-report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reportPayload),
      }).then((r) => r.json()),
    ),
  );
  const proTotalMs = Date.now() - tPro0;
  await new Promise((r) => setTimeout(r, 120));
  sseAbort.abort();
  await sseTask;

  const proNonDup = [p1, p2, p3].filter((x) => !x.deduplicated).length;
  const proMsg = (p1.message || p2.message || p3.message)?.content || "";
  const proHasRealData = proMsg.includes("1120") || proMsg.includes("980") || proMsg.includes("200");
  const proHasClickableLink = proMsg.includes("t3-thread://v2/env-client/w1");

  const summary = {
    gatewayVersion: health.version,
    pureChat: {
      n: pureResults.length,
      avgTtftMs: avg(pureResults.map((r) => r.ttftMs)),
      avgTotalMs: avg(pureResults.map((r) => r.totalMs)),
      runs: pureResults.map((r) => ({ ttftMs: r.ttftMs, totalMs: r.totalMs })),
    },
    toolDispatch: {
      n: dispatchResults.length,
      dispatchedCount: dispatchResults.filter((r) => r.actions.length > 0).length,
      avgTtftMs: avg(dispatchResults.map((r) => r.ttftMs)),
      avgStatusSignalMs: avg(dispatchResults.map((r) => r.statusMs ?? r.ttftMs)),
      avgTotalMs: avg(dispatchResults.map((r) => r.totalMs)),
      runs: dispatchResults.map((r) => ({
        ttftMs: r.ttftMs,
        statusMs: r.statusMs,
        totalMs: r.totalMs,
        tools: r.actions.map((a) => a.name),
      })),
    },
    workerStatusInquiry: {
      ttftMs: statusInquiry.ttftMs,
      totalMs: statusInquiry.totalMs,
      blindMessageWorkerCalls: blindDispatches,
      mentionsRealWorkerFact: mentionsRealFact,
      replyPreview: statusInquiry.content.slice(0, 180),
    },
    proactiveReturnLoop: {
      concurrentRequests: 3,
      persistedCount: proNonDup,
      synthesized: Boolean((p1.synthesized ?? p2.synthesized ?? p3.synthesized)),
      totalMs: proTotalMs,
      ssePushCount,
      ssePushDeltaFromPostEndMs: ssePushReceivedAt ? Math.max(0, ssePushReceivedAt - (tPro0 + proTotalMs)) : null,
      containsRealWorkerFacts: proHasRealData,
      containsClickableThreadLink: proHasClickableLink,
      replyPreview: proMsg.slice(0, 220),
    },
  };

  console.log(JSON.stringify(summary, null, 2));
} finally {
  await fetch(`${BASE}/api/bots/${BOT_KEY_ENC}`, { method: "DELETE" }).catch(() => {});
}

/* oxlint-disable t3code/no-real-time-wait-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { openV3Database } from "./db.mjs";
import {
  A2A_TASK_STATE,
  CLOSURE_REASONS,
  canonicalJson,
  hmacSha256Base64Url,
} from "./contracts.mjs";
import {
  SUPPORTED_CHANNEL_TYPES,
  createA2aTaskEngine,
  createAcpBridge,
  createAdapterRegistry,
  createChannelRouter,
  createFederationRegistry,
  createStdioJsonRpcPeer,
  detectTailscaleAddresses,
  isTailscaleIpv4,
  isTailscaleIpv6,
  validateDelegationTrace,
  validateWebhookUrl,
  verifyAgentCardSignature,
} from "./federationAndAdapters.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const os = NodeOS;
const fs = NodeFS;
const path = NodePath;
const { PassThrough } = NodeStream;

test("detectTailscaleAddresses accurately identifies 100.64.0.0/10 and fd7a:115c:a1e0::/48 without hardcoded IPs", () => {
  assert.equal(isTailscaleIpv4("100.63.255.255"), false);
  assert.equal(isTailscaleIpv4("100.64.0.1"), true);
  assert.equal(isTailscaleIpv4("100.64.10.20"), true);
  assert.equal(isTailscaleIpv4("100.127.255.254"), true);
  assert.equal(isTailscaleIpv4("100.128.0.1"), false);
  assert.equal(isTailscaleIpv4("192.168.1.50"), false);

  assert.equal(isTailscaleIpv6("fd7a:115c:a1e0::1"), true);
  assert.equal(isTailscaleIpv6("FD7A:115C:A1E0:ab12:4843:cd96:626b:430b%utun4"), true);
  assert.equal(isTailscaleIpv6("fd7a:115c:a1e1::1"), false);
  assert.equal(isTailscaleIpv6("fe80::1%en0"), false);

  const mockIfaces = {
    lo0: [
      { family: "IPv4", address: "127.0.0.1", internal: true },
      { family: "IPv4", address: "100.64.0.9", internal: true }, // internal ignored
    ],
    en0: [
      { family: "IPv4", address: "192.168.31.12", internal: false },
      { family: "IPv6", address: "fe80::aede:48ff:fe00:1122%en0", internal: false },
    ],
    utun4: [
      { family: "IPv4", address: "100.99.88.77", internal: false },
      { family: "IPv6", address: "FD7A:115C:A1E0::abcd:1234%utun4", internal: false },
    ],
  };

  const detected = detectTailscaleAddresses(mockIfaces);
  assert.deepEqual(detected.ipv4, ["100.99.88.77"]);
  assert.deepEqual(detected.ipv6, ["fd7a:115c:a1e0::abcd:1234"]);
  assert.equal(detected.addresses.length, 2);
});

test("Orca pairing_revision fencing increments on fingerprint rotation and blocks stale links with 409 PEER_FENCING_STALE", () => {
  const store = openV3Database(":memory:");
  try {
    let clock = 1_700_000_000_000;
    const registry = createFederationRegistry({
      store,
      localHostName: "node-client",
      localFingerprint: "home_fp_v1",
      signingSecret: "jcs-hmac-secret-key",
      now: () => (clock += 100),
    });

    // Initial pairing -> pairing_revision = 1
    const first = registry.registerPeer({
      environmentId: "node-server",
      label: "Server Node",
      endpointUrl: "http://100.64.0.20:8787",
      peerFingerprint: "peer_fp_v1",
      skills: ["stationer"],
    });
    assert.equal(first.pairingRevision, 1);
    assert.equal(first.fencedPreviousLink, false);

    // Idempotent metadata refresh with unchanged fingerprints keeps pairing_revision = 1
    const refreshed = registry.registerPeer({
      environmentId: "node-server",
      label: "Server Node (Updated)",
      endpointUrl: "http://100.64.0.20:8787",
      peerFingerprint: "peer_fp_v1",
      skills: ["stationer", "proxy"],
    });
    assert.equal(refreshed.pairingRevision, 1);
    assert.equal(refreshed.fencedPreviousLink, false);

    // Valid call at revision 1 passes
    const verifiedV1 = registry.verifyPeerCall({
      environmentId: "node-server",
      peerFingerprint: "peer_fp_v1",
      expectedPairingRevision: 1,
    });
    assert.equal(verifiedV1.pairingRevision, 1);

    // Remote node re-paired with new fingerprint -> auto-increments pairing_revision = 2 & isolates rev 1
    const rotated = registry.registerPeer({
      environmentId: "node-server",
      label: "Server Node",
      endpointUrl: "http://100.64.0.20:8787",
      peerFingerprint: "peer_fp_v2",
      skills: ["stationer"],
    });
    assert.equal(rotated.pairingRevision, 2);
    assert.equal(rotated.fencedPreviousLink, true);
    assert.equal(rotated.isolatedPreviousLink.pairingRevision, 1);
    assert.equal(rotated.isolatedPreviousLink.status, "stale");
    assert.equal(registry.getIsolatedLinks("node-server").length, 1);

    // Old connection presenting rev 1 or old fingerprint is immediately fenced with 409 PEER_FENCING_STALE
    assert.throws(
      () =>
        registry.verifyPeerCall({
          environmentId: "node-server",
          peerFingerprint: "peer_fp_v1",
          expectedPairingRevision: 1,
        }),
      (err) => err.code === "PEER_FENCING_STALE" && err.status === 409,
    );

    assert.throws(
      () =>
        registry.verifyPeerCall({
          environmentId: "node-server",
          peerFingerprint: "peer_fp_v2",
          expectedPairingRevision: 1,
        }),
      (err) => err.code === "PEER_FENCING_STALE" && err.status === 409,
    );

    // New rev 2 + peer_fp_v2 succeeds
    const verifiedV2 = registry.verifyPeerCall({
      environmentId: "node-server",
      peerFingerprint: "peer_fp_v2",
      expectedPairingRevision: 2,
    });
    assert.equal(verifiedV2.pairingRevision, 2);

    // Standard /.well-known/agent-card.json generation + canonicalJson HMAC/JCS verification
    const card = registry.buildAgentCard({
      baseUrl: "https://client.w9.internal",
      bots: [
        { bot_id: "captain-alpha", name: "Alpha Captain", role: "chief-of-staff", status: "ready" },
        { bot_id: "old-bot", name: "Terminated", status: "terminated" },
      ],
      protocolVersion: "1.0",
    });
    assert.equal(card.name, "node-client");
    assert.equal(card.url, "https://client.w9.internal");
    assert.equal(card.protocolVersion, "1.0");
    assert.deepEqual(card.capabilities, { streaming: true, pushNotifications: true });
    assert.equal(card.skills.length, 1);
    assert.equal(card.skills[0].id, "captain-alpha");
    assert.equal(verifyAgentCardSignature(card, "jcs-hmac-secret-key"), true);
    assert.equal(verifyAgentCardSignature(card, "wrong-secret"), false);
  } finally {
    store.close();
  }
});

test("A2A 8-state machine enforces Hot-Potato closureReason, terminal immutability, ordered signed webhooks & generation dedup", async () => {
  const store = openV3Database(":memory:");
  try {
    const deliveredWebhooks = [];
    const webhookFetch = async (url, init) => {
      const parsed = JSON.parse(init.body);
      // Simulate slower network on generation 1 than generation 2 & 3 to prove strict per-task serialization
      if (parsed.generation === 1) {
        await new Promise((r) => setTimeout(r, 35));
      } else if (parsed.generation === 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      deliveredWebhooks.push({
        url,
        headers: init.headers,
        body: init.body,
        payload: parsed,
      });
      return { ok: true, status: 200 };
    };

    let raceHookArmed = false;
    let engine;
    engine = createA2aTaskEngine({
      store,
      webhookFetch,
      // Public DNS answer so the B10-001 send-time DNS guard lets the mocked webhook through.
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      onAfterListenerAttach(taskId) {
        // Inject a concurrent state transition AFTER listener attach and BEFORE snapshot read!
        if (raceHookArmed) {
          raceHookArmed = false;
          engine.transitionState(taskId, A2A_TASK_STATE.WORKING, {
            message: "concurrent transition during subscribe snapshot window",
          });
        }
      },
    });

    // Walk through all 8 A2A states across tasks:
    // Task 1: submitted -> working -> input-required -> working (via sendMessage) -> auth-required -> completed
    const secret = "wh_secret_123";
    const t1 = engine.sendMessage({
      taskId: "task-8state-1",
      contextId: "ctx-1",
      targetBotId: "bot-alpha",
      message: "Build deployment plan",
      webhookUrl: "https://peer.example/hooks/a2a",
      webhookSecret: secret,
    });
    assert.equal(t1.state, A2A_TASK_STATE.SUBMITTED);
    assert.equal(t1.generation, 1);

    const w1 = engine.transitionState("task-8state-1", A2A_TASK_STATE.WORKING, {
      message: { role: "agent", parts: [{ type: "text", text: "Planning..." }] },
    });
    assert.equal(w1.state, A2A_TASK_STATE.WORKING);
    assert.equal(w1.generation, 2);

    const ir1 = engine.transitionState("task-8state-1", A2A_TASK_STATE.INPUT_REQUIRED, {
      message: "Which target cluster?",
    });
    assert.equal(ir1.state, A2A_TASK_STATE.INPUT_REQUIRED);
    assert.equal(ir1.generation, 3);

    // Follow-up sendMessage resumes input-required -> working and increments generation
    const resumed = engine.sendMessage({
      taskId: "task-8state-1",
      message: "prod-cn-east",
    });
    assert.equal(resumed.state, A2A_TASK_STATE.WORKING);
    assert.equal(resumed.generation, 4);

    const ar1 = engine.transitionState("task-8state-1", A2A_TASK_STATE.AUTH_REQUIRED, {
      message: "Need deploy token approval",
    });
    assert.equal(ar1.state, A2A_TASK_STATE.AUTH_REQUIRED);
    assert.equal(ar1.generation, 5);

    // Hot-Potato validation: terminal transition WITHOUT closureReason must fail 400
    assert.throws(
      () => engine.transitionState("task-8state-1", A2A_TASK_STATE.COMPLETED, {}),
      (err) => err.code === "CLOSURE_REASON_REQUIRED" && err.status === 400,
    );

    // Hot-Potato validation: handed_off_to WITHOUT handoffTarget must fail 400
    assert.throws(
      () =>
        engine.transitionState("task-8state-1", A2A_TASK_STATE.COMPLETED, {
          closureReason: CLOSURE_REASONS.HANDED_OFF_TO,
        }),
      (err) => err.code === "HANDOFF_TARGET_REQUIRED" && err.status === 400,
    );

    // Valid Hot-Potato completion with handed_off_to + handoffTarget
    const done1 = engine.transitionState("task-8state-1", A2A_TASK_STATE.COMPLETED, {
      artifact: { name: "plan.json", data: { cluster: "prod-cn-east" } },
      closureReason: CLOSURE_REASONS.HANDED_OFF_TO,
      handoffTarget: "bot-deployer",
    });
    assert.equal(done1.state, A2A_TASK_STATE.COMPLETED);
    assert.equal(done1.closureReason, CLOSURE_REASONS.HANDED_OFF_TO);
    assert.equal(done1.handoffTarget, "bot-deployer");
    assert.equal(done1.generation, 6);
    assert.equal(done1.artifacts.length, 1);

    // Terminal immutability: sendMessage, transitionState, cancelTask all throw 409 TASK_TERMINAL
    assert.throws(
      () => engine.sendMessage({ taskId: "task-8state-1", message: "one more thing" }),
      (err) => err.code === "TASK_TERMINAL" && err.status === 409,
    );
    assert.throws(
      () =>
        engine.transitionState("task-8state-1", A2A_TASK_STATE.FAILED, {
          closureReason: CLOSURE_REASONS.ESCALATION,
        }),
      (err) => err.code === "TASK_TERMINAL" && err.status === 409,
    );
    assert.throws(
      () => engine.cancelTask("task-8state-1", "too late"),
      (err) => err.code === "TASK_TERMINAL" && err.status === 409,
    );

    // Cover remaining 3 terminal states: failed, canceled, rejected
    engine.sendMessage({ taskId: "task-failed", targetBotId: "bot-a", message: "run" });
    const failedTask = engine.transitionState("task-failed", A2A_TASK_STATE.FAILED, {
      closureReason: CLOSURE_REASONS.ESCALATION,
    });
    assert.equal(failedTask.state, A2A_TASK_STATE.FAILED);

    engine.sendMessage({ taskId: "task-canceled", targetBotId: "bot-a", message: "run" });
    const canceledTask = engine.cancelTask("task-canceled", "user aborted");
    assert.equal(canceledTask.state, A2A_TASK_STATE.CANCELED);
    assert.equal(canceledTask.closureReason, CLOSURE_REASONS.CANCELED);

    engine.sendMessage({ taskId: "task-rejected", targetBotId: "bot-a", message: "run" });
    const rejectedTask = engine.transitionState("task-rejected", A2A_TASK_STATE.REJECTED, {
      closureReason: CLOSURE_REASONS.DENIED,
    });
    assert.equal(rejectedTask.state, A2A_TASK_STATE.REJECTED);

    // Verify ordered webhook chain & HMAC-SHA256 canonicalJson signature on task-8state-1
    await engine.flushWebhooks("task-8state-1");
    assert.deepEqual(
      deliveredWebhooks.map((w) => w.payload.generation),
      [1, 2, 3, 4, 5, 6],
    );
    for (const wh of deliveredWebhooks) {
      const expectedSig = hmacSha256Base64Url(secret, canonicalJson(wh.payload));
      assert.equal(wh.headers["X-W9-Signature"], expectedSig);
      assert.equal(wh.body, canonicalJson(wh.payload));
    }

    // Verify subscribeTask generation deduplication under concurrent transition during snapshot read!
    engine.sendMessage({ taskId: "task-sub-race", targetBotId: "bot-a", message: "hello" });
    const observedEvents = [];
    raceHookArmed = true; // triggers gen=2 WORKING transition right between listener attach & snapshot read
    const unsub = engine.subscribeTask("task-sub-race", {
      onEvent(ev) {
        observedEvents.push({ type: ev.type, generation: ev.generation, state: ev.state });
      },
    });

    // Snapshot read sees gen=2, so the buffered gen=2 frame (generation <= snapshot.generation) MUST be dropped!
    assert.deepEqual(observedEvents, [
      { type: "snapshot", generation: 2, state: A2A_TASK_STATE.WORKING },
    ]);

    // Subsequent gen=3 frame (> snapshot.generation) arrives exactly once
    engine.transitionState("task-sub-race", A2A_TASK_STATE.COMPLETED, {
      closureReason: CLOSURE_REASONS.NO_FOLLOW_ON,
    });
    assert.deepEqual(observedEvents, [
      { type: "snapshot", generation: 2, state: A2A_TASK_STATE.WORKING },
      { type: "task.updated", generation: 3, state: A2A_TASK_STATE.COMPLETED },
    ]);
    unsub();
  } finally {
    store.close();
  }
});

test("createAdapterRegistry exposes 3 built-in 4-method adapters, parses local_cli JSON metrics, and bans fable 5.2", async () => {
  const registry = createAdapterRegistry();
  const types = registry
    .list()
    .map((a) => a.type)
    .sort();
  assert.deepEqual(types, ["local_cli", "openclaw_gateway", "t3_thread"]);

  // 1. local_cli: real parameterized Node subprocess emitting JSON metrics + disallowed model ban
  const localCli = registry.get("local_cli");
  const envCheck = await localCli.testEnvironment({ command: process.execPath, model: "gpt-6.3" });
  assert.equal(envCheck.ok, true);

  await assert.rejects(
    () =>
      localCli.execute({
        command: process.execPath,
        args: ["-e", "console.log('{}')"],
        model: "claude-fable-5-2",
      }),
    (err) => err.code === "DISALLOWED_MODEL" && err.status === 400,
  );

  await assert.rejects(
    () =>
      localCli.execute({
        command: process.execPath,
        args: ["-e", "console.log('{}')", "--model=Fable 5.2"],
      }),
    (err) => err.code === "DISALLOWED_MODEL" && err.status === 400,
  );

  const cliScript = `console.log(JSON.stringify({
    output: "build succeeded",
    sessionId: "cli_sess_42",
    costCents: 17,
    model: "gemini-4-carbon",
    usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 }
  }));`;
  const cliResult = await localCli.execute({
    runId: "run_cli_1",
    command: process.execPath,
    args: ["-e", cliScript],
  });
  assert.equal(cliResult.status, "succeeded");
  assert.equal(cliResult.sessionId, "cli_sess_42");
  assert.equal(cliResult.costCents, 17);
  assert.deepEqual(cliResult.usage, { inputTokens: 120, outputTokens: 80, totalTokens: 200 });
  assert.deepEqual(localCli.sessionCodec.decode(cliResult.encodedSession), {
    sessionId: "cli_sess_42",
  });

  // 2. openclaw_gateway: offline custom transport + sessionCodec + fable 5.2 ban
  const openClaw = registry.get("openclaw_gateway");
  const mockTransport = {
    async ping() {
      return true;
    },
    async sendRpc(method, params) {
      assert.equal(method, "session.run");
      return {
        output: `ack:${params.prompt}`,
        sessionId: "oc_sess_99",
        sessionKey: "feishu:ops:chat1",
        costCents: 5,
        usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
      };
    },
  };
  assert.equal((await openClaw.testEnvironment({ transport: mockTransport })).ok, true);
  await assert.rejects(
    () => openClaw.execute({ transport: mockTransport, model: "fable-5-2", prompt: "hi" }),
    (err) => err.code === "DISALLOWED_MODEL",
  );
  const ocResult = await openClaw.execute({
    transport: mockTransport,
    model: "gpt-6.3",
    prompt: "check cluster",
  });
  assert.equal(ocResult.output, "ack:check cluster");
  assert.equal(ocResult.sessionId, "oc_sess_99");
  assert.equal(ocResult.costCents, 5);

  // 3. t3_thread: MCP/thread driver delegation + follow-up sendThread + fable 5.2 ban
  const t3Adapter = registry.get("t3_thread");
  const calls = [];
  const mockT3Driver = {
    async delegateTask(params) {
      calls.push(["delegateTask", params]);
      return {
        threadId: "t3_th_777",
        taskId: params.taskId,
        summary: "delegated result",
        costCents: 9,
        usage: { inputTokens: 50, outputTokens: 25 },
      };
    },
    async sendThread(params) {
      calls.push(["sendThread", params]);
      return {
        threadId: params.threadId,
        summary: "continued thread result",
        costCents: 4,
        usage: { inputTokens: 20, outputTokens: 10 },
      };
    },
  };
  const firstT3 = await t3Adapter.execute({
    driver: mockT3Driver,
    prompt: "initial slice",
    model: "gemini-4-carbon",
  });
  assert.equal(firstT3.sessionId, "t3_th_777");
  const secondT3 = await t3Adapter.execute({
    driver: mockT3Driver,
    sessionParams: firstT3.encodedSession,
    prompt: "follow-up review",
    model: "gemini-4-carbon",
  });
  assert.equal(secondT3.output, "continued thread result");
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["delegateTask", "sendThread"],
  );

  // Custom adapter registration validates contract
  assert.throws(
    () => registry.register({ type: "broken_adapter" }),
    (err) => err.code === "INVALID_ADAPTER",
  );
  registry.register({
    type: "custom_echo",
    async testEnvironment() {
      return { ok: true };
    },
    async execute(ctx) {
      return { runId: "r1", adapterType: "custom_echo", status: "succeeded", output: ctx.prompt };
    },
  });
  assert.equal(registry.list().length, 4);
});

test("ACP NDJSON bridge completes full bidirectional initialize -> session/new -> session/prompt -> session/request_permission -> session/update conversation over PassThrough", async () => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();

  const clientPeer = createStdioJsonRpcPeer({
    input: agentToClient,
    output: clientToAgent,
    requestTimeoutMs: 5_000,
  });
  const agentPeer = createStdioJsonRpcPeer({
    input: clientToAgent,
    output: agentToClient,
    requestTimeoutMs: 5_000,
  });

  const receivedUpdates = [];
  const receivedPermissions = [];
  const cancelNotifications = [];

  // Configure remote Agent ACP v1 side
  agentPeer.onRequest("initialize", async (params) => ({
    protocolVersion: params.protocolVersion,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "mock-openrig-agent", version: "1.0.0" },
  }));

  agentPeer.onRequest("session/new", async (params) => ({
    sessionId: "acp_sess_001",
    cwd: params.cwd,
  }));

  agentPeer.onNotification("session/cancel", (params) => {
    cancelNotifications.push(params);
  });

  agentPeer.onRequest("session/prompt", async (params) => {
    // 1. Stream first thought update notification to client
    agentPeer.notify("session/update", {
      sessionId: params.sessionId,
      update: { sessionUpdate: "agent_thought_chunk", text: "Need write permission..." },
    });

    // 2. Reverse-RPC: ask client for permission while session/prompt is still pending!
    const permDecision = await agentPeer.request("session/request_permission", {
      sessionId: params.sessionId,
      toolCall: { toolCallId: "tc_1", title: "Write config.json" },
      options: [
        { optionId: "allow-once", kind: "allow_once" },
        { optionId: "deny", kind: "reject_once" },
      ],
    });

    // 3. Stream final output chunk based on approval decision
    agentPeer.notify("session/update", {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        text: permDecision.approved ? "Config updated!" : "Aborted by user.",
      },
    });

    return {
      sessionId: params.sessionId,
      stopReason: "end_turn",
      permissionDecision: permDecision.decision,
    };
  });

  // Configure Client ACP Bridge
  const bridge = createAcpBridge({
    peer: clientPeer,
    onSessionUpdate(ev) {
      receivedUpdates.push(ev);
    },
    async onPermissionRequest(req) {
      receivedPermissions.push(req);
      return {
        approved: true,
        decision: "allow-once",
        outcome: { outcome: "selected", optionId: "allow-once" },
      };
    },
  });

  try {
    const initRes = await bridge.initialize();
    assert.equal(initRes.protocolVersion, 1);
    assert.equal(initRes.agentInfo.name, "mock-openrig-agent");

    const sessRes = await bridge.newSession({ cwd: "/workspace/demo" });
    assert.equal(sessRes.sessionId, "acp_sess_001");

    const promptRes = await bridge.prompt({
      sessionId: sessRes.sessionId,
      prompt: "Update config.json please",
    });
    assert.equal(promptRes.stopReason, "end_turn");
    assert.equal(promptRes.permissionDecision, "allow-once");

    assert.equal(receivedPermissions.length, 1);
    assert.equal(receivedPermissions[0].toolCall.title, "Write config.json");
    assert.equal(receivedUpdates.length, 2);
    assert.equal(receivedUpdates[0].update.sessionUpdate, "agent_thought_chunk");
    assert.equal(receivedUpdates[1].update.text, "Config updated!");

    bridge.cancel("acp_sess_001");
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(cancelNotifications, [{ sessionId: "acp_sess_001" }]);
    assert.equal(clientPeer.getPendingCount(), 0);
    assert.equal(agentPeer.getPendingCount(), 0);
  } finally {
    bridge.close();
    agentPeer.close();
  }
});

test("CowAgent channel router supports multi-instance platforms, credential whitelisting, cross-restart dedup, @mention routing & delegation anti-loop", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w9v3-chan-"));
  const dbPath = path.join(tmpDir, "channels.sqlite3");

  let store = openV3Database(dbPath);
  try {
    const router = createChannelRouter({ store });

    // Coexisting multiple Feishu instances + credential allowlist stripping + members/peers dedup
    const instA = router.upsertChannelInstance({
      instanceId: "feishu-rnd",
      channelType: "feishu",
      boundAgentId: "captain-rnd",
      name: "Feishu R&D Bot",
      credentials: {
        appId: "cli_rnd_1",
        appSecret: "sec_rnd_1",
        encryptKey: "enc_1",
        evilInjectedKey: "MUST_BE_STRIPPED",
        botToken: "WRONG_PLATFORM_KEY",
      },
      members: [
        { agentId: "bot-ios", name: "ios", aliases: ["xcode"] },
        { agentId: "bot-ios", name: "ios" }, // duplicate
        { agentId: "bot-android", name: "android" },
      ],
      peers: ["node-server", "node-laptop", "node-server"],
      sessionNamespace: "rnd",
    });

    const instB = router.upsertChannelInstance({
      instanceId: "feishu-ops",
      channelType: "feishu",
      boundAgentId: "captain-ops",
      name: "Feishu Ops Bot",
      credentials: { appId: "cli_ops_2", appSecret: "sec_ops_2" },
      members: ["sre", "oncall", "sre"],
      sessionNamespace: "",
    });

    assert.deepEqual(Object.keys(instA.credentials).sort(), ["appId", "appSecret", "encryptKey"]);
    assert.equal(instA.members.length, 2);
    assert.deepEqual(instA.peers, ["node-server", "node-laptop"]);
    assert.deepEqual(instB.members, ["sre", "oncall"]);
    assert.equal(router.listChannelInstances({ channelType: "feishu" }).length, 2);

    // Priority 1: explicitAgentId overrides @mention and bound_agent_id
    const rExplicit = router.routeInbound({
      platform: "feishu",
      instanceId: "feishu-rnd",
      chatId: "oc_chat_100",
      messageId: "om_msg_1",
      senderId: "ou_user_1",
      text: "@ios build archive",
      explicitAgentId: "bot-override",
    });
    assert.equal(rExplicit.duplicate, false);
    assert.equal(rExplicit.targetAgentId, "bot-override");
    assert.equal(rExplicit.matchedBy, "explicit");
    assert.equal(rExplicit.sessionKey, "rnd:feishu-rnd:oc_chat_100");

    // Priority 2: leading @name matching instance members (and alias matching)
    const rMention = router.routeInbound({
      platform: "feishu",
      instanceId: "feishu-rnd",
      chatId: "oc_chat_100",
      messageId: "om_msg_2",
      senderId: "ou_user_1",
      text: "@xcode: 跑一下签名检查",
    });
    assert.equal(rMention.duplicate, false);
    assert.equal(rMention.targetAgentId, "bot-ios");
    assert.equal(rMention.matchedBy, "mention");
    assert.equal(rMention.cleanedText, "跑一下签名检查");

    // Priority 3: default bound_agent_id (also verify sessionKey falls back to platform when namespace empty)
    const rDefault = router.routeInbound({
      platform: "feishu",
      instanceId: "feishu-ops",
      chatId: "oc_chat_200",
      messageId: "om_msg_3",
      senderId: "ou_user_2",
      text: "@unknown_handle 查看服务器状态",
    });
    assert.equal(rDefault.duplicate, false);
    assert.equal(rDefault.targetAgentId, "captain-ops");
    assert.equal(rDefault.matchedBy, "bound_default");
    assert.equal(rDefault.sessionKey, "feishu:feishu-ops:oc_chat_200");

    // Simulate process restart: close DB, reopen from disk, replay om_msg_2 -> { duplicate: true }
    store.close();
    store = openV3Database(dbPath);
    const restartedRouter = createChannelRouter({ store });
    const replay = restartedRouter.routeInbound({
      platform: "feishu",
      instanceId: "feishu-rnd",
      chatId: "oc_chat_100",
      messageId: "om_msg_2",
      senderId: "ou_user_1",
      text: "@xcode: 跑一下签名检查",
    });
    assert.deepEqual(replay, {
      duplicate: true,
      platform: "feishu",
      instanceId: "feishu-rnd",
      chatId: "oc_chat_100",
      messageId: "om_msg_2",
    });

    // Trace loop guard: recomputes depth from trace.length - 1 (ignoring forged payload.depth = 0!)
    const validTrace = validateDelegationTrace(
      { trace: ["captain-rnd", "bot-ios", "bot-qa"], depth: 0 },
      "bot-qa",
    );
    assert.equal(validTrace.ok, true);
    assert.equal(validTrace.depth, 2);

    // Rejects immediately when targetId appears in trace.slice(0, -1)
    assert.throws(
      () =>
        validateDelegationTrace(
          { trace: ["captain-rnd", "bot-ios", "captain-rnd"], depth: 1 },
          "captain-rnd",
        ),
      (err) => err.code === "DELEGATION_LOOP_DETECTED" && err.status === 409,
    );

    // Self-delegation loop (bot-ios -> bot-ios) also rejected
    assert.throws(
      () => validateDelegationTrace(["captain-rnd", "bot-ios", "bot-ios"], "bot-ios"),
      (err) => err.code === "DELEGATION_LOOP_DETECTED" && err.status === 409,
    );

    // All 8 supported IM platforms can be registered; unsupported platform rejected
    for (const platform of SUPPORTED_CHANNEL_TYPES) {
      const created = restartedRouter.upsertChannelInstance({
        instanceId: `inst-${platform}`,
        channelType: platform,
        boundAgentId: `agent-${platform}`,
        credentials: { appId: "a", botToken: "t", corpId: "c", clientId: "d", extraKey: "x" },
      });
      assert.equal(created.channelType, platform);
      assert.equal("extraKey" in created.credentials, false);
    }
    assert.throws(
      () =>
        restartedRouter.upsertChannelInstance({
          instanceId: "bad-plat",
          channelType: "irc",
          boundAgentId: "agent-x",
        }),
      (err) => err.code === "UNSUPPORTED_CHANNEL_TYPE" && err.status === 400,
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Stdio JSON-RPC peer handles split UTF-8 NDJSON chunks, request timeouts, and local_cli cancellation", async () => {
  const up = new PassThrough();
  const down = new PassThrough();
  const client = createStdioJsonRpcPeer({ input: down, output: up, requestTimeoutMs: 40 });
  const server = createStdioJsonRpcPeer({ input: up, output: down, requestTimeoutMs: 40 });

  server.onRequest("echo", async (params) => ({ echoed: params.text }));
  server.onRequest("hang", () => new Promise(() => {}));

  try {
    // Manually write a response frame split mid-UTF8 CJK bytes across 3 chunks
    const reqPromise = client.request("echo", { text: "你好ACP双向流" });
    const res = await reqPromise;
    assert.equal(res.echoed, "你好ACP双向流");

    // Verify split UTF-8 chunk assembly on notification
    const notes = [];
    client.onNotification("chunked", (p) => notes.push(p.msg));
    const rawBuf = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", method: "chunked", params: { msg: "跨机联邦测试" } }) + "\n",
      "utf8",
    );
    down.write(rawBuf.subarray(0, 17));
    down.write(rawBuf.subarray(17, 45));
    down.write(rawBuf.subarray(45));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(notes, ["跨机联邦测试"]);

    // Verify request timeout & pending cleanup
    await assert.rejects(
      () => client.request("hang", {}),
      (err) => err.code === "RPC_TIMEOUT" && err.status === 504,
    );
    assert.equal(client.getPendingCount(), 0);
  } finally {
    client.close();
    server.close();
  }

  // Verify local_cli active subprocess cancel(runId)
  const registry = createAdapterRegistry();
  const localCli = registry.get("local_cli");
  const runPromise = localCli.execute({
    runId: "run_cancel_me",
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
  });
  await new Promise((r) => setTimeout(r, 35));
  const cancelRes = await localCli.cancel("run_cancel_me");
  assert.equal(cancelRes.cancelled, true);
  const cancelledRun = await runPromise;
  assert.equal(cancelledRun.status, "cancelled");
});

test("P0-7 validateWebhookUrl enforces https/trusted-peer rules and blocks private/internal SSRF targets", () => {
  assert.equal(validateWebhookUrl(null), null);
  assert.equal(validateWebhookUrl(""), null);
  assert.equal(
    validateWebhookUrl("https://hooks.example.com/a2a"),
    "https://hooks.example.com/a2a",
  );

  const blocked = [
    "http://hooks.example.com/a2a",
    "ftp://hooks.example.com/a2a",
    "https://localhost/hook",
    "https://api.localhost/hook",
    "https://127.0.0.1/hook",
    "https://127.10.20.30/hook",
    "https://[::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/hook",
    "https://172.16.0.1/hook",
    "https://172.31.255.254/hook",
    "https://192.168.1.1/hook",
    "https://100.64.0.1/hook",
    "https://100.127.255.255/hook",
    "https://[fc00::1]/hook",
    "https://[fe80::1]/hook",
    "https://metadata.google.internal/hook",
    "https://intranet/hook",
    "https://user:pass@hooks.example.com/a2a",
    "not a url",
  ];
  for (const url of blocked) {
    assert.throws(
      () => validateWebhookUrl(url),
      (err) => err.code === "WEBHOOK_URL_FORBIDDEN" && err.status === 400,
      `expected block for ${url}`,
    );
  }

  // Explicit trusted peer may use http/private addresses, but not another origin.
  assert.equal(
    validateWebhookUrl("http://127.0.0.1:9100/hook", {
      trustedPeers: ["http://127.0.0.1:9100/a2a"],
    }),
    "http://127.0.0.1:9100/hook",
  );
  assert.throws(
    () =>
      validateWebhookUrl("http://127.0.0.1:9101/hook", {
        trustedPeers: ["http://127.0.0.1:9100/a2a"],
      }),
    (err) => err.code === "WEBHOOK_URL_FORBIDDEN",
  );
  // allowPrivateWebhooks remains available for loopback unit tests.
  assert.equal(
    validateWebhookUrl("http://127.0.0.1:9100/hook", { allowPrivateWebhooks: true }),
    "http://127.0.0.1:9100/hook",
  );
});

test("P0-7 A2A engine rejects SSRF webhookUrl, honors allowPrivateWebhooks/trustedPeers, and sends AbortSignal timeout", async () => {
  const store = openV3Database(":memory:");
  try {
    const calls = [];
    const webhookFetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    };
    // Public DNS answer so the B10-001 send-time DNS guard lets the mocked public webhook through.
    const engine = createA2aTaskEngine({
      store,
      webhookFetch,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });

    for (const webhookUrl of [
      "http://127.0.0.1:8080/hook",
      "https://127.0.0.1/hook",
      "https://[::1]/hook",
      "https://169.254.169.254/hook",
      "https://10.1.2.3/hook",
      "https://192.168.0.10/hook",
      "https://100.64.1.2/hook",
      "https://localhost/hook",
    ]) {
      assert.throws(
        () =>
          engine.sendMessage({
            taskId: `bad-${calls.length}`,
            targetBotId: "bot-b",
            message: "hi",
            webhookUrl,
          }),
        (err) => err.code === "WEBHOOK_URL_FORBIDDEN" && err.status === 400,
        webhookUrl,
      );
    }
    assert.equal(calls.length, 0, "rejected webhook URLs must never be fetched");

    // Public https is accepted by default.
    engine.sendMessage({
      taskId: "pub-https",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "https://hooks.example.com/a2a",
    });
    await engine.flushWebhooks("pub-https");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://hooks.example.com/a2a");
    assert.ok(
      calls[0].init.signal instanceof AbortSignal,
      "webhookFetch must receive an AbortSignal timeout",
    );
    assert.equal(calls[0].init.signal.aborted, false);

    // Loopback plain-http works only with allowPrivateWebhooks or trustedPeers.
    const privateEngine = createA2aTaskEngine({ store, webhookFetch, allowPrivateWebhooks: true });
    privateEngine.sendMessage({
      taskId: "local-http",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "http://127.0.0.1:9100/hook",
    });
    await privateEngine.flushWebhooks("local-http");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, "http://127.0.0.1:9100/hook");

    const trustedEngine = createA2aTaskEngine({
      store,
      webhookFetch,
      trustedPeers: ["http://127.0.0.1:9100/a2a"],
    });
    trustedEngine.sendMessage({
      taskId: "trusted-peer-http",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "http://127.0.0.1:9100/hook",
    });
    await trustedEngine.flushWebhooks("trusted-peer-http");
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, "http://127.0.0.1:9100/hook");
  } finally {
    store.close();
  }
});

test("B10-001 A2A engine blocks hostnames whose DNS answer includes loopback/private/link-local/metadata IPs and never fetches", async () => {
  const store = openV3Database(":memory:");
  try {
    const calls = [];
    const errors = [];
    const lookups = [];
    const answersByHost = new Map([
      ["rebind-private.example.com", [{ address: "198.51.100.7", family: 4 }]],
      [
        "rebind-mixed.example.com",
        [
          { address: "93.184.216.34", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      ],
      ["rebind-loopback.example.com", [{ address: "127.0.0.1", family: 4 }]],
      ["rebind-ula.example.com", [{ address: "fd00::1", family: 6 }]],
      ["rebind-cgnat.example.com", [{ address: "100.64.1.2", family: 4 }]],
      ["public.example.com", [{ address: "93.184.216.34", family: 4 }]],
    ]);
    const engine = createA2aTaskEngine({
      store,
      webhookFetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200 };
      },
      dnsLookup: async (hostname, options) => {
        lookups.push({ hostname, options });
        return answersByHost.get(hostname) ?? [];
      },
      onWebhookError: (err, payload) => errors.push({ err, payload }),
    });

    for (const host of [
      "rebind-private.example.com",
      "rebind-mixed.example.com",
      "rebind-loopback.example.com",
      "rebind-ula.example.com",
      "rebind-cgnat.example.com",
    ]) {
      engine.sendMessage({
        taskId: `dns-${host}`,
        targetBotId: "bot-b",
        message: "hi",
        webhookUrl: `https://${host}/hook`,
      });
      await engine.flushWebhooks(`dns-${host}`);
    }
    assert.equal(
      calls.length,
      0,
      "webhooks resolving to private/loopback/metadata IPs must never be fetched",
    );
    assert.equal(errors.length, 5);
    for (const { err } of errors) {
      assert.equal(err.code, "WEBHOOK_URL_FORBIDDEN");
      assert.match(String(err.message), /resolves to a private|loopback|reserved/i);
    }
    assert.equal(
      lookups.every((entry) => entry.options?.all === true),
      true,
      "DNS lookup must request all answers (A + AAAA)",
    );

    // Unresolvable hostnames fail closed as well.
    errors.length = 0;
    engine.sendMessage({
      taskId: "dns-empty",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "https://nowhere.example.com/hook",
    });
    await engine.flushWebhooks("dns-empty");
    assert.equal(calls.length, 0);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].err.code, "WEBHOOK_URL_FORBIDDEN");

    // A hostname resolving only to public IPs is fetched with redirect: "error".
    errors.length = 0;
    engine.sendMessage({
      taskId: "dns-public",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "https://public.example.com/hook",
    });
    await engine.flushWebhooks("dns-public");
    assert.equal(errors.length, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://public.example.com/hook");
    assert.equal(calls[0].init.redirect, "error", "webhook fetch must refuse redirects");

    // Explicitly trusted peers (and allowPrivateWebhooks) bypass the DNS private-IP block.
    const trustedErrors = [];
    const trustedCalls = [];
    const trustedEngine = createA2aTaskEngine({
      store,
      webhookFetch: async (url, init) => {
        trustedCalls.push({ url, init });
        return { ok: true, status: 200 };
      },
      dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      trustedPeers: ["https://rebind-loopback.example.com"],
      onWebhookError: (err) => trustedErrors.push(err),
    });
    trustedEngine.sendMessage({
      taskId: "dns-trusted",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: "https://rebind-loopback.example.com/hook",
    });
    await trustedEngine.flushWebhooks("dns-trusted");
    assert.equal(trustedErrors.length, 0);
    assert.equal(trustedCalls.length, 1);
    assert.equal(trustedCalls[0].init.redirect, "error");
  } finally {
    store.close();
  }
});

test("B10-001 A2A engine refuses 302 redirects from a webhook endpoint and never follows them", async () => {
  const http = await import("node:http");
  const store = openV3Database(":memory:");
  let redirectTargetHits = 0;
  let hookHits = 0;
  const redirectTarget = http.createServer((req, res) => {
    redirectTargetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const hookServer = http.createServer((req, res) => {
    hookHits += 1;
    res.writeHead(302, {
      location: `http://127.0.0.1:${redirectTarget.address().port}/latest/meta-data`,
    });
    res.end();
  });
  await new Promise((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
  try {
    const errors = [];
    const engine = createA2aTaskEngine({
      store,
      // Explicit private-webhook opt-in is required for the loopback fixture;
      // the real global fetch is used so redirect handling is exercised for real.
      allowPrivateWebhooks: true,
      onWebhookError: (err, payload) => errors.push({ err, payload }),
    });
    engine.sendMessage({
      taskId: "redirect-302",
      targetBotId: "bot-b",
      message: "hi",
      webhookUrl: `http://127.0.0.1:${hookServer.address().port}/hook`,
    });
    await engine.flushWebhooks("redirect-302");
    assert.equal(hookHits, 1, "the original webhook endpoint should have been contacted");
    assert.equal(redirectTargetHits, 0, "redirect target must never be followed");
    assert.equal(errors.length, 1, "redirect must be reported through onWebhookError");
    assert.match(
      String(errors[0].err?.message ?? errors[0].err),
      /redirect|fetch failed|unexpected/i,
    );
  } finally {
    store.close();
    await new Promise((resolve) => hookServer.close(resolve));
    await new Promise((resolve) => redirectTarget.close(resolve));
  }
});

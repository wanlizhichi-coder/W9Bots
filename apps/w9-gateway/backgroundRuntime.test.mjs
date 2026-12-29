/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DEFAULT_BACKGROUND_MODEL,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  acquireNonceFileLock,
  backgroundRequestOptions,
  createIdleMemoryReviewer,
  isDisallowedModel,
  isQuietNoUpdateReply,
  isStructuredSilentReport,
  parseMemoryReviewFacts,
  redactSecretsText,
  selectBackgroundModel,
  shouldSuppressSilentReport,
} from "./backgroundRuntime.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const fsp = NodeFSP;
const os = NodeOS;
const path = NodePath;

const repeat = (prefix, count = 24) => `${prefix}${"Ab9_".repeat(count)}`;

test("selects background models with env precedence and fable fallback", () => {
  assert.equal(DEFAULT_BACKGROUND_MODEL, "gpt-6.2-sol");
  assert.equal(selectBackgroundModel("o3"), DEFAULT_BACKGROUND_MODEL);
  assert.equal(
    selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "gpt-6.1-sol" } }),
    "gpt-6.1-sol",
  );
  assert.equal(
    selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "fable 5.2" } }),
    DEFAULT_BACKGROUND_MODEL,
  );
  assert.equal(
    selectBackgroundModel("o3", {
      overrideModel: "vendor/claude-fable-5-2-fast",
      env: { W9_BACKGROUND_MODEL: "gpt-6.1-sol" },
    }),
    DEFAULT_BACKGROUND_MODEL,
  );
  assert.equal(selectBackgroundModel("o3", { overrideModel: "o3-mini" }), "o3-mini");
});

test("adds no reasoning effort only for Sol models", () => {
  assert.deepEqual(backgroundRequestOptions("gpt-6.2-sol"), { reasoning_effort: "none" });
  assert.deepEqual(backgroundRequestOptions("gpt-6.1-sol"), { reasoning_effort: "none" });
  assert.deepEqual(backgroundRequestOptions("gpt-5.6-luna"), { reasoning_effort: "none" });
  assert.deepEqual(backgroundRequestOptions("claude-sonnet-5-6"), {});
  assert.deepEqual(backgroundRequestOptions("vendor/GPT-6.2-sol"), {});
});

test("redacts all supported token families and private keys", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nsecret material\n-----END RSA PRIVATE KEY-----";
  const text = [
    repeat("sk-proj-"),
    repeat("sk-ant-"),
    repeat("sk-"),
    repeat("ghp_"),
    repeat("gho_"),
    repeat("ghu_"),
    repeat("ghs_"),
    repeat("ghr_"),
    repeat("github_pat_"),
    repeat("xoxb-"),
    `AIza${"A1_-".repeat(8)}`,
    `AKIA${"AB12".repeat(4)}`,
    `Bearer tokenValue_123456`,
    "api_key=Abcdef_123456789",
    "token='Zyx987_6543210'",
    "secret=SuperSecret_12345",
    "password=Pass_word_12345",
    pem,
  ].join(" | ");
  const redacted = redactSecretsText(text);
  assert.equal((redacted.match(/\[REDACTED\]/g) || []).length, 17);
  assert.match(redacted, /\[REDACTED PRIVATE KEY\]/);
  assert.doesNotMatch(
    redacted,
    /sk-proj-|sk-ant-|ghp_|github_pat_|xoxb-|AIza|AKIA|Bearer tokenValue|api_key=Abcdef|SuperSecret|Pass_word/,
  );
});

test("keeps ordinary URLs, e-mails, paths, prose, and placeholders intact", () => {
  const text =
    "访问 https://example.com/api?x=1，联系 user@example.com，文件 /tmp/token.txt，api_key=your_api_key，token=<token>，密码=short";
  assert.equal(redactSecretsText(text), text);
  assert.match(
    redactSecretsText("https://example.com/path/sk-proj-abcdefghijklmnopqrstuv"),
    /https:\/\/example.com\/path\/sk-proj-/,
  );
  assert.equal(redactSecretsText(null), "");
  assert.equal(redactSecretsText(42), "");
});

test("detects pure quiet markers and protects substantive reports", () => {
  for (const marker of [
    "[[no-update]]",
    "[SILENT]",
    "NO_REPLY",
    "No response requested.",
    "`[[NO-UPDATE]].`",
    "  no_reply。  ",
  ]) {
    const result = isQuietNoUpdateReply(marker);
    assert.equal(result.quiet, true, marker);
    assert.equal(result.cleaned, "", marker);
  }
  const substantive = "任务已完成，如果下次无需通知请输出 [[no-update]]";
  assert.deepEqual(isQuietNoUpdateReply(substantive), { quiet: false, cleaned: substantive });
  assert.equal(isQuietNoUpdateReply("NO_REPLY，已完成").quiet, false);
});

test("parses memory JSON, fenced JSON, embedded JSON, redacts, deduplicates, and caps facts", () => {
  assert.deepEqual(parseMemoryReviewFacts('{"facts":["用户偏好中文", "用户偏好中文", "x", ""]}'), [
    "用户偏好中文",
  ]);
  assert.deepEqual(
    parseMemoryReviewFacts('说明\n```json\n{"facts":["项目使用 TypeScript"]}\n```\n结束'),
    ["项目使用 TypeScript"],
  );
  assert.deepEqual(
    parseMemoryReviewFacts('前言 {"facts":["token sk-proj-' + "A1b_".repeat(8) + '"]} 后文'),
    ["token [REDACTED]"],
  );
  assert.deepEqual(parseMemoryReviewFacts("```json\n{bad\n```"), []);
  const many = JSON.stringify({ facts: Array.from({ length: 10 }, (_, i) => `长期事实 ${i + 1}`) });
  assert.equal(parseMemoryReviewFacts(many).length, 8);
  const long = parseMemoryReviewFacts(
    JSON.stringify({ facts: ["足够长的事实" + "x".repeat(300)] }),
  );
  assert.equal(long[0].length, 220);
});

function makeHarness({ bot, callLlm, ...extra } = {}) {
  let current = structuredClone(
    bot || { botKey: "b1", model: "gpt-6.2-sol", memory: [], messages: [] },
  );
  const saves = [];
  const reviewer = createIdleMemoryReviewer({
    loadBot: async () => structuredClone(current),
    saveBot: async (next) => {
      current = structuredClone(next);
      saves.push(structuredClone(next));
      return structuredClone(next);
    },
    withBotLock: async (_key, fn) => fn(),
    callLlm: callLlm || (async () => '{"facts":[]}'),
    ...extra,
  });
  return {
    reviewer,
    get bot() {
      return current;
    },
    saves,
  };
}

const msg = (id, role, content) => ({ id, role, content });

test("runs at turn threshold, advances cursor, and does not double-review", async () => {
  let calls = 0;
  const h = makeHarness({
    bot: {
      botKey: "b1",
      model: "gpt-6.2-sol",
      memory: [],
      messages: [msg("m1", "user", "请记住我偏好中文")],
    },
    callLlm: async ({ model, requestOptions }) => {
      calls += 1;
      assert.equal(model, "gpt-6.2-sol");
      assert.deepEqual(requestOptions, { reasoning_effort: "none" });
      return '{"facts":["用户偏好中文"]}';
    },
    turnInterval: 2,
    idleMs: 1000,
  });
  h.reviewer.notifyTurnEnded("b1");
  h.reviewer.notifyTurnEnded("b1");
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 20 && calls === 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(calls, 1);
  assert.deepEqual(h.bot.memory, ["用户偏好中文"]);
  assert.equal(h.bot.memoryCursorMsgId, "m1");
  const second = await h.reviewer.runReviewNow("b1");
  assert.equal(second.skipped, "no_new_messages");
  assert.equal(calls, 1);
});

test("advances cursor even when extraction returns no facts", async () => {
  const h = makeHarness({
    bot: { botKey: "empty", memory: [], messages: [msg("m0", "user", "只是一次性问题")] },
    callLlm: async () => '{"facts":[]}',
  });
  const result = await h.reviewer.runReviewNow("empty");
  assert.equal(result.ok, true);
  assert.equal(result.added, 0);
  assert.equal(result.cursorMsgId, "m0");
  assert.equal(h.bot.memoryCursorMsgId, "m0");
});

test("uses idle timer only after minimum turns and supports cursor fallback", async () => {
  let calls = 0;
  const h = makeHarness({
    bot: {
      botKey: "idle",
      memory: [],
      messages: [
        msg("a", "user", "第一条偏好"),
        msg("b", "assistant", "已记录"),
        msg("c", "user", "第二条偏好"),
      ],
    },
    callLlm: async () => {
      calls += 1;
      return '{"facts":["用户有长期偏好"]}';
    },
    turnInterval: 10,
    minTurnsForIdle: 3,
    idleMs: 10,
  });
  h.reviewer.notifyTurnEnded("idle");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1);
  assert.equal(h.bot.memoryCursorMsgId, "c");
  h.reviewer.dispose();
});

test("deduplicates memory and caps persisted memory at 80 items", async () => {
  const memory = Array.from({ length: 79 }, (_, i) => `旧事实 ${i}`);
  const h = makeHarness({
    bot: { botKey: "cap", memory, messages: [msg("x", "user", "请记录新事实")] },
    callLlm: async () =>
      JSON.stringify({ facts: ["旧事实 1", "新事实 A", "新事实 A", "新事实 B"] }),
  });
  const result = await h.reviewer.runReviewNow("cap");
  assert.equal(result.added, 2);
  assert.equal(h.bot.memory.length, 80);
  assert.equal(h.bot.memory.at(-1), "新事实 B");
});

test("serializes concurrent reviews per bot", async () => {
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = makeHarness({
    bot: { botKey: "serial", memory: [], messages: [msg("x", "user", "长期约定")] },
    callLlm: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate;
      active -= 1;
      return '{"facts":["长期约定有效"]}';
    },
  });
  const first = h.reviewer.runReviewNow("serial");
  const second = h.reviewer.runReviewNow("serial");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maxActive, 1);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.added, 1);
  assert.equal(b.added, 1);
  assert.equal(maxActive, 1);
});

test("disabled mode and dispose prevent work and clear timers", async () => {
  let calls = 0;
  const h = makeHarness({
    bot: { botKey: "disabled", memory: [], messages: [msg("x", "user", "事实")] },
    callLlm: async () => {
      calls += 1;
      return '{"facts":["事实内容"]}';
    },
    enabled: false,
    idleMs: 1,
  });
  h.reviewer.notifyTurnEnded("disabled");
  assert.equal(h.reviewer.status().activeTimers, 0);
  assert.equal((await h.reviewer.runReviewNow("disabled")).skipped, "disabled");
  assert.equal(calls, 0);

  const active = makeHarness({ idleMs: 1000 });
  active.reviewer.notifyTurnEnded("b1");
  assert.equal(active.reviewer.status().activeTimers, 1);
  active.reviewer.dispose();
  assert.equal(active.reviewer.status().activeTimers, 0);
  active.reviewer.notifyTurnEnded("b1");
  assert.equal(active.reviewer.status().activeTimers, 0);
});

test("redactSecretsText redacts prefixed env vars, JSON/YAML colons, JSON Bearer safely, and trailing hyphens", () => {
  const envLine =
    "W9_T3_MCP_TOKEN=abcdef1234567890 OPENAI_API_KEY=xyz9876543210987 DB_PASSWORD=superSecretValue123";
  const redactedEnv = redactSecretsText(envLine);
  assert.equal(
    redactedEnv,
    "W9_T3_MCP_TOKEN=[REDACTED] OPENAI_API_KEY=[REDACTED] DB_PASSWORD=[REDACTED]",
  );

  const jsonPayload =
    '{"api_key": "abcdef1234567890", "auth": "Bearer eyJhbGciOiJIUzI1NiJ9.payload"}';
  const redactedJson = redactSecretsText(jsonPayload);
  const parsed = JSON.parse(redactedJson);
  assert.equal(parsed.api_key, "[REDACTED]");
  assert.equal(parsed.auth, "Bearer [REDACTED]");

  const yamlText = "X-Api-Key: abcdef1234567890\npassword: superSecretValue123";
  const redactedYaml = redactSecretsText(yamlText);
  assert.match(redactedYaml, /X-Api-Key: \[REDACTED\]/);
  assert.match(redactedYaml, /password: \[REDACTED\]/);

  const trailingHyphen = "key sk-proj-abcdefghijklmnopqrstuv- done";
  assert.equal(redactSecretsText(trailingHyphen), "key [REDACTED] done");
});

test("idle memory reviewer re-arms idle timer if a new turn arrives while a review is in flight", async () => {
  let releaseLlm;
  let calls = 0;
  const bot = {
    botKey: "b-rearm",
    model: "gpt-6.3-astra",
    memory: [],
    memoryCursorMsgId: null,
    messages: [
      { id: "m1", role: "user", content: "第一条消息" },
      { id: "m2", role: "assistant", content: "收到第一条" },
    ],
  };
  const reviewer = createIdleMemoryReviewer({
    loadBot: async () => bot,
    saveBot: async (rec) => {
      Object.assign(bot, rec);
      return bot;
    },
    withBotLock: async (_k, fn) => fn(),
    callLlm: async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => {
          releaseLlm = resolve;
        });
      }
      return '{"facts":[]}';
    },
    idleMs: 25,
    turnInterval: 2,
    minTurnsForIdle: 1,
    enabled: true,
  });

  reviewer.notifyTurnEnded("b-rearm");
  reviewer.notifyTurnEnded("b-rearm"); // triggers turn-interval review (in-flight)
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);

  // Turn arrives while review #1 is in flight
  bot.messages.push({ id: "m3", role: "user", content: "第三条消息" });
  reviewer.notifyTurnEnded("b-rearm");

  releaseLlm();
  await new Promise((resolve) => setTimeout(resolve, 70));
  reviewer.dispose();
  assert.equal(calls, 2);
  assert.equal(bot.memoryCursorMsgId, "m3");
});

test("idle memory reviewer does NOT spin on callLlm failure or re-arm forever on too_few_turns, and blocks canonical fable variants", async () => {
  assert.equal(isDisallowedModel("fable  5.2"), true);
  assert.equal(isDisallowedModel("fable5.2"), true);
  assert.equal(isDisallowedModel("anthropic/fable_5_2"), true);

  let failCalls = 0;
  const failBot = {
    botKey: "b-fail",
    model: "gpt-6.3-astra",
    memory: [],
    memoryCursorMsgId: null,
    messages: [
      { id: "f1", role: "user", content: "消息1" },
      { id: "f2", role: "assistant", content: "回复1" },
    ],
  };
  const failReviewer = createIdleMemoryReviewer({
    loadBot: async () => failBot,
    saveBot: async (rec) => rec,
    withBotLock: async (_k, fn) => fn(),
    callLlm: async () => {
      failCalls += 1;
      throw new Error("ECONNREFUSED");
    },
    logger: { error() {} },
    idleMs: 20,
    turnInterval: 2,
    minTurnsForIdle: 1,
    enabled: true,
  });

  failReviewer.notifyTurnEnded("b-fail");
  failReviewer.notifyTurnEnded("b-fail"); // hits turnInterval === 2
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(failCalls, 1);
  assert.equal(failReviewer.status().activeTimers, 0);
  failReviewer.dispose();

  // too_few_turns must NOT endlessly re-arm idle timer
  let loadCalls = 0;
  const quietBot = {
    botKey: "b-few",
    model: "gpt-6.2-sol",
    memory: [],
    memoryCursorMsgId: null,
    messages: [{ id: "q1", role: "user", content: "只有一条" }],
  };
  const quietReviewer = createIdleMemoryReviewer({
    loadBot: async () => {
      loadCalls += 1;
      return quietBot;
    },
    saveBot: async (rec) => rec,
    withBotLock: async (_k, fn) => fn(),
    callLlm: async () => '{"facts":[]}',
    idleMs: 15,
    turnInterval: 10,
    minTurnsForIdle: 3,
    enabled: true,
  });
  quietReviewer.notifyTurnEnded("b-few");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(loadCalls, 1);
  assert.equal(quietReviewer.status().activeTimers, 0);
  quietReviewer.dispose();
});

test("redacts Stripe, Basic, URL credentials, and database connection keys without URL/email false positives", () => {
  const secret = "sk_live_1234567890abcdef";
  const input = `${secret} Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== postgres://alice:supersecret@example.test/db database_url=postgres://u:p@example.test db.dsn: very-long-dsn-value-123456789`;
  const output = redactSecretsText(input);
  assert.ok(!output.includes(secret));
  assert.ok(output.includes("Basic [REDACTED]"));
  assert.ok(!output.includes("QWxhZGRpbjpvcGVu"));
  assert.ok(output.includes("postgres://[REDACTED]:[REDACTED]@example.test/db"));
  assert.ok(output.includes("database_url=[REDACTED]"));
  assert.equal(
    redactSecretsText("https://example.test/path user@example.test"),
    "https://example.test/path user@example.test",
  );
});

test("sanitizes subagent environment and reaps only verified local command", async () => {
  const { sanitizeSubagentEnv, reapOrphanedSubagentProcess } = await import("./subagentRunner.mjs");
  const env = sanitizeSubagentEnv(
    { PATH: "/bin", HOME: "/tmp", W9_SECRET: "x", API_TOKEN: "y", NORMAL: "ok" },
    { EXTRA: "yes", COOKIE: "no" },
  );
  assert.deepEqual(env, { PATH: "/bin", HOME: "/tmp", NORMAL: "ok", EXTRA: "yes" });
  const signals = [];
  const result = await reapOrphanedSubagentProcess(
    { pid: 123, pgid: -123, cwd: "/tmp", expectedCmd: "codex" },
    {
      execFileFn: async () => ({ stdout: "123 codex exec --ephemeral" }),
      killFn: (pid, signal) => signals.push([pid, signal]),
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(signals, [
    [-123, "SIGTERM"],
    [-123, "SIGKILL"],
  ]);
  const skipped = await reapOrphanedSubagentProcess(
    { pid: 123, cwd: "/tmp", expectedCmd: "claude" },
    {
      execFileFn: async () => ({ stdout: "123 unrelated-process" }),
      killFn: () => {
        throw new Error("must not kill");
      },
    },
  );
  assert.equal(skipped.reason, "command_mismatch");
});

async function makeLockDir(t, prefix = "w9-lock-") {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("lock defaults: 15s stale window and 16s max wait", () => {
  assert.equal(DEFAULT_LOCK_STALE_MS, 15_000);
  assert.equal(DEFAULT_LOCK_TIMEOUT_MS, 16_000);
  assert.ok(
    DEFAULT_LOCK_TIMEOUT_MS > DEFAULT_LOCK_STALE_MS,
    "waiters must outlast the stale window",
  );
});

test("acquireNonceFileLock writes pid/nonce/acquiredAt and releases only its own lock", async (t) => {
  const dir = await makeLockDir(t);
  const lockPath = path.join(dir, "x.lock");
  const releaseA = await acquireNonceFileLock(lockPath, { staleMs: 5000, timeoutMs: 1000 });
  const record = JSON.parse(await fsp.readFile(lockPath, "utf8"));
  assert.equal(record.pid, process.pid);
  assert.match(record.nonce, /^[0-9a-f]{16}$/);
  assert.equal(typeof record.acquiredAt, "number");
  assert.ok(Math.abs(Date.now() - record.acquiredAt) < 5000);

  // TOCTOU: simulate takeover by another holder (different nonce); the old
  // holder's release must NOT unlink the new holder's lock.
  const foreign = JSON.stringify({
    pid: 424242,
    nonce: "0123456789abcdef",
    acquiredAt: Date.now(),
  });
  await fsp.writeFile(lockPath, foreign, "utf8");
  await releaseA();
  assert.equal(
    await fsp.readFile(lockPath, "utf8"),
    foreign,
    "stale holder must not delete the new holder's lock",
  );
  await releaseA(); // idempotent
  assert.equal(await fsp.readFile(lockPath, "utf8"), foreign);

  // A lock with no nonce (legacy/foreign format) is also left untouched by release.
  await fsp.unlink(lockPath);
  const releaseC = await acquireNonceFileLock(lockPath, { staleMs: 5000, timeoutMs: 1000 });
  const legacy = JSON.stringify({ pid: 7, timestamp: Date.now() });
  await fsp.writeFile(lockPath, legacy, "utf8");
  await releaseC();
  assert.equal(await fsp.readFile(lockPath, "utf8"), legacy);

  // Normal acquire/release removes the lockfile; double release is a no-op.
  await fsp.unlink(lockPath);
  const releaseB = await acquireNonceFileLock(lockPath, { staleMs: 5000, timeoutMs: 1000 });
  await releaseB();
  await assert.rejects(fsp.readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
  await releaseB();
});

test("stale lock takeover: old holder release cannot delete the new holder's lock", async (t) => {
  const dir = await makeLockDir(t, "w9-lock-stale-");
  const lockPath = path.join(dir, "y.lock");
  const releaseOld = await acquireNonceFileLock(lockPath, { staleMs: 40, timeoutMs: 500 });
  const oldRecord = JSON.parse(await fsp.readFile(lockPath, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 70));

  const releaseNew = await acquireNonceFileLock(lockPath, {
    staleMs: 40,
    timeoutMs: 1000,
    pollMinMs: 5,
    pollMaxMs: 10,
  });
  const newRecord = JSON.parse(await fsp.readFile(lockPath, "utf8"));
  assert.notEqual(newRecord.nonce, oldRecord.nonce, "new holder must use a fresh nonce");
  assert.equal(newRecord.pid, process.pid);

  // Old holder wakes up and releases: must NOT remove the new lock.
  await releaseOld();
  assert.equal(JSON.parse(await fsp.readFile(lockPath, "utf8")).nonce, newRecord.nonce);

  // New holder release removes it; no tombstones or reclaim guards remain.
  await releaseNew();
  await assert.rejects(fsp.readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
  assert.deepEqual(await fsp.readdir(dir), []);
});

test("concurrent acquirers over a stale lock stay mutually exclusive", async (t) => {
  const dir = await makeLockDir(t, "w9-lock-race-");
  const lockPath = path.join(dir, "race.lock");
  await fsp.writeFile(
    lockPath,
    JSON.stringify({ pid: 1, nonce: "deadbeefdeadbeef", acquiredAt: Date.now() - 10_000 }),
    "utf8",
  );
  let holders = 0;
  let maxHolders = 0;
  let completed = 0;
  const worker = async () => {
    for (let i = 0; i < 5; i++) {
      const release = await acquireNonceFileLock(lockPath, {
        staleMs: 5000,
        timeoutMs: 4000,
        pollMinMs: 2,
        pollMaxMs: 6,
      });
      holders += 1;
      maxHolders = Math.max(maxHolders, holders);
      await new Promise((resolve) => setTimeout(resolve, 2));
      holders -= 1;
      await release();
      completed += 1;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  assert.equal(completed, 30);
  assert.equal(maxHolders, 1, "lock must never be held by two waiters at once");
  await assert.rejects(fsp.readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
});

test("acquireNonceFileLock times out on a fresh foreign lock and preserves it", async (t) => {
  const dir = await makeLockDir(t, "w9-lock-timeout-");
  const lockPath = path.join(dir, "z.lock");
  const foreign = JSON.stringify({ pid: 4242, nonce: "aaaabbbbccccdddd", acquiredAt: Date.now() });
  await fsp.writeFile(lockPath, foreign, "utf8");
  const started = Date.now();
  await assert.rejects(
    acquireNonceFileLock(lockPath, { staleMs: 5000, timeoutMs: 90, pollMinMs: 10, pollMaxMs: 15 }),
    (error) => error.code === "ELOCKTIMEOUT" && /Timed out acquiring lock/.test(error.message),
  );
  assert.ok(Date.now() - started < 2000);
  assert.equal(await fsp.readFile(lockPath, "utf8"), foreign);
});

test("acquireNonceFileLock reclaims legacy timestamp-only and corrupt stale locks", async (t) => {
  const dir = await makeLockDir(t, "w9-lock-legacy-");
  const legacyPath = path.join(dir, "legacy.lock");
  await fsp.writeFile(
    legacyPath,
    JSON.stringify({ pid: 12345, timestamp: Date.now() - 60_000 }),
    "utf8",
  );
  const releaseLegacy = await acquireNonceFileLock(legacyPath, {
    staleMs: 50,
    timeoutMs: 1000,
    pollMinMs: 5,
    pollMaxMs: 10,
  });
  await releaseLegacy();
  await assert.rejects(fsp.readFile(legacyPath, "utf8"), (error) => error.code === "ENOENT");

  // Corrupt lockfile falls back to its mtime for staleness.
  const corruptPath = path.join(dir, "corrupt.lock");
  await fsp.writeFile(corruptPath, "{not-json", "utf8");
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(corruptPath, old, old);
  const releaseCorrupt = await acquireNonceFileLock(corruptPath, {
    staleMs: 50,
    timeoutMs: 1000,
    pollMinMs: 5,
    pollMaxMs: 10,
  });
  await releaseCorrupt();
  await assert.rejects(fsp.readFile(corruptPath, "utf8"), (error) => error.code === "ENOENT");
});

test("structured silence: JSON and fenced-JSON silent receipts are suppressed", () => {
  const positives = [
    '{"silent":true}',
    '  {"silent": true}  ',
    '{"suppress":true}',
    '{"suppressReport":true}',
    '{"status":"noop"}',
    '{"status":"NOOP"}',
    '{"action":"noop"}',
    '{"action":"skip"}',
    '{"report":false}',
    '{"silent":true,"summary":"ignored"}',
    '{"silent":true,"error":"should still be silent"}',
    '```json\n{"silent":true}\n```',
    '```json\n{"status":"noop","action":"noop"}\n```',
    '```\n{"suppress":true}\n```',
    '```JSON\n{"report":false}\n```',
  ];
  for (const text of positives) {
    assert.equal(isStructuredSilentReport(text), true, `expected silent: ${text}`);
    const decision = shouldSuppressSilentReport(text);
    assert.equal(decision.suppress, true, text);
    assert.equal(decision.cleaned, "", text);
    assert.ok(
      decision.reason === "structured_json" || decision.reason === "fenced_json",
      decision.reason,
    );
    // isQuietNoUpdateReply (used by server.mjs proactive reporting) agrees.
    assert.deepEqual(isQuietNoUpdateReply(text), { quiet: true, cleaned: "" }, text);
  }
});

test("structured silence: first-line explicit markers are suppressed", () => {
  const positives = [
    "[SILENT]",
    "SILENT_OK",
    "NO_REPLY",
    "HEARTBEAT_OK",
    "[[no-update]]",
    "  [SILENT]  ",
    "`[SILENT]`",
    "HEARTBEAT_OK。",
    "[SILENT]\n",
    "HEARTBEAT_OK\n无需操作，一切正常。",
    "[SILENT]\nNo pending tasks.",
    "NO_REPLY\n",
  ];
  for (const text of positives) {
    assert.equal(isStructuredSilentReport(text), true, `expected silent: ${JSON.stringify(text)}`);
    const decision = shouldSuppressSilentReport(text);
    assert.equal(decision.suppress, true, text);
    assert.equal(decision.cleaned, "", text);
    assert.ok(
      decision.reason === "first_line_marker" || decision.reason === "quiet_marker",
      `${text} -> ${decision.reason}`,
    );
    assert.equal(isQuietNoUpdateReply(text).quiet, true, text);
  }
});

test("structured silence: failure/alert/content payloads are never swallowed without silent:true", () => {
  const negatives = [
    '{"status":"noop","error":"db down"}',
    '{"status":"noop","error":true}',
    '{"action":"noop","failed":true}',
    '{"action":"noop","failed":"build failed"}',
    '{"status":"noop","alert":"disk full"}',
    '{"status":"noop","ok":false}',
    '{"status":"noop","summary":"已完成数据库迁移"}',
    '{"action":"noop","message":"部署成功，已推送 v1.2.3"}',
    '{"status":"noop","content":"真实汇报内容"}',
    '{"suppress":true,"error":"boom"}',
    '{"suppress":true,"summary":"重要结论"}',
    '{"silent":false,"status":"noop"}',
    '{"status":"completed","summary":"done"}',
    '{"status":"failed"}',
    '{"error":"boom"}',
    "[SILENT]\nERROR: build failed",
    "HEARTBEAT_OK\n告警：磁盘使用率 98%",
    "SILENT_OK\n任务失败，请检查日志",
    "NO_REPLY，已完成",
    "任务已完成，如果下次无需通知请输出 [[no-update]]",
    "已完成迁移并推送，无异常。",
    '结果如下：\n```json\n{"silent":true}\n```',
    '说明：{"silent":true}',
    '["silent"]',
    "null",
    "",
    null,
    undefined,
  ];
  for (const text of negatives) {
    assert.equal(
      isStructuredSilentReport(text),
      false,
      `must not suppress: ${JSON.stringify(text)}`,
    );
    const decision = shouldSuppressSilentReport(text);
    assert.equal(decision.suppress, false, `must not suppress: ${JSON.stringify(text)}`);
    assert.equal(
      decision.cleaned,
      typeof text === "string" ? text.trim() : "",
      "non-silent text stays intact",
    );
    assert.equal(
      isQuietNoUpdateReply(text).quiet,
      false,
      `must not suppress: ${JSON.stringify(text)}`,
    );
  }
});

test("structured silence: options can disable structured or marker detection", () => {
  assert.equal(
    shouldSuppressSilentReport('{"silent":true}', { structured: false }).suppress,
    false,
  );
  assert.equal(shouldSuppressSilentReport("[SILENT]", { markers: false }).suppress, false);
  assert.equal(shouldSuppressSilentReport("[SILENT]", { structured: false }).suppress, true);
  assert.equal(shouldSuppressSilentReport('{"silent":true}', { markers: false }).suppress, true);
});

test("subagent env passthrough: W9_SUBAGENT_PASSTHROUGH_ENV forwards allowlisted vars only", async () => {
  const { sanitizeSubagentEnv, parseSubagentPassthroughEnv } = await import("./subagentRunner.mjs");
  assert.deepEqual(parseSubagentPassthroughEnv("HTTP_PROXY,HTTPS_PROXY NO_PROXY\nFOO_BAR"), [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "FOO_BAR",
  ]);
  // Invalid names, gateway-internal W9_* and high-risk credential names are always dropped.
  assert.deepEqual(
    parseSubagentPassthroughEnv(
      "BAD-NAME,123ABC,FOO.BAR,DB_SECRET,MY_TOKEN,APP_PASSWORD,APP_PASSWD,SSH_PRIVATE_KEY,SESSION_COOKIE,X_AUTH_HEADER,CREDENTIALS,W9_INTERNAL,OK_VAR,OK_VAR",
    ),
    ["OK_VAR"],
  );
  assert.deepEqual(parseSubagentPassthroughEnv(undefined), []);
  assert.deepEqual(parseSubagentPassthroughEnv("   ,  "), []);

  const baseEnv = {
    PATH: "/bin",
    HOME: "/tmp",
    W9_SUBAGENT_PASSTHROUGH_ENV:
      "HTTP_PROXY,HTTPS_PROXY,NO_PROXY,FOO_BAR,MY_API_KEY,DB_SECRET,BAD-NAME,W9_INTERNAL",
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "localhost,127.0.0.1",
    FOO_BAR: "1",
    MY_API_KEY: "allowlisted-non-hard-denied",
    DB_SECRET: "must-never-leak",
    W9_INTERNAL: "gateway-only",
    UNLISTED_API_KEY: "still-stripped",
    NORMAL: "ok",
  };
  const env = sanitizeSubagentEnv(baseEnv);
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(env.FOO_BAR, "1");
  assert.equal(env.NORMAL, "ok");
  assert.equal(env.PATH, "/bin");
  assert.equal(
    env.MY_API_KEY,
    "allowlisted-non-hard-denied",
    "explicit allowlist overrides heuristic api_key filter",
  );
  assert.equal(env.UNLISTED_API_KEY, undefined, "non-allowlisted api_key stays stripped");
  assert.equal(env.DB_SECRET, undefined, "hard-denied SECRET never passes through");
  assert.equal(env.W9_INTERNAL, undefined, "W9_* is never passed through");
  assert.equal(
    env.W9_SUBAGENT_PASSTHROUGH_ENV,
    undefined,
    "the allowlist variable itself is not forwarded",
  );
  assert.equal(Object.hasOwn(env, "BAD-NAME"), false);

  // No allowlist -> existing strict behavior is unchanged.
  const strict = sanitizeSubagentEnv({
    PATH: "/bin",
    HTTP_PROXY: "http://p",
    MY_API_KEY: "x",
    API_TOKEN: "y",
    W9_SECRET: "z",
    NORMAL: "ok",
  });
  assert.deepEqual(strict, { PATH: "/bin", HTTP_PROXY: "http://p", NORMAL: "ok" });

  // Explicit options override and whitespace-separated allowlist.
  const viaOptions = sanitizeSubagentEnv(
    { A_B: "1", C_D: "2", E_SECRET: "3", W9_SUBAGENT_PASSTHROUGH_ENV: "A_B" },
    {},
    { passthroughEnv: "A_B C_D E_SECRET" },
  );
  assert.deepEqual(viaOptions, { A_B: "1", C_D: "2" });

  // Extra env is merged before filtering; hard-denied extra values never pass.
  const withExtra = sanitizeSubagentEnv(
    { W9_SUBAGENT_PASSTHROUGH_ENV: "EXTRA_OK,EXTRA_TOKEN", EXTRA_TOKEN: "nope" },
    { EXTRA_OK: "yes", EXTRA_TOKEN: "also-nope", EXTRA_COOKIE: "nope" },
  );
  assert.deepEqual(withExtra, { EXTRA_OK: "yes" });
});

test("subagent command spec reads W9_SUBAGENT_PASSTHROUGH_ENV from process.env", async () => {
  const { buildSubagentCommandSpec } = await import("./subagentRunner.mjs");
  const saved = {};
  const keys = [
    "W9_SUBAGENT_PASSTHROUGH_ENV",
    "W9_TEST_PROXY_URL",
    "W9_TEST_TOKEN",
    "W9_TEST_UNLISTED",
  ];
  for (const key of keys) saved[key] = process.env[key];
  try {
    process.env.W9_SUBAGENT_PASSTHROUGH_ENV = "W9_TEST_PROXY_URL, W9_TEST_TOKEN";
    process.env.W9_TEST_PROXY_URL = "http://127.0.0.1:7890";
    process.env.W9_TEST_TOKEN = "secret-token";
    process.env.W9_TEST_UNLISTED = "x";
    const spec = buildSubagentCommandSpec({
      agent: "claude",
      model: "claude-sonnet-5-6",
      title: "passthrough test",
      brief: "brief",
      targetMachine: "server",
    });
    // W9_* names are gateway-internal and stay stripped even when listed.
    assert.equal(spec.env.W9_TEST_PROXY_URL, undefined);
    assert.equal(spec.env.W9_TEST_TOKEN, undefined);
    assert.equal(spec.env.W9_TEST_UNLISTED, undefined);
    assert.equal(spec.env.W9_SUBAGENT_PASSTHROUGH_ENV, undefined);
    assert.equal(spec.env.PATH !== undefined, true);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

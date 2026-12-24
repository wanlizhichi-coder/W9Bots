import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BACKGROUND_MODEL,
  backgroundRequestOptions,
  createIdleMemoryReviewer,
  isQuietNoUpdateReply,
  parseMemoryReviewFacts,
  redactSecretsText,
  selectBackgroundModel,
} from "./backgroundRuntime.mjs";

const repeat = (prefix, count = 24) => `${prefix}${"Ab9_".repeat(count)}`;

 test("selects background models with env precedence and fable fallback", () => {
  assert.equal(DEFAULT_BACKGROUND_MODEL, "gpt-6.2-sol");
  assert.equal(selectBackgroundModel("o3"), DEFAULT_BACKGROUND_MODEL);
  assert.equal(selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "gpt-6.1-sol" } }), "gpt-6.1-sol");
  assert.equal(selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "fable 5.2" } }), DEFAULT_BACKGROUND_MODEL);
  assert.equal(selectBackgroundModel("o3", { overrideModel: "vendor/claude-fable-5-2-fast", env: { W9_BACKGROUND_MODEL: "gpt-6.1-sol" } }), DEFAULT_BACKGROUND_MODEL);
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
    `Bearer ${"tokenValue_123456"}`,
    "api_key=Abcdef_123456789",
    "token='Zyx987_6543210'",
    "secret=SuperSecret_12345",
    "password=Pass_word_12345",
    pem,
  ].join(" | ");
  const redacted = redactSecretsText(text);
  assert.equal((redacted.match(/\[REDACTED\]/g) || []).length, 17);
  assert.match(redacted, /\[REDACTED PRIVATE KEY\]/);
  assert.doesNotMatch(redacted, /sk-proj-|sk-ant-|ghp_|github_pat_|xoxb-|AIza|AKIA|Bearer tokenValue|api_key=Abcdef|SuperSecret|Pass_word/);
});

test("keeps ordinary URLs, e-mails, paths, prose, and placeholders intact", () => {
  const text = "访问 https://example.com/api?x=1，联系 user@example.com，文件 /tmp/token.txt，api_key=your_api_key，token=<token>，密码=short";
  assert.equal(redactSecretsText(text), text);
  assert.match(redactSecretsText("https://example.com/path/sk-proj-abcdefghijklmnopqrstuv"), /https:\/\/example.com\/path\/sk-proj-/);
  assert.equal(redactSecretsText(null), "");
  assert.equal(redactSecretsText(42), "");
});

test("detects pure quiet markers and protects substantive reports", () => {
  for (const marker of ["[[no-update]]", "[SILENT]", "NO_REPLY", "No response requested.", "`[[NO-UPDATE]].`", "  no_reply。  "]) {
    const result = isQuietNoUpdateReply(marker);
    assert.equal(result.quiet, true, marker);
    assert.equal(result.cleaned, "", marker);
  }
  const substantive = "任务已完成，如果下次无需通知请输出 [[no-update]]";
  assert.deepEqual(isQuietNoUpdateReply(substantive), { quiet: false, cleaned: substantive });
  assert.equal(isQuietNoUpdateReply("NO_REPLY，已完成").quiet, false);
});

test("parses memory JSON, fenced JSON, embedded JSON, redacts, deduplicates, and caps facts", () => {
  assert.deepEqual(parseMemoryReviewFacts('{"facts":["用户偏好中文", "用户偏好中文", "x", ""]}'), ["用户偏好中文"]);
  assert.deepEqual(parseMemoryReviewFacts('说明\n```json\n{"facts":["项目使用 TypeScript"]}\n```\n结束'), ["项目使用 TypeScript"]);
  assert.deepEqual(parseMemoryReviewFacts('前言 {"facts":["token sk-proj-' + "A1b_".repeat(8) + '"]} 后文'), ["token [REDACTED]"]);
  assert.deepEqual(parseMemoryReviewFacts("```json\n{bad\n```"), []);
  const many = JSON.stringify({ facts: Array.from({ length: 10 }, (_, i) => `长期事实 ${i + 1}`) });
  assert.equal(parseMemoryReviewFacts(many).length, 8);
  const long = parseMemoryReviewFacts(JSON.stringify({ facts: ["足够长的事实" + "x".repeat(300)] }));
  assert.equal(long[0].length, 220);
});

function makeHarness({ bot, callLlm, ...extra } = {}) {
  let current = structuredClone(bot || { botKey: "b1", model: "gpt-6.2-sol", memory: [], messages: [] });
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
  return { reviewer, get bot() { return current; }, saves };
}

const msg = (id, role, content) => ({ id, role, content });

test("runs at turn threshold, advances cursor, and does not double-review", async () => {
  let calls = 0;
  const h = makeHarness({
    bot: { botKey: "b1", model: "gpt-6.2-sol", memory: [], messages: [msg("m1", "user", "请记住我偏好中文")], },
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
  for (let i = 0; i < 20 && calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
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
    bot: { botKey: "idle", memory: [], messages: [msg("a", "user", "第一条偏好"), msg("b", "assistant", "已记录"), msg("c", "user", "第二条偏好")] },
    callLlm: async () => { calls += 1; return '{"facts":["用户有长期偏好"]}'; },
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
    callLlm: async () => JSON.stringify({ facts: ["旧事实 1", "新事实 A", "新事实 A", "新事实 B"] }),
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
  const gate = new Promise((resolve) => { release = resolve; });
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
    callLlm: async () => { calls += 1; return '{"facts":["事实内容"]}'; },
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

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openV3Database } from "./db.mjs";
import { estimateTokens, looksLikeCredential, W9Error } from "./contracts.mjs";
import {
  createMemoryEngine,
  renderManagedMarkdownFile,
  assembleBudgetedPromptContext,
  replaceManagedBlock,
  MEMORY_ERROR_CODES,
  DEGRADATION_LEVELS,
  DEFAULT_DREAM_IDLE_MS,
  DEFAULT_DREAM_TURNS,
  TEAM_NAMESPACE_DEFAULT,
  GLOBAL_READONLY_NAMESPACE,
  MEMORY_VISIBILITY,
} from "./memoryDream.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-01-01T00:00:00.000Z");

function makeClock(startMs = T0) {
  let t = startMs;
  const fn = () => t;
  fn.advance = (ms) => {
    t += ms;
  };
  fn.set = (ms) => {
    t = ms;
  };
  return fn;
}

function makeEngine(clock = makeClock()) {
  const store = openV3Database(":memory:");
  const engine = createMemoryEngine({ store, now: clock });
  return { store, engine, clock, close: () => store.close() };
}

function rows(store, sql, ...params) {
  return store.db.prepare(sql).all(...params);
}

function count(store, sql, ...params) {
  const r = store.db.prepare(sql).get(...params);
  return Number(r ? Object.values(r)[0] : 0);
}

function expectCode(fn, code, msgPattern = undefined) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `expected throw with code ${code}, but nothing was thrown`);
  assert.ok(error instanceof W9Error, `expected W9Error, got ${error?.name}: ${error?.message}`);
  assert.equal(error.code, code, `unexpected error code ${error.code} (${error.message})`);
  if (msgPattern) assert.match(error.message, msgPattern);
  return error;
}

async function expectReject(promiseOrFn, code, msgPattern = undefined) {
  let error = null;
  try {
    if (typeof promiseOrFn === "function") await promiseOrFn();
    else await promiseOrFn;
  } catch (err) {
    error = err;
  }
  assert.ok(error, `expected rejection with code ${code}, but nothing was rejected`);
  if (code !== undefined) assert.ok(error instanceof W9Error, `expected W9Error, got ${error?.name}: ${error?.message}`);
  if (code !== undefined) assert.equal(error.code, code, `unexpected error code ${error.code} (${error.message})`);
  if (msgPattern) assert.match(error.message, msgPattern);
  return error;
}

const FAKE_OPENAI_STYLE_KEY = "sk-" + "ant-" + "api03-" + "A".repeat(24);
const FAKE_GITHUB_TOKEN = "ghp_" + "Z".repeat(24);
const UNSCRUBBED_QUOTED_PASSWORD = 'password="hunter2hunter2"';

// ---------------------------------------------------------------------------
// 1. Secret scrubbing / rejection & read-only global namespace protection
// ---------------------------------------------------------------------------

test("rememberFact scrubs embedded secrets, rejects unscrubbed credentials, and protects global_readonly", () => {
  const { store, engine, close } = makeEngine();
  try {
    // 1a. Scrubbed secret is accepted and never stored raw.
    const a = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "api_key",
      value: `密钥 ${FAKE_OPENAI_STYLE_KEY}`,
      factText: `用户配置了密钥 ${FAKE_OPENAI_STYLE_KEY}，仅用于测试`,
      sourceRef: "msg-1",
    });
    assert.equal(a.deduped, false);
    assert.ok(a.fact.fact_text.includes("[REDACTED_SECRET]"));
    assert.ok(!a.fact.fact_text.includes(FAKE_OPENAI_STYLE_KEY));
    assert.equal(looksLikeCredential(a.fact.fact_text), false);
    assert.equal(looksLikeCredential(a.fact.value), false);
    assert.ok(!a.fact.value.includes(FAKE_OPENAI_STYLE_KEY));

    // key=value style accepted after scrubSecrets redaction
    const b = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "config",
      value: "api_key=supersecretvalue123",
      factText: "配置项 api_key=supersecretvalue123 已记录",
      sourceRef: "msg-2",
    });
    assert.ok(b.fact.fact_text.includes("api_key=[REDACTED]"));
    assert.ok(!b.fact.fact_text.includes("supersecretvalue123"));
    assert.ok(!b.fact.value.includes("supersecretvalue123"));

    // 1b. Unscrubbed credential (quoted password that scrubSecrets cannot neutralize) is rejected outright.
    const beforeCount = count(store, "SELECT COUNT(*) FROM memory_facts");
    const err = expectCode(
      () =>
        engine.rememberFact({
          namespace: "bot:a",
          subject: "user",
          predicate: "login",
          value: "x",
          factText: `登录口令是 ${UNSCRUBBED_QUOTED_PASSWORD}`,
          sourceRef: "msg-3",
        }),
      MEMORY_ERROR_CODES.SECRET_REJECTED,
    );
    assert.equal(err.status, 422);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), beforeCount);

    // Short Bearer token (below scrubSecrets' 20-char threshold) is also rejected.
    expectCode(
      () =>
        engine.rememberFact({
          namespace: "bot:a",
          subject: "user",
          predicate: "auth",
          value: "x",
          factText: "Authorization: Bearer shorttoken123456",
        }),
      MEMORY_ERROR_CODES.SECRET_REJECTED,
    );
    // Unclosed private key header is rejected.
    expectCode(
      () =>
        engine.rememberFact({
          namespace: "bot:a",
          subject: "user",
          predicate: "key",
          value: "x",
          factText: "-----BEGIN RSA PRIVATE KEY----- (truncated leak)",
        }),
      MEMORY_ERROR_CODES.SECRET_REJECTED,
    );
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), beforeCount);

    // 1c. global_readonly namespace / visibility is never writable.
    expectCode(
      () =>
        engine.rememberFact({
          namespace: GLOBAL_READONLY_NAMESPACE,
          subject: "x",
          predicate: "y",
          value: "z",
          factText: "不应写入",
        }),
      MEMORY_ERROR_CODES.READONLY_NAMESPACE,
    );
    expectCode(
      () =>
        engine.rememberFact({
          namespace: "global_readonly:kb",
          subject: "x",
          predicate: "y",
          value: "z",
          factText: "不应写入",
        }),
      MEMORY_ERROR_CODES.READONLY_NAMESPACE,
    );
    expectCode(
      () =>
        engine.rememberFact({
          namespace: "bot:a",
          visibility: "global_readonly",
          subject: "x",
          predicate: "y",
          value: "z",
          factText: "不应写入",
        }),
      MEMORY_ERROR_CODES.READONLY_NAMESPACE,
    );
    expectCode(
      () =>
        engine.submitProposal({
          namespace: GLOBAL_READONLY_NAMESPACE,
          branchId: "w1",
          subject: "x",
          predicate: "y",
          value: "z",
          factText: "不应写入提案",
          sourceRef: "w1:1",
        }),
      MEMORY_ERROR_CODES.READONLY_NAMESPACE,
    );
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), beforeCount);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_proposals"), 0);

    // Invalid visibility rejected.
    expectCode(
      () =>
        engine.rememberFact({
          namespace: "bot:a",
          visibility: "secret",
          subject: "x",
          predicate: "y",
          value: "z",
          factText: "bad visibility",
        }),
      MEMORY_ERROR_CODES.INVALID_INPUT,
    );
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// 2. Duplicate facts merge evidence; memory_revision bumps per write
// ---------------------------------------------------------------------------

test("rememberFact dedupes identical active facts by appending evidence and only bumps memory_revision on real changes", () => {
  const { store, engine, close } = makeEngine();
  try {
    engine.recordTurnEnded("bot:a");
    engine.recordTurnEnded("bot:b");
    assert.equal(engine.getMemoryRevision("bot:a"), 0);
    assert.equal(engine.getMemoryRevision("bot:b"), 0);

    const first = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户偏好拿铁咖啡",
      sourceRef: "msg-1",
      botKey: "bot:a",
    });
    assert.equal(first.deduped, false);
    assert.equal(first.evidenceAppended, true);
    assert.equal(first.memoryRevision, 1);
    assert.equal(engine.getMemoryRevision("bot:a"), 1);
    // botKey-scoped bump leaves other bots untouched
    assert.equal(engine.getMemoryRevision("bot:b"), 0);

    // Identical triple (even with different factText wording) => dedupe + new evidence row
    const second = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户喜欢拿铁",
      sourceRef: "msg-2",
      botKey: "bot:a",
    });
    assert.equal(second.deduped, true);
    assert.equal(second.id, first.id);
    assert.equal(second.evidenceAppended, true);
    assert.equal(second.memoryRevision, 1); // pure dedupe: nothing to recompile
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts WHERE namespace = 'bot:a'"), 1);

    // Same source_ref again => ignored by INSERT OR IGNORE (no duplicate evidence)
    const third = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户喜欢拿铁（重复回放）",
      sourceRef: "msg-2",
      botKey: "bot:a",
    });
    assert.equal(third.deduped, true);
    assert.equal(third.evidenceAppended, false);

    const ev = engine.getEvidence(first.id);
    assert.equal(ev.length, 2);
    assert.deepEqual(ev.map((e) => e.source_ref).sort(), ["msg-1", "msg-2"]);
    assert.ok(ev.some((e) => e.quote === "用户喜欢拿铁"));

    // A genuinely new fact bumps only its own bot when botKey given
    const fourth = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "timezone",
      value: "Asia/Shanghai",
      factText: "用户位于上海时区",
      sourceRef: "msg-3",
      botKey: "bot:a",
    });
    assert.equal(fourth.deduped, false);
    assert.equal(fourth.memoryRevision, 2);
    assert.equal(engine.getMemoryRevision("bot:b"), 0);

    // Without botKey, every existing cursor is bumped (prompt recompiles next turn for all bots)
    const fifth = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "theme",
      value: "dark",
      factText: "用户偏好深色主题",
      sourceRef: "msg-4",
    });
    assert.equal(fifth.deduped, false);
    assert.equal(engine.getMemoryRevision("bot:a"), 3);
    assert.equal(engine.getMemoryRevision("bot:b"), 1);

    // Same triple in a DIFFERENT namespace is not deduped against bot:a
    const otherNs = engine.rememberFact({
      namespace: "bot:b",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户偏好拿铁咖啡",
      sourceRef: "msg-1",
    });
    assert.equal(otherNs.deduped, false);
    assert.notEqual(otherNs.id, first.id);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// 3. Bi-temporal soft invalidation + as-of history + query isolation/ranking
// ---------------------------------------------------------------------------

test("explicitSupersede soft-invalidates old facts (no physical delete) and queryFactsAsOf reconstructs history", () => {
  const clock = makeClock(T0);
  const { store, engine, close } = makeEngine(clock);
  try {
    const t0 = new Date(T0).toISOString();

    const v1 = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户偏好拿铁咖啡",
      sourceRef: "msg-1",
    });

    clock.advance(5 * DAY_MS);
    const t1 = new Date(clock()).toISOString();
    const v2 = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "americano",
      factText: "用户现在偏好美式咖啡",
      sourceRef: "msg-2",
      explicitSupersede: true,
    });
    assert.equal(v2.deduped, false);
    assert.deepEqual(v2.supersededIds, [v1.id]);

    // Old row is still present — soft invalidation only.
    const oldRow = engine.getFact(v1.id);
    assert.ok(oldRow, "superseded fact must not be physically deleted");
    assert.equal(oldRow.status, "superseded");
    assert.equal(oldRow.invalid_at, t1, "old.invalid_at === new.valid_at");
    assert.equal(oldRow.expired_at, t1, "old.expired_at === transaction time");
    assert.equal(oldRow.superseded_by, v2.id);
    assert.equal(oldRow.valid_at, t0);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts WHERE namespace = 'bot:a'"), 2);

    clock.advance(5 * DAY_MS);
    const t2 = new Date(clock()).toISOString();
    const v3 = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "mocha",
      factText: "用户改喝摩卡咖啡",
      sourceRef: "msg-3",
      explicitSupersede: true,
    });
    assert.deepEqual(v3.supersededIds, [v2.id]);

    // Active view: only v3.
    const active = engine.queryActiveFacts({ namespace: "bot:a" });
    assert.deepEqual(active.map((f) => f.id), [v3.id]);

    // As-of reconstruction.
    const atT0 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: t0 });
    assert.deepEqual(atT0.map((f) => f.id), [v1.id]);
    const beforeT1 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: new Date(T0 + 2 * DAY_MS).toISOString() });
    assert.deepEqual(beforeT1.map((f) => f.id), [v1.id]);
    const exactlyT1 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: t1 });
    assert.deepEqual(exactlyT1.map((f) => f.id), [v2.id], "at invalid_at boundary the old truth is no longer valid");
    const betweenT1T2 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: new Date(T0 + 7 * DAY_MS).toISOString() });
    assert.deepEqual(betweenT1T2.map((f) => f.id), [v2.id]);
    const exactlyT2 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: t2 });
    assert.deepEqual(exactlyT2.map((f) => f.id), [v3.id]);
    const afterT2 = engine.queryFactsAsOf({ namespace: "bot:a", atIso: new Date(clock() + 30 * DAY_MS).toISOString() });
    assert.deepEqual(afterT2.map((f) => f.id), [v3.id]);

    // Invalid atIso is rejected.
    expectCode(() => engine.queryFactsAsOf({ namespace: "bot:a", atIso: "not-a-date" }), MEMORY_ERROR_CODES.INVALID_INPUT);

    // Re-remembering the exact current triple supersedes nothing (dedupe path).
    const sameAgain = engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "drink",
      value: "mocha",
      factText: "用户改喝摩卡咖啡",
      sourceRef: "msg-4",
      explicitSupersede: true,
    });
    assert.equal(sameAgain.deduped, true);
    assert.equal(sameAgain.id, v3.id);
    assert.deepEqual(sameAgain.supersededIds, []);
  } finally {
    close();
  }
});

test("queryActiveFacts isolates private namespaces, optionally includes team namespace, and ranks by confidence*strength*recency with query weighting", () => {
  const clock = makeClock(T0);
  const { engine, close } = makeEngine(clock);
  try {
    // Private facts in bot:a
    engine.rememberFact({
      namespace: "bot:a",
      subject: "user",
      predicate: "preference",
      value: "手冲咖啡",
      factText: "用户偏好手冲咖啡",
      confidence: 0.95,
      sourceRef: "r-1",
    });
    clock.advance(10 * DAY_MS);
    engine.rememberFact({
      namespace: "bot:a",
      subject: "project",
      predicate: "database",
      value: "PostgreSQL",
      factText: "项目使用 PostgreSQL 数据库",
      confidence: 0.9,
      sourceRef: "r-2",
    });

    // Private fact in another bot
    engine.rememberFact({
      namespace: "bot:b",
      subject: "user",
      predicate: "secret",
      value: "private-of-b",
      factText: "这是 bot:b 的私有事实",
      confidence: 1.0,
      sourceRef: "r-3",
    });

    // Team facts in team:w9 (default visibility becomes team) and a different team
    engine.rememberFact({
      namespace: TEAM_NAMESPACE_DEFAULT,
      subject: "team",
      predicate: "ritual",
      value: "daily standup",
      factText: "团队每日十点站会",
      sourceRef: "r-4",
    });
    engine.rememberFact({
      namespace: "team:other",
      subject: "team",
      predicate: "ritual",
      value: "other",
      factText: "其它团队的内部约定",
      sourceRef: "r-5",
    });
    const teamRow = engine.queryActiveFacts({ namespace: TEAM_NAMESPACE_DEFAULT })[0];
    assert.equal(teamRow.visibility, MEMORY_VISIBILITY.TEAM);

    // No cross-namespace leakage.
    const aOnly = engine.queryActiveFacts({ namespace: "bot:a" });
    assert.equal(aOnly.length, 2);
    assert.ok(aOnly.every((f) => f.namespace === "bot:a"));
    assert.ok(!aOnly.some((f) => f.fact_text.includes("bot:b")));

    // includeTeamNamespace pulls only team:w9 team facts, never bot:b private facts or other teams.
    const withTeam = engine.queryActiveFacts({ namespace: "bot:a", includeTeamNamespace: TEAM_NAMESPACE_DEFAULT });
    assert.equal(withTeam.length, 3);
    assert.ok(withTeam.some((f) => f.fact_text === "团队每日十点站会"));
    assert.ok(!withTeam.some((f) => f.namespace === "bot:b"));
    assert.ok(!withTeam.some((f) => f.namespace === "team:other"));

    // Ranking without query: most recent / highest scored first.
    assert.equal(aOnly[0].fact_text, "项目使用 PostgreSQL 数据库");
    assert.ok(aOnly[0].score > aOnly[1].score);

    // Query keyword weighting lifts the older but matching fact to the top.
    const coffeeQuery = engine.queryActiveFacts({ namespace: "bot:a", query: "咖啡" });
    assert.equal(coffeeQuery[0].fact_text, "用户偏好手冲咖啡");
    assert.ok(coffeeQuery[0].score > coffeeQuery[1].score);

    const pgQuery = engine.queryActiveFacts({ namespace: "bot:a", query: "PostgreSQL" });
    assert.equal(pgQuery[0].fact_text, "项目使用 PostgreSQL 数据库");

    // Limit is honored.
    assert.equal(engine.queryActiveFacts({ namespace: "bot:a", limit: 1 }).length, 1);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// 4. Worker proposal isolation
// ---------------------------------------------------------------------------

test("submitProposal only writes memory_proposals; decideProposal accept/reject/promote mutates main memory atomically", () => {
  const { store, engine, close } = makeEngine();
  try {
    engine.recordTurnEnded("bot:a");
    const p1 = engine.submitProposal({
      namespace: "bot:a",
      branchId: "worker-1",
      subject: "user",
      predicate: "city",
      value: "上海",
      factText: "用户目前居住在上海",
      sourceRef: "worker-1:task-9",
      confidence: 0.7,
    });
    assert.equal(p1.status, "pending");
    assert.equal(p1.proposal.branch_id, "worker-1");
    assert.equal(p1.proposal.status, "pending");

    // Worker output must NOT contaminate main memory or bump memory_revision.
    assert.equal(engine.queryActiveFacts({ namespace: "bot:a" }).length, 0);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), 0);
    assert.equal(engine.getMemoryRevision("bot:a"), 0);
    assert.equal(engine.listPendingProposals("bot:a").length, 1);

    // Reject path
    const rejected = engine.decideProposal(p1.id, { accept: false, reason: "证据不足", reviewer: "human:alice" });
    assert.equal(rejected.status, "rejected");
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), 0);
    const r1 = rows(store, "SELECT * FROM memory_proposals WHERE id = ?", p1.id)[0];
    assert.equal(r1.status, "rejected");
    assert.equal(r1.decision_reason, "证据不足");
    assert.ok(r1.decided_at);
    assert.equal(engine.getMemoryRevision("bot:a"), 0);

    // Already decided => conflict; unknown => 404
    expectCode(() => engine.decideProposal(p1.id, { accept: true }), MEMORY_ERROR_CODES.PROPOSAL_ALREADY_DECIDED);
    expectCode(() => engine.decideProposal("prop_missing", { accept: true }), MEMORY_ERROR_CODES.PROPOSAL_NOT_FOUND);

    // Accept path
    const p2 = engine.submitProposal({
      namespace: "bot:a",
      branchId: "worker-1",
      subject: "user",
      predicate: "city",
      value: "上海",
      factText: "用户目前居住在上海",
      sourceRef: "worker-1:task-10",
      confidence: 0.8,
    });
    const accepted = engine.decideProposal(p2.id, { accept: true, reason: "多次确认", reviewer: "dream" });
    assert.equal(accepted.status, "accepted");
    assert.equal(accepted.namespace, "bot:a");
    assert.equal(accepted.promotedToTeam, false);
    const fact1 = engine.getFact(accepted.factId);
    assert.equal(fact1.namespace, "bot:a");
    assert.equal(fact1.visibility, "private");
    assert.equal(fact1.status, "active");
    assert.equal(fact1.source_type, "proposal_accept");
    assert.equal(fact1.source_ref, "worker-1:task-10");
    assert.equal(fact1.confidence, 0.8);
    assert.equal(engine.getMemoryRevision("bot:a"), 1);
    assert.equal(rows(store, "SELECT status FROM memory_proposals WHERE id = ?", p2.id)[0].status, "accepted");
    assert.equal(engine.queryActiveFacts({ namespace: "bot:a" }).length, 1);
    assert.equal(engine.getEvidence(fact1.id).length, 1);

    // Accepting a newer proposal for the same (subject, predicate) supersedes the previous fact.
    const p3 = engine.submitProposal({
      namespace: "bot:a",
      branchId: "worker-1",
      subject: "user",
      predicate: "city",
      value: "北京",
      factText: "用户已搬到北京居住",
      sourceRef: "worker-1:task-11",
      confidence: 0.9,
    });
    const accepted3 = engine.decideProposal(p3.id, { accept: true });
    assert.deepEqual(accepted3.supersededIds, [fact1.id]);
    assert.equal(engine.getFact(fact1.id).status, "superseded");
    assert.equal(engine.queryActiveFacts({ namespace: "bot:a" }).length, 1);
    assert.equal(engine.queryActiveFacts({ namespace: "bot:a" })[0].fact_text, "用户已搬到北京居住");

    // Promote-to-team path
    const p4 = engine.submitProposal({
      namespace: "bot:a",
      branchId: "worker-2",
      subject: "team",
      predicate: "deploy_window",
      value: "friday 22:00",
      factText: "团队每周五 22:00 发布",
      sourceRef: "worker-2:task-3",
    });
    const promoted = engine.decideProposal(p4.id, { accept: true, promoteToTeam: true });
    assert.equal(promoted.promotedToTeam, true);
    assert.equal(promoted.namespace, TEAM_NAMESPACE_DEFAULT);
    const teamFact = engine.getFact(promoted.factId);
    assert.equal(teamFact.namespace, TEAM_NAMESPACE_DEFAULT);
    assert.equal(teamFact.visibility, "team");
    // Not in private namespace listing unless team namespace included.
    const priv = engine.queryActiveFacts({ namespace: "bot:a" });
    assert.ok(!priv.some((f) => f.id === teamFact.id));
    const withTeam = engine.queryActiveFacts({ namespace: "bot:a", includeTeamNamespace: TEAM_NAMESPACE_DEFAULT });
    assert.ok(withTeam.some((f) => f.id === teamFact.id));
    assert.equal(engine.queryActiveFacts({ namespace: TEAM_NAMESPACE_DEFAULT }).length, 1);
    assert.equal(engine.getEvidence(teamFact.id)[0].source_ref, "worker-2:task-3");

    // Proposals scrub secrets and reject unscrubbed credentials
    const scrubbed = engine.submitProposal({
      namespace: "bot:a",
      branchId: "worker-3",
      subject: "worker",
      predicate: "token_note",
      value: "x",
      factText: `工作令牌是 ${FAKE_GITHUB_TOKEN}`,
      sourceRef: "worker-3:task-1",
    });
    assert.ok(scrubbed.proposal.fact_text.includes("[REDACTED_SECRET]"));
    assert.ok(!scrubbed.proposal.fact_text.includes(FAKE_GITHUB_TOKEN));
    const before = count(store, "SELECT COUNT(*) FROM memory_proposals");
    expectCode(
      () =>
        engine.submitProposal({
          namespace: "bot:a",
          branchId: "worker-3",
          subject: "worker",
          predicate: "password",
          value: "x",
          factText: `口令 ${UNSCRUBBED_QUOTED_PASSWORD}`,
          sourceRef: "worker-3:task-2",
        }),
      MEMORY_ERROR_CODES.SECRET_REJECTED,
    );
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_proposals"), before);

    // listProposals filters by status
    assert.equal(engine.listProposals({ namespace: "bot:a", status: "pending" }).length, 1);
    assert.equal(engine.listProposals({ namespace: "bot:a", status: "accepted" }).length, 3);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// 5. Dream state machine: triggers, single-flight, rollback, success audit
// ---------------------------------------------------------------------------

test("recordTurnEnded triggers Dream on 12 turns, compaction, or idle >= 15min with unconsolidated turns/proposals", async () => {
  const clock = makeClock(T0);
  const { engine, close } = makeEngine(clock);
  try {
    // turns threshold
    for (let i = 1; i <= DEFAULT_DREAM_TURNS - 1; i++) {
      const r = engine.recordTurnEnded("bot:turns", { lastMessageId: `m-${i}` });
      assert.equal(r.turnsSinceDream, i);
      assert.equal(r.shouldTriggerDream, false, `turn ${i} should not trigger yet`);
    }
    const twelfth = engine.recordTurnEnded("bot:turns", { lastMessageId: `m-${DEFAULT_DREAM_TURNS}` });
    assert.equal(twelfth.turnsSinceDream, DEFAULT_DREAM_TURNS);
    assert.equal(twelfth.shouldTriggerDream, true);
    assert.equal(twelfth.trigger, "turns");
    assert.ok(twelfth.reasons.includes("turns"));
    assert.equal(twelfth.lastMessageId, `m-${DEFAULT_DREAM_TURNS}`);

    // compaction flag
    const compacted = engine.recordTurnEnded("bot:compact", { lastMessageId: "m-1", compacted: true });
    assert.equal(compacted.shouldTriggerDream, true);
    assert.equal(compacted.trigger, "compaction");
    assert.deepEqual(compacted.reasons, ["compaction"]);

    // idle threshold (measured from previous activity)
    const first = engine.recordTurnEnded("bot:idle", { lastMessageId: "m-1" });
    assert.equal(first.shouldTriggerDream, false);
    clock.advance(DEFAULT_DREAM_IDLE_MS - 60 * 1000);
    const almost = engine.evaluateDreamTrigger("bot:idle");
    assert.equal(almost.shouldTriggerDream, false);
    clock.advance(2 * 60 * 1000); // total 16 min since last activity
    const idleEval = engine.evaluateDreamTrigger("bot:idle");
    assert.equal(idleEval.idleMs, DEFAULT_DREAM_IDLE_MS + 60 * 1000);
    assert.equal(idleEval.shouldTriggerDream, true);
    assert.equal(idleEval.trigger, "idle");
    assert.deepEqual(idleEval.reasons, ["idle"]);

    // idle after Dream with nothing new => no trigger; a pending proposal alone re-arms idle.
    const done = await engine.runDreamConsolidation({
      botKey: "bot:pending",
      namespace: "bot:pending",
      trigger: "compaction",
      consolidatorFn: () => ({}),
    });
    assert.equal(done.status, "completed");
    assert.equal(engine.getCursor("bot:pending").turns_since_dream, 0);
    clock.advance(DEFAULT_DREAM_IDLE_MS + 60 * 1000);
    const quiet = engine.evaluateDreamTrigger("bot:pending", { namespace: "bot:pending" });
    assert.equal(quiet.turnsSinceDream, 0);
    assert.equal(quiet.pendingProposals, 0);
    assert.equal(quiet.shouldTriggerDream, false);
    assert.equal(quiet.trigger, null);

    engine.submitProposal({
      namespace: "bot:pending",
      branchId: "worker-9",
      subject: "user",
      predicate: "pref",
      value: "v",
      factText: "等待审核的提案",
      sourceRef: "worker-9:1",
    });
    const armed = engine.evaluateDreamTrigger("bot:pending", { namespace: "bot:pending" });
    assert.equal(armed.pendingProposals, 1);
    assert.equal(armed.shouldTriggerDream, true);
    assert.equal(armed.trigger, "idle");
    assert.deepEqual(armed.reasons, ["idle"]);

    // invalid trigger / missing consolidatorFn
    await expectReject(
      () => engine.runDreamConsolidation({ botKey: "bot:x", namespace: "bot:x", trigger: "bogus", consolidatorFn: () => ({}) }),
      MEMORY_ERROR_CODES.DREAM_INVALID_TRIGGER,
    );
    await expectReject(
      () => engine.runDreamConsolidation({ botKey: "bot:x", namespace: "bot:x", trigger: "manual" }),
      MEMORY_ERROR_CODES.INVALID_INPUT,
    );
  } finally {
    close();
  }
});

test("runDreamConsolidation enforces per-bot single-flight and rolls back the whole batch on invalid output without losing cursor state", async () => {
  const clock = makeClock(T0);
  const { store, engine, close } = makeEngine(clock);
  try {
    // --- seed facts, proposal, cursor ---
    const latte = engine.rememberFact({
      namespace: "bot:d",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户偏好拿铁咖啡",
      sourceRef: "msg-1",
    });
    const mergeTarget = engine.rememberFact({
      namespace: "bot:d",
      subject: "project",
      predicate: "stack",
      value: "Node.js + PostgreSQL",
      factText: "项目技术栈为 Node.js 与 PostgreSQL",
      sourceRef: "src-target-1",
    });
    const mergeSource = engine.rememberFact({
      namespace: "bot:d",
      subject: "project",
      predicate: "stack_note",
      value: "PostgreSQL",
      factText: "项目使用 PostgreSQL 数据库",
      sourceRef: "src-ms-1",
    });
    engine.rememberFact({
      namespace: "bot:d",
      subject: "project",
      predicate: "stack_note",
      value: "PostgreSQL",
      factText: "项目数据库选用 PostgreSQL",
      sourceRef: "src-ms-2",
    });
    const pendingProp = engine.submitProposal({
      namespace: "bot:d",
      branchId: "worker-1",
      subject: "user",
      predicate: "food",
      value: "面食",
      factText: "用户可能喜欢吃面食",
      sourceRef: "worker-1:task-1",
      confidence: 0.6,
    });
    for (let i = 1; i <= 3; i++) engine.recordTurnEnded("bot:d", { lastMessageId: `m-${i}` });

    const baseFactsCount = count(store, "SELECT COUNT(*) FROM memory_facts");
    const revBefore = engine.getMemoryRevision("bot:d");
    const cursorBefore = engine.getCursor("bot:d");
    assert.equal(cursorBefore.turns_since_dream, 3);

    // helper to assert nothing moved
    const assertUntouched = () => {
      assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts"), baseFactsCount);
      assert.equal(engine.getFact(latte.id).status, "active");
      assert.equal(engine.getFact(latte.id).invalid_at, null);
      assert.equal(engine.getFact(mergeSource.id).status, "active");
      assert.equal(engine.getMemoryRevision("bot:d"), revBefore);
      const c = engine.getCursor("bot:d");
      assert.equal(c.turns_since_dream, 3);
      assert.equal(c.last_compacted_message_id, null);
      assert.equal(c.last_dream_at, null);
      assert.equal(rows(store, "SELECT status FROM memory_proposals WHERE id = ?", pendingProp.id)[0].status, "pending");
    };

    // --- Case A: supersedes references unknown old_id => whole batch rolls back ---
    const errA = await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: "bot:d",
          namespace: "bot:d",
          trigger: "turns",
          messages: [{ id: "m-4", content: "..." }],
          consolidatorFn: () => ({
            adds: [{ subject: "user", predicate: "timezone", value: "Asia/Shanghai", factText: "用户所在时区为 Asia/Shanghai" }],
            supersedes: [
              { old_id: "fact_does_not_exist", subject: "user", predicate: "drink", value: "americano", factText: "用户现在偏好美式咖啡" },
            ],
            team_promotions: [{ fact_id: mergeTarget.id }],
            rejected_proposals: [pendingProp.id],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
      /old_id/,
    );
    assert.equal(errA.status, 422);
    assertUntouched();
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_facts WHERE namespace = 'team:w9'"), 0);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_consolidation_runs WHERE status = 'completed'"), 0);
    assert.equal(count(store, "SELECT COUNT(*) FROM memory_consolidation_runs WHERE status = 'failed'"), 1);

    // --- Case B: structural garbage ---
    for (const bad of [null, "nope", 42, [], { adds: "not-an-array" }, { supersedes: [{ subject: "a" }] }]) {
      await expectReject(
        () =>
          engine.runDreamConsolidation({
            botKey: "bot:d",
            namespace: "bot:d",
            trigger: "manual",
            consolidatorFn: () => bad,
          }),
        bad === null || typeof bad !== "object" || Array.isArray(bad) || typeof bad === "string" || typeof bad === "number"
          ? MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT
          : MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
      );
    }
    assertUntouched();

    // --- Case C: merges referencing an unknown source / target self-merge ---
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: "bot:d",
          namespace: "bot:d",
          trigger: "manual",
          consolidatorFn: () => ({
            adds: [{ subject: "user", predicate: "timezone", value: "Asia/Shanghai", factText: "用户所在时区为 Asia/Shanghai" }],
            merges: [{ target_id: mergeTarget.id, source_ids: ["fact_missing"] }],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );
    assertUntouched();
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: "bot:d",
          namespace: "bot:d",
          trigger: "manual",
          consolidatorFn: () => ({ merges: [{ target_id: mergeTarget.id, source_ids: [mergeTarget.id] }] }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );
    assertUntouched();

    // --- Case D: unknown proposal / unscrubbed secret in adds ---
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: "bot:d",
          namespace: "bot:d",
          trigger: "manual",
          consolidatorFn: () => ({
            adds: [{ subject: "user", predicate: "timezone", value: "Asia/Shanghai", factText: "用户所在时区为 Asia/Shanghai" }],
            rejected_proposals: ["prop_unknown"],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );
    assertUntouched();
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: "bot:d",
          namespace: "bot:d",
          trigger: "manual",
          consolidatorFn: () => ({
            adds: [{ subject: "user", predicate: "login", value: "x", factText: `口令 ${UNSCRUBBED_QUOTED_PASSWORD}` }],
          }),
        }),
      MEMORY_ERROR_CODES.SECRET_REJECTED,
    );
    assertUntouched();

    // --- Case E: consolidatorFn throws (raw error propagates, nothing mutated) ---
    let rawErr = null;
    try {
      await engine.runDreamConsolidation({
        botKey: "bot:d",
        namespace: "bot:d",
        trigger: "manual",
        consolidatorFn: async () => {
          throw new Error("LLM timeout again");
        },
      });
    } catch (e) {
      rawErr = e;
    }
    assert.ok(rawErr && /LLM timeout again/.test(rawErr.message));
    assertUntouched();

    // --- Single-flight lock ---
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    let consolidatorCalls = 0;
    const firstRun = engine.runDreamConsolidation({
      botKey: "bot:sf",
      namespace: "bot:sf",
      trigger: "nightly",
      messages: [{ id: "m-sf-1", content: "hello" }],
      consolidatorFn: async () => {
        consolidatorCalls++;
        await gate;
        return { adds: [{ subject: "user", predicate: "theme", value: "dark", factText: "用户偏好深色主题" }] };
      },
    });
    const concurrent = await engine.runDreamConsolidation({
      botKey: "bot:sf",
      namespace: "bot:sf",
      trigger: "manual",
      consolidatorFn: () => {
        throw new Error("must not be invoked while in flight");
      },
    });
    assert.equal(concurrent.skipped, true);
    assert.equal(concurrent.reason, "in_flight");
    assert.equal(consolidatorCalls, 1);
    releaseGate();
    const firstResult = await firstRun;
    assert.equal(firstResult.skipped, false);
    assert.equal(firstResult.status, "completed");
    assert.equal(firstResult.factsAdded, 1);

    // Lock released after completion => subsequent run is accepted.
    const afterLock = await engine.runDreamConsolidation({
      botKey: "bot:sf",
      namespace: "bot:sf",
      trigger: "manual",
      consolidatorFn: () => ({}),
    });
    assert.equal(afterLock.skipped, false);
    assert.equal(afterLock.status, "completed");

    // --- Case F: valid consolidation applies everything atomically and audits ---
    clock.advance(60 * 1000);
    let capturedArgs = null;
    const messages = [
      { id: "m-1", role: "user", content: "我最近改喝美式咖啡了" },
      { id: "m-2", role: "assistant", content: "好的，已记下" },
      { id: "m-3", role: "user", content: "我在上海，平时用中文交流" },
    ];
    const prevRev2 = engine.getMemoryRevision("bot:d");
    const result = await engine.runDreamConsolidation({
      botKey: "bot:d",
      namespace: "bot:d",
      teamNamespace: TEAM_NAMESPACE_DEFAULT,
      trigger: "turns",
      messages,
      model: "stub-model",
      consolidatorFn: (args) => {
        capturedArgs = args;
        return {
          adds: [
            { subject: "user", predicate: "timezone", value: "Asia/Shanghai", factText: "用户所在时区为 Asia/Shanghai", confidence: 0.92 },
            // exact duplicate of mergeTarget: deduped, evidence appended, not counted as added
            { subject: "project", predicate: "stack", value: "Node.js + PostgreSQL", factText: "项目技术栈为 Node.js 与 PostgreSQL" },
          ],
          supersedes: [
            { old_id: latte.id, subject: "user", predicate: "drink", value: "americano", factText: "用户现在偏好美式咖啡", confidence: 0.9 },
          ],
          merges: [{ target_id: mergeTarget.id, source_ids: [mergeSource.id], confidence: 0.95 }],
          team_promotions: [
            { fact_id: mergeTarget.id },
            { subject: "team", predicate: "ritual", value: "daily standup 10:00", factText: "团队每日 10:00 站会" },
          ],
          rejected_proposals: [{ id: pendingProp.id, reason: "与既有事实重复" }],
        };
      },
    });

    // consolidatorFn received the expected context
    assert.ok(capturedArgs);
    assert.equal(capturedArgs.messages.length, 3);
    assert.ok(capturedArgs.activeFacts.some((f) => f.id === latte.id));
    assert.ok(capturedArgs.activeFacts.some((f) => f.id === mergeTarget.id));
    assert.equal(capturedArgs.pendingProposals.length, 1);
    assert.equal(capturedArgs.pendingProposals[0].id, pendingProp.id);

    assert.equal(result.skipped, false);
    assert.equal(result.status, "completed");
    assert.equal(result.trigger, "turns");
    assert.equal(result.cursorFrom, null);
    assert.equal(result.cursorTo, "m-3");
    assert.deepEqual(result.counts, { added: 2, superseded: 1, merged: 1, teamPromoted: 2, rejectedProposals: 1 });
    assert.equal(result.factsAdded, 2);
    assert.equal(result.factsSuperseded, 1);
    assert.equal(result.factsMerged, 1);
    assert.ok(result.tokensUsed > 0);
    assert.equal(result.memoryRevision, prevRev2 + 1);

    // Supersede applied softly
    const latteAfter = engine.getFact(latte.id);
    assert.equal(latteAfter.status, "superseded");
    assert.ok(latteAfter.invalid_at);
    assert.ok(latteAfter.expired_at);
    const americano = engine.queryActiveFacts({ namespace: "bot:d", query: "美式" }).find((f) => f.predicate === "drink");
    assert.ok(americano);
    assert.equal(americano.value, "americano");
    assert.equal(latteAfter.superseded_by, americano.id);
    assert.equal(latteAfter.invalid_at, americano.valid_at);

    // Add applied
    const tz = engine.queryActiveFacts({ namespace: "bot:d", query: "时区" }).find((f) => f.predicate === "timezone");
    assert.ok(tz);
    assert.equal(tz.value, "Asia/Shanghai");
    assert.equal(tz.source_type, "dream_add");
    assert.equal(engine.getEvidence(tz.id).length, 1);

    // Merge applied: source expired (not deleted), evidence folded into target, target confidence updated
    const srcAfter = engine.getFact(mergeSource.id);
    assert.equal(srcAfter.status, "expired");
    assert.equal(srcAfter.superseded_by, mergeTarget.id);
    assert.ok(srcAfter.invalid_at);
    const tgtAfter = engine.getFact(mergeTarget.id);
    assert.equal(tgtAfter.status, "active");
    assert.equal(tgtAfter.confidence, 0.95);
    const tgtEvidenceRefs = engine.getEvidence(mergeTarget.id).map((e) => e.source_ref).sort();
    assert.deepEqual(tgtEvidenceRefs, ["dream:add:".concat(result.startedAt, ":1"), "src-ms-1", "src-ms-2", "src-target-1"]);
    // Historical as-of still sees the source fact before it was merged.
    const asOfBeforeMerge = engine.queryFactsAsOf({ namespace: "bot:d", atIso: new Date(T0 + 30 * 1000).toISOString() });
    assert.ok(asOfBeforeMerge.some((f) => f.id === mergeSource.id));

    // Team promotions landed in team:w9 with visibility team
    const teamFacts = engine.queryActiveFacts({ namespace: TEAM_NAMESPACE_DEFAULT });
    assert.equal(teamFacts.length, 2);
    assert.ok(teamFacts.every((f) => f.visibility === "team"));
    assert.ok(teamFacts.some((f) => f.fact_text === "团队每日 10:00 站会"));
    assert.ok(teamFacts.some((f) => f.predicate === "stack" && f.fact_text === "项目技术栈为 Node.js 与 PostgreSQL"));

    // Proposal rejected by Dream
    const propAfter = rows(store, "SELECT * FROM memory_proposals WHERE id = ?", pendingProp.id)[0];
    assert.equal(propAfter.status, "rejected");
    assert.equal(propAfter.decision_reason, "与既有事实重复");
    assert.ok(propAfter.decided_at);

    // Audit row
    const runRow = rows(store, "SELECT * FROM memory_consolidation_runs WHERE id = ?", result.runId)[0];
    assert.ok(runRow);
    assert.equal(runRow.status, "completed");
    assert.equal(runRow.bot_key, "bot:d");
    assert.equal(runRow.trigger, "turns");
    assert.equal(runRow.model, "stub-model");
    assert.equal(runRow.cursor_from, null);
    assert.equal(runRow.cursor_to, "m-3");
    assert.equal(runRow.facts_added, 2);
    assert.equal(runRow.facts_superseded, 1);
    assert.equal(runRow.facts_merged, 1);
    assert.ok(runRow.tokens_used > 0);
    assert.ok(runRow.started_at);
    assert.ok(runRow.finished_at);
    assert.equal(runRow.error, null);
    assert.ok(JSON.parse(runRow.summary).counts.teamPromoted === 2);

    // Cursor advanced & reset
    const cursorAfter = engine.getCursor("bot:d");
    assert.equal(cursorAfter.turns_since_dream, 0);
    assert.equal(cursorAfter.last_compacted_message_id, "m-3");
    assert.equal(cursorAfter.last_dream_at, runRow.finished_at);
    assert.equal(cursorAfter.memory_revision, prevRev2 + 1);

    // Next turn starts counting from 1 again
    const nextTurn = engine.recordTurnEnded("bot:d", { lastMessageId: "m-4" });
    assert.equal(nextTurn.turnsSinceDream, 1);
    assert.equal(nextTurn.shouldTriggerDream, false);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// 6. MEMORY.md / TEAM.md managed block projection
// ---------------------------------------------------------------------------

test("renderManagedMarkdownFile atomically replaces only the managed block, preserves manual regions byte-for-byte, and enforces budget", () => {
  const clock = makeClock(T0);
  const { store, engine, close } = makeEngine(clock);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w9-memory-md-"));
  try {
    // seed bot:md facts (B highest score, then C, then A)
    engine.rememberFact({
      namespace: "bot:md",
      subject: "user",
      predicate: "drink",
      value: "latte",
      factText: "用户偏好拿铁咖啡",
      confidence: 0.6,
      sourceRef: "msg-A",
    });
    clock.advance(60 * 60 * 1000);
    engine.rememberFact({
      namespace: "bot:md",
      subject: "user",
      predicate: "city",
      value: "上海",
      factText: "用户目前居住在上海",
      confidence: 0.95,
      sourceRef: "msg-B",
    });
    clock.advance(60 * 60 * 1000);
    engine.rememberFact({
      namespace: "bot:md",
      subject: "project",
      predicate: "db",
      value: "SQLite",
      factText: "项目使用 SQLite 数据库",
      confidence: 0.7,
      sourceRef: "msg-C",
    });
    clock.advance(60 * 60 * 1000);

    // --- existing file with manual header + stale managed block + manual footer ---
    const memPath = path.join(tmpDir, "MEMORY.md");
    const manualHeader = "# 人工区（顶部）\n这是用户手写的规则，不许覆盖。\n<!-- 手写注释 -->\n";
    const manualFooter = "\n## 人工区（底部）\n底部手写内容也要保留。\n";
    const staleBlock = "<!-- W9:MEMORY:BEGIN namespace=bot:md revision=1 -->\nOLD STALE CONTENT\n<!-- W9:MEMORY:END -->";
    fs.writeFileSync(memPath, manualHeader + staleBlock + manualFooter, "utf8");

    const r1 = renderManagedMarkdownFile({
      filePath: memPath,
      namespace: "bot:md",
      revision: 2,
      maxLines: 9,
      maxItems: 2,
      store,
      now: clock,
    });
    assert.equal(r1.kind, "MEMORY");
    assert.equal(r1.changed, true);
    assert.equal(r1.factsIncluded, 2);
    assert.equal(r1.factsOmitted, 1);
    assert.ok(r1.blockLines <= 9);
    assert.ok(r1.blockLines === r1.block.split("\n").length);

    const onDisk1 = fs.readFileSync(memPath, "utf8");
    assert.equal(onDisk1, r1.content);
    // manual regions preserved byte-for-byte
    assert.ok(onDisk1.startsWith(manualHeader), "manual header must be preserved");
    assert.ok(onDisk1.endsWith(manualFooter), "manual footer must be preserved");
    assert.ok(!onDisk1.includes("OLD STALE CONTENT"));
    assert.equal(onDisk1.split("<!-- W9:MEMORY:BEGIN").length - 1, 1);
    assert.equal(onDisk1.split("<!-- W9:MEMORY:END -->").length - 1, 1);

    // block content: marker+revision, header, top-2 facts by score with source markers, overflow note
    const blockLines = r1.block.split("\n");
    assert.equal(blockLines[0], "<!-- W9:MEMORY:BEGIN namespace=bot:md revision=2 -->");
    assert.ok(blockLines[0].startsWith("<!-- W9:MEMORY:BEGIN"));
    assert.ok(!blockLines[0].startsWith("---"), "no YAML frontmatter allowed");
    assert.equal(blockLines[blockLines.length - 1], "<!-- W9:MEMORY:END -->");
    assert.ok(r1.block.includes("# MEMORY (bot:md) · rev 2"));
    assert.ok(r1.block.includes("用户目前居住在上海"), "highest score fact included");
    assert.ok(r1.block.includes("项目使用 SQLite 数据库"), "second highest score fact included");
    assert.ok(!r1.block.includes("用户偏好拿铁咖啡"), "lowest score fact omitted by maxItems");
    assert.ok(r1.block.includes("[remember_tool:msg-B]"), "source marker present");
    assert.ok(r1.block.includes("[remember_tool:msg-C]"));
    assert.ok(r1.block.includes("(+1 more facts omitted)"));
    assert.ok(r1.block.indexOf("用户目前居住在上海") < r1.block.indexOf("项目使用 SQLite 数据库"));
    // no leftover temp files
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((n) => n.includes(".tmp")),
      [],
    );

    // --- re-render with identical inputs => unchanged, no write ---
    const r2 = renderManagedMarkdownFile({
      filePath: memPath,
      namespace: "bot:md",
      revision: 2,
      maxLines: 9,
      maxItems: 2,
      store,
      now: clock,
    });
    assert.equal(r2.changed, false);
    assert.equal(r2.content, r1.content);

    // --- add a new high-confidence fact, re-render revision 3 => block replaced, manual areas intact ---
    engine.rememberFact({
      namespace: "bot:md",
      subject: "user",
      predicate: "theme",
      value: "dark",
      factText: "用户偏好深色主题界面",
      confidence: 0.99,
      sourceRef: "msg-D",
    });
    const r3 = renderManagedMarkdownFile({
      filePath: memPath,
      namespace: "bot:md",
      revision: 3,
      maxLines: 9,
      maxItems: 2,
      store,
      now: clock,
    });
    assert.equal(r3.changed, true);
    assert.ok(r3.content.startsWith(manualHeader));
    assert.ok(r3.content.endsWith(manualFooter));
    assert.ok(r3.content.includes("revision=3"));
    assert.ok(!r3.content.includes("revision=2"));
    assert.ok(r3.block.includes("用户偏好深色主题界面"));
    assert.ok(r3.block.includes("用户目前居住在上海"));
    assert.ok(!r3.block.includes("项目使用 SQLite 数据库"));
    assert.equal(r3.content.split("<!-- W9:MEMORY:BEGIN").length - 1, 1);

    // --- fresh file: starts directly with managed block, no frontmatter ---
    const freshPath = path.join(tmpDir, "nested", "fresh-MEMORY.md");
    const fresh = renderManagedMarkdownFile({
      filePath: freshPath,
      namespace: "bot:md",
      revision: 1,
      maxLines: 150,
      maxItems: 40,
      store,
      now: clock,
    });
    assert.equal(fresh.changed, true);
    assert.ok(fresh.content.startsWith("<!-- W9:MEMORY:BEGIN namespace=bot:md revision=1 -->\n"));
    assert.ok(!fresh.content.startsWith("---"));
    assert.ok(!/\n---\n/.test(fresh.content.slice(0, 120)));
    assert.equal(fresh.factsIncluded, 4);
    assert.equal(fresh.factsOmitted, 0);
    assert.ok(fs.existsSync(freshPath));
    assert.ok(fresh.content.trimEnd().endsWith("<!-- W9:MEMORY:END -->"));

    // --- engine-bound method (binds store + now) renders identically ---
    const boundPath = path.join(tmpDir, "bound-MEMORY.md");
    const boundRes = engine.renderManagedMarkdownFile({ filePath: boundPath, namespace: "bot:md", revision: 1, maxLines: 20, maxItems: 5 });
    assert.equal(boundRes.kind, "MEMORY");
    assert.equal(boundRes.factsIncluded, 4);
    assert.ok(boundRes.block.includes("用户偏好深色主题界面"));
    assert.equal(fs.readFileSync(boundPath, "utf8"), boundRes.content);

    // --- existing manual-only file (no managed block): manual bytes preserved as prefix ---
    const manualOnlyPath = path.join(tmpDir, "MANUAL_ONLY.md");
    const manualOnly = "纯人工内容\n第二行\n";
    fs.writeFileSync(manualOnlyPath, manualOnly, "utf8");
    const appended = renderManagedMarkdownFile({
      filePath: manualOnlyPath,
      namespace: "bot:md",
      revision: 1,
      maxLines: 20,
      maxItems: 5,
      store,
      now: clock,
    });
    assert.ok(appended.content.startsWith(manualOnly));
    assert.ok(appended.content.includes("<!-- W9:MEMORY:BEGIN namespace=bot:md revision=1 -->"));
    assert.ok(appended.content.endsWith("<!-- W9:MEMORY:END -->\n"));
    assert.equal(fs.readFileSync(manualOnlyPath, "utf8"), appended.content);

    // --- tiny maxLines: strictly bounded, markers always present ---
    const tinyPath = path.join(tmpDir, "tiny.md");
    const tiny = renderManagedMarkdownFile({
      filePath: tinyPath,
      namespace: "bot:md",
      revision: 7,
      maxLines: 4,
      maxItems: 40,
      store,
      now: clock,
    });
    assert.equal(tiny.blockLines, 4);
    assert.equal(tiny.content.split("\n").filter(Boolean).length, 4);
    assert.ok(tiny.block.startsWith("<!-- W9:MEMORY:BEGIN"));
    assert.ok(tiny.block.endsWith("<!-- W9:MEMORY:END -->"));
    assert.equal(tiny.factsIncluded, 1); // 4 lines - BEGIN/END(2) - header(1) => 1 fact slot
    const twoLine = renderManagedMarkdownFile({
      filePath: path.join(tmpDir, "two.md"),
      namespace: "bot:md",
      revision: 7,
      maxLines: 2,
      maxItems: 40,
      store,
    });
    assert.deepEqual(twoLine.block.split("\n"), [
      "<!-- W9:MEMORY:BEGIN namespace=bot:md revision=7 -->",
      "<!-- W9:MEMORY:END -->",
    ]);
    assert.throws(
      () => renderManagedMarkdownFile({ filePath: path.join(tmpDir, "bad.md"), namespace: "bot:md", maxLines: 1, facts: [], markerKind: "MEMORY" }),
      (e) => e instanceof W9Error && e.code === MEMORY_ERROR_CODES.INVALID_INPUT,
    );

    // --- TEAM.md from team:w9 namespace ---
    engine.rememberFact({
      namespace: TEAM_NAMESPACE_DEFAULT,
      subject: "team",
      predicate: "ritual",
      value: "standup",
      factText: "团队每日十点站会",
      sourceRef: "team-msg-1",
    });
    const teamPath = path.join(tmpDir, "TEAM.md");
    const team1 = renderManagedMarkdownFile({
      filePath: teamPath,
      namespace: TEAM_NAMESPACE_DEFAULT,
      revision: 5,
      maxLines: 20,
      maxItems: 10,
      store,
      now: clock,
    });
    assert.equal(team1.kind, "TEAM");
    assert.ok(team1.content.startsWith("<!-- W9:TEAM:BEGIN namespace=team:w9 revision=5 -->\n"));
    assert.ok(team1.content.includes("<!-- W9:TEAM:END -->"));
    assert.ok(team1.block.includes("# TEAM (team:w9) · rev 5"));
    assert.ok(team1.block.includes("团队每日十点站会"));
    assert.ok(team1.block.includes("[remember_tool:team-msg-1]"));
    assert.ok(!team1.block.includes("用户偏好深色主题界面"), "TEAM.md must not leak private facts");
    assert.ok(!team1.content.includes("W9:MEMORY:"));

    // manual append to TEAM.md then re-render => footer preserved
    const teamFooter = "\n## 手工维护的团队信息\n值班表见群公告。\n";
    fs.appendFileSync(teamPath, teamFooter, "utf8");
    const team2 = renderManagedMarkdownFile({
      filePath: teamPath,
      namespace: TEAM_NAMESPACE_DEFAULT,
      revision: 6,
      maxLines: 20,
      maxItems: 10,
      store,
      now: clock,
    });
    assert.equal(team2.changed, true);
    assert.ok(team2.content.endsWith(teamFooter));
    assert.ok(team2.content.includes("revision=6"));
    assert.equal(team2.content.split("<!-- W9:TEAM:BEGIN").length - 1, 1);

    // --- direct `facts` input + filtering of non-active rows ---
    const directPath = path.join(tmpDir, "direct.md");
    const direct = renderManagedMarkdownFile({
      filePath: directPath,
      namespace: "bot:manual",
      revision: 1,
      maxLines: 20,
      maxItems: 10,
      facts: [
        { id: "f1", status: "active", factText: "活跃事实一", sourceType: "manual", sourceRef: "note-1", confidence: 0.8, validAt: "2026-01-02T00:00:00.000Z" },
        { id: "f2", status: "superseded", factText: "已失效事实二", sourceType: "manual", sourceRef: "note-2", confidence: 0.9 },
        { id: "f3", status: "active", factText: "含多行\n文本的事实", sourceType: "manual", sourceRef: "note-3", confidence: 0.5 },
      ],
    });
    assert.equal(direct.factsIncluded, 2);
    assert.ok(direct.block.includes("活跃事实一"));
    assert.ok(direct.block.includes("含多行 文本的事实"));
    assert.ok(!direct.block.includes("已失效事实二"));
    assert.equal(direct.content.split("\n").filter((l) => l.startsWith("- ")).length, 2);

    // --- malformed existing block (BEGIN without END) => throws and leaves file untouched ---
    const malformedPath = path.join(tmpDir, "malformed.md");
    const malformed = "人工内容\n<!-- W9:MEMORY:BEGIN namespace=bot:md revision=1 -->\n未闭合\n";
    fs.writeFileSync(malformedPath, malformed, "utf8");
    expectCode(
      () => renderManagedMarkdownFile({ filePath: malformedPath, namespace: "bot:md", revision: 2, facts: [], store }),
      MEMORY_ERROR_CODES.MANAGED_BLOCK_MALFORMED,
    );
    assert.equal(fs.readFileSync(malformedPath, "utf8"), malformed);

    // pure helper sanity
    assert.equal(replaceManagedBlock("", "BLOCK", "MEMORY"), "BLOCK\n");
    assert.equal(replaceManagedBlock("intro\n", "BLOCK", "MEMORY"), "intro\n\nBLOCK\n");
    assert.equal(
      replaceManagedBlock("a\n<!-- W9:MEMORY:BEGIN x -->\nold\n<!-- W9:MEMORY:END -->\nz", "NEW", "MEMORY"),
      "a\nNEW\nz",
    );
  } finally {
    close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. CJK token-budget assembler: prefix order, lossless degradation, recall dedupe
// ---------------------------------------------------------------------------

function makeBudgetInputs() {
  const fixedBlocks = [
    { title: "系统规则", text: "你是 W9 值班助手，必须使用简体中文简洁回答。" },
    "始终遵守只读保护与凭据脱敏规则。",
  ];
  const coreMemoryMd = "# MEMORY (bot:a) · rev 1\n- 用户偏好手冲咖啡。\n- 项目使用 Node.js。";
  const teamFacts = [
    {
      id: "fact_team_1",
      subject: "team",
      predicate: "release",
      value: "friday",
      factText: "团队固定在每周五晚上十点进行生产环境发布，发布前必须完成全部回归测试与值班确认。",
      compactSummary: "团队每周五 22:00 发布，发布前须完成回归与值班确认。",
      sourceType: "remember_tool",
      sourceRef: "msg-t1",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "fact_team_2",
      subject: "team",
      predicate: "oncall",
      value: "rotation",
      factText: "值班轮换每周一上午更新一次，由当周负责人确认交接事项并同步到群公告。",
      compactSummary: "值班每周一更新并同步群公告。",
      sourceType: "remember_tool",
      sourceRef: "msg-t2",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
  ];
  const privateFacts = [
    {
      id: "fact_p1",
      subject: "user",
      predicate: "drink",
      value: "手冲咖啡",
      factText: "用户偏好手冲咖啡并且喜欢在早晨阅读技术文章，阅读时不喜欢被打扰。",
      compactSummary: "用户偏好手冲咖啡，早晨阅读时不喜打扰。",
      sourceType: "remember_tool",
      sourceRef: "msg-1",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "fact_p2",
      subject: "project",
      predicate: "stack",
      value: "Node.js + SQLite",
      factText: "项目后端采用 Node.js 内置模块与 SQLite 数据库实现零外部依赖，方便部署与审计。",
      compactSummary: "后端为零依赖 Node.js + SQLite。",
      sourceType: "remember_tool",
      sourceRef: "msg-2",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "fact_p3",
      subject: "schedule",
      predicate: "meeting",
      value: "10:00",
      factText: "团队每日站会定在上午十点整开始，预计持续十五分钟。",
      compactSummary: "每日站会 10:00。",
      sourceType: "remember_tool",
      sourceRef: "msg-3",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "fact_p4",
      subject: "preference",
      predicate: "language",
      value: "中文",
      factText: "所有对外回复与文档默认使用简体中文书写，避免中英混排造成理解障碍。",
      compactSummary: "默认简体中文。",
      sourceType: "remember_tool",
      sourceRef: "msg-4",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "fact_p5",
      subject: "user",
      predicate: "editor",
      value: "vim",
      factText: "用户习惯使用 vim 编辑代码并在终端中完成全部日常操作。",
      compactSummary: "用户习惯 vim 与终端。",
      sourceType: "remember_tool",
      sourceRef: "msg-5",
      updated_at: "2026-01-01T00:00:00.000Z",
    },
  ];
  const workerDigests = [
    {
      id: "worker_ui",
      title: "前端巡检",
      branchId: "worker-ui",
      full: "前端巡检 worker 已完成首页加载性能检查，首屏渲染时间下降到一点二秒，未发现阻塞问题。",
      compactSummary: "前端巡检完成，首屏 1.2s。",
    },
    {
      id: "worker_db",
      title: "数据迁移",
      branchId: "worker-db",
      full: "数据迁移 worker 已核对全部历史表结构与索引，确认无冲突并输出迁移脚本。",
      compactSummary: "数据迁移脚本已就绪。",
    },
  ];
  return { fixedBlocks, coreMemoryMd, teamFacts, privateFacts, workerDigests };
}

test("assembleBudgetedPromptContext keeps the static prefix order, accounts CJK tokens, and degrades losslessly (never cutting CJK sentences)", () => {
  const inputs = makeBudgetInputs();

  // Full-size reference (no store => no recall side effects)
  const full = assembleBudgetedPromptContext({
    botKey: "bot:a",
    sessionId: "sess-full",
    turnNo: 1,
    tokenBudget: 100000,
    ...inputs,
  });
  assert.equal(full.overBudget, false);
  assert.equal(full.usedTokens, estimateTokens(full.text));
  assert.ok(full.usedTokens <= 100000);
  assert.equal(full.skippedFactIds.length, 0);

  // Static prefix order is fixed: fixedBlocks -> coreMemoryMd -> teamFacts -> privateFacts -> workerDigests
  const orderMarkers = [
    inputs.fixedBlocks[0].text,
    inputs.coreMemoryMd.split("\n")[0],
    "## Team Memory",
    inputs.teamFacts[0].factText,
    "## Private Memory",
    inputs.privateFacts[0].factText,
    "## Worker Digests",
    inputs.workerDigests[0].full,
  ];
  let lastIdx = -1;
  for (const marker of orderMarkers) {
    const idx = full.text.indexOf(marker);
    assert.ok(idx > lastIdx, `expected "${marker}" to appear after previous section (idx=${idx}, last=${lastIdx})`);
    lastIdx = idx;
  }
  assert.ok(full.text.includes(inputs.fixedBlocks[1]));
  assert.deepEqual(full.injectedFactIds, ["fact_team_1", "fact_team_2", "fact_p1", "fact_p2", "fact_p3", "fact_p4", "fact_p5"]);
  for (const bucket of ["teamFacts", "privateFacts", "workerDigests"]) {
    assert.equal(full.degradations[bucket].drop, 0);
  }
  assert.equal(full.degradations.teamFacts.full, 2);
  assert.equal(full.degradations.privateFacts.full, 5);
  assert.equal(full.degradations.workerDigests.full, 2);

  // Base-only size (fixed + core only)
  const baseOnly = assembleBudgetedPromptContext({
    botKey: "bot:a",
    sessionId: "sess-base",
    turnNo: 1,
    tokenBudget: 100000,
    fixedBlocks: inputs.fixedBlocks,
    coreMemoryMd: inputs.coreMemoryMd,
  });
  assert.equal(baseOnly.usedTokens, estimateTokens(inputs.fixedBlocks.map((b) => (typeof b === "string" ? b : `### ${b.title}\n${b.text}`)).join("\n\n") + "\n\n" + inputs.coreMemoryMd));

  // Map each fixture id to its exact lossless variants for verification.
  const variantsById = new Map();
  for (const f of [...inputs.teamFacts, ...inputs.privateFacts]) {
    variantsById.set(f.id, {
      full: f.factText,
      compact: f.compactSummary,
      titleLine: `- ${f.subject}·${f.predicate} (ref:${f.id})`,
    });
  }
  for (const w of inputs.workerDigests) {
    variantsById.set(w.id, {
      full: w.full,
      compact: w.compactSummary,
      titleLine: `- [worker:${w.title}] (ref:${w.id})`,
    });
  }

  // Sweep budgets from generous to tight: every invariant holds at every step, and the full chain is exercised.
  const seenLevels = new Set();
  const dynamicSpan = full.usedTokens - baseOnly.usedTokens;
  assert.ok(dynamicSpan > 60, "test fixture must have enough dynamic content to exercise degradation");
  const fractions = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0.05];
  let prevUsed = Infinity;
  for (const frac of fractions) {
    const budget = baseOnly.usedTokens + Math.floor(dynamicSpan * frac);
    const res = assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: `sess-sweep-${frac}`,
      turnNo: 1,
      tokenBudget: budget,
      ...inputs,
    });
    assert.ok(res.usedTokens <= budget, `budget ${budget} exceeded: used ${res.usedTokens}`);
    assert.equal(res.usedTokens, estimateTokens(res.text));
    assert.equal(res.overBudget, false);
    assert.ok(res.remainingTokens >= 0);
    assert.ok(res.usedTokens <= prevUsed, "shrinking the budget must never increase usage");
    prevUsed = res.usedTokens;
    assert.ok(res.text.startsWith(`### ${inputs.fixedBlocks[0].title}\n${inputs.fixedBlocks[0].text}`), "fixed blocks must always be preserved first");
    assert.ok(res.text.includes(inputs.coreMemoryMd.split("\n")[0]), "coreMemoryMd must always be preserved");

    // Every item lands on exactly one lossless level: full / compact_summary / title_and_ref / drop.
    // The chosen level must match exactly what is rendered (whole-field rewrites only).
    for (const it of res.items) {
      assert.ok(DEGRADATION_LEVELS.includes(it.level));
      seenLevels.add(it.level);
      const variant = variantsById.get(it.id);
      assert.ok(variant, `unknown item id ${it.id}`);
      assert.ok(res.text.includes(`(ref:${it.id})`) === (it.level !== "drop"), `ref presence mismatch for ${it.id} at ${it.level}; ${JSON.stringify(res.items)}`);
      if (it.level === "full") {
        assert.ok(res.text.includes(variant.full), `full text missing for ${it.id}`);
      } else if (it.level === "compact_summary") {
        assert.ok(res.text.includes(variant.compact), `compact summary missing for ${it.id}`);
        assert.ok(!res.text.includes(variant.full), `full text must not appear at compact_summary for ${it.id}`);
      } else if (it.level === "title_and_ref") {
        assert.ok(res.text.includes(variant.titleLine), `title/ref line missing for ${it.id}`);
        assert.ok(!res.text.includes(variant.full), `full text must not appear at title_and_ref for ${it.id}`);
        assert.ok(!res.text.includes(variant.compact), `compact summary must not appear at title_and_ref for ${it.id}`);
      } else {
        assert.ok(!res.text.includes(variant.full), `dropped fact ${it.id} leaked full text`);
        assert.ok(!res.text.includes(variant.compact), `dropped fact ${it.id} leaked compact summary`);
        assert.ok(!res.text.includes(`(ref:${it.id})`), `dropped item ${it.id} leaked ref`);
      }
    }

    // No mid-sentence truncation of any CJK source string: any included substring of a fact text /
    // compact summary must be the complete string.
    const allowedSources = [
      ...inputs.teamFacts.flatMap((f) => [f.factText, f.compactSummary]),
      ...inputs.privateFacts.flatMap((f) => [f.factText, f.compactSummary]),
      ...inputs.workerDigests.flatMap((w) => [w.full, w.compactSummary]),
    ];
    const includedSources = allowedSources.filter((src) => res.text.includes(src));
    // The static prefix (fixed blocks + core MEMORY.md) is rendered verbatim as complete lines;
    // a prefix occurrence inside it is not a truncation of a dynamic fact.
    const staticPrefixText = [inputs.fixedBlocks[0].text, inputs.fixedBlocks[1], inputs.coreMemoryMd].join("\n");
    for (const src of allowedSources) {
      if (includedSources.includes(src)) continue;
      for (let len = src.length - 1; len >= 6; len--) {
        const prefix = src.slice(0, len);
        // A prefix that appears only inside another COMPLETE included source / static block is not a truncation.
        if (includedSources.some((inc) => inc.includes(prefix))) continue;
        if (staticPrefixText.includes(prefix)) continue;
        assert.ok(!res.text.includes(prefix), `truncated CJK sentence detected (len=${len}/${src.length}): "${prefix}"`);
      }
    }
  }
  assert.deepEqual([...seenLevels].sort(), [...DEGRADATION_LEVELS].sort(), "all four degradation levels must be exercised");

  // Fixed blocks + core memory alone exceeding budget: overBudget flagged, facts still dropped, nothing truncated.
  const tinyBudget = 20;
  const over = assembleBudgetedPromptContext({
    botKey: "bot:a",
    sessionId: "sess-over",
    turnNo: 1,
    tokenBudget: tinyBudget,
    ...inputs,
  });
  assert.equal(over.overBudget, true);
  assert.ok(over.usedTokens > tinyBudget);
  assert.equal(over.injectedFactIds.length, 0);
  assert.equal(over.degradations.teamFacts.drop, 2);
  assert.equal(over.degradations.privateFacts.drop, 5);
  assert.equal(over.degradations.workerDigests.drop, 2);
  assert.equal(over.sections.teamMemory, "");
  assert.equal(over.sections.privateMemory, "");
  assert.equal(over.sections.workerDigests, "");
  assert.ok(over.text.includes(inputs.fixedBlocks[0].text));
  assert.ok(over.text.includes(inputs.coreMemoryMd.split("\n")[0]));

  // Validation
  assert.throws(
    () => assembleBudgetedPromptContext({ botKey: "bot:a", sessionId: "s", turnNo: 1, tokenBudget: 0 }),
    (e) => e instanceof W9Error && e.code === MEMORY_ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => assembleBudgetedPromptContext({ botKey: "", sessionId: "s", turnNo: 1, tokenBudget: 100 }),
    (e) => e instanceof W9Error && e.code === MEMORY_ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => assembleBudgetedPromptContext({ botKey: "bot:a", sessionId: "s", turnNo: 1.5, tokenBudget: 100 }),
    (e) => e instanceof W9Error && e.code === MEMORY_ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => assembleBudgetedPromptContext({ botKey: "bot:a", sessionId: "s", turnNo: 1, tokenBudget: 100, privateFacts: "nope" }),
    (e) => e instanceof W9Error && e.code === MEMORY_ERROR_CODES.INVALID_INPUT,
  );
});

test("assembleBudgetedPromptContext skips recently injected unchanged facts via recall_log, re-injects updated ones after cooldown, and logs only injected facts", () => {
  const clock = makeClock(T0);
  const { store, engine, close } = makeEngine(clock);
  try {
    const inputs = makeBudgetInputs();

    // Turn 1: everything injected and logged
    const t1 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-1",
      turnNo: 1,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.deepEqual(t1.injectedFactIds, [
      "fact_team_1",
      "fact_team_2",
      "fact_p1",
      "fact_p2",
      "fact_p3",
      "fact_p4",
      "fact_p5",
    ]);
    assert.deepEqual(t1.skippedFactIds, []);
    const logTurn1 = rows(store, "SELECT * FROM recall_log WHERE bot_key = 'bot:a' AND session_id = 'sess-1' AND turn_no = 1 ORDER BY fact_id");
    assert.equal(logTurn1.length, 7);
    assert.ok(logTurn1.every((r) => r.injected_at === new Date(T0).toISOString()));
    // worker digests are not facts and never logged in recall_log
    assert.ok(!rows(store, "SELECT DISTINCT fact_id FROM recall_log").some((r) => r.fact_id.startsWith("worker_")));

    // Turn 2 (same session): all recently injected & unchanged => skipped, no re-logging
    const t2 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-1",
      turnNo: 2,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.deepEqual(t2.injectedFactIds, []);
    assert.deepEqual([...t2.skippedFactIds].sort(), [
      "fact_p1",
      "fact_p2",
      "fact_p3",
      "fact_p4",
      "fact_p5",
      "fact_team_1",
      "fact_team_2",
    ]);
    assert.ok(!t2.text.includes(inputs.teamFacts[0].factText));
    assert.ok(!t2.text.includes(inputs.privateFacts[0].factText));
    assert.equal(t2.sections.teamMemory, "");
    assert.equal(t2.sections.privateMemory, "");
    // static prefix and worker digests still assembled
    assert.ok(t2.text.includes(inputs.fixedBlocks[0].text));
    assert.ok(t2.text.includes(inputs.workerDigests[0].full));
    assert.equal(count(store, "SELECT COUNT(*) FROM recall_log WHERE bot_key = 'bot:a' AND session_id = 'sess-1' AND turn_no = 2"), 0);

    // A different session is not suppressed by sess-1 history.
    const otherSession = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-2",
      turnNo: 2,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.equal(otherSession.injectedFactIds.length, 7);
    assert.equal(otherSession.skippedFactIds.length, 0);
    assert.equal(count(store, "SELECT COUNT(*) FROM recall_log WHERE session_id = 'sess-2' AND turn_no = 2"), 7);

    // Turn 3: fact_p1 has been updated after its last injection => re-injected immediately even within cooldown.
    clock.advance(1000); // now T0 + 1000ms; injection timestamps from here on are T0+1000
    const updatedAt = new Date(T0 + 1000).toISOString();
    const updatedInputs = {
      ...inputs,
      privateFacts: inputs.privateFacts.map((f) => (f.id === "fact_p1" ? { ...f, updated_at: updatedAt, factText: "用户现在更偏好冷萃咖啡并且早晨阅读时保持安静。" } : f)),
    };
    const t3 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-1",
      turnNo: 3,
      tokenBudget: 100000,
      ...updatedInputs,
    });
    assert.deepEqual(t3.injectedFactIds, ["fact_p1"]);
    assert.equal(t3.skippedFactIds.length, 6);
    assert.ok(t3.text.includes("冷萃咖啡"));
    const logTurn3 = rows(store, "SELECT * FROM recall_log WHERE bot_key = 'bot:a' AND session_id = 'sess-1' AND turn_no = 3");
    assert.equal(logTurn3.length, 1);
    assert.equal(logTurn3[0].fact_id, "fact_p1");
    assert.equal(logTurn3[0].injected_at, updatedAt);

    // Turn 4: still within cooldown for p1 (injected turn 3 at T0+1000, updated_at T0+1000 <= injected_at) => skipped.
    const t4 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-1",
      turnNo: 4,
      tokenBudget: 100000,
      ...updatedInputs,
    });
    assert.deepEqual(t4.injectedFactIds, []);
    assert.equal(t4.skippedFactIds.length, 7);

    // Cooldown window boundary with a fresh session: injected at turn 1 with cooldown 3 =>
    // turns 2, 3 and 4 skip (turnNo - t <= 3); turn 5 is the first turn that re-injects (5 - 1 = 4 > 3).
    const cool1 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-cool",
      turnNo: 1,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.equal(cool1.injectedFactIds.length, 7);
    for (const turn of [2, 3, 4]) {
      const r = engine.assembleBudgetedPromptContext({
        botKey: "bot:a",
        sessionId: "sess-cool",
        turnNo: turn,
        tokenBudget: 100000,
        ...inputs,
      });
      assert.deepEqual(r.injectedFactIds, [], `turn ${turn} must stay within cooldown`);
      assert.equal(r.skippedFactIds.length, 7);
    }
    assert.equal(count(store, "SELECT COUNT(*) FROM recall_log WHERE session_id = 'sess-cool' AND turn_no IN (2,3,4)"), 0);

    clock.advance(5000);
    const cool5 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-cool",
      turnNo: 5,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.equal(cool5.injectedFactIds.length, 7);
    assert.deepEqual(cool5.skippedFactIds, []);
    assert.equal(count(store, "SELECT COUNT(*) FROM recall_log WHERE session_id = 'sess-cool' AND turn_no = 5"), 7);

    // recallCooldownTurns = 0 disables suppression entirely (turn 6 repeats turn 5 facts).
    const cool6 = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-cool",
      turnNo: 6,
      tokenBudget: 100000,
      recallCooldownTurns: 0,
      ...inputs,
    });
    assert.equal(cool6.injectedFactIds.length, 7);
    assert.deepEqual(cool6.skippedFactIds, []);

    // Tight budget: only facts actually injected (not dropped, not skipped) are logged.
    const tightBudget = 120;
    const tight = engine.assembleBudgetedPromptContext({
      botKey: "bot:a",
      sessionId: "sess-tight",
      turnNo: 1,
      tokenBudget: tightBudget,
      ...inputs,
    });
    assert.ok(tight.usedTokens <= tightBudget);
    assert.ok(tight.injectedFactIds.length > 0, "some facts should still fit");
    assert.ok(tight.injectedFactIds.length < 7, "tight budget must drop some facts");
    const droppedIds = tight.items.filter((it) => it.kind !== "workerDigest" && it.level === "drop").map((it) => it.id);
    assert.ok(droppedIds.length > 0);
    for (const id of droppedIds) assert.ok(!tight.injectedFactIds.includes(id));
    const tightLog = rows(store, "SELECT fact_id FROM recall_log WHERE session_id = 'sess-tight' AND turn_no = 1 ORDER BY fact_id").map((r) => r.fact_id);
    assert.deepEqual(tightLog, [...tight.injectedFactIds].sort());
    // Worker digest ids never appear in recall_log.
    assert.ok(!tightLog.some((id) => id.startsWith("worker_")));

    // Module-level function with explicit store works the same as the bound engine method.
    const modRes = assembleBudgetedPromptContext({
      store,
      now: clock,
      botKey: "bot:a",
      sessionId: "sess-module",
      turnNo: 1,
      tokenBudget: 100000,
      ...inputs,
    });
    assert.equal(modRes.injectedFactIds.length, 7);
    assert.equal(count(store, "SELECT COUNT(*) FROM recall_log WHERE session_id = 'sess-module' AND turn_no = 1"), 7);
  } finally {
    close();
  }
});

// ---------------------------------------------------------------------------
// Wave 2 / Slice M2 — Dream retracts & proposalDecisions
// ---------------------------------------------------------------------------
test("runDreamConsolidation applies retracts and proposalDecisions, records audit, and rolls back invalid decisions", async () => {
  const clock = makeClock(T0);
  const { store, engine, close } = makeEngine(clock);
  try {
    const ns = "bot:dream-m2";
    const oldFact = engine.rememberFact({ namespace: ns, subject: "user", predicate: "city", value: "Shanghai", factText: "用户住在上海", sourceRef: "msg-1" });
    const keepFact = engine.rememberFact({ namespace: ns, subject: "user", predicate: "drink", value: "tea", factText: "用户喜欢喝茶", sourceRef: "msg-2" });
    const acceptProp = engine.submitProposal({ namespace: ns, branchId: "w1", subject: "user", predicate: "editor", value: "vim", factText: "用户使用 vim 编辑器", sourceRef: "w1:t1", confidence: 0.7 });
    const rejectProp = engine.submitProposal({ namespace: ns, branchId: "w1", subject: "user", predicate: "pet", value: "dragon", factText: "用户养了一条龙", sourceRef: "w1:t2", confidence: 0.3 });
    const revBefore = engine.getMemoryRevision(ns);

    // Case A: retract + accept + reject in one consolidation (retracts passed via opts, decisions via output).
    const result = await engine.runDreamConsolidation({
      botKey: ns,
      namespace: ns,
      trigger: "manual",
      messages: [{ id: "m1", role: "user", content: "hi" }],
      retracts: [{ factId: oldFact.id, reason: "user moved away" }],
      consolidatorFn: async () => ({
        adds: [],
        proposalDecisions: [
          { proposalId: acceptProp.id, decision: "accept", reason: "confirmed by user" },
          { proposalId: rejectProp.id, decision: "reject", reason: "hallucinated" },
        ],
      }),
    });
    assert.equal(result.skipped, false);
    assert.equal(result.factsRetracted, 1);
    assert.deepEqual(result.retractedFactIds, [oldFact.id]);
    assert.equal(result.proposalsAccepted, 1);
    assert.equal(result.proposalsRejected, 1);
    assert.equal(result.counts.retracted, 1);
    assert.equal(result.counts.proposalsAccepted, 1);
    assert.equal(result.counts.proposalsRejected, 1);

    const retracted = engine.getFact(oldFact.id);
    assert.equal(retracted.status, "expired", "retract soft-invalidates (no physical delete)");
    assert.ok(retracted.invalid_at && retracted.expired_at);
    assert.equal(retracted.superseded_by, null);
    assert.equal(engine.getFact(keepFact.id).status, "active", "unrelated facts stay active");

    const acceptedRow = rows(store, "SELECT * FROM memory_proposals WHERE id = ?", acceptProp.id)[0];
    assert.equal(acceptedRow.status, "accepted");
    assert.equal(acceptedRow.decision_reason, "confirmed by user");
    assert.ok(acceptedRow.decided_at);
    const rejectedRow = rows(store, "SELECT * FROM memory_proposals WHERE id = ?", rejectProp.id)[0];
    assert.equal(rejectedRow.status, "rejected");
    assert.equal(rejectedRow.decision_reason, "hallucinated");
    const activeAfter = engine.queryActiveFacts({ namespace: ns, query: "", limit: 50 });
    assert.ok(activeAfter.some((f) => f.predicate === "editor" && f.value === "vim"), "accepted proposal lands as a fact");
    assert.ok(!activeAfter.some((f) => f.predicate === "city"), "retracted fact is no longer active");
    assert.ok(engine.getMemoryRevision(ns) > revBefore, "real changes bump memory revision");

    // Audit record lives in memory_consolidation_runs.summary.
    const runRow = rows(store, "SELECT * FROM memory_consolidation_runs WHERE id = ?", result.runId)[0];
    const summary = JSON.parse(runRow.summary);
    assert.equal(summary.ops.retracts, 1);
    assert.equal(summary.ops.proposal_decisions, 2);
    assert.deepEqual(summary.retracts, [{ factId: oldFact.id, reason: "user moved away", applied: true }]);
    assert.equal(summary.proposalDecisions.length, 2);
    assert.equal(summary.proposalDecisions[0].decision, "accept");
    assert.equal(summary.proposalDecisions[1].decision, "reject");

    // Case B: retracting a non-active / unknown fact rolls the whole batch back.
    const batchProp = engine.submitProposal({ namespace: ns, branchId: "w1", subject: "user", predicate: "lang", value: "rust", factText: "用户使用 rust", sourceRef: "w1:t3" });
    const revBeforeBad = engine.getMemoryRevision(ns);
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: ns,
          namespace: ns,
          trigger: "manual",
          messages: [],
          consolidatorFn: async () => ({
            adds: [{ subject: "user", predicate: "noise", value: "should-rollback", factText: "should rollback" }],
            retracts: [{ factId: oldFact.id, reason: "already retracted" }],
            proposalDecisions: [{ proposalId: batchProp.id, decision: "accept" }],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );
    assert.equal(engine.getMemoryRevision(ns), revBeforeBad, "failed batch must not bump revision");
    assert.equal(rows(store, "SELECT status FROM memory_proposals WHERE id = ?", batchProp.id)[0].status, "pending");
    assert.ok(
      !engine.queryActiveFacts({ namespace: ns, query: "", limit: 50 }).some((f) => f.value === "should-rollback"),
      "adds rolled back with the batch",
    );

    // Case C: invalid proposal decision (non-pending proposal) rejects the batch.
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: ns,
          namespace: ns,
          trigger: "manual",
          messages: [],
          consolidatorFn: async () => ({
            proposalDecisions: [{ proposalId: acceptProp.id, decision: "reject" }],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );
    // Case D: unknown decision value is rejected during shape validation.
    await expectReject(
      () =>
        engine.runDreamConsolidation({
          botKey: ns,
          namespace: ns,
          trigger: "manual",
          messages: [],
          consolidatorFn: async () => ({
            proposalDecisions: [{ proposalId: batchProp.id, decision: "maybe" }],
          }),
        }),
      MEMORY_ERROR_CODES.DREAM_INVALID_OUTPUT,
    );

    // Case E: legacy output (adds/supersedes only) keeps the exact legacy counts shape.
    const legacy = await engine.runDreamConsolidation({
      botKey: ns,
      namespace: ns,
      trigger: "manual",
      messages: [],
      consolidatorFn: async () => ({
        adds: [{ subject: "user", predicate: "legacy", value: "yes", factText: "旧格式仍可用" }],
      }),
    });
    assert.deepEqual(Object.keys(legacy.counts).sort(), ["added", "merged", "rejectedProposals", "superseded", "teamPromoted"]);
    assert.equal(legacy.counts.added, 1);
  } finally {
    close();
  }
});

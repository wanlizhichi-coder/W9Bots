import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_RECENT_BUDGET_CHARS,
  DEFAULT_OLDER_BUDGET_CHARS,
  DEFAULT_MAX_SINGLE_MESSAGE_CHARS,
  MAX_WORKER_DIGESTS,
  MAX_WORKER_DIGEST_ENTRY_CHARS,
  MAX_WORKER_DIGEST_TOTAL_CHARS,
  safeSliceUtf16,
  historyExcerpt,
  headTailExcerpt,
  extractPinnedState,
  formatPinnedState,
  extractPinnedConversationState,
  appendWorkerDigest,
  formatWorkerDigestsForPrompt,
  buildBudgetedChatWindow,
  searchBotHistory,
} from "./contextHandoff.mjs";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function localTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

const EMOJI = "😀";
const RARE_CJK = "\u{20000}"; // CJK Unified Ideographs Extension B (surrogate pair)

// ---------------------------------------------------------------------------
// 1. Constants
// ---------------------------------------------------------------------------

test("frozen constants have the documented values", () => {
  assert.equal(DEFAULT_RECENT_BUDGET_CHARS, 22000);
  assert.equal(DEFAULT_OLDER_BUDGET_CHARS, 4000);
  assert.equal(DEFAULT_MAX_SINGLE_MESSAGE_CHARS, 6000);
  assert.equal(MAX_WORKER_DIGESTS, 12);
  assert.equal(MAX_WORKER_DIGEST_ENTRY_CHARS, 600);
  assert.equal(MAX_WORKER_DIGEST_TOTAL_CHARS, 4500);
});

// ---------------------------------------------------------------------------
// 2. safeSliceUtf16
// ---------------------------------------------------------------------------

test("safeSliceUtf16 slices plain ASCII and clamps out-of-range bounds", () => {
  assert.equal(safeSliceUtf16("abcdef", 1, 4), "bcd");
  assert.equal(safeSliceUtf16("abcdef", 0, 6), "abcdef");
  assert.equal(safeSliceUtf16("abcdef", -10, 2), "ab");
  assert.equal(safeSliceUtf16("abcdef", 3, 999), "def");
  assert.equal(safeSliceUtf16("abcdef", 4, 2), "");
  assert.equal(safeSliceUtf16("abcdef", 3, 3), "");
  assert.equal(safeSliceUtf16("", 0, 10), "");
  assert.equal(safeSliceUtf16(null, 0, 5), "");
  // default arguments: start=0, end=length
  assert.equal(safeSliceUtf16("abcdef"), "abcdef");
  assert.equal(safeSliceUtf16("abcdef", 2), "cdef");
});

test("safeSliceUtf16 excludes a dangling high surrogate at the end boundary", () => {
  // "a😀b": a=0, high=1, low=2, b=3
  assert.equal(safeSliceUtf16("a😀b", 0, 2), "a");
  assert.equal(safeSliceUtf16("a😀b", 0, 3), "a😀");
  assert.equal(safeSliceUtf16("a😀b", 0, 4), "a😀b");
  // "😀" alone: end=1 would leave the high surrogate dangling
  assert.equal(safeSliceUtf16("😀", 0, 1), "");
  assert.equal(safeSliceUtf16("😀", 0, 2), "😀");
});

test("safeSliceUtf16 adjusts a start landing on a low surrogate to keep the full pair", () => {
  // "a😀b": start=2 lands on the low surrogate preceded by the high surrogate
  assert.equal(safeSliceUtf16("a😀b", 2, 3), "😀");
  assert.equal(safeSliceUtf16("a😀b", 2, 4), "😀b");
  assert.equal(safeSliceUtf16("😀x", 1, 3), "😀x");
  // start pulled back, end then pulled back too -> empty rather than a dangling surrogate
  assert.equal(safeSliceUtf16("😀", 1, 2), "😀");
  assert.equal(safeSliceUtf16("a😀", 2, 2), "");
  // start on a low surrogate but end lands immediately after it (cut inside pair)
  assert.equal(safeSliceUtf16("a😀b", 2, 2), "");
});

test("safeSliceUtf16 never produces lone surrogates for any boundary of surrogate-heavy text", () => {
  const samples = [
    `${EMOJI}${EMOJI}${EMOJI}`,
    `x${EMOJI}y${RARE_CJK}z`,
    `${RARE_CJK}${RARE_CJK}`,
    `中${EMOJI}文${RARE_CJK}字`,
  ];
  for (const sample of samples) {
    for (let start = 0; start <= sample.length + 1; start++) {
      for (let end = start; end <= sample.length + 1; end++) {
        const out = safeSliceUtf16(sample, start, end);
        assert.equal(hasLoneSurrogate(out), false, `lone surrogate for ${start}..${end} in ${sample}`);
        assert.ok(out.length <= Math.max(0, Math.min(end, sample.length) - Math.max(start, 0)) + 1);
      }
    }
  }
  // Rare CJK Extension B character survives intact when the slice lands mid-pair
  // "a𠀀b": a=0, high=1, low=2, b=3 -> start=2 is pulled back to 1 (full pair)
  assert.equal(safeSliceUtf16(`a${RARE_CJK}b`, 2, 3), RARE_CJK);
  assert.equal(safeSliceUtf16(`a${RARE_CJK}b`, 2, 4), `${RARE_CJK}b`);
  assert.equal(safeSliceUtf16(`a${RARE_CJK}b`, 0, 2), "a");
  assert.equal(safeSliceUtf16(`a${RARE_CJK}b`, 0, 3), `a${RARE_CJK}`);
});

// ---------------------------------------------------------------------------
// 3. historyExcerpt
// ---------------------------------------------------------------------------

test("historyExcerpt returns short text unchanged", () => {
  assert.equal(historyExcerpt("", 100), "");
  assert.equal(historyExcerpt(null, 100), "");
  assert.equal(historyExcerpt(undefined, 100), "");
  const short = "短文本";
  assert.equal(historyExcerpt(short, 100), short);
  assert.equal(historyExcerpt(short, 100, "msg_1"), short);
  // Exactly at the limit is unchanged too
  const exact = "a".repeat(120);
  assert.equal(historyExcerpt(exact, 120), exact);
  assert.equal(historyExcerpt(exact, 120, "msg_1"), exact);
});

test("historyExcerpt with limit < 48 returns a safe head slice plus ellipsis", () => {
  const text = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const out = historyExcerpt(text, 20);
  assert.equal(out, "0123456789abcdefghi…");
  assert.ok(out.length <= 20);
  assert.ok(out.endsWith("…"));

  // msgId hint is not used in the short-limit branch
  assert.equal(historyExcerpt(text, 20, "msg_ignored"), "0123456789abcdefghi…");

  // Emoji-heavy text: never split a surrogate pair
  const emojiText = EMOJI.repeat(40);
  for (const limit of [2, 3, 10, 11, 47]) {
    const r = historyExcerpt(emojiText, limit);
    assert.ok(r.length <= limit, `length ${r.length} > ${limit}`);
    assert.equal(hasLoneSurrogate(r), false);
    assert.ok(r.endsWith("…"));
  }

  // limit 1 -> minimal marker
  assert.equal(historyExcerpt("abcdef", 1), "…");
  // limit 0 / negative -> empty
  assert.equal(historyExcerpt("abcdef", 0), "");
  assert.equal(historyExcerpt("abcdef", -5), "");
});

test("historyExcerpt preserves ~62% head and ~38% tail around the plain omission marker", () => {
  const headText = "HEAD-".repeat(200);
  const tailText = "TAIL-".repeat(200);
  const middle = "MIDDLE-".repeat(500);
  const text = headText + middle + tailText;
  const limit = 400;
  const out = historyExcerpt(text, limit);
  const marker = "\n[... 已省略中间内容 ...]\n";

  assert.ok(out.length <= limit, `excerpt ${out.length} exceeds ${limit}`);
  assert.equal(hasLoneSurrogate(out), false);
  assert.ok(out.includes(marker));
  assert.ok(out.startsWith("HEAD-"));
  assert.ok(out.endsWith("TAIL-"));

  const [head, tail] = out.split(marker);
  const remaining = limit - marker.length;
  const expectedHead = Math.floor(remaining * 0.62);
  assert.equal(head.length, expectedHead);
  assert.equal(tail.length, remaining - expectedHead);
  assert.ok(head.length > tail.length, "head should receive the larger share");
  // No middle content leaked
  assert.equal(head.includes("MIDDLE"), false);
  assert.equal(tail.includes("MIDDLE"), false);
});

test("historyExcerpt with msgId embeds a search_history hint that names the message id", () => {
  const text = "甲".repeat(1000);
  const out = historyExcerpt(text, 300, "msg_abc123");
  const marker = '\n[... 已省略中间内容，可用 search_history 按消息 ID "msg_abc123" 检索全文 ...]\n';
  assert.ok(out.includes(marker));
  assert.ok(out.includes('search_history'));
  assert.ok(out.includes('"msg_abc123"'));
  assert.ok(out.length <= 300);
  assert.ok(out.startsWith("甲"));
  assert.ok(out.endsWith("甲"));

  // Empty / whitespace msgId falls back to the plain marker
  const plain = historyExcerpt(text, 300, "   ");
  assert.ok(plain.includes("\n[... 已省略中间内容 ...]\n"));
  assert.equal(plain.includes("search_history"), false);
});

test("historyExcerpt guarantees length <= limit and surrogate safety across widths", () => {
  const texts = [
    EMOJI.repeat(400),
    `中文${EMOJI}混排${RARE_CJK}`.repeat(150),
    `a${EMOJI}`.repeat(600) + RARE_CJK.repeat(30),
  ];
  for (const text of texts) {
    for (let limit = 48; limit <= 320; limit += 7) {
      for (const msgId of ["", "msg_1", "m".repeat(40), "消息-😀-id"]) {
        const out = historyExcerpt(text, limit, msgId);
        assert.ok(out.length <= limit, `limit ${limit}: got ${out.length}`);
        assert.equal(hasLoneSurrogate(out), false, `lone surrogate at limit ${limit}`);
      }
    }
  }
});

test("historyExcerpt handles emoji head/tail boundaries without dangling surrogates", () => {
  // All-emoji text: head and tail must each be whole emoji, never half a pair
  const text = EMOJI.repeat(300);
  for (const limit of [120, 121, 122, 123, 200, 251]) {
    const out = historyExcerpt(text, limit, "m1");
    assert.ok(out.length <= limit);
    assert.equal(hasLoneSurrogate(out), false);
    const [head, tail] = out.split('\n[... 已省略中间内容，可用 search_history 按消息 ID "m1" 检索全文 ...]\n');
    assert.ok(head.length > 0 && head.length % 2 === 0, `head length ${head.length} must be even`);
    assert.ok(tail.length > 0 && tail.length % 2 === 0, `tail length ${tail.length} must be even`);
    assert.equal(head, EMOJI.repeat(head.length / 2));
    assert.equal(tail, EMOJI.repeat(tail.length / 2));
  }
});

test("historyExcerpt degrades gracefully when the msgId marker alone exceeds a tiny limit", () => {
  const text = "很长的一段内容".repeat(100);
  const hugeId = "x".repeat(300);
  const out = historyExcerpt(text, 48, hugeId);
  assert.ok(out.length <= 48);
  assert.equal(hasLoneSurrogate(out), false);
  assert.ok(out.endsWith("…"));
  // exact marker-length edge: just enough room for marker + 1 char on each side
  const marker = '\n[... 已省略中间内容，可用 search_history 按消息 ID "id" 检索全文 ...]\n';
  const tight = historyExcerpt("A".repeat(10) + "B".repeat(400), marker.length + 2, "id");
  assert.ok(tight.length <= marker.length + 2);
  assert.ok(tight.includes(marker));
});

// ---------------------------------------------------------------------------
// 4. appendWorkerDigest & formatWorkerDigestsForPrompt
// ---------------------------------------------------------------------------

test("appendWorkerDigest is pure and does not mutate its inputs", () => {
  const existing = [
    deepFreeze({
      reportId: "r1",
      workerTitle: "任务一",
      eventKind: "completed",
      summary: "摘要一",
      threadId: "t1",
    }),
  ];
  const snapshot = JSON.parse(JSON.stringify(existing));
  const entry = deepFreeze({
    reportId: "r2",
    workerTitle: "任务二",
    eventKind: "failed",
    summary: "摘要二",
    threadId: "t2",
  });

  const next = appendWorkerDigest(existing, entry);
  assert.notEqual(next, existing);
  assert.equal(next.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(existing)), snapshot);
  assert.equal(existing.length, 1);
  // Returned entries are fresh objects
  assert.notEqual(next[0], existing[0]);
  // Newest entry is appended at the end
  assert.equal(next[1].reportId, "r2");
  assert.equal(next[1].workerTitle, "任务二");
  assert.equal(next[1].eventKind, "failed");
  assert.equal(next[1].summary, "摘要二");
  assert.equal(next[1].threadId, "t2");
  assert.equal(next[1].environmentId, "");
  assert.equal(next[1].createdAt, "");

  // Handles non-array existing input
  const fromNull = appendWorkerDigest(null, { workerTitle: "T", eventKind: "completed", summary: "S" });
  assert.equal(fromNull.length, 1);
  // Invalid incoming entry returns only a normalized copy of existing
  const unchanged = appendWorkerDigest(existing, null);
  assert.equal(unchanged.length, 1);
  assert.equal(unchanged[0].reportId, "r1");
  assert.notEqual(unchanged, existing);
});

test("appendWorkerDigest normalizes summary (single line, trimmed, capped at 600 chars)", () => {
  const longSummary = `  第一行\n\n  第二行   ${"内容".repeat(400)}  `;
  const [digest] = appendWorkerDigest([], {
    workerTitle: "  修复   登录  ",
    eventKind: " completed ",
    summary: longSummary,
  });
  assert.equal(digest.workerTitle, "修复 登录");
  assert.equal(digest.eventKind, "completed");
  // The normalized head is a single collapsed line (the omission marker itself keeps its newlines)
  assert.ok(digest.summary.startsWith("第一行 第二行 内容"));
  assert.equal(digest.summary.includes("\r"), false);
  assert.equal(digest.summary.includes("第一行\n"), false);
  assert.ok(digest.summary.length <= MAX_WORKER_DIGEST_ENTRY_CHARS);
  assert.match(digest.summary, /…\[省略 \d+ 字符\]…/);
  assert.equal(digest.summary.includes('按消息 ID "修复" 检索全文'), false); // no stray msgId hint

  const short = appendWorkerDigest([], { workerTitle: "T", eventKind: "completed", summary: "  简短摘要  " });
  assert.equal(short[0].summary, "简短摘要");
  assert.equal(short[0].summary.includes("\n"), false);

  // Long multi-line summary formatted for the prompt collapses onto one bullet line
  const rendered = formatWorkerDigestsForPrompt([digest]);
  assert.equal(rendered.split("\n").length, 1);
  assert.ok(rendered.startsWith("- ["));
  assert.ok(rendered.includes("修复 登录：第一行 第二行 内容"));
  assert.match(rendered, /…\[省略 \d+ 字符\]…/, "flattened head/tail omission marker stays on the bullet line");
  // The tail of the summary survives (head + tail truncation, not a head-only cut).
  assert.ok(rendered.endsWith("内容"), "summary tail must survive on the bullet line");

  // Entries with neither title nor summary are rejected
  const rejected = appendWorkerDigest([], { reportId: "r9", eventKind: "completed", summary: "   " });
  assert.deepEqual(rejected, []);
});

test("appendWorkerDigest deduplicates by reportId, replacing the previous entry", () => {
  let list = [];
  list = appendWorkerDigest(list, { reportId: "r1", workerTitle: "A", eventKind: "completed", summary: "第一次" });
  list = appendWorkerDigest(list, { reportId: "r2", workerTitle: "B", eventKind: "completed", summary: "第二任务" });
  list = appendWorkerDigest(list, { reportId: "r1", workerTitle: "A", eventKind: "failed", summary: "更新后的摘要" });

  assert.equal(list.length, 2);
  assert.deepEqual(list.map((d) => d.reportId), ["r2", "r1"]);
  assert.equal(list[1].eventKind, "failed");
  assert.equal(list[1].summary, "更新后的摘要");

  // Entries without reportId are never merged with each other
  let anon = [];
  anon = appendWorkerDigest(anon, { workerTitle: "匿名", eventKind: "completed", summary: "一" });
  anon = appendWorkerDigest(anon, { workerTitle: "匿名", eventKind: "completed", summary: "二" });
  assert.equal(anon.length, 2);
});

test("appendWorkerDigest keeps only the newest MAX_WORKER_DIGESTS entries", () => {
  let list = [];
  for (let i = 1; i <= 20; i++) {
    list = appendWorkerDigest(list, {
      reportId: `r${i}`,
      workerTitle: `任务${i}`,
      eventKind: "completed",
      summary: `摘要${i}`,
    });
  }
  assert.equal(list.length, MAX_WORKER_DIGESTS);
  assert.equal(list[0].reportId, "r9");
  assert.equal(list.at(-1).reportId, "r20");
});

test("appendWorkerDigest trims oldest entries until total title+summary chars fit the budget", () => {
  let list = [];
  // Each entry: title 10 chars + summary ~590 chars => ~600 chars per entry
  const title = "任务标题十个字"; // 7 chars
  const baseSummary = "摘".repeat(590);
  for (let i = 1; i <= 12; i++) {
    list = appendWorkerDigest(list, {
      reportId: `r${i}`,
      workerTitle: title,
      eventKind: "completed",
      summary: `${baseSummary}#${i}`,
    });
  }
  const total = list.reduce((sum, d) => sum + d.workerTitle.length + d.summary.length, 0);
  assert.ok(total <= MAX_WORKER_DIGEST_TOTAL_CHARS, `total ${total} > ${MAX_WORKER_DIGEST_TOTAL_CHARS}`);
  assert.ok(list.length >= 7 && list.length <= 8, `expected 7-8 entries, got ${list.length}`);
  // The newest entry is always retained and the oldest retained ones are the most recent
  assert.equal(list.at(-1).reportId, "r12");
  assert.equal(list[0].reportId, `r${12 - list.length + 1}`);

  // Even a single oversized incoming summary cannot push the total over budget
  const big = appendWorkerDigest(list, {
    reportId: "big",
    workerTitle: "超长".repeat(60),
    eventKind: "completed",
    summary: "长".repeat(5000),
  });
  const bigTotal = big.reduce((sum, d) => sum + d.workerTitle.length + d.summary.length, 0);
  assert.ok(bigTotal <= MAX_WORKER_DIGEST_TOTAL_CHARS);
  assert.equal(big.at(-1).reportId, "big");
});

test("formatWorkerDigestsForPrompt formats Chinese markdown bullets and handles empty input", () => {
  assert.equal(formatWorkerDigestsForPrompt([]), "");
  assert.equal(formatWorkerDigestsForPrompt(null), "");
  assert.equal(formatWorkerDigestsForPrompt([null, {}, { summary: "  " }]), "");

  const created = new Date(2026, 11, 24, 9, 5, 0).toISOString();
  const digest = {
    reportId: "r1",
    workerTitle: "修复登录问题",
    eventKind: "completed",
    summary: "已合并 PR #12",
    threadId: "thread-123",
    environmentId: "env-9",
    createdAt: created,
  };
  const block = formatWorkerDigestsForPrompt([digest]);
  assert.equal(block, "- [09:05 | 已完成] 修复登录问题：已合并 PR #12 (threadId=thread-123)");
  assert.ok(block.startsWith("- ["));

  const failed = formatWorkerDigestsForPrompt([
    { workerTitle: "跑测试", eventKind: "failed", summary: "2 个用例失败", createdAt: created },
  ]);
  assert.equal(failed, "- [09:05 | 失败] 跑测试：2 个用例失败");

  // Unknown event kinds are shown verbatim; missing time drops the time segment
  const rawKind = formatWorkerDigestsForPrompt([
    { workerTitle: "巡检", eventKind: "attention", summary: "需要确认", threadId: "t-9" },
  ]);
  assert.equal(rawKind, "- [需关注] 巡检：需要确认 (threadId=t-9)");
  const customKind = formatWorkerDigestsForPrompt([
    { workerTitle: "自定义", eventKind: "custom_kind", summary: "S", createdAt: "not-a-date" },
  ]);
  assert.equal(customKind, "- [custom_kind] 自定义：S");

  // Missing summary -> title only; missing title -> default label; nothing -> just tag
  assert.equal(
    formatWorkerDigestsForPrompt([{ workerTitle: "仅标题", eventKind: "completed", createdAt: created }]),
    "- [09:05 | 已完成] 仅标题",
  );
  assert.equal(
    formatWorkerDigestsForPrompt([{ summary: "仅摘要", eventKind: "completed", createdAt: created }]),
    "- [09:05 | 已完成] 后台任务：仅摘要",
  );

  // Multiple digests join with newlines, oldest first
  const multi = formatWorkerDigestsForPrompt([
    { workerTitle: "一", eventKind: "completed", summary: "A", createdAt: created },
    { workerTitle: "二", eventKind: "completed", summary: "B", createdAt: created },
  ]);
  assert.equal(multi, "- [09:05 | 已完成] 一：A\n- [09:05 | 已完成] 二：B");

  // Oversized / over-count input is bounded even if it was not produced by appendWorkerDigest
  const many = Array.from({ length: 30 }, (_, i) => ({
    reportId: `x${i}`,
    workerTitle: "标题",
    eventKind: "completed",
    summary: "长".repeat(2000),
  }));
  const boundedLines = formatWorkerDigestsForPrompt(many).split("\n");
  assert.ok(boundedLines.length <= MAX_WORKER_DIGESTS);
  const charCount = boundedLines.reduce((sum, line) => sum + line.length, 0);
  assert.ok(charCount <= MAX_WORKER_DIGEST_TOTAL_CHARS + boundedLines.length * 40);
});

// ---------------------------------------------------------------------------
// 5. buildBudgetedChatWindow
// ---------------------------------------------------------------------------

function makeMsg(i, { role = i % 2 === 0 ? "user" : "assistant", length = 1000, ch = "x", model } = {}) {
  const base = Date.UTC(2026, 11, 24, 1, 0, i);
  return {
    id: `m${i}`,
    role,
    content: ch.repeat(length),
    createdAt: new Date(base).toISOString(),
    ...(model ? { model } : {}),
  };
}

test("buildBudgetedChatWindow handles empty and invalid input", () => {
  const empty = buildBudgetedChatWindow([]);
  assert.deepEqual(empty, {
    selectedMessages: [],
    olderContextBlock: "",
    switchedFromModel: null,
    handoffNotice: "",
    stats: { totalMessages: 0, selectedCount: 0, olderCount: 0, recentChars: 0, olderChars: 0 },
  });
  assert.deepEqual(buildBudgetedChatWindow(null).selectedMessages, []);
  assert.deepEqual(buildBudgetedChatWindow(undefined, null).stats.totalMessages, 0);
  // Invalid entries are ignored
  const withGarbage = buildBudgetedChatWindow([null, 42, "x", { id: "a", role: "user", content: "hi" }]);
  assert.equal(withGarbage.stats.totalMessages, 1);
  assert.equal(withGarbage.selectedMessages[0].content, "hi");
});

test("buildBudgetedChatWindow keeps everything (chronological) when within budget", () => {
  const messages = [makeMsg(0, { length: 10 }), makeMsg(1, { length: 20, model: "gpt-6.2-sol" }), makeMsg(2, { length: 30 })];
  const res = buildBudgetedChatWindow(messages, { chosenModel: "gpt-6.2-sol", currentUserMsgId: "m2" });
  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["m0", "m1", "m2"]);
  assert.equal(res.olderContextBlock, "");
  assert.equal(res.switchedFromModel, null);
  assert.equal(res.handoffNotice, "");
  assert.deepEqual(res.stats, {
    totalMessages: 3,
    selectedCount: 3,
    olderCount: 0,
    recentChars: 60,
    olderChars: 0,
  });
  // content untouched when nothing needed truncating
  assert.equal(res.selectedMessages[1].content, "x".repeat(20));
});

test("buildBudgetedChatWindow enforces recentBudgetChars and compresses older messages", () => {
  const messages = [];
  for (let i = 0; i < 30; i++) {
    messages.push(makeMsg(i, { length: 1000, ch: String.fromCharCode(97 + (i % 26)) }));
  }
  const res = buildBudgetedChatWindow(messages, {
    chosenModel: "gpt-6.2-sol",
    currentUserMsgId: "m29",
    recentBudgetChars: 5000,
    olderBudgetChars: 2000,
  });

  // Newest 5 messages fill the 5000-char budget exactly
  assert.deepEqual(res.stats, {
    totalMessages: 30,
    selectedCount: 5,
    olderCount: 25,
    recentChars: 5000,
    olderChars: res.olderContextBlock.length,
  });
  assert.deepEqual(
    res.selectedMessages.map((m) => m.id),
    ["m25", "m26", "m27", "m28", "m29"],
  );
  assert.ok(res.stats.recentChars <= 5000);

  // Older block respects its budget and has the Chinese searchable header
  assert.ok(res.olderContextBlock.length > 0);
  assert.ok(res.olderContextBlock.length <= 2000, `older block ${res.olderContextBlock.length} > 2000`);
  const lines = res.olderContextBlock.split("\n");
  assert.ok(lines[0].includes("更早") && lines[0].includes("search_history"));
  assert.ok(lines[0].includes("摘要"));

  const bodyLines = lines.slice(1);
  assert.ok(bodyLines.length >= 1);
  // Newest older message (m24) is present; the far oldest (m0) is dropped
  const joined = bodyLines.join("\n");
  assert.ok(joined.includes("id=m24"));
  assert.equal(joined.includes("id=m0]"), false);

  // Every body line matches `[<time> | <role> | id=<id>] <excerpt>` and is chronological
  const idOrder = [];
  for (const line of bodyLines) {
    const m = line.match(/^\[(\d{2}:\d{2}|--:--) \| (user|assistant|event) \| id=([^\]]+)\] ?/);
    assert.ok(m, `unexpected older line format: ${line.slice(0, 80)}`);
    idOrder.push(Number(m[3].slice(1)));
  }
  for (let i = 1; i < idOrder.length; i++) {
    assert.ok(idOrder[i] > idOrder[i - 1], `older lines not chronological: ${idOrder}`);
  }
  assert.equal(idOrder.at(-1), 24);

  // Time label matches the message's createdAt in local time
  assert.ok(bodyLines.at(-1).startsWith(`[${localTime(messages[24].createdAt)} | user | id=m24] `.slice(0, 3)));
});

test("buildBudgetedChatWindow enforces maxRecentMessages", () => {
  const messages = Array.from({ length: 20 }, (_, i) => makeMsg(i, { length: 10 }));
  const res = buildBudgetedChatWindow(messages, { currentUserMsgId: "m19", maxRecentMessages: 5 });
  assert.equal(res.stats.selectedCount, 5);
  assert.equal(res.stats.olderCount, 15);
  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["m15", "m16", "m17", "m18", "m19"]);
  assert.equal(res.stats.recentChars, 50);
  assert.ok(res.olderContextBlock.includes("id=m14"));
  assert.ok(res.olderContextBlock.includes("id=m0"));
});

test("buildBudgetedChatWindow always includes the current user message, even when it exceeds budgets", () => {
  const currentContent = `开头标记-${"甲".repeat(2400)}-结尾标记`;
  const messages = [
    makeMsg(0, { role: "assistant", length: 500, ch: "a", model: "gpt-6.2-sol" }),
    { id: "cur-2", role: "user", content: currentContent, createdAt: new Date().toISOString() },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur-2",
    recentBudgetChars: 1200,
    maxSingleMessageChars: 400,
    olderBudgetChars: 600,
  });
  const last = res.selectedMessages.at(-1);
  assert.equal(last.id, "cur-2");
  // Hard cap = max(1200, 400*2) = 1200
  assert.ok(last.content.length <= 1200);
  assert.ok(last.content.startsWith("开头标记"));
  assert.ok(last.content.endsWith("结尾标记"));
  assert.ok(last.content.includes('按消息 ID "cur-2" 检索全文'));
  assert.equal(hasLoneSurrogate(last.content), false);
  // Everything else spills into the older block
  assert.equal(res.stats.selectedCount, 1);
  assert.equal(res.stats.olderCount, 1);
  assert.ok(res.olderContextBlock.includes("id=m0"));
  assert.ok(res.olderContextBlock.length <= 600);
  // Original content is untouched
  assert.equal(messages[1].content, currentContent);
});

test("buildBudgetedChatWindow keeps a current user message above maxSingleMessageChars intact when within hard cap", () => {
  const content = "问".repeat(900);
  const messages = [{ id: "cur", role: "user", content, createdAt: new Date().toISOString() }];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    recentBudgetChars: 1000,
    maxSingleMessageChars: 300,
  });
  assert.equal(res.selectedMessages.length, 1);
  assert.equal(res.selectedMessages[0].content, content);
  assert.equal(res.stats.recentChars, 900);
});

test("buildBudgetedChatWindow falls back to the last user message when currentUserMsgId is missing or unknown", () => {
  const messages = [
    { id: "u1", role: "user", content: "first", createdAt: new Date().toISOString() },
    { id: "a1", role: "assistant", content: "reply", createdAt: new Date().toISOString(), model: "gpt-6.2-sol" },
    { id: "u2", role: "user", content: "second", createdAt: new Date().toISOString() },
  ];
  const implicit = buildBudgetedChatWindow(messages, { recentBudgetChars: 10 });
  assert.equal(implicit.selectedMessages.length, 1);
  assert.equal(implicit.selectedMessages[0].id, "u2");
  assert.equal(implicit.olderContextBlock.includes("id=u1"), true);

  const unknown = buildBudgetedChatWindow(messages, { currentUserMsgId: "does-not-exist" });
  assert.equal(unknown.selectedMessages.at(-1).id, "u2");
  assert.equal(unknown.stats.selectedCount, 3);
});

test("buildBudgetedChatWindow still includes the current user message when a newer turn exhausts the budget first", () => {
  const messages = [
    { id: "cur", role: "user", content: "c".repeat(50), createdAt: new Date().toISOString() },
    { id: "m1", role: "assistant", content: "b".repeat(60), createdAt: new Date().toISOString() },
    { id: "m2", role: "user", content: "a".repeat(60), createdAt: new Date().toISOString() },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    recentBudgetChars: 100,
    maxSingleMessageChars: 500,
  });
  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["cur", "m2"]);
  assert.equal(res.stats.selectedCount, 2);
  assert.equal(res.stats.olderCount, 1);
  assert.equal(res.stats.recentChars, 110);
  assert.ok(res.olderContextBlock.includes("id=m1"));
});

test("buildBudgetedChatWindow honors maxRecentMessages when the current user message is older than the newest turns", () => {
  const base = new Date().toISOString();
  const messages = [
    { id: "cur", role: "user", content: "current question", createdAt: base },
    { id: "m1", role: "assistant", content: "a1", createdAt: base },
    { id: "m2", role: "user", content: "b2", createdAt: base },
    { id: "m3", role: "assistant", content: "c3", createdAt: base },
    { id: "m4", role: "user", content: "d4", createdAt: base },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    maxRecentMessages: 3,
    recentBudgetChars: 10000,
  });
  // 3 newest (m2, m3, m4) + current would be 4 -> oldest non-current (m2) is evicted
  assert.equal(res.stats.selectedCount, 3);
  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["cur", "m3", "m4"]);
  assert.equal(res.stats.recentChars, "current question".length + "c3".length + "d4".length);
  assert.equal(res.stats.olderCount, 2);
  assert.ok(res.olderContextBlock.includes("id=m1"));
  assert.ok(res.olderContextBlock.includes("id=m2"));
});

test("buildBudgetedChatWindow truncates oversized historical messages and never mutates inputs", () => {
  const big = {
    id: "big-1",
    role: "assistant",
    content: `开头-${"乙".repeat(1500)}-末尾`,
    createdAt: new Date().toISOString(),
    model: "gpt-6.2-sol",
    images: [{ id: "img1", url: "/api/media/x.png" }],
    meta: { note: "kept" },
  };
  const messages = deepFreeze([
    { id: "m0", role: "user", content: "earlier", createdAt: new Date().toISOString() },
    big,
    { id: "cur", role: "user", content: "latest question", createdAt: new Date().toISOString() },
  ]);
  const originalBigContent = big.content;

  const res = buildBudgetedChatWindow(messages, {
    chosenModel: "gpt-6.2-sol",
    currentUserMsgId: "cur",
    recentBudgetChars: 2000,
    maxSingleMessageChars: 500,
  });

  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["m0", "big-1", "cur"]);
  const truncated = res.selectedMessages[1];
  assert.ok(truncated.content.length <= 500);
  assert.ok(truncated.content.startsWith("开头-"));
  assert.ok(truncated.content.endsWith("-末尾"));
  assert.ok(truncated.content.includes('按消息 ID "big-1" 检索全文'));
  assert.equal(truncated.content.includes("乙".repeat(400)), false);

  // Shallow clone keeps other fields but is a distinct object
  assert.notEqual(truncated, big);
  assert.equal(truncated.role, "assistant");
  assert.equal(truncated.model, "gpt-6.2-sol");
  assert.deepEqual(truncated.meta, { note: "kept" });
  assert.equal(truncated.images, big.images);

  // Caller's stored messages are unchanged
  assert.equal(big.content, originalBigContent);
  assert.equal(big.content.length, originalBigContent.length);
  assert.equal(res.stats.recentChars, "earlier".length + truncated.content.length + "latest question".length);
});

test("buildBudgetedChatWindow handles olderBudgetChars of 0 or too small for the header", () => {
  const messages = Array.from({ length: 10 }, (_, i) => makeMsg(i, { length: 200 }));
  const zero = buildBudgetedChatWindow(messages, { recentBudgetChars: 500, olderBudgetChars: 0 });
  assert.equal(zero.stats.selectedCount, 2);
  assert.equal(zero.stats.olderCount, 8);
  assert.equal(zero.olderContextBlock, "");
  assert.equal(zero.stats.olderChars, 0);

  const tiny = buildBudgetedChatWindow(messages, { recentBudgetChars: 500, olderBudgetChars: 20 });
  assert.equal(tiny.olderContextBlock, "");
  assert.equal(tiny.stats.olderCount, 8);
});

test("buildBudgetedChatWindow older block prioritizes newest older turns under a tight budget", () => {
  const messages = Array.from({ length: 12 }, (_, i) => makeMsg(i, { length: 300, ch: String.fromCharCode(97 + i) }));
  const res = buildBudgetedChatWindow(messages, {
    recentBudgetChars: 700, // selects m10, m11
    olderBudgetChars: 250,
    maxSingleMessageChars: 600,
  });
  assert.deepEqual(res.selectedMessages.map((m) => m.id), ["m10", "m11"]);
  assert.ok(res.olderContextBlock.length <= 250);
  assert.ok(res.olderContextBlock.includes("id=m9"));
  assert.equal(res.olderContextBlock.includes("id=m0]"), false);
  const { olderChars } = res.stats;
  assert.equal(olderChars, res.olderContextBlock.length);
});

test("buildBudgetedChatWindow detects a cross-model switch and emits a neutral handoff notice", () => {
  const base = new Date().toISOString();
  const messages = [
    { id: "u1", role: "user", content: "解释一下网关", createdAt: base },
    { id: "a1", role: "assistant", content: "好的，网关是……", createdAt: base, model: "gpt-6.2-sol" },
    { id: "u2", role: "user", content: "继续", createdAt: base },
  ];
  const res = buildBudgetedChatWindow(messages, {
    chosenModel: "claude-sonnet-5-6",
    currentUserMsgId: "u2",
  });
  assert.equal(res.switchedFromModel, "gpt-6.2-sol");
  assert.equal(typeof res.handoffNotice, "string");
  assert.ok(res.handoffNotice.length > 0);
  assert.ok(res.handoffNotice.includes("gpt-6.2-sol"));
  assert.ok(res.handoffNotice.includes("claude-sonnet-5-6"));
  assert.ok(res.handoffNotice.includes("不要重新自我介绍"));
  assert.ok(res.handoffNotice.includes("重复"));
  assert.ok(res.handoffNotice.includes("延续"));

  // Case-insensitive comparison: same model in different casing -> no notice
  const same = buildBudgetedChatWindow(messages, {
    chosenModel: "GPT-6.2-SOL",
    currentUserMsgId: "u2",
  });
  assert.equal(same.switchedFromModel, null);
  assert.equal(same.handoffNotice, "");

  // Trimming around the chosen model name
  const spaced = buildBudgetedChatWindow(messages, {
    chosenModel: "  gemini-3.5-flash-lite  ",
    currentUserMsgId: "u2",
  });
  assert.equal(spaced.switchedFromModel, "gpt-6.2-sol");
  assert.ok(spaced.handoffNotice.includes("gemini-3.5-flash-lite"));
});

test("buildBudgetedChatWindow model detection uses the latest assistant message with a non-empty model", () => {
  const base = new Date().toISOString();
  const messages = [
    { id: "a1", role: "assistant", content: "one", createdAt: base, model: "gpt-5.6-luna" },
    { id: "a2", role: "assistant", content: "two", createdAt: base, model: "gpt-6.2-sol" },
    { id: "a3", role: "assistant", content: "no model recorded", createdAt: base },
    { id: "a4", role: "assistant", content: "blank model", createdAt: base, model: "   " },
    { id: "u1", role: "user", content: "next", createdAt: base },
  ];
  const res = buildBudgetedChatWindow(messages, { chosenModel: "claude-sonnet-5-6", currentUserMsgId: "u1" });
  assert.equal(res.switchedFromModel, "gpt-6.2-sol");
  assert.ok(res.handoffNotice.includes("gpt-6.2-sol"));
  assert.ok(res.handoffNotice.includes("claude-sonnet-5-6"));

  // User/event messages carrying a model field never count as the previous assistant model
  const noAssistant = buildBudgetedChatWindow(
    [
      { id: "u1", role: "user", content: "hi", createdAt: base, model: "gpt-6.2-sol" },
      { id: "e1", role: "event", content: "evt", createdAt: base, model: "gpt-6.2-sol" },
    ],
    { chosenModel: "claude-sonnet-5-6", currentUserMsgId: "u1" },
  );
  assert.equal(noAssistant.switchedFromModel, null);
  assert.equal(noAssistant.handoffNotice, "");

  // Empty chosenModel -> no switch even when a previous model exists
  const noChosen = buildBudgetedChatWindow(messages, { chosenModel: "", currentUserMsgId: "u1" });
  assert.equal(noChosen.switchedFromModel, null);
  assert.equal(noChosen.handoffNotice, "");

  // No previous assistant model -> no switch
  const fresh = buildBudgetedChatWindow([{ id: "u1", role: "user", content: "hi", createdAt: base }], {
    chosenModel: "claude-sonnet-5-6",
  });
  assert.equal(fresh.switchedFromModel, null);
  assert.equal(fresh.handoffNotice, "");
});

test("buildBudgetedChatWindow switch detection survives older-window truncation", () => {
  // The model-carrying assistant message is far outside the selected window but still detectable.
  const base = new Date().toISOString();
  const messages = [
    { id: "a0", role: "assistant", content: "old", createdAt: base, model: "gpt-6.2-sol" },
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `u${i}`,
      role: "user",
      content: "q".repeat(400),
      createdAt: base,
    })),
  ];
  const res = buildBudgetedChatWindow(messages, {
    chosenModel: "claude-sonnet-5-6",
    recentBudgetChars: 500,
    currentUserMsgId: "u7",
  });
  assert.equal(res.stats.selectedCount, 1);
  assert.equal(res.switchedFromModel, "gpt-6.2-sol");
  assert.ok(res.handoffNotice.includes("claude-sonnet-5-6"));
});

// ---------------------------------------------------------------------------
// 6. searchBotHistory
// ---------------------------------------------------------------------------

function makeSearchHistory() {
  return [
    {
      id: "m1",
      role: "user",
      content: "请帮我检查跨模型交接的预算设置",
      createdAt: "2026-12-20T01:00:00.000Z",
    },
    {
      id: "m2",
      role: "assistant",
      content: "已经分析 Gateway budget 和 handoff 参数",
      createdAt: "2026-12-20T01:01:00.000Z",
      model: "gpt-6.2-sol",
    },
    {
      id: "m3",
      role: "user",
      content: "跨模型交接 摘要 两个关键词都在这里",
      createdAt: "2026-12-20T01:02:00.000Z",
    },
    {
      id: "m4",
      role: "assistant",
      content: "unrelated content about cooking",
      createdAt: "2026-12-20T01:03:00.000Z",
      model: "claude-sonnet-5-6",
    },
  ];
}

test("searchBotHistory returns empty results for empty query, empty id, or invalid input", () => {
  const history = makeSearchHistory();
  assert.deepEqual(searchBotHistory(history), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(history, { query: "", messageId: "" }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(history, { query: "   \t\n " }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(history, { query: "   ", messageId: "   " }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(null, { query: "gateway" }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory("not-an-array", { messageId: "m1" }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory([], { query: "anything" }), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(history, null), { matches: [], totalMatched: 0 });
  assert.deepEqual(searchBotHistory(history, { query: "   ", messageId: "missing" }), {
    matches: [],
    totalMatched: 0,
  });
});

test("searchBotHistory scores Chinese multi-keyword queries and counts all matches", () => {
  const history = makeSearchHistory();
  const res = searchBotHistory(history, { query: "跨模型交接 摘要" });
  assert.equal(res.totalMatched, 2);
  assert.equal(res.matches.length, 2);
  // m3 matches both tokens and the exact phrase -> higher score than m1 (single token)
  assert.equal(res.matches[0].id, "m3");
  assert.ok(res.matches[0].score > res.matches[1].score);
  assert.equal(res.matches[1].id, "m1");
  assert.equal(res.matches[1].score, 1);
  assert.equal(res.matches[0].score, 4); // 2 tokens + 2 phrase bonus
  assert.equal(res.matches[1].role, "user");
  assert.equal(res.matches[1].model, "");
  assert.equal(res.matches[1].createdAt, "2026-12-20T01:00:00.000Z");
  assert.equal(res.matches[1].excerpt, "请帮我检查跨模型交接的预算设置");
  assert.deepEqual(Object.keys(res.matches[0]).sort(), ["createdAt", "excerpt", "id", "model", "role", "score"]);

  // Limit truncates the returned list but totalMatched still reports everything
  const limited = searchBotHistory(history, { query: "跨模型交接 摘要", limit: 1 });
  assert.equal(limited.matches.length, 1);
  assert.equal(limited.matches[0].id, "m3");
  assert.equal(limited.totalMatched, 2);
});

test("searchBotHistory matches English words case-insensitively and rewards exact phrases", () => {
  const history = makeSearchHistory();
  const res = searchBotHistory(history, { query: "GATEWAY budget" });
  assert.equal(res.totalMatched, 1);
  assert.equal(res.matches[0].id, "m2");
  assert.equal(res.matches[0].model, "gpt-6.2-sol");
  assert.equal(res.matches[0].score, 4); // 2 tokens + 2 phrase bonus
  assert.equal(res.matches[0].excerpt, "已经分析 Gateway budget 和 handoff 参数");

  const phraseHistory = [
    { id: "scattered", role: "assistant", content: "cross something model and handoff", createdAt: "2026-12-10T00:00:00.000Z" },
    { id: "phrase", role: "assistant", content: "the cross model handoff path works", createdAt: "2026-12-01T00:00:00.000Z" },
  ];
  const phraseRes = searchBotHistory(phraseHistory, { query: "Cross   Model Handoff" });
  assert.equal(phraseRes.totalMatched, 2);
  assert.equal(phraseRes.matches[0].id, "phrase");
  assert.ok(phraseRes.matches[0].score > phraseRes.matches[1].score);
  assert.equal(phraseRes.matches[1].score, 3);
  assert.equal(phraseRes.matches[0].score, 6);
});

test("searchBotHistory breaks score ties by recency", () => {
  const history = [
    { id: "older-but-first", role: "assistant", content: "budget note", createdAt: "2026-12-01T00:00:00.000Z" },
    { id: "newer-but-second", role: "assistant", content: "budget note", createdAt: "2026-12-10T00:00:00.000Z" },
    { id: "no-created-at", role: "assistant", content: "budget note" },
  ];
  const res = searchBotHistory(history, { query: "budget" });
  assert.deepEqual(
    res.matches.map((m) => m.id),
    ["newer-but-second", "older-but-first", "no-created-at"],
  );
  assert.equal(res.matches[2].createdAt, "");
});

test("searchBotHistory clamps limit to [1, 20]", () => {
  const history = Array.from({ length: 30 }, (_, i) => ({
    id: `n${i}`,
    role: "assistant",
    content: `needle number ${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
  }));
  const low = searchBotHistory(history, { query: "needle", limit: 0 });
  assert.equal(low.matches.length, 1);
  assert.equal(low.totalMatched, 30);

  const negative = searchBotHistory(history, { query: "needle", limit: -7 });
  assert.equal(negative.matches.length, 1);

  const high = searchBotHistory(history, { query: "needle", limit: 500 });
  assert.equal(high.matches.length, 20);
  assert.equal(high.totalMatched, 30);

  const fractional = searchBotHistory(history, { query: "needle", limit: 3.9 });
  assert.equal(fractional.matches.length, 3);

  const defaulted = searchBotHistory(history, { query: "needle" });
  assert.equal(defaulted.matches.length, 8);
  // Newest first among ties
  assert.equal(defaulted.matches[0].id, "n29");
});

test("searchBotHistory extracts a focused, bounded snippet around the first match", () => {
  const content = `${"A".repeat(1500)}目标关键词${"B".repeat(1500)}`;
  const res = searchBotHistory([{ id: "focus", role: "assistant", content, createdAt: "2026-12-20T00:00:00.000Z" }], {
    query: "目标关键词",
    maxExcerptChars: 200,
  });
  assert.equal(res.matches.length, 1);
  const { excerpt } = res.matches[0];
  assert.ok(excerpt.length <= 200, `excerpt ${excerpt.length} > 200`);
  assert.ok(excerpt.includes("目标关键词"));
  assert.ok(excerpt.startsWith("…"));
  assert.ok(excerpt.endsWith("…"));
  assert.ok(excerpt.length >= 190, "snippet should use most of the budget");
  const idx = excerpt.indexOf("目标关键词");
  assert.ok(idx > 20 && idx < 120, "match should be roughly centered");

  // Match near the start -> no leading ellipsis
  const startContent = `开头关键词${"C".repeat(1000)}`;
  const startRes = searchBotHistory([{ id: "s", role: "user", content: startContent }], {
    query: "开头关键词",
    maxExcerptChars: 120,
  });
  const se = startRes.matches[0].excerpt;
  assert.ok(se.startsWith("开头关键词"));
  assert.equal(se.startsWith("…"), false);
  assert.ok(se.endsWith("…"));
  assert.ok(se.length <= 120);

  // Match near the end -> no trailing ellipsis
  const endContent = `${"D".repeat(1000)}结尾关键词`;
  const endRes = searchBotHistory([{ id: "e", role: "user", content: endContent }], {
    query: "结尾关键词",
    maxExcerptChars: 120,
  });
  const ee = endRes.matches[0].excerpt;
  assert.ok(ee.endsWith("结尾关键词"));
  assert.ok(ee.startsWith("…"));
  assert.equal(ee.endsWith("…"), false);
  assert.ok(ee.length <= 120);

  // Short content is returned verbatim
  const shortRes = searchBotHistory([{ id: "short", role: "user", content: "  short needle text  " }], { query: "needle" });
  assert.equal(shortRes.matches[0].excerpt, "  short needle text  ");
});

test("searchBotHistory snippets are surrogate-safe and bounded over emoji-heavy content", () => {
  const content = `${EMOJI.repeat(300)}KEYWORD${"😁".repeat(300)}`;
  const history = [{ id: "emoji", role: "assistant", content, createdAt: "2026-12-20T00:00:00.000Z" }];
  for (const maxExcerptChars of [8, 9, 50, 51, 52, 120, 121, 333]) {
    const res = searchBotHistory(history, { query: "keyword", maxExcerptChars });
    assert.equal(res.matches.length, 1);
    const { excerpt } = res.matches[0];
    assert.ok(excerpt.length <= maxExcerptChars, `len ${excerpt.length} > ${maxExcerptChars}`);
    assert.equal(hasLoneSurrogate(excerpt), false, `lone surrogate at width ${maxExcerptChars}`);
    assert.ok(excerpt.includes("KEYWORD"), `keyword lost at width ${maxExcerptChars}`);
  }
  // Rare CJK Extension B in the middle of filler stays intact
  const rare = `${"甲".repeat(200)}${RARE_CJK}${"乙".repeat(200)}`;
  const rareRes = searchBotHistory([{ id: "rare", role: "user", content: rare }], {
    query: RARE_CJK,
    maxExcerptChars: 41,
  });
  assert.ok(rareRes.matches[0].excerpt.includes(RARE_CJK));
  assert.equal(hasLoneSurrogate(rareRes.matches[0].excerpt), false);
  assert.ok(rareRes.matches[0].excerpt.length <= 41);
});

test("searchBotHistory applies the redact callback before matching and excerpting", () => {
  const redact = (s) => s.replace(/sk-[A-Za-z0-9]+/g, "[REDACTED]");
  const history = [
    {
      id: "sec",
      role: "assistant",
      content: "token is sk-secret12345 and budget note",
      createdAt: "2026-12-20T00:00:00.000Z",
      model: "gpt-6.2-sol",
    },
  ];
  const res = searchBotHistory(history, { query: "token", redact });
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].excerpt, "token is [REDACTED] and budget note");
  assert.equal(res.matches[0].excerpt.includes("sk-secret12345"), false);

  // A query for the secret itself no longer matches anything
  const secretQuery = searchBotHistory(history, { query: "sk-secret12345", redact });
  assert.deepEqual(secretQuery, { matches: [], totalMatched: 0 });

  // Redaction is applied to the full content first, so a secret straddling a snippet
  // boundary can never leak partially into the excerpt.
  const boundaryContent = `${"x".repeat(90)} sk-supersecretvalue ${"x".repeat(400)}`;
  const boundary = searchBotHistory(
    [{ id: "edge", role: "assistant", content: boundaryContent }],
    { query: "x", maxExcerptChars: 100, redact },
  );
  const excerpt = boundary.matches[0].excerpt;
  assert.equal(excerpt.includes("sk-"), false);
  assert.equal(excerpt.includes("super"), false);
  assert.ok(excerpt.includes("[REDACT"));
  assert.ok(excerpt.length <= 100);

  // Message-id lookup also runs redaction
  const byId = searchBotHistory(history, { messageId: "sec", redact });
  assert.equal(byId.matches.length, 1);
  assert.equal(byId.matches[0].excerpt, "token is [REDACTED] and budget note");

  // Non-function redact is ignored
  const plain = searchBotHistory(history, { messageId: "sec", redact: "not-a-function" });
  assert.ok(plain.matches[0].excerpt.includes("sk-secret12345"));
});

test("searchBotHistory messageId lookup: exact match, full redacted content, 2400-char bound", () => {
  const history = makeSearchHistory();
  const exact = searchBotHistory(history, { messageId: "m3", query: "cooking" });
  assert.equal(exact.totalMatched, 1);
  assert.equal(exact.matches.length, 1);
  assert.deepEqual(exact.matches[0], {
    id: "m3",
    role: "user",
    createdAt: "2026-12-20T01:02:00.000Z",
    model: "",
    excerpt: "跨模型交接 摘要 两个关键词都在这里",
    score: 1,
  });

  const assistant = searchBotHistory(history, { messageId: "m2" });
  assert.equal(assistant.matches[0].model, "gpt-6.2-sol");
  assert.equal(assistant.matches[0].role, "assistant");

  const longContent = `${EMOJI.repeat(1600)}END`;
  const longRes = searchBotHistory(
    [{ id: "big-msg", role: "assistant", content: longContent, createdAt: "2026-12-20T00:00:00.000Z" }],
    { messageId: "big-msg" },
  );
  const excerpt = longRes.matches[0].excerpt;
  assert.ok(excerpt.length <= 2400, `excerpt ${excerpt.length} > 2400`);
  assert.equal(hasLoneSurrogate(excerpt), false);
  assert.ok(excerpt.startsWith(EMOJI));
  assert.ok(excerpt.endsWith("END"));
  assert.ok(excerpt.includes('按消息 ID "big-msg" 检索全文'));
});

test("searchBotHistory messageId fallback: unique substring matches, ambiguous or missing returns empty", () => {
  const history = [
    { id: "msg_abc123_tail", role: "assistant", content: "唯一匹配", createdAt: "2026-12-20T00:00:00.000Z" },
    { id: "msg_dup_1", role: "user", content: "dup one", createdAt: "2026-12-20T00:00:00.000Z" },
    { id: "msg_dup_2", role: "user", content: "dup two", createdAt: "2026-12-20T00:00:00.000Z" },
  ];
  const unique = searchBotHistory(history, { messageId: "abc123" });
  assert.equal(unique.totalMatched, 1);
  assert.equal(unique.matches[0].id, "msg_abc123_tail");
  assert.equal(unique.matches[0].excerpt, "唯一匹配");

  // Case-insensitive substring fallback
  const upper = searchBotHistory(history, { messageId: "ABC123" });
  assert.equal(upper.matches[0].id, "msg_abc123_tail");

  // Exact match wins even if other ids also contain it as a substring
  const exactWins = searchBotHistory(
    [
      { id: "msg_dup", role: "user", content: "exact", createdAt: "2026-12-20T00:00:00.000Z" },
      { id: "msg_dup_2", role: "user", content: "other", createdAt: "2026-12-20T00:00:00.000Z" },
    ],
    { messageId: "msg_dup" },
  );
  assert.equal(exactWins.matches[0].excerpt, "exact");

  // Ambiguous substring -> no match
  assert.deepEqual(searchBotHistory(history, { messageId: "msg_dup" }), { matches: [], totalMatched: 0 });
  // Unknown id -> no match
  assert.deepEqual(searchBotHistory(history, { messageId: "zzz" }), { matches: [], totalMatched: 0 });
});

test("searchBotHistory does not mutate stored messages and tolerates non-string content", () => {
  const history = deepFreeze([
    { id: "a", role: "user", content: 12345, createdAt: "2026-12-20T00:00:00.000Z" },
    { id: "b", role: "assistant", content: null },
    null,
    "garbage",
  ]);
  const res = searchBotHistory(history, { query: "234" });
  assert.equal(res.totalMatched, 1);
  assert.equal(res.matches[0].id, "a");
  assert.equal(res.matches[0].excerpt, "12345");
  // Building the window over the same frozen history is also safe
  const win = buildBudgetedChatWindow(history, { chosenModel: "gpt-6.2-sol" });
  assert.equal(win.stats.totalMessages, 2);
  assert.equal(win.selectedMessages[1].content, "");
});

// ---------------------------------------------------------------------------
// 7. headTailExcerpt — head/tail truncation with an explicit omission count
// ---------------------------------------------------------------------------

test("headTailExcerpt returns short text unchanged and handles invalid limits", () => {
  assert.equal(headTailExcerpt("", 100), "");
  assert.equal(headTailExcerpt(null, 100), "");
  assert.equal(headTailExcerpt(undefined, 100), "");
  const short = "短文本";
  assert.equal(headTailExcerpt(short, 100), short);
  assert.equal(headTailExcerpt("abcdef", 1), "…");
  assert.equal(headTailExcerpt("abcdef", 0), "");
  assert.equal(headTailExcerpt("abcdef", -5), "");
  // Non-numeric limit falls back to the default single-message budget.
  assert.equal(headTailExcerpt("abcdef", "not-a-number"), "abcdef");
  // Null options object is tolerated.
  assert.equal(headTailExcerpt("abcdef", 3, null), "a…f");
});

test("headTailExcerpt keeps ~60-65% head and ~35-40% tail and reports the exact omitted count", () => {
  const text = `HEAD-${"中".repeat(4000)}-TAIL-ERROR-STACK-LINE-END`;
  for (const limit of [200, 500, 1000, 2000, 3000]) {
    const out = headTailExcerpt(text, limit);
    assert.ok(out.length <= limit, `limit ${limit}: got ${out.length}`);
    assert.ok(out.startsWith("HEAD-"), "head must survive");
    assert.ok(out.endsWith("TAIL-ERROR-STACK-LINE-END"), "tail error stack must survive");
    const m = out.match(/\n…\[省略 (\d+) 字符\]…\n/);
    assert.ok(m, `missing omission marker at limit ${limit}`);
    const [head, tail] = out.split(/\n…\[省略 \d+ 字符\]…\n/);
    const omitted = Number(m[1]);
    assert.equal(head.length + tail.length + omitted, text.length, "omitted count must be exact");
    const visible = head.length + tail.length;
    const headRatio = head.length / visible;
    const tailRatio = tail.length / visible;
    assert.ok(headRatio >= 0.6 && headRatio <= 0.66, `head ratio ${headRatio} out of 60-65% window (limit ${limit})`);
    assert.ok(tailRatio >= 0.34 && tailRatio <= 0.41, `tail ratio ${tailRatio} out of 35-40% window (limit ${limit})`);
  }
});

test("headTailExcerpt is surrogate-safe across widths and keeps emoji boundaries", () => {
  const emojiText = `开始${EMOJI.repeat(600)}结束`;
  for (const limit of [30, 48, 60, 97, 200, 500, 1000]) {
    const out = headTailExcerpt(emojiText, limit);
    assert.ok(out.length <= limit, `limit ${limit}: got ${out.length}`);
    assert.equal(hasLoneSurrogate(out), false, `lone surrogate at limit ${limit}`);
    assert.ok(out.length > 0);
  }
  const withId = headTailExcerpt(emojiText, 500, { msgId: "msg_42" });
  assert.ok(withId.length <= 500);
  assert.equal(hasLoneSurrogate(withId), false);
  assert.ok(withId.startsWith("开始"));
  assert.ok(withId.endsWith("结束"));
  assert.ok(withId.includes('按消息 ID "msg_42" 检索全文'));
  assert.match(withId, /省略 \d+ 字符/);
  // Quotes in the msgId are neutralised inside the marker.
  const quoted = headTailExcerpt(emojiText, 500, { msgId: 'bad"id' });
  assert.equal(quoted.includes('"bad"id"'), false);
});

test("headTailExcerpt degrades gracefully when the omission marker cannot fit", () => {
  const text = "A".repeat(10) + "B".repeat(400);
  for (const limit of [2, 5, 10, 15, 20]) {
    const out = headTailExcerpt(text, limit);
    assert.ok(out.length <= limit, `limit ${limit}: ${out.length}`);
    assert.ok(out.length > 0);
    assert.equal(hasLoneSurrogate(out), false);
  }
  const tiny = headTailExcerpt(text, 20);
  assert.ok(tiny.startsWith("A"));
  assert.ok(tiny.endsWith("B"));
  assert.ok(tiny.includes("…"));
  assert.match(tiny, /…\[省略 \d+ 字符\]…/, "a 20-char budget still fits the counted marker");
  // Below ~16 chars the marker cannot fit: plain head + ellipsis + tail, no partial marker.
  const tooSmall = headTailExcerpt(text, 12);
  assert.ok(tooSmall.length <= 12);
  assert.ok(tooSmall.startsWith("A"));
  assert.ok(tooSmall.endsWith("B"));
  assert.equal(tooSmall.includes("省略"), false, "no partial marker when it cannot fit");
  assert.equal(tooSmall.includes("["), false, "no partial bracket when the marker cannot fit");
});

test("buildBudgetedChatWindow truncates oversized messages head+tail so the tail conclusion survives", () => {
  const stack = "TypeError: boom at foo.mjs:1:1\n    at bar.mjs:2:2";
  const content = `开头说明-${"中间日志".repeat(600)}\n${stack}`;
  const messages = [
    { id: "log-1", role: "assistant", content, createdAt: new Date().toISOString(), model: "gpt-6.2-sol" },
    { id: "cur", role: "user", content: "继续", createdAt: new Date().toISOString() },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    recentBudgetChars: 2000,
    maxSingleMessageChars: 400,
  });
  const truncated = res.selectedMessages[0];
  assert.ok(truncated.content.length <= 400);
  assert.ok(truncated.content.startsWith("开头说明-"));
  assert.ok(truncated.content.endsWith(stack), "error stack tail must be preserved");
  assert.match(truncated.content, /…\[省略 \d+ 字符，可用 search_history 按消息 ID "log-1" 检索全文\]…/);
  assert.equal(hasLoneSurrogate(truncated.content), false);
  assert.equal(messages[0].content, content, "input must not be mutated");

  // The current user message above the hard cap is also head+tail truncated (tail kept).
  const curText = `问题开始-${"细".repeat(3000)}-问题结尾结论`;
  const res2 = buildBudgetedChatWindow(
    [{ id: "cur-2", role: "user", content: curText, createdAt: new Date().toISOString() }],
    { currentUserMsgId: "cur-2", recentBudgetChars: 600, maxSingleMessageChars: 300 },
  );
  const cur = res2.selectedMessages[0].content;
  assert.ok(cur.length <= 600);
  assert.ok(cur.startsWith("问题开始-"));
  assert.ok(cur.endsWith("-问题结尾结论"));
  assert.ok(cur.includes('按消息 ID "cur-2" 检索全文'));
});

test("buildBudgetedChatWindow older block excerpts keep the tail and stay within budget", () => {
  const messages = [
    { id: "m0", role: "assistant", content: `早期结论-${"过".repeat(3000)}-最终结论OK`, createdAt: new Date().toISOString() },
    { id: "m1", role: "user", content: "q".repeat(50), createdAt: new Date().toISOString() },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "m1",
    recentBudgetChars: 200,
    olderBudgetChars: 400,
  });
  assert.ok(res.olderContextBlock.length <= 400);
  assert.ok(res.olderContextBlock.includes("id=m0"));
  assert.ok(res.olderContextBlock.includes("最终结论OK"), "older excerpt tail must survive");
  assert.match(res.olderContextBlock, /…\[省略 \d+ 字符/);
  assert.equal(res.stats.olderChars, res.olderContextBlock.length);
});

// ---------------------------------------------------------------------------
// 8. Pinned State — durable constraints / open work / decisions / paths & IDs
// ---------------------------------------------------------------------------

test("extractPinnedState extracts constraints, open work, decisions, paths/IDs and conclusions", () => {
  const messages = [
    { id: "u1", role: "user", content: "记住：必须保持所有既有导出向后兼容，不要修改 server.mjs", createdAt: "2026-12-24T01:00:00.000Z" },
    {
      id: "a1",
      role: "assistant",
      content: "决定采用 headTailExcerpt 作为统一截断策略，文件在 /workspace/w9bots/gateway/contextHandoff.mjs",
      createdAt: "2026-12-24T01:01:00.000Z",
      model: "gpt-6.2-sol",
    },
    { id: "w1", role: "event", status: "dispatched", content: "后台任务：迁移 sharedData.mjs 文件锁 (threadId=t-1234)", createdAt: "2026-12-24T01:02:00.000Z" },
    { id: "t1", role: "tool", content: "测试通过 91 项，日志见 /tmp/w9-run.log", createdAt: "2026-12-24T01:03:00.000Z" },
    { id: "u2", role: "user", content: "你好", createdAt: "2026-12-24T01:04:00.000Z" },
  ];
  const state = extractPinnedState(messages);
  assert.ok(state.constraints.some((x) => x.id === "u1" && x.summary.includes("必须保持所有既有导出向后兼容")));
  assert.ok(state.keyDecisions.some((x) => x.id === "a1" && x.summary.includes("决定采用 headTailExcerpt")));
  assert.ok(state.pendingActions.some((x) => x.id === "w1" && x.status === "dispatched"));
  assert.ok(state.recentConclusions.some((x) => x.id === "t1"));
  assert.ok(state.paths.includes("/workspace/w9bots/gateway/contextHandoff.mjs"));
  assert.ok(state.paths.includes("/tmp/w9-run.log"));
  assert.ok(state.paths.includes("sharedData.mjs"));
  assert.ok(state.paths.includes("server.mjs"));
  assert.ok(state.ids.includes("threadId=t-1234"));
  assert.ok(state.text.startsWith("【Pinned State / 固定约束】"));
  assert.ok(state.text.includes("约束："));
  assert.ok(state.text.includes("待处理/未闭环："));
  assert.ok(state.text.includes("关键决策："));
  assert.ok(state.text.includes("文件路径/ID："));
  assert.ok(state.text.includes("最近结论："));
  assert.equal(state.text.includes("你好"), false, "small talk must not be pinned");
});

test("extractPinnedState recognizes TODO-style open work and deduplicates references", () => {
  const messages = [
    { id: "a1", role: "assistant", content: "TODO: 还需要补充 reportOutbox.test.mjs 的锁测试，环境 environmentId=env-demo-client" },
    { id: "a2", role: "assistant", content: "再次提到 reportOutbox.test.mjs 与 environmentId=env-demo-client" },
  ];
  const state = extractPinnedState(messages);
  assert.ok(state.pendingActions.some((x) => x.id === "a1"));
  assert.equal(state.paths.filter((p) => p === "reportOutbox.test.mjs").length, 1);
  assert.equal(state.ids.filter((id) => id.includes("env-demo-client")).length, 1);
});

test("formatPinnedState enforces the character budget and handles empty state", () => {
  assert.equal(formatPinnedState(null), "");
  assert.equal(formatPinnedState({}), "");
  assert.equal(extractPinnedState([]).text, "");
  assert.equal(formatPinnedState({ constraints: [{ summary: "x" }] }, { maxChars: 5 }), "");

  const big = {
    constraints: Array.from({ length: 8 }, (_, i) => ({ summary: `约束${i}-` + "甲".repeat(400) })),
    pendingActions: Array.from({ length: 8 }, (_, i) => ({ status: "attention", summary: `待办${i}-` + "乙".repeat(400) })),
    keyDecisions: Array.from({ length: 8 }, (_, i) => ({ summary: `决策${i}-` + "丙".repeat(400) })),
    recentConclusions: [{ summary: "结论尾标" }],
    paths: ["/tmp/a.mjs"],
    ids: ["threadId=t-9"],
  };
  for (const maxChars of [120, 300, 800, 1200]) {
    const text = formatPinnedState(big, { maxChars });
    assert.ok(text.length <= maxChars, `maxChars ${maxChars}: got ${text.length}`);
    assert.ok(text.startsWith("【Pinned State / 固定约束】"));
    assert.equal(hasLoneSurrogate(text), false);
  }
  const full = formatPinnedState(big, { maxChars: 1200 });
  assert.ok(full.includes("结论尾标"), "tail conclusion survives the budget squeeze");
  assert.ok(full.includes("约束0-"));
  assert.ok(full.includes("threadId=t-9"));
});

test("extractPinnedState keeps the tail of very long constraints and conclusions", () => {
  const longContent = "必须保留尾部结论 " + "甲".repeat(5000) + " 末尾标记";
  const state = extractPinnedState([{ id: "u1", role: "user", content: longContent, createdAt: "2026-12-24T01:00:00.000Z" }]);
  assert.equal(state.constraints.length, 1);
  assert.ok(state.constraints[0].summary.length <= 360);
  assert.ok(state.constraints[0].summary.startsWith("必须保留尾部结论"));
  assert.ok(state.constraints[0].summary.includes("末尾标记"), "tail of a long constraint must survive");
  assert.match(state.constraints[0].summary, /…\[省略 \d+ 字符\]…/);
  const tight = extractPinnedState([{ id: "u1", role: "user", content: longContent }], { maxChars: 300 });
  assert.ok(tight.text.length <= 300);
  assert.ok(tight.text.includes("末尾标记"), "tail survives the pinned block budget squeeze");
});

test("extractPinnedConversationState remains a backwards-compatible alias", () => {
  const messages = [{ id: "u1", role: "user", content: "必须保持兼容", createdAt: "2026-12-24T01:00:00.000Z" }];
  const alias = extractPinnedConversationState(messages);
  const direct = extractPinnedState(messages);
  assert.deepEqual(alias, direct);
  assert.ok(alias.text.includes("必须保持兼容"));
  // Explicit options object with maxChars is still honored.
  const tight = extractPinnedConversationState(messages, { maxChars: 120 });
  assert.ok(tight.text.length <= 120);
});

test("buildBudgetedChatWindow pins durable constraints, paths and IDs inside olderContextBlock within budget", () => {
  const base = new Date("2026-12-24T01:00:00.000Z").getTime();
  const messages = [
    {
      id: "u1",
      role: "user",
      content: "规则：禁止修改 server.mjs，必须保留所有导出。关键文件 /workspace/w9bots/gateway/sharedData.mjs",
      createdAt: new Date(base).toISOString(),
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `m${i}`,
      role: i % 2 ? "assistant" : "user",
      content: "填充内容".repeat(120),
      createdAt: new Date(base + (i + 1) * 1000).toISOString(),
    })),
    { id: "cur", role: "user", content: "继续", createdAt: new Date(base + 99999).toISOString() },
  ];
  const res = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    recentBudgetChars: 300,
    olderBudgetChars: 1200,
    maxRecentMessages: 3,
  });
  assert.equal(res.selectedMessages.at(-1).id, "cur");
  assert.ok(res.stats.olderCount >= 7);
  assert.ok(res.olderContextBlock.length <= 1200, `older block ${res.olderContextBlock.length} > 1200`);
  assert.ok(res.olderContextBlock.includes("【Pinned State / 固定约束】"));
  assert.ok(res.olderContextBlock.includes("禁止修改 server.mjs"));
  assert.ok(res.olderContextBlock.includes("sharedData.mjs"));
  assert.ok(res.olderContextBlock.includes("约束："));
  assert.equal(res.stats.olderChars, res.olderContextBlock.length);
  // Older turn lines are still present after the pinned block.
  assert.ok(res.olderContextBlock.includes("id=m5"));
  // Re-compressing the same older history pins the exact same constraint again.
  const again = buildBudgetedChatWindow(messages, {
    currentUserMsgId: "cur",
    recentBudgetChars: 300,
    olderBudgetChars: 1200,
    maxRecentMessages: 3,
  });
  assert.ok(again.olderContextBlock.includes("禁止修改 server.mjs"));
  assert.ok(again.olderContextBlock.includes("【Pinned State / 固定约束】"));
});

test("buildBudgetedChatWindow never emits a pinned block when the older budget is too small", () => {
  const messages = [
    { id: "u0", role: "user", content: "必须保留这个约束", createdAt: new Date().toISOString() },
    { id: "m1", role: "assistant", content: "a".repeat(500), createdAt: new Date().toISOString() },
    { id: "cur", role: "user", content: "继续", createdAt: new Date().toISOString() },
  ];
  const zero = buildBudgetedChatWindow(messages, { currentUserMsgId: "cur", recentBudgetChars: 100, olderBudgetChars: 0 });
  assert.equal(zero.olderContextBlock, "");
  const tiny = buildBudgetedChatWindow(messages, { currentUserMsgId: "cur", recentBudgetChars: 100, olderBudgetChars: 200 });
  assert.ok(tiny.olderContextBlock.length <= 200);
  assert.equal(tiny.olderContextBlock.includes("【Pinned State / 固定约束】"), false);
  assert.ok(tiny.olderContextBlock.includes("id=u0") || tiny.olderContextBlock.includes("id=m1"));
});

// ---------------------------------------------------------------------------
// Wave 2 / Slice W2 — older context block truncation near the 400-char window
// ---------------------------------------------------------------------------

test("W2 buildOlderContextBlock truncates within small remaining budgets without dropping older context prematurely", () => {
  const messages = [];
  for (let i = 0; i < 8; i++) {
    messages.push({
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: i === 6
        ? `LONG-${i} ` + "x".repeat(900) + ` TAIL-${i}`
        : `short older message ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    });
  }
  messages.push({ id: "cur", role: "user", content: "latest question", createdAt: new Date(Date.UTC(2026, 0, 1, 1)).toISOString() });

  for (const olderBudgetChars of [300, 420, 500, 760]) {
    const res = buildBudgetedChatWindow(messages, {
      currentUserMsgId: "cur",
      recentBudgetChars: 20,
      olderBudgetChars,
      maxRecentMessages: 1,
    });
    assert.ok(res.olderContextBlock.length <= olderBudgetChars, `budget ${olderBudgetChars}: ${res.olderContextBlock.length}`);
    assert.equal(res.stats.olderChars, res.olderContextBlock.length);
    assert.ok(res.olderContextBlock.includes("id=m6"), `budget ${olderBudgetChars} should include truncated newest older item`);
    assert.match(res.olderContextBlock, /id=m6\]/, "prefix with message id remains searchable");
    if (olderBudgetChars >= 420) {
      assert.ok(res.olderContextBlock.includes("TAIL-6") || res.olderContextBlock.includes("…") || res.olderContextBlock.includes("省略"));
    }
    // Every rendered older line must respect the per-line budget and no line may exceed total budget.
    for (const line of res.olderContextBlock.split("\n").slice(1)) {
      assert.ok(line.length <= Math.max(400, olderBudgetChars), `line too long: ${line.length}`);
    }
  }
});

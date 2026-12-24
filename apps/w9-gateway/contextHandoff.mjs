/**
 * W9Bots Gateway v2.7 — context handoff utilities.
 *
 * Pure, dependency-free helpers used to keep cross-model conversations coherent
 * within a character budget:
 *   - UTF-16 surrogate-safe slicing / head+tail excerpting
 *   - Rolling worker / routine digests (bounded count + bounded chars)
 *   - Budgeted recent chat window + compressed older context block
 *   - Cross-model switch detection + neutral handoff notice
 *   - Keyword / message-id search over older history (with redaction hook)
 *
 * Everything in this module is side-effect free: inputs are never mutated and
 * returned message objects are shallow clones.
 */

export const DEFAULT_RECENT_BUDGET_CHARS = 22000;
export const DEFAULT_OLDER_BUDGET_CHARS = 4000;
export const DEFAULT_MAX_SINGLE_MESSAGE_CHARS = 6000;
export const MAX_WORKER_DIGESTS = 12;
export const MAX_WORKER_DIGEST_ENTRY_CHARS = 600;
export const MAX_WORKER_DIGEST_TOTAL_CHARS = 4500;

const DEFAULT_MAX_RECENT_MESSAGES = 40;
const SEARCH_EXCERPT_ABSOLUTE_LIMIT = 2400;
const SEARCH_MIN_LIMIT = 1;
const SEARCH_MAX_LIMIT = 20;
const SEARCH_MIN_EXCERPT_CHARS = 8;
const SEARCH_MAX_EXCERPT_CHARS = 4000;
const HEAD_SHARE = 0.62;
const ELLIPSIS = "…";
const OMIT_MARKER_PLAIN = "\n[... 已省略中间内容 ...]\n";
const OMIT_MARKER_HEAD_MIN = 48;

const OLDER_CONTEXT_HEADER =
  "以下为更早的对话摘要（按时间从早到晚；需要原文时请用 search_history 按消息 id 检索）：";

const EVENT_KIND_LABELS = new Map([
  ["completed", "已完成"],
  ["failed", "失败"],
  ["interrupted", "已中断"],
  ["attention", "需关注"],
  ["needs_input", "待补充"],
  ["blocked", "阻塞"],
  ["working", "进行中"],
  ["progress", "进展"],
  ["cancelled", "已取消"],
  ["canceled", "已取消"],
  ["unknown", "事件"],
]);

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function toInteger(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toPositiveInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = toInteger(value, fallback);
  return n > 0 ? n : fallback;
}

function toNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = toInteger(value, fallback);
  return n >= 0 ? n : fallback;
}

function collapseWhitespace(value) {
  return String(value == null ? "" : value)
    .replace(/\s+/g, " ")
    .trim();
}

/** Collapse whitespace and clip to `maxChars` without leaving dangling surrogates. */
function clipOneLine(value, maxChars) {
  const s = collapseWhitespace(value);
  if (!s) return "";
  if (maxChars > 0 && s.length > maxChars) {
    return safeSliceUtf16(s, 0, maxChars).trim();
  }
  return s;
}

function formatClockTime(value) {
  if (value === undefined || value === null || value === "") return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function toIsoText(value) {
  if (typeof value === "string") return value;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return value === undefined || value === null ? "" : String(value);
}

// ---------------------------------------------------------------------------
// UTF-16 surrogate-safe slicing & excerpting
// ---------------------------------------------------------------------------

/**
 * Slice `str` from `start` to `end` (UTF-16 code units) without ever emitting a
 * lone surrogate.
 *
 * - If `start` lands on a low surrogate that is preceded by a high surrogate,
 *   `start` is pulled back by one unit so the complete surrogate pair is kept.
 * - If `end` lands right after a high surrogate that is followed by a low
 *   surrogate, `end` is pulled back by one unit so the dangling high surrogate
 *   is excluded.
 */
export function safeSliceUtf16(str, start = 0, end) {
  const s = str === undefined || str === null ? "" : String(str);
  const len = s.length;
  let a = Math.min(Math.max(toInteger(start, 0), 0), len);
  let b = Math.min(Math.max(toInteger(end, len), 0), len);
  if (b <= a) return "";

  if (a > 0 && a < len && isLowSurrogate(s.charCodeAt(a)) && isHighSurrogate(s.charCodeAt(a - 1))) {
    a -= 1;
  }
  if (b > a && b < len && isHighSurrogate(s.charCodeAt(b - 1)) && isLowSurrogate(s.charCodeAt(b))) {
    b -= 1;
  }
  if (b <= a) return "";
  return s.slice(a, b);
}

function buildOmissionMarker(msgId) {
  const id = collapseWhitespace(msgId).replace(/"/g, "'");
  if (!id) return OMIT_MARKER_PLAIN;
  return `\n[... 已省略中间内容，可用 search_history 按消息 ID "${id}" 检索全文 ...]\n`;
}

/**
 * Excerpt `text` so the result never exceeds `limit` UTF-16 code units.
 *
 * - Empty input or text already within `limit` is returned unchanged.
 * - `limit < 48`: head slice + "…".
 * - Otherwise: head (~62% of the remaining budget) + omission marker + tail
 *   (~38% of the remaining budget), guaranteed `<= limit` and surrogate-safe.
 */
export function historyExcerpt(text, limit, msgId = "") {
  const s = text === undefined || text === null ? "" : String(text);
  if (!s) return "";
  const lim = toInteger(limit, DEFAULT_MAX_SINGLE_MESSAGE_CHARS);
  if (lim <= 0) return "";
  if (s.length <= lim) return s;
  if (lim === 1) return ELLIPSIS;

  if (lim < OMIT_MARKER_HEAD_MIN) {
    const head = safeSliceUtf16(s, 0, lim - 1);
    const out = `${head}${ELLIPSIS}`;
    return out.length <= lim ? out : ELLIPSIS;
  }

  const marker = buildOmissionMarker(msgId);
  const remaining = lim - marker.length;
  if (remaining < 2) {
    // The omission marker alone cannot fit: degrade to a minimal head excerpt.
    const head = safeSliceUtf16(s, 0, lim - 1);
    const out = `${head}${ELLIPSIS}`;
    return out.length <= lim ? out : ELLIPSIS;
  }

  const headBudget = Math.floor(remaining * HEAD_SHARE);
  const head = safeSliceUtf16(s, 0, headBudget);
  const tailBudget = remaining - head.length;
  let tail = tailBudget > 0 ? safeSliceUtf16(s, s.length - tailBudget, s.length) : "";
  // safeSliceUtf16 may have pulled the tail start back over a complete
  // surrogate pair, making it one unit too long; drop that whole code point.
  while (tail.length > tailBudget) {
    const cp = tail.codePointAt(0);
    if (cp === undefined) {
      tail = "";
      break;
    }
    tail = tail.slice(cp > 0xffff ? 2 : 1);
  }

  return `${head}${marker}${tail}`;
}

// ---------------------------------------------------------------------------
// Rolling worker / routine digests
// ---------------------------------------------------------------------------

function normalizeDigestEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const reportId = clipOneLine(raw.reportId, 120);
  const workerTitle = clipOneLine(raw.workerTitle ?? raw.title, 120);
  const eventKind = clipOneLine(raw.eventKind, 32);
  const normalizedSummary = collapseWhitespace(raw.summary);
  const summary = normalizedSummary
    ? historyExcerpt(normalizedSummary, MAX_WORKER_DIGEST_ENTRY_CHARS)
    : "";
  const threadId = clipOneLine(raw.threadId, 80);
  const environmentId = clipOneLine(raw.environmentId, 80);
  const createdAt = clipOneLine(toIsoText(raw.createdAt), 40);
  if (!workerTitle && !summary) return null;
  return { reportId, workerTitle, eventKind, summary, threadId, environmentId, createdAt };
}

function digestCharCost(digest) {
  return digest.workerTitle.length + digest.summary.length;
}

function totalDigestChars(list) {
  let total = 0;
  for (const d of list) total += digestCharCost(d);
  return total;
}

/** Normalize, dedupe (keep newest occurrence per reportId) and trim to hard caps. */
function boundDigests(input) {
  const normalized = [];
  for (const item of Array.isArray(input) ? input : []) {
    const digest = normalizeDigestEntry(item);
    if (!digest) continue;
    if (digest.reportId) {
      const prevIdx = normalized.findIndex((d) => d.reportId === digest.reportId);
      if (prevIdx >= 0) normalized.splice(prevIdx, 1);
    }
    normalized.push(digest);
  }

  let start = Math.max(0, normalized.length - MAX_WORKER_DIGESTS);
  let total = 0;
  for (let i = start; i < normalized.length; i++) total += digestCharCost(normalized[i]);
  while (normalized.length - start > 1 && total > MAX_WORKER_DIGEST_TOTAL_CHARS) {
    total -= digestCharCost(normalized[start]);
    start += 1;
  }
  return normalized.slice(start);
}

/**
 * Append a digest entry to a rolling list. Pure: returns a new array and never
 * mutates `existingDigests`.
 *
 * `entry`: `{ reportId?, workerTitle, eventKind, summary, threadId?, environmentId?, createdAt? }`
 * - Entries with the same non-empty `reportId` are replaced (moved to newest).
 * - `summary` is normalized to a single line and trimmed via `historyExcerpt`.
 * - Keeps at most `MAX_WORKER_DIGESTS` newest entries, then drops oldest entries
 *   until `sum(workerTitle.length + summary.length) <= MAX_WORKER_DIGEST_TOTAL_CHARS`.
 */
export function appendWorkerDigest(existingDigests, entry) {
  const base = boundDigests(existingDigests);
  const incoming = normalizeDigestEntry(entry);
  if (!incoming) return base;

  let next = incoming.reportId ? base.filter((d) => d.reportId !== incoming.reportId) : base;
  next = [...next, incoming];

  if (next.length > MAX_WORKER_DIGESTS) {
    next = next.slice(next.length - MAX_WORKER_DIGESTS);
  }
  let total = totalDigestChars(next);
  let start = 0;
  while (next.length - start > 1 && total > MAX_WORKER_DIGEST_TOTAL_CHARS) {
    total -= digestCharCost(next[start]);
    start += 1;
  }
  return next.slice(start);
}

function formatDigestLine(digest) {
  const time = formatClockTime(digest.createdAt);
  const rawKind = digest.eventKind;
  const kind = rawKind ? EVENT_KIND_LABELS.get(rawKind.toLowerCase()) || rawKind : "";
  const tag = [time, kind].filter(Boolean).join(" | ");
  const title = digest.workerTitle || "后台任务";
  // historyExcerpt's omission marker contains newlines; flatten them so each digest stays one bullet line.
  const summary = digest.summary.replace(/\s*\n\s*/g, " ").trim();
  const body = summary ? `${title}：${summary}` : title;
  const meta = digest.threadId ? ` (threadId=${digest.threadId})` : "";
  return tag ? `- [${tag}] ${body}${meta}` : `- ${body}${meta}`;
}

/**
 * Format digests as concise Chinese markdown bullets for `buildSystemPrompt`:
 *   `- [HH:MM | 已完成] 任务标题：摘要 (threadId=...)`
 * Returns "" when there is nothing valid to show.
 */
export function formatWorkerDigestsForPrompt(digests) {
  const bounded = boundDigests(digests);
  if (bounded.length === 0) return "";
  return bounded.map(formatDigestLine).join("\n");
}

// ---------------------------------------------------------------------------
// Budgeted chat window
// ---------------------------------------------------------------------------

function normalizeChatMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const content = typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content);
    out.push({
      raw: m,
      id: m.id == null ? "" : String(m.id),
      role: typeof m.role === "string" ? m.role : m.role == null ? "" : String(m.role),
      content,
      model: typeof m.model === "string" ? m.model.trim() : "",
      createdAt: m.createdAt,
    });
  }
  return out;
}

function buildOlderContextBlock(olderItems, budgetChars) {
  if (!olderItems || olderItems.length === 0) return "";
  if (budgetChars <= OLDER_CONTEXT_HEADER.length + 1) return "";

  const usable = budgetChars - OLDER_CONTEXT_HEADER.length - 1;
  const lines = [];
  let used = 0;

  // Walk newest-first so the most recent older turns are kept when space is tight.
  for (let i = olderItems.length - 1; i >= 0; i--) {
    const item = olderItems[i];
    const time = formatClockTime(item.createdAt) || "--:--";
    const idLabel = clipOneLine(item.id, 80) || "-";
    const roleLabel = clipOneLine(item.role, 24) || "event";
    const prefix = `[${time} | ${roleLabel} | id=${idLabel}] `;
    const sep = lines.length > 0 ? 1 : 0;
    const avail = usable - used - sep;
    if (avail <= prefix.length + SEARCH_MIN_EXCERPT_CHARS) break;

    const text = collapseWhitespace(item.content);
    let line;
    let partial = false;
    if (prefix.length + text.length <= avail) {
      line = prefix + text;
    } else {
      const excerpt = historyExcerpt(text, avail - prefix.length, item.id);
      // Flatten the omission marker's newlines so the one-line-per-message format holds.
      line = `${prefix}${excerpt.replace(/\s*\n\s*/g, " ")}`;
      partial = true;
    }
    if (line.length > avail) line = safeSliceUtf16(line, 0, avail);
    if (!text) line = line.trimEnd();
    lines.push(line);
    used += sep + line.length;
    if (partial) break;
  }

  if (lines.length === 0) return "";
  lines.reverse(); // chronological order
  return `${OLDER_CONTEXT_HEADER}\n${lines.join("\n")}`;
}

function buildHandoffNotice(previousModel, chosenModel) {
  return (
    `【跨模型交接】本次对话此前的回复由 ${previousModel} 生成，当前由 ${chosenModel} 接手。` +
    `请直接基于上文自然延续对话：不要重新自我介绍，也不要复述或重复此前已经给出的内容，` +
    `保持既有语气、称呼与结论一致，直接回应用户最新的消息。`
  );
}

/**
 * Build a character-budgeted chat window from stored bot messages.
 *
 * Options:
 *   - chosenModel: model selected for the current turn (for cross-model switch detection)
 *   - currentUserMsgId: id of the current user message (always kept, prioritized);
 *     falls back to the last `role === "user"` message when omitted or not found
 *   - recentBudgetChars / olderBudgetChars / maxSingleMessageChars / maxRecentMessages
 *
 * Returns:
 *   - selectedMessages: chronological array of shallow-cloned messages (content may be excerpted)
 *   - olderContextBlock: compressed, searchable summary of earlier turns ("" when none)
 *   - switchedFromModel: previous assistant model when the model changed, else null
 *   - handoffNotice: neutral Chinese handoff instruction ("" when not switched)
 *   - stats: { totalMessages, selectedCount, olderCount, recentChars, olderChars }
 *     where recentChars is the summed content length of selectedMessages and
 *     olderChars is the length of olderContextBlock (both bounded by their budgets).
 */
export function buildBudgetedChatWindow(messages, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const chosenModel = typeof opts.chosenModel === "string" ? opts.chosenModel.trim() : "";
  const currentUserMsgId =
    opts.currentUserMsgId === undefined || opts.currentUserMsgId === null
      ? ""
      : String(opts.currentUserMsgId).trim();
  const recentBudgetChars = toPositiveInt(opts.recentBudgetChars, DEFAULT_RECENT_BUDGET_CHARS);
  const olderBudgetChars = toNonNegativeInt(opts.olderBudgetChars, DEFAULT_OLDER_BUDGET_CHARS);
  const maxSingleMessageChars = toPositiveInt(
    opts.maxSingleMessageChars,
    DEFAULT_MAX_SINGLE_MESSAGE_CHARS,
  );
  const maxRecentMessages = toPositiveInt(opts.maxRecentMessages, DEFAULT_MAX_RECENT_MESSAGES);

  const list = normalizeChatMessages(messages);
  const totalMessages = list.length;

  // Locate the current user message: explicit id first, otherwise the last user turn.
  let currentIdx = -1;
  if (currentUserMsgId) {
    for (let i = totalMessages - 1; i >= 0; i--) {
      if (list[i].id === currentUserMsgId) {
        currentIdx = i;
        break;
      }
    }
  }
  if (currentIdx < 0) {
    for (let i = totalMessages - 1; i >= 0; i--) {
      if (list[i].role === "user") {
        currentIdx = i;
        break;
      }
    }
  }

  // The current user message may exceed the recent budget slightly, but never absurdly.
  const currentHardCap = Math.max(recentBudgetChars, maxSingleMessageChars * 2);

  const picked = []; // { index, message } in reverse-chronological discovery order
  const pickedIdx = new Set();
  let recentChars = 0;
  let stopped = false;

  for (let cursor = totalMessages - 1; cursor >= 0; cursor--) {
    const item = list[cursor];

    if (cursor === currentIdx) {
      let content = item.content;
      if (content.length > currentHardCap) content = historyExcerpt(content, currentHardCap, item.id);
      picked.push({ index: cursor, message: { ...item.raw, content } });
      pickedIdx.add(cursor);
      recentChars += content.length;
      continue;
    }

    if (stopped) continue; // keep scanning only so the current user message can still be reached

    if (picked.length >= maxRecentMessages || recentChars >= recentBudgetChars) {
      stopped = true;
      continue;
    }

    let content = item.content;
    if (content.length > maxSingleMessageChars) {
      content = historyExcerpt(content, maxSingleMessageChars, item.id);
    }
    const remaining = recentBudgetChars - recentChars;
    if (content.length > remaining) {
      stopped = true;
      continue;
    }

    picked.push({ index: cursor, message: { ...item.raw, content } });
    pickedIdx.add(cursor);
    recentChars += content.length;
  }

  picked.sort((a, b) => a.index - b.index);

  // The current user message is included unconditionally, so it can push the
  // window one or more entries past maxRecentMessages when it is not the newest
  // message. Evict the oldest non-current entries to honor the count cap while
  // always keeping the current user message.
  while (picked.length > maxRecentMessages) {
    const evictPos = picked.findIndex((p) => p.index !== currentIdx);
    if (evictPos < 0) break;
    const [evicted] = picked.splice(evictPos, 1);
    pickedIdx.delete(evicted.index);
    recentChars -= evicted.message.content.length;
  }

  const selectedMessages = picked.map((p) => p.message);

  const olderItems = [];
  for (let i = 0; i < totalMessages; i++) {
    if (!pickedIdx.has(i)) olderItems.push(list[i]);
  }
  const olderContextBlock = buildOlderContextBlock(olderItems, olderBudgetChars);

  // Cross-model switch detection: latest assistant message carrying a model name.
  let previousModel = "";
  for (let i = totalMessages - 1; i >= 0; i--) {
    if (list[i].role === "assistant" && list[i].model) {
      previousModel = list[i].model;
      break;
    }
  }
  let switchedFromModel = null;
  let handoffNotice = "";
  if (chosenModel && previousModel && chosenModel.toLowerCase() !== previousModel.toLowerCase()) {
    switchedFromModel = previousModel;
    handoffNotice = buildHandoffNotice(previousModel, chosenModel);
  }

  return {
    selectedMessages,
    olderContextBlock,
    switchedFromModel,
    handoffNotice,
    stats: {
      totalMessages,
      selectedCount: selectedMessages.length,
      olderCount: olderItems.length,
      recentChars,
      olderChars: olderContextBlock.length,
    },
  };
}

// ---------------------------------------------------------------------------
// Older history search
// ---------------------------------------------------------------------------

function recencyValue(message, index) {
  if (message.createdAt instanceof Date) {
    const t = message.createdAt.getTime();
    if (Number.isFinite(t)) return t;
  }
  if (typeof message.createdAt === "string" && message.createdAt) {
    const t = Date.parse(message.createdAt);
    if (Number.isFinite(t)) return t;
  }
  return -Infinity;
}

function sliceSnippetWindow(text, firstIdx, firstLen, budget) {
  const len = text.length;
  const b = Math.max(1, Math.min(budget, len));
  let start;
  if (firstLen >= b) {
    start = firstIdx;
  } else {
    start = firstIdx - Math.floor((b - firstLen) / 2);
  }
  start = Math.max(0, Math.min(start, len - b));
  return { start, end: start + b };
}

/**
 * Extract a focused snippet of at most `maxChars` UTF-16 units around the first
 * match at `firstIdx` (token length `firstLen`). Surrogate-safe and bounded.
 */
function buildFocusedExcerpt(text, firstIdx, firstLen, maxChars) {
  const len = text.length;
  if (len <= maxChars) return text;
  if (maxChars <= 0) return "";
  const matchEnd = Math.min(len, firstIdx + Math.max(1, firstLen));

  let best = "";
  // Try the most generous ellipsis reserve first (2: both sides), then 1, then 0,
  // stopping as soon as the window contains the complete first match.
  for (let reserve = Math.min(2, maxChars - 1); reserve >= 0; reserve--) {
    const budget = Math.max(1, maxChars - reserve);
    const { start, end } = sliceSnippetWindow(text, firstIdx, firstLen, budget);

    // Move inward past any split surrogate pair (keeps the snippet within budget).
    let s = start;
    let e = end;
    if (s > 0 && s < len && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
      s += 1;
    }
    if (e > s && e < len && isHighSurrogate(text.charCodeAt(e - 1)) && isLowSurrogate(text.charCodeAt(e))) {
      e -= 1;
    }

    let snippet = text.slice(s, e);
    let prefix = s > 0 ? ELLIPSIS : "";
    let suffix = e < len ? ELLIPSIS : "";
    if (prefix.length + snippet.length + suffix.length > maxChars) suffix = "";
    if (prefix.length + snippet.length > maxChars) prefix = "";
    if (snippet.length > maxChars) snippet = safeSliceUtf16(snippet, 0, maxChars);
    const out = `${prefix}${snippet}${suffix}`;

    if (out.length <= maxChars && out.length > best.length) best = out;
    if (s <= firstIdx && e >= matchEnd && out.length <= maxChars) return out;
  }
  return best;
}

/**
 * Search stored bot messages by exact/substring message id or by whitespace
 * separated keywords (case-insensitive; works for Chinese substrings and
 * English words).
 *
 * Params: `{ query = "", messageId = "", limit = 8, maxExcerptChars = 800, redact = (s) => s }`
 * - `limit` is clamped to [1, 20], `maxExcerptChars` to [8, 4000].
 * - `redact` is applied to the full message content before matching/excerpting,
 *   so secrets can never leak through a snippet boundary.
 *
 * Returns `{ matches: [{ id, role, createdAt, model, excerpt, score }], totalMatched }`.
 */
export function searchBotHistory(messages, params = {}) {
  const p = params && typeof params === "object" ? params : {};
  const query = p.query === undefined || p.query === null ? "" : String(p.query).trim();
  const messageId = p.messageId === undefined || p.messageId === null ? "" : String(p.messageId).trim();
  const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(SEARCH_MIN_LIMIT, toInteger(p.limit, 8)));
  const maxExcerptChars = Math.min(
    SEARCH_MAX_EXCERPT_CHARS,
    Math.max(SEARCH_MIN_EXCERPT_CHARS, toInteger(p.maxExcerptChars, 800)),
  );
  const redact = typeof p.redact === "function" ? p.redact : (s) => s;
  const safeRedact = (s) => {
    const r = redact(s);
    return typeof r === "string" ? r : r === undefined || r === null ? "" : String(r);
  };

  const list = normalizeChatMessages(messages);

  // --- Exact / unique-substring message id lookup -------------------------
  if (messageId) {
    let target = list.find((m) => m.id === messageId);
    if (!target) {
      const needle = messageId.toLowerCase();
      const candidates = list.filter((m) => m.id && m.id.toLowerCase().includes(needle));
      if (candidates.length === 1) target = candidates[0];
    }
    if (!target) return { matches: [], totalMatched: 0 };
    const safeContent = safeRedact(target.content);
    const excerpt = historyExcerpt(safeContent, SEARCH_EXCERPT_ABSOLUTE_LIMIT, target.id);
    return {
      matches: [
        {
          id: target.id,
          role: target.role,
          createdAt: toIsoText(target.createdAt),
          model: target.model,
          excerpt,
          score: 1,
        },
      ],
      totalMatched: 1,
    };
  }

  // --- Keyword / phrase search -------------------------------------------
  const lowerQuery = query.replace(/\s+/g, " ").toLowerCase();
  if (!lowerQuery) return { matches: [], totalMatched: 0 };
  const tokens = Array.from(new Set(lowerQuery.split(" ").filter(Boolean)));
  const phrase = tokens.join(" ");

  const scored = [];
  list.forEach((message, index) => {
    const safeContent = safeRedact(message.content);
    if (!safeContent) return;
    const lower = safeContent.toLowerCase();
    let matched = 0;
    let firstIdx = -1;
    let firstLen = 0;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx < 0) continue;
      matched += 1;
      if (firstIdx < 0 || idx < firstIdx) {
        firstIdx = idx;
        firstLen = token.length;
      }
    }
    if (matched === 0) return;

    const phraseBonus =
      tokens.length > 1 && lower.replace(/\s+/g, " ").includes(phrase) ? tokens.length : 0;
    scored.push({
      message,
      index,
      safeContent,
      score: matched + phraseBonus,
      firstIdx,
      firstLen,
    });
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ta = recencyValue(a.message, a.index);
    const tb = recencyValue(b.message, b.index);
    if (ta !== tb) return tb - ta;
    return b.index - a.index;
  });

  const matches = scored.slice(0, limit).map((hit) => ({
    id: hit.message.id,
    role: hit.message.role,
    createdAt: toIsoText(hit.message.createdAt),
    model: hit.message.model,
    excerpt: buildFocusedExcerpt(hit.safeContent, hit.firstIdx, hit.firstLen, maxExcerptChars),
    score: hit.score,
  }));

  return { matches, totalMatched: scored.length };
}

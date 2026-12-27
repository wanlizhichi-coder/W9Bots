/**
 * W9Bots Gateway — unified memory bridge (JSON `bot.memory[]` ↔ SQLite `memory_facts`) and the
 * post-hoc "unfulfilled tool promise" detector.
 *
 * The bridge is deliberately defensive: `v3Memory` may be the real v3 memory engine
 * (`rememberFact` / `queryActiveFacts` / `getFact`), a thin adapter exposing
 * `addFact` / `removeFact` / `listFacts`, or `null` when the v3 runtime failed to boot. Every
 * function degrades gracefully to the legacy JSON mirror and never throws into request handling.
 */
import { redactSecretsText } from "./backgroundRuntime.mjs";

const MAX_LEGACY_MEMORY = 80;
const DEFAULT_FACT_LIMIT = 25;
const MAX_LIST_LIMIT = 1000;
/** CW-05: bounded pre-filter for combined prompt reads and legacy→v3 dedupe lookups. */
const COMBINED_FACTS_PREFILTER_LIMIT = 120;
const SYNC_EXISTING_PREFILTER_LIMIT = 120;

export function unifiedMemoryNamespace(botKey) {
  return `private:${String(botKey ?? "").trim()}`;
}

function clampLimit(value, fallback = DEFAULT_FACT_LIMIT) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(n)));
}

function cleanFactText(value) {
  let s = String(value ?? "").trim();
  if (!s) return "";
  s = s.replace(/^[-*•]\s+/, "").trim();
  const redacted = redactSecretsText(s);
  return String(redacted ?? "").trim();
}

function factTextOf(fact) {
  if (typeof fact === "string") return cleanFactText(fact);
  if (!fact || typeof fact !== "object") return "";
  return cleanFactText(fact.factText ?? fact.fact_text ?? fact.text ?? fact.content ?? fact.value ?? "");
}

function factIdOf(fact) {
  if (!fact || typeof fact !== "object") return "";
  return String(fact.id ?? fact.factId ?? fact.fact_id ?? "").trim();
}

function isThenable(value) {
  return Boolean(value && typeof value.then === "function");
}

/** Lists active facts from whichever v3 memory surface is available. Never throws. */
function listV3Facts(v3Memory, { botKey, query = "", limit = 100, prefilterLimit = 0 } = {}) {
  if (!v3Memory || typeof v3Memory !== "object") return [];
  const ns = unifiedMemoryNamespace(botKey);
  const lim = clampLimit(limit, 100);
  const q = String(query ?? "");
  const prefilter = Number.isFinite(Number(prefilterLimit)) && Number(prefilterLimit) > 0
    ? Math.min(MAX_LIST_LIMIT, Math.floor(Number(prefilterLimit)))
    : 0;
  try {
    if (typeof v3Memory.queryActiveFacts === "function") {
      const rows = v3Memory.queryActiveFacts({
        namespace: ns,
        query: q,
        limit: lim,
        ...(prefilter ? { prefilterLimit: prefilter } : {}),
      });
      if (!Array.isArray(rows)) return [];
      return rows.filter(
        (row) => row && typeof row === "object" && (row.status === undefined || row.status === "active"),
      );
    }
    if (typeof v3Memory.listFacts === "function") {
      const rows = v3Memory.listFacts({
        botKey: String(botKey ?? ""),
        namespace: ns,
        query: q,
        limit: lim,
        ...(prefilter ? { prefilterLimit: prefilter } : {}),
      });
      return Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object") : [];
    }
    if (typeof v3Memory.searchFacts === "function") {
      const rows = v3Memory.searchFacts({
        botKey: String(botKey ?? ""),
        namespace: ns,
        query: q,
        limit: lim,
        ...(prefilter ? { prefilterLimit: prefilter } : {}),
      });
      return Array.isArray(rows) ? rows.filter((row) => row && typeof row === "object") : [];
    }
  } catch {
    return [];
  }
  return [];
}

function addV3Fact(v3Memory, { botKey, factText, sourceRef = "" }) {
  const unavailable = { ok: false, available: false, id: null, deduped: false };
  if (!v3Memory || typeof v3Memory !== "object") return unavailable;
  const key = String(botKey ?? "").trim();
  if (!key) return unavailable;
  const ref = String(sourceRef || "w9bots:unified_memory").trim().slice(0, 200);
  try {
    if (typeof v3Memory.addFact === "function") {
      const res = v3Memory.addFact({
        botKey: key,
        namespace: unifiedMemoryNamespace(key),
        factText,
        sourceRef: ref,
      });
      if (isThenable(res)) return { ...unavailable, available: true, error: "async_v3_memory_unsupported" };
      return {
        ok: true,
        available: true,
        id: String(res?.id ?? res?.factId ?? res?.fact_id ?? "").trim() || null,
        deduped: res?.deduped === true,
      };
    }
    if (typeof v3Memory.rememberFact === "function") {
      const res = v3Memory.rememberFact({
        namespace: unifiedMemoryNamespace(key),
        visibility: "private",
        subject: "用户",
        predicate: "长期事实",
        value: factText.slice(0, 300),
        factText,
        sourceType: "unified_memory",
        sourceRef: ref,
        botKey: key,
      });
      if (isThenable(res)) return { ...unavailable, available: true, error: "async_v3_memory_unsupported" };
      return {
        ok: true,
        available: true,
        id: String(res?.id ?? "").trim() || null,
        deduped: res?.deduped === true,
      };
    }
  } catch (err) {
    return {
      ...unavailable,
      available: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  return unavailable;
}

function softExpireFactRowSql(v3Memory, { botKey, factId }) {
  const db = v3Memory?.store?.db;
  const withWriteTx = v3Memory?.store?.withWriteTx;
  if (!db || typeof db.prepare !== "function" || typeof withWriteTx !== "function") return false;
  const nowIso = new Date().toISOString();
  const ns = unifiedMemoryNamespace(botKey);
  const upd = db.prepare(
    "UPDATE memory_facts SET status = 'expired', expired_at = ?, updated_at = ? WHERE id = ? AND namespace = ? AND status = 'active'",
  );
  if (typeof upd?.run !== "function") return false;
  const info = withWriteTx(() => upd.run(nowIso, nowIso, String(factId), ns));
  const changes = Number(info?.changes ?? info);
  return Number.isFinite(changes) ? changes > 0 : true;
}

function removeV3Facts(v3Memory, { botKey, factId = "", factText = "" }) {
  const unavailable = { ok: false, available: false, removed: 0, removedIds: [], skipped: "v3_memory_unavailable" };
  if (!v3Memory || typeof v3Memory !== "object") return unavailable;
  const key = String(botKey ?? "").trim();
  const ns = unifiedMemoryNamespace(key);
  const targetText = cleanFactText(factText);
  const wantedIds = [];
  const pushId = (id) => {
    const clean = String(id ?? "").trim();
    if (clean && !wantedIds.includes(clean)) wantedIds.push(clean);
  };
  if (factId) pushId(factId);

  // Resolve ids by exact fact text when the caller only knows the text (e.g. bot.memory[] entry).
  if (targetText) {
    try {
      if (typeof v3Memory.queryActiveFacts === "function") {
        const rows = v3Memory.queryActiveFacts({ namespace: ns, query: targetText, limit: 200 });
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (factTextOf(row) === targetText) pushId(factIdOf(row));
          }
        }
      } else if (typeof v3Memory.listFacts === "function") {
        const rows = v3Memory.listFacts({ botKey: key, namespace: ns, query: targetText, limit: 200 });
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (factTextOf(row) === targetText) pushId(factIdOf(row));
          }
        }
      }
    } catch {
      // best-effort id resolution
    }
  }

  const removedIds = [];
  let unsupported = false;
  let anyAvailable = false;
  const attempt = (id) => {
    try {
      if (typeof v3Memory.removeFact === "function") {
        anyAvailable = true;
        const r = v3Memory.removeFact(id, { botKey: key, namespace: ns });
        if (isThenable(r)) return "async";
        return r === false ? "fail" : "ok";
      }
      if (typeof v3Memory.deleteFact === "function") {
        anyAvailable = true;
        const r = v3Memory.deleteFact(id);
        if (isThenable(r)) return "async";
        return r === false ? "fail" : "ok";
      }
      if (typeof v3Memory.retractFact === "function") {
        anyAvailable = true;
        const r = v3Memory.retractFact({ factId: id, botKey: key, namespace: ns, reason: "unified_memory_remove" });
        if (isThenable(r)) return "async";
        return r === false ? "fail" : "ok";
      }
      if (v3Memory?.store?.db && typeof v3Memory?.store?.withWriteTx === "function") {
        anyAvailable = true;
        return softExpireFactRowSql(v3Memory, { botKey: key, factId: id }) ? "ok" : "fail";
      }
    } catch {
      return "fail";
    }
    unsupported = true;
    return "unsupported";
  };

  for (const id of wantedIds) {
    const outcome = attempt(id);
    if (outcome === "ok") removedIds.push(id);
    if (outcome === "async" || outcome === "unsupported") break;
  }

  if (unsupported && removedIds.length === 0) {
    return { ...unavailable, available: false };
  }
  return {
    ok: removedIds.length > 0,
    available: anyAvailable,
    removed: removedIds.length,
    removedIds,
    ...(removedIds.length === 0 && wantedIds.length > 0 ? { skipped: "not_found_or_unsupported" } : {}),
  };
}

/**
 * Idempotently mirrors legacy JSON `bot.memory[]` entries into v3 `memory_facts`.
 * Returns `{ ok, available, total, synced, added, deduped, failed, skipped? }`.
 */
export function syncLegacyMemoryToV3Facts(botKey, memoryList, v3Memory) {
  const key = String(botKey ?? "").trim();
  const list = Array.isArray(memoryList) ? memoryList : [];
  const texts = [];
  const seen = new Set();
  for (const item of list) {
    const text = factTextOf(item);
    if (text && !seen.has(text)) {
      seen.add(text);
      texts.push(text);
    }
  }
  const available = Boolean(
    key &&
      v3Memory &&
      typeof v3Memory === "object" &&
      (typeof v3Memory.addFact === "function" || typeof v3Memory.rememberFact === "function"),
  );
  if (!available) {
    return {
      ok: false,
      available: false,
      total: texts.length,
      synced: 0,
      added: 0,
      deduped: 0,
      failed: 0,
      skipped: "v3_memory_unavailable",
    };
  }
  const existing = new Set(
    listV3Facts(v3Memory, { botKey: key, limit: SYNC_EXISTING_PREFILTER_LIMIT })
      .map(factTextOf)
      .filter(Boolean),
  );
  let added = 0;
  let deduped = 0;
  let failed = 0;
  for (const text of texts) {
    if (existing.has(text)) {
      deduped += 1;
      continue;
    }
    const res = addV3Fact(v3Memory, { botKey: key, factText: text, sourceRef: "legacy:bot.memory" });
    if (res.ok) {
      existing.add(text);
      if (res.deduped) deduped += 1;
      else added += 1;
    } else {
      failed += 1;
    }
  }
  return {
    ok: failed === 0,
    available: true,
    total: texts.length,
    synced: added + deduped,
    added,
    deduped,
    failed,
  };
}

// CW-05: hot-path incremental sync cache. Keyed per v3 memory surface (WeakMap → no retention leak)
// and per botKey, storing the last synced legacy-memory signature plus an optional file mtimeMs.
const legacySyncCacheByMemory = new WeakMap();
const LEGACY_SYNC_CACHE_MAX_BOTS = 2000;

function legacyMemorySignature(memoryList) {
  const list = Array.isArray(memoryList) ? memoryList : [];
  const seen = new Set();
  for (const item of list) {
    const text = factTextOf(item);
    if (text) seen.add(text);
  }
  return [...seen].join("\u0000");
}

/**
 * Cached wrapper around {@link syncLegacyMemoryToV3Facts} for `/chat` and room-wakeup hot paths.
 * Skips the v3 `memory_facts` listing/inserts entirely when the legacy memory content (and, when
 * supplied, the source file `mtimeMs`) is unchanged since the last successful sync. Pass
 * `dirty: true` (or change `mtimeMs`/content) to force a re-sync.
 */
export function syncLegacyMemoryToV3FactsCached(botKey, memoryList, v3Memory, { mtimeMs = null, dirty = false } = {}) {
  const key = String(botKey ?? "").trim();
  const available = Boolean(
    key &&
      v3Memory &&
      typeof v3Memory === "object" &&
      (typeof v3Memory.addFact === "function" || typeof v3Memory.rememberFact === "function"),
  );
  if (!available) return syncLegacyMemoryToV3Facts(key, memoryList, v3Memory);
  const signature = legacyMemorySignature(memoryList);
  const mtime = Number.isFinite(Number(mtimeMs)) && mtimeMs !== null ? Number(mtimeMs) : null;
  let cache = legacySyncCacheByMemory.get(v3Memory);
  if (!cache) {
    cache = new Map();
    legacySyncCacheByMemory.set(v3Memory, cache);
  }
  const prev = cache.get(key);
  const total = signature ? signature.split("\u0000").length : 0;
  // Content signature is authoritative; `mtimeMs` is recorded as a cheap dirtiness hint so a
  // later caller can pass `dirty: true` when the backing file changed without a content diff.
  const hit = !dirty && prev && prev.signature === signature;
  if (hit) {
    if (mtime !== null) prev.mtimeMs = mtime;
    return {
      ok: true,
      available: true,
      total,
      synced: total,
      added: 0,
      deduped: total,
      failed: 0,
      cached: true,
      skipped: "cache_hit",
    };
  }
  const result = syncLegacyMemoryToV3Facts(key, memoryList, v3Memory);
  if (result.ok) {
    cache.delete(key);
    cache.set(key, { signature, mtimeMs: mtime });
    while (cache.size > LEGACY_SYNC_CACHE_MAX_BOTS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return { ...result, cached: false };
}

/** Test/diagnostic helper: drops cached sync state for one v3 memory surface (or all). */
export function resetLegacyMemorySyncCache(v3Memory = null) {
  if (v3Memory && typeof v3Memory === "object") legacySyncCacheByMemory.delete(v3Memory);
}

/**
 * Writes a fact into v3 `memory_facts` and mirrors it into `bot.memory[]`.
 * `bot` is mutated in place when provided; callers persist the bot record afterwards.
 */
export function addUnifiedMemoryFact(botKey, factText, { sourceRef = "", v3Memory = null, bot = null } = {}) {
  const clean = cleanFactText(factText);
  if (!clean) {
    return {
      ok: false,
      factText: "",
      id: null,
      mirrored: false,
      v3: { ok: false, available: false, id: null, deduped: false },
    };
  }
  const v3 = addV3Fact(v3Memory, { botKey, factText: clean, sourceRef });
  let mirrored = false;
  let hasLegacyMirror = false;
  if (bot && Array.isArray(bot.memory)) {
    hasLegacyMirror = true;
    if (!bot.memory.map(cleanFactText).includes(clean)) {
      bot.memory.push(clean);
      mirrored = true;
    }
    if (bot.memory.length > MAX_LEGACY_MEMORY) {
      bot.memory = bot.memory.slice(-MAX_LEGACY_MEMORY);
    }
  }
  return {
    ok: Boolean(v3.ok || hasLegacyMirror),
    factText: clean,
    id: v3.id || null,
    mirrored,
    v3,
  };
}

/**
 * Removes a fact from v3 `memory_facts` and from `bot.memory[]` by `factId`, `index` and/or
 * `factText`. Any combination is accepted; missing coordinates are resolved from the other side.
 */
export function removeUnifiedMemoryFact(botKey, { factId = "", index = null, factText = "", v3Memory = null, bot = null } = {}) {
  let targetText = cleanFactText(factText);
  const targetId = String(factId ?? "").trim();
  let removedFromLegacy = 0;

  if (bot && Array.isArray(bot.memory)) {
    const idxNum = typeof index === "number" ? index : typeof index === "string" && /^\d+$/.test(index.trim()) ? Number(index.trim()) : NaN;
    if (Number.isInteger(idxNum) && idxNum >= 0 && idxNum < bot.memory.length) {
      const atIndex = cleanFactText(bot.memory[idxNum]);
      if (!targetText) targetText = atIndex;
      bot.memory.splice(idxNum, 1);
      removedFromLegacy += 1;
    }
    if (targetText) {
      const before = bot.memory.length;
      bot.memory = bot.memory.filter((entry) => cleanFactText(entry) !== targetText);
      removedFromLegacy += before - bot.memory.length;
    }
  }

  // Resolve the fact text from v3 when the caller only supplied an id (keeps both sides aligned).
  if (!targetText && targetId) {
    try {
      if (typeof v3Memory?.getFact === "function") {
        const row = v3Memory.getFact(targetId);
        if (row) targetText = factTextOf(row);
      }
      if (!targetText) {
        const hit = listV3Facts(v3Memory, { botKey, limit: MAX_LIST_LIMIT }).find((row) => factIdOf(row) === targetId);
        if (hit) targetText = factTextOf(hit);
      }
    } catch {
      // best-effort lookup
    }
    if (targetText && bot && Array.isArray(bot.memory)) {
      const before = bot.memory.length;
      bot.memory = bot.memory.filter((entry) => cleanFactText(entry) !== targetText);
      removedFromLegacy += before - bot.memory.length;
    }
  }

  const v3 = removeV3Facts(v3Memory, { botKey, factId: targetId, factText: targetText });
  return {
    ok: Boolean(removedFromLegacy > 0 || v3.removed > 0),
    factText: targetText,
    removedFromLegacy,
    removedFromV3: v3.removed,
    removedIds: v3.removedIds,
    v3,
  };
}

/**
 * Prompt-facing combined memory read (v3 `memory_facts` + legacy `bot.memory[]` fallback).
 * CW-05: the v3 side is always pre-filtered with a bounded `LIMIT 120` so prompt assembly never
 * scans or materialises an unbounded fact table; the returned list is still capped at `limit`.
 */
export function queryCombinedFacts(botKey, { query = "", v3Memory = null, bot = null, limit = DEFAULT_FACT_LIMIT } = {}) {
  const lim = Math.max(1, Math.min(100, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : DEFAULT_FACT_LIMIT));
  const prefilterLimit = Math.max(lim, COMBINED_FACTS_PREFILTER_LIMIT);
  const out = [];
  const seen = new Set();
  const rows = listV3Facts(v3Memory, {
    botKey,
    query: String(query ?? ""),
    limit: lim,
    prefilterLimit,
  });
  for (const row of rows) {
    const text = factTextOf(row);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= lim) break;
  }
  if (out.length > 0) return out;
  const legacy = Array.isArray(bot?.memory) ? bot.memory : [];
  for (const item of legacy) {
    const text = factTextOf(item);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out.slice(-lim);
}

/**
 * Prompt-facing unified memory read: prefers active facts from v3 `memory_facts` (relevance /
 * freshness ordered by the memory engine), and falls back smoothly to legacy `bot.memory[]`.
 * Returns `string[]` (redacted fact texts), capped at `limit`.
 */
export function getUnifiedMemoryForPrompt(botKey, { query = "", v3Memory = null, bot = null, limit = DEFAULT_FACT_LIMIT } = {}) {
  return queryCombinedFacts(botKey, { query, v3Memory, bot, limit });
}

// ---------------------------------------------------------------------------
// Unfulfilled tool-promise detector (P0-3 guard, strictly conservative)
// ---------------------------------------------------------------------------

const USER_NEGATED_ACTION_RE =
  /(不用|不要|别|无需|不必|不需要)\s*(帮我|你|您)?\s*(去|来)?\s*(查|看|改|写|跑|运行|执行|派|动手|操作|处理|弄|搞)/;

// Pure non-action asks (translation / polish / naming / explaining a word / tidying up one's own
// thoughts) never require tools. W1: "帮我整理一下思路" style concept asks must never trip the guard.
const PURE_NON_ACTION_USER_RE =
  /^(请|麻烦你?|帮我|给我|帮忙)?\s*(把|将)?\s*(翻译|译成|翻译成|润色|改写|扩写|缩写|精简一下|校对|起个名|取个名|解释一下(这个)?(词|概念|成语|术语)|这个词是什么意思|(整理|梳理|归纳|总结|概括)(一下)?\s*(我的)?\s*(思路|想法|提纲|笔记|逻辑|要点|观点|这段话|这段文字|这篇文章))/;

const USER_ACTION_INTENT_RE = new RegExp(
  [
    "查文件",
    "查代码",
    "查看文件",
    "看文件",
    "读文件",
    "搜代码",
    "搜索",
    "搜一下",
    "查一下",
    "查下",
    "查查",
    "查看",
    "查看状态",
    "看状态",
    "看下状态",
    "状态如何",
    "什么状态",
    "进度如何",
    "进度怎么样",
    "改代码",
    "改一下",
    "修改",
    "修复",
    "修一下",
    "修好",
    "跑测试",
    "跑一下",
    "运行测试",
    "执行测试",
    "跑个测试",
    "查日志",
    "看日志",
    "翻一下日志",
    "日志",
    "派后台",
    "派给后台",
    "交给后台",
    "后台执行",
    "后台跑",
    "在后台",
    "建文件",
    "新建文件",
    "创建文件",
    "建个文件",
    "提\\s*PR",
    "提PR",
    "开\\s*PR",
    "创建\\s*PR",
    "pull\\s*request",
    "重启",
    "排查",
    "定位问题",
    "定位一下",
    "部署",
    "提交代码",
    "推送",
    "拉取",
    "检查日志",
    "调研",
    "分析日志",
    "统计一下",
    "生成报告",
    "整理文件",
    "整理仓库",
    "清理",
    "安装",
    "更新依赖",
    "查看仓库",
    "看下仓库",
    "帮我看",
    "帮我查",
    "帮我改",
    "帮我跑",
    "帮我修",
    "帮我建",
    "帮我创建",
    "帮我部署",
    "帮我重启",
    "帮我排查",
    "帮我找",
    "帮我搜",
    "帮我确认一下",
    "开个线程",
    "派发",
    "派个后台",
    "启动服务",
    "启动一下后台",
    "跑起来",
    "看下代码",
    "看下文件",
    "看下日志",
    "读一下",
    "处理这个文件",
    "处理这个报错",
    "处理这个任务",
    "去查",
    "去改",
    "去跑",
    "去修",
    "去处理",
  ].join("|"),
);

const USER_ACTION_INTENT_EN_RE =
  /\b(check|look\s+into|inspect|debug|fix|run\s+(the\s+)?(tests?|build|script)|restart|deploy|dispatch|create\s+(a\s+)?file|open\s+(a\s+)?pr|pull\s+request|investigate|search|find\s+the\s+file|read\s+the\s+file|edit\s+the\s+file|review\s+the\s+code)\b/i;

// Explicit refusals / "you do it yourself" hints are honest, never a promise.
const ASSISTANT_INABILITY_RE =
  /(无法|不能|没法|没办法|做不到|不具备|没有权限|没有能力|没有工具|不方便)\s*(去|帮你|给你|替你|为你)?\s*(直接)?\s*(执行|操作|访问|查看|读取|修改|运行|测试|帮你|为你|替你做|处理|派发|启动|创建|提交|部署|重启|查|看|改|跑)/;
const ASSISTANT_MANUAL_HINT_RE = /(请|需要|麻烦)\s*(你|您)\s*(自己|手动|亲自|在本地|在终端|到\s*T3)/;
const ASSISTANT_SELF_INABILITY_RE = /^(抱歉|对不起|很抱歉)?[，,\s]*(我)?(现在|暂时)?(无法|不能|没法|做不到)/;

// W1: strong, concrete execution verbs only. Broad verbs ("整理/处理/检查/确认/更新") were removed
// because replies like "我这边先整理一下：…" / "现在检查一下：…" are ordinary explanations, not
// promises to run a tool.
const ACTION_VERB = "查|改|写|跑|运行|测|修|排查|定位|重启|创建|新建|建|提|开|派|启动|搜|找|拉取|推送|提交|部署|安装|清理|统计|生成|调研";
const LOOK_TARGET = "文件|代码|日志|状态|仓库|机器|本机|目录|配置|服务|进程|端口|报错|错误|测试|页面|结果|进度";

const ASSISTANT_PROMISE_PATTERNS = [
  // "我先去查…" / "我这就改代码" / "我现在去跑测试" (concrete execution verbs only)
  new RegExp(
    `(我|这边)\\s*(先|马上|立刻|这就|现在|现在就|稍后|待会|待会儿|先去|这就去|马上来|先来)\\s*(去|来)?\\s*(帮你|给你|替你|为你)?\\s*(${ACTION_VERB})`,
  ),
  // "我马上去看本机" / "我先看一下日志文件" — 看 must target a concrete artifact, so an
  // explanatory "我来看一下你的问题：…" never triggers.
  new RegExp(
    `(我|这边)\\s*(先|马上|立刻|这就|现在|现在就|稍后|待会|待会儿)?\\s*(去|来)?\\s*(帮你|给你|替你|为你)?\\s*看(一下|下|看)?\\s*(${LOOK_TARGET})`,
  ),
  // "我去查…" / "我来改…" / "我去定位仓库" / "我去看下日志"
  new RegExp(
    `(我|这边)\\s*(去|来)\\s*(查|搜|找|翻|读|跑|改|修|排查|定位|重启|部署|建|创建|提|派|启动|看(一下|下)?\\s*(${LOOK_TARGET}))`,
  ),
  // "我帮你查一下" / "我给你跑一下测试" / "替你排查一下"
  /(我|这边)\s*(帮你|给你|替你|为你)\s*(查|跑|改|修|排查|定位|重启|建|创建|提|派|启动|搜|找|拉取|推送|提交|部署|安装|清理)/,
  // "我先让后台…" / "这边马上安排主线程…"
  /(我|这边)\s*(先|马上|立刻|这就|现在|现在就)?\s*(让|叫|安排|交给|派给|发给|转给)\s*(后台|主线程|子代理|子智能体)/,
  // "已经派给后台" / "已交给主线程"
  /(已经|已)\s*(派给|交给|发给|转给|提交给|安排给)\s*(后台|主线程|子智能体|子代理)/,
  // "正在后台帮你查" / "已在后台跑测试"
  /(正在|已|已经)\s*(在)?\s*后台\s*(帮你|给你|为你|替你)?\s*(查|看|改|跑|运行|修|排查|定位|处理|执行|分析)/,
  // "后台正在帮你查" / "主线程已经在跑"
  /(后台|主线程)\s*(正在|已经在|已)\s*(帮你|给你|为你|替她|替你)?\s*(查|看|改|跑|运行|修|排查|定位|处理|执行)/,
  // "这就查" / "马上跑" (imperative-commitment without leading 我; broad "处理/检查" removed)
  /(这就|马上|立刻|现在)\s*(去|来)?\s*(查|改|跑|运行|修|排查|定位|重启|建|提|派|启动)/,
  // "让我查一下" / "我先跑一下" / "我来改一下" (concrete action verbs only — "我来看一下…" excluded)
  new RegExp(`(让我|我先|我来)\\s*(去|来)?\\s*(${ACTION_VERB})(一下|下|看看|看下|一查|查下|改下|跑下)`),
  /\b(i'?ll|i will|i'?m going to|let me)\s+(check|look|inspect|run|fix|debug|investigate|search|find|dispatch|restart|deploy|create|update|open)\b/i,
  /\b(already|just)\s+(dispatched|sent|handed|delegated)\b/i,
  /\b(working on it|on it now|running (it|this) in the background)\b/i,
];

/**
 * W1: an assistant reply that already contains a fenced code block, a multi-item step list, or
 * explicit step markers is a real answer — not an empty promise — even if it also says "我先看…".
 */
function assistantAlreadyAnswered(assistant) {
  if (assistant.includes("```")) return true;
  const listItems = assistant.match(/(^|\n)\s*(?:[-*•]|\d+[.、)]|[①②③④⑤⑥⑦⑧⑨])\s+\S/g);
  if (listItems && listItems.length >= 2) return true;
  if (/(^|\n)\s*(?:第[一二三四1-4]步|步骤\s*[一二三四1-4]|Step\s*[1-4]\b)/i.test(assistant)) return true;
  if (/首先[，,：:\s][\s\S]*其次[，,：:\s][\s\S]*最后/.test(assistant)) return true;
  return false;
}

/**
 * Detects the "empty promise" failure mode: the user clearly asked for a real action (check a
 * file, edit code, run tests, read logs, dispatch to background, …), the model emitted ZERO tool
 * calls, yet its reply promised "我去查 / 我先让后台 / 已经派给后台 / 正在后台帮你 …".
 *
 * Strictly conservative: pure chit-chat, concept Q&A (incl. "帮我整理一下思路"), translation /
 * writing, replies that already contain a substantive answer / steps / code block, negated
 * requests ("不用查"), and honest "无法执行" replies all return `false`.
 */
export function detectUnfulfilledToolPromise({ userText, assistantText, toolCallCount = 0 } = {}) {
  if (Number(toolCallCount) > 0) return false;
  const user = String(userText ?? "").trim();
  const assistant = String(assistantText ?? "").trim();
  if (!user || !assistant) return false;
  // Already contains the honest fallback notice → never retrigger.
  if (assistant.includes("刚才尚未触发后台派发")) return false;

  // --- user side: must carry explicit action / background intent ---
  if (PURE_NON_ACTION_USER_RE.test(user)) return false;
  if (USER_NEGATED_ACTION_RE.test(user)) return false;
  const hasIntent = USER_ACTION_INTENT_RE.test(user) || USER_ACTION_INTENT_EN_RE.test(user);
  if (!hasIntent) return false;

  // --- assistant side: explicit inability / manual hint → honest, not a promise ---
  if (
    ASSISTANT_INABILITY_RE.test(assistant) ||
    ASSISTANT_MANUAL_HINT_RE.test(assistant) ||
    ASSISTANT_SELF_INABILITY_RE.test(assistant)
  ) {
    return false;
  }

  // --- assistant side: a substantive answer / steps / code block is not an empty promise ---
  if (assistantAlreadyAnswered(assistant)) return false;

  // Only inspect the first ~1200 chars (where promises live) plus the last line to stay strict.
  const promiseSurface = assistant.length > 1200 ? `${assistant.slice(0, 1200)}\n${assistant.slice(-300)}` : assistant;
  for (const pattern of ASSISTANT_PROMISE_PATTERNS) {
    const m = pattern.exec(promiseSurface);
    if (!m) continue;
    // "让我查一下" style matches inside a generic explanation are fine; a hit is a promise.
    return true;
  }
  return false;
}

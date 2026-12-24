/**
 * W9Bots Gateway background runtime helpers.
 * Clean-room, dependency-free ESM implementation for low-cost background work.
 */

export const DEFAULT_BACKGROUND_MODEL = "gpt-6.2-sol";

const SOL_MODELS = new Set(["gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-luna"]);
const DISALLOWED_MODELS = new Set([
  "claude-fable-5-2",
  "claude-fable-5.2",
  "fable-5-2",
  "fable-5.2",
  "fable",
]);

/** Match the gateway's model policy, including provider-qualified names. */
export function isDisallowedModel(model) {
  if (!model || typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase();
  const base = normalized.includes("/") ? normalized.split("/").at(-1) : normalized;
  return (
    DISALLOWED_MODELS.has(normalized) ||
    DISALLOWED_MODELS.has(base) ||
    base.startsWith("claude-fable-5-2") ||
    base.startsWith("claude-fable-5.2") ||
    normalized.includes("fable 5.2") ||
    normalized.includes("fable-5-2") ||
    normalized.includes("fable-5.2")
  );
}

/**
 * Choose the model used for background synthesis and memory review.
 * An explicit override may intentionally select any allowed model.
 */
export function selectBackgroundModel(mainModel, opts = {}) {
  void mainModel;
  const hasOverride = Object.prototype.hasOwnProperty.call(opts || {}, "overrideModel");
  const envObject = opts && opts.env && typeof opts.env === "object" ? opts.env : undefined;
  const candidate = hasOverride
    ? opts.overrideModel
    : envObject && Object.prototype.hasOwnProperty.call(envObject, "W9_BACKGROUND_MODEL")
      ? envObject.W9_BACKGROUND_MODEL
      : process.env.W9_BACKGROUND_MODEL;
  const model = typeof candidate === "string" ? candidate.trim() : "";
  if (!model || isDisallowedModel(model)) return DEFAULT_BACKGROUND_MODEL;
  return model;
}

export function backgroundRequestOptions(model) {
  return SOL_MODELS.has(typeof model === "string" ? model.trim().toLowerCase() : "")
    ? { reasoning_effort: "none" }
    : {};
}

function looksLikePlaceholder(value) {
  const normalized = value.trim().toLowerCase();
  return (
    /^(?:your|my|the|a|an|replace|insert|put|enter|example|sample|dummy|change)[_-]?(?:api[_-]?key|token|secret|password)?$/.test(normalized) ||
    /^(?:redacted|removed|none|null|undefined|<[^>]+>|\*{3,}|x{3,})$/.test(normalized) ||
    /^(?:your_api_key|your-token|your-token-here|your-secret|your_password)$/.test(normalized)
  );
}

function looksHighEntropy(value) {
  return value.length >= 12 && !looksLikePlaceholder(value);
}

/** Redact known credential forms without touching ordinary prose, URLs, or e-mail addresses. */
export function redactSecretsText(text) {
  if (typeof text !== "string") return "";
  let output = text;

  output = output.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED PRIVATE KEY]",
  );
  output = output.replace(/\bBearer\s+[^\s,;]+={0,}/gi, (match) => {
    const token = match.replace(/^Bearer\s+/i, "").trim();
    return token.length >= 16 ? "Bearer [REDACTED]" : match;
  });
  output = output.replace(/(?<![A-Za-z0-9_/:])(?:sk-proj-|sk-ant-|sk-)[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])(?:ghp_|gho_|ghu_|ghs_|ghr_)[A-Za-z0-9_]{10,}\b/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])github_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])xox[baprs]-[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])AIza[0-9A-Za-z_-]{20,}(?=$|[^0-9A-Za-z_-])/g, "[REDACTED]");
  output = output.replace(/(?<![A-Za-z0-9_/:])AKIA[0-9A-Z]{16}\b/g, "[REDACTED]");

  // Assignment values stop at common separators. The placeholder and entropy checks
  // keep examples and ordinary URL/query prose intact.
  output = output.replace(
    /(^|[\s?&;,({[])(api[_-]?key|token|secret|password)\s*=\s*(["']?)([^\s&;,)}\]"']+)\3/gi,
    (match, prefix, key, quote, value) =>
      looksHighEntropy(value) ? `${prefix}${key}=${quote}[REDACTED]${quote}` : match,
  );
  return output;
}

function stripOuterBackticks(value) {
  let current = value.trim();
  let changed = true;
  while (changed && current.length >= 2) {
    changed = false;
    if (current.startsWith("`") && current.endsWith("`")) {
      current = current.slice(1, -1).trim();
      changed = true;
    }
  }
  return current;
}

export function isQuietNoUpdateReply(text) {
  const trimmed = typeof text === "string" ? text.trim() : text == null ? "" : String(text).trim();
  const candidate = stripOuterBackticks(trimmed).replace(/[。.]+$/u, "").trim();
  const quiet = /^(?:\[\[no-update\]\]|\[silent\]|no_reply|no response requested)$/i.test(candidate);
  return { quiet, cleaned: quiet ? "" : trimmed };
}

function findJsonObjects(text) {
  const candidates = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let quote = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quote = false;
        continue;
      }
      if (ch === '"') {
        quote = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

export function parseMemoryReviewFacts(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return [];
  const source = rawText.trim();
  const jsonCandidates = [];
  const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) jsonCandidates.push(fenced[1].trim());
  jsonCandidates.push(source, ...findJsonObjects(source));

  let parsed;
  for (const candidate of jsonCandidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && Array.isArray(value.facts)) {
        parsed = value.facts;
        break;
      }
    } catch {
      // Try the next embedded or fenced candidate.
    }
  }
  if (!Array.isArray(parsed)) return [];

  const facts = [];
  const seen = new Set();
  for (const rawFact of parsed) {
    if (typeof rawFact !== "string") continue;
    let fact = redactSecretsText(rawFact).trim();
    if (Array.from(fact).length > 220) fact = Array.from(fact).slice(0, 220).join("").trim();
    if (fact.length < 4 || !fact) continue;
    const key = fact.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(fact);
    if (facts.length >= 8) break;
  }
  return facts;
}

function messageText(message) {
  if (!message || typeof message !== "object") return "";
  const raw = typeof message.content === "string" ? message.content : typeof message.text === "string" ? message.text : "";
  return raw.trim();
}

function defaultLogger() {
  return console;
}

export function createIdleMemoryReviewer(options = {}) {
  const loadBot = options.loadBot;
  const saveBot = options.saveBot;
  const withBotLock = options.withBotLock || (async (_botKey, fn) => fn());
  const callLlm = options.callLlm;
  const logger = options.logger || defaultLogger();
  const idleMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs) : 15 * 60 * 1000;
  const turnInterval = Number.isFinite(options.turnInterval) ? Math.max(1, options.turnInterval) : 12;
  const minTurnsForIdle = Number.isFinite(options.minTurnsForIdle) ? Math.max(0, options.minTurnsForIdle) : 3;
  const maxMemoryItems = Number.isFinite(options.maxMemoryItems) ? Math.max(0, options.maxMemoryItems) : 80;
  const enabled = typeof options.enabled === "boolean" ? options.enabled : process.env.W9_DISABLE_BACKGROUND_LLM !== "1";
  const states = new Map();
  let disposed = false;
  const stats = { runs: 0, factsAdded: 0, errors: 0 };

  const stateFor = (botKey) => {
    let state = states.get(botKey);
    if (!state) {
      state = { pendingTurns: 0, timer: null, inFlight: null };
      states.set(botKey, state);
    }
    return state;
  };
  const clearTimer = (state) => {
    if (state?.timer) clearTimeout(state.timer);
    if (state) state.timer = null;
  };
  const logError = (error) => {
    stats.errors += 1;
    try {
      if (typeof logger?.error === "function") logger.error("background memory review failed", error);
    } catch {
      // Logging must never affect the gateway.
    }
  };

  const runReviewNow = async (botKey, { fromIdle = false } = {}) => {
    if (disposed || !enabled) return { ok: true, skipped: "disabled", added: 0 };
    const state = stateFor(botKey);
    clearTimer(state);
    if (state.inFlight) return state.inFlight;
    const reviewPendingTurns = state.pendingTurns;
    const operation = (async () => {
      stats.runs += 1;
      try {
        const bot = await loadBot(botKey);
        const messages = Array.isArray(bot?.messages) ? bot.messages : [];
        const cursor = bot?.memoryCursorMsgId;
        const cursorIndex = cursor == null ? -1 : messages.findIndex((message) => message?.id === cursor);
        const candidates = cursorIndex >= 0 ? messages.slice(cursorIndex + 1) : messages.slice(-24);
        const reviewable = candidates.filter((message) =>
          (message?.role === "user" || message?.role === "assistant") && messageText(message),
        );
        if (fromIdle && reviewable.length < minTurnsForIdle) {
          return { ok: true, skipped: "too_few_turns", added: 0 };
        }
        if (reviewable.length === 0) {
          state.pendingTurns = Math.max(0, state.pendingTurns - reviewPendingTurns);
          return { ok: true, skipped: "no_new_messages", added: 0 };
        }

        const lastReviewed = reviewable.at(-1);
        const existingMemory = Array.isArray(bot?.memory) ? bot.memory.filter((item) => typeof item === "string") : [];
        const safeExistingMemory = existingMemory.map((item) => redactSecretsText(item));
        const transcript = reviewable
          .map((message) => `${message.role === "user" ? "用户" : "助手"}：${redactSecretsText(messageText(message).slice(0, 500))}`)
          .join("\n");
        const systemPrompt = "你是 W9Bots 的后台长期记忆整理器。只提取可长期复用的用户偏好、项目决策、环境事实或固定约定。忽略一次性闲聊、临时状态和推测。只返回 JSON：{\"facts\":[\"...\"]}，不要附加解释。";
        const userPrompt = `已有记忆（避免重复）：\n${safeExistingMemory.join("\n") || "（无）"}\n\n待审阅对话：\n${transcript}\n\n请提取值得长期保存的事实。`;
        if (typeof callLlm !== "function") throw new Error("callLlm is required");
        const model = selectBackgroundModel(bot?.model);
        const rawFacts = await callLlm({
          model,
          requestOptions: backgroundRequestOptions(model),
          systemPrompt,
          userPrompt,
          botKey,
        });
        const parsedFacts = parseMemoryReviewFacts(rawFacts);
        const saved = await withBotLock(botKey, async () => {
          const latest = await loadBot(botKey);
          const latestMemory = Array.isArray(latest?.memory) ? latest.memory.filter((item) => typeof item === "string") : [];
          const seen = new Set(latestMemory.map((item) => item.trim().toLocaleLowerCase()));
          const newFacts = [];
          for (const fact of parsedFacts) {
            const key = fact.trim().toLocaleLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            newFacts.push(fact);
          }
          latest.memory = maxMemoryItems > 0 ? [...latestMemory, ...newFacts].slice(-maxMemoryItems) : [];
          latest.memoryCursorMsgId = lastReviewed?.id;
          const savedBot = typeof saveBot === "function" ? await saveBot(latest) : latest;
          return { savedBot, newFacts, cursorMsgId: latest.memoryCursorMsgId };
        });
        state.pendingTurns = Math.max(0, state.pendingTurns - reviewPendingTurns);
        stats.factsAdded += saved.newFacts.length;
        return { ok: true, added: saved.newFacts.length, facts: saved.newFacts, cursorMsgId: saved.cursorMsgId };
      } catch (error) {
        logError(error);
        return { ok: false, error: error instanceof Error ? error.message : String(error), added: 0 };
      }
    })();
    state.inFlight = operation;
    try {
      return await operation;
    } finally {
      if (state.inFlight === operation) state.inFlight = null;
      if (!disposed && enabled && state.pendingTurns >= turnInterval && !state.inFlight) {
        Promise.resolve().then(() => runReviewNow(botKey)).catch(logError);
      }
    }
  };

  const notifyTurnEnded = (botKey, { memoryCommitted = false } = {}) => {
    if (disposed || !enabled) return;
    const state = stateFor(botKey);
    state.pendingTurns += 1;
    clearTimer(state);
    if (state.pendingTurns >= turnInterval) {
      Promise.resolve()
        .then(() => runReviewNow(botKey))
        .catch(logError);
      return;
    }
    // An explicit remember call still refreshes the debounce window. It does not
    // erase the pending count, so later turns can still reach the threshold.
    void memoryCommitted;
    const timer = setTimeout(() => {
      state.timer = null;
      void runReviewNow(botKey, { fromIdle: true }).catch(logError);
    }, idleMs);
    timer.unref?.();
    state.timer = timer;
  };

  return {
    notifyTurnEnded,
    runReviewNow,
    status() {
      let activeTimers = 0;
      let inFlightBots = 0;
      for (const state of states.values()) {
        if (state.timer) activeTimers += 1;
        if (state.inFlight) inFlightBots += 1;
      }
      return { enabled, activeTimers, inFlightBots, stats: { ...stats } };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of states.values()) clearTimer(state);
    },
  };
}

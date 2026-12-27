/**
 * COMPUTE WINS CW-04 — cross-vendor healthy-model fallback for gateway LLM calls.
 *
 * One dependency-free helper shared by every upstream model request:
 * - fallback ladder configured via `W9_FALLBACK_MODELS` (comma separated) with a safe
 *   cross-vendor default;
 * - hard disallowed-model filter (built-in denylist + `W9_DISALLOWED_MODELS` extension) —
 *   a disallowed model is never selected automatically;
 * - only explicit provider/infrastructure failures trigger a switch: HTTP 429, 5xx,
 *   400 unknown provider / model_not_found, credential failures (401/403) and upstream
 *   connection reset / timeout. Business or 4xx validation errors never trigger a switch;
 * - at most ONE automatic model-switch retry. If the fallback also fails, the call aborts
 *   and throws a `ModelFallbackExhaustedError` carrying both failures;
 * - every switch is logged and surfaced through `fallbackFrom` / `fallbackTo` metadata.
 */

import { isDisallowedModel, redactSecretsText } from "./backgroundRuntime.mjs";

export const FALLBACK_MODELS_ENV = "W9_FALLBACK_MODELS";
export const MAX_FALLBACK_RETRIES = 1;

/**
 * Default cross-vendor ladder. The default chat/background model is `gpt-6.2-sol`, so the first
 * fallback is a different vendor; every entry is an allowed model from the FAST_MODELS catalogue.
 */
export const DEFAULT_FALLBACK_MODELS = Object.freeze([
  "claude-sonnet-5-6",
  "gemini-4-neon",
  "gpt-6.3-astra",
  "claude-opus-5-6",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ETIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
]);

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
]);

// HTTP 400 is only fallback-eligible when it names an unknown provider / missing model.
// Generic validation errors (empty messages, unsupported parameter, …) must never switch models.
const MODEL_CONFIG_400_RE =
  /unknown[\s_-]*provider|model_not_found|model[\s_-]*not[\s_-]*found|unknown[\s_-]*model|no such model|model\b[^.\n]{0,80}\b(?:does not exist|not available|unavailable|not supported|not found)|unsupported model|invalid model|provider\b[^.\n]{0,60}\b(?:not found|unavailable|unknown)/i;

const NETWORK_ERROR_MESSAGE_RE =
  /fetch failed|socket hang up|econnreset|econnrefused|etimedout|esockettimedout|epipe|enotfound|eai_again|network error|connection (?:reset|refused|closed|timed ?out|terminated)|other side closed|upstream (?:connection )?(?:reset|closed|timeout|timed out)|request (?:timeout|timed out)|aborted due to timeout/i;

function splitModelList(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean);
  }
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function dedupeModels(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const key = item.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item.trim());
  }
  return out;
}

/** Parse a comma-separated model list (or array) into trimmed, de-duplicated model ids. */
export function parseFallbackModels(value) {
  return dedupeModels(splitModelList(value));
}

/**
 * Resolve the ordered fallback ladder for a primary model.
 * - `fallbackModels` option wins, then `W9_FALLBACK_MODELS` from `env`/process.env, then defaults;
 * - the primary model itself, duplicates and any disallowed model are removed.
 */
export function resolveFallbackModels({ primaryModel, env = process.env, fallbackModels, limit = 8 } = {}) {
  const envObj = env && typeof env === "object" ? env : {};
  const rawConfigured =
    fallbackModels !== undefined
      ? fallbackModels
      : Object.prototype.hasOwnProperty.call(envObj, FALLBACK_MODELS_ENV)
        ? envObj[FALLBACK_MODELS_ENV]
        : process.env[FALLBACK_MODELS_ENV];
  let list = parseFallbackModels(rawConfigured);
  if (list.length === 0) list = parseFallbackModels(DEFAULT_FALLBACK_MODELS);
  const primaryKey = typeof primaryModel === "string" ? primaryModel.trim().toLowerCase() : "";
  const out = [];
  const seen = new Set();
  for (const model of list) {
    const key = model.toLowerCase();
    if (!key || seen.has(key)) continue;
    if (primaryKey && key === primaryKey) continue;
    seen.add(key);
    if (isDisallowedModel(model, { env: envObj })) continue;
    out.push(model);
    if (out.length >= limit) break;
  }
  return out;
}

/** Pick the first allowed fallback model that has not been attempted in this call. */
export function pickFallbackModel({ primaryModel, attemptedModels = [], env = process.env, fallbackModels } = {}) {
  const attempted = new Set(
    [primaryModel, ...attemptedModels]
      .filter((model) => typeof model === "string" && model.trim())
      .map((model) => model.trim().toLowerCase()),
  );
  const ladder = resolveFallbackModels({ primaryModel, env, fallbackModels });
  return ladder.find((model) => !attempted.has(model.toLowerCase())) || null;
}

/** Build an Error carrying the upstream HTTP status and raw (untrusted) response body. */
export function createUpstreamHttpError(status, bodyText = "") {
  const code = Number(status);
  const safeStatus = Number.isFinite(code) && code > 0 ? Math.trunc(code) : null;
  const error = new Error(`CLIProxyAPI ${safeStatus ?? "error"}`);
  error.name = "UpstreamHttpError";
  error.status = safeStatus;
  error.statusCode = safeStatus;
  error.bodyText = typeof bodyText === "string" ? bodyText : String(bodyText ?? "");
  return error;
}

/**
 * Classify a model-call failure. Returns `{ eligible, kind, status, reason }`.
 * Only provider/infrastructure failures are eligible for automatic model fallback.
 */
export function classifyModelFailure(input) {
  if (!input) return { eligible: false, kind: "unknown", status: null, reason: "" };
  const isObject = typeof input === "object";
  let status = null;
  if (isObject) {
    const rawStatus = Number(input.status ?? input.statusCode ?? input.response?.status);
    if (Number.isFinite(rawStatus) && rawStatus > 0) status = Math.trunc(rawStatus);
  }
  let bodyText = "";
  if (isObject) {
    if (typeof input.bodyText === "string") bodyText = input.bodyText;
    else if (typeof input.errorBody === "string") bodyText = input.errorBody;
  }
  let code = isObject && typeof input.code === "string" ? input.code : "";
  if (!code && isObject && input.cause && typeof input.cause === "object" && typeof input.cause.code === "string") {
    code = input.cause.code;
  }
  const message = isObject && typeof input.message === "string" ? input.message : String(input ?? "");
  const name = isObject && typeof input.name === "string" ? input.name : "";

  if (status !== null) {
    if (status === 429) return { eligible: true, kind: "rate_limited", status, reason: "HTTP 429 rate limited" };
    if (status === 408) return { eligible: true, kind: "timeout", status, reason: "HTTP 408 request timeout" };
    if (status >= 500 && status <= 599) return { eligible: true, kind: "upstream_5xx", status, reason: `HTTP ${status}` };
    if (status === 401 || status === 403) return { eligible: true, kind: "credential", status, reason: `HTTP ${status} credential failure` };
    if (status === 400) {
      if (MODEL_CONFIG_400_RE.test(bodyText) || MODEL_CONFIG_400_RE.test(message)) {
        return { eligible: true, kind: "unknown_provider", status, reason: "HTTP 400 unknown provider / model unavailable" };
      }
      return { eligible: false, kind: "invalid_request", status, reason: "HTTP 400 request validation error" };
    }
    if (status >= 400 && status < 500) {
      return { eligible: false, kind: "client_error", status, reason: `HTTP ${status}` };
    }
  }

  const upperCode = code.toUpperCase();
  if (upperCode && TIMEOUT_ERROR_CODES.has(upperCode)) {
    return { eligible: true, kind: "timeout", status, reason: upperCode };
  }
  if (upperCode && NETWORK_ERROR_CODES.has(upperCode)) {
    return { eligible: true, kind: "network", status, reason: upperCode };
  }
  if (name === "AbortError" || name === "TimeoutError") {
    return { eligible: true, kind: "timeout", status, reason: name };
  }
  if (NETWORK_ERROR_MESSAGE_RE.test(`${bodyText}\n${message}`)) {
    return { eligible: true, kind: "network", status, reason: "upstream connection failure" };
  }
  return { eligible: false, kind: "unknown", status, reason: redactSecretsText(message).slice(0, 120) };
}

export function isFallbackEligibleFailure(input) {
  return classifyModelFailure(input).eligible === true;
}

function summarizeFailure(error) {
  if (!error) return "unknown error";
  const status = Number(error.status ?? error.statusCode);
  const head = Number.isFinite(status) && status > 0 ? `HTTP ${status}` : "";
  const message = typeof error.message === "string" ? error.message : String(error);
  const text = [head, message].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  return redactSecretsText(text).slice(0, 200) || "unknown error";
}

/** Thrown when the primary model failed with an infrastructure error and the one fallback also failed. */
export class ModelFallbackExhaustedError extends Error {
  constructor({ primaryModel, fallbackModel, primaryError, fallbackError, classification, attempts }) {
    const primarySummary = summarizeFailure(primaryError);
    const fallbackSummary = summarizeFailure(fallbackError);
    super(
      `模型 ${primaryModel} 请求失败（${primarySummary}），自动回退 ${fallbackModel} 仍失败（${fallbackSummary}）`,
    );
    this.name = "ModelFallbackExhaustedError";
    this.code = "MODEL_FALLBACK_EXHAUSTED";
    this.exhausted = true;
    this.primaryModel = primaryModel;
    this.fallbackModel = fallbackModel;
    this.fallbackFrom = primaryModel;
    this.fallbackTo = fallbackModel;
    this.primaryError = primaryError;
    this.fallbackError = fallbackError;
    this.status = fallbackError?.status ?? fallbackError?.statusCode ?? null;
    this.bodyText = typeof fallbackError?.bodyText === "string" ? fallbackError.bodyText : "";
    this.classification = classification;
    this.attempts = attempts;
  }
}

/**
 * Execute `attempt(model, meta)` and, on an explicit infrastructure failure, retry ONCE with the
 * first healthy allowed fallback model.
 *
 * Returns `{ value, model, fallbackFrom, fallbackTo, attempts }` on success
 * (`fallbackFrom`/`fallbackTo` are `null` when no switch happened).
 * Throws the original error when the failure is not fallback-eligible or no fallback exists, and
 * `ModelFallbackExhaustedError` when the single fallback attempt also fails.
 */
export async function callWithModelFallback({
  model,
  attempt,
  env = process.env,
  fallbackModels,
  maxFallbacks = MAX_FALLBACK_RETRIES,
  signal,
  logger,
  onFallback,
} = {}) {
  if (typeof attempt !== "function") throw new TypeError("attempt function is required");
  const requestedModel = typeof model === "string" ? model.trim() : "";
  if (!requestedModel) throw new Error("model is required");
  const envObj = env && typeof env === "object" ? env : process.env;
  const requestedBudget = Number(maxFallbacks);
  const retryBudget = Math.min(
    Number.isFinite(requestedBudget) && requestedBudget >= 0 ? Math.floor(requestedBudget) : MAX_FALLBACK_RETRIES,
    MAX_FALLBACK_RETRIES,
  );
  const attempts = [];

  let primaryModel = requestedModel;
  let initialFallbackFrom = null;
  // Defensive: never send a disallowed primary model upstream; switch to the first allowed model.
  if (isDisallowedModel(primaryModel, { env: envObj })) {
    const allowed = resolveFallbackModels({ primaryModel: "", env: envObj, fallbackModels });
    if (allowed.length === 0) throw new Error(`Model is disallowed by global policy: ${primaryModel}`);
    initialFallbackFrom = primaryModel;
    primaryModel = allowed[0];
  }

  const runAttempt = async (usedModel, attemptNumber) => {
    const startedAt = Date.now();
    try {
      const value = await attempt(usedModel, { attempt: attemptNumber, isFallback: attemptNumber > 1 });
      attempts.push({ model: usedModel, ok: true, durationMs: Date.now() - startedAt });
      return { ok: true, value };
    } catch (error) {
      attempts.push({ model: usedModel, ok: false, durationMs: Date.now() - startedAt, error });
      return { ok: false, error };
    }
  };

  const first = await runAttempt(primaryModel, 1);
  if (first.ok) {
    return {
      value: first.value,
      model: primaryModel,
      fallbackFrom: initialFallbackFrom,
      fallbackTo: initialFallbackFrom ? primaryModel : null,
      attempts,
    };
  }
  const firstError = first.error;
  if (signal?.aborted) throw firstError;

  const classification = classifyModelFailure(firstError);
  if (!classification.eligible || retryBudget < 1) throw firstError;

  const fallbackModel = pickFallbackModel({
    primaryModel,
    attemptedModels: [requestedModel, primaryModel],
    env: envObj,
    fallbackModels,
  });
  if (!fallbackModel) throw firstError;

  const info = {
    fallbackFrom: primaryModel,
    fallbackTo: fallbackModel,
    requestedModel,
    kind: classification.kind,
    status: classification.status,
    reason: classification.reason,
  };
  try {
    onFallback?.(info);
  } catch {
    // Observers must never break the fallback path.
  }
  try {
    logger?.warn?.(
      `[W9Bots Gateway] model fallback: ${primaryModel} -> ${fallbackModel} (${classification.kind}${
        classification.status ? ` HTTP ${classification.status}` : ""
      })`,
    );
  } catch {
    // Logging is best-effort.
  }

  const second = await runAttempt(fallbackModel, 2);
  if (second.ok) {
    return {
      value: second.value,
      model: fallbackModel,
      fallbackFrom: primaryModel,
      fallbackTo: fallbackModel,
      attempts,
    };
  }
  if (signal?.aborted) throw second.error;
  throw new ModelFallbackExhaustedError({
    primaryModel,
    fallbackModel,
    primaryError: firstError,
    fallbackError: second.error,
    classification,
    attempts,
  });
}

function createCallerAbortError() {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

/**
 * POST one non-streaming `/v1/chat/completions` request for a single model.
 * Throws `UpstreamHttpError` on a non-2xx response and a timeout error when `timeoutMs` elapses.
 */
export async function postChatCompletion({
  cliproxyBase,
  apiKey,
  body,
  timeoutMs,
  signal,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch implementation unavailable");
  if (signal?.aborted) throw createCallerAbortError();
  const ctrl = new AbortController();
  let timedOut = false;
  const ms = Number(timeoutMs);
  const timer =
    Number.isFinite(ms) && ms > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            ctrl.abort();
          } catch {
            // ignore
          }
        }, ms)
      : null;
  timer?.unref?.();
  const onCallerAbort = () => {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  };
  signal?.addEventListener?.("abort", onCallerAbort, { once: true });
  try {
    const response = await fetchImpl(`${cliproxyBase}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      throw createUpstreamHttpError(response.status, bodyText);
    }
    return await response.json();
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error(`upstream request timed out after ${ms}ms`);
      timeoutError.name = "TimeoutError";
      timeoutError.code = "ETIMEDOUT";
      timeoutError.cause = error;
      throw timeoutError;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", onCallerAbort);
  }
}

/**
 * Non-streaming chat completion with CW-04 model fallback.
 * `buildBody(model, meta)` returns the request JSON body for the model being attempted.
 * Returns `{ data, model, fallbackFrom, fallbackTo, attempts }`.
 */
export async function postChatCompletionWithFallback({
  cliproxyBase,
  apiKey,
  model,
  body,
  buildBody,
  timeoutMs,
  signal,
  fetchImpl,
  env = process.env,
  fallbackModels,
  maxFallbacks = MAX_FALLBACK_RETRIES,
  logger,
  onFallback,
  label = "llm",
} = {}) {
  const makeBody = typeof buildBody === "function" ? buildBody : (usedModel) => ({ ...(body || {}), model: usedModel });
  const outcome = await callWithModelFallback({
    model,
    env,
    fallbackModels,
    maxFallbacks,
    signal,
    onFallback: (info) => {
      try {
        logger?.warn?.(
          `[W9Bots Gateway] ${label} model fallback: ${info.fallbackFrom} -> ${info.fallbackTo} (${info.kind}${
            info.status ? ` HTTP ${info.status}` : ""
          })`,
        );
        onFallback?.({ ...info, label });
      } catch {
        // Observers must never break the fallback path.
      }
    },
    attempt: (usedModel, meta) =>
      postChatCompletion({
        cliproxyBase,
        apiKey,
        body: makeBody(usedModel, meta),
        timeoutMs,
        signal,
        fetchImpl,
      }),
  });
  return {
    data: outcome.value,
    model: outcome.model,
    fallbackFrom: outcome.fallbackFrom,
    fallbackTo: outcome.fallbackTo,
    attempts: outcome.attempts,
  };
}

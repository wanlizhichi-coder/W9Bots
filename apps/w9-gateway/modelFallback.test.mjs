/**
 * COMPUTE WINS CW-04 — cross-vendor healthy-model fallback tests.
 * Covers the helper contract (unit) and every gateway LLM call site (integration).
 */
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const assert = NodeAssert.default;
const fs = NodeFSP;
const http = NodeHttp;
const os = NodeOS;
const path = NodePath;
const test = NodeTest.default;

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-gateway-cw04-"));
process.env.W9_GATEWAY_DATA = tmpDir;

const {
  DEFAULT_FALLBACK_MODELS,
  MAX_FALLBACK_RETRIES,
  ModelFallbackExhaustedError,
  callWithModelFallback,
  classifyModelFailure,
  createUpstreamHttpError,
  isFallbackEligibleFailure,
  parseFallbackModels,
  pickFallbackModel,
  postChatCompletionWithFallback,
  resolveFallbackModels,
} = await import("./modelFallback.mjs");

const {
  DEFAULT_BACKGROUND_MODEL,
  isDisallowedModel,
  resolveDefaultBackgroundModel,
  selectBackgroundModel,
} = await import("./backgroundRuntime.mjs");

const { createGatewayServer } = await import("./server.mjs");

function failWith(status, bodyText = "") {
  throw createUpstreamHttpError(status, bodyText);
}

function sseEvents(sse, name) {
  const out = [];
  const re = new RegExp(`event: ${name}\\ndata: ([^\\n]+)`, "g");
  let match;
  while ((match = re.exec(sse))) out.push(JSON.parse(match[1]));
  return out;
}

async function chat(base, botKey, text, extra = {}) {
  const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, ...extra }),
  });
  const sse = await res.text();
  const match = sse.match(/event: done\ndata: ([^\n]+)/);
  assert.ok(match, `chat must emit a done frame: ${sse.slice(0, 400)}`);
  return { sse, done: JSON.parse(match[1]) };
}

async function withUpstream(handler, fn) {
  const requests = [];
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // keep {}
      }
      requests.push({ body, raw });
      handler(req, res, body, requests);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  try {
    return await fn({ base, requests });
  } finally {
    upstream.closeAllConnections?.();
    await new Promise((resolve) => upstream.close(resolve));
  }
}

async function withGateway(options, fn) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "w9-cw04-gw-"));
  const server = createGatewayServer({
    dataDir,
    apiKey: "test-key",
    enableMemoryReviewer: false,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn({ server, base, dataDir });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try {
      server.releaseResources?.();
    } catch {
      // best-effort
    }
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

function sseReply(content) {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;
}

function jsonReply(payload) {
  return JSON.stringify(payload);
}

test("CW-04 fallback ladder: safe cross-vendor defaults, env override, primary and disallowed filtering", () => {
  assert.equal(MAX_FALLBACK_RETRIES, 1);
  assert.ok(DEFAULT_FALLBACK_MODELS.length >= 2);
  for (const model of DEFAULT_FALLBACK_MODELS) assert.equal(isDisallowedModel(model), false);
  assert.ok(
    new Set(DEFAULT_FALLBACK_MODELS.map((m) => m.split("-")[0])).size >= 3,
    "default ladder spans vendors",
  );

  assert.deepEqual(resolveFallbackModels({ primaryModel: "gpt-6.2-sol", env: {} }), [
    ...DEFAULT_FALLBACK_MODELS,
  ]);
  assert.deepEqual(
    resolveFallbackModels({
      primaryModel: "gpt-6.2-sol",
      env: { W9_FALLBACK_MODELS: " gemini-4-neon , claude-opus-5-6 ,gemini-4-neon" },
    }),
    ["gemini-4-neon", "claude-opus-5-6"],
  );
  assert.deepEqual(
    resolveFallbackModels({
      primaryModel: "gemini-4-neon",
      env: { W9_FALLBACK_MODELS: "gemini-4-neon,claude-opus-5-6" },
    }),
    ["claude-opus-5-6"],
    "primary model is never repeated as its own fallback",
  );
  assert.deepEqual(
    resolveFallbackModels({
      primaryModel: "gpt-6.2-sol",
      env: {
        W9_FALLBACK_MODELS:
          "claude-fable-5-2,fable 5.2,anthropic/claude-fable-5-2-fast,gpt-6.3-astra",
      },
    }),
    ["gpt-6.3-astra"],
    "disallowed models are filtered out of the ladder",
  );
  assert.deepEqual(
    resolveFallbackModels({
      primaryModel: "gpt-6.2-sol",
      env: {
        W9_FALLBACK_MODELS: "gpt-6.3-astra,gemini-4-neon",
        W9_DISALLOWED_MODELS: "gpt-6.3-astra",
      },
    }),
    ["gemini-4-neon"],
    "W9_DISALLOWED_MODELS extends the denylist",
  );
  assert.deepEqual(
    resolveFallbackModels({ primaryModel: "gpt-6.2-sol", env: { W9_FALLBACK_MODELS: "   " } }),
    [...DEFAULT_FALLBACK_MODELS],
    "blank env falls back to the safe defaults",
  );
  assert.deepEqual(parseFallbackModels(" a , b ,, a "), ["a", "b"]);
  assert.equal(
    pickFallbackModel({
      primaryModel: "gpt-6.2-sol",
      attemptedModels: ["claude-sonnet-5-6"],
      env: {},
    }),
    "gemini-4-neon",
  );
});

test("CW-04 disallowed-model env extension and env-overridable background default model", () => {
  assert.equal(isDisallowedModel("claude-fable-5-2"), true);
  assert.equal(isDisallowedModel("fable 5.2"), true);
  assert.equal(isDisallowedModel("claude-fable-5-2", { env: {} }), true);
  assert.equal(
    isDisallowedModel("vendor-x", { env: { W9_DISALLOWED_MODELS: "vendor-x, other" } }),
    true,
  );
  assert.equal(
    isDisallowedModel("vendor-x-pro", { env: { W9_DISALLOWED_MODELS: "vendor-x" } }),
    true,
  );
  assert.equal(isDisallowedModel("vendor-y", { env: { W9_DISALLOWED_MODELS: "vendor-x" } }), false);

  assert.equal(
    selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "gpt-6.1-sol" } }),
    "gpt-6.1-sol",
  );
  assert.equal(
    selectBackgroundModel("o3", { env: { W9_BACKGROUND_MODEL: "claude-fable-5-2" } }),
    DEFAULT_BACKGROUND_MODEL,
  );
  assert.equal(
    selectBackgroundModel("o3", {
      env: { W9_BACKGROUND_MODEL: "vendor-x", W9_DISALLOWED_MODELS: "vendor-x" },
    }),
    DEFAULT_BACKGROUND_MODEL,
  );
  assert.equal(selectBackgroundModel("o3", { env: {} }), DEFAULT_BACKGROUND_MODEL);
  assert.equal(
    selectBackgroundModel("o3", { env: { W9_DEFAULT_BACKGROUND_MODEL: "gemini-3.5-flash-lite" } }),
    "gemini-3.5-flash-lite",
  );
  assert.equal(
    resolveDefaultBackgroundModel({ env: { W9_DEFAULT_BACKGROUND_MODEL: "claude-fable-5-2" } }),
    DEFAULT_BACKGROUND_MODEL,
  );
});

test("CW-04 failure classification: only explicit provider/infrastructure failures are fallback-eligible", () => {
  const eligible = [
    [createUpstreamHttpError(429, "rate limited"), "rate_limited"],
    [createUpstreamHttpError(408, "timeout"), "timeout"],
    [createUpstreamHttpError(500, "boom"), "upstream_5xx"],
    [createUpstreamHttpError(502, "bad gateway"), "upstream_5xx"],
    [createUpstreamHttpError(503, "service overloaded"), "upstream_5xx"],
    [createUpstreamHttpError(504, "gateway timeout"), "upstream_5xx"],
    [createUpstreamHttpError(401, "invalid api key"), "credential"],
    [createUpstreamHttpError(403, "forbidden key"), "credential"],
    [
      createUpstreamHttpError(400, '{"error":{"message":"unknown provider foo"}}'),
      "unknown_provider",
    ],
    [createUpstreamHttpError(400, '{"error":{"code":"unknown_provider"}}'), "unknown_provider"],
    [
      createUpstreamHttpError(
        400,
        '{"error":{"code":"model_not_found","message":"model xyz not found"}}',
      ),
      "unknown_provider",
    ],
    [Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }), "network"],
    [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "network"],
    [Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }), "network"],
    [Object.assign(new Error("aborted"), { name: "AbortError" }), "timeout"],
    [new Error("fetch failed"), "network"],
    [new Error("socket hang up"), "network"],
  ];
  for (const [error, kind] of eligible) {
    const result = classifyModelFailure(error);
    assert.equal(result.eligible, true, `${kind}: ${error.message}`);
    assert.equal(result.kind, kind, error.message);
    assert.equal(isFallbackEligibleFailure(error), true);
  }

  const ineligible = [
    createUpstreamHttpError(
      400,
      '{"error":{"type":"invalid_request_error","message":"messages must not be empty"}}',
    ),
    createUpstreamHttpError(
      400,
      '{"error":{"type":"invalid_request_error","message":"unsupported parameter: reasoning_effort"}}',
    ),
    createUpstreamHttpError(400, "bad request"),
    createUpstreamHttpError(404, '{"error":{"message":"not found"}}'),
    createUpstreamHttpError(413, "payload too large"),
    createUpstreamHttpError(422, '{"error":{"message":"unprocessable"}}'),
    new Error("invalid prompt schema"),
    new Error("tool_choice must be an object"),
    null,
  ];
  for (const error of ineligible) {
    assert.equal(
      isFallbackEligibleFailure(error),
      false,
      error ? `${error.status || ""} ${error.message}` : "null",
    );
  }
});

test("CW-04 normal success never triggers a fallback", async () => {
  const calls = [];
  const logs = [];
  const fallbacks = [];
  const out = await callWithModelFallback({
    model: "gpt-6.2-sol",
    env: {},
    logger: { warn: (m) => logs.push(m) },
    onFallback: (info) => fallbacks.push(info),
    attempt: async (model) => {
      calls.push(model);
      return { text: "ok" };
    },
  });
  assert.deepEqual(calls, ["gpt-6.2-sol"]);
  assert.deepEqual(out.value, { text: "ok" });
  assert.equal(out.model, "gpt-6.2-sol");
  assert.equal(out.fallbackFrom, null);
  assert.equal(out.fallbackTo, null);
  assert.equal(out.attempts.length, 1);
  assert.equal(fallbacks.length, 0);
  assert.equal(logs.length, 0);
});

test("CW-04 unknown provider / 429 / 503 / credential / reset / timeout switch to the first allowed fallback once", async () => {
  const cases = [
    [
      "unknown provider",
      () => failWith(400, '{"error":{"message":"unknown provider foo"}}'),
      "unknown_provider",
    ],
    ["429", () => failWith(429, '{"error":{"message":"rate limited"}}'), "rate_limited"],
    ["503", () => failWith(503, '{"error":{"message":"service overloaded"}}'), "upstream_5xx"],
    [
      "401 credential",
      () => failWith(401, '{"error":{"message":"invalid api key"}}'),
      "credential",
    ],
    [
      "connection reset",
      () => {
        const error = new Error("read ECONNRESET");
        error.code = "ECONNRESET";
        throw error;
      },
      "network",
    ],
    [
      "timeout",
      () => {
        const error = new Error("upstream request timed out");
        error.name = "TimeoutError";
        error.code = "ETIMEDOUT";
        throw error;
      },
      "timeout",
    ],
  ];
  for (const [label, failPrimary, expectedKind] of cases) {
    const calls = [];
    const fallbacks = [];
    const logs = [];
    const out = await callWithModelFallback({
      model: "gpt-6.2-sol",
      env: { W9_FALLBACK_MODELS: "claude-sonnet-5-6,gemini-4-neon" },
      logger: { warn: (m) => logs.push(m) },
      onFallback: (info) => fallbacks.push(info),
      attempt: async (model) => {
        calls.push(model);
        if (model === "gpt-6.2-sol") failPrimary();
        return `answer from ${model}`;
      },
    });
    assert.deepEqual(calls, ["gpt-6.2-sol", "claude-sonnet-5-6"], label);
    assert.equal(out.value, "answer from claude-sonnet-5-6", label);
    assert.equal(out.model, "claude-sonnet-5-6", label);
    assert.equal(out.fallbackFrom, "gpt-6.2-sol", label);
    assert.equal(out.fallbackTo, "claude-sonnet-5-6", label);
    assert.equal(out.attempts.length, 2, label);
    assert.equal(out.attempts[0].ok, false, label);
    assert.equal(out.attempts[1].ok, true, label);
    assert.equal(fallbacks.length, 1, label);
    assert.equal(fallbacks[0].kind, expectedKind, label);
    assert.equal(fallbacks[0].fallbackFrom, "gpt-6.2-sol", label);
    assert.equal(fallbacks[0].fallbackTo, "claude-sonnet-5-6", label);
    assert.ok(
      logs.some((line) => line.includes("model fallback: gpt-6.2-sol -> claude-sonnet-5-6")),
      `${label}: switch must be logged`,
    );
  }
});

test("CW-04 business / validation errors never trigger a model switch", async () => {
  const cases = [
    [400, '{"error":{"type":"invalid_request_error","message":"messages must not be empty"}}'],
    [
      400,
      '{"error":{"type":"invalid_request_error","message":"unsupported parameter: reasoning_effort"}}',
    ],
    [404, '{"error":{"message":"not found"}}'],
    [422, '{"error":{"message":"unprocessable"}}'],
  ];
  for (const [status, body] of cases) {
    const calls = [];
    await assert.rejects(
      () =>
        callWithModelFallback({
          model: "gpt-6.2-sol",
          env: {},
          attempt: async (model) => {
            calls.push(model);
            failWith(status, body);
          },
        }),
      (err) => err.status === status && !(err instanceof ModelFallbackExhaustedError),
      `${status} ${body}`,
    );
    assert.deepEqual(calls, ["gpt-6.2-sol"], `${status} ${body}`);
  }
  const calls = [];
  await assert.rejects(
    () =>
      callWithModelFallback({
        model: "gpt-6.2-sol",
        env: {},
        attempt: async (model) => {
          calls.push(model);
          throw new Error("invalid prompt schema");
        },
      }),
    /invalid prompt schema/,
  );
  assert.deepEqual(calls, ["gpt-6.2-sol"]);
});

test("CW-04 fallback ladder skips disallowed models (built-in and env-extended) and never sends a disallowed primary", async () => {
  const calls = [];
  const out = await callWithModelFallback({
    model: "gpt-6.2-sol",
    env: {
      W9_FALLBACK_MODELS:
        "claude-fable-5-2, fable 5.2, anthropic/claude-fable-5-2-fast, gpt-6.3-astra, gemini-4-neon",
      W9_DISALLOWED_MODELS: "gpt-6.3-astra",
    },
    attempt: async (model) => {
      calls.push(model);
      if (model === "gpt-6.2-sol") failWith(503, "overloaded");
      return "ok";
    },
  });
  assert.deepEqual(calls, ["gpt-6.2-sol", "gemini-4-neon"]);
  assert.equal(out.fallbackTo, "gemini-4-neon");
  for (const model of calls) assert.equal(isDisallowedModel(model), false);

  const callsOnlyDisallowed = [];
  await assert.rejects(
    () =>
      callWithModelFallback({
        model: "gpt-6.2-sol",
        env: { W9_FALLBACK_MODELS: "claude-fable-5-2,fable 5.2,claude-fable-5-2-preview" },
        attempt: async (model) => {
          callsOnlyDisallowed.push(model);
          failWith(503, "down");
        },
      }),
    (err) => err.status === 503 && !(err instanceof ModelFallbackExhaustedError),
  );
  assert.deepEqual(
    callsOnlyDisallowed,
    ["gpt-6.2-sol"],
    "no allowed fallback → original error, no switch",
  );

  const callsDisallowedPrimary = [];
  const outPrimary = await callWithModelFallback({
    model: "claude-fable-5-2",
    env: { W9_FALLBACK_MODELS: "gemini-4-neon" },
    attempt: async (model) => {
      callsDisallowedPrimary.push(model);
      return "ok";
    },
  });
  assert.deepEqual(callsDisallowedPrimary, ["gemini-4-neon"]);
  assert.equal(outPrimary.model, "gemini-4-neon");
  assert.equal(outPrimary.fallbackFrom, "claude-fable-5-2");
  assert.equal(outPrimary.fallbackTo, "gemini-4-neon");
});

test("CW-04 consecutive failures retry at most once and surface the complete error", async () => {
  const calls = [];
  const fallbacks = [];
  await assert.rejects(
    () =>
      callWithModelFallback({
        model: "gpt-6.2-sol",
        env: { W9_FALLBACK_MODELS: "claude-sonnet-5-6,gemini-4-neon,gpt-6.3-astra" },
        onFallback: (info) => fallbacks.push(info),
        attempt: async (model) => {
          calls.push(model);
          if (model === "gpt-6.2-sol") failWith(503, '{"error":{"message":"overloaded"}}');
          failWith(429, '{"error":{"message":"rate limited"}}');
        },
      }),
    (err) => {
      assert.ok(err instanceof ModelFallbackExhaustedError);
      assert.equal(err.code, "MODEL_FALLBACK_EXHAUSTED");
      assert.equal(err.exhausted, true);
      assert.equal(err.primaryModel, "gpt-6.2-sol");
      assert.equal(err.fallbackModel, "claude-sonnet-5-6");
      assert.equal(err.fallbackFrom, "gpt-6.2-sol");
      assert.equal(err.fallbackTo, "claude-sonnet-5-6");
      assert.equal(err.primaryError.status, 503);
      assert.equal(err.fallbackError.status, 429);
      assert.equal(err.status, 429);
      assert.equal(err.attempts.length, 2);
      assert.match(err.message, /gpt-6\.2-sol/);
      assert.match(err.message, /claude-sonnet-5-6/);
      assert.match(err.message, /503/);
      assert.match(err.message, /429/);
      return true;
    },
  );
  assert.deepEqual(
    calls,
    ["gpt-6.2-sol", "claude-sonnet-5-6"],
    "never tries a second fallback model",
  );
  assert.equal(fallbacks.length, 1);

  const callsDisabled = [];
  await assert.rejects(() =>
    callWithModelFallback({
      model: "gpt-6.2-sol",
      env: {},
      maxFallbacks: 0,
      attempt: async (model) => {
        callsDisabled.push(model);
        failWith(503, "down");
      },
    }),
  );
  assert.deepEqual(callsDisabled, ["gpt-6.2-sol"], "maxFallbacks: 0 disables fallback");

  const callsCapped = [];
  await assert.rejects(() =>
    callWithModelFallback({
      model: "gpt-6.2-sol",
      env: {},
      maxFallbacks: 5,
      attempt: async (model) => {
        callsCapped.push(model);
        failWith(503, "down");
      },
    }),
  );
  assert.equal(callsCapped.length, 2, "maxFallbacks is hard-capped at one retry");
});

test("CW-04 caller abort never triggers a fallback", async () => {
  const ctrl = new AbortController();
  const calls = [];
  await assert.rejects(() =>
    callWithModelFallback({
      model: "gpt-6.2-sol",
      env: {},
      signal: ctrl.signal,
      attempt: async (model) => {
        calls.push(model);
        ctrl.abort();
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    }),
  );
  assert.deepEqual(calls, ["gpt-6.2-sol"]);
});

test("CW-04 postChatCompletionWithFallback switches model, recomputes body options and returns metadata", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push({ url, body, auth: init.headers.Authorization });
    if (body.model === "gpt-6.2-sol") {
      return new Response(JSON.stringify({ error: { message: "service overloaded" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 3 } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  const out = await postChatCompletionWithFallback({
    cliproxyBase: "http://upstream.invalid",
    apiKey: "test-key",
    model: "gpt-6.2-sol",
    env: { W9_FALLBACK_MODELS: "claude-sonnet-5-6,gemini-4-neon" },
    timeoutMs: 500,
    fetchImpl,
    buildBody: (usedModel) => ({
      model: usedModel,
      stream: false,
      ...(usedModel === "gpt-6.2-sol" ? { reasoning_effort: "none" } : {}),
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(out.data.choices[0].message.content, "ok");
  assert.equal(out.model, "claude-sonnet-5-6");
  assert.equal(out.fallbackFrom, "gpt-6.2-sol");
  assert.equal(out.fallbackTo, "claude-sonnet-5-6");
  assert.equal(out.attempts.length, 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, "http://upstream.invalid/v1/chat/completions");
  assert.equal(seen[0].auth, "Bearer test-key");
  assert.equal(seen[0].body.model, "gpt-6.2-sol");
  assert.equal(seen[0].body.reasoning_effort, "none");
  assert.equal(seen[1].body.model, "claude-sonnet-5-6");
  assert.equal("reasoning_effort" in seen[1].body, false);
});

test("CW-04 postChatCompletionWithFallback falls back when the primary upstream times out", async () => {
  const seen = [];
  const fetchImpl = (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body.model);
    if (body.model === "gpt-6.2-sol") {
      return new Promise((resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
      });
    }
    return Promise.resolve(
      new Response(JSON.stringify({ choices: [{ message: { content: "fallback ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  const out = await postChatCompletionWithFallback({
    cliproxyBase: "http://upstream.invalid",
    apiKey: "k",
    model: "gpt-6.2-sol",
    env: { W9_FALLBACK_MODELS: "gemini-4-neon" },
    timeoutMs: 40,
    fetchImpl,
    body: { stream: false, messages: [] },
  });
  assert.deepEqual(seen, ["gpt-6.2-sol", "gemini-4-neon"]);
  assert.equal(out.model, "gemini-4-neon");
  assert.equal(out.fallbackFrom, "gpt-6.2-sol");
  assert.equal(out.fallbackTo, "gemini-4-neon");
  assert.equal(out.data.choices[0].message.content, "fallback ok");
});

test("CW-04 postChatCompletionWithFallback aborts after one retry when both models fail", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body.model);
    return new Response(JSON.stringify({ error: { message: "still overloaded" } }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  };
  await assert.rejects(
    () =>
      postChatCompletionWithFallback({
        cliproxyBase: "http://upstream.invalid",
        apiKey: "k",
        model: "gpt-6.2-sol",
        env: { W9_FALLBACK_MODELS: "claude-sonnet-5-6,gemini-4-neon" },
        timeoutMs: 500,
        fetchImpl,
        body: { stream: false, messages: [] },
      }),
    (err) => {
      assert.ok(err instanceof ModelFallbackExhaustedError);
      assert.equal(err.primaryError.status, 503);
      assert.equal(err.fallbackError.status, 503);
      assert.equal(err.attempts.length, 2);
      return true;
    },
  );
  assert.deepEqual(seen, ["gpt-6.2-sol", "claude-sonnet-5-6"]);
});

test("CW-04 chat: primary 503 auto-switches to a cross-vendor fallback before any output", async () => {
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.2-sol") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service overloaded" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sseReply(`来自 ${body.model} 的回复`));
    },
    async ({ base: upstreamBase, requests }) => {
      const broadcasts = [];
      await withGateway(
        {
          cliproxyBase: upstreamBase,
          onBroadcast: (event, payload) => broadcasts.push({ event, payload }),
        },
        async ({ server, base }) => {
          const botKey = "env-cw04:home-chat-fb";
          const { sse, done } = await chat(base, botKey, "你好");

          assert.deepEqual(
            requests.map((r) => r.body.model),
            ["gpt-6.2-sol", "claude-sonnet-5-6"],
          );
          assert.equal(requests[0].body.reasoning_effort, "none");
          assert.equal(
            "reasoning_effort" in requests[1].body,
            false,
            "fallback body is recomputed for the new model",
          );
          assert.equal(done.message.content, "来自 claude-sonnet-5-6 的回复");
          assert.equal(done.message.model, "claude-sonnet-5-6");
          assert.equal(done.message.meta?.fallbackFrom, "gpt-6.2-sol");
          assert.equal(done.message.meta?.fallbackTo, "claude-sonnet-5-6");
          assert.equal(done.message.meta?.error, undefined);

          const events = sseEvents(sse, "model_fallback");
          assert.equal(events.length, 1);
          assert.equal(events[0].fallbackFrom, "gpt-6.2-sol");
          assert.equal(events[0].fallbackTo, "claude-sonnet-5-6");
          assert.equal(events[0].reason, "upstream_5xx");
          assert.equal(events[0].status, 503);

          const state = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}`).then((r) =>
            r.json(),
          );
          const assistant = state.bot.messages.find((m) => m.role === "assistant");
          assert.equal(assistant.model, "claude-sonnet-5-6");
          assert.equal(assistant.meta?.fallbackFrom, "gpt-6.2-sol");
          assert.equal(assistant.meta?.fallbackTo, "claude-sonnet-5-6");

          const snap = server.metricsTracker.snapshot();
          assert.ok(
            (snap.models["claude-sonnet-5-6"]?.samples || 0) >= 1,
            "effective fallback model recorded in metrics",
          );
          assert.ok(
            broadcasts.some(
              (b) =>
                b.event === "bot_updated" &&
                b.payload?.kind === "chat" &&
                b.payload?.message?.meta?.fallbackTo === "claude-sonnet-5-6",
            ),
            "broadcast carries fallback metadata",
          );
        },
      );
    },
  );
});

test("CW-04 chat: 400 unknown provider switches model once; 400 validation error never switches", async () => {
  // 1) unknown provider → fallback succeeds
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.2-sol") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "unknown_provider",
              message: "unknown provider foo",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sseReply(`回退模型答复：${body.model}`));
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
        const { sse, done } = await chat(base, "env-cw04:home-unknown-provider", "你好");
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.2-sol", "claude-sonnet-5-6"],
          "unknown provider must not retry the same model; it switches once",
        );
        assert.equal(done.message.content, "回退模型答复：claude-sonnet-5-6");
        assert.equal(done.message.model, "claude-sonnet-5-6");
        assert.equal(done.message.meta?.fallbackFrom, "gpt-6.2-sol");
        assert.equal(done.message.meta?.fallbackTo, "claude-sonnet-5-6");
        assert.equal(sseEvents(sse, "model_fallback")[0]?.reason, "unknown_provider");
      });
    },
  );

  // 2) validation 400 → no fallback, explicit error bubble
  await withUpstream(
    (req, res) => {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { type: "invalid_request_error", message: "messages must not be empty" },
        }),
      );
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
        const { sse, done } = await chat(base, "env-cw04:home-validation-400", "你好");
        assert.equal(requests.length, 1, "validation 400 must never trigger a model switch");
        assert.equal(requests[0].body.model, "gpt-6.2-sol");
        assert.match(
          done.message.content,
          /^⚠️ 请求失败：上游模型返回 400：.*invalid_request_error/,
        );
        assert.equal(done.message.meta?.error, true);
        assert.equal(done.message.meta?.fallbackFrom, undefined);
        assert.equal(sseEvents(sse, "model_fallback").length, 0);
      });
    },
  );
});

test("CW-04 chat: 429 rate limit switches once and succeeds", async () => {
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.2-sol") {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(sseReply("限流后由备选模型答复"));
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
        const { sse, done } = await chat(base, "env-cw04:home-429", "你好");
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.2-sol", "claude-sonnet-5-6"],
        );
        assert.equal(done.message.content, "限流后由备选模型答复");
        assert.equal(done.message.model, "claude-sonnet-5-6");
        assert.equal(done.message.meta?.fallbackFrom, "gpt-6.2-sol");
        assert.equal(done.message.meta?.fallbackTo, "claude-sonnet-5-6");
        const events = sseEvents(sse, "model_fallback");
        assert.equal(events.length, 1);
        assert.equal(events[0].reason, "rate_limited");
        assert.equal(events[0].status, 429);
      });
    },
  );
});

test("CW-04 chat: both models failing aborts after one retry with the full upstream error", async () => {
  await withUpstream(
    (req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "service overloaded" } }));
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
        const { sse, done } = await chat(base, "env-cw04:home-both-503", "你好");
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.2-sol", "claude-sonnet-5-6"],
          "exactly one fallback retry — never a third model",
        );
        assert.equal(
          done.message.content,
          "⚠️ 请求失败：上游模型返回 503：service overloaded（请稍后重试或切换其他可用模型）",
        );
        assert.equal(done.message.model, "claude-sonnet-5-6");
        assert.equal(done.message.meta?.error, true);
        assert.equal(done.message.meta?.upstreamFailed, true);
        assert.equal(done.message.meta?.fallbackFrom, "gpt-6.2-sol");
        assert.equal(done.message.meta?.fallbackTo, "claude-sonnet-5-6");
        assert.equal(sseEvents(sse, "model_fallback").length, 1);
      });
    },
  );
});

test("CW-04 chat: W9_FALLBACK_MODELS is honoured and disallowed models are skipped", async () => {
  const prevFallback = process.env.W9_FALLBACK_MODELS;
  process.env.W9_FALLBACK_MODELS =
    "claude-fable-5-2, fable 5.2, anthropic/claude-fable-5-2-fast, gemini-4-neon";
  try {
    await withUpstream(
      (req, res, body) => {
        if (body.model === "gpt-6.2-sol") {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "service overloaded" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sseReply("由 gemini-4-neon 答复"));
      },
      async ({ base: upstreamBase, requests }) => {
        await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
          const { done } = await chat(base, "env-cw04:home-env-ladder", "你好");
          assert.deepEqual(
            requests.map((r) => r.body.model),
            ["gpt-6.2-sol", "gemini-4-neon"],
          );
          for (const req of requests) assert.equal(isDisallowedModel(req.body.model), false);
          assert.equal(done.message.content, "由 gemini-4-neon 答复");
          assert.equal(done.message.meta?.fallbackTo, "gemini-4-neon");
        });
      },
    );
  } finally {
    if (prevFallback === undefined) delete process.env.W9_FALLBACK_MODELS;
    else process.env.W9_FALLBACK_MODELS = prevFallback;
  }
});

test("CW-04 executeRoomWakeup: 429 switches once and reports fallback metadata; healthy primary is unchanged", async () => {
  let failPrimary = true;
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.1-sol" && failPrimary) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        jsonReply({
          choices: [{ message: { content: "群聊回复：收到，马上处理。" } }],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ server, base }) => {
        const botKey = "env-cw04:home-wake";
        await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Stationer", role: "幕僚长", model: "gpt-6.1-sol" }),
        });

        const wake = await server.executeRoomWakeup({
          roomId: "room-cw04",
          member: { displayName: "Stationer", roleSnapshot: "幕僚长" },
          botId: botKey,
          wakeId: "wake-cw04-1",
          message: "今天进度如何？",
          contextText: "群聊上下文",
        });
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.1-sol", "claude-sonnet-5-6"],
        );
        assert.equal(wake.replyText, "群聊回复：收到，马上处理。");
        assert.equal(wake.model, "claude-sonnet-5-6");
        assert.equal(wake.fallbackFrom, "gpt-6.1-sol");
        assert.equal(wake.fallbackTo, "claude-sonnet-5-6");
        assert.deepEqual(wake.usage, { inputTokens: 12, outputTokens: 8, totalTokens: 20 });
        assert.equal("reasoning_effort" in requests[1].body, false);

        // Healthy primary: no fallback keys, exact legacy shape preserved.
        failPrimary = false;
        requests.length = 0;
        const wakeOk = await server.executeRoomWakeup({
          roomId: "room-cw04",
          member: { displayName: "Stationer", roleSnapshot: "幕僚长" },
          botId: botKey,
          wakeId: "wake-cw04-2",
          message: "再确认一下",
        });
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.1-sol"],
        );
        assert.deepEqual(wakeOk, {
          replyText: "群聊回复：收到，马上处理。",
          model: "gpt-6.1-sol",
          usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        });
      });
    },
  );
});

test("CW-04 callBackgroundLlm (memory dream): 503 switches once and returns parsed facts", async () => {
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.2-sol") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service overloaded" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        jsonReply({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  add: ["用户偏好：所有回复先给结论"],
                  supersede: [],
                  retract: [],
                }),
              },
            },
          ],
        }),
      );
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ server }) => {
        const dream = await server.executeMemoryDream({
          botKey: "env-cw04:home-dream",
          messages: [{ role: "user", content: "以后先给结论" }],
          existingFacts: [],
        });
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.2-sol", "claude-sonnet-5-6"],
        );
        assert.equal(requests[0].body.reasoning_effort, "none");
        assert.equal(requests[0].body.max_tokens, 900);
        assert.equal(
          "reasoning_effort" in requests[1].body,
          false,
          "fallback body recomputes model-specific options",
        );
        assert.equal(requests[1].body.max_tokens, 900);
        assert.deepEqual(dream.add, ["用户偏好：所有回复先给结论"]);
        assert.equal(dream.adds.length, 1);
      });
    },
  );
});

test("CW-04 proactive report synthesis: 503 switches once and records fallback metadata", async () => {
  await withUpstream(
    (req, res, body) => {
      if (body.model === "gpt-6.2-sol") {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "service overloaded" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        jsonReply({
          choices: [{ message: { content: "后台任务已完成：全部检查通过，没有发现异常。" } }],
        }),
      );
    },
    async ({ base: upstreamBase, requests }) => {
      await withGateway({ cliproxyBase: upstreamBase }, async ({ base }) => {
        const botKey = "env-cw04:home-proactive";
        const res = await fetch(`${base}/api/bots/${encodeURIComponent(botKey)}/proactive-report`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reportId: "cw04-pro-1",
            eventKind: "completed",
            worker: {
              title: "检查",
              latestAssistantReply: "全部通过",
              threadId: "worker-cw04",
              environmentId: "env-cw04",
              runId: "run-cw04",
              runStatus: "completed",
            },
          }),
        });
        const result = await res.json();
        assert.equal(res.status, 200);
        assert.deepEqual(
          requests.map((r) => r.body.model),
          ["gpt-6.2-sol", "claude-sonnet-5-6"],
        );
        assert.equal(requests[0].body.reasoning_effort, "none");
        assert.equal("reasoning_effort" in requests[1].body, false);
        assert.equal(result.quiet, false);
        assert.match(result.message.content, /后台任务已完成/);
        assert.equal(result.message.meta?.backgroundModel, "claude-sonnet-5-6");
        assert.equal(result.message.meta?.fallbackFrom, "gpt-6.2-sol");
        assert.equal(result.message.meta?.fallbackTo, "claude-sonnet-5-6");
      });
    },
  );
});

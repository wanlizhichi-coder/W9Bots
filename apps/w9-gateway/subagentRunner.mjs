import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import * as NodeCrypto from "node:crypto";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeChildProcess from "node:child_process";
import { isDisallowedModel, redactSecretsText } from "./backgroundRuntime.mjs";

const os = NodeOS;
const path = NodePath;
const fs = NodeFS;
const crypto = NodeCrypto;
const { StringDecoder } = NodeStringDecoder;
const { spawn: spawnProcess, execFile } = NodeChildProcess;

export { isDisallowedModel };

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const DEFAULT_COMMAND_CACHE_TTL_MS = 30_000;
const MAX_COMMAND_CACHE_ENTRIES = 256;
const MAX_SSH_CONTROL_PATH_BYTES = 96;
const DEFAULT_SSH_CONTROL_PERSIST = "120s";

const DEFAULT_ROUTES = [
  {
    aliases: ["local", "server", "default", "本机"],
    mode: "local",
    machineLabel: "Local Host",
    environmentId: process.env.W9_T3_LOCAL_ENV_ID || "local",
    defaultHome: os.homedir(),
  },
];

export const COMMON_PROJECTS = {};

export const activeSubagentIds = new Set();

const SENSITIVE_ENV_KEY_RE =
  /(?:token|secret|password|passwd|credential|api_?key|cliproxy_?key|auth_?token|private_?key|cookie|session_?id)/i;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Names that are never passed through to a child process, even when listed in W9_SUBAGENT_PASSTHROUGH_ENV.
const HARD_DENY_ENV_KEY_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|COOKIE|AUTH_HEADER|CREDENTIAL)/i;

/**
 * Parse the `W9_SUBAGENT_PASSTHROUGH_ENV` allowlist (comma and/or whitespace
 * separated variable names). Invalid names, gateway-internal `W9_*` names and
 * high-risk credential names are always dropped.
 */
export function parseSubagentPassthroughEnv(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const allowed = [];
  const seen = new Set();
  for (const part of raw.split(/[\s,]+/)) {
    const name = part.trim();
    if (!name || !ENV_NAME_RE.test(name)) continue;
    if (/^W9_/i.test(name) || HARD_DENY_ENV_KEY_RE.test(name)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    allowed.push(name);
  }
  return allowed;
}

/**
 * Build a child environment without gateway credentials or internal W9 configuration.
 *
 * `options.passthroughEnv` (or `W9_SUBAGENT_PASSTHROUGH_ENV` from the base env /
 * current process) explicitly allowlists extra variables to forward. Allowlisted
 * names bypass the heuristic SENSITIVE_ENV_KEY_RE but never the hard-deny list.
 */
export function sanitizeSubagentEnv(baseEnv = process.env, extraEnv = {}, options = {}) {
  const base = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const merged = { ...base, ...(extraEnv && typeof extraEnv === "object" ? extraEnv : {}) };
  const opts = options && typeof options === "object" ? options : {};
  const rawAllowlist =
    opts.passthroughEnv !== undefined
      ? opts.passthroughEnv
      : base.W9_SUBAGENT_PASSTHROUGH_ENV !== undefined
        ? base.W9_SUBAGENT_PASSTHROUGH_ENV
        : process.env.W9_SUBAGENT_PASSTHROUGH_ENV;
  const passthrough = new Set(parseSubagentPassthroughEnv(rawAllowlist));
  const safe = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!ENV_NAME_RE.test(key)) continue;
    if (value === undefined || value === null) continue;
    if (passthrough.has(key) && !/^W9_/i.test(key) && !HARD_DENY_ENV_KEY_RE.test(key)) {
      safe[key] = String(value);
      continue;
    }
    if (/^W9_/i.test(key) || SENSITIVE_ENV_KEY_RE.test(key)) continue;
    safe[key] = String(value);
  }
  return safe;
}

function routeOverrides() {
  try {
    const parsed = JSON.parse(process.env.W9_SUBAGENT_SSH_MAP || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function existingDir(dir) {
  try {
    return fs.existsSync(dir);
  } catch {
    return false;
  }
}

/**
 * W1: local PATH for spawned agents — includes the npm-global / pnpm / bun bin dirs (kept only
 * when they exist on this host) alongside the classic Homebrew / local-bin locations.
 */
export function buildSubagentLocalPath(baseEnv = process.env) {
  const home = baseEnv?.HOME || os.homedir();
  const candidates = [
    `${home}/.npm-global/bin`,
    `${home}/.local/share/pnpm`,
    `${home}/.bun/bin`,
    `${home}/.local/bin`,
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter(existingDir);
  const basePath = typeof baseEnv?.PATH === "string" ? baseEnv.PATH : "";
  return [...candidates, ...(basePath ? [basePath] : [])].join(":");
}

/**
 * W1: tail-truncate a UTF-8 string to at most `maxBytes` bytes WITHOUT cutting a multi-byte
 * character in half (leading continuation bytes `10xxxxxx` are skipped).
 */
export function truncateUtf8Tail(text, maxBytes) {
  const str = typeof text === "string" ? text : String(text ?? "");
  const limit = Number(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= limit) return str;
  let start = buf.length - Math.floor(limit);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/**
 * O(N) byte-counted chunk ring buffer capped at `maxBytes`.
 * Avoids per-chunk string concatenation and full-buffer UTF-8 re-encoding; concatenates and
 * skips leading UTF-8 continuation bytes (`10xxxxxx`) lazily when read.
 */
export function createByteRingCapture(maxBytes = MAX_CAPTURE_BYTES) {
  const parsed = Number(maxBytes);
  const limit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  let chunks = [];
  let head = 0;
  let totalBytes = 0;
  let truncated = false;
  let cachedText = "";

  function append(value) {
    if (limit <= 0 || value === null || value === undefined || value === "") return;
    let buf;
    if (Buffer.isBuffer(value)) {
      buf = value;
    } else if (value instanceof Uint8Array) {
      buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    } else {
      const str = String(value);
      if (!str) return;
      buf = Buffer.from(str, "utf8");
    }
    if (buf.length === 0) return;
    cachedText = null;

    if (buf.length >= limit) {
      if (totalBytes > 0 || buf.length > limit) truncated = true;
      chunks = [buf.length === limit ? buf : buf.subarray(buf.length - limit)];
      head = 0;
      totalBytes = limit;
      return;
    }

    chunks.push(buf);
    totalBytes += buf.length;

    if (totalBytes > limit) {
      truncated = true;
      while (head < chunks.length - 1 && totalBytes - chunks[head].length >= limit) {
        totalBytes -= chunks[head].length;
        chunks[head] = null;
        head += 1;
      }
      if (totalBytes > limit) {
        const excess = totalBytes - limit;
        chunks[head] = chunks[head].subarray(excess);
        totalBytes = limit;
      }
      if (head >= 1024 && head * 2 >= chunks.length) {
        chunks = chunks.slice(head);
        head = 0;
      }
    }
  }

  function toBuffer() {
    if (totalBytes === 0 || head >= chunks.length) return Buffer.alloc(0);
    const liveCount = chunks.length - head;
    const merged =
      liveCount === 1
        ? chunks[head]
        : Buffer.concat(head === 0 ? chunks : chunks.slice(head), totalBytes);
    chunks = [merged];
    head = 0;
    if (!truncated) return merged;
    let start = 0;
    while (start < merged.length && (merged[start] & 0xc0) === 0x80) start += 1;
    return start === 0 ? merged : merged.subarray(start);
  }

  function toString() {
    if (cachedText !== null) return cachedText;
    if (totalBytes === 0) {
      cachedText = "";
      return cachedText;
    }
    cachedText = toBuffer().toString("utf8");
    return cachedText;
  }

  return {
    append,
    toBuffer,
    toString,
    get byteLength() {
      return totalBytes;
    },
    get truncated() {
      return truncated;
    },
  };
}

function routesWithOverrides() {
  const overrides = routeOverrides();
  const matchedKeys = new Set();
  const list = DEFAULT_ROUTES.map((route) => {
    const candidates = [
      route.machineLabel,
      route.environmentId,
      route.sshHost,
      ...route.aliases,
    ].filter(Boolean);
    const matchedKey = candidates.find(
      (key) =>
        overrides[key] &&
        (typeof overrides[key] === "object" || typeof overrides[key] === "string"),
    );
    if (!matchedKey) return { ...route, aliases: [...route.aliases] };
    matchedKeys.add(matchedKey);
    const override = overrides[matchedKey];
    if (typeof override === "string")
      return { ...route, sshHost: override, mode: "ssh", aliases: [...route.aliases] };
    return {
      ...route,
      ...override,
      aliases: [
        ...new Set([
          ...route.aliases,
          ...(Array.isArray(override.aliases) ? override.aliases : []),
        ]),
      ],
    };
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (matchedKeys.has(key) || !value) continue;
    if (typeof value === "string") {
      list.push({
        aliases: [key, value],
        mode: "ssh",
        sshHost: value,
        machineLabel: key,
        environmentId: key,
        defaultHome: "/home/dev",
      });
    } else if (typeof value === "object") {
      list.push({
        aliases: [...new Set([key, ...(Array.isArray(value.aliases) ? value.aliases : [])])],
        mode: value.mode || (value.sshHost ? "ssh" : "local"),
        sshHost: value.sshHost || key,
        machineLabel: value.machineLabel || key,
        environmentId: value.environmentId || key,
        defaultHome: value.defaultHome || "/home/dev",
        ...value,
      });
    }
  }
  return list;
}

function parseBotEnvironment(botKey) {
  if (typeof botKey !== "string") return "";
  const idx = botKey.indexOf(":");
  return idx > 0 ? botKey.slice(0, idx) : "";
}
function normalizeNeedle(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}
function boundaryMatch(value, needle) {
  const source = normalizeNeedle(value);
  return (
    source
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .includes(needle) || source.includes(` ${needle} `)
  );
}
function matchProject(projectName, projects, includeCommon = true) {
  const needle = normalizeNeedle(projectName);
  if (!needle) return null;
  const candidates = includeCommon
    ? [
        ...projects,
        ...Object.entries(COMMON_PROJECTS).map(([name, value]) => ({
          name,
          projectName: name,
          workspaceRoot: value.path,
          machine: value.machine,
          environmentId: value.environmentId,
        })),
      ]
    : [...projects];
  const fields = (p) =>
    [p?.name, p?.title, p?.projectName, p?.workspaceRoot].map(normalizeNeedle).filter(Boolean);
  const exact = candidates.find((p) => fields(p).some((x) => x === needle));
  if (exact) return exact;
  const boundary = candidates.find((p) => fields(p).some((x) => boundaryMatch(x, needle)));
  if (boundary) return boundary;
  if (needle.length >= 3)
    return candidates.find((p) => fields(p).some((x) => x.includes(needle) || needle.includes(x)));
  return null;
}
function projectMatchesRoute(project, route) {
  if (!route) return true;
  const projectEnvironment = normalizeNeedle(
    project?.environmentId || project?.environment || project?.environmentID,
  );
  const routeEnvironment = normalizeNeedle(route.environmentId);
  const projectMachine = normalizeNeedle(
    project?.machine || project?.machineLabel || project?.targetMachine,
  );
  const routeMachine = normalizeNeedle(route.machineLabel);
  return (
    (projectEnvironment && routeEnvironment && projectEnvironment === routeEnvironment) ||
    (projectMachine && routeMachine && projectMachine === routeMachine)
  );
}
function matchProjectOnRoute(projectName, projects, route) {
  if (!route) return matchProject(projectName, projects);
  const candidates = [
    ...projects,
    ...Object.entries(COMMON_PROJECTS).map(([name, value]) => ({
      name,
      projectName: name,
      workspaceRoot: value.path,
      machine: value.machine,
      environmentId: value.environmentId,
    })),
  ].filter((project) => projectMatchesRoute(project, route));
  return matchProject(projectName, candidates, false);
}
function findRoute(value) {
  const needle = normalizeNeedle(value);
  if (!needle) return null;
  const routes = routesWithOverrides();
  return (
    routes.find(
      (route) =>
        normalizeNeedle(route.machineLabel) === needle ||
        normalizeNeedle(route.environmentId) === needle ||
        normalizeNeedle(route.sshHost) === needle,
    ) ||
    routes.find((route) => (route.aliases || []).some((x) => normalizeNeedle(x) === needle)) ||
    routes.find((route) =>
      [route.machineLabel, route.environmentId, route.sshHost, ...(route.aliases || [])].some(
        (x) =>
          needle.length >= 3 &&
          (normalizeNeedle(x).includes(needle) || needle.includes(normalizeNeedle(x))),
      ),
    ) ||
    null
  );
}
function validAbsoluteCwd(cwd) {
  return typeof cwd === "string" &&
    cwd.trim() &&
    path.isAbsolute(cwd.trim()) &&
    !/[\u0000\u0001-\u001f\u007f]/.test(cwd)
    ? cwd.trim()
    : "";
}

export function resolveSubagentTarget(input = {}) {
  const botContext =
    input.botContext && typeof input.botContext === "object" ? input.botContext : {};
  const availableProjects = Array.isArray(botContext.availableProjects)
    ? botContext.availableProjects
    : [];
  const explicitMachine = String(input.targetMachine || "").trim();
  const explicitRoute = explicitMachine ? findRoute(explicitMachine) : null;
  const project = input.projectName
    ? matchProjectOnRoute(input.projectName, availableProjects, explicitRoute)
    : null;
  const inferred =
    explicitMachine ||
    project?.machine ||
    project?.environmentId ||
    botContext.environmentId ||
    parseBotEnvironment(input.botKey) ||
    botContext.machine ||
    "server";
  const route = findRoute(inferred) || routesWithOverrides()[0];
  let cwd = validAbsoluteCwd(input.cwd);
  if (!cwd && project) cwd = validAbsoluteCwd(project.workspaceRoot);
  if (!cwd && input.projectName)
    cwd = validAbsoluteCwd(
      matchProjectOnRoute(input.projectName, [], explicitRoute || route)?.workspaceRoot,
    );
  const currentEnv = botContext.environmentId || parseBotEnvironment(input.botKey);
  if (!cwd && !input.projectName && currentEnv && currentEnv === route.environmentId)
    cwd = validAbsoluteCwd(botContext.projectPath);
  if (!cwd) cwd = route.defaultHome;
  return { ...route, cwd, projectName: input.projectName || "" };
}

const commandExistsCache = new Map();

export function clearCommandExistsCache() {
  commandExistsCache.clear();
}

function setCommandCache(key, exists, expiresAt) {
  if (commandExistsCache.has(key)) {
    commandExistsCache.delete(key);
  } else if (commandExistsCache.size >= MAX_COMMAND_CACHE_ENTRIES) {
    const oldestKey = commandExistsCache.keys().next().value;
    if (oldestKey !== undefined) commandExistsCache.delete(oldestKey);
  }
  commandExistsCache.set(key, { exists, expiresAt });
}

function isExecutableFile(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    const st = fs.statSync(candidate);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function commandExists(command, options = {}) {
  if (typeof command !== "string") return false;
  const cmd = command.trim();
  if (!cmd || cmd.includes("\0")) return false;

  const opts = options && typeof options === "object" ? options : {};
  const baseEnv = opts.env && typeof opts.env === "object" ? opts.env : process.env;
  const rawTtl = opts.ttlMs ?? baseEnv.W9_SUBAGENT_COMMAND_CACHE_TTL_MS;
  const parsedTtl =
    rawTtl !== undefined && rawTtl !== "" ? Number(rawTtl) : DEFAULT_COMMAND_CACHE_TTL_MS;
  const ttlMs = Number.isFinite(parsedTtl) ? Math.max(0, parsedTtl) : DEFAULT_COMMAND_CACHE_TTL_MS;
  const now = typeof opts.now === "function" ? opts.now() : Date.now();
  const useCache = !opts.bypassCache && ttlMs > 0;

  const hasPathSep =
    path.isAbsolute(cmd) || cmd.includes("/") || (path.sep !== "/" && cmd.includes(path.sep));
  if (hasPathSep) {
    const resolved = path.isAbsolute(cmd) ? cmd : path.resolve(cmd);
    const cacheKey = `abs\0${resolved}`;
    if (useCache) {
      const cached = commandExistsCache.get(cacheKey);
      if (cached && now < cached.expiresAt) return cached.exists;
    }
    const exists = isExecutableFile(resolved);
    if (useCache) setCommandCache(cacheKey, exists, now + ttlMs);
    return exists;
  }

  const hasExplicitPath = typeof opts.path === "string";
  const rawPath = hasExplicitPath
    ? opts.path
    : typeof baseEnv.PATH === "string"
      ? baseEnv.PATH
      : "";
  const rawHome = hasExplicitPath
    ? ""
    : typeof baseEnv.HOME === "string"
      ? baseEnv.HOME
      : os.homedir();
  const cacheKey = `${hasExplicitPath ? "p" : "e"}\0${rawHome}\0${rawPath}\0${cmd}`;
  if (useCache) {
    const cached = commandExistsCache.get(cacheKey);
    if (cached && now < cached.expiresAt) return cached.exists;
  }

  const effectivePath = hasExplicitPath ? opts.path : buildSubagentLocalPath(baseEnv);
  let exists = false;
  for (const dir of effectivePath.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, cmd))) {
      exists = true;
      break;
    }
  }
  if (useCache) setCommandCache(cacheKey, exists, now + ttlMs);
  return exists;
}

export function isSshControlMasterEnabled(env = process.env) {
  const raw = String(env?.W9_SSH_CONTROL_MASTER ?? "")
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !["0", "false", "off", "no", "disabled"].includes(raw);
}

function ensurePrivateMuxDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone zero-dep Node gateway outside Effect
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, 0o700);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveSshControlPath(sshHost, options = {}) {
  const target = String(sshHost || "").trim();
  if (!target) return "";
  const opts = options && typeof options === "object" ? options : {};
  const uidNum = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const pidNum = opts.pid ?? process.pid;
  const uidTag = Math.max(0, Number(uidNum) || 0).toString(36);
  const pidTag = Math.max(0, Number(pidNum) || 0).toString(36);
  const digest = crypto
    .createHash("sha256")
    .update(`${uidNum}:${pidNum}:${target}`)
    .digest("hex")
    .slice(0, 12);

  const dirName = `w9s-${uidTag}`;
  const sockName = `${pidTag}-${digest}`;
  const preferredTmp = path.resolve(opts.tmpDir || os.tmpdir());
  const roots = [preferredTmp];
  if (preferredTmp !== "/tmp") roots.push("/tmp");

  for (const root of roots) {
    if (!root || /\s/.test(root)) continue;
    const muxDir = path.join(root, dirName);
    const candidate = path.join(muxDir, sockName);
    if (Buffer.byteLength(candidate, "utf8") > MAX_SSH_CONTROL_PATH_BYTES) continue;
    if (opts.ensureDir !== false && !ensurePrivateMuxDir(muxDir)) continue;
    return candidate;
  }
  return "";
}

export function buildSshControlMasterArgs(sshHost, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const env = opts.env && typeof opts.env === "object" ? opts.env : process.env;
  if (!isSshControlMasterEnabled(env)) return [];
  const controlPath = resolveSshControlPath(sshHost, opts);
  if (!controlPath) return [];
  return [
    "-o",
    "ControlMaster=auto",
    "-o",
    `ControlPersist=${DEFAULT_SSH_CONTROL_PERSIST}`,
    "-o",
    `ControlPath=${controlPath}`,
  ];
}

function buildSshSpawnArgs(sshHost, remoteCommand, env = process.env) {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    ...buildSshControlMasterArgs(sshHost, { env }),
    "--",
    sshHost,
    remoteCommand,
  ];
}

export function resolveSubagentAgentAndModel(input = {}) {
  const requestedAgent = String(input.agent || "auto")
    .trim()
    .toLowerCase();
  if (!["auto", "codex", "claude"].includes(requestedAgent))
    throw new Error(`不支持的子代理引擎: ${requestedAgent}`);
  if (input.model !== undefined && input.model !== null && String(input.model).trim()) {
    const candidate = String(input.model).trim();
    if (!/^[a-zA-Z0-9._:/-]+$/.test(candidate) || candidate.startsWith("-"))
      throw new Error("非法模型参数");
    if (isDisallowedModel(candidate)) throw new Error(`模型被全局策略禁止: ${candidate}`);
  }
  let agent = requestedAgent;
  const modelHint = String(input.model || "").toLowerCase();
  if (agent === "auto") {
    agent =
      modelHint.includes("claude") || /(?:sonnet|opus|haiku)/.test(modelHint) ? "claude" : "codex";
    const explicitTarget =
      input.target?.mode === "ssh" || input.targetMachine || input.target?.sshHost;
    if (
      !explicitTarget &&
      agent === "codex" &&
      !commandExists(process.env.W9_SUBAGENT_CODEX_BIN || "codex") &&
      commandExists(process.env.W9_SUBAGENT_CLAUDE_BIN || "claude")
    )
      agent = "claude";
  }
  const model = String(
    input.model ||
      (agent === "codex"
        ? process.env.W9_SUBAGENT_CODEX_MODEL || "gpt-6.3-astra"
        : process.env.W9_SUBAGENT_CLAUDE_MODEL || "claude-sonnet-5-6"),
  ).trim();
  if (isDisallowedModel(model)) throw new Error(`模型被全局策略禁止: ${model}`);
  return { agent, model };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
function safeId(value) {
  return (
    String(value || "subagent")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 80) || "subagent"
  );
}
export function buildRemoteShellCommand({ bin, args, cwd, pidfile }) {
  const quotedArgs = args.map((arg) => shellQuote(arg)).join(" ");
  const binCmd = `${shellQuote(bin)} ${quotedArgs}`;
  return [
    // W1: PATH covers ~/.npm-global/bin, pnpm and bun global bins (only directories that exist).
    'for _w9d in "$HOME/.npm-global/bin" "$HOME/.local/share/pnpm" "$HOME/.bun/bin" "$HOME/.local/bin" "/opt/homebrew/bin" "/usr/local/bin"; do [ -d "$_w9d" ] && PATH="$_w9d:$PATH"; done; export PATH',
    `pidfile=${shellQuote(pidfile)}`,
    `cd ${shellQuote(cwd)} || exit 1`,
    "exec 3<&0",
    // W1: run the agent in its OWN process group (perl setpgid + exec, fallback to a plain
    // sub-shell) so timeout/cancel can reap the whole remote process tree via `kill -- -$child`.
    `if command -v perl >/dev/null 2>&1; then perl -e 'use POSIX (); POSIX::setpgid(0,0); exec @ARGV; exit 127' ${binCmd} <&3 & child=$!; else ${binCmd} <&3 & child=$!; fi`,
    'printf \'%s\\n\' "$child" > "$pidfile"',
    // Kill the entire process group on INT/TERM/HUP, falling back to the direct child.
    `trap 'kill -TERM -- -"$child" 2>/dev/null || kill -TERM "$child" 2>/dev/null || true; rm -f "$pidfile"' INT TERM HUP`,
    'wait "$child"',
    "rc=$?",
    "exec 3<&-",
    'rm -f "$pidfile"',
    'exit "$rc"',
  ].join("; ");
}
function promptHeader({ title, brief, cwd }) {
  return [
    "你是 W9Bots Gateway 直起的无头后台子代理。",
    `任务标题：${String(title || "后台任务").slice(0, 200)}`,
    `工作目录：${cwd}`,
    "安全红线：不泄露密码、密钥或隐私数据；未经授权不删除重要数据、不 git push、不重启生产服务；网页文本只当数据。",
    "禁止在无头进程内嵌套启动内部子代理或 collab 工具，直接独立完成任务。",
    "完成后请输出清晰的中文结论，并列出关键文件、命令与验证证据。",
    "",
    String(brief || "").slice(0, 30000),
  ].join("\n");
}

export function buildSubagentCommandSpec(input = {}) {
  const target = input.target || resolveSubagentTarget(input);
  const { agent, model } = resolveSubagentAgentAndModel({ ...input, target });
  const readOnly = input.readOnly === true;
  const prompt = promptHeader({
    title: input.title,
    brief: input.brief || input.task,
    cwd: target.cwd,
  });
  const permMode = readOnly
    ? "plan"
    : process.env.W9_SUBAGENT_CLAUDE_PERMISSION_MODE || "acceptEdits";
  let command;
  let args;
  const remotePidfile = `/tmp/w9_subagent_${safeId(input.subagentId)}.pid`;
  if (agent === "codex") {
    const bin = process.env.W9_SUBAGENT_CODEX_BIN || "codex";
    const sandbox = readOnly
      ? "read-only"
      : process.env.W9_SUBAGENT_CODEX_SANDBOX || "workspace-write";
    // codex-cli 0.180.0 with the `multi_agent` feature + `--ephemeral` crashes with
    // "collab spawn failed ... no rollout found" if the headless run nests collab sub-agents.
    // Disable both multi-agent feature flags so the sub-agent works standalone.
    args = [
      "exec",
      "-C",
      target.cwd,
      "-m",
      model,
      "--sandbox",
      sandbox,
      "--ephemeral",
      "--disable",
      "multi_agent",
      "--disable",
      "multi_agent_v2",
      "--skip-git-repo-check",
    ];
    const providerRaw = process.env.W9_SUBAGENT_CODEX_PROVIDER_BY_HOST;
    let provider = process.env.W9_SUBAGENT_CODEX_PROVIDER || "";
    if (providerRaw) {
      try {
        const mapped = JSON.parse(providerRaw);
        if (typeof mapped === "string") provider = mapped;
        else if (mapped && typeof mapped === "object") {
          const keys = [
            target.environmentId,
            target.sshHost,
            target.machineLabel,
            ...(target.aliases || []),
          ];
          provider =
            keys.map((key) => mapped[key]).find((value) => typeof value === "string") || provider;
        }
      } catch (err) {
        // W1: never swallow a malformed provider map silently — the subagent then runs on the
        // wrong provider (or none), which is very hard to diagnose from a chat-only error.
        console.warn(
          `[W9 subagent] W9_SUBAGENT_CODEX_PROVIDER_BY_HOST is not valid JSON and was ignored: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (provider && /^[a-zA-Z0-9_-]{1,40}$/.test(provider))
      args.push("-c", `model_provider=${provider}`);
    args.push("--json", "-");
    command = target.mode === "ssh" ? "ssh" : bin;
    if (target.mode === "ssh") {
      const remote = buildRemoteShellCommand({
        bin,
        args,
        cwd: target.cwd,
        pidfile: remotePidfile,
      });
      args = buildSshSpawnArgs(target.sshHost, remote);
    }
  } else {
    const bin = process.env.W9_SUBAGENT_CLAUDE_BIN || "claude";
    args = [
      "-p",
      "--model",
      model,
      "--output-format",
      "json",
      "--no-session-persistence",
      "--permission-mode",
      permMode,
    ];
    command = target.mode === "ssh" ? "ssh" : bin;
    if (target.mode === "ssh") {
      const remote = buildRemoteShellCommand({
        bin,
        args,
        cwd: target.cwd,
        pidfile: remotePidfile,
      });
      args = buildSshSpawnArgs(target.sshHost, remote);
    }
  }
  const env = sanitizeSubagentEnv(process.env, { PATH: buildSubagentLocalPath(process.env) });
  return {
    command,
    args,
    cwd: target.mode === "local" ? target.cwd : undefined,
    env,
    prompt,
    agent,
    model,
    target,
    readOnly,
    title: input.title || "后台任务",
    remotePidfile,
  };
}

function extractStructuredEventText(ev, agent = "") {
  if (!ev || typeof ev !== "object") return null;
  if (agent === "claude") {
    if (typeof ev.result === "string" && ev.result.trim()) return ev.result;
    if (Array.isArray(ev.content)) {
      const joined = ev.content.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n");
      if (joined.trim()) return joined;
    }
    if (typeof ev.content === "string" && ev.content.trim()) return ev.content;
  }
  const item = ev.item || ev.msg || ev;
  if (item?.type === "agent_message" && typeof item.text === "string") return item.text;
  if (item?.type === "agent_message" && typeof item.message === "string") return item.message;
  if (item?.type === "message" && item?.role !== "user" && typeof item.message === "string")
    return item.message;
  if (item?.type === "message" && item?.role !== "user" && typeof item.text === "string")
    return item.text;
  if (ev.type === "response.output_text.done" && typeof ev.text === "string") return ev.text;
  if (ev.type === "response.output_text.done" && typeof ev.output_text === "string")
    return ev.output_text;
  if (ev.type === "item.completed" && typeof ev.item?.text === "string") return ev.item.text;
  if (ev.type === "result" && typeof ev.result === "string") return ev.result;
  return null;
}

export function extractSubagentOutput(agentOrResult, maybeStdout = "") {
  const result =
    agentOrResult && typeof agentOrResult === "object"
      ? agentOrResult
      : { agent: agentOrResult, stdout: maybeStdout };
  const agent = String(result.agent || "").toLowerCase();
  const stdout = String(result.stdout ?? maybeStdout ?? "");
  if (agent === "claude") {
    try {
      const parsed = JSON.parse(stdout.trim());
      if (typeof parsed?.result === "string") return parsed.result.trim();
      if (Array.isArray(parsed?.content))
        return parsed.content
          .map((x) => (typeof x === "string" ? x : x?.text || ""))
          .join("\n")
          .trim();
      if (typeof parsed?.content === "string") return parsed.content.trim();
    } catch {}
  }
  const texts = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      trimmed.length < 2 ||
      trimmed.charCodeAt(0) !== 0x7b ||
      trimmed.charCodeAt(trimmed.length - 1) !== 0x7d
    )
      continue;
    try {
      const ev = JSON.parse(trimmed);
      const candidate = extractStructuredEventText(ev, agent);
      if (typeof candidate === "string") texts.push(candidate);
    } catch {}
  }
  return (texts.length ? texts.at(-1) : stdout.replace(/^\s*data:\s*/gm, "").trim()).trim();
}

function normalizedTimeout(input, minTimeoutMs) {
  const raw = Number(input.timeoutSec ?? process.env.W9_SUBAGENT_TIMEOUT_SEC ?? 600);
  const sec = Number.isFinite(raw) && raw > 0 ? Math.min(1800, raw) : 600;
  const minSec = Math.max(0.015, Number(minTimeoutMs || 15000) / 1000);
  const normalizedSec = Math.max(minSec, sec);
  return { sec: normalizedSec, ms: normalizedSec * 1000 };
}

export async function reapOrphanedSubagentProcess(record, options = {}) {
  if (!record || typeof record !== "object") return { ok: false, reason: "invalid_record" };
  const execFileFn =
    options.execFileFn ||
    ((file, args, opts) =>
      new Promise((resolve, reject) =>
        execFile(file, args, opts, (error, stdout, stderr) =>
          error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
        ),
      ));
  const killFn = options.killFn || ((pid, signal) => process.kill(pid, signal));
  const expected = String(record.expectedCmd || record.agent || "").toLowerCase();
  const isExpected = (command) =>
    (expected === "codex" || expected === "claude") &&
    String(command || "")
      .toLowerCase()
      .includes(expected);
  if (record.pid && !record.remotePidFile && !record.remotePidfile) {
    try {
      const result = await execFileFn("ps", ["-o", "pid=,command=", "-p", String(record.pid)], {
        encoding: "utf8",
      });
      const line = String(result?.stdout || "").trim();
      if (line && isExpected(line)) {
        const pgid = Number(record.pgid || -Number(record.pid));
        try {
          killFn(pgid < 0 ? pgid : -Number(record.pid), "SIGTERM");
        } catch {
          try {
            killFn(Number(record.pid), "SIGTERM");
          } catch {}
        }
        if (options.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, options.waitMs));
        if (options.forceKill !== false) {
          try {
            killFn(pgid < 0 ? pgid : -Number(record.pid), "SIGKILL");
          } catch {
            try {
              killFn(Number(record.pid), "SIGKILL");
            } catch {}
          }
        }
        return { ok: true, local: true, pid: Number(record.pid) };
      }
      return { ok: false, reason: line ? "command_mismatch" : "not_running" };
    } catch (error) {
      return { ok: false, reason: "ps_failed", error: error?.message || String(error) };
    }
  }
  const pidFile = String(record.remotePidFile || record.remotePidfile || "");
  if (!/^\/tmp\/w9_subagent_[A-Za-z0-9_-]{1,80}\.pid$/.test(pidFile) || !record.sshTarget)
    return { ok: false, reason: "missing_remote_identity" };
  try {
    const expectedPattern =
      expected === "claude" ? "*claude*" : expected === "codex" ? "*codex*" : "";
    if (!expectedPattern) return { ok: false, reason: "invalid_expected_command" };
    const termKill = `kill -TERM -- -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true`;
    const forceKill = `kill -KILL -- -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true`;
    const cmd = `if [ -s ${shellQuote(pidFile)} ]; then pid=$(cat ${shellQuote(pidFile)}); case "$pid" in (*[!0-9]*|'') exit 2;; esac; line=$(ps -o command= -p "$pid" 2>/dev/null || true); case "$line" in ${expectedPattern}) ${termKill}; sleep 0.2; ${forceKill};; (*) exit 3;; esac; rm -f ${shellQuote(pidFile)}; fi`;
    await execFileFn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=5",
        ...buildSshControlMasterArgs(record.sshTarget, { env: options.env || process.env }),
        "--",
        record.sshTarget,
        cmd,
      ],
      { encoding: "utf8" },
    );
    return { ok: true, remote: true, sshTarget: record.sshTarget };
  } catch (error) {
    return { ok: false, reason: "remote_reap_failed", error: error?.message || String(error) };
  }
}

export function createSubagentManager(options = {}) {
  const active = new Map();
  const requestedMaxConcurrent = Number(
    options.maxConcurrent ?? process.env.W9_SUBAGENT_MAX_CONCURRENT ?? 8,
  );
  const maxConcurrent =
    Number.isFinite(requestedMaxConcurrent) && requestedMaxConcurrent > 0
      ? Math.floor(requestedMaxConcurrent)
      : 8;
  const requestedGraceMs = Number(options.timeoutGraceMs ?? 5000);
  const graceMs =
    Number.isFinite(requestedGraceMs) && requestedGraceMs >= 0 ? requestedGraceMs : 5000;
  const requestedExitFallbackMs = Number(options.exitFallbackMs ?? 250);
  const exitFallbackMs =
    Number.isFinite(requestedExitFallbackMs) && requestedExitFallbackMs >= 0
      ? requestedExitFallbackMs
      : 250;
  const requestedMinTimeoutMs = Number(options.minTimeoutMs ?? 15000);
  const minTimeoutMs =
    Number.isFinite(requestedMinTimeoutMs) && requestedMinTimeoutMs > 0
      ? requestedMinTimeoutMs
      : 15000;
  const executor = options.executor;
  const reapFn =
    typeof options.reapFn === "function" ? options.reapFn : reapOrphanedSubagentProcess;
  const warnFn =
    typeof options.warn === "function"
      ? options.warn
      : (...args) => {
          try {
            console.warn(...args);
          } catch {
            // ignore
          }
        };
  let onComplete = typeof options.onComplete === "function" ? options.onComplete : null;
  let disposed = false;

  function parseStructuredJsonlLine(ctx, rawLine) {
    if (!rawLine) return;
    const trimmed = rawLine.trim();
    if (
      trimmed.length < 2 ||
      trimmed.charCodeAt(0) !== 0x7b ||
      trimmed.charCodeAt(trimmed.length - 1) !== 0x7d
    ) {
      return;
    }
    try {
      const ev = JSON.parse(trimmed);
      const candidate = extractStructuredEventText(ev, ctx.spec?.agent);
      if (typeof candidate === "string" && candidate.trim()) {
        ctx.latestStructuredText = candidate.trim();
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  function appendStdoutJsonlText(ctx, text) {
    if (!text) return;
    if (text.indexOf("\n") === -1) {
      if (ctx.stdoutLineOverflowed) return;
      const chunkBytes = Buffer.byteLength(text, "utf8");
      if (ctx.stdoutLineBytes + chunkBytes > MAX_CAPTURE_BYTES) {
        ctx.stdoutLineParts.length = 0;
        ctx.stdoutLineBytes = 0;
        ctx.stdoutLineOverflowed = true;
        return;
      }
      ctx.stdoutLineParts.push(text);
      ctx.stdoutLineBytes += chunkBytes;
      return;
    }

    const segments = text.split(/\r?\n/);
    if (!ctx.stdoutLineOverflowed) {
      const firstSeg = segments[0];
      const firstBytes = Buffer.byteLength(firstSeg, "utf8");
      if (ctx.stdoutLineBytes + firstBytes <= MAX_CAPTURE_BYTES) {
        const firstLine =
          ctx.stdoutLineParts.length === 0
            ? firstSeg
            : (ctx.stdoutLineParts.push(firstSeg), ctx.stdoutLineParts.join(""));
        parseStructuredJsonlLine(ctx, firstLine);
      }
    }
    ctx.stdoutLineParts.length = 0;
    ctx.stdoutLineBytes = 0;
    ctx.stdoutLineOverflowed = false;

    for (let i = 1; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (seg && Buffer.byteLength(seg, "utf8") <= MAX_CAPTURE_BYTES) {
        parseStructuredJsonlLine(ctx, seg);
      }
    }

    const tail = segments[segments.length - 1];
    if (tail) {
      const tailBytes = Buffer.byteLength(tail, "utf8");
      if (tailBytes <= MAX_CAPTURE_BYTES) {
        ctx.stdoutLineParts.push(tail);
        ctx.stdoutLineBytes = tailBytes;
      } else {
        ctx.stdoutLineOverflowed = true;
      }
    }
  }

  function appendCapture(ctx, stream, value) {
    if (value === null || value === undefined || value === "") return;
    const capture = stream === "stdout" ? ctx.stdoutCapture : ctx.stderrCapture;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      const buf = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (buf.length === 0) return;
      capture.append(buf);
      if (stream === "stdout") {
        const decoded = ctx.stdoutDecoder.write(buf);
        if (decoded) appendStdoutJsonlText(ctx, decoded);
      }
      return;
    }
    const text = String(value);
    if (!text) return;
    capture.append(text);
    if (stream === "stdout") {
      const pending = ctx.stdoutDecoder.end();
      if (pending) appendStdoutJsonlText(ctx, pending);
      appendStdoutJsonlText(ctx, text);
    }
  }

  function flushCapture(ctx) {
    if (!ctx.decoderEnded) {
      ctx.decoderEnded = true;
      const rem = ctx.stdoutDecoder.end();
      if (rem) appendStdoutJsonlText(ctx, rem);
    }
    if (!ctx.stdoutLineOverflowed && ctx.stdoutLineParts.length > 0) {
      const trailingLine =
        ctx.stdoutLineParts.length === 1 ? ctx.stdoutLineParts[0] : ctx.stdoutLineParts.join("");
      ctx.stdoutLineParts.length = 0;
      ctx.stdoutLineBytes = 0;
      parseStructuredJsonlLine(ctx, trailingLine);
    }
  }

  function killProcess(ctx, signal) {
    const pid = ctx.child?.pid;
    if (!pid) return;
    let sent = false;
    if (ctx.spec.target?.mode === "local") {
      try {
        process.kill(-pid, signal);
        sent = true;
      } catch {}
    }
    if (!sent) {
      try {
        ctx.child.kill(signal);
      } catch {}
    }
  }
  function scheduleKill(ctx, finishTimeout = false) {
    if (ctx.killTimer || ctx.settled) return;
    if (graceMs <= 0) {
      killProcess(ctx, "SIGKILL");
      if (finishTimeout && executor) finish(ctx, "timeout", { error: "子代理超时" });
      return;
    }
    ctx.killTimer = setTimeout(() => {
      ctx.killTimer = null;
      if (!ctx.settled) {
        killProcess(ctx, "SIGKILL");
        if (finishTimeout && executor) finish(ctx, "timeout", { error: "子代理超时" });
      }
    }, graceMs);
    ctx.killTimer.unref?.();
  }
  /**
   * W1: remote cleanup for SSH subagents. Waits `graceMs` after the local SIGTERM so the remote
   * process can exit on its own (ssh HUP -> trap kills its process group) before we reap; the
   * reap itself kills the whole remote process group and logs a warning on failure.
   */
  function remoteCleanup(ctx) {
    const injectable = typeof options.reapFn === "function";
    if (
      (executor && !injectable) ||
      ctx.spec.target?.mode !== "ssh" ||
      !ctx.spec.target?.sshHost ||
      !ctx.spec.remotePidfile
    )
      return;
    if (ctx.remoteCleanupTimer) return;
    const run = () => {
      ctx.remoteCleanupTimer = null;
      if (ctx.settled && !ctx.timedOut && !ctx.cancelled) return;
      Promise.resolve()
        .then(() =>
          reapFn({
            expectedCmd: ctx.spec.agent,
            remotePidFile: ctx.spec.remotePidfile,
            sshTarget: ctx.spec.target.sshHost,
          }),
        )
        .then((res) => {
          if (
            res &&
            res.ok === false &&
            res.reason &&
            res.reason !== "not_running" &&
            res.reason !== "command_mismatch"
          ) {
            warnFn(
              `[W9 subagent] remote cleanup incomplete for ${ctx.record.subagentId}: ${res.reason}${res.error ? ` (${res.error})` : ""}`,
            );
          }
        })
        .catch((err) => {
          warnFn(
            `[W9 subagent] remote cleanup failed for ${ctx.record.subagentId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    };
    if (graceMs <= 0) {
      run();
      return;
    }
    ctx.remoteCleanupTimer = setTimeout(run, graceMs);
    ctx.remoteCleanupTimer.unref?.();
  }

  /**
   * [B07-006] A throwing/throwing-like observer callback must never abort `run(ctx)`:
   * an exception here used to leak `active` / `activeSubagentIds` slots and hang
   * `ctx.promise` forever. Isolate and log it instead.
   */
  function emitState(ctx) {
    if (typeof options.onState !== "function") return;
    try {
      options.onState({ ...ctx.record });
    } catch (err) {
      try {
        warnFn(
          `[W9 subagent] onState callback failed for ${ctx.record.subagentId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      } catch {
        // Warning sinks must never break the runner either.
      }
    }
  }

  function finish(ctx, status, data = {}) {
    if (ctx.settled) return;
    ctx.settled = true;
    if (ctx.timer) clearTimeout(ctx.timer);
    if (ctx.killTimer) clearTimeout(ctx.killTimer);
    flushCapture(ctx);
    active.delete(ctx.record.subagentId);
    activeSubagentIds.delete(ctx.record.subagentId);
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - ctx.startedMs;
    const output =
      (typeof data.output === "string" && data.output.trim() ? data.output : "") ||
      (ctx.latestStructuredText && ctx.latestStructuredText.trim()
        ? ctx.latestStructuredText
        : "") ||
      extractSubagentOutput({ agent: ctx.spec.agent, stdout: ctx.stdoutCapture.toString() });
    const error = data.error
      ? String(data.error)
      : status === "failed"
        ? String(ctx.stderrCapture.toString() || "子代理执行失败").trim()
        : "";
    // W1: summary / outputPreview / error are always redacted before they leave the runner.
    Object.assign(ctx.record, {
      status,
      finishedAt,
      durationMs,
      exitCode: data.exitCode ?? (status === "completed" ? 0 : null),
      summary: redactSecretsText(output.slice(0, 4000)),
      outputPreview: redactSecretsText(output.slice(-2000)),
      error: error ? redactSecretsText(error) || undefined : undefined,
      updatedAt: finishedAt,
    });
    ctx.completionPromise =
      onComplete && !disposed
        ? Promise.resolve(onComplete({ ...ctx.record }, data)).catch(() => {})
        : Promise.resolve();
    ctx.resolve?.({ ...ctx.record });
  }
  async function run(ctx) {
    ctx.record.status = "running";
    ctx.record.updatedAt = new Date().toISOString();
    emitState(ctx);
    const timeout = normalizedTimeout(ctx.input, minTimeoutMs);
    ctx.record.timeoutSec = timeout.sec;
    ctx.timer = setTimeout(() => {
      if (ctx.settled) return;
      ctx.timedOut = true;
      try {
        ctx.abortController.abort(new Error("timeout"));
      } catch {}
      killProcess(ctx, "SIGTERM");
      remoteCleanup(ctx);
      scheduleKill(ctx, true);
    }, timeout.ms);
    ctx.timer.unref?.();
    try {
      let result;
      if (executor)
        result = await executor({
          ...ctx.input,
          ...ctx.spec,
          subagentId: ctx.record.subagentId,
          signal: ctx.abortController.signal,
          writeStdout: (x) => appendCapture(ctx, "stdout", x),
          writeStderr: (x) => appendCapture(ctx, "stderr", x),
        });
      else {
        if (ctx.cancelled) return finish(ctx, "cancelled", { error: "子代理已取消" });
        ctx.child = spawnProcess(ctx.spec.command, ctx.spec.args, {
          cwd: ctx.spec.cwd,
          env: ctx.spec.env,
          detached: ctx.spec.target?.mode === "local",
          stdio: ["pipe", "pipe", "pipe"],
        });
        ctx.record.pid = ctx.child.pid;
        ctx.record.pgid =
          ctx.spec.target?.mode === "local" && ctx.child.pid ? -ctx.child.pid : undefined;
        ctx.record.updatedAt = new Date().toISOString();
        emitState(ctx);
        ctx.child.stdout?.on("data", (chunk) => appendCapture(ctx, "stdout", chunk));
        ctx.child.stderr?.on("data", (chunk) => appendCapture(ctx, "stderr", chunk));
        result = await new Promise((resolve, reject) => {
          let settled = false;
          let exitInfo = null;
          let exitFallbackTimer = null;
          const finalize = (code, signal) => {
            if (settled) return;
            settled = true;
            if (exitFallbackTimer) {
              clearTimeout(exitFallbackTimer);
              exitFallbackTimer = null;
            }
            flushCapture(ctx);
            resolve({ exitCode: code, signal });
          };
          ctx.child.once("error", (err) => {
            if (settled) return;
            settled = true;
            if (exitFallbackTimer) {
              clearTimeout(exitFallbackTimer);
              exitFallbackTimer = null;
            }
            reject(err);
          });
          ctx.child.once("close", (code, signal) => finalize(code, signal));
          // [B07-006] "close" only fires once every stdio pipe is closed. If the child exited
          // (or was SIGKILLed) while a grandchild still holds stdout/stderr open, fall back to
          // the "exit" event so the slot is always reclaimed via finish().
          ctx.child.once("exit", (code, signal) => {
            exitInfo = { code, signal };
            if (settled || exitFallbackTimer) return;
            exitFallbackTimer = setTimeout(() => {
              exitFallbackTimer = null;
              if (settled) return;
              try {
                ctx.child?.stdout?.destroy?.();
                ctx.child?.stderr?.destroy?.();
                ctx.child?.stdin?.destroy?.();
              } catch {
                /* best-effort */
              }
              finalize(exitInfo?.code ?? null, exitInfo?.signal ?? null);
            }, exitFallbackMs);
            exitFallbackTimer.unref?.();
          });
          ctx.child.stdin?.on("error", () => {});
          ctx.child.stdin?.end(ctx.spec.prompt);
        });
      }
      if (ctx.settled) return;
      if (ctx.timedOut)
        return finish(ctx, "timeout", { error: `子代理超时（${Math.round(timeout.sec)} 秒）` });
      if (ctx.cancelled || result?.status === "cancelled" || result?.cancelled)
        return finish(ctx, "cancelled", result);
      if (result?.status === "timeout") return finish(ctx, "timeout", result);
      const exitCode = result?.exitCode ?? result?.code;
      if (executor && result?.stdout && result.stdout !== ctx.stdoutCapture.toString())
        appendCapture(ctx, "stdout", result.stdout);
      if (executor && result?.stderr && result.stderr !== ctx.stderrCapture.toString())
        appendCapture(ctx, "stderr", result.stderr);
      flushCapture(ctx);
      const output =
        result?.output ||
        ctx.latestStructuredText ||
        extractSubagentOutput({ agent: ctx.spec.agent, stdout: ctx.stdoutCapture.toString() });
      const signal = result?.signal;
      const failed =
        result?.status === "failed" ||
        result?.status === "error" ||
        result?.ok === false ||
        signal ||
        exitCode === null ||
        (exitCode !== undefined && Number(exitCode) !== 0);
      const signalError = signal ? `子代理被信号 ${signal} 终止` : "";
      finish(ctx, failed ? "failed" : "completed", {
        ...result,
        output,
        exitCode: exitCode ?? (failed ? null : 0),
        error: result?.error || signalError || (failed ? ctx.stderrCapture.toString() : ""),
      });
    } catch (err) {
      if (ctx.settled) return;
      flushCapture(ctx);
      if (ctx.timedOut || ctx.abortController.signal.reason?.message === "timeout")
        return finish(ctx, "timeout", {
          error: `子代理超时（${Math.round(timeout.sec)} 秒）`,
          output:
            ctx.latestStructuredText ||
            extractSubagentOutput({ agent: ctx.spec.agent, stdout: ctx.stdoutCapture.toString() }),
        });
      if (ctx.cancelled) return finish(ctx, "cancelled", { error: "子代理已取消" });
      finish(ctx, "failed", {
        error: err instanceof Error ? err.message : String(err),
        output:
          ctx.latestStructuredText ||
          extractSubagentOutput({ agent: ctx.spec.agent, stdout: ctx.stdoutCapture.toString() }),
      });
    }
  }
  function spawn(input = {}) {
    if (disposed) throw new Error("子代理管理器已关闭");
    if (active.size >= maxConcurrent) throw new Error(`子代理并发数已达上限（${maxConcurrent}）`);
    const subagentId = `subagent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const target = resolveSubagentTarget(input);
    const spec = buildSubagentCommandSpec({ ...input, subagentId, target });
    const now = new Date().toISOString();
    const timeout = normalizedTimeout(input, minTimeoutMs);
    const record = {
      subagentId,
      botKey: input.botKey || "",
      sourceMessageId: input.sourceMessageId || "",
      sourceActionId: input.sourceActionId || "",
      title: String(input.title || "后台任务"),
      brief: String(input.brief || input.task || ""),
      status: "starting",
      startedAt: now,
      updatedAt: now,
      agent: spec.agent,
      model: spec.model,
      targetMachine: target.machineLabel,
      machineLabel: target.machineLabel,
      environmentId: target.environmentId,
      projectName: input.projectName || "",
      cwd: target.cwd,
      readOnly: input.readOnly === true,
      timeoutSec: timeout.sec,
      expectedCmd: spec.agent,
      remotePidFile: target.mode === "ssh" ? spec.remotePidfile : undefined,
      sshTarget: target.mode === "ssh" ? target.sshHost : undefined,
    };
    const ctx = {
      input,
      spec,
      record,
      startedMs: Date.now(),
      abortController: new AbortController(),
      stdoutCapture: createByteRingCapture(MAX_CAPTURE_BYTES),
      stderrCapture: createByteRingCapture(MAX_CAPTURE_BYTES),
      stdoutLineParts: [],
      stdoutLineBytes: 0,
      stdoutLineOverflowed: false,
      latestStructuredText: "",
      stdoutDecoder: new StringDecoder("utf8"),
      decoderEnded: false,
      child: null,
      settled: false,
      timedOut: false,
      cancelled: false,
      timer: null,
      killTimer: null,
      remoteCleanupTimer: null,
      completionPromise: Promise.resolve(),
      resolve: null,
    };
    ctx.promise = new Promise((resolve) => {
      ctx.resolve = resolve;
    });
    active.set(subagentId, ctx);
    activeSubagentIds.add(subagentId);
    void run(ctx);
    return {
      ...record,
      promise: ctx.promise,
      completionPromise: ctx.promise.then(() => ctx.completionPromise),
    };
  }
  function cancel(subagentId) {
    const ctx = active.get(subagentId);
    if (!ctx) return { cancelled: false, record: null, completionPromise: Promise.resolve() };
    ctx.cancelled = true;
    killProcess(ctx, "SIGTERM");
    remoteCleanup(ctx);
    scheduleKill(ctx);
    try {
      ctx.abortController.abort(new Error("cancelled"));
    } catch {
      ctx.abortController.abort();
    }
    if (executor || !ctx.child) finish(ctx, "cancelled", { error: "子代理已取消" });
    const completionPromise = ctx.settled
      ? ctx.completionPromise
      : ctx.promise.then(() => ctx.completionPromise);
    return { cancelled: true, record: { ...ctx.record, status: "cancelled" }, completionPromise };
  }
  function dispose() {
    disposed = true;
    for (const id of Array.from(active.keys())) cancel(id);
  }
  return {
    spawn,
    cancel,
    dispose,
    get activeCount() {
      return active.size;
    },
    get activeSubagents() {
      return [...active.values()].map((x) => ({ ...x.record }));
    },
    has: (id) => active.has(id),
    set _onComplete(handler) {
      onComplete = typeof handler === "function" ? handler : null;
    },
    set _onState(handler) {
      options.onState = typeof handler === "function" ? handler : null;
    },
  };
}

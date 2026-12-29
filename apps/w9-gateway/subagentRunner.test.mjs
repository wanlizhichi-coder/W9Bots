/* oxlint-disable t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  activeSubagentIds,
  buildSshControlMasterArgs,
  buildSubagentCommandSpec,
  clearCommandExistsCache,
  commandExists,
  createByteRingCapture,
  createSubagentManager,
  isSshControlMasterEnabled,
  reapOrphanedSubagentProcess,
  resolveSshControlPath,
  resolveSubagentAgentAndModel,
  truncateUtf8Tail,
} from "./subagentRunner.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const fs = NodeFS;
const fsp = NodeFSP;
const os = NodeOS;
const path = NodePath;

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

async function makeTempDir(t, prefix = "w9-subagent-tcw-") {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    clearCommandExistsCache();
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("commandExists scans PATH via fs.accessSync(X_OK), rejects non-executables/directories, and caches with TTL + PATH fingerprint", async (t) => {
  clearCommandExistsCache();
  const dirA = await makeTempDir(t, "w9-cmd-a-");
  const dirB = await makeTempDir(t, "w9-cmd-b-");

  // Directory with the same name as a binary (has 0o755 search bit) must NOT count as an executable file.
  await fsp.mkdir(path.join(dirA, "fake-tool"), { mode: 0o755 });
  // Non-executable regular file (0o644) must NOT count as executable.
  const nonExecPath = path.join(dirA, "plain-file");
  await fsp.writeFile(nonExecPath, "#!/bin/sh\necho hi\n", { mode: 0o644 });
  await fsp.chmod(nonExecPath, 0o644);

  // Actual executable binary in dirB.
  const realBin = path.join(dirB, "fake-tool");
  await fsp.writeFile(realBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  await fsp.chmod(realBin, 0o755);

  // Symlink to executable file.
  const symlinkBin = path.join(dirB, "linked-tool");
  await fsp.symlink(realBin, symlinkBin);

  const isolatedHome = path.join(dirA, "empty-home");
  const envAOnly = { HOME: isolatedHome, PATH: dirA };
  const envAB = { HOME: isolatedHome, PATH: `${dirA}${path.delimiter}${dirB}` };

  assert.equal(commandExists("", { env: envAB }), false);
  assert.equal(commandExists("   ", { env: envAB }), false);
  assert.equal(commandExists("bad\0cmd", { env: envAB }), false);
  assert.equal(commandExists(null, { env: envAB }), false);

  // Directory and 0o644 file in dirA are skipped; dirB executable wins when dirB is in PATH.
  assert.equal(commandExists("fake-tool", { env: envAOnly }), false);
  assert.equal(commandExists("plain-file", { env: envAOnly }), false);
  assert.equal(commandExists("fake-tool", { env: envAB }), true);
  assert.equal(commandExists("linked-tool", { env: envAB }), true);

  // Absolute path checks X_OK + regular file semantics too.
  assert.equal(commandExists(realBin), true);
  assert.equal(commandExists(symlinkBin), true);
  assert.equal(commandExists(nonExecPath), false);
  assert.equal(commandExists(path.join(dirA, "fake-tool")), false);
  assert.equal(commandExists(path.join(dirA, "missing-bin")), false);

  // Cache hit within TTL avoids re-reading disk; advancing clock past TTL refreshes from disk.
  clearCommandExistsCache();
  let clockMs = 1_000_000;
  const ephemeralBin = path.join(dirB, "ephemeral-cli");
  await fsp.writeFile(ephemeralBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fsp.chmod(ephemeralBin, 0o755);

  assert.equal(
    commandExists("ephemeral-cli", { env: envAB, ttlMs: 5_000, now: () => clockMs }),
    true,
  );

  // Remove executable bit on disk while cache entry is still fresh.
  await fsp.chmod(ephemeralBin, 0o644);
  assert.equal(
    commandExists("ephemeral-cli", { env: envAB, ttlMs: 5_000, now: () => clockMs + 2_000 }),
    true,
    "fresh TTL cache entry must return without hitting fs again",
  );

  // Changing PATH fingerprint immediately misses cache even before TTL expires.
  assert.equal(
    commandExists("ephemeral-cli", {
      env: { HOME: isolatedHome, PATH: dirB },
      ttlMs: 5_000,
      now: () => clockMs + 2_000,
    }),
    false,
    "different PATH fingerprint must miss cache immediately",
  );

  // Original PATH expires once clock passes ttlMs.
  assert.equal(
    commandExists("ephemeral-cli", { env: envAB, ttlMs: 5_000, now: () => clockMs + 5_001 }),
    false,
    "expired TTL entry must re-probe fs and observe chmod 0644",
  );
});

test("resolveSubagentAgentAndModel auto-falls back from missing codex to executable claude without spawning which", async (t) => {
  clearCommandExistsCache();
  const dir = await makeTempDir(t, "w9-agent-fallback-");
  const claudeBin = path.join(dir, "claude-mock");
  await fsp.writeFile(claudeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fsp.chmod(claudeBin, 0o755);

  const savedCodex = process.env.W9_SUBAGENT_CODEX_BIN;
  const savedClaude = process.env.W9_SUBAGENT_CLAUDE_BIN;
  try {
    process.env.W9_SUBAGENT_CODEX_BIN = path.join(dir, "missing-codex");
    process.env.W9_SUBAGENT_CLAUDE_BIN = claudeBin;
    clearCommandExistsCache();
    const resolved = resolveSubagentAgentAndModel({ agent: "auto" });
    assert.equal(resolved.agent, "claude");
  } finally {
    if (savedCodex === undefined) delete process.env.W9_SUBAGENT_CODEX_BIN;
    else process.env.W9_SUBAGENT_CODEX_BIN = savedCodex;
    if (savedClaude === undefined) delete process.env.W9_SUBAGENT_CLAUDE_BIN;
    else process.env.W9_SUBAGENT_CLAUDE_BIN = savedClaude;
    clearCommandExistsCache();
  }
});

test("SSH ControlMaster args inject short isolated ControlPath <= 96 bytes by default and honor W9_SSH_CONTROL_MASTER=0", async (t) => {
  const customTmp = await makeTempDir(t, "w9-ssh-mux-");

  assert.equal(isSshControlMasterEnabled({}), true);
  assert.equal(isSshControlMasterEnabled({ W9_SSH_CONTROL_MASTER: "1" }), true);
  for (const off of ["0", "false", "FALSE", "off", "no", "disabled"]) {
    assert.equal(
      isSshControlMasterEnabled({ W9_SSH_CONTROL_MASTER: off }),
      false,
      `expected ${off} to disable`,
    );
  }

  const pathA1 = resolveSshControlPath("worker@198.51.100.10", {
    tmpDir: customTmp,
    pid: 12345,
    uid: 501,
  });
  const pathA2 = resolveSshControlPath("worker@198.51.100.10", {
    tmpDir: customTmp,
    pid: 12345,
    uid: 501,
  });
  const pathOtherHost = resolveSshControlPath("worker@198.51.100.11", {
    tmpDir: customTmp,
    pid: 12345,
    uid: 501,
  });
  const pathOtherPid = resolveSshControlPath("worker@198.51.100.10", {
    tmpDir: customTmp,
    pid: 54321,
    uid: 501,
  });

  assert.equal(pathA1, pathA2, "same (uid, pid, host) must reuse identical ControlPath");
  assert.notEqual(pathA1, pathOtherHost, "different SSH hosts must not share ControlPath");
  assert.notEqual(pathA1, pathOtherPid, "different gateway PIDs must isolate ControlPath");
  assert.ok(
    pathA1.startsWith(path.resolve(customTmp)),
    `ControlPath must live under tmpDir: ${pathA1}`,
  );
  assert.ok(
    Buffer.byteLength(pathA1, "utf8") <= 96,
    `ControlPath must be <= 96 bytes (got ${Buffer.byteLength(pathA1, "utf8")}: ${pathA1})`,
  );
  const muxParentStat = fs.lstatSync(path.dirname(pathA1));
  assert.equal(muxParentStat.isDirectory(), true);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- standalone Node test outside Effect runtime
  if (process.platform !== "win32") {
    assert.equal(muxParentStat.mode & 0o777, 0o700, "ControlMaster socket directory must be 0700");
  }

  // Default os.tmpdir() path must also stay <= 96 bytes.
  const defaultPath = resolveSshControlPath("remote-worker-1");
  assert.ok(defaultPath.startsWith(path.resolve(os.tmpdir())) || defaultPath.startsWith("/tmp"));
  assert.ok(
    Buffer.byteLength(defaultPath, "utf8") <= 96,
    `default ControlPath must be <= 96 bytes (got ${Buffer.byteLength(defaultPath, "utf8")}: ${defaultPath})`,
  );

  // Pathologically long TMPDIR still stays <= 96 bytes via fallback.
  const veryLongTmp = path.join(customTmp, "x".repeat(90));
  const fallbackPath = resolveSshControlPath("remote-worker-1", {
    tmpDir: veryLongTmp,
    pid: 99,
    uid: 501,
  });
  assert.ok(
    Buffer.byteLength(fallbackPath, "utf8") <= 96,
    `fallback ControlPath must still be <= 96 bytes (got ${Buffer.byteLength(fallbackPath, "utf8")}: ${fallbackPath})`,
  );

  assert.deepEqual(
    buildSshControlMasterArgs("remote-worker-1", { env: { W9_SSH_CONTROL_MASTER: "0" } }),
    [],
  );

  // Integration with buildSubagentCommandSpec (both codex & claude) and reapOrphanedSubagentProcess.
  const savedRoutes = process.env.W9_SUBAGENT_SSH_MAP;
  const savedMux = process.env.W9_SSH_CONTROL_MASTER;
  try {
    process.env.W9_SUBAGENT_SSH_MAP = JSON.stringify({
      "Remote Worker": { mode: "ssh", sshHost: "worker@198.51.100.20", defaultHome: "/home/dev" },
    });
    delete process.env.W9_SSH_CONTROL_MASTER;

    for (const [agent, model] of [
      ["codex", "gpt-6.3-astra"],
      ["claude", "claude-sonnet-5-6"],
    ]) {
      const spec = buildSubagentCommandSpec({
        subagentId: `mux-${agent}`,
        title: "remote check",
        brief: "check",
        agent,
        model,
        targetMachine: "Remote Worker",
        cwd: "/home/dev",
      });
      assert.equal(spec.command, "ssh");
      assert.ok(
        spec.args.includes("ControlMaster=auto"),
        `${agent} ssh args must include ControlMaster=auto`,
      );
      assert.ok(
        spec.args.includes("ControlPersist=120s"),
        `${agent} ssh args must include ControlPersist=120s`,
      );
      const cpOpt = spec.args.find((a) => a.startsWith("ControlPath="));
      assert.ok(cpOpt, `${agent} ssh args must include ControlPath=...`);
      const cpVal = cpOpt.slice("ControlPath=".length);
      assert.ok(Buffer.byteLength(cpVal, "utf8") <= 96);
    }

    const reapCallsOn = [];
    await reapOrphanedSubagentProcess(
      {
        expectedCmd: "codex",
        remotePidFile: "/tmp/w9_subagent_mux_1.pid",
        sshTarget: "worker@198.51.100.20",
      },
      {
        execFileFn: async (file, args) => {
          reapCallsOn.push({ file, args });
          return { stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(reapCallsOn.length, 1);
    assert.ok(reapCallsOn[0].args.includes("ControlMaster=auto"));
    assert.ok(reapCallsOn[0].args.some((a) => a.startsWith("ControlPath=")));

    // Rollback switch W9_SSH_CONTROL_MASTER=0 disables ControlMaster everywhere.
    process.env.W9_SSH_CONTROL_MASTER = "0";
    for (const [agent, model] of [
      ["codex", "gpt-6.3-astra"],
      ["claude", "claude-sonnet-5-6"],
    ]) {
      const specOff = buildSubagentCommandSpec({
        subagentId: `nomux-${agent}`,
        title: "remote check",
        brief: "check",
        agent,
        model,
        targetMachine: "Remote Worker",
        cwd: "/home/dev",
      });
      assert.equal(
        specOff.args.some((a) => a.startsWith("Control")),
        false,
        `${agent} must omit all Control* options when W9_SSH_CONTROL_MASTER=0`,
      );
    }

    const reapCallsOff = [];
    await reapOrphanedSubagentProcess(
      {
        expectedCmd: "codex",
        remotePidFile: "/tmp/w9_subagent_mux_2.pid",
        sshTarget: "worker@198.51.100.20",
      },
      {
        execFileFn: async (file, args) => {
          reapCallsOff.push({ file, args });
          return { stdout: "", stderr: "" };
        },
      },
    );
    assert.equal(
      reapCallsOff[0].args.some((a) => a.startsWith("Control")),
      false,
      "reapOrphanedSubagentProcess must omit Control* options when W9_SSH_CONTROL_MASTER=0",
    );
  } finally {
    if (savedRoutes === undefined) delete process.env.W9_SUBAGENT_SSH_MAP;
    else process.env.W9_SUBAGENT_SSH_MAP = savedRoutes;
    if (savedMux === undefined) delete process.env.W9_SSH_CONTROL_MASTER;
    else process.env.W9_SSH_CONTROL_MASTER = savedMux;
  }
});

test("createByteRingCapture matches truncateUtf8Tail bit-for-bit across >2MB prime-sized chunks with split CJK & 4-byte emoji boundaries", () => {
  // Build a ~3.3 MB mixed UTF-8 payload (ASCII + 3-byte CJK + 4-byte emoji) so chunk splits and the
  // exact 2 MiB truncation offset cut straight through multi-byte codepoints.
  const unit = "行号-甲乙丙丁🚀🔥-UTF8边界验证\n";
  const repeatCount = Math.ceil((3.3 * 1024 * 1024) / Buffer.byteLength(unit, "utf8"));
  const fullText = unit.repeat(repeatCount) + "尾部精确锚点-🎯-END";
  const fullBuf = Buffer.from(fullText, "utf8");
  assert.ok(fullBuf.length > 3.2 * 1024 * 1024);

  const ring = createByteRingCapture(MAX_CAPTURE_BYTES);
  const chunkSize = 4093; // odd prime chunk size splits 3-byte & 4-byte sequences across chunk boundaries
  for (let offset = 0; offset < fullBuf.length; offset += chunkSize) {
    ring.append(fullBuf.subarray(offset, Math.min(fullBuf.length, offset + chunkSize)));
  }

  assert.equal(ring.truncated, true);
  assert.equal(ring.byteLength, MAX_CAPTURE_BYTES);

  const actual = ring.toString();
  const expected = truncateUtf8Tail(fullText, MAX_CAPTURE_BYTES);

  assert.equal(actual.includes("\uFFFD"), false, "must never emit UTF-8 replacement characters");
  const actualBytes = Buffer.byteLength(actual, "utf8");
  assert.ok(
    actualBytes <= MAX_CAPTURE_BYTES && actualBytes >= MAX_CAPTURE_BYTES - 3,
    `UTF-8 safe truncation must retain [MAX-3, MAX] bytes, got ${actualBytes}`,
  );
  assert.equal(actual, expected, "ring buffer tail must match truncateUtf8Tail bit-for-bit");
  assert.ok(actual.endsWith("尾部精确锚点-🎯-END"));

  // Also check exact multi-byte cut offsets around small limits (1..16 bytes).
  const smallSample = "甲🚀乙🔥丙a丁";
  const smallBuf = Buffer.from(smallSample, "utf8");
  for (let limit = 1; limit <= smallBuf.length + 2; limit += 1) {
    for (const step of [1, 2, 3, 5, 7]) {
      const r = createByteRingCapture(limit);
      for (let i = 0; i < smallBuf.length; i += step) {
        r.append(smallBuf.subarray(i, Math.min(smallBuf.length, i + step)));
      }
      assert.equal(
        r.toString(),
        truncateUtf8Tail(smallSample, limit),
        `mismatch for limit=${limit}, step=${step}`,
      );
    }
  }
});

test("appendCapture preserves final answer when trailing JSONL line has no trailing newline (even after >2MB stream and split UTF-8 chunks)", async () => {
  // 1) Multi-line Codex JSONL where intermediate line has \n and final line has NO trailing \n,
  //    delivered as raw Buffer chunks split mid-codepoint.
  const manager = createSubagentManager({
    executor: async ({ writeStdout }) => {
      writeStdout(
        Buffer.from(
          `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "中间进展：正在检查模块" } })}\n`,
          "utf8",
        ),
      );
      // Stream >2.4 MB of noise lines so the ring buffer wraps completely.
      const fillerChunk = Buffer.from(`${"日志填充-甲乙丙丁".repeat(200)}\n`, "utf8");
      const count = Math.ceil((2.4 * 1024 * 1024) / fillerChunk.length);
      for (let i = 0; i < count; i += 1) {
        writeStdout(fillerChunk);
      }
      // Final JSONL line WITHOUT trailing newline, split right inside a 3-byte Chinese character!
      const finalLineBuf = Buffer.from(
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", text: "最终答案：尾行无换行且跨越 UTF-8 分片仍完整保留" },
        }),
        "utf8",
      );
      // Cut inside a multi-byte sequence near the end
      const splitAt = finalLineBuf.length - 17;
      writeStdout(finalLineBuf.subarray(0, splitAt));
      writeStdout(finalLineBuf.subarray(splitAt));
      return { exitCode: 0 };
    },
  });

  const finished = await manager.spawn({
    title: "JSONL 无换行尾行测试",
    brief: "验证尾行无换行",
    agent: "codex",
    model: "gpt-6.3-astra",
  }).promise;
  manager.dispose();

  assert.equal(finished.status, "completed");
  assert.equal(finished.summary, "最终答案：尾行无换行且跨越 UTF-8 分片仍完整保留");

  // 2) item.type === "message" following an earlier "agent_message" (without trailing newline)
  //    must also update latestStructuredText rather than returning the stale earlier message.
  const managerMsg = createSubagentManager({
    executor: async ({ writeStdout }) => {
      writeStdout('{"item":{"type":"agent_message","text":"旧的中间态"}}\n');
      writeStdout('{"item":{"type":"message","text":"新的最终消息（无换行）"}}');
      return { exitCode: 0 };
    },
  });
  const finishedMsg = await managerMsg.spawn({
    title: "message 类型尾行测试",
    brief: "验证 message 类型",
    agent: "codex",
    model: "gpt-6.3-astra",
  }).promise;
  managerMsg.dispose();
  assert.equal(finishedMsg.status, "completed");
  assert.equal(finishedMsg.summary, "新的最终消息（无换行）");

  // 3) Claude JSON result line without trailing newline after >2MB preceding output.
  const managerClaude = createSubagentManager({
    executor: async ({ writeStdout }) => {
      const noise = Buffer.from(`${"构建输出-甲乙丙丁".repeat(200)}\n`, "utf8");
      const count = Math.ceil((2.2 * 1024 * 1024) / noise.length);
      for (let i = 0; i < count; i += 1) writeStdout(noise);
      writeStdout('{"type":"result","subtype":"success","result":"Claude 尾行无换行最终结论"}');
      return { exitCode: 0 };
    },
  });
  const finishedClaude = await managerClaude.spawn({
    title: "Claude 尾行测试",
    brief: "验证 Claude JSON 尾行",
    agent: "claude",
    model: "claude-sonnet-5-6",
  }).promise;
  managerClaude.dispose();
  assert.equal(finishedClaude.status, "completed");
  assert.equal(finishedClaude.summary, "Claude 尾行无换行最终结论");

  /**
   * Write an executable fake agent binary (plain /bin/sh script) so child startup is
   * fast and deterministic — no Node runtime boot delay in timing assertions.
   */
  async function writeFakeAgentBin(dir, name, shellBody) {
    const binPath = path.join(dir, `${name}-bin`);
    await fsp.writeFile(binPath, `#!/bin/sh\n${shellBody}\n`, { encoding: "utf8", mode: 0o755 });
    await fsp.chmod(binPath, 0o755);
    return binPath;
  }

  /** Kill a detached grandchild recorded in `pidFile` (best-effort test cleanup). */
  async function killRecordedPid(pidFile) {
    try {
      const raw = (await fsp.readFile(pidFile, "utf8")).trim();
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }

  async function withEnv(overrides, fn) {
    const previous = {};
    for (const key of Object.keys(overrides)) {
      previous[key] = process.env[key];
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    try {
      return await fn();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  test("B07-006 a throwing onState callback never leaks concurrency slots or hangs ctx.promise", async () => {
    const warnings = [];
    let stateCalls = 0;
    const manager = createSubagentManager({
      maxConcurrent: 1,
      executor: async ({ writeStdout }) => {
        writeStdout("done\n");
        return { exitCode: 0, output: "completed output" };
      },
      onState: () => {
        stateCalls += 1;
        throw new Error("onState exploded");
      },
      warn: (...args) => warnings.push(args.map(String).join(" ")),
    });

    try {
      const first = manager.spawn({ title: "first", brief: "b", timeoutSec: 30 });
      const firstRecord = await first.promise;
      assert.equal(firstRecord.status, "completed");
      assert.equal(stateCalls, 1);
      assert.equal(manager.activeCount, 0, "slot must be released even when onState throws");
      assert.equal(manager.has(first.subagentId), false);
      assert.equal(activeSubagentIds.has(first.subagentId), false);
      assert.ok(
        warnings.some(
          (line) => line.includes("onState callback failed") && line.includes("onState exploded"),
        ),
        `expected isolated onState warning, got ${JSON.stringify(warnings)}`,
      );

      // The single concurrency slot is reusable: a leak would throw "并发数已达上限".
      const second = manager.spawn({ title: "second", brief: "b", timeoutSec: 30 });
      const secondRecord = await second.promise;
      assert.equal(secondRecord.status, "completed");
      assert.equal(stateCalls, 2);
      assert.equal(manager.activeCount, 0);
      assert.equal(activeSubagentIds.has(second.subagentId), false);
    } finally {
      manager.dispose();
    }
  });

  test("B07-006 timeout timers are unref'd so pending subagents never pin the event loop", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const captured = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      const handle = originalSetTimeout(fn, ms, ...args);
      if (ms === 5000) captured.push(handle);
      return handle;
    };
    const manager = createSubagentManager({
      minTimeoutMs: 1000,
      timeoutGraceMs: 20,
      executor: async ({ signal }) => {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { status: "timeout" };
      },
    });
    try {
      const spawned = manager.spawn({ title: "timer", brief: "b", timeoutSec: 5 });
      // run(ctx) installs the timeout timer synchronously before awaiting the executor.
      assert.equal(captured.length, 1, "expected the subagent timeout timer to be created");
      assert.equal(
        typeof captured[0].hasRef === "function" && captured[0].hasRef(),
        false,
        "timeout timer must be unref'd",
      );
      manager.cancel(spawned.subagentId);
      await spawned.promise;
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      manager.dispose();
    }
  });

  test("B07-006 child exit with pipes held open by a detached grandchild still finishes and frees the slot", async (t) => {
    const dir = await makeTempDir(t, "w9-subagent-exit-fallback-");
    const pidFile = path.join(dir, "grandchild.pid");
    // The direct child exits immediately; a setsid()'d grandchild (/bin/sleep 3) inherits
    // stdout/stderr and keeps the pipes open, so Node's "close" only fires ~3s later.
    const bin = await writeFakeAgentBin(
      dir,
      "exit-with-open-pipes",
      [
        `perl -e 'use POSIX (); POSIX::setsid(); exec @ARGV' /bin/sleep 3 &`,
        `echo $! > ${JSON.stringify(pidFile)}`,
        `echo "partial output"`,
        `exit 0`,
      ].join("\n"),
    );
    t.after(() => killRecordedPid(pidFile));

    await withEnv(
      {
        W9_SUBAGENT_CODEX_BIN: bin,
        W9_SUBAGENT_CODEX_MODEL: "gpt-6.3-astra",
        W9_SUBAGENT_SSH_MAP: undefined,
      },
      async () => {
        const manager = createSubagentManager({ exitFallbackMs: 60, timeoutGraceMs: 60 });
        try {
          const startedAt = Date.now();
          const spawned = manager.spawn({
            title: "open pipes",
            brief: "b",
            agent: "codex",
            model: "gpt-6.3-astra",
            cwd: dir,
            timeoutSec: 30,
          });
          const record = await spawned.promise;
          const elapsed = Date.now() - startedAt;
          assert.equal(
            record.status,
            "completed",
            `expected completed, got ${JSON.stringify(record.error)}`,
          );
          assert.equal(record.exitCode, 0);
          assert.ok(
            elapsed < 1500,
            `exit fallback must finish before the grandchild exits (took ${elapsed}ms)`,
          );
          assert.equal(manager.activeCount, 0, "slot must be released after the exit fallback");
          assert.equal(manager.has(spawned.subagentId), false);
          assert.equal(activeSubagentIds.has(spawned.subagentId), false);
        } finally {
          manager.dispose();
        }
      },
    );
  });

  test("B07-006 SIGKILL after cancel still reclaims the slot when a detached grandchild keeps the pipes open", async (t) => {
    const dir = await makeTempDir(t, "w9-subagent-sigkill-fallback-");
    const pidFile = path.join(dir, "grandchild.pid");
    // The direct child ignores SIGTERM (so cancel escalates to SIGKILL after graceMs) and a
    // setsid()'d grandchild escapes the process-group kill while keeping the pipes open.
    const bin = await writeFakeAgentBin(
      dir,
      "ignore-sigterm",
      [
        `trap '' TERM`,
        `perl -e 'use POSIX (); POSIX::setsid(); exec @ARGV' /bin/sleep 3 &`,
        `echo $! > ${JSON.stringify(pidFile)}`,
        `echo "ready"`,
        `while true; do /bin/sleep 1; done`,
      ].join("\n"),
    );
    t.after(() => killRecordedPid(pidFile));

    await withEnv(
      {
        W9_SUBAGENT_CODEX_BIN: bin,
        W9_SUBAGENT_CODEX_MODEL: "gpt-6.3-astra",
        W9_SUBAGENT_SSH_MAP: undefined,
      },
      async () => {
        const manager = createSubagentManager({ exitFallbackMs: 60, timeoutGraceMs: 60 });
        try {
          const spawned = manager.spawn({
            title: "sigkill",
            brief: "b",
            agent: "codex",
            model: "gpt-6.3-astra",
            cwd: dir,
            timeoutSec: 30,
          });
          // Give the child a moment to install its SIGTERM trap and spawn the grandchild.
          await new Promise((resolve) => setTimeout(resolve, 200));
          const cancelAt = Date.now();
          const cancelled = manager.cancel(spawned.subagentId);
          assert.equal(cancelled.cancelled, true);
          const record = await spawned.promise;
          const elapsed = Date.now() - cancelAt;
          assert.equal(record.status, "cancelled");
          assert.ok(
            elapsed < 1500,
            `SIGKILL exit fallback must reclaim the slot promptly (took ${elapsed}ms)`,
          );
          assert.equal(
            manager.activeCount,
            0,
            "slot must be released after SIGKILL + exit fallback",
          );
          assert.equal(manager.has(spawned.subagentId), false);
          assert.equal(activeSubagentIds.has(spawned.subagentId), false);
        } finally {
          manager.dispose();
        }
      },
    );
  });
});

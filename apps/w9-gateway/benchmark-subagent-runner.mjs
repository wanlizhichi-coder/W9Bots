#!/usr/bin/env node
/**
 * Reproducible local microbenchmark for `apps/w9-gateway/subagentRunner.mjs` (P7: TOOL CALL WINS).
 *
 * Compares:
 *   1. `commandExists`: legacy synchronous `execFileSync("which")` fork vs pure `fs.accessSync(X_OK)`
 *      (cold scan & warm PATH+command TTL cache).
 *   2. Stream capture (`MAX_CAPTURE_BYTES = 2 MiB`): legacy `O(N^2)` string concat + `truncateUtf8Tail`
 *      per chunk vs `O(N)` `createByteRingCapture` chunk ring buffer (4 MiB & 8 MiB UTF-8 streams in
 *      4 KiB chunks), asserting bit-for-bit output equality.
 *
 * Usage:
 *   node apps/w9-gateway/benchmark-subagent-runner.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import {
  buildSubagentLocalPath,
  clearCommandExistsCache,
  commandExists,
  createByteRingCapture,
  sanitizeSubagentEnv,
  truncateUtf8Tail,
} from "./subagentRunner.mjs";

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

function legacyCommandExists(command) {
  const env = sanitizeSubagentEnv(process.env, { PATH: buildSubagentLocalPath(process.env) });
  try {
    execFileSync("which", [command], { stdio: "ignore", env });
    return true;
  } catch {
    return false;
  }
}

function legacyAppendCaptureStream(chunks) {
  const decoder = new StringDecoder("utf8");
  let captured = "";
  let stdoutLines = "";
  let latestStructuredText = "";
  for (const chunk of chunks) {
    const text = decoder.write(chunk);
    if (!text) continue;
    captured = truncateUtf8Tail(captured + text, MAX_CAPTURE_BYTES);
    stdoutLines += text;
    if (Buffer.byteLength(stdoutLines, "utf8") > MAX_CAPTURE_BYTES) {
      stdoutLines = truncateUtf8Tail(stdoutLines, MAX_CAPTURE_BYTES);
    }
    const lines = stdoutLines.split(/\r?\n/);
    stdoutLines = lines.pop() || "";
    for (const line of lines) {
      try {
        const ev = JSON.parse(line);
        const item = ev?.item || ev?.msg || ev;
        const candidate = item?.type === "agent_message" ? item.text || item.message : null;
        if (typeof candidate === "string" && candidate.trim()) latestStructuredText = candidate.trim();
      } catch {}
    }
  }
  const rem = decoder.end();
  if (rem) captured = truncateUtf8Tail(captured + rem, MAX_CAPTURE_BYTES);
  return { out: captured, latestStructuredText };
}

function optimizedRingCaptureStream(chunks) {
  const ring = createByteRingCapture(MAX_CAPTURE_BYTES);
  const decoder = new StringDecoder("utf8");
  let lineParts = [];
  let lineBytes = 0;
  let overflowed = false;
  let latestStructuredText = "";

  const feedText = (text) => {
    if (!text) return;
    if (text.indexOf("\n") === -1) {
      if (!overflowed) {
        const b = Buffer.byteLength(text, "utf8");
        if (lineBytes + b > MAX_CAPTURE_BYTES) {
          lineParts.length = 0;
          lineBytes = 0;
          overflowed = true;
        } else {
          lineParts.push(text);
          lineBytes += b;
        }
      }
      return;
    }
    const segments = text.split(/\r?\n/);
    if (!overflowed) {
      const first = lineParts.length === 0 ? segments[0] : (lineParts.push(segments[0]), lineParts.join(""));
      const trimmed = first.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const ev = JSON.parse(trimmed);
          const item = ev?.item || ev?.msg || ev;
          const candidate = item?.type === "agent_message" ? item.text || item.message : null;
          if (typeof candidate === "string" && candidate.trim()) latestStructuredText = candidate.trim();
        } catch {}
      }
    }
    lineParts = [];
    lineBytes = 0;
    overflowed = false;
    for (let i = 1; i < segments.length - 1; i += 1) {
      const trimmed = segments[i].trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const ev = JSON.parse(trimmed);
          const item = ev?.item || ev?.msg || ev;
          const candidate = item?.type === "agent_message" ? item.text || item.message : null;
          if (typeof candidate === "string" && candidate.trim()) latestStructuredText = candidate.trim();
        } catch {}
      }
    }
    const tail = segments[segments.length - 1];
    if (tail) {
      lineParts.push(tail);
      lineBytes = Buffer.byteLength(tail, "utf8");
    }
  };

  for (const chunk of chunks) {
    ring.append(chunk);
    feedText(decoder.write(chunk));
  }
  feedText(decoder.end());
  if (!overflowed && lineParts.length > 0) {
    const trimmed = lineParts.join("").trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const ev = JSON.parse(trimmed);
        const item = ev?.item || ev?.msg || ev;
        const candidate = item?.type === "agent_message" ? item.text || item.message : null;
        if (typeof candidate === "string" && candidate.trim()) latestStructuredText = candidate.trim();
      } catch {}
    }
  }
  return { out: ring.toString(), latestStructuredText };
}

function buildUtf8Chunks(totalBytes, chunkBytes = 4096) {
  const sampleLine =
    "编译进度输出：正在校验多字节 UTF-8 字符边界（甲乙丙丁戊己庚辛🚀🔥）与流式日志截断表现...\n";
  const jsonLine = `${JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "阶段汇总：已完成静态扫描与单元测试校验" },
  })}\n`;
  const block = Buffer.from(sampleLine.repeat(24) + jsonLine, "utf8");
  const repeats = Math.ceil(totalBytes / block.length);
  const full = Buffer.concat(Array.from({ length: repeats }, () => block));
  // Slice at a valid UTF-8 boundary near totalBytes so the synthetic input itself is valid UTF-8.
  let end = Math.min(full.length, totalBytes);
  while (end > 0 && end < full.length && (full[end] & 0xc0) === 0x80) end -= 1;
  const validStream = full.subarray(0, end);
  const chunks = [];
  for (let offset = 0; offset < validStream.length; offset += chunkBytes) {
    chunks.push(validStream.subarray(offset, Math.min(validStream.length, offset + chunkBytes)));
  }
  return chunks;
}

function benchCommandExists(iterations = 200) {
  const queries = ["sh", "nonexistent-w9-subagent-bin"];

  // Warmup
  legacyCommandExists("sh");
  clearCommandExistsCache();
  commandExists("sh");

  const tLegacy0 = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    legacyCommandExists(queries[i & 1]);
  }
  const legacyMs = performance.now() - tLegacy0;

  const tCold0 = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    clearCommandExistsCache();
    commandExists(queries[i & 1]);
  }
  const coldMs = performance.now() - tCold0;

  clearCommandExistsCache();
  const tWarm0 = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    commandExists(queries[i & 1]);
  }
  const warmMs = performance.now() - tWarm0;

  return {
    iterations,
    legacyWhichMs: Number(legacyMs.toFixed(2)),
    legacyPerOpMs: Number((legacyMs / iterations).toFixed(3)),
    accessSyncColdMs: Number(coldMs.toFixed(2)),
    accessSyncColdSpeedup: `${(legacyMs / Math.max(0.001, coldMs)).toFixed(1)}x`,
    accessSyncWarmCacheMs: Number(warmMs.toFixed(3)),
    accessSyncWarmSpeedup: `${(legacyMs / Math.max(0.0001, warmMs)).toFixed(0)}x`,
  };
}

function benchStreamCapture(totalMiB, chunkBytes = 4096) {
  const chunks = buildUtf8Chunks(totalMiB * 1024 * 1024, chunkBytes);

  // Warmup
  optimizedRingCaptureStream(chunks.slice(0, 32));

  const tLegacy0 = performance.now();
  const legacyRes = legacyAppendCaptureStream(chunks);
  const legacyMs = performance.now() - tLegacy0;

  const tOpt0 = performance.now();
  const optRes = optimizedRingCaptureStream(chunks);
  const optMs = performance.now() - tOpt0;

  assert.equal(optRes.out, legacyRes.out, "ring capture output must match legacy truncateUtf8Tail output");
  assert.equal(optRes.latestStructuredText, legacyRes.latestStructuredText);

  return {
    streamSize: `${totalMiB} MiB (${chunks.length} x ${chunkBytes}B chunks)`,
    legacyON2Ms: Number(legacyMs.toFixed(2)),
    optimizedONMs: Number(optMs.toFixed(2)),
    speedup: `${(legacyMs / Math.max(0.01, optMs)).toFixed(1)}x`,
    retainedUtf8Bytes: Buffer.byteLength(optRes.out, "utf8"),
  };
}

const report = {
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  commandExists: benchCommandExists(200),
  appendCapture4MiB: benchStreamCapture(4, 4096),
  appendCapture8MiB: benchStreamCapture(8, 4096),
};

console.log(JSON.stringify(report, null, 2));

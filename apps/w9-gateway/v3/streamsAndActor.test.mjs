import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { openV3Database } from "./db.mjs";
import {
  createChunkedStreamManager,
  createBotActorQueue,
  createActorRunner,
} from "./streamsAndActor.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeClock(start = 1_700_000_000_000) {
  let clock = start;
  return {
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    set: (v) => {
      clock = v;
    },
    get: () => clock,
  };
}

function dataFrames(frames) {
  return frames.filter((f) => f.type !== "up-to-date" && f.type !== "resync");
}

function assertContiguous(frames, from, to, label = "frames") {
  const seqs = frames.map((f) => f.seq);
  const expected = [];
  for (let i = from; i <= to; i++) expected.push(i);
  assert.deepEqual(seqs, expected, `${label}: expected contiguous seq ${from}..${to}, got ${seqs.join(",")}`);
}

// ===========================================================================
// 1. Stream manager: creation, epoch, append, chunking, retention, reads
// ===========================================================================

test("createStream persists stream + active pointer; epoch is monotonic per (botKey, sessionId)", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    const s1 = mgr.createStream({ streamId: "s1", botKey: "botA", metadata: { topic: "t1" } });
    assert.equal(s1.epoch, 1);
    assert.equal(s1.state, "streaming");
    assert.equal(s1.lastSeq, 0);
    assert.equal(s1.retentionFloor, 0);
    assert.equal(s1.sessionId, "default");
    assert.deepEqual(s1.metadata, { topic: "t1" });
    assert.equal(mgr.getActiveStream("botA").streamId, "s1");
    assert.equal(mgr.getActiveStream("botA", "default").streamId, "s1");

    const s2 = mgr.createStream({ streamId: "s2", botKey: "botA" });
    assert.equal(s2.epoch, 2, "same bot/session increments epoch");
    assert.equal(mgr.getActiveStream("botA").streamId, "s2");

    const s3 = mgr.createStream({ streamId: "s3", botKey: "botA", sessionId: "other" });
    assert.equal(s3.epoch, 1, "separate session starts at epoch 1");
    assert.equal(mgr.getActiveStream("botA", "other").streamId, "s3");
    assert.equal(mgr.getActiveStream("botA").streamId, "s2");

    assert.equal(mgr.getActiveStream("nobody"), null);
    assert.throws(
      () => mgr.createStream({ streamId: "s1", botKey: "botA" }),
      (err) => err.code === "STREAM_EXISTS",
    );
    assert.throws(
      () => mgr.createStream({ streamId: "", botKey: "botA" }),
      (err) => err.code === "INVALID_STREAM_ID",
    );

    // Active pointer row exists in SQLite
    const ptr = store.db.prepare("SELECT * FROM bot_active_streams WHERE bot_key='botA' AND session_id='default'").get();
    assert.equal(ptr.stream_id, "s2");
  } finally {
    store.close();
  }
});

test("epoch keeps increasing across a database reopen (restart)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w9v3-stream-"));
  const dbPath = path.join(tmpDir, "v3.sqlite3");
  try {
    let store = openV3Database(dbPath);
    let mgr = createChunkedStreamManager({ store });
    const a = mgr.createStream({ streamId: "run1", botKey: "botR" });
    assert.equal(a.epoch, 1);
    mgr.appendEvent("run1", { n: 1 });
    store.close();

    store = openV3Database(dbPath);
    mgr = createChunkedStreamManager({ store });
    assert.equal(mgr.getActiveStream("botR").streamId, "run1");
    const b = mgr.createStream({ streamId: "run2", botKey: "botR" });
    assert.equal(b.epoch, 2, "restart epoch increments instead of reusing seq 1");
    assert.equal(mgr.getActiveStream("botR").streamId, "run2");
    assert.equal(mgr.getStream("run1").state, "streaming");
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("appendEvent assigns monotonic seq, persists frames before broadcast, validates state/payload", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    const f1 = mgr.appendEvent("s", { type: "token", data: { text: "hello" } });
    const f2 = mgr.appendEvent("s", { raw: 1, nested: [1, 2, { a: "b,c" }] });
    const f3 = mgr.appendEvent("s", "plain string");
    assert.deepEqual({ seq: f1.seq, type: f1.type, data: f1.data, ts: f1.ts }, {
      seq: 1,
      type: "token",
      data: { text: "hello" },
      ts: clock.get(),
    });
    assert.equal(f2.seq, 2);
    assert.equal(f2.type, "message");
    assert.deepEqual(f2.data, { raw: 1, nested: [1, 2, { a: "b,c" }] });
    assert.equal(f3.seq, 3);
    assert.equal(f3.type, "message");
    assert.equal(f3.data, "plain string");

    const page = mgr.readEventsAfter("s", 0);
    assert.equal(page.pruned, false);
    assert.equal(page.resyncRequired, false);
    assert.equal(page.lastSeq, 3);
    assert.equal(page.epoch, 1);
    assert.equal(page.events.length, 3);
    assert.deepEqual(page.events.map((e) => e.seq), [1, 2, 3]);
    assert.deepEqual(page.events[1].data, f2.data);
    assert.equal(page.nextAfterSeq, 3);
    assert.equal(page.hasMore, false);

    // Persisted in SQLite (single block, comma-joined JSON frames)
    const blocks = store.db.prepare("SELECT * FROM bot_stream_blocks WHERE stream_id='s'").all();
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].seq_from, 1);
    assert.equal(blocks[0].seq_to, 3);
    assert.equal(blocks[0].body.split(",").length >= 3, true);

    assert.throws(() => mgr.appendEvent("missing", { a: 1 }), (e) => e.code === "STREAM_NOT_FOUND");
    const circular = {};
    circular.self = circular;
    assert.throws(() => mgr.appendEvent("s", circular), (e) => e.code === "INVALID_EVENT");
    assert.equal(mgr.getStream("s").lastSeq, 3, "failed append leaves seq untouched");
  } finally {
    store.close();
  }
});

test("256 KiB block rollover: blocks stay <= maxBlockBytes, frames are comma-joined, paginated reads reassemble all", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now }); // default maxBlockBytes = 256*1024
  try {
    assert.equal(mgr.options.maxBlockBytes, 256 * 1024);
    mgr.createStream({ streamId: "big", botKey: "b" });
    const chunk = "x".repeat(100 * 1024);
    for (let i = 0; i < 6; i++) mgr.appendEvent("big", { type: "chunk", data: { i, text: chunk } });

    const blocks = store.db
      .prepare("SELECT * FROM bot_stream_blocks WHERE stream_id='big' ORDER BY block_no ASC")
      .all();
    assert.ok(blocks.length >= 3, `expected >= 3 blocks, got ${blocks.length}`);
    let expectFrom = 1;
    for (const b of blocks) {
      assert.ok(b.byte_size <= 256 * 1024, `block ${b.block_no} byte_size ${b.byte_size} exceeds 256KiB`);
      assert.equal(Buffer.byteLength(b.body, "utf8"), b.byte_size, "byte_size matches UTF-8 body length");
      assert.equal(b.seq_from, expectFrom);
      expectFrom = b.seq_to + 1;
    }
    assert.equal(expectFrom, 7, "block seq ranges cover 1..6 contiguously");

    const all = mgr.readEventsAfter("big", 0, { limit: 100 });
    assert.equal(all.events.length, 6);
    assert.deepEqual(all.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    for (let i = 0; i < 6; i++) {
      assert.equal(all.events[i].data.i, i);
      assert.equal(all.events[i].data.text.length, 100 * 1024);
    }

    // Cursor pagination with small limit reassembles the exact same stream
    const collected = [];
    let cursor = 0;
    let pages = 0;
    while (true) {
      const p = mgr.readEventsAfter("big", cursor, { limit: 2 });
      collected.push(...p.events);
      pages++;
      cursor = p.nextAfterSeq;
      if (!p.hasMore) break;
      assert.ok(pages < 10);
    }
    assert.equal(pages, 3);
    assert.deepEqual(collected.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  } finally {
    store.close();
  }
});

test("retention evicts oldest blocks, advances retention_floor, and pruned cursors require resync", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({
    store,
    maxBlockBytes: 180,
    retentionMaxBlocks: 3,
    now: clock.now,
  });
  try {
    mgr.createStream({ streamId: "r", botKey: "b" });
    for (let i = 1; i <= 20; i++) mgr.appendEvent("r", { type: "tick", data: { n: i } });
    const blocks = store.db
      .prepare("SELECT * FROM bot_stream_blocks WHERE stream_id='r' ORDER BY block_no ASC")
      .all();
    assert.equal(blocks.length, 3, "retentionMaxBlocks caps stored blocks");
    for (const b of blocks) assert.ok(b.byte_size <= 180, `block byte_size ${b.byte_size} <= 180`);
    assert.ok(blocks[0].block_no > 1, "oldest blocks were evicted");

    const stream = mgr.getStream("r");
    assert.equal(stream.lastSeq, 20);
    assert.equal(stream.retentionFloor, blocks[0].seq_from - 1, "floor = last pruned seq");
    assert.ok(stream.retentionFloor > 0);

    const pruned = mgr.readEventsAfter("r", 0);
    assert.equal(pruned.pruned, true);
    assert.equal(pruned.resyncRequired, true);
    assert.equal(pruned.reason, "pruned");
    assert.deepEqual(pruned.events, []);
    assert.equal(pruned.retentionFloor, stream.retentionFloor);
    assert.equal(pruned.lastSeq, 20);

    const old = mgr.readEventsAfter("r", stream.retentionFloor - 1);
    assert.equal(old.pruned, true, "floor-1 still needs a pruned event");

    const ok = mgr.readEventsAfter("r", stream.retentionFloor, { limit: 500 });
    assert.equal(ok.pruned, false);
    assert.equal(ok.resyncRequired, false);
    const seqs = ok.events.map((e) => e.seq);
    assert.equal(seqs[0], stream.retentionFloor + 1);
    assert.equal(seqs[seqs.length - 1], 20);
    for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1);

    // Every retained event's payload is intact
    for (const e of ok.events) assert.equal(e.data.n, e.seq);
  } finally {
    store.close();
  }
});

test("readEventsAfter: epoch mismatch -> resync; cursor beyond tail degrades safely; unknown stream throws", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    mgr.appendEvent("s", { n: 1 });
    mgr.appendEvent("s", { n: 2 });

    const staleEpoch = mgr.readEventsAfter("s", 0, { clientEpoch: 99, limit: 10 });
    assert.equal(staleEpoch.pruned, true);
    assert.equal(staleEpoch.resyncRequired, true);
    assert.equal(staleEpoch.reason, "epoch_mismatch");
    assert.deepEqual(staleEpoch.events, []);

    const goodEpoch = mgr.readEventsAfter("s", 0, { clientEpoch: 1 });
    assert.equal(goodEpoch.pruned, false);
    assert.equal(goodEpoch.events.length, 2);

    const stringEpoch = mgr.readEventsAfter("s", 1, { clientEpoch: "1" });
    assert.equal(stringEpoch.events.length, 1);
    assert.equal(stringEpoch.events[0].seq, 2);

    const beyond = mgr.readEventsAfter("s", 999, { limit: 10 });
    assert.equal(beyond.pruned, false);
    assert.equal(beyond.resyncRequired, false);
    assert.equal(beyond.outOfRange, true);
    assert.deepEqual(beyond.events, []);
    assert.equal(beyond.nextAfterSeq, 2);
    assert.equal(beyond.hasMore, false);

    assert.equal(mgr.readEventsAfter("s", 2).events.length, 0);
    assert.equal(mgr.readEventsAfter("s", -5).events.length, 2, "negative cursor clamps to 0");

    assert.throws(() => mgr.readEventsAfter("nope", 0), (e) => e.code === "STREAM_NOT_FOUND");
  } finally {
    store.close();
  }
});

test("closeStream marks terminal state, appends persisted terminal frame, and CAS-cleans active pointer without clobbering a newer stream", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "old", botKey: "botA" });
    mgr.appendEvent("old", { n: 1 });
    mgr.createStream({ streamId: "new", botKey: "botA" });
    mgr.appendEvent("new", { n: 1 });
    assert.equal(mgr.getActiveStream("botA").streamId, "new");

    // Slow-finishing OLD stream closes: pointer must remain on NEW stream.
    const closedOld = mgr.closeStream("old", { state: "completed" });
    assert.equal(closedOld.alreadyClosed, false);
    assert.equal(closedOld.stream.state, "completed");
    assert.equal(closedOld.stream.lastSeq, 2, "terminal frame consumed seq 2");
    assert.equal(closedOld.terminalFrame.type, "done");
    assert.deepEqual(closedOld.terminalFrame.data, { state: "completed", errorMessage: null });
    assert.equal(mgr.getActiveStream("botA").streamId, "new", "CAS delete must not clobber newer pointer");
    const ptr = store.db.prepare("SELECT stream_id FROM bot_active_streams WHERE bot_key='botA' AND session_id='default'").get();
    assert.equal(ptr.stream_id, "new");

    // Closing already-closed stream is idempotent and appends nothing.
    const again = mgr.closeStream("old", { state: "errored", errorMessage: "late" });
    assert.equal(again.alreadyClosed, true);
    assert.equal(again.terminalFrame, null);
    assert.equal(again.stream.state, "completed");
    assert.equal(again.stream.lastSeq, 2);

    // Append to closed stream is rejected without touching seq.
    assert.throws(() => mgr.appendEvent("old", { n: 2 }), (e) => e.code === "STREAM_CLOSED");
    assert.equal(mgr.getStream("old").lastSeq, 2);

    // Closing the current stream clears the pointer.
    const closedNew = mgr.closeStream("new", { state: "errored", errorMessage: "boom" });
    assert.equal(closedNew.stream.state, "errored");
    assert.equal(closedNew.stream.errorMessage, "boom");
    assert.equal(closedNew.terminalFrame.type, "error");
    assert.deepEqual(closedNew.terminalFrame.data, { state: "errored", errorMessage: "boom" });
    assert.equal(mgr.getActiveStream("botA"), null);
    assert.equal(
      store.db.prepare("SELECT COUNT(*) AS c FROM bot_active_streams WHERE bot_key='botA'").get().c,
      0,
    );

    // Canceled is also a valid terminal state (terminal frame type "done", state preserved in data/close info)
    mgr.createStream({ streamId: "c", botKey: "botC" });
    const closedC = mgr.closeStream("c", { state: "canceled" });
    assert.equal(closedC.stream.state, "canceled");
    assert.equal(closedC.terminalFrame.type, "done");
    assert.equal(closedC.closeInfo.state, "canceled");

    assert.throws(() => mgr.closeStream("missing"), (e) => e.code === "STREAM_NOT_FOUND");
    assert.throws(() => mgr.closeStream("old", { state: "bogus" }), (e) => e.code === "INVALID_STREAM_STATE");

    // Terminal frame is persisted and visible to a late reader/subscriber.
    const late = mgr.readEventsAfter("old", 1);
    assert.deepEqual(late.events.map((e) => e.seq), [2]);
    assert.equal(late.events[0].type, "done");
    assert.equal(late.state, "completed");
  } finally {
    store.close();
  }
});

// ===========================================================================
// 2. Stream manager: subscribeStream (subscribe-first + frozen watermark) & SSE
// ===========================================================================

test("multiple subscribers at different cursors catch up and receive live frames in order with no gaps or duplicates", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    for (let i = 1; i <= 3; i++) mgr.appendEvent("s", { type: "msg", data: { i } });

    const mk = (afterSeq) => {
      const frames = [];
      let closed = null;
      const sub = mgr.subscribeStream("s", {
        afterSeq,
        onFrame: (f) => frames.push(f),
        onClose: (c) => {
          closed = c;
        },
      });
      return { sub, frames, getClosed: () => closed };
    };
    const A = mk(0);
    const B = mk(2);
    const C = mk(3);
    await Promise.all([A.sub.ready, B.sub.ready, C.sub.ready]);

    assert.equal(B.frames[0].type, "msg");
    assert.equal(B.frames[0].seq, 3, "B replays the one missed frame before up-to-date");
    assert.equal(B.frames[1].type, "up-to-date");
    assert.equal(B.frames[1].seq, 3);
    assert.equal(C.frames.length, 1);
    assert.equal(C.frames[0].type, "up-to-date");
    assert.equal(C.frames[0].seq, 3);
    assert.equal(mgr.subscriberCount("s"), 3);

    for (let i = 4; i <= 10; i++) mgr.appendEvent("s", { type: "msg", data: { i } });

    assertContiguous(dataFrames(A.frames), 1, 10, "A");
    assertContiguous(dataFrames(B.frames), 3, 10, "B");
    assertContiguous(dataFrames(C.frames), 4, 10, "C");
    assert.equal(A.frames.find((f) => f.type === "up-to-date").seq, 3);
    assert.equal(A.frames[0].type, "msg");
    assert.equal(A.frames.at(-1).seq, 10);

    // Unsubscribing one subscriber does not affect the others.
    B.sub.unsubscribe();
    assert.equal(mgr.subscriberCount("s"), 2);
    mgr.appendEvent("s", { type: "msg", data: { i: 11 } });
    assert.equal(dataFrames(B.frames).at(-1).seq, 10);
    assert.equal(dataFrames(A.frames).at(-1).seq, 11);
    assert.equal(dataFrames(C.frames).at(-1).seq, 11);
    // 2nd unsubscribe is a no-op
    B.sub.unsubscribe();
    assert.equal(mgr.subscriberCount("s"), 2);
  } finally {
    store.close();
  }
});

test("subscribeStream freezes upTo watermark, buffers live frames during multi-page replay, emits up-to-date then drains without loss or duplication", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    for (let i = 1; i <= 450; i++) mgr.appendEvent("s", { type: "msg", data: { i } });

    const frames = [];
    let closed = null;
    const sub = mgr.subscribeStream("s", {
      afterSeq: 0,
      onFrame: (f) => frames.push(f),
      onClose: (c) => {
        closed = c;
      },
    });
    // Fires immediately after registration, while replay is still yielding on later pages:
    // seq 451 > frozen upTo (450) must be buffered and delivered AFTER up-to-date.
    mgr.appendEvent("s", { type: "msg", data: { i: 451 } });
    // A second live frame interleaved via setImmediate, plus more after ready.
    let extra = 452;
    let pumping = true;
    const pump = () => {
      if (!pumping || extra > 470) return;
      mgr.appendEvent("s", { type: "msg", data: { i: extra } });
      extra++;
      setImmediate(pump);
    };
    setImmediate(pump);

    await sub.ready;
    pumping = false;
    while (extra <= 470) {
      mgr.appendEvent("s", { type: "msg", data: { i: extra } });
      extra++;
    }
    await new Promise((r) => setImmediate(r));

    const data = dataFrames(frames);
    assertContiguous(data, 1, 470, "replay+drain+live");
    for (const f of data) assert.equal(f.data.i, f.seq, "payload intact");

    const uptoIdx = frames.findIndex((f) => f.type === "up-to-date");
    assert.ok(uptoIdx > 0, "up-to-date emitted");
    assert.equal(frames[uptoIdx].seq, 450, "frozen watermark equals last_seq at subscribe time");
    assert.equal(frames[uptoIdx].epoch, 1);
    assert.equal(uptoIdx, 450, "450 replayed frames precede up-to-date");
    for (const f of frames.slice(0, uptoIdx)) assert.ok(f.seq <= 450);
    for (const f of frames.slice(uptoIdx + 1)) assert.ok(f.seq > 450, "every later frame is strictly above watermark");
    assert.equal(frames.filter((f) => f.seq === 451 && f.type === "msg").length, 1, "buffered frame delivered once");
    assert.equal(closed, null);
    assert.equal(sub.closed, false);
    sub.unsubscribe();
  } finally {
    store.close();
  }
});

test("subscribe: pruned cursor and epoch mismatch emit resync frame then close with type=resync", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, maxBlockBytes: 180, retentionMaxBlocks: 2, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    for (let i = 1; i <= 15; i++) mgr.appendEvent("s", { type: "tick", data: { i } });
    const stream = mgr.getStream("s");
    assert.ok(stream.retentionFloor > 0);

    // Pruned cursor
    const pFrames = [];
    let pClosed = null;
    const pSub = mgr.subscribeStream("s", {
      afterSeq: 0,
      onFrame: (f) => pFrames.push(f),
      onClose: (c) => {
        pClosed = c;
      },
    });
    await pSub.ready;
    assert.equal(pFrames[0].type, "resync");
    assert.equal(pFrames[0].resyncRequired, true);
    assert.equal(pFrames[0].reason, "pruned");
    assert.equal(pFrames[0].retentionFloor, stream.retentionFloor);
    assert.equal(pFrames[0].lastSeq, 15);
    assert.equal(pClosed.type, "resync");
    assert.equal(pClosed.resyncRequired, true);
    assert.equal(pSub.closed, true);
    assert.equal(mgr.subscriberCount("s"), 0);

    // Epoch mismatch (client resumed with an old epoch)
    const eFrames = [];
    let eClosed = null;
    const eSub = mgr.subscribeStream("s", {
      afterSeq: stream.retentionFloor,
      clientEpoch: 99,
      onFrame: (f) => eFrames.push(f),
      onClose: (c) => {
        eClosed = c;
      },
    });
    await eSub.ready;
    assert.equal(eFrames.length, 1);
    assert.equal(eFrames[0].type, "resync");
    assert.equal(eFrames[0].reason, "epoch_mismatch");
    assert.equal(eFrames[0].epoch, 1);
    assert.equal(eEpochReason(eClosed), "epoch_mismatch");
    assert.equal(mgr.subscriberCount("s"), 0);

    function eEpochReason(c) {
      return c && c.reason;
    }

    // Valid cursor from the floor streams normally
    const okFrames = [];
    const okSub = mgr.subscribeStream("s", {
      afterSeq: stream.retentionFloor,
      clientEpoch: 1,
      onFrame: (f) => okFrames.push(f),
    });
    await okSub.ready;
    assertContiguous(dataFrames(okFrames), stream.retentionFloor + 1, 15, "from floor");
    assert.equal(okFrames.at(-1).type, "up-to-date");
    mgr.appendEvent("s", { type: "tick", data: { i: 16 } });
    assert.equal(dataFrames(okFrames).at(-1).seq, 16);
    okSub.unsubscribe();
  } finally {
    store.close();
  }
});

test("subscribe with out-of-range cursor clamps to tail and still receives subsequent live frames", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    for (let i = 1; i <= 3; i++) mgr.appendEvent("s", { i });
    const frames = [];
    const sub = mgr.subscribeStream("s", { afterSeq: 500, onFrame: (f) => frames.push(f) });
    await sub.ready;
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, "up-to-date");
    assert.equal(frames[0].seq, 3);
    mgr.appendEvent("s", { i: 4 });
    mgr.appendEvent("s", { i: 5 });
    assertContiguous(dataFrames(frames), 4, 5, "post-clamp live frames");
    sub.unsubscribe();
  } finally {
    store.close();
  }
});

test("client disconnect never aborts backend stream writes", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    const frames = [];
    const sub = mgr.subscribeStream("s", { onFrame: (f) => frames.push(f) });
    await sub.ready;
    mgr.appendEvent("s", { n: 1 });
    mgr.appendEvent("s", { n: 2 });
    sub.unsubscribe(); // client disconnects
    assert.equal(mgr.subscriberCount("s"), 0);
    for (let i = 3; i <= 12; i++) mgr.appendEvent("s", { n: i });
    const stream = mgr.getStream("s");
    assert.equal(stream.state, "streaming");
    assert.equal(stream.lastSeq, 12);
    const page = mgr.readEventsAfter("s", 0, { limit: 100 });
    assertContiguous(page.events, 1, 12, "persisted while no subscriber");
    assert.equal(frames.filter((f) => f.type === "message").length, 2, "unsubscribed consumer got nothing further");
  } finally {
    store.close();
  }
});

test("closeStream delivers terminal event to live subscribers and to late subscribers", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    mgr.appendEvent("s", { n: 1 });
    mgr.appendEvent("s", { n: 2 });
    const frames = [];
    let closed = null;
    const sub = mgr.subscribeStream("s", {
      onFrame: (f) => frames.push(f),
      onClose: (c) => {
        closed = c;
      },
    });
    await sub.ready;
    mgr.closeStream("s", { state: "errored", errorMessage: "kaboom" });

    assert.equal(closed.type, "error");
    assert.equal(closed.state, "errored");
    assert.equal(closed.errorMessage, "kaboom");
    assert.equal(closed.seq, 3);
    assert.equal(closed.epoch, 1);
    assert.equal(sub.closed, true);
    assert.equal(mgr.subscriberCount("s"), 0);
    const terminal = frames.at(-1);
    assert.equal(terminal.type, "error");
    assert.equal(terminal.seq, 3);
    assert.deepEqual(terminal.data, { state: "errored", errorMessage: "kaboom" });

    // Late subscriber gets full history + terminal frame + up-to-date + close
    const lateFrames = [];
    let lateClosed = null;
    const late = mgr.subscribeStream("s", {
      onFrame: (f) => lateFrames.push(f),
      onClose: (c) => {
        lateClosed = c;
      },
    });
    await late.ready;
    assertContiguous(dataFrames(lateFrames), 1, 3, "late replay");
    assert.equal(lateFrames.at(-1).type, "up-to-date");
    assert.equal(lateFrames.at(-1).seq, 3);
    assert.equal(lateClosed.type, "error");
    assert.equal(lateClosed.state, "errored");
    assert.equal(mgr.subscriberCount("s"), 0);

    // Completed / canceled close kinds
    mgr.createStream({ streamId: "s2", botKey: "b2" });
    let c2 = null;
    const sub2 = mgr.subscribeStream("s2", {
      onFrame: () => {},
      onClose: (c) => {
        c2 = c;
      },
    });
    await sub2.ready;
    mgr.closeStream("s2", { state: "completed" });
    assert.equal(c2.type, "done");
    assert.equal(c2.state, "completed");

    mgr.createStream({ streamId: "s3", botKey: "b3" });
    let c3 = null;
    const sub3 = mgr.subscribeStream("s3", {
      onFrame: () => {},
      onClose: (c) => {
        c3 = c;
      },
    });
    await sub3.ready;
    mgr.closeStream("s3", { state: "canceled" });
    assert.equal(c3.type, "done");
    assert.equal(c3.state, "canceled");
  } finally {
    store.close();
  }
});

// ---- Real HTTP SSE end-to-end ------------------------------------------------

function openSse(port, pathName, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathName, headers: { Accept: "text/event-stream", ...headers } },
      (res) => {
        let buf = "";
        const events = [];
        const comments = [];
        const listeners = [];
        let ended = false;
        let rawBody = "";
        const notify = () => {
          for (const l of listeners.splice(0)) {
            if (!l()) listeners.push(l);
          }
        };
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          rawBody += chunk;
          if (!String(res.headers["content-type"] || "").includes("text/event-stream")) return;
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            if (raw.startsWith(":")) {
              comments.push(raw.trim());
              continue;
            }
            const ev = { id: null, event: "message", data: null };
            for (const line of raw.split("\n")) {
              if (line.startsWith("id:")) ev.id = line.slice(3).trim();
              else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
              else if (line.startsWith("data:")) ev.data = JSON.parse(line.slice(5).trim());
            }
            events.push(ev);
          }
          notify();
        });
        const finish = () => {
          ended = true;
          notify();
        };
        res.on("end", finish);
        res.on("close", finish);
        const waitFor = (pred, timeout = 4000) =>
          new Promise((resolve2, reject2) => {
            const check = () => {
              if (pred(events, ended)) {
                clearTimeout(timer);
                resolve2();
                return true;
              }
              return false;
            };
            const timer = setTimeout(
              () => reject2(new Error(`SSE waitFor timeout; events=${JSON.stringify(events.map((e) => [e.id, e.event]))} comments=${comments.length}`)),
              timeout,
            );
            if (check()) return;
            listeners.push(check);
          });
        resolve({
          status: res.statusCode,
          headers: res.headers,
          events,
          comments,
          rawBody: () => rawBody,
          isEnded: () => ended,
          waitFor,
          waitEnd: () => waitFor((_, e) => e),
          destroy: () => req.destroy(),
        });
      },
    );
    req.on("error", (err) => {
      // Errors after resolve (destroy) are harmless; reject only if the response never arrived.
      reject(err);
    });
    req.end();
  });
}

test("HTTP SSE end-to-end: live frames, heartbeat, Last-Event-ID resume without loss/dup, ?from=&epoch=, resync, 404, terminal end", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const sid = url.searchParams.get("sid");
    mgr.attachSseResponse(req, res, sid, { heartbeatMs: 25 });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const clients = [];
  try {
    mgr.createStream({ streamId: "s", botKey: "botHTTP" });
    mgr.appendEvent("s", { type: "token", data: { t: "a" } });
    mgr.appendEvent("s", { type: "token", data: { t: "b" } });

    // 1) initial connection replays 1..2, emits up-to-date, then heartbeats + live frames
    const c1 = await openSse(port, "/sse?sid=s");
    clients.push(c1);
    assert.equal(c1.status, 200);
    assert.match(String(c1.headers["content-type"]), /text\/event-stream/);
    assert.match(String(c1.headers["cache-control"]), /no-cache/);
    await c1.waitFor((evs) => evs.some((e) => e.event === "up-to-date"));
    assert.deepEqual(
      c1.events.map((e) => [e.id, e.event]),
      [
        ["1", "token"],
        ["2", "token"],
        ["2", "up-to-date"],
      ],
    );
    assert.deepEqual(c1.events[0].data.data, { t: "a" });

    await c1.waitFor(() => c1.comments.includes(": heartbeat"));
    assert.ok(c1.rawBody().includes(": heartbeat\n\n"), "heartbeat is a proper SSE comment frame");

    mgr.appendEvent("s", { type: "token", data: { t: "c" } });
    mgr.appendEvent("s", { type: "token", data: { t: "d" } });
    await c1.waitFor((evs) => evs.some((e) => e.id === "4"));
    assert.deepEqual(
      c1.events.filter((e) => e.event === "token").map((e) => e.id),
      ["1", "2", "3", "4"],
    );

    // 2) client disconnects mid-stream: backend writes continue
    c1.destroy();
    await new Promise((r) => setTimeout(r, 40));
    mgr.appendEvent("s", { type: "token", data: { t: "e" } });
    mgr.appendEvent("s", { type: "token", data: { t: "f" } });
    assert.equal(mgr.getStream("s").state, "streaming");
    assert.equal(mgr.getStream("s").lastSeq, 6);
    assert.equal(mgr.subscriberCount("s"), 0, "disconnected SSE cleaned up its subscription");

    // 3) reconnect with Last-Event-ID: 4 -> receives exactly 5,6 (+ up-to-date), no dup of 1..4
    const c2 = await openSse(port, "/sse?sid=s", { "Last-Event-ID": "4" });
    clients.push(c2);
    await c2.waitFor((evs) => evs.some((e) => e.event === "up-to-date"));
    assert.deepEqual(
      c2.events.map((e) => [e.id, e.event]),
      [
        ["5", "token"],
        ["6", "token"],
        ["6", "up-to-date"],
      ],
    );
    assert.deepEqual(c2.events[0].data.data, { t: "e" });

    // 4) close stream -> terminal 'done' event with id 7, then HTTP response ends
    mgr.closeStream("s", { state: "completed" });
    await c2.waitEnd();
    const doneEv = c2.events.find((e) => e.event === "done");
    assert.ok(doneEv, "terminal done event delivered over SSE");
    assert.equal(doneEv.id, "7");
    assert.deepEqual(doneEv.data.data, { state: "completed", errorMessage: null });

    // 5) reconnect using query params ?from=6&epoch=1: gets only terminal frame then ends
    const c3 = await openSse(port, "/sse?sid=s&from=6&epoch=1");
    clients.push(c3);
    await c3.waitEnd();
    assert.deepEqual(
      c3.events.map((e) => [e.id, e.event]),
      [
        ["7", "done"],
        ["7", "up-to-date"],
      ],
    );

    // 6) stale epoch via query -> resync event (no id), then end
    const c4 = await openSse(port, "/sse?sid=s&from=0&epoch=999");
    clients.push(c4);
    await c4.waitEnd();
    assert.equal(c4.events.length, 1);
    assert.equal(c4.events[0].event, "resync");
    assert.equal(c4.events[0].id, null);
    assert.equal(c4.events[0].data.reason, "epoch_mismatch");
    assert.equal(c4.events[0].data.resyncRequired, true);

    // 7) unknown stream -> 404 JSON
    const c5 = await openSse(port, "/sse?sid=missing");
    clients.push(c5);
    await c5.waitEnd();
    assert.equal(c5.status, 404);
    assert.match(String(c5.headers["content-type"]), /application\/json/);
    assert.deepEqual(JSON.parse(c5.rawBody()), { error: "stream_not_found", streamId: "missing" });

    // 8) Last-Event-ID header takes precedence over ?from=
    mgr.createStream({ streamId: "s2", botKey: "botHTTP2" });
    for (let i = 1; i <= 5; i++) mgr.appendEvent("s2", { type: "n", data: { i } });
    const c6 = await openSse(port, "/sse?sid=s2&from=0", { "Last-Event-ID": "3" });
    clients.push(c6);
    await c6.waitFor((evs) => evs.some((e) => e.event === "up-to-date"));
    assert.deepEqual(
      c6.events.filter((e) => e.event === "n").map((e) => e.id),
      ["4", "5"],
    );
    c6.destroy();
  } finally {
    for (const c of clients) {
      try {
        c.destroy();
      } catch {}
    }
    await new Promise((r) => server.close(r));
    store.close();
  }
});

// ===========================================================================
// 3. Actor mailbox queue
// ===========================================================================

function setupQueue({ leaseMs = 1000 } = {}) {
  const clock = makeClock();
  const store = openV3Database(":memory:");
  const queue = createBotActorQueue({ store, leaseMs, now: clock.now });
  return { store, queue, clock };
}

test("enqueue: per-bot strictly increasing FIFO priority_time (+1 on same ms), positions, idempotency and singleflight folding", () => {
  const { store, queue, clock } = setupQueue();
  try {
    const a = queue.enqueue({ botKey: "bot1", payload: { n: "a" } });
    const b = queue.enqueue({ botKey: "bot1", kind: "task", payload: { n: "b" } });
    const c = queue.enqueue({ botKey: "bot1", payload: { n: "c" } });
    assert.equal(a.queued, true);
    assert.equal(a.position, 1);
    assert.equal(b.position, 2);
    assert.equal(c.position, 3);
    assert.ok(a.job.priorityTime < b.job.priorityTime, "same-ms enqueues still strictly ordered");
    assert.equal(b.job.priorityTime, a.job.priorityTime + 1);
    assert.equal(c.job.priorityTime, b.job.priorityTime + 1);
    assert.equal(a.job.status, "queued");
    assert.equal(a.job.attempts, 0);
    assert.equal(a.job.generation, 1);
    assert.equal(a.job.maxAttempts, 3);
    assert.deepEqual(b.job.payload, { n: "b" });
    assert.equal(b.job.kind, "task");

    // Another bot has an independent FIFO lane
    const other = queue.enqueue({ botKey: "bot2", payload: { n: "x" } });
    assert.equal(other.position, 1);

    // Clock moves forward: still FIFO
    clock.advance(5);
    const d = queue.enqueue({ botKey: "bot1", payload: { n: "d" } });
    assert.ok(d.job.priorityTime > c.job.priorityTime);
    assert.equal(d.position, 4);

    // Idempotency: same key returns the existing non-terminal job, no duplicate row
    const dup = queue.enqueue({ botKey: "bot1", payload: { n: "a-again" }, idempotencyKey: "k-1" });
    const dup2 = queue.enqueue({ botKey: "bot1", payload: { n: "a-again" }, idempotencyKey: "k-1" });
    assert.equal(dup.job.jobId, dup2.job.jobId);
    assert.equal(dup.deduplicated, false);
    assert.equal(dup2.deduplicated, true);
    assert.equal(dup2.queued, true);
    assert.equal(dup2.job.payload.n, "a-again");
    assert.equal(
      store.db.prepare("SELECT COUNT(*) AS c FROM bot_jobs WHERE bot_key='bot1' AND idempotency_key='k-1'").get().c,
      1,
    );
    // Same idempotency key on another bot is independent
    const otherSameKey = queue.enqueue({ botKey: "bot2", payload: { n: "y" }, idempotencyKey: "k-1" });
    assert.notEqual(otherSameKey.job.jobId, dup.job.jobId);
    assert.equal(otherSameKey.deduplicated, false);

    // Singleflight: folds into existing QUEUED job with same key
    const sf1 = queue.enqueue({ botKey: "bot1", payload: { q: 1 }, singleflightKey: "sf-1" });
    const sf2 = queue.enqueue({ botKey: "bot1", payload: { q: 2 }, singleflightKey: "sf-1" });
    assert.equal(sf1.folded, false);
    assert.equal(sf2.folded, true);
    assert.equal(sf2.deduplicated, true);
    assert.equal(sf2.job.jobId, sf1.job.jobId);
    assert.deepEqual(sf2.job.payload, { q: 1 });
    assert.equal(sf2.position, sf1.position);

    // Validation
    assert.throws(() => queue.enqueue({ botKey: "", payload: {} }), (e) => e.code === "INVALID_BOT_KEY");
    assert.throws(() => queue.enqueue({ botKey: "bot1", payload: {}, mode: "nope" }), (e) => e.code === "INVALID_MODE");
  } finally {
    store.close();
  }
});

test("claimNext: single running job per bot, FIFO order, attempts++, generation++, lease write; idempotency after terminal returns existing", () => {
  const { store, queue, clock } = setupQueue({ leaseMs: 5000 });
  try {
    const a = queue.enqueue({ botKey: "bot1", payload: { n: 1 } });
    const b = queue.enqueue({ botKey: "bot1", payload: { n: 2 } });
    const o = queue.enqueue({ botKey: "bot2", payload: { n: "other" } });

    const c1 = queue.claimNext("bot1", { ownerPid: 4242 });
    assert.equal(c1.jobId, a.job.jobId);
    assert.equal(c1.status, "running");
    assert.equal(c1.attempts, 1);
    assert.equal(c1.generation, 2, "generation incremented on claim");
    assert.equal(c1.ownerPid, 4242);
    assert.equal(c1.lockedUntilMs, clock.get() + 5000);

    // Bot1 already has a running job -> cannot claim another
    assert.equal(queue.claimNext("bot1"), null);
    // Bot2 is unaffected by bot1's running job
    const co = queue.claimNext("bot2");
    assert.equal(co.jobId, o.job.jobId);

    const done = queue.complete(c1.jobId, c1.generation, { answer: 42 });
    assert.equal(done.status, "completed");
    assert.deepEqual(done.result, { answer: 42 });
    assert.equal(done.lockedUntilMs, null);

    // Idempotency key hitting a terminal job returns the same completed job
    const aIdem = queue.enqueue({ botKey: "bot3", payload: { n: 3 }, idempotencyKey: "idem-done" });
    const aClaim = queue.claimNext("bot3");
    queue.complete(aClaim.jobId, aClaim.generation, { r: 1 });
    const again = queue.enqueue({ botKey: "bot3", payload: { n: 99 }, idempotencyKey: "idem-done" });
    assert.equal(again.deduplicated, true);
    assert.equal(again.job.jobId, aIdem.job.jobId);
    assert.equal(again.job.status, "completed");
    assert.deepEqual(again.job.result, { r: 1 });

    // Next claim picks the next FIFO job
    clock.advance(10);
    const c2 = queue.claimNext("bot1", { ownerPid: 111 });
    assert.equal(c2.jobId, b.job.jobId);
    assert.equal(c2.attempts, 1);
    assert.equal(c2.generation, 2);
    assert.equal(queue.claimNext("bot1"), null);

    // Empty queue
    queue.complete(c2.jobId, c2.generation, null);
    assert.equal(queue.claimNext("bot1"), null);
  } finally {
    store.close();
  }
});

test("heartbeat renews lease only with matching generation; complete/fail reject stale generation with CLAIM_LOST", () => {
  const { queue, clock } = setupQueue({ leaseMs: 1000 });
  try {
    const { job } = queue.enqueue({ botKey: "botH", payload: { n: 1 } });
    const claimed = queue.claimNext("botH");
    const gen = claimed.generation;
    assert.equal(claimed.lockedUntilMs, clock.get() + 1000);

    clock.advance(800);
    const renewed = queue.heartbeat(job.jobId, gen);
    assert.equal(renewed.lockedUntilMs, clock.get() + 1000);
    assert.equal(renewed.status, "running");

    assert.throws(() => queue.heartbeat(job.jobId, gen + 1), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.complete(job.jobId, gen - 1, {}), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.fail(job.jobId, gen + 5, "x"), (e) => e.code === "CLAIM_LOST");
    assert.equal(queue.getJob(job.jobId).status, "running", "rejected calls did not mutate the job");

    const completed = queue.complete(job.jobId, gen, { ok: true });
    assert.equal(completed.status, "completed");
    assert.equal(completed.generation, gen);
    // After completion the claim is gone
    assert.throws(() => queue.heartbeat(job.jobId, gen), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.complete(job.jobId, gen, {}), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.fail(job.jobId, gen, "late"), (e) => e.code === "CLAIM_LOST");
  } finally {
    queue && null;
  }
});

test("fail requeues while attempts < maxAttempts, then marks failed when attempts exhausted", () => {
  const { queue, clock } = setupQueue({ leaseMs: 1000 });
  try {
    const { job } = queue.enqueue({ botKey: "botF", payload: { n: 1 }, maxAttempts: 3 });

    const c1 = queue.claimNext("botF");
    assert.equal(c1.attempts, 1);
    const f1 = queue.fail(job.jobId, c1.generation, "err-1");
    assert.equal(f1.requeued, true);
    assert.equal(f1.job.status, "queued");
    assert.equal(f1.job.errorMessage, "err-1");
    assert.equal(f1.job.lockedUntilMs, null);
    assert.equal(f1.job.attempts, 1);
    // Zombie from the first attempt can no longer write back
    assert.throws(() => queue.complete(job.jobId, c1.generation, {}), (e) => e.code === "CLAIM_LOST");

    clock.advance(5);
    const c2 = queue.claimNext("botF");
    assert.equal(c2.jobId, job.jobId);
    assert.equal(c2.attempts, 2);
    assert.equal(c2.generation, c1.generation + 1);
    const f2 = queue.fail(job.jobId, c2.generation, "err-2");
    assert.equal(f2.requeued, true);
    assert.equal(f2.job.status, "queued");

    const c3 = queue.claimNext("botF");
    assert.equal(c3.attempts, 3);
    const f3 = queue.fail(job.jobId, c3.generation, "err-3");
    assert.equal(f3.requeued, false);
    assert.equal(f3.job.status, "failed");
    assert.equal(f3.job.errorMessage, "err-3");
    assert.equal(queue.claimNext("botF"), null);
    assert.throws(() => queue.fail(job.jobId, c3.generation, "again"), (e) => e.code === "CLAIM_LOST");
  } finally {
    queue && null;
  }
});

test("steer: higher priority than queued normal jobs (FIFO among steers) or delivered directly to active steer callback", () => {
  const { queue, clock } = setupQueue();
  try {
    const a = queue.enqueue({ botKey: "botS", payload: { n: "A" } });
    const b = queue.enqueue({ botKey: "botS", payload: { n: "B" } });
    const runA = queue.claimNext("botS");
    assert.equal(runA.jobId, a.job.jobId);

    // No active handler registered -> steer is queued with higher priority
    const s1 = queue.enqueue({ botKey: "botS", mode: "steer", payload: { steer: 1 } });
    const s2 = queue.enqueue({ botKey: "botS", mode: "steer", payload: { steer: 2 } });
    assert.equal(s1.steered, true);
    assert.equal(s1.delivered, false);
    assert.equal(s1.queued, true);
    assert.equal(s1.position, 1);
    assert.equal(s2.position, 2);
    assert.ok(s1.job.priorityTime < runA.priorityTime, "steer priority sorts before older normal job");
    assert.ok(s1.job.priorityTime < s2.job.priorityTime, "steers keep FIFO among themselves");
    // Running job is untouched — never silently killed
    assert.equal(queue.getJob(runA.jobId).status, "running");

    clock.advance(1);
    const c = queue.enqueue({ botKey: "botS", payload: { n: "C" } });
    // queued order: s1, s2, B, C  (A is running and not counted)
    assert.equal(c.position, 4);

    queue.complete(runA.jobId, runA.generation, "A-done");
    const next1 = queue.claimNext("botS");
    assert.equal(next1.jobId, s1.job.jobId, "first steer runs before normal queued jobs");
    queue.complete(next1.jobId, next1.generation, null);
    const next2 = queue.claimNext("botS");
    assert.equal(next2.jobId, s2.job.jobId, "second steer keeps FIFO");
    queue.complete(next2.jobId, next2.generation, null);
    const next3 = queue.claimNext("botS");
    assert.equal(next3.jobId, b.job.jobId, "then normal queued FIFO resumes");
    queue.complete(next3.jobId, next3.generation, null);
    const next4 = queue.claimNext("botS");
    assert.equal(next4.jobId, c.job.jobId);
    queue.complete(next4.jobId, next4.generation, null);
    assert.equal(queue.claimNext("botS"), null);

    // With an active steer callback registered -> delivered directly, recorded as completed
    const runD = queue.claimNext("botD");
    assert.equal(runD, null);
    const dj = queue.enqueue({ botKey: "botD", payload: { n: "D" } });
    const runD2 = queue.claimNext("botD");
    const got = [];
    const dispose = queue.setActiveHandlers("botD", {
      jobId: runD2.jobId,
      generation: runD2.generation,
      onSteer: (payload, ctx) => got.push({ payload, ctx }),
    });
    const direct = queue.enqueue({ botKey: "botD", mode: "steer", payload: { steer: "now" } });
    assert.equal(direct.delivered, true);
    assert.equal(direct.steered, true);
    assert.equal(direct.queued, false);
    assert.equal(direct.position, 0);
    assert.equal(direct.job.status, "completed");
    assert.deepEqual(direct.job.result, { steered: true, targetJobId: runD2.jobId });
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].payload, { steer: "now" });
    assert.equal(got[0].ctx.targetJobId, runD2.jobId);
    assert.equal(direct.job.payload.steer, "now", "original payload stored cleanly");
    assert.equal(queue.claimNext("botD"), null, "direct steer never enters the queue");
    dispose();
    queue.complete(runD2.jobId, runD2.generation, "D-done");
    // After dispose the next steer queues normally
    const afterDispose = queue.enqueue({ botKey: "botD", mode: "steer", payload: { steer: "later" } });
    assert.equal(afterDispose.delivered, false);
    assert.equal(afterDispose.queued, true);
  } finally {
    queue && null;
  }
});

test("cancel: explicitly cancels the running job idempotently, bumps generation so zombie writes fail, never silently kills a stream", () => {
  const { queue, clock } = setupQueue();
  try {
    const a = queue.enqueue({ botKey: "botC", payload: { n: "A" } });
    const b = queue.enqueue({ botKey: "botC", payload: { n: "B" } });
    const runA = queue.claimNext("botC");
    assert.equal(runA.jobId, a.job.jobId);
    const cancels = [];
    queue.setActiveHandlers("botC", {
      jobId: runA.jobId,
      generation: runA.generation,
      onCancel: (reason, ctx) => cancels.push({ reason, ctx }),
    });

    const r1 = queue.enqueue({ botKey: "botC", mode: "cancel", payload: { reason: "user_abort" }, idempotencyKey: "cancel-1" });
    assert.equal(r1.canceled, true);
    assert.equal(r1.reason, "canceled_running_job");
    assert.equal(r1.job.status, "canceled");
    assert.equal(r1.job.errorMessage, "user_abort");
    assert.equal(r1.job.generation, runA.generation + 1, "generation bumped to fence zombie writeback");
    assert.equal(cancels.length, 1);
    assert.equal(cancels[0].reason, "user_abort");
    assert.equal(cancels[0].ctx.jobId, runA.jobId);

    // Zombie worker (old generation) cannot heartbeat, complete, or fail
    assert.throws(() => queue.heartbeat(runA.jobId, runA.generation), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.complete(runA.jobId, runA.generation, "late"), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.fail(runA.jobId, runA.generation, "late"), (e) => e.code === "CLAIM_LOST");
    assert.equal(queue.getJob(runA.jobId).status, "canceled");

    // Repeated cancel with same idempotency key returns the same result and does NOT cancel the new running job
    const runB = queue.claimNext("botC");
    assert.equal(runB.jobId, b.job.jobId);
    const r1Again = queue.enqueue({ botKey: "botC", mode: "cancel", payload: { reason: "user_abort" }, idempotencyKey: "cancel-1" });
    assert.equal(r1Again.deduplicated, true);
    assert.equal(r1Again.canceled, true);
    assert.equal(r1Again.job.jobId, a.job.jobId);
    assert.equal(queue.getJob(runB.jobId).status, "running", "second run was not affected by replayed cancel");

    // A fresh cancel (no key) cancels the current running job
    const r2 = queue.enqueue({ botKey: "botC", mode: "cancel", payload: { reason: "stop" } });
    assert.equal(r2.canceled, true);
    assert.equal(r2.job.jobId, runB.jobId);
    assert.equal(r2.job.status, "canceled");

    // Cancel with nothing running is an idempotent no-op
    const idle = queue.enqueue({ botKey: "botC", mode: "cancel", payload: {} });
    assert.equal(idle.canceled, false);
    assert.equal(idle.job, null);
    assert.equal(idle.reason, "no_running_job");

    // Cancel a specific queued job via payload.jobId
    const c = queue.enqueue({ botKey: "botC", payload: { n: "C" } });
    const d = queue.enqueue({ botKey: "botC", payload: { n: "D" } });
    const cq = queue.enqueue({ botKey: "botC", mode: "cancel", payload: { jobId: c.job.jobId, reason: "drop_queued" } });
    assert.equal(cq.canceled, true);
    assert.equal(cq.reason, "canceled_queued_job");
    assert.equal(cq.job.status, "canceled");
    const next = queue.claimNext("botC");
    assert.equal(next.jobId, d.job.jobId, "canceled queued job is skipped");
  } finally {
    queue && null;
  }
});

test("recoverStaleJobs: reclaims expired running leases (requeue if attempts left, interrupted if exhausted) and fences old generation", () => {
  const { queue, clock } = setupQueue({ leaseMs: 1000 });
  try {
    const a = queue.enqueue({ botKey: "bot1", payload: { n: "A" }, maxAttempts: 3 });
    const b = queue.enqueue({ botKey: "bot2", payload: { n: "B" }, maxAttempts: 1 });
    const runA = queue.claimNext("bot1", { ownerPid: 777 });
    const runB = queue.claimNext("bot2", { ownerPid: 888 });
    assert.equal(runA.lockedUntilMs, clock.get() + 1000);

    // Lease still valid -> nothing recovered
    clock.advance(500);
    let rec = queue.recoverStaleJobs({ currentPid: 999 });
    assert.equal(rec.total, 0);
    assert.equal(queue.getJob(a.job.jobId).status, "running");

    // Lease expires (locked_until < now)
    clock.advance(600);
    rec = queue.recoverStaleJobs({ currentPid: 999 });
    assert.equal(rec.total, 2);
    assert.equal(rec.requeued.length, 1);
    assert.equal(rec.interrupted.length, 1);
    assert.equal(rec.requeued[0].jobId, a.job.jobId);
    assert.equal(rec.requeued[0].status, "queued");
    assert.equal(rec.requeued[0].lockedUntilMs, null);
    assert.equal(rec.requeued[0].ownerPid, null);
    assert.match(rec.requeued[0].errorMessage, /lease_expired/);
    assert.equal(rec.interrupted[0].jobId, b.job.jobId);
    assert.equal(rec.interrupted[0].status, "interrupted");
    assert.equal(rec.currentPid, 999);

    // Zombie original worker cannot write back after recovery + reclaim
    const reclaimed = queue.claimNext("bot1", { ownerPid: 555 });
    assert.equal(reclaimed.jobId, a.job.jobId);
    assert.equal(reclaimed.attempts, 2);
    assert.equal(reclaimed.generation, runA.generation + 1);
    assert.throws(() => queue.complete(a.job.jobId, runA.generation, "zombie"), (e) => e.code === "CLAIM_LOST");
    assert.throws(() => queue.heartbeat(a.job.jobId, runA.generation), (e) => e.code === "CLAIM_LOST");
    assert.equal(queue.getJob(a.job.jobId).status, "running");

    // Second recovery pass finds nothing stale
    rec = queue.recoverStaleJobs();
    assert.equal(rec.total, 0);

    // A running job with NULL lease is also treated as stale
    clock.advance(2000);
    rec = queue.recoverStaleJobs();
    assert.equal(rec.total, 1);
    assert.equal(rec.requeued[0].jobId, a.job.jobId);
  } finally {
    queue && null;
  }
});

// ===========================================================================
// 4. Actor runner
// ===========================================================================

test("actor runner: concurrent submit() calls execute strictly serial FIFO with no overlap and resolve with final jobs", async () => {
  const { queue } = setupQueue({ leaseMs: 60_000 });
  const order = [];
  let active = 0;
  let maxActive = 0;
  const runner = createActorRunner({
    queue,
    botKey: "botR",
    handler: async (payload) => {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push("start:" + payload.n);
      await new Promise((r) => setTimeout(r, payload.delay));
      order.push("end:" + payload.n);
      active--;
      return { echoed: payload.n };
    },
  });
  const p1 = runner.submit({ payload: { n: 1, delay: 15 } });
  const p2 = runner.submit({ payload: { n: 2, delay: 5 } });
  const p3 = runner.submit({ payload: { n: 3, delay: 1 } });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(maxActive, 1, "handler never runs concurrently for the same bot");
  assert.deepEqual(order, ["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"]);
  assert.equal(r1.status, "completed");
  assert.deepEqual(r1.result, { echoed: 1 });
  assert.deepEqual(r2.result, { echoed: 2 });
  assert.deepEqual(r3.result, { echoed: 3 });
  assert.equal(r3.attempts, 1);
  await runner.stop();
  assert.equal(runner.isBusy(), false);
});

test("actor runner: onSteer injection receives steer payloads for the running job; steer without runner queues by priority", async () => {
  const { queue } = setupQueue({ leaseMs: 60_000 });
  const steered = [];
  let release;
  let startedResolve;
  const started = new Promise((r) => {
    startedResolve = r;
  });
  const runner = createActorRunner({
    queue,
    botKey: "botSteer",
    onSteer: (payload, ctx) => steered.push({ payload, targetJobId: ctx.targetJobId, hasSignal: !!ctx.signal }),
    handler: async (payload, ctx) => {
      if (payload.n === 1) {
        startedResolve();
        await new Promise((resolve) => {
          release = resolve;
          ctx.signal.addEventListener("abort", () => resolve("aborted"));
        });
      }
      return { got: payload.n };
    },
  });
  const p = runner.submit({ payload: { n: 1 } });
  // queued behind it
  const pQueued = runner.submit({ payload: { n: 2 } });
  await started;

  const enq = queue.enqueue({ botKey: "botSteer", mode: "steer", payload: { hint: "be brief" } });
  assert.equal(enq.delivered, true);
  assert.equal(enq.steered, true);
  assert.equal(enq.queued, false);
  assert.equal(steered.length, 1);
  assert.deepEqual(steered[0].payload, { hint: "be brief" });
  assert.equal(steered[0].hasSignal, true);
  assert.equal(typeof steered[0].targetJobId, "string");

  // Steer submitted through the runner goes through the same live callback
  const steeredJob = await runner.submit({ mode: "steer", payload: { hint: "again" } });
  assert.equal(steeredJob.status, "completed");
  assert.deepEqual(steeredJob.result, { steered: true, targetJobId: steered[0].targetJobId });
  assert.equal(steered.length, 2);
  assert.deepEqual(steered[1].payload, { hint: "again" });

  release();
  const job1 = await p;
  assert.equal(job1.status, "completed");
  assert.deepEqual(job1.result, { got: 1 });
  const job2 = await pQueued;
  assert.equal(job2.status, "completed");
  assert.deepEqual(job2.result, { got: 2 });
  await runner.stop();
});

test("actor runner: explicit cancel aborts the running handler's signal, resolves submit with canceled job, and next job still runs", async () => {
  const { queue } = setupQueue({ leaseMs: 60_000 });
  let releaseFirst;
  let firstStarted;
  const firstStartedP = new Promise((r) => {
    firstStarted = r;
  });
  let abortReason = null;
  const cancelCalls = [];
  const runner = createActorRunner({
    queue,
    botKey: "botCancel",
    onCancel: (reason, ctx) => cancelCalls.push({ reason, jobId: ctx.jobId }),
    handler: async (payload, ctx) => {
      if (payload.n === 1) {
        firstStarted();
        return new Promise((resolve, reject) => {
          ctx.signal.addEventListener("abort", () => {
            abortReason = ctx.signal.reason;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return { ran: payload.n };
    },
  });
  const p1 = runner.submit({ payload: { n: 1 } });
  const p2 = runner.submit({ payload: { n: 2 } });
  await firstStartedP;

  const cancelRes = queue.enqueue({ botKey: "botCancel", mode: "cancel", payload: { reason: "stop_now" } });
  assert.equal(cancelRes.canceled, true);
  const job1 = await p1;
  assert.equal(job1.status, "canceled");
  assert.equal(job1.errorMessage, "stop_now");
  assert.equal(abortReason, "stop_now");
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].reason, "stop_now");

  // Next queued job still executes normally after the cancellation
  const job2 = await p2;
  assert.equal(job2.status, "completed");
  assert.deepEqual(job2.result, { ran: 2 });
  await runner.stop();
});

test("actor runner: failed attempts retry with growing attempts up to maxAttempts, then fail terminally", async () => {
  const { queue } = setupQueue({ leaseMs: 60_000 });
  let calls = 0;
  const flaky = createActorRunner({
    queue,
    botKey: "botFlaky",
    handler: async (payload) => {
      calls++;
      if (calls < 3) throw new Error("flaky-" + calls);
      return { ok: true, calls };
    },
  });
  const job = await flaky.submit({ payload: { x: 1 }, maxAttempts: 3 });
  assert.equal(job.status, "completed");
  assert.equal(job.attempts, 3);
  assert.equal(calls, 3);
  assert.deepEqual(job.result, { ok: true, calls: 3 });
  await flaky.stop();

  let alwaysCalls = 0;
  const broken = createActorRunner({
    queue,
    botKey: "botBroken",
    handler: async () => {
      alwaysCalls++;
      throw new Error("always-" + alwaysCalls);
    },
  });
  const failed = await broken.submit({ payload: {}, maxAttempts: 2 });
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 2);
  assert.equal(failed.errorMessage, "always-2");
  assert.equal(alwaysCalls, 2);
  assert.equal(queue.claimNext("botBroken"), null);
  await broken.stop();
});

test("actor runner: submit idempotency dedups to a single execution; graceful stop() drains queued work", async () => {
  const { queue } = setupQueue({ leaseMs: 60_000 });
  const seen = [];
  const runner = createActorRunner({
    queue,
    botKey: "botDrain",
    handler: async (payload) => {
      seen.push(payload.n);
      await new Promise((r) => setTimeout(r, 8));
      return payload.n * 10;
    },
  });
  const p1 = runner.submit({ payload: { n: 1 }, idempotencyKey: "same-key" });
  const p1dup = runner.submit({ payload: { n: 1 }, idempotencyKey: "same-key" });
  const p2 = runner.submit({ payload: { n: 2 } });
  const p3 = runner.submit({ payload: { n: 3 } });
  const stopP = runner.stop(); // default drain: finish 1, 2, 3
  const [j1, j1dup, j2, j3] = await Promise.all([p1, p1dup, p2, p3, stopP]);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(j1.jobId, j1dup.jobId);
  assert.equal(j1.result, 10);
  assert.equal(j2.result, 20);
  assert.equal(j3.result, 30);
  assert.equal(runner.isBusy(), false);
  assert.equal(queue.listJobs("botDrain").length, 3, "idempotent submit created only one row");

  // Runner is reusable after stop()
  const after = await runner.submit({ payload: { n: 4 } });
  assert.equal(after.status, "completed");
  assert.equal(after.result, 40);

  // stop({ drain: false }): finish current job, leave queued jobs for later
  let release;
  let startedResolve;
  const startedP = new Promise((r) => {
    startedResolve = r;
  });
  const runner2 = createActorRunner({
    queue,
    botKey: "botNoDrain",
    handler: async (payload) => {
      if (payload.n === 1) {
        startedResolve();
        await new Promise((r) => {
          release = r;
        });
      }
      return payload.n;
    },
  });
  const a = runner2.submit({ payload: { n: 1 } });
  const b = runner2.submit({ payload: { n: 2 } });
  await startedP;
  const stopP2 = runner2.stop({ drain: false });
  release();
  const [ja, jb] = await Promise.all([a, b, stopP2]);
  assert.equal(ja.status, "completed");
  assert.equal(jb.status, "queued", "queued job untouched by drain:false stop");
  assert.equal(queue.getJob(jb.jobId).status, "queued");
});

// ===========================================================================
// 5. Edge cases & adversarial inputs
// ===========================================================================

test("edge: oversized single frame gets its own block; CJK multi-byte payloads respect byte_size and round-trip intact", () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, maxBlockBytes: 256, now: clock.now });
  try {
    mgr.createStream({ streamId: "e", botKey: "b" });
    const cjk = "汉".repeat(40); // 120 UTF-8 bytes per string (~120 chars)
    mgr.appendEvent("e", { type: "cjk", data: { text: cjk, tail: "a,b,\"quoted\",\\slash\n\nline2 🚀" } });
    mgr.appendEvent("e", { type: "cjk", data: { text: cjk } });
    const huge = "Z".repeat(1000); // single frame > maxBlockBytes
    const fBig = mgr.appendEvent("e", { type: "huge", data: { huge, note: "single oversized frame" } });
    mgr.appendEvent("e", { type: "after", data: { ok: true } });

    assert.equal(fBig.seq, 3);
    const blocks = store.db
      .prepare("SELECT * FROM bot_stream_blocks WHERE stream_id='e' ORDER BY block_no ASC")
      .all();
    for (const b of blocks) {
      assert.equal(Buffer.byteLength(b.body, "utf8"), b.byte_size, "byte_size counts UTF-8 bytes, not chars");
      if (b.seq_from === 3) assert.equal(b.seq_from, b.seq_to, "oversized frame occupies its own block");
      else assert.ok(b.byte_size <= 256, `non-oversized block ${b.block_no} within limit (${b.byte_size})`);
    }
    assert.ok(blocks.length >= 3);

    const page = mgr.readEventsAfter("e", 0, { limit: 100 });
    assert.deepEqual(page.events.map((x) => x.seq), [1, 2, 3, 4]);
    assert.equal(page.events[0].data.text, cjk);
    assert.equal(page.events[0].data.tail, "a,b,\"quoted\",\\slash\n\nline2 🚀");
    assert.equal(page.events[2].data.huge.length, 1000);
    assert.deepEqual(page.events[3].data, { ok: true });

    // Paginate one-by-one across block boundaries
    const singles = [];
    let cur = 0;
    while (true) {
      const p = mgr.readEventsAfter("e", cur, { limit: 1 });
      singles.push(...p.events);
      cur = p.nextAfterSeq;
      if (!p.hasMore) break;
    }
    assert.deepEqual(singles.map((x) => x.seq), [1, 2, 3, 4]);
    assert.equal(singles[0].data.text, cjk);
  } finally {
    store.close();
  }
});

test("edge: closeStream while a subscriber is mid-replay still delivers up-to-date, terminal frame, then close exactly once", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    for (let i = 1; i <= 450; i++) mgr.appendEvent("s", { type: "msg", data: { i } });
    const frames = [];
    let closeCount = 0;
    let closed = null;
    const sub = mgr.subscribeStream("s", {
      afterSeq: 0,
      onFrame: (f) => frames.push(f),
      onClose: (c) => {
        closeCount++;
        closed = c;
      },
    });
    // Close right after subscribe: replay has yielded after page 1.
    mgr.closeStream("s", { state: "completed" });
    await sub.ready;
    const data = dataFrames(frames);
    assertContiguous(data, 1, 451, "replay + buffered terminal frame");
    assert.equal(frames.at(-2).type, "up-to-date");
    assert.equal(frames.at(-2).seq, 450);
    assert.equal(frames.at(-1).type, "done");
    assert.equal(frames.at(-1).seq, 451);
    assert.equal(closeCount, 1);
    assert.equal(closed.type, "done");
    assert.equal(closed.state, "completed");
    assert.equal(mgr.subscriberCount("s"), 0);
  } finally {
    store.close();
  }
});

test("edge: subscriber callback exceptions do not break broadcasting to other subscribers or producer", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now });
  try {
    mgr.createStream({ streamId: "s", botKey: "b" });
    const bad = mgr.subscribeStream("s", {
      onFrame: () => {
        throw new Error("consumer exploded");
      },
      onClose: () => {
        throw new Error("close exploded");
      },
    });
    const goodFrames = [];
    const good = mgr.subscribeStream("s", { onFrame: (f) => goodFrames.push(f) });
    await Promise.all([bad.ready, good.ready]);
    mgr.appendEvent("s", { n: 1 });
    mgr.appendEvent("s", { n: 2 });
    mgr.closeStream("s", { state: "completed" });
    assertContiguous(dataFrames(goodFrames), 1, 3, "good subscriber unaffected");
    assert.equal(good.closed, true);
    assert.equal(mgr.getStream("s").lastSeq, 3);
  } finally {
    store.close();
  }
});

test("edge: queue.createActorRunner / store-bound runner / per-job onSteer / invalid args", async () => {
  const { store, queue } = setupQueue({ leaseMs: 60_000 });
  try {
    assert.throws(() => createActorRunner({ queue, botKey: "x", handler: null }), (e) => e.code === "INVALID_HANDLER");
    assert.throws(() => createActorRunner({ botKey: "x", handler: () => {} }), (e) => e.code === "INVALID_QUEUE");
    assert.throws(() => queue.claimNext(""), (e) => e.code === "INVALID_BOT_KEY");

    // queue.createActorRunner attaches to the same queue/store
    const r1 = queue.createActorRunner({ botKey: "botEdge", handler: async (p) => ({ v: p.v * 2 }) });
    const j1 = await r1.submit({ payload: { v: 21 } });
    assert.equal(j1.status, "completed");
    assert.deepEqual(j1.result, { v: 42 });
    await r1.stop();

    // store-bound top-level runner uses the same SQLite authority
    const r2 = createActorRunner({ store, botKey: "botEdge", handler: async (p) => ({ v: p.v + 1 }) });
    const j2 = await r2.submit({ payload: { v: 1 } });
    assert.equal(j2.status, "completed");
    assert.deepEqual(j2.result, { v: 2 });
    assert.equal(queue.getJob(j2.jobId).status, "completed");
    await r2.stop();

    // per-job onSteer override receives steer while runner-level onSteer also fires
    const seenRunner = [];
    const seenJob = [];
    let release;
    let startedResolve;
    const startedP = new Promise((r) => {
      startedResolve = r;
    });
    const r3 = createActorRunner({
      queue,
      botKey: "botEdge2",
      onSteer: (p) => seenRunner.push(p),
      handler: async (payload, ctx) => {
        startedResolve();
        await new Promise((r) => {
          release = r;
          ctx.signal.addEventListener("abort", () => r());
        });
        return "done";
      },
    });
    const p = r3.submit({ payload: { a: 1 }, onSteer: (s) => seenJob.push(s) });
    await startedP;
    const sres = queue.enqueue({ botKey: "botEdge2", mode: "steer", payload: { hint: "hi" } });
    assert.equal(sres.delivered, true);
    assert.deepEqual(seenRunner, [{ hint: "hi" }]);
    assert.deepEqual(seenJob, [{ hint: "hi" }]);
    release();
    const j3 = await p;
    assert.equal(j3.status, "completed");
    assert.equal(j3.result, "done");
    await r3.stop();
  } finally {
    store.close();
  }
});

// ===========================================================================
// Wave 2 / Slice M2 — v3 SSE connection cap (503) & slow-client backpressure
// ===========================================================================

function fakeSseRes({ writableLength = 0 } = {}) {
  const listeners = {};
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writableLength,
    status: 0,
    headers: {},
    body: "",
    destroyCalls: 0,
    setHeader(k, v) {
      res.headers[String(k).toLowerCase()] = v;
    },
    writeHead(status, headers = {}) {
      res.status = status;
      for (const [k, v] of Object.entries(headers || {})) res.headers[String(k).toLowerCase()] = v;
      res.headersSent = true;
    },
    flushHeaders() {},
    write(chunk) {
      res.body += String(chunk ?? "");
      return true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) res.body += String(chunk);
      res.writableEnded = true;
    },
    destroy() {
      res.destroyCalls += 1;
      res.destroyed = true;
      for (const fn of listeners.close || []) fn();
    },
    on(event, fn) {
      (listeners[event] ||= []).push(fn);
    },
    emitClose() {
      for (const fn of listeners.close || []) fn();
    },
  };
  return res;
}

function fakeSseReq(url = "/") {
  const listeners = {};
  return {
    url,
    headers: {},
    on(event, fn) {
      (listeners[event] ||= []).push(fn);
    },
  };
}

test("attachSseResponse enforces maxSseConnections (503 beyond) and releases slots on close", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({ store, now: clock.now, maxSseConnections: 2 });
  try {
    mgr.createStream({ streamId: "s-cap", botKey: "bot-cap" });
    const r1 = fakeSseRes();
    const r2 = fakeSseRes();
    const s1 = mgr.attachSseResponse(fakeSseReq("/?sid=s-cap"), r1, "s-cap", { heartbeatMs: 0 });
    const s2 = mgr.attachSseResponse(fakeSseReq("/?sid=s-cap"), r2, "s-cap", { heartbeatMs: 0 });
    assert.ok(s1 && s2);
    assert.equal(r1.status, 200);
    assert.equal(mgr.sseConnectionCount(), 2);
    await new Promise((r) => setImmediate(r));

    // Third concurrent connection is rejected with 503 JSON, never subscribed.
    const r3 = fakeSseRes();
    const s3 = mgr.attachSseResponse(fakeSseReq("/?sid=s-cap"), r3, "s-cap", { heartbeatMs: 0 });
    assert.equal(s3, null);
    assert.equal(r3.status, 503);
    assert.equal(JSON.parse(r3.body).error, "sse_capacity_exceeded");
    assert.equal(mgr.sseConnectionCount(), 2);

    // Closing one connection frees its slot.
    r1.emitClose();
    assert.equal(mgr.sseConnectionCount(), 1);
    const r4 = fakeSseRes();
    const s4 = mgr.attachSseResponse(fakeSseReq("/?sid=s-cap"), r4, "s-cap", { heartbeatMs: 0 });
    assert.ok(s4);
    assert.equal(r4.status, 200);
    assert.equal(mgr.sseConnectionCount(), 2);
    r2.emitClose();
    r4.emitClose();
    assert.equal(mgr.sseConnectionCount(), 0);
  } finally {
    store.close();
  }
});

test("attachSseResponse destroys slow clients whose buffered bytes exceed the backpressure limit and unsubscribes them", async () => {
  const store = openV3Database(":memory:");
  const clock = makeClock();
  const mgr = createChunkedStreamManager({
    store,
    now: clock.now,
    maxSseBufferedBytes: 2048,
    heartbeatMs: 0,
  });
  try {
    mgr.createStream({ streamId: "s-slow", botKey: "bot-slow" });
    // Client starts healthy (attach replays up-to-date), then its socket stops draining.
    const slow = fakeSseRes();
    const sub = mgr.attachSseResponse(fakeSseReq("/?sid=s-slow"), slow, "s-slow", { heartbeatMs: 0 });
    assert.ok(sub);
    await sub.ready;
    assert.equal(mgr.subscriberCount("s-slow"), 1);
    slow.writableLength = 1024 * 1024 + 1; // buffered bytes now exceed the 2KB test limit
    // Normal client alongside it must keep receiving frames.
    const healthy = fakeSseRes();
    const subHealthy = mgr.attachSseResponse(fakeSseReq("/?sid=s-slow"), healthy, "s-slow", { heartbeatMs: 0 });
    await subHealthy.ready;

    mgr.appendEvent("s-slow", { type: "token", data: { t: "boom" } });
    assert.equal(slow.destroyed, true, "slow client must be destroyed");
    assert.equal(slow.destroyCalls, 1);
    assert.equal(mgr.subscriberCount("s-slow"), 1, "slow subscriber was removed; only healthy client remains");
    assert.equal(mgr.sseConnectionCount(), 1, "slow connection slot released");
    assert.ok(healthy.body.includes("boom"), "healthy client still receives the frame");

    mgr.appendEvent("s-slow", { type: "token", data: { t: "after" } });
    assert.ok(!slow.body.includes("after"), "no further frames are written to the destroyed client");
    assert.ok(healthy.body.includes("after"));
    healthy.emitClose();
    assert.equal(mgr.sseConnectionCount(), 0);

    // A client that is already over the buffer limit during the attach replay is
    // dropped immediately and never lingers in the subscriber registry.
    const verySlow = fakeSseRes({ writableLength: 1024 * 1024 + 1 });
    const dropped = mgr.attachSseResponse(fakeSseReq("/?sid=s-slow"), verySlow, "s-slow", { heartbeatMs: 0 });
    assert.equal(dropped, null);
    assert.equal(verySlow.destroyed, true);
    assert.equal(mgr.subscriberCount("s-slow"), 0);
    assert.equal(mgr.sseConnectionCount(), 0);
  } finally {
    store.close();
  }
});

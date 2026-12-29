import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import { openV3Database } from "./db.mjs";
import {
  canonicalJson,
  estimateTokens,
  isDisallowedModel,
  looksLikeCredential,
  scrubSecrets,
} from "./contracts.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const os = NodeOS;
const path = NodePath;
const fs = NodeFS;

test("openV3Database creates all core v3 tables and supports nested BEGIN IMMEDIATE transactions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w9v3-db-"));
  const dbPath = path.join(tmpDir, "w9bots-v3.sqlite3");
  const store = openV3Database(dbPath);
  try {
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name);
    for (const expected of [
      "auth_devices",
      "bot_streams",
      "bot_stream_blocks",
      "bot_jobs",
      "v3_bots",
      "wakeup_requests",
      "bot_runs",
      "cost_events",
      "approvals",
      "run_checkpoints",
      "group_rooms",
      "group_room_messages",
      "v3_tasks",
      "v3_task_dependencies",
      "memory_facts",
      "memory_proposals",
      "a2a_tasks",
      "peer_links",
      "channel_instances",
    ]) {
      assert.ok(tables.includes(expected), `missing table ${expected}`);
    }

    // Verify rollback on error
    assert.throws(() => {
      store.withWriteTx((db) => {
        db.prepare(
          "INSERT INTO v3_bots (bot_id, name, created_at_ms, updated_at_ms) VALUES ('b1', 'Bot 1', 1, 1)",
        ).run();
        throw new Error("boom");
      });
    }, /boom/);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS c FROM v3_bots").get().c, 0);

    // Verify nested savepoint commit + partial rollback
    store.withWriteTx((db) => {
      db.prepare(
        "INSERT INTO v3_bots (bot_id, name, created_at_ms, updated_at_ms) VALUES ('b1', 'Bot 1', 1, 1)",
      ).run();
      assert.throws(() => {
        store.withWriteTx((inner) => {
          inner
            .prepare(
              "INSERT INTO v3_bots (bot_id, name, created_at_ms, updated_at_ms) VALUES ('b2', 'Bot 2', 2, 2)",
            )
            .run();
          throw new Error("inner fail");
        });
      }, /inner fail/);
    });
    const bots = store.db.prepare("SELECT bot_id FROM v3_bots").all();
    assert.deepEqual(
      bots.map((r) => r.bot_id),
      ["b1"],
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("contracts helpers enforce disallowed model policy, canonical JSON, CJK tokens, and secret redaction", () => {
  assert.equal(isDisallowedModel("claude-fable-5-2"), true);
  assert.equal(isDisallowedModel("Fable 5.2"), true);
  assert.equal(isDisallowedModel("gpt-6.3-astra"), false);

  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  assert.ok(estimateTokens("你好世界") >= 6);
  assert.ok(estimateTokens("hello world!") <= 4);

  const fakeSk = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0"].join("-");
  assert.equal(looksLikeCredential(fakeSk), true);
  assert.equal(looksLikeCredential("hello world"), false);
  assert.equal(scrubSecrets(`key=${fakeSk}`).includes("sk-proj-"), false);
});

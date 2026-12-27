/* oxlint-disable t3code/no-polling-loop-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- standalone node:test suite outside Effect/Vitest TestClock */
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { createSharedDataStore, SAFE_IDENTIFIER_RE } from "./sharedData.mjs";

const test = NodeTest.default;
const assert = NodeAssert.default;
const { mkdtemp, rename, rm, readFile, writeFile, readdir } = NodeFSP;
const { tmpdir } = NodeOS;
const path = NodePath;

async function makeStore(t, options = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createSharedDataStore({ dataDir: dir, ...options });
  return { store, dir };
}

async function seedItems(store, rows, columns = ["sku", "category", "qty", "note"]) {
  const created = await store.createTable({
    botKey: "Tibo",
    table: "items",
    columns,
    description: "Shared inventory",
  });
  assert.equal(created.ok, true);
  for (const row of rows) {
    await store.upsertRow({ botKey: "Tibo", table: "items", row, keyColumn: "sku" });
  }
}

test("exports a strict safe identifier regex", () => {
  assert.ok(SAFE_IDENTIFIER_RE instanceof RegExp);
  assert.equal(SAFE_IDENTIFIER_RE.test("ledger"), true);
  assert.equal(SAFE_IDENTIFIER_RE.test("A_b9"), true);
  assert.equal(SAFE_IDENTIFIER_RE.test("_hidden"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("_"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("1table"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test(""), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("bad-name"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("bad name"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("name; DROP TABLE users"), false);
  assert.equal(SAFE_IDENTIFIER_RE.test("a".repeat(64)), true);
  assert.equal(SAFE_IDENTIFIER_RE.test("a".repeat(65)), false);
});

test("table lifecycle: create, list, idempotent create, alter, drop", async (t) => {
  const { store, dir } = await makeStore(t, { maxTables: 3, maxColumnsPerTable: 4 });

  const created = await store.createTable({
    botKey: "Tibo",
    table: "ledger",
    columns: ["item", "qty", "note"],
    description: "Team ledger",
  });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.table.name, "ledger");
  assert.equal(created.table.ownerBotKey, "Tibo");
  assert.equal(created.table.description, "Team ledger");
  assert.deepEqual(created.table.columns, ["item", "qty", "note"]);
  assert.equal(created.table.rowCount, 0);
  assert.equal(typeof created.table.createdAt, "string");
  assert.equal(typeof created.table.updatedAt, "string");

  const listed = await store.listTables();
  assert.equal(listed.tables.length, 1);
  assert.deepEqual(listed.tables[0], created.table);

  // Same owner + subset of existing columns is idempotent.
  const again = await store.createTable({
    botKey: "Tibo",
    table: "ledger",
    columns: ["item", "qty"],
    description: "Ignored on idempotent create",
  });
  assert.equal(again.ok, true);
  assert.equal(again.created, false);
  assert.deepEqual(again.table.columns, ["item", "qty", "note"]);

  // Same owner requesting a new column must use alterTable.
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "ledger", columns: ["item", "status"] }),
    /alterTable/i,
  );

  // Different owner cannot reuse the table name.
  await assert.rejects(
    store.createTable({ botKey: "Poteto", table: "ledger", columns: ["item"] }),
    /Table "ledger" already exists and is owned by another bot/,
  );

  // Invalid table identifiers.
  for (const badName of [
    "_ledger",
    "led ger",
    "ledger-1",
    "1ledger",
    "",
    "a;drop",
    "x".repeat(65),
  ]) {
    await assert.rejects(
      store.createTable({ botKey: "Tibo", table: badName, columns: ["item"] }),
      /identifier|table name/i,
      `expected ${JSON.stringify(badName)} to be rejected`,
    );
  }

  // Invalid column lists.
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "other", columns: [] }),
    /column/i,
  );
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "other", columns: ["a", "a"] }),
    /duplicate|unique/i,
  );
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "other", columns: ["_id"] }),
    /identifier|column/i,
  );
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "other", columns: ["ok", "bad-name"] }),
    /identifier|column/i,
  );
  await assert.rejects(
    store.createTable({ botKey: "", table: "other", columns: ["a"] }),
    /botKey/i,
  );

  // Alter by owner.
  const altered = await store.alterTable({
    botKey: "Tibo",
    table: "ledger",
    addColumns: ["status"],
    description: "Updated ledger",
  });
  assert.equal(altered.ok, true);
  assert.deepEqual(altered.table.columns, ["item", "qty", "note", "status"]);
  assert.equal(altered.table.description, "Updated ledger");

  // Column cap.
  await assert.rejects(
    store.alterTable({ botKey: "Tibo", table: "ledger", addColumns: ["extra"] }),
    /max|limit|column/i,
  );
  await assert.rejects(
    store.alterTable({ botKey: "Tibo", table: "ledger", addColumns: ["status"] }),
    /exist|duplicate/i,
  );
  await assert.rejects(
    store.alterTable({ botKey: "Tibo", table: "ledger", addColumns: ["_bad"] }),
    /identifier|column/i,
  );

  // Table cap.
  await store.createTable({ botKey: "Tibo", table: "t2", columns: ["a"] });
  await store.createTable({ botKey: "Tibo", table: "t3", columns: ["a"] });
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "t4", columns: ["a"] }),
    /max|limit|tables/i,
  );

  // Only the owner can alter or drop.
  await assert.rejects(
    store.alterTable({ botKey: "Poteto", table: "ledger", addColumns: [] }),
    /owner|permission/i,
  );
  await assert.rejects(store.dropTable({ botKey: "Poteto", table: "ledger" }), /owner|permission/i);

  const dropped = await store.dropTable({ botKey: "Tibo", table: "ledger" });
  assert.deepEqual(dropped, { ok: true, dropped: "ledger" });

  // By default (allowAdminForce: false), force: true does NOT let a non-owner drop another bot's table.
  await assert.rejects(
    store.dropTable({ botKey: "Poteto", table: "t2", force: true }),
    /owner|permission/i,
  );

  // Only an explicit allowAdminForce: true store permits admin-forced drops.
  const adminStore = createSharedDataStore({ dataDir: dir, allowAdminForce: true });
  const forced = await adminStore.dropTable({ botKey: "Poteto", table: "t2", force: true });
  assert.deepEqual(forced, { ok: true, dropped: "t2" });

  const remaining = await adminStore.listTables();
  assert.deepEqual(
    remaining.tables.map((tbl) => tbl.name),
    ["t3"],
  );

  await assert.rejects(
    store.alterTable({ botKey: "Tibo", table: "missing", addColumns: ["a"] }),
    /not found|does not exist|missing/i,
  );
  await assert.rejects(
    store.dropTable({ botKey: "Tibo", table: "missing" }),
    /not found|does not exist|missing/i,
  );
});

test("creator-only governance while other bots can collaborate on rows", async (t) => {
  const { store } = await makeStore(t);
  await store.createTable({
    botKey: "Tibo",
    table: "orders",
    columns: ["orderId", "item", "qty", "note"],
  });

  // Non-owner cannot change schema or drop the table.
  await assert.rejects(
    store.alterTable({ botKey: "Poteto", table: "orders", addColumns: ["status"] }),
    /owner|permission/i,
  );
  await assert.rejects(store.dropTable({ botKey: "Poteto", table: "orders" }), /owner|permission/i);

  // Other bots can upsert and query.
  const inserted = await store.upsertRow({
    botKey: "Poteto",
    table: "orders",
    row: { orderId: "A-1", item: "widget", qty: 2, note: "from Poteto" },
    keyColumn: "orderId",
  });
  assert.equal(inserted.action, "inserted");
  assert.equal(inserted.row._updatedBy, "Poteto");
  const firstId = inserted.row._id;

  const updated = await store.upsertRow({
    botKey: "Musk",
    table: "orders",
    row: { orderId: "A-1", qty: 5 },
    keyColumn: "orderId",
  });
  assert.equal(updated.action, "updated");
  assert.equal(updated.row._id, firstId);
  assert.equal(updated.row.item, "widget");
  assert.equal(updated.row.qty, 5);
  assert.equal(updated.row._updatedBy, "Musk");

  await store.upsertRow({
    botKey: "Kitty",
    table: "orders",
    row: { orderId: "A-2", item: "gadget", qty: 1 },
    keyColumn: "orderId",
  });

  const queried = await store.queryTable({ table: "orders", where: { orderId: "A-1" } });
  assert.equal(queried.total, 1);
  assert.equal(queried.rows[0].qty, 5);
  assert.equal(queried.ownerBotKey, "Tibo");

  // Any bot can delete filtered rows.
  const deleted = await store.deleteRows({
    botKey: "LinXiao",
    table: "orders",
    where: { orderId: "A-2" },
  });
  assert.deepEqual(deleted, { ok: true, deletedCount: 1, remainingCount: 1 });

  // Empty where requires deleteAll + ownership.
  await assert.rejects(
    store.deleteRows({ botKey: "Poteto", table: "orders", where: {} }),
    /deleteAll|empty|where/i,
  );
  await assert.rejects(
    store.deleteRows({ botKey: "Poteto", table: "orders" }),
    /deleteAll|empty|where/i,
  );
  await assert.rejects(
    store.deleteRows({ botKey: "Poteto", table: "orders", where: {}, deleteAll: true }),
    /owner|permission/i,
  );
  const stillThere = await store.queryTable({ table: "orders" });
  assert.equal(stillThere.total, 1);

  // Non-empty where still works even if deleteAll is accidentally true.
  const filtered = await store.deleteRows({
    botKey: "Poteto",
    table: "orders",
    where: { orderId: "A-1" },
  });
  assert.deepEqual(filtered, { ok: true, deletedCount: 1, remainingCount: 0 });

  // Owner can wipe the table with deleteAll.
  await store.upsertRow({ botKey: "Tibo", table: "orders", row: { orderId: "A-3", qty: 1 } });
  await store.upsertRow({ botKey: "Tibo", table: "orders", row: { orderId: "A-4", qty: 2 } });
  const wiped = await store.deleteRows({
    botKey: "Tibo",
    table: "orders",
    where: {},
    deleteAll: true,
  });
  assert.deepEqual(wiped, { ok: true, deletedCount: 2, remainingCount: 0 });
});

test("upsertRow validates schema, merges by keyColumn, and enforces limits", async (t) => {
  const { store } = await makeStore(t, {
    maxRowBytes: 160,
    maxRowsPerTable: 2,
  });
  await store.createTable({
    botKey: "Tibo",
    table: "items",
    columns: ["sku", "name", "qty"],
  });

  await assert.rejects(
    store.upsertRow({ botKey: "Tibo", table: "items", row: ["not", "object"] }),
    /plain object|object/i,
  );
  await assert.rejects(
    store.upsertRow({ botKey: "Tibo", table: "items", row: null }),
    /plain object|object/i,
  );
  await assert.rejects(
    store.upsertRow({ botKey: "Tibo", table: "missing", row: { sku: "x" } }),
    /not found|does not exist|missing/i,
  );

  // Unknown columns list both the bad column and allowed columns.
  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "items",
      row: { sku: "A", nope: 1, other: 2 },
    }),
    (err) => {
      assert.match(err.message, /nope/);
      assert.match(err.message, /other/);
      assert.match(err.message, /sku/);
      assert.match(err.message, /name/);
      assert.match(err.message, /qty/);
      return true;
    },
  );

  // keyColumn must be declared and present on the row.
  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "items",
      row: { sku: "A" },
      keyColumn: "notAColumn",
    }),
    /keyColumn|column/i,
  );
  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "items",
      row: { name: "No sku" },
      keyColumn: "sku",
    }),
    /keyColumn|sku/i,
  );
  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "items",
      row: { sku: null, name: "Null sku" },
      keyColumn: "sku",
    }),
    /keyColumn|sku/i,
  );

  const first = await store.upsertRow({
    botKey: "Tibo",
    table: "items",
    row: { sku: "A", name: "Alpha", qty: 1 },
    keyColumn: "sku",
  });
  assert.equal(first.action, "inserted");
  assert.match(first.row._id, /^row_[0-9a-f]+$/);
  assert.equal(first.rowCount, 1);
  assert.equal(first.row.sku, "A");

  const second = await store.upsertRow({
    botKey: "Poteto",
    table: "items",
    row: { sku: "A", qty: 9 },
    keyColumn: "sku",
  });
  assert.equal(second.action, "updated");
  assert.equal(second.row._id, first.row._id);
  assert.equal(second.row.sku, "A");
  assert.equal(second.row.name, "Alpha");
  assert.equal(second.row.qty, 9);
  assert.equal(second.rowCount, 1);

  // Rows without keyColumn always insert.
  const plain = await store.upsertRow({
    botKey: "Musk",
    table: "items",
    row: { sku: "B", name: "Beta" },
  });
  assert.equal(plain.action, "inserted");
  assert.match(plain.row._id, /^row_[0-9a-f]+$/);
  assert.equal(plain.rowCount, 2);

  // Row count cap applies to inserts but not updates.
  await assert.rejects(
    store.upsertRow({ botKey: "Musk", table: "items", row: { sku: "C" } }),
    /max|limit|rows/i,
  );
  const updateAtCap = await store.upsertRow({
    botKey: "Musk",
    table: "items",
    row: { sku: "A", qty: 10 },
    keyColumn: "sku",
  });
  assert.equal(updateAtCap.action, "updated");
  assert.equal(updateAtCap.rowCount, 2);

  // Row byte cap.
  await assert.rejects(
    store.upsertRow({
      botKey: "Musk",
      table: "items",
      row: { sku: "A", name: "x".repeat(400) },
      keyColumn: "sku",
    }),
    /bytes|size|large/i,
  );

  // Non-JSON values are rejected.
  await assert.rejects(
    store.upsertRow({ botKey: "Musk", table: "items", row: { qty: Number.NaN } }),
    /finite|number|json/i,
  );
});

test("secret redaction is applied recursively on write, query, disk, and filters", async (t) => {
  const secretPattern = /sk-[A-Za-z0-9]+/g;
  let active = true;
  const redact = (s) => (active ? s.replace(secretPattern, "[REDACTED]") : s);
  const { store, dir } = await makeStore(t, { redact });

  const created = await store.createTable({
    botKey: "Tibo",
    table: "notes",
    columns: ["title", "body", "meta", "count"],
    description: "Notes sk-table999",
  });
  assert.equal(created.table.description, "Notes [REDACTED]");

  await store.upsertRow({
    botKey: "Tibo",
    table: "notes",
    row: {
      title: "Use sk-abc123 carefully",
      body: "plain text",
      meta: {
        headers: { authorization: "Bearer sk-xyz789" },
        keys: ["sk-list111", "safe"],
      },
      count: 3,
    },
  });

  const listed = await store.listTables();
  assert.equal(listed.tables[0].description, "Notes [REDACTED]");

  const queried = await store.queryTable({ table: "notes" });
  assert.equal(queried.total, 1);
  const row = queried.rows[0];
  assert.equal(row.title, "Use [REDACTED] carefully");
  assert.equal(row.body, "plain text");
  assert.equal(row.meta.headers.authorization, "Bearer [REDACTED]");
  assert.deepEqual(row.meta.keys, ["[REDACTED]", "safe"]);
  assert.equal(row.count, 3);
  assert.ok(!JSON.stringify(queried).includes("sk-"));

  const onDisk = await readFile(path.join(dir, "shared-data.json"), "utf8");
  assert.ok(!onDisk.includes("sk-"));
  assert.ok(onDisk.includes("[REDACTED]"));

  // Filters compare exactly against stored (already redacted) values.
  const filtered = await store.queryTable({
    table: "notes",
    where: { title: "Use [REDACTED] carefully" },
  });
  assert.equal(filtered.total, 1);

  // Query-time redaction also protects previously stored plaintext.
  active = false;
  await store.upsertRow({
    botKey: "Tibo",
    table: "notes",
    row: { title: "late sk-late999", body: "unredacted write" },
  });
  active = true;
  const late = await store.queryTable({ table: "notes", where: { body: "unredacted write" } });
  assert.equal(late.total, 1);
  assert.equal(late.rows[0].title, "late [REDACTED]");
  assert.ok(!JSON.stringify(late).includes("sk-late999"));
});

test("queryTable filters, sorts deterministically, pages, and enforces bounds", async (t) => {
  const { store } = await makeStore(t, { maxQueryRows: 4, maxQueryBytes: 100_000 });
  await seedItems(store, [
    { sku: "A", category: "fruit", qty: 5, note: "apple" },
    { sku: "B", category: "fruit", qty: 2, note: "banana" },
    { sku: "C", category: "veg", qty: 9, note: "carrot" },
    { sku: "D", category: "fruit", qty: 2, note: "date" },
    { sku: "E", category: "veg", qty: 1, note: "endive" },
    { sku: "F", category: "fruit", qty: 7, note: "fig" },
  ]);

  // Default ordering is _updatedAt desc; latest write wins ties.
  const defaultQuery = await store.queryTable({ table: "items" });
  assert.equal(defaultQuery.ok, true);
  assert.equal(defaultQuery.table, "items");
  assert.equal(defaultQuery.ownerBotKey, "Tibo");
  assert.deepEqual(defaultQuery.columns, ["sku", "category", "qty", "note"]);
  assert.equal(defaultQuery.total, 6);
  assert.equal(defaultQuery.offset, 0);
  assert.equal(defaultQuery.rows.length, 4); // clamped by maxQueryRows
  assert.equal(defaultQuery.truncated, true);
  assert.equal(defaultQuery.rows[0].sku, "F");

  // Filter + numeric sort ascending.
  const fruitAsc = await store.queryTable({
    table: "items",
    where: { category: "fruit" },
    orderBy: "qty",
    orderDir: "asc",
    limit: 10,
  });
  assert.equal(fruitAsc.total, 4);
  assert.deepEqual(fruitAsc.rows.map((r) => r.sku).slice(0, 3), ["B", "D", "A"]);
  assert.equal(fruitAsc.rows.length, 4);
  assert.equal(fruitAsc.truncated, false);

  // Same sort descending; ties are broken deterministically.
  const fruitDesc = await store.queryTable({
    table: "items",
    where: { category: "fruit" },
    orderBy: "qty",
    orderDir: "desc",
    limit: 10,
  });
  assert.deepEqual(
    fruitDesc.rows.map((r) => r.qty),
    [7, 5, 2, 2],
  );
  assert.deepEqual(
    fruitDesc.rows.slice(0, 2).map((r) => r.sku),
    ["F", "A"],
  );
  const fruitDescAgain = await store.queryTable({
    table: "items",
    where: { category: "fruit" },
    orderBy: "qty",
    orderDir: "desc",
    limit: 10,
  });
  assert.deepEqual(
    fruitDescAgain.rows.map((r) => r.sku),
    fruitDesc.rows.map((r) => r.sku),
  );

  // Offset + limit paging.
  const page = await store.queryTable({
    table: "items",
    where: { category: "fruit" },
    orderBy: "qty",
    orderDir: "asc",
    limit: 2,
    offset: 1,
  });
  assert.equal(page.total, 4);
  assert.equal(page.offset, 1);
  assert.deepEqual(
    page.rows.map((r) => r.qty),
    [2, 5],
  );
  assert.equal(page.truncated, true);

  // Asking for everything remaining is not truncated.
  const tail = await store.queryTable({
    table: "items",
    where: { category: "fruit" },
    orderBy: "qty",
    orderDir: "asc",
    limit: 2,
    offset: 2,
  });
  assert.equal(tail.rows.length, 2);
  assert.equal(tail.truncated, false);

  // Offset past the end.
  const pastEnd = await store.queryTable({ table: "items", offset: 100 });
  assert.deepEqual(pastEnd.rows, []);
  assert.equal(pastEnd.total, 6);
  assert.equal(pastEnd.truncated, false);

  // Metadata filters and ordering by system columns are allowed.
  const one = await store.queryTable({ table: "items", where: { sku: "C" } });
  assert.equal(one.total, 1);
  const byId = await store.queryTable({ table: "items", where: { _id: one.rows[0]._id } });
  assert.equal(byId.total, 1);
  const byBot = await store.queryTable({
    table: "items",
    where: { _updatedBy: "Tibo" },
    orderBy: "_id",
    orderDir: "asc",
  });
  assert.equal(byBot.total, 6);
  assert.equal(byBot.rows.length, 4);

  // Invalid query fields are rejected clearly.
  await assert.rejects(
    store.queryTable({ table: "items", where: { nope: 1 } }),
    /nope|allowed|column/i,
  );
  await assert.rejects(
    store.queryTable({ table: "items", orderBy: "nope" }),
    /nope|orderBy|allowed/i,
  );
  await assert.rejects(
    store.queryTable({ table: "items", orderBy: "_id", orderDir: "sideways" }),
    /orderDir|asc|desc/i,
  );
  await assert.rejects(store.queryTable({ table: "missing" }), /not found|does not exist|missing/i);
});

test("queryTable caps serialized row bytes and reports truncation", async (t) => {
  const { store } = await makeStore(t, { maxQueryBytes: 320 });
  await store.createTable({
    botKey: "Tibo",
    table: "blobs",
    columns: ["name", "payload"],
  });
  for (let i = 0; i < 8; i += 1) {
    await store.upsertRow({
      botKey: "Tibo",
      table: "blobs",
      row: { name: `row-${i}`, payload: "p".repeat(80) },
    });
  }

  const result = await store.queryTable({
    table: "blobs",
    orderBy: "name",
    orderDir: "asc",
    limit: 8,
  });
  assert.equal(result.total, 8);
  assert.ok(result.rows.length > 0);
  assert.ok(result.rows.length < 8);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result.rows), "utf8") <= 320);
  assert.equal(result.rows[0].name, "row-0");
});

test("persists atomically and survives re-instantiation", async (t) => {
  const { store, dir } = await makeStore(t);

  await store.createTable({
    botKey: "Tibo",
    table: "ledger",
    columns: ["id", "amount", "memo"],
    description: "Cash ledger",
  });
  await store.upsertRow({
    botKey: "Tibo",
    table: "ledger",
    row: { id: "1", amount: 100, memo: "opening" },
    keyColumn: "id",
  });
  await store.upsertRow({
    botKey: "Poteto",
    table: "ledger",
    row: { id: "2", amount: 50, memo: "coffee" },
    keyColumn: "id",
  });
  await store.alterTable({ botKey: "Tibo", table: "ledger", addColumns: ["status"] });
  await store.upsertRow({
    botKey: "Poteto",
    table: "ledger",
    row: { id: "2", amount: 45 },
    keyColumn: "id",
  });

  const files = await readdir(dir);
  assert.deepEqual(files, ["shared-data.json"]);
  const raw = await readFile(path.join(dir, "shared-data.json"), "utf8");
  assert.doesNotThrow(() => JSON.parse(raw));

  // Fresh instance reads the persisted state lazily.
  const reopened = createSharedDataStore({ dataDir: dir });
  const tables = await reopened.listTables();
  assert.equal(tables.tables.length, 1);
  assert.equal(tables.tables[0].name, "ledger");
  assert.equal(tables.tables[0].ownerBotKey, "Tibo");
  assert.equal(tables.tables[0].description, "Cash ledger");
  assert.deepEqual(tables.tables[0].columns, ["id", "amount", "memo", "status"]);
  assert.equal(tables.tables[0].rowCount, 2);

  const rows = await reopened.queryTable({ table: "ledger", orderBy: "id", orderDir: "asc" });
  assert.equal(rows.total, 2);
  assert.equal(rows.rows[0].memo, "opening");
  assert.equal(rows.rows[1].amount, 45);
  assert.equal(rows.rows[1]._updatedBy, "Poteto");

  // Governance survives a restart.
  await assert.rejects(
    reopened.alterTable({ botKey: "Poteto", table: "ledger", addColumns: ["x"] }),
    /owner|permission/i,
  );

  // Additional writes from the reopened instance persist for the next one.
  await reopened.upsertRow({
    botKey: "Musk",
    table: "ledger",
    row: { id: "3", amount: 7, memo: "tip" },
    keyColumn: "id",
  });
  const reopenedAgain = createSharedDataStore({ dataDir: dir });
  const after = await reopenedAgain.queryTable({ table: "ledger" });
  assert.equal(after.total, 3);
});

test("serializes concurrent multi-bot operations without lost updates", async (t) => {
  const { store, dir } = await makeStore(t, { maxQueryRows: 100 });
  await store.createTable({
    botKey: "Tibo",
    table: "shared",
    columns: ["id", "owner", "value"],
  });

  const bots = ["Tibo", "Poteto", "Musk", "Kitty", "LinXiao"];
  const writes = [];
  for (let i = 0; i < 30; i += 1) {
    writes.push(
      store.upsertRow({
        botKey: bots[i % bots.length],
        table: "shared",
        row: { id: `row-${i}`, owner: bots[i % bots.length], value: i },
        keyColumn: "id",
      }),
    );
  }
  const results = await Promise.all(writes);
  assert.equal(results.length, 30);
  assert.ok(results.every((r) => r.action === "inserted" && r.rowCount <= 30));

  const all = await store.queryTable({
    table: "shared",
    orderBy: "id",
    orderDir: "asc",
    limit: 100,
  });
  assert.equal(all.total, 30);
  assert.equal(all.rows.length, 30);
  assert.deepEqual(
    all.rows.map((r) => r.value).sort((a, b) => a - b),
    Array.from({ length: 30 }, (_, i) => i),
  );

  // Concurrent upserts for the same key must collapse into one row.
  const sameKey = await Promise.all(
    [10, 20, 30, 40, 50].map((value) =>
      store.upsertRow({
        botKey: "Kitty",
        table: "shared",
        row: { id: "hot", owner: "Kitty", value },
        keyColumn: "id",
      }),
    ),
  );
  assert.equal(sameKey.filter((r) => r.action === "inserted").length, 1);
  assert.equal(sameKey.filter((r) => r.action === "updated").length, 4);
  const hot = await store.queryTable({ table: "shared", where: { id: "hot" } });
  assert.equal(hot.total, 1);
  assert.equal(hot.rows[0].value, 50);

  // Concurrent filtered deletes do not race into negative counts.
  const deletes = await Promise.all(
    Array.from({ length: 5 }, () =>
      store.deleteRows({ botKey: "Musk", table: "shared", where: { id: "hot" } }),
    ),
  );
  const totalDeleted = deletes.reduce((sum, r) => sum + r.deletedCount, 0);
  assert.equal(totalDeleted, 1);

  const reopened = createSharedDataStore({ dataDir: dir });
  const after = await reopened.queryTable({ table: "shared", limit: 100 });
  assert.equal(after.total, 30);
  assert.equal((await reopened.listTables()).tables[0].rowCount, 30);
});

test("missing files are tolerated and unreadable or corrupt files are preserved", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Missing directory/file is an empty store without eager writes.
  const emptyStore = createSharedDataStore({ dataDir: path.join(dir, "not-created-yet") });
  const empty = await emptyStore.listTables();
  assert.deepEqual(empty, { tables: [] });
  assert.deepEqual(await readdir(dir), []);

  // Corrupt JSON throws and is left untouched.
  const corruptDir = path.join(dir, "corrupt");
  await (await import("node:fs/promises")).mkdir(corruptDir);
  const corruptPath = path.join(corruptDir, "shared-data.json");
  await writeFile(corruptPath, "{ not valid json", "utf8");
  const corruptStore = createSharedDataStore({ dataDir: corruptDir });
  await assert.rejects(corruptStore.listTables(), /parse|json|corrupt|read/i);
  await assert.rejects(
    corruptStore.createTable({ botKey: "Tibo", table: "x", columns: ["a"] }),
    /parse|json|corrupt|read/i,
  );
  assert.equal(await readFile(corruptPath, "utf8"), "{ not valid json");

  // dataDir pointing at a regular file fails cleanly without altering it.
  const filePath = path.join(dir, "plain-file");
  await writeFile(filePath, "sentinel", "utf8");
  const badStore = createSharedDataStore({ dataDir: filePath });
  await assert.rejects(badStore.listTables(), /read|directory|file|store/i);
  await assert.rejects(
    badStore.createTable({ botKey: "Tibo", table: "x", columns: ["a"] }),
    /read|directory|file|store/i,
  );
  assert.equal(await readFile(filePath, "utf8"), "sentinel");
});

test("supports allowed identifiers that overlap Object prototype properties", async (t) => {
  const { store, dir } = await makeStore(t);

  await store.createTable({
    botKey: "Tibo",
    table: "constructor",
    columns: ["toString", "constructor", "valueOf"],
  });

  const inserted = await store.upsertRow({
    botKey: "Tibo",
    table: "constructor",
    row: { toString: "alpha", valueOf: 7 },
    keyColumn: "toString",
  });
  assert.equal(inserted.action, "inserted");
  assert.equal(inserted.row.toString, "alpha");
  assert.equal(Object.hasOwn(inserted.row, "constructor"), false);

  const sorted = await store.queryTable({
    table: "constructor",
    orderBy: "constructor",
    orderDir: "asc",
  });
  assert.equal(sorted.total, 1);
  assert.equal(sorted.rows[0].valueOf, 7);

  // deleteRows accepts _id and rejects undeclared/system fields it does not support.
  const deleted = await store.deleteRows({
    botKey: "Poteto",
    table: "constructor",
    where: { _id: inserted.row._id },
  });
  assert.deepEqual(deleted, { ok: true, deletedCount: 1, remainingCount: 0 });
  await assert.rejects(
    store.deleteRows({
      botKey: "Poteto",
      table: "constructor",
      where: { _updatedBy: "Tibo" },
    }),
    /unknown|allowed/i,
  );

  // The awkward but valid table name survives a reload.
  const reopened = createSharedDataStore({ dataDir: dir });
  const listed = await reopened.listTables();
  assert.equal(listed.tables.length, 1);
  assert.equal(listed.tables[0].name, "constructor");
});

test("failed persistence rolls back in-memory mutations", async (t) => {
  const { store, dir } = await makeStore(t);
  await store.createTable({
    botKey: "Tibo",
    table: "ledger",
    columns: ["id", "value"],
  });
  await store.upsertRow({
    botKey: "Tibo",
    table: "ledger",
    row: { id: "a", value: 1 },
    keyColumn: "id",
  });
  await store.upsertRow({
    botKey: "Tibo",
    table: "ledger",
    row: { id: "b", value: 2 },
    keyColumn: "id",
  });

  // Replacing the directory with a file forces every persist attempt to fail.
  // Keep the original directory aside so we can restore it afterwards and
  // verify the in-memory mutations were rolled back.
  const backupDir = `${dir}.backup`;
  await rename(dir, backupDir);
  t.after(() => rm(backupDir, { recursive: true, force: true }));
  await writeFile(dir, "blocker", "utf8");
  const persistError = /persist|directory|file/i;

  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "ledger",
      row: { id: "c", value: 3 },
      keyColumn: "id",
    }),
    persistError,
  );
  await assert.rejects(
    store.upsertRow({
      botKey: "Tibo",
      table: "ledger",
      row: { id: "a", value: 99 },
      keyColumn: "id",
    }),
    persistError,
  );
  await assert.rejects(
    store.deleteRows({ botKey: "Tibo", table: "ledger", where: { id: "a" } }),
    persistError,
  );
  await assert.rejects(
    store.createTable({ botKey: "Tibo", table: "extra", columns: ["x"] }),
    persistError,
  );
  await assert.rejects(
    store.alterTable({ botKey: "Tibo", table: "ledger", addColumns: ["extra"] }),
    persistError,
  );
  await assert.rejects(store.dropTable({ botKey: "Tibo", table: "ledger" }), persistError);

  // [B07-003] While the store directory is a regular file, reads must surface
  // the failure instead of silently serving the stale in-memory snapshot.
  await assert.rejects(store.listTables(), /read|directory|file|store/i);
  await assert.rejects(
    store.queryTable({ table: "ledger", orderBy: "id", orderDir: "asc" }),
    /read|directory|file|store/i,
  );
  assert.equal(await readFile(dir, "utf8"), "blocker");

  // Restore the original directory: the on-disk snapshot is untouched and the
  // rolled-back in-memory snapshot still matches it (no c=3, no a=99, no extra).
  await rm(dir, { force: true });
  await rename(backupDir, dir);
  const listed = await store.listTables();
  assert.deepEqual(
    listed.tables.map((tbl) => tbl.name),
    ["ledger"],
  );
  assert.deepEqual(listed.tables[0].columns, ["id", "value"]);
  assert.equal(listed.tables[0].rowCount, 2);

  const queried = await store.queryTable({
    table: "ledger",
    orderBy: "id",
    orderDir: "asc",
  });
  assert.deepEqual(
    queried.rows.map((row) => [row.id, row.value]),
    [
      ["a", 1],
      ["b", 2],
    ],
  );
});

test("validates constructor options", async () => {
  assert.throws(() => createSharedDataStore(), /dataDir|options/i);
  assert.throws(() => createSharedDataStore({}), /dataDir/i);
  assert.throws(() => createSharedDataStore({ dataDir: "" }), /dataDir/i);
  assert.throws(
    () => createSharedDataStore({ dataDir: "/tmp/x", redact: "not-a-function" }),
    /redact/i,
  );
  assert.throws(() => createSharedDataStore({ dataDir: "/tmp/x", maxTables: 0 }), /maxTables/i);
  assert.throws(
    () => createSharedDataStore({ dataDir: "/tmp/x", maxQueryRows: -1 }),
    /maxQueryRows/i,
  );
});

test("rejects disk snapshots that exceed configured table, column, row, or row-byte limits", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-limits-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "shared-data.json");
  const payload = {
    version: 1,
    tables: {
      items: {
        name: "items",
        ownerBotKey: "Tibo",
        columns: ["a", "b"],
        rows: [{ _id: "1", a: "xxxxxxxxxxxxxxxx", _updatedBy: "Tibo", _updatedAt: "now" }],
      },
    },
  };
  await writeFile(file, JSON.stringify(payload), "utf8");
  const store = createSharedDataStore({ dataDir: dir, maxColumnsPerTable: 1, maxRowBytes: 4 });
  await assert.rejects(store.listTables(), /maxColumnsPerTable|maxRowBytes|corrupt/i);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), payload);
});

test("two shared-data instances merge concurrent writes without lost rows", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-cross-process-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = createSharedDataStore({ dataDir: dir });
  const second = createSharedDataStore({ dataDir: dir });
  await first.createTable({ botKey: "Tibo", table: "events", columns: ["id"] });
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      (index % 2 ? first : second).upsertRow({
        botKey: "Tibo",
        table: "events",
        row: { id: String(index) },
        keyColumn: "id",
      }),
    ),
  );
  const reopened = createSharedDataStore({ dataDir: dir });
  assert.equal((await reopened.queryTable({ table: "events", limit: 100 })).total, 20);
});

test("shared data lock: a fresh foreign lock blocks until timeout and is never deleted", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-lock-fresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "shared-data.json.lock");
  const foreign = JSON.stringify({ pid: 4242, nonce: "f0f0f0f0f0f0f0f0", acquiredAt: Date.now() });
  await writeFile(lockPath, foreign, "utf8");

  const store = createSharedDataStore({
    dataDir: dir,
    lockStaleMs: 5000,
    lockTimeoutMs: 120,
    lockPollMinMs: 10,
    lockPollMaxMs: 15,
  });
  const started = Date.now();
  await assert.rejects(store.listTables(), /Timed out acquiring shared data lock/);
  assert.ok(Date.now() - started < 3000, "timeout override must keep the test fast");
  assert.equal(await readFile(lockPath, "utf8"), foreign, "fresh foreign lock must be preserved");
});

test("shared data lock: stale lock (foreign nonce) is reclaimed and released cleanly", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-lock-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "shared-data.json.lock");
  // New JSON lock format with an old acquiredAt.
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: "deadbeefdeadbeef", acquiredAt: Date.now() - 5000 }),
    "utf8",
  );
  const store = createSharedDataStore({
    dataDir: dir,
    lockStaleMs: 60,
    lockTimeoutMs: 2000,
    lockPollMinMs: 10,
    lockPollMaxMs: 15,
  });
  const created = await store.createTable({ botKey: "Tibo", table: "events", columns: ["id"] });
  assert.equal(created.created, true);
  assert.equal(created.table.name, "events");
  // The store wrote its own nonce lock, then removed only its own lock on release.
  await assert.rejects(readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
  // No tombstones or reclaim guards left behind.
  assert.deepEqual((await readdir(dir)).sort(), ["shared-data.json"]);
});

test("shared data lock: legacy timestamp-only lockfiles are reclaimed once stale", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-lock-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "shared-data.json.lock");
  await writeFile(lockPath, JSON.stringify({ pid: 12345, timestamp: Date.now() - 60_000 }), "utf8");
  const store = createSharedDataStore({
    dataDir: dir,
    lockStaleMs: 50,
    lockTimeoutMs: 1000,
    lockPollMinMs: 10,
    lockPollMaxMs: 15,
  });
  assert.deepEqual(await store.listTables(), { tables: [] });
  await assert.rejects(readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
});

test("shared data lock: the store writes pid/nonce/acquiredAt and never deletes a foreign lock on release", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-lock-format-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "shared-data.json.lock");
  const storeFile = path.join(dir, "shared-data.json");
  // Seed a large snapshot so the store's critical section lasts long enough to observe.
  const rows = Array.from({ length: 500 }, (_, i) => ({
    _id: `row_${i}`,
    id: `id-${i}`,
    payload: "x".repeat(4000),
    _updatedBy: "Tibo",
    _updatedAt: "2026-12-24T00:00:00.000Z",
  }));
  const seed = {
    version: 1,
    tables: {
      events: {
        name: "events",
        ownerBotKey: "Tibo",
        description: "",
        columns: ["id", "payload"],
        rows,
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-24T00:00:00.000Z",
      },
    },
  };
  await writeFile(storeFile, JSON.stringify(seed), "utf8");
  const staleNonce = "aaaaaaaaaaaaaaaa";
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 1, nonce: staleNonce, acquiredAt: Date.now() - 10_000 }),
    "utf8",
  );
  const store = createSharedDataStore({
    dataDir: dir,
    lockStaleMs: 5000,
    lockTimeoutMs: 4000,
    lockPollMinMs: 2,
    lockPollMaxMs: 6,
  });
  const write = store.upsertRow({
    botKey: "Tibo",
    table: "events",
    row: { id: "new", payload: "y" },
    keyColumn: "id",
  });
  let observed = null;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(await readFile(lockPath, "utf8"));
      if (parsed && parsed.nonce && parsed.nonce !== staleNonce) {
        observed = parsed;
        break;
      }
    } catch {
      // Lock released between reads; keep polling while the write is in flight.
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(observed, "store should have written its own lock record");
  assert.equal(observed.pid, process.pid);
  assert.match(observed.nonce, /^[0-9a-f]{16}$/);
  assert.equal(typeof observed.acquiredAt, "number");
  assert.ok(observed.acquiredAt >= Date.now() - 10_000);

  // Simulate a takeover while the store is still working: overwrite with a foreign nonce.
  const foreign = JSON.stringify({ pid: 4242, nonce: "cccccccccccccccc", acquiredAt: Date.now() });
  await writeFile(lockPath, foreign, "utf8").catch(() => {});
  const result = await write;
  assert.equal(result.ok, true);
  // The store's release must not delete the foreign lock.
  assert.equal(await readFile(lockPath, "utf8"), foreign);
  await (await import("node:fs/promises")).unlink(lockPath);
  assert.deepEqual((await readdir(dir)).sort(), ["shared-data.json"]);
});

test("shared data lock: concurrent stores over a stale lock stay mutually exclusive", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "w9-shared-data-lock-race-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "shared-data.json.lock");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 1, nonce: "bbbbbbbbbbbbbbbb", acquiredAt: Date.now() - 10_000 }),
    "utf8",
  );
  const stores = Array.from({ length: 4 }, () =>
    createSharedDataStore({
      dataDir: dir,
      lockStaleMs: 5000,
      lockTimeoutMs: 4000,
      lockPollMinMs: 2,
      lockPollMaxMs: 6,
    }),
  );
  await stores[0].createTable({ botKey: "Tibo", table: "events", columns: ["id"] });
  await Promise.all(
    Array.from({ length: 16 }, (_, index) =>
      stores[index % stores.length].upsertRow({
        botKey: "Tibo",
        table: "events",
        row: { id: String(index) },
        keyColumn: "id",
      }),
    ),
  );
  const reopened = createSharedDataStore({ dataDir: dir });
  assert.equal((await reopened.queryTable({ table: "events", limit: 100 })).total, 16);
  await assert.rejects(readFile(lockPath, "utf8"), (error) => error.code === "ENOENT");
});

test("W2 read-only listTables/queryTable reuse the (mtimeMs, size) snapshot without locking while file is unchanged", async (t) => {
  const { store, dir } = await makeStore(t);
  await seedItems(store, [
    { sku: "A1", category: "tools", qty: 3, note: "first" },
    { sku: "B2", category: "parts", qty: 7, note: "second" },
  ]);

  // Prime the snapshot.
  const firstList = await store.listTables();
  assert.equal(firstList.tables.length, 1);
  const firstQuery = await store.queryTable({
    table: "items",
    where: { category: "tools" },
    limit: 10,
  });
  assert.equal(firstQuery.rows.length, 1);

  // Make the directory read-only: acquiring a new file lock would now fail,
  // so a successful read proves the unchanged snapshot is served lock-free.
  const { chmod, readFile } = await import("node:fs/promises");
  await chmod(dir, 0o555);
  try {
    const cachedList = await store.listTables();
    assert.equal(cachedList.tables[0].rowCount, 2);
    const cachedQuery = await store.queryTable({
      table: "items",
      orderBy: "sku",
      orderDir: "asc",
      limit: 10,
    });
    assert.deepEqual(
      cachedQuery.rows.map((r) => r.sku),
      ["A1", "B2"],
    );
  } finally {
    await chmod(dir, 0o755);
  }

  // An external writer changes the file: the next read detects the new
  // (mtimeMs, size) signature under lock and reloads the fresh snapshot.
  const other = createSharedDataStore({ dataDir: dir });
  await other.createTable({
    botKey: "Tibo",
    table: "extra",
    columns: ["k"],
    description: "external",
  });
  await other.upsertRow({ botKey: "Tibo", table: "extra", row: { k: "v1" }, keyColumn: "k" });

  const refreshed = await store.listTables();
  assert.deepEqual(
    refreshed.tables.map((x) => x.name),
    ["extra", "items"],
  );
  const refreshedQuery = await store.queryTable({ table: "extra", limit: 10 });
  assert.equal(refreshedQuery.rows.length, 1);
  assert.equal(refreshedQuery.rows[0].k, "v1");

  // Verify the file on disk matches the reloaded snapshot.
  const parsed = JSON.parse(await readFile(path.join(dir, "shared-data.json"), "utf8"));
  assert.ok(parsed.tables.extra);
});

test("B07-003 withReadSnapshot waits for an in-flight write instead of reading uncommitted in-memory rows", async (t) => {
  const { store, dir } = await makeStore(t);
  await seedItems(store, [{ sku: "A1", category: "tools", qty: 3, note: "first" }]);

  const fsp = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const originalWriteFile = fsp.writeFile;
  let releaseWrite;
  let writeEnteredResolve;
  const writeEntered = new Promise((resolve) => {
    writeEnteredResolve = resolve;
  });
  const writeGate = new Promise((resolve) => {
    releaseWrite = resolve;
  });
  const tempPrefix = path.join(dir, "shared-data.json");
  let intercepted = 0;
  fsp.writeFile = async (target, ...rest) => {
    const name = String(target);
    if (name.startsWith(tempPrefix) && name.endsWith(".tmp")) {
      intercepted += 1;
      writeEnteredResolve();
      await writeGate;
      throw Object.assign(new Error("injected write failure"), { code: "EIO" });
    }
    return originalWriteFile(target, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fsp.writeFile = originalWriteFile;
    syncBuiltinESMExports();
  });

  let writeSettled = false;
  const writePromise = store
    .upsertRow({
      botKey: "Tibo",
      table: "items",
      row: { sku: "B2", category: "parts", qty: 9, note: "uncommitted" },
      keyColumn: "sku",
    })
    .catch((error) => {
      writeSettled = true;
      return error;
    });

  // The write has already mutated the in-memory tables and is blocked inside
  // writeFile(), i.e. BEFORE the atomic rename commits it to disk.
  await writeEntered;
  assert.equal(intercepted, 1);
  assert.equal(writeSettled, false);

  // A concurrent read must not fast-path through the (still dirty) in-memory state.
  const readPromise = store.queryTable({ table: "items", limit: 10 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(writeSettled, false, "read must wait for the in-flight write to settle");

  // Let the write fail: upsertRow rolls the in-memory row back.
  releaseWrite();
  const writeError = await writePromise;
  assert.match(String(writeError?.message ?? ""), /persist|injected write failure/i);

  const snapshot = await readPromise;
  assert.equal(writeSettled, true, "read resolved only after the write committed or rolled back");
  assert.equal(snapshot.total, 1, "rolled-back row must never be visible to readers");
  assert.deepEqual(
    snapshot.rows.map((row) => row.sku),
    ["A1"],
  );
  assert.equal(
    snapshot.rows.some((row) => row.sku === "B2"),
    false,
  );

  // Fresh reads and disk agree after the rollback.
  const after = await store.queryTable({ table: "items", limit: 10 });
  assert.deepEqual(
    after.rows.map((row) => row.sku),
    ["A1"],
  );
  const onDisk = JSON.parse(await readFile(path.join(dir, "shared-data.json"), "utf8"));
  assert.equal(onDisk.tables.items.rows.length, 1);
});

test("B07-003 reads surface an error when the store directory is replaced by a regular file or becomes unreadable", async (t) => {
  const { chmod, rename } = await import("node:fs/promises");
  const { store, dir } = await makeStore(t);
  await seedItems(store, [{ sku: "A1", category: "tools", qty: 3, note: "first" }]);
  assert.equal((await store.queryTable({ table: "items", limit: 10 })).total, 1);

  // 1) Unreadable directory: EACCES must be reported, not masked with stale rows.
  await chmod(dir, 0o000);
  try {
    await assert.rejects(store.listTables(), /Failed to read shared data store|EACCES|permission/i);
    await assert.rejects(
      store.queryTable({ table: "items", limit: 10 }),
      /Failed to read shared data store|EACCES|permission/i,
    );
  } finally {
    await chmod(dir, 0o755);
  }
  assert.equal(
    (await store.queryTable({ table: "items", limit: 10 })).total,
    1,
    "recovers once readable again",
  );

  // 2) The directory is swapped for a regular file: reads must fail (ENOTDIR / not a directory)
  //    instead of silently serving the previously loaded in-memory snapshot.
  const movedDir = `${dir}.moved`;
  await rename(dir, movedDir);
  t.after(() => rm(movedDir, { recursive: true, force: true }));
  await writeFile(dir, "not-a-directory", "utf8");
  t.after(() => rm(dir, { recursive: true, force: true }));

  await assert.rejects(store.listTables(), /shared data|directory|not a directory|ENOTDIR/i);
  await assert.rejects(
    store.queryTable({ table: "items", limit: 10 }),
    /shared data|directory|not a directory|ENOTDIR/i,
  );
  await assert.rejects(
    store.upsertRow({ botKey: "Tibo", table: "items", row: { sku: "B2" }, keyColumn: "sku" }),
    /directory|not a directory|ENOTDIR/i,
  );
  assert.equal(
    await readFile(dir, "utf8"),
    "not-a-directory",
    "the blocking file must stay untouched",
  );
});

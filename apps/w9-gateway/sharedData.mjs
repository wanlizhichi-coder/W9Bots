import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  acquireNonceFileLock,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
} from "./backgroundRuntime.mjs";

const { randomBytes } = NodeCrypto;
const path = NodePath;

/**
 * User-facing table and column identifiers. Must start with an ASCII letter,
 * contain only letters/digits/underscore, and be at most 64 characters.
 * Leading underscores are rejected so system metadata stays reserved.
 */
export const SAFE_IDENTIFIER_RE = Object.freeze(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);

const SYSTEM_FIELDS = Object.freeze(["_id", "_updatedBy", "_updatedAt"]);
const SYSTEM_FIELD_SET = new Set(SYSTEM_FIELDS);
const ROW_SEQ = Symbol("w9.sharedData.rowSeq");
const STORE_FILE = "shared-data.json";
const STORE_VERSION = 1;
const IDENTITY = (value) => value;

const DEFAULT_LIMITS = Object.freeze({
  maxTables: 64,
  maxColumnsPerTable: 32,
  maxRowsPerTable: 2000,
  maxRowBytes: 8192,
  maxQueryRows: 100,
  maxQueryBytes: 24576,
});

function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function ownValue(object, key) {
  return hasOwn(object, key) ? object[key] : undefined;
}

function nowIso() {
  return new Date().toISOString();
}

function assertIdentifier(value, kind) {
  if (typeof value !== "string" || !SAFE_IDENTIFIER_RE.test(value)) {
    throw new Error(
      `Invalid ${kind} ${JSON.stringify(String(value))}: ${kind} identifier must start with a letter and contain only letters, digits, or underscores (1-64 chars)`,
    );
  }
  return value;
}

function assertBotKey(botKey) {
  if (typeof botKey !== "string" || botKey.trim().length === 0) {
    throw new TypeError("botKey must be a non-empty string");
  }
  return botKey;
}

function validateColumnList(columns, label = "columns") {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error(`${label} must be a non-empty array of column identifiers`);
  }
  const seen = new Set();
  for (const column of columns) {
    assertIdentifier(column, "column");
    if (seen.has(column)) {
      throw new Error(
        `Duplicate column name "${column}" in ${label}; column identifiers must be unique`,
      );
    }
    seen.add(column);
  }
  return [...columns];
}

function readLimit(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/** Optional positive-millisecond lock tuning override; invalid values fall back to defaults. */
function readLockMsOption(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Validate and clone a JSON-compatible value, applying the configured
 * redaction function to every string (including nested strings).
 */
function sanitizeValue(value, redact, valuePath, seen) {
  if (typeof value === "string") {
    const redacted = redact(value);
    if (typeof redacted !== "string") {
      throw new TypeError(`redact() must return a string (at ${valuePath})`);
    }
    return redacted;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Invalid number at ${valuePath}: must be a finite JSON number`);
    }
    return value;
  }
  if (typeof value === "boolean" || value === null) {
    return value;
  }
  if (value === undefined) {
    throw new TypeError(`Unsupported undefined value at ${valuePath}; use null instead`);
  }
  if (typeof value !== "object") {
    throw new TypeError(
      `Unsupported ${typeof value} value at ${valuePath}: only JSON values are allowed`,
    );
  }
  if (seen.has(value)) {
    throw new TypeError(`Circular reference detected at ${valuePath}`);
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    throw new TypeError(
      `Unsupported object value at ${valuePath}: only plain objects and arrays are allowed`,
    );
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, index) =>
        sanitizeValue(item, redact, `${valuePath}[${index}]`, seen),
      );
    }
    const entries = [];
    for (const [key, nested] of Object.entries(value)) {
      entries.push([key, sanitizeValue(nested, redact, `${valuePath}.${key}`, seen)]);
    }
    // Object.fromEntries defines own data properties, so keys such as
    // "__proto__" or "constructor" cannot alter object prototypes.
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

/**
 * Deep-clone an already-sanitized JSON value without re-running redaction.
 */
function cloneJsonValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneJsonValue(item));
  const entries = [];
  for (const [key, nested] of Object.entries(value)) {
    entries.push([key, cloneJsonValue(nested)]);
  }
  return Object.fromEntries(entries);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) return false;
  if (aIsArray) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function valueRank(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === "boolean") return 1;
  if (typeof value === "number") return 2;
  if (typeof value === "string") return 3;
  return 4;
}

function compareValues(a, b) {
  const rankA = valueRank(a);
  const rankB = valueRank(b);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  switch (rankA) {
    case 0:
      return 0;
    case 1:
      return a === b ? 0 : a ? 1 : -1;
    case 2:
      return a < b ? -1 : a > b ? 1 : 0;
    case 3:
      return a < b ? -1 : a > b ? 1 : 0;
    default: {
      const left = JSON.stringify(a) ?? "";
      const right = JSON.stringify(b) ?? "";
      return left < right ? -1 : left > right ? 1 : 0;
    }
  }
}

function getRowSeq(row) {
  const seq = row[ROW_SEQ];
  return typeof seq === "number" ? seq : 0;
}

function stampRowSeq(row, seq) {
  Object.defineProperty(row, ROW_SEQ, {
    value: seq,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return row;
}

function generateRowId() {
  return `row_${randomBytes(8).toString("hex")}`;
}

function buildStoredRow({ id, data, columns, botKey, updatedAt, seq }) {
  const entries = [["_id", id]];
  for (const column of columns) {
    if (hasOwn(data, column)) entries.push([column, data[column]]);
  }
  entries.push(["_updatedBy", botKey], ["_updatedAt", updatedAt]);
  return stampRowSeq(Object.fromEntries(entries), seq);
}

function summarizeTable(tableObj, redact) {
  return {
    name: tableObj.name,
    ownerBotKey: tableObj.ownerBotKey,
    description: sanitizeValue(tableObj.description, redact, "table.description", new Set()),
    columns: [...tableObj.columns],
    rowCount: tableObj.rows.length,
    createdAt: tableObj.createdAt,
    updatedAt: tableObj.updatedAt,
  };
}

function permissionError(tableName, ownerBotKey, botKey) {
  return new Error(
    `Permission denied: bot ${JSON.stringify(String(botKey))} is not the owner of table "${tableName}" (owner: "${ownerBotKey}")`,
  );
}

export function createSharedDataStore(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("options must be an object");
  }
  const { dataDir, redact = IDENTITY, allowAdminForce = false } = options;
  if (typeof dataDir !== "string" || dataDir.trim().length === 0) {
    throw new TypeError("dataDir must be a non-empty directory path");
  }
  if (typeof redact !== "function") {
    throw new TypeError("redact must be a function");
  }
  if (typeof allowAdminForce !== "boolean") {
    throw new TypeError("allowAdminForce must be a boolean");
  }

  const limits = Object.freeze({
    maxTables: readLimit(options.maxTables, DEFAULT_LIMITS.maxTables, "maxTables"),
    maxColumnsPerTable: readLimit(
      options.maxColumnsPerTable,
      DEFAULT_LIMITS.maxColumnsPerTable,
      "maxColumnsPerTable",
    ),
    maxRowsPerTable: readLimit(
      options.maxRowsPerTable,
      DEFAULT_LIMITS.maxRowsPerTable,
      "maxRowsPerTable",
    ),
    maxRowBytes: readLimit(options.maxRowBytes, DEFAULT_LIMITS.maxRowBytes, "maxRowBytes"),
    maxQueryRows: readLimit(options.maxQueryRows, DEFAULT_LIMITS.maxQueryRows, "maxQueryRows"),
    maxQueryBytes: readLimit(options.maxQueryBytes, DEFAULT_LIMITS.maxQueryBytes, "maxQueryBytes"),
  });

  const resolvedDir = path.resolve(dataDir);
  const filePath = path.join(resolvedDir, STORE_FILE);
  const lockPath = path.join(resolvedDir, `${STORE_FILE}.lock`);
  const lockOptions = {
    staleMs: readLockMsOption(options.lockStaleMs, DEFAULT_LOCK_STALE_MS),
    timeoutMs: readLockMsOption(options.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
    pollMinMs: readLockMsOption(options.lockPollMinMs, undefined),
    pollMaxMs: readLockMsOption(options.lockPollMaxMs, undefined),
  };

  // Map<tableName, tableObj>; tableObj.rows hold immutable row records.
  let tables = new Map();
  let loaded = false;
  // Signature `(mtimeMs, size)` of the on-disk snapshot currently mirrored in
  // `tables`. Read-only calls reuse it without taking the file lock or
  // re-parsing the whole JSON file while it is unchanged.
  let loadedSignature = null;

  async function readFileSignature() {
    try {
      const info = await NodeFSP.stat(filePath);
      return `${info.mtimeMs}:${info.size}`;
    } catch (error) {
      if (error?.code === "ENOENT") return "MISSING";
      throw error;
    }
  }

  let queue = Promise.resolve();
  // Number of queued/in-flight locked operations (writes mutate `tables` in memory
  // before `persistTables()` commits or rolls back, so readers must wait for them).
  let pendingLocks = 0;
  async function acquireFileLock() {
    try {
      await NodeFSP.mkdir(resolvedDir, { recursive: true });
    } catch (error) {
      throw new Error(
        `Failed to access shared data directory ${resolvedDir}: ${error?.message ?? String(error)}`,
        { cause: error },
      );
    }
    try {
      return await acquireNonceFileLock(lockPath, lockOptions);
    } catch (error) {
      if (error?.code === "ELOCKTIMEOUT") {
        throw new Error(`Timed out acquiring shared data lock at ${lockPath}`, { cause: error });
      }
      throw error;
    }
  }
  function withLock(task, createDir = true) {
    pendingLocks += 1;
    const run = queue.then(async () => {
      if (!createDir) {
        let dirInfo = null;
        try {
          dirInfo = await NodeFSP.stat(resolvedDir);
        } catch (error) {
          if (error?.code !== "ENOENT") {
            throw new Error(
              `Failed to read shared data store at ${filePath}: ${error?.message ?? String(error)}`,
              { cause: error },
            );
          }
        }
        if (!dirInfo || !dirInfo.isDirectory()) {
          if (dirInfo) {
            // [B07-003] The store directory was replaced by a non-directory (e.g. a
            // regular file): surface the failure instead of serving stale memory.
            throw new Error(
              `Failed to read shared data store at ${filePath}: ${resolvedDir} is not a directory`,
            );
          }
          // Missing directory/file is an empty store; never serve stale in-memory rows.
          if (loaded) {
            tables = new Map();
            loadedSignature = "MISSING";
          }
          return await task();
        }
      }
      const release = await acquireFileLock();
      try {
        if (loaded) {
          const signature = await readFileSignature();
          tables = await loadTablesFromDisk();
          loadedSignature = signature;
        }
        return await task();
      } finally {
        await release();
      }
    });
    const settled = run.then(
      () => {
        pendingLocks -= 1;
      },
      () => {
        pendingLocks -= 1;
      },
    );
    queue = settled.then(() => undefined);
    return run;
  }

  async function withReadSnapshot(task) {
    // [B07-003] Wait for every queued/in-flight write to commit or roll back before
    // consulting in-memory state; otherwise a concurrent write's uncommitted rows
    // (which may still roll back on persist failure) would leak into reads.
    while (pendingLocks > 0) {
      await queue;
    }
    if (loaded && loadedSignature !== null) {
      let signature;
      try {
        signature = await readFileSignature();
      } catch (error) {
        // Stat failures other than a missing file (e.g. ENOTDIR/EACCES) must be
        // surfaced, never silently masked by serving stale in-memory state.
        throw new Error(
          `Failed to read shared data store at ${filePath}: ${error?.message ?? String(error)}`,
          { cause: error },
        );
      }
      // Re-check after the async stat: a write may have started while it was in flight.
      if (pendingLocks === 0 && signature === loadedSignature) return await task();
    }
    return withLock(task, false);
  }

  function requireTable(name) {
    const tableObj = tables.get(name);
    if (!tableObj) {
      throw new Error(`Table "${name}" does not exist`);
    }
    return tableObj;
  }

  function corruptError(detail, cause) {
    const suffix = cause && cause.message ? ` (${cause.message})` : detail ? `: ${detail}` : "";
    return new Error(
      `Corrupt shared data store at ${filePath}${suffix}`,
      cause ? { cause } : undefined,
    );
  }

  async function loadTablesFromDisk() {
    let raw;
    try {
      raw = await NodeFSP.readFile(filePath, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return new Map();
      }
      throw new Error(
        `Failed to read shared data store at ${filePath}: ${error?.message ?? String(error)}`,
        { cause: error },
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw corruptError("invalid JSON", error);
    }

    if (!isPlainObject(parsed)) {
      throw corruptError("root value must be an object");
    }
    if (parsed.version !== undefined && parsed.version !== STORE_VERSION) {
      throw corruptError(`unsupported store version ${JSON.stringify(parsed.version)}`);
    }
    if (!isPlainObject(parsed.tables)) {
      throw corruptError("missing tables object");
    }

    const loadedTables = new Map();
    const tableEntries = Object.entries(parsed.tables);
    if (tableEntries.length > limits.maxTables)
      throw corruptError(`maxTables limit (${limits.maxTables}) exceeded: ${tableEntries.length}`);
    for (const [key, rawTable] of tableEntries) {
      try {
        if (!isPlainObject(rawTable)) {
          throw new Error("table entry must be an object");
        }
        const name = rawTable.name === undefined ? key : rawTable.name;
        assertIdentifier(name, "table");
        if (name !== key) {
          throw new Error("table key does not match table name");
        }
        if (loadedTables.has(name)) {
          throw new Error("duplicate table name");
        }
        if (typeof rawTable.ownerBotKey !== "string" || rawTable.ownerBotKey.trim().length === 0) {
          throw new Error("missing ownerBotKey");
        }
        const description = rawTable.description === undefined ? "" : rawTable.description;
        if (typeof description !== "string") {
          throw new Error("description must be a string");
        }
        const columns = validateColumnList(rawTable.columns);
        if (columns.length > limits.maxColumnsPerTable)
          throw new Error(`maxColumnsPerTable limit (${limits.maxColumnsPerTable}) exceeded`);
        if (!Array.isArray(rawTable.rows)) {
          throw new Error("rows must be an array");
        }

        if (rawTable.rows.length > limits.maxRowsPerTable)
          throw new Error(`maxRowsPerTable limit (${limits.maxRowsPerTable}) exceeded`);
        const columnSet = new Set(columns);
        let seq = 1;
        const rows = rawTable.rows.map((rawRow, index) => {
          if (!isPlainObject(rawRow)) {
            throw new Error(`row ${index} must be an object`);
          }
          const id = ownValue(rawRow, "_id");
          if (typeof id !== "string" || id.length === 0) {
            throw new Error(`row ${index} is missing _id`);
          }
          if (typeof ownValue(rawRow, "_updatedBy") !== "string") {
            throw new Error(`row ${index} is missing _updatedBy`);
          }
          if (typeof ownValue(rawRow, "_updatedAt") !== "string") {
            throw new Error(`row ${index} is missing _updatedAt`);
          }
          for (const field of Object.keys(rawRow)) {
            if (!columnSet.has(field) && !SYSTEM_FIELD_SET.has(field)) {
              throw new Error(`row ${index} contains unknown column "${field}"`);
            }
          }
          const cloned = sanitizeValue(rawRow, IDENTITY, `rows[${index}]`, new Set());
          const rowData = Object.fromEntries(
            Object.entries(cloned).filter(([field]) => columnSet.has(field)),
          );
          const rowBytes = Buffer.byteLength(JSON.stringify(rowData), "utf8");
          if (rowBytes > limits.maxRowBytes)
            throw new Error(
              `row ${index} exceeds maxRowBytes (${limits.maxRowBytes} bytes): ${rowBytes} bytes`,
            );
          return stampRowSeq(cloned, seq++);
        });

        const createdAt = typeof rawTable.createdAt === "string" ? rawTable.createdAt : nowIso();
        const updatedAt = typeof rawTable.updatedAt === "string" ? rawTable.updatedAt : createdAt;

        loadedTables.set(name, {
          name,
          ownerBotKey: rawTable.ownerBotKey,
          description,
          columns,
          rows,
          createdAt,
          updatedAt,
          nextSeq: seq,
        });
      } catch (error) {
        throw new Error(
          `Corrupt shared data store at ${filePath}: table ${JSON.stringify(key)}: ${error.message}`,
          { cause: error },
        );
      }
    }
    return loadedTables;
  }

  async function ensureLoaded() {
    if (loaded) return;
    const signature = await readFileSignature();
    const loadedTables = await loadTablesFromDisk();
    tables = loadedTables;
    loaded = true;
    loadedSignature = signature;
  }

  async function persistTables() {
    let tempPath = null;
    try {
      const tableEntries = [];
      for (const [name, tableObj] of tables) {
        tableEntries.push([
          name,
          {
            name: tableObj.name,
            ownerBotKey: tableObj.ownerBotKey,
            description: tableObj.description,
            columns: tableObj.columns,
            rows: tableObj.rows,
            createdAt: tableObj.createdAt,
            updatedAt: tableObj.updatedAt,
          },
        ]);
      }
      const payload = JSON.stringify(
        { version: STORE_VERSION, tables: Object.fromEntries(tableEntries) },
        null,
        2,
      );
      await NodeFSP.mkdir(resolvedDir, { recursive: true });
      tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
      await NodeFSP.writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
      await NodeFSP.rename(tempPath, filePath);
      tempPath = null;
      loaded = true;
      loadedSignature = await readFileSignature().catch(() => null);
    } catch (error) {
      if (tempPath) {
        try {
          await NodeFSP.unlink(tempPath);
        } catch {
          // Best-effort cleanup; the original store file is untouched.
        }
      }
      throw new Error(
        `Failed to persist shared data store at ${filePath}: ${error?.message ?? String(error)}`,
        { cause: error },
      );
    }
  }

  async function listTables() {
    return withReadSnapshot(async () => {
      await ensureLoaded();
      const summaries = Array.from(tables.values())
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((tableObj) => summarizeTable(tableObj, redact));
      return { tables: summaries };
    });
  }

  async function createTable({ botKey, table, columns, description = "" } = {}) {
    return withLock(async () => {
      await ensureLoaded();
      const owner = assertBotKey(botKey);
      const name = assertIdentifier(table, "table");
      const cols = validateColumnList(columns);
      if (typeof description !== "string") {
        throw new TypeError("description must be a string");
      }
      const storedDescription = sanitizeValue(description, redact, "description", new Set());
      if (cols.length > limits.maxColumnsPerTable) {
        throw new Error(
          `Cannot create table "${name}": ${cols.length} columns exceeds maxColumnsPerTable (${limits.maxColumnsPerTable})`,
        );
      }

      const existing = tables.get(name);
      if (existing) {
        if (existing.ownerBotKey !== owner) {
          throw new Error(`Table "${name}" already exists and is owned by another bot`);
        }
        const missing = cols.filter((column) => !existing.columns.includes(column));
        if (missing.length === 0) {
          return { ok: true, created: false, table: summarizeTable(existing, redact) };
        }
        throw new Error(
          `Table "${name}" already exists and is missing column(s): ${missing.join(", ")}. Use alterTable to add columns.`,
        );
      }

      if (tables.size >= limits.maxTables) {
        throw new Error(
          `Cannot create table "${name}": maxTables limit (${limits.maxTables}) reached`,
        );
      }

      const now = nowIso();
      const tableObj = {
        name,
        ownerBotKey: owner,
        description: storedDescription,
        columns: cols,
        rows: [],
        createdAt: now,
        updatedAt: now,
        nextSeq: 1,
      };

      tables.set(name, tableObj);
      try {
        await persistTables();
      } catch (error) {
        tables.delete(name);
        throw error;
      }
      return { ok: true, created: true, table: summarizeTable(tableObj, redact) };
    });
  }

  async function alterTable({ botKey, table, addColumns = [], description } = {}) {
    return withLock(async () => {
      await ensureLoaded();
      const name = assertIdentifier(table, "table");
      const tableObj = requireTable(name);
      const actor = assertBotKey(botKey);
      if (tableObj.ownerBotKey !== actor) {
        throw permissionError(name, tableObj.ownerBotKey, actor);
      }

      if (!Array.isArray(addColumns)) {
        throw new Error("addColumns must be an array of column identifiers");
      }
      const additions = [];
      const seen = new Set();
      for (const column of addColumns) {
        assertIdentifier(column, "column");
        if (seen.has(column)) {
          throw new Error(
            `Duplicate column name "${column}" in addColumns; column identifiers must be unique`,
          );
        }
        seen.add(column);
        if (tableObj.columns.includes(column)) {
          throw new Error(`Column "${column}" already exists in table "${name}"`);
        }
        additions.push(column);
      }

      if (description !== undefined && typeof description !== "string") {
        throw new TypeError("description must be a string");
      }
      const storedDescription =
        description === undefined
          ? undefined
          : sanitizeValue(description, redact, "description", new Set());

      if (tableObj.columns.length + additions.length > limits.maxColumnsPerTable) {
        throw new Error(
          `Cannot alter table "${name}": ${tableObj.columns.length + additions.length} columns exceeds maxColumnsPerTable (${limits.maxColumnsPerTable})`,
        );
      }

      if (additions.length === 0 && description === undefined) {
        return { ok: true, table: summarizeTable(tableObj, redact) };
      }

      const previousColumns = tableObj.columns;
      const previousDescription = tableObj.description;
      const previousUpdatedAt = tableObj.updatedAt;

      tableObj.columns =
        additions.length > 0 ? [...previousColumns, ...additions] : previousColumns;
      if (description !== undefined) tableObj.description = storedDescription;
      tableObj.updatedAt = nowIso();

      try {
        await persistTables();
      } catch (error) {
        tableObj.columns = previousColumns;
        tableObj.description = previousDescription;
        tableObj.updatedAt = previousUpdatedAt;
        throw error;
      }
      return { ok: true, table: summarizeTable(tableObj, redact) };
    });
  }

  async function dropTable({ botKey, table, force = false } = {}) {
    return withLock(async () => {
      await ensureLoaded();
      const name = assertIdentifier(table, "table");
      const tableObj = requireTable(name);
      const canForce = allowAdminForce === true && force === true;
      if (!canForce && tableObj.ownerBotKey !== botKey) {
        throw permissionError(name, tableObj.ownerBotKey, botKey);
      }

      tables.delete(name);
      try {
        await persistTables();
      } catch (error) {
        tables.set(name, tableObj);
        throw error;
      }
      return { ok: true, dropped: name };
    });
  }

  async function upsertRow({ botKey, table, row, keyColumn } = {}) {
    return withLock(async () => {
      await ensureLoaded();
      const actor = assertBotKey(botKey);
      const name = assertIdentifier(table, "table");
      const tableObj = requireTable(name);

      if (!isPlainObject(row)) {
        throw new TypeError("row must be a plain object");
      }

      const unknown = Object.keys(row).filter((column) => !tableObj.columns.includes(column));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown column(s) for table "${name}": ${unknown.join(", ")}. Allowed columns: ${tableObj.columns.join(", ")}`,
        );
      }

      const sanitizedEntries = [];
      for (const [column, value] of Object.entries(row)) {
        sanitizedEntries.push([column, sanitizeValue(value, redact, `row.${column}`, new Set())]);
      }
      const sanitizedRow = Object.fromEntries(sanitizedEntries);

      const hasKey = keyColumn !== undefined && keyColumn !== null;
      let keyValue;
      if (hasKey) {
        if (typeof keyColumn !== "string" || !tableObj.columns.includes(keyColumn)) {
          throw new Error(
            `keyColumn ${JSON.stringify(String(keyColumn))} is not a declared column for table "${name}". Allowed columns: ${tableObj.columns.join(", ")}`,
          );
        }
        keyValue = ownValue(sanitizedRow, keyColumn);
        if (keyValue === undefined || keyValue === null) {
          throw new Error(
            `keyColumn "${keyColumn}" must be present and non-null in the row for table "${name}"`,
          );
        }
      }

      const previousRows = tableObj.rows;
      const existingIndex = hasKey
        ? previousRows.findIndex((candidate) => deepEqual(ownValue(candidate, keyColumn), keyValue))
        : -1;
      const existing = existingIndex >= 0 ? previousRows[existingIndex] : null;

      if (!existing && previousRows.length >= limits.maxRowsPerTable) {
        throw new Error(
          `Cannot insert row into table "${name}": maxRowsPerTable limit (${limits.maxRowsPerTable}) reached`,
        );
      }

      const merged = new Map();
      if (existing) {
        for (const column of tableObj.columns) {
          if (hasOwn(existing, column)) merged.set(column, existing[column]);
        }
      }
      for (const [column, value] of Object.entries(sanitizedRow)) {
        merged.set(column, value);
      }
      const rowData = Object.fromEntries(merged);

      const rowBytes = Buffer.byteLength(JSON.stringify(rowData), "utf8");
      if (rowBytes > limits.maxRowBytes) {
        throw new Error(`Row exceeds maxRowBytes (${limits.maxRowBytes} bytes): ${rowBytes} bytes`);
      }

      const now = nowIso();
      const seq = tableObj.nextSeq;
      const rowId =
        existing &&
        typeof ownValue(existing, "_id") === "string" &&
        ownValue(existing, "_id").length > 0
          ? ownValue(existing, "_id")
          : generateRowId();
      const savedRow = buildStoredRow({
        id: rowId,
        data: rowData,
        columns: tableObj.columns,
        botKey: actor,
        updatedAt: now,
        seq,
      });

      const newRows = previousRows.slice();
      let action;
      if (existingIndex >= 0) {
        newRows[existingIndex] = savedRow;
        action = "updated";
      } else {
        newRows.push(savedRow);
        action = "inserted";
      }

      const previousUpdatedAt = tableObj.updatedAt;
      tableObj.rows = newRows;
      tableObj.updatedAt = now;
      tableObj.nextSeq = seq + 1;

      try {
        await persistTables();
      } catch (error) {
        tableObj.rows = previousRows;
        tableObj.updatedAt = previousUpdatedAt;
        tableObj.nextSeq = seq;
        throw error;
      }

      return {
        ok: true,
        action,
        row: cloneJsonValue(savedRow),
        rowCount: newRows.length,
      };
    });
  }

  async function deleteRows({ botKey, table, where, deleteAll = false } = {}) {
    return withLock(async () => {
      await ensureLoaded();
      const name = assertIdentifier(table, "table");
      const tableObj = requireTable(name);

      if (where !== undefined && where !== null && !isPlainObject(where)) {
        throw new TypeError("where must be a plain object of exact-match predicates");
      }
      const whereKeys = where === undefined || where === null ? [] : Object.keys(where);

      if (whereKeys.length === 0) {
        if (deleteAll !== true) {
          throw new Error(
            `Refusing to delete all rows from table "${name}" without a filter; provide a non-empty where or pass deleteAll: true as the table owner`,
          );
        }
        if (tableObj.ownerBotKey !== botKey) {
          throw permissionError(name, tableObj.ownerBotKey, botKey);
        }
        const previousRows = tableObj.rows;
        const deletedCount = previousRows.length;
        if (deletedCount === 0) {
          return { ok: true, deletedCount: 0, remainingCount: 0 };
        }
        const previousUpdatedAt = tableObj.updatedAt;
        tableObj.rows = [];
        tableObj.updatedAt = nowIso();
        try {
          await persistTables();
        } catch (error) {
          tableObj.rows = previousRows;
          tableObj.updatedAt = previousUpdatedAt;
          throw error;
        }
        return { ok: true, deletedCount, remainingCount: 0 };
      }

      const allowedFilterFields = new Set([...tableObj.columns, "_id"]);
      const unknown = whereKeys.filter((key) => !allowedFilterFields.has(key));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown column(s) in where for table "${name}": ${unknown.join(", ")}. Allowed: ${[...allowedFilterFields].join(", ")}`,
        );
      }

      const predicates = whereKeys.map((key) => [
        key,
        sanitizeValue(ownValue(where, key), IDENTITY, `where.${key}`, new Set()),
      ]);

      const previousRows = tableObj.rows;
      const newRows = previousRows.filter(
        (row) => !predicates.every(([key, expected]) => deepEqual(ownValue(row, key), expected)),
      );
      const deletedCount = previousRows.length - newRows.length;
      if (deletedCount === 0) {
        return { ok: true, deletedCount: 0, remainingCount: previousRows.length };
      }

      const previousUpdatedAt = tableObj.updatedAt;
      tableObj.rows = newRows;
      tableObj.updatedAt = nowIso();
      try {
        await persistTables();
      } catch (error) {
        tableObj.rows = previousRows;
        tableObj.updatedAt = previousUpdatedAt;
        throw error;
      }
      return { ok: true, deletedCount, remainingCount: newRows.length };
    });
  }

  async function queryTable(params = {}) {
    return withReadSnapshot(async () => {
      await ensureLoaded();
      const {
        table,
        where: rawWhere = {},
        orderBy = "_updatedAt",
        orderDir = "desc",
        limit = 50,
        offset = 0,
      } = params ?? {};

      const name = assertIdentifier(table, "table");
      const tableObj = requireTable(name);

      const where = rawWhere === null ? {} : rawWhere;
      if (!isPlainObject(where)) {
        throw new TypeError("where must be a plain object of exact-match predicates");
      }
      const allowedFields = [...tableObj.columns, ...SYSTEM_FIELDS];
      const allowedFieldSet = new Set(allowedFields);

      const whereKeys = Object.keys(where);
      const unknown = whereKeys.filter((key) => !allowedFieldSet.has(key));
      if (unknown.length > 0) {
        throw new Error(
          `Unknown column(s) in where for table "${name}": ${unknown.join(", ")}. Allowed: ${allowedFields.join(", ")}`,
        );
      }

      if (typeof orderBy !== "string" || !allowedFieldSet.has(orderBy)) {
        throw new Error(
          `Invalid orderBy ${JSON.stringify(String(orderBy))} for table "${name}". Allowed: ${allowedFields.join(", ")}`,
        );
      }
      const direction = typeof orderDir === "string" ? orderDir.toLowerCase() : "";
      if (direction !== "asc" && direction !== "desc") {
        throw new Error(
          `Invalid orderDir ${JSON.stringify(String(orderDir))}; expected "asc" or "desc"`,
        );
      }
      const sortMultiplier = direction === "asc" ? 1 : -1;

      const predicates = whereKeys.map((key) => [
        key,
        sanitizeValue(ownValue(where, key), IDENTITY, `where.${key}`, new Set()),
      ]);

      const filtered = tableObj.rows.filter((row) =>
        predicates.every(([key, expected]) => deepEqual(ownValue(row, key), expected)),
      );
      const total = filtered.length;

      const sorted = filtered.slice().sort((a, b) => {
        const primary = compareValues(ownValue(a, orderBy), ownValue(b, orderBy));
        if (primary !== 0) return primary * sortMultiplier;
        const seqDelta = getRowSeq(a) - getRowSeq(b);
        if (seqDelta !== 0) {
          // Timestamp ties should still surface the most recently written row
          // first in descending order; other ties keep insertion order.
          return orderBy === "_updatedAt" ? seqDelta * sortMultiplier : seqDelta;
        }
        const idA = String(ownValue(a, "_id") ?? "");
        const idB = String(ownValue(b, "_id") ?? "");
        if (idA < idB) return -1;
        if (idA > idB) return 1;
        return 0;
      });

      const numericLimit = Number(limit);
      const clampedLimit = Math.min(Math.max(1, numericLimit || 50), limits.maxQueryRows);
      const pageLimit = Math.max(1, Math.floor(clampedLimit));

      const numericOffset = Number(offset);
      const safeOffset =
        Number.isFinite(numericOffset) && numericOffset > 0 ? Math.floor(numericOffset) : 0;

      const candidates = sorted.slice(safeOffset, safeOffset + pageLimit);
      const rows = [];
      for (const candidate of candidates) {
        const redactedRow = sanitizeValue(candidate, redact, "query.row", new Set());
        const trial = [...rows, redactedRow];
        const bytes = Buffer.byteLength(JSON.stringify(trial), "utf8");
        if (bytes > limits.maxQueryBytes) break;
        rows.push(redactedRow);
      }

      const remaining = Math.max(0, total - safeOffset);
      const truncated = rows.length < remaining;

      return {
        ok: true,
        table: tableObj.name,
        ownerBotKey: tableObj.ownerBotKey,
        columns: [...tableObj.columns],
        rows,
        total,
        offset: safeOffset,
        truncated,
      };
    });
  }

  return Object.freeze({
    listTables,
    createTable,
    alterTable,
    dropTable,
    upsertRow,
    deleteRows,
    queryTable,
  });
}

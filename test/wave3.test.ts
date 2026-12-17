import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connect, createClient } from "../src/index.ts";
import { AccessPolicy } from "../src/policy.ts";
import { DuplicateKeyError, GSABError, PolicyError, ValidationError } from "../src/errors.ts";
import { loadAccessPolicy, saveAccessPolicy } from "../src/node.ts";
import { QueryBuilder, formatGvizLiteral } from "../src/query-builder.ts";
import { Schema } from "../src/schema.ts";
import { isStandardSchema, validateStandardSchema, withValidator } from "../src/index.ts";
import type { StandardSchemaV1 } from "../src/standard-schema.ts";

const SID = "SHEET_ID";
const schema = new Schema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    age: { type: "integer" },
    active: { type: "boolean" },
    born: { type: "date" },
    seenAt: { type: "datetime" },
    email: { type: "string", unique: true },
  },
});
const HEADERS = ["id", "name", "age", "active", "born", "seenAt", "email"];
const GRID = [
  HEADERS,
  ["1", "Ada", "36", "true", "1988-12-10", "2024-01-01T10:00:00", "ada@x"],
  ["2", "Linus", "30", "false", "1994-01-01", "2024-01-02T10:00:00", "linus@x"],
  ["3", "Grace", "40", "true", "1984-01-01", "2024-01-03T10:00:00", "grace@x"],
];
const GVIZ_ROWS = [
  [1, "Ada", 36, true, "Date(1988,11,10)", "Date(2024,0,1,10,0,0)", "ada@x"],
  [2, "Linus", 30, false, "Date(1994,0,1)", "Date(2024,0,2,10,0,0)", "linus@x"],
  [3, "Grace", 40, true, "Date(1984,0,1)", "Date(2024,0,3,10,0,0)", "grace@x"],
];

interface Call {
  url: string;
  method: string;
  body: any;
}

function gvizPayload(rows: unknown[][] = GVIZ_ROWS): string {
  return `google.visualization.Query.setResponse(${JSON.stringify({
    table: {
      cols: HEADERS.map((label) => ({ label })),
      rows: rows.map((r) => ({ c: r.map((v) => (v === null ? null : { v })) })),
    },
  })});`;
}

function installFetch(
  opts: {
    grid?: unknown[][];
    tabs?: { sheetId: number; title: string }[];
    gvizRows?: unknown[][];
    driveDeleteStatus?: number;
    createdId?: string;
    addSheetId?: number;
  } = {},
) {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  const tabs = opts.tabs ?? [{ sheetId: 42, title: "users" }];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, method, body });
    let json: unknown = {};
    let text: string | undefined;
    let status = 200;
    if (u.includes("/gviz/tq")) text = gvizPayload(opts.gvizRows ?? GVIZ_ROWS);
    else if (u.endsWith("/v4/spreadsheets") && method === "POST")
      json = { spreadsheetId: opts.createdId ?? "CREATED_ID" };
    else if (u.includes("?fields=sheets.properties")) json = { sheets: tabs.map((title) => ({ properties: title })) };
    else if (u.includes("/drive/v3/files/") && method === "DELETE") {
      status = opts.driveDeleteStatus ?? 200;
      if (status >= 400) json = { error: { message: "Access denied: insufficient scope" } };
    } else if (u.includes(":batchUpdate") && method === "POST" && body?.requests?.[0]?.addSheet) {
      json = {
        replies: [
          {
            addSheet: {
              properties: { sheetId: opts.addSheetId ?? 77, title: body.requests[0].addSheet.properties.title },
            },
          },
        ],
      };
    } else if (u.includes("/values/") && method === "GET") json = { values: opts.grid ?? GRID };
    if (text !== undefined) return new Response(text, { status: 200 });
    return new Response(JSON.stringify(json), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function db(policy?: AccessPolicy) {
  return connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" }, policy }).sheet(schema);
}

test("AccessPolicy defaults are permissive and PolicyError subclasses GSABError", () => {
  const p = new AccessPolicy();
  p.ensureWritable("insert");
  p.ensureSheetAllowed("ANY");
  p.ensureDestructiveOk("delete", false);
  assert.equal(p.resolveShareRole(), "reader");
  assert.equal(p.resolveShareRole("editor"), "writer");
  assert.equal(p.resolveShareRole("viewer"), "reader");
  assert.ok(new PolicyError("x") instanceof GSABError);
});

test("AccessPolicy validates roles, role ordering and allowedSheets", () => {
  const p = new AccessPolicy({ defaultShareRole: "editor", maxShareRole: "edit" });
  assert.equal(p.defaultShareRole, "writer");
  assert.equal(p.maxShareRole, "writer");
  assert.throws(() => new AccessPolicy({ defaultShareRole: "owner" as any }), ValidationError);
  assert.throws(() => new AccessPolicy({ defaultShareRole: "writer", maxShareRole: "reader" }), /exceeds/);
  assert.throws(() => new AccessPolicy({ allowedSheets: "SHEET" as any }), /allowedSheets/);
  assert.throws(() => new AccessPolicy({ allowedSheets: ["ok", 2] as any }), /allowedSheets/);
  assert.throws(() => new AccessPolicy({ readOnly: true }).ensureWritable("insert"), PolicyError);
  assert.throws(() => new AccessPolicy({ allowedSheets: ["A"] }).ensureSheetAllowed("B"), PolicyError);
  assert.throws(() => new AccessPolicy({ allowShare: false }).resolveShareRole("reader"), PolicyError);
  assert.throws(() => new AccessPolicy({ maxShareRole: "reader" }).resolveShareRole("writer"), PolicyError);
  assert.throws(() => new AccessPolicy({ confirmDestructive: true }).ensureDestructiveOk("delete", false), PolicyError);
});

test("AccessPolicy emits activity without ever throwing", async () => {
  const events: unknown[] = [];
  const p = new AccessPolicy({ onActivity: (event) => void events.push(event) });
  p.emit({ op: "read" });
  assert.deepEqual(events, [{ op: "read" }]);
  new AccessPolicy({
    onActivity: () => {
      throw new Error("boom");
    },
  }).emit({ op: "read" });
  new AccessPolicy({ onActivity: async () => Promise.reject(new Error("boom")) }).emit({ op: "read" });
  await new Promise((resolve) => setImmediate(resolve));
});

test("AccessPolicy snake_case JSON round-trips the Python profile format exactly", () => {
  const p = new AccessPolicy({
    readOnly: true,
    allowedSheets: ["A", "B"],
    allowShare: false,
    defaultShareRole: "viewer",
    maxShareRole: "editor",
    confirmDestructive: true,
    onActivity: () => {},
  });
  assert.deepEqual(p.toJSON(), {
    read_only: true,
    allowed_sheets: ["A", "B"],
    allow_share: false,
    default_share_role: "reader",
    max_share_role: "writer",
    confirm_destructive: true,
  });
  const loaded = AccessPolicy.fromJSON(JSON.stringify(p));
  assert.deepEqual(loaded.toJSON(), p.toJSON());
  assert.equal(loaded.onActivity, undefined);
  const unknown = AccessPolicy.fromJSON({ read_only: true, bogus: 1 });
  assert.equal(unknown.readOnly, true);
  assert.throws(() => AccessPolicy.fromJSON("{"), ValidationError);
});

test("loadAccessPolicy and saveAccessPolicy round-trip a Node profile", () => {
  const dir = mkdtempSync(join(tmpdir(), "gsab-policy-"));
  try {
    const path = join(dir, "policy.json");
    const original = new AccessPolicy({ readOnly: true, allowedSheets: ["A"], maxShareRole: "reader" });
    saveAccessPolicy(original, path);
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    assert.deepEqual(Object.keys(raw), [
      "read_only",
      "allowed_sheets",
      "allow_share",
      "default_share_role",
      "max_share_role",
      "confirm_destructive",
    ]);
    const loaded = loadAccessPolicy(path);
    assert.deepEqual(loaded.toJSON(), original.toJSON());
    writeFileSync(path, "\uFEFF" + JSON.stringify({ default_share_role: "viewer", max_share_role: "comment" }));
    const bom = loadAccessPolicy(path);
    assert.equal(bom.defaultShareRole, "reader");
    assert.equal(bom.maxShareRole, "commenter");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readOnly policy blocks every mutation before any network call", async () => {
  const manager = db(new AccessPolicy({ readOnly: true }));
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(() => manager.insert({ id: 9, name: "x" }), PolicyError);
    await assert.rejects(() => manager.bulkInsert([{ id: 9, name: "x" }]), PolicyError);
    await assert.rejects(() => manager.update({ id: 1 }, { name: "x" }), PolicyError);
    await assert.rejects(() => manager.upsert({ id: 1, name: "x" }), PolicyError);
    await assert.rejects(() => manager.bulkUpsert([{ id: 1, name: "x" }]), PolicyError);
    await assert.rejects(() => manager.delete({ id: 1 }), PolicyError);
    await assert.rejects(() => manager.share(), PolicyError);
    await assert.rejects(() => manager.unshare(), PolicyError);
    await assert.rejects(() => manager.addTab(), PolicyError);
    await assert.rejects(() => manager.ensureTab(), PolicyError);
    await assert.rejects(() => manager.renameSheet("x"), PolicyError);
    await assert.rejects(() => manager.deleteSheet({ confirm: true }), PolicyError);
    const unbound = createClient({ auth: { getToken: async () => "TOK" }, policy: new AccessPolicy({ readOnly: true }) }).sheet(schema);
    await assert.rejects(() => unbound.createSheet("x"), PolicyError);
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test("allowedSheets is enforced before network reads and writes, while created sheets are exempt", async () => {
  {
    const manager = db(new AccessPolicy({ allowedSheets: ["OTHER"] }));
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(() => manager.read(), PolicyError);
      await assert.rejects(() => manager.insert({ id: 9, name: "x" }), PolicyError);
      assert.equal(calls.length, 0);
    } finally {
      restore();
    }
  }
  {
    const conn = connect({ auth: { getToken: async () => "TOK" }, policy: { allowedSheets: [] } });
    const manager = conn.sheet(schema);
    const { calls, restore } = installFetch({ createdId: "MINE" });
    try {
      assert.equal(await manager.createSheet("created"), "MINE");
      await manager.insert({ id: 9, name: "Ada" }); // MINE is in _createdIds, so no PolicyError
      assert.ok(calls.some((c) => c.url.includes(":append")));
    } finally {
      restore();
    }
  }
});

test("sheet() policy overrides connection policy and share uses defaults/caps", async () => {
  const conn = connect({
    spreadsheetId: SID,
    auth: { getToken: async () => "TOK" },
    policy: new AccessPolicy({ allowShare: false }),
  });
  const manager = conn.sheet(schema, {
    policy: new AccessPolicy({ defaultShareRole: "commenter", maxShareRole: "commenter" }),
  });
  const { calls, restore } = installFetch();
  try {
    await manager.share();
    const post = calls.find((c) => c.url.includes("/permissions") && c.method === "POST")!;
    assert.equal(post.body.role, "commenter");
    await assert.rejects(() => manager.share("writer"), PolicyError);
  } finally {
    restore();
  }
});

test("confirmDestructive gates delete and deleteSheet and activity events fire", async () => {
  const events: Record<string, unknown>[] = [];
  const policy = new AccessPolicy({ confirmDestructive: true, onActivity: (e) => void events.push(e) });
  const manager = db(policy);
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(() => manager.delete({ id: 1 }), PolicyError);
    await assert.rejects(() => manager.deleteSheet(), PolicyError);
    assert.equal(calls.length, 0);
    assert.equal(await manager.delete({ id: 1 }, { confirm: true }), 1);
    await manager.deleteSheet({ confirm: true });
    assert.ok(calls.some((c) => c.url.includes("/drive/v3/files/") && c.method === "DELETE"));
    assert.deepEqual(events.map((e) => e.op), ["delete", "delete_sheet"]);
  } finally {
    restore();
  }
});

test("bulkUpsert reads once, appends inserts and batch-updates changed cells; last key write wins", async () => {
  const manager = db();
  const { calls, restore } = installFetch();
  try {
    const result = await manager.bulkUpsert([
      { id: 1, name: "first duplicate name" },
      { id: 1, name: "Ada Lovelace", age: 37 },
      { id: 9, name: "New", email: "new@x" },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 1 });
    assert.equal(calls.filter((c) => c.url.includes("/values/") && c.method === "GET").length, 1);
    const append = calls.find((c) => c.url.includes(":append"))!;
    assert.deepEqual(append.body.values, [[9, "New", "", "", "", "", "new@x"]]);
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"))!;
    const ranges = batch.body.data.map((d: any) => d.range);
    assert.deepEqual(ranges, ["'users'!A2", "'users'!B2", "'users'!C2"]);
    assert.deepEqual(batch.body.data[1].values, [["Ada Lovelace"]]);
  } finally {
    restore();
  }
});

test("bulkUpsert enforces existing and intra-batch non-key unique conflicts before writing", async () => {
  {
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(() => db().bulkUpsert([{ id: 9, name: "New", email: "ada@x" }]), DuplicateKeyError);
      assert.ok(!calls.some((c) => c.url.includes(":append") || c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
  {
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(
        () =>
          db().bulkUpsert([
            { id: 9, name: "One", email: "same@x" },
            { id: 10, name: "Two", email: "same@x" },
          ]),
        DuplicateKeyError,
      );
      assert.ok(!calls.some((c) => c.url.includes(":append") || c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
});

test("bulkUpsert enforces non-key unique conflicts on the update branch", async () => {
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(() => db().bulkUpsert([{ id: 1, email: "linus@x" }]), DuplicateKeyError);
    assert.ok(!calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    const result = await db().bulkUpsert([{ id: 1, email: "changed@x" }]);
    assert.deepEqual(result, { inserted: 0, updated: 1 });
  } finally {
    restore();
  }
});

test("bulkUpsert unique checks account for row-level final states without false positives", async () => {
  const duplicateEmailGrid = [
    HEADERS,
    ["1", "Ada", "36", "true", "1988-12-10", "2024-01-01T10:00:00", "same@x"],
    ["2", "Linus", "30", "false", "1994-01-01", "2024-01-02T10:00:00", "same@x"],
    ["3", "Grace", "40", "true", "1984-01-01", "2024-01-03T10:00:00", "grace@x"],
  ];
  {
    // Legacy duplicates elsewhere in the sheet do not block an unrelated update.
    const { restore } = installFetch({ grid: duplicateEmailGrid });
    try {
      assert.deepEqual(await db().bulkUpsert([{ id: 3, age: 41 }]), { inserted: 0, updated: 1 });
    } finally {
      restore();
    }
  }
  {
    // Explicitly writing one duplicate's existing value still conflicts with the other copy.
    const { restore } = installFetch({ grid: duplicateEmailGrid });
    try {
      await assert.rejects(() => db().bulkUpsert([{ id: 1, email: "same@x" }]), DuplicateKeyError);
    } finally {
      restore();
    }
  }
  {
    // Moving one legacy duplicate away does not make room: the other copy still conflicts.
    const { restore } = installFetch({ grid: duplicateEmailGrid });
    try {
      await assert.rejects(
        () =>
          db().bulkUpsert([
            { id: 1, email: "new@x" },
            { id: 9, name: "New", email: "same@x" },
          ]),
        DuplicateKeyError,
      );
    } finally {
      restore();
    }
  }
  {
    // A unique value can be inserted when its only existing holder moves away in the same batch.
    const { calls, restore } = installFetch();
    try {
      const result = await db().bulkUpsert([
        { id: 1, email: "changed@x" },
        { id: 9, name: "New", email: "ada@x" },
      ]);
      assert.deepEqual(result, { inserted: 1, updated: 1 });
      assert.ok(calls.some((c) => c.url.includes(":append")));
    } finally {
      restore();
    }
  }
});

test("bulkUpsert validates even overwritten duplicate-key records", async () => {
  const { restore } = installFetch();
  try {
    await assert.rejects(
      () =>
        db().bulkUpsert([
          { id: 1, age: 3.5 },
          { id: 1, age: 37 },
        ]),
      ValidationError,
    );
  } finally {
    restore();
  }
});

test("column maps schema field names to base-26 letters and rejects unknown/no schema", () => {
  assert.equal(db().column("id"), "A");
  assert.equal(db().column("email"), "G");
  const wide = new Schema({
    name: "wide",
    fields: Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`f${i}`, { type: "string" as const }])),
  });
  const wideDb = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(wide);
  assert.equal(wideDb.column("f25"), "Z");
  assert.equal(wideDb.column("f26"), "AA");
  assert.equal(wideDb.column("f27"), "AB");
  assert.throws(() => db().column("missing"), ValidationError);
  assert.throws(() => connect(SID).sheet().column("id"), ValidationError);
});

test("addTab writes addSheet plus schema headers and caches the new gid; ensureTab no-ops when present", async () => {
  const manager = db();
  const { calls, restore } = installFetch();
  try {
    assert.equal(await manager.addTab(), 77);
    const add = calls.find((c) => c.body?.requests?.[0]?.addSheet)!;
    assert.equal(add.url, `https://sheets.googleapis.com/v4/spreadsheets/${SID}:batchUpdate`);
    assert.equal(add.body.requests[0].addSheet.properties.title, "users");
    assert.equal(add.body.requests[0].addSheet.properties.gridProperties.columnCount, 26);
    const header = calls.find((c) => c.method === "PUT")!;
    assert.match(header.url, /A1%3AG1/);
    assert.deepEqual(header.body.values, [HEADERS]);
    const before = calls.length;
    assert.equal(await manager.ensureTab(), 77); // cached: no metadata read and no second add
    assert.equal(calls.length, before);
    assert.equal(manager.csvUrl.endsWith("&gid=77"), true);
  } finally {
    restore();
  }
});

test("ensureTab checks tabs first and adds only when absent", async () => {
  {
    const { calls, restore } = installFetch({ tabs: [{ sheetId: 5, title: "users" }] });
    try {
      assert.equal(await db().ensureTab(), 5);
      assert.ok(!calls.some((c) => c.body?.requests?.[0]?.addSheet));
    } finally {
      restore();
    }
  }
  {
    const { calls, restore } = installFetch({ tabs: [{ sheetId: 5, title: "other" }] });
    try {
      assert.equal(await db().ensureTab(), 77);
      assert.ok(calls.some((c) => c.body?.requests?.[0]?.addSheet));
    } finally {
      restore();
    }
  }
});

test("renameSheet uses updateSpreadsheetProperties", async () => {
  const { calls, restore } = installFetch();
  try {
    await db().renameSheet("Renamed DB");
    const call = calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`))!;
    assert.deepEqual(call.body.requests, [
      { updateSpreadsheetProperties: { properties: { title: "Renamed DB" }, fields: "title" } },
    ]);
    await assert.rejects(() => db().renameSheet(" "), ValidationError);
  } finally {
    restore();
  }
});

test("deleteSheet deletes through Drive and unbinds; a permission failure falls back to clearing rows", async () => {
  {
    const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
    const manager = conn.sheet(schema);
    const { calls, restore } = installFetch();
    try {
      await manager.deleteSheet();
      assert.ok(calls.some((c) => c.url === `https://www.googleapis.com/drive/v3/files/${SID}?supportsAllDrives=true` && c.method === "DELETE"));
      assert.equal(conn.spreadsheetId, "");
    } finally {
      restore();
    }
  }
  {
    const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
    const manager = conn.sheet(schema);
    const { calls, restore } = installFetch({ driveDeleteStatus: 403 });
    try {
      await manager.deleteSheet();
      const clear = calls.find((c) => c.url.includes(":clear"))!;
      assert.equal(clear.method, "POST");
      assert.match(clear.url, /A2%3AG:clear$/);
      assert.equal(conn.spreadsheetId, "");
    } finally {
      restore();
    }
  }
});

test("read supports sort, offset, limit and fields projection; limit 0 needs no network", async () => {
  const manager = db();
  const { calls, restore } = installFetch();
  try {
    assert.deepEqual(await manager.read(undefined, { limit: 0 }), []);
    assert.equal(calls.length, 0);
    const rows = await manager.read(undefined, { sort: "-age", offset: 1, limit: 1, fields: ["name", "age"] });
    assert.deepEqual(rows, [{ name: "Ada", age: 36 }]);
    const multi = await manager.read(undefined, { sort: ["active", "-age"] });
    assert.deepEqual(multi.map((r) => r.id), [2, 3, 1]);
    assert.deepEqual((await manager.read(undefined, { fields: ["id"] })).map((r) => Object.keys(r)), [["id"], ["id"], ["id"]]);
    await assert.rejects(() => manager.read(undefined, { limit: -1 }), ValidationError);
    await assert.rejects(() => manager.read(undefined, { offset: 0.5 }), ValidationError);
    await assert.rejects(() => manager.read(undefined, { sort: "missing" }), ValidationError);
    await assert.rejects(() => manager.read(undefined, { fields: ["missing"] }), ValidationError);
  } finally {
    restore();
  }
});

test("read validates options before any network call and keeps nulls last when descending", async () => {
  const rowsWithNull = [...GVIZ_ROWS, [4, "Null", null, true, null, null, "null@x"]];
  const manager = db();
  const { calls, restore } = installFetch({ gvizRows: rowsWithNull });
  try {
    assert.deepEqual((await manager.read(undefined, { sort: "-age" })).map((r) => r.id), [3, 1, 2, 4]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: "id" as any }), [{ id: 1 }]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: [] }), [{}]);
    const before = calls.length;
    await assert.rejects(() => manager.read(undefined, { sort: ["age", "missing"] }), ValidationError);
    await assert.rejects(() => manager.read(undefined, { fields: ["missing"] }), ValidationError);
    await assert.rejects(() => manager.read(undefined, { fields: 3 as any }), ValidationError);
    assert.equal(calls.length, before);
  } finally {
    restore();
  }
});

test("count emits count (not read) as its activity op", async () => {
  const events: Record<string, unknown>[] = [];
  const manager = db(new AccessPolicy({ onActivity: (e) => void events.push(e) }));
  const { restore } = installFetch();
  try {
    assert.equal(await manager.count(), 3);
    assert.deepEqual(events.map((e) => e.op), ["count"]);
  } finally {
    restore();
  }
});

test("addTab emits the Python-compatible create_tab activity event", async () => {
  const events: Record<string, unknown>[] = [];
  const manager = db(new AccessPolicy({ onActivity: (e) => void events.push(e) }));
  const { restore } = installFetch();
  try {
    assert.equal(await manager.addTab(), 77);
    assert.deepEqual(events, [{ op: "create_tab", sheet_id: SID, tab: "users", tab_id: 77 }]);
  } finally {
    restore();
  }
});

test("deleteSheet falls back for accessNotConfigured and clears beyond Z with a quoted tab", async () => {
  const wideTab = new Schema({
    name: "Ada's Data",
    fields: Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`c${i}`, { type: "string" as const }])),
  });
  const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  const manager = conn.sheet(wideTab);
  const orig = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (u.includes("/drive/v3/files/") && (init.method ?? "GET") === "DELETE") {
      return new Response(JSON.stringify({ error: { message: "accessNotConfigured: Drive API has not been used" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await manager.deleteSheet({ confirm: true });
    const clear = calls.find((c) => c.url.includes(":clear"))!;
    assert.match(decodeURIComponent(clear.url), /'Ada''s Data'!A2:AB:clear$/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("get, findOne and count are ergonomic reads", async () => {
  const manager = db();
  const { restore } = installFetch();
  try {
    assert.equal((await manager.get(1))?.name, "Ada");
    assert.equal((await manager.get("2"))?.name, "Linus"); // key coercion
    assert.equal(await manager.get(99), null);
    assert.equal((await manager.findOne({ age: { $gt: 35 } }))?.name, "Ada");
    assert.equal(await manager.findOne({ age: 99 }), null);
    assert.equal(await manager.count(), 3);
    assert.equal(await manager.count({ active: true }), 2);
    assert.equal((await manager.get("ada@x", { key: "email" }))?.id, 1);
  } finally {
    restore();
  }
});

test("get requires a primary key or an explicit valid key", async () => {
  const noKeySchema = new Schema({ name: "users", fields: { name: { type: "string" } } });
  const manager = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(noKeySchema);
  await assert.rejects(() => manager.get("Ada"), ValidationError);
  await assert.rejects(() => manager.get("Ada", { key: "missing" }), ValidationError);
});

test("QueryBuilder generates injection-safe translated gviz SQL", () => {
  const builder = db()
    .select("name", "age")
    .where("age", ">=", 30)
    .where("name", "contains", "x' OR 1=1 --")
    .where("born", "=", "2024-02-29")
    .where("seenAt", "<", "2024-01-02T03:04:05")
    .where("active", "=", true)
    .where("id", "in", [1, 2])
    .orderBy("age", true)
    .limit(10)
    .offset(5);
  assert.equal(
    builder.toSql(),
    "SELECT B, C WHERE C >= 30 AND B contains 'x\\' OR 1=1 --' " +
      "AND E = date '2024-02-29' AND F < datetime '2024-01-02 03:04:05' " +
      "AND D = true AND (A = 1 OR A = 2) ORDER BY C DESC LIMIT 10 OFFSET 5",
  );
  assert.equal(db().select().where("name", "starts_with", "Ada").where("email", "ends_with", "@x").toSql(),
    "SELECT * WHERE B starts with 'Ada' AND G ends with '@x'");
  assert.equal(db().select().where("name", "is_null").where("name", "is_not_null").toSql(),
    "SELECT * WHERE B is null AND B is not null");
  assert.equal(formatGvizLiteral("x' OR 1=1 -- \\"), "'x\\' OR 1=1 -- \\\\'");
  assert.equal(db().select().where("id", "in", new Set([1, 2])).toSql(), "SELECT * WHERE (A = 1 OR A = 2)");
  assert.equal(db().select().where("name", "=", null).toSql(), "SELECT * WHERE B = null");
  assert.equal(db().select().where("name", "!=", null).toSql(), "SELECT * WHERE B != null");
  assert.equal(db().select().where("name", "in", ["Ada", null]).toSql(), "SELECT * WHERE (B = 'Ada' OR B = null)");
  assert.equal(formatGvizLiteral(1e-7), "0.0000001");
  assert.equal(formatGvizLiteral(1.23e21), "1230000000000000000000");

  assert.equal(db().select("id").orderBy("age", true).orderBy("name").toSql(), "SELECT A ORDER BY C DESC, B");
  assert.throws(() => db().select("missing" as any), ValidationError);
  assert.throws(() => db().select("name").where("age", "=", Number.NaN), ValidationError);
  assert.throws(() => db().select("name").where("id", "in", []), ValidationError);
  assert.throws(() => db().select("name").where("id", "in", "123"), ValidationError);
  assert.throws(() => db().select("name").where("id", "is_null", true), ValidationError);
  assert.throws(() => db().select("name").where("id", "=", { bad: true }), ValidationError);
  assert.throws(() => db().select("name").limit(-1), ValidationError);
  assert.throws(() => db().select("name").offset(true as any), ValidationError);
});

test("QueryBuilder runs through manager.query and returns rows", async () => {
  const { calls, restore } = installFetch();
  try {
    const rows = await db().select("id", "name").where("id", "=", 1).run();
    assert.equal(rows.length, 3); // the fake gviz endpoint returns its canned rows
    const url = new URL(calls.find((c) => c.url.includes("/gviz/tq"))!.url);
    assert.equal(url.searchParams.get("tq"), "SELECT A, B WHERE A = 1");
    assert.ok(db().select("id") instanceof QueryBuilder);
  } finally {
    restore();
  }
});

function mockStandard(
  validate: (value: unknown) => any,
): StandardSchemaV1<any, { id: number; name: string; age?: number | null; upper?: string }> {
  return { "~standard": { version: 1, vendor: "mock", validate } };
}

test("isStandardSchema recognizes only the structural v1 interface", () => {
  assert.equal(isStandardSchema(mockStandard(() => ({ value: {} }))), true);
  assert.equal(isStandardSchema({ "~standard": { version: 2, vendor: "mock", validate: () => ({ value: {} }) } }), false);
  assert.equal(isStandardSchema({ "~standard": { version: 1, validate: () => ({ value: {} }) } }), false);
  assert.equal(isStandardSchema({}), false);
});

test("validateStandardSchema maps sync and async issues to ValidationError", async () => {
  const syncBad = mockStandard(() => ({ issues: [{ message: "Required", path: ["name"] }] }));
  await assert.rejects(() => validateStandardSchema(syncBad, {}, "insert"), /insert validation failed: name: Required/);
  const asyncBad = mockStandard(async () => ({ issues: [{ message: "bad", path: [{ key: "age" }] }] }));
  await assert.rejects(() => validateStandardSchema(asyncBad, {}, "write"), /write validation failed: age: bad/);
  const good = mockStandard((value: any) => ({ value: { ...value, parsed: true } }));
  assert.deepEqual(await validateStandardSchema(good, { id: 1 }), { id: 1, parsed: true });
});

test("Standard Schema validates writes, transforms write values, and parses read rows", async () => {
  const validator = mockStandard((value: any) => {
    if (!value.name) return { issues: [{ message: "Required", path: ["name"] }] };
    return { value: { ...value, name: String(value.name).toUpperCase() } };
  });
  const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  const manager = conn.sheet(schema, { validator });
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(() => manager.insert({ id: 9, name: "" as any }), ValidationError);
    await manager.insert({ id: 9, name: "ada" });
    const append = calls.find((c) => c.url.includes(":append"))!;
    assert.equal(append.body.values[0][1], "ADA");
    const rows = await manager.read(undefined, { limit: 1 });
    assert.equal(rows[0].name, "ADA");
  } finally {
    restore();
  }
});

test("withValidator and sheet(validate:) both wire a validator, including async validation", async () => {
  const validator = mockStandard(async (value: any) => {
    if (value.name === "bad") return { issues: [{ message: "not allowed", path: ["name"] }] };
    return { value };
  });
  const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  const viaHelper = withValidator(conn.sheet(schema), validator);
  const viaValidate = conn.sheet(schema, { validate: validator });
  const { restore } = installFetch();
  try {
    await assert.rejects(() => viaHelper.insert({ id: 9, name: "bad" }), /name: not allowed/);
    await assert.rejects(() => viaValidate.insert({ id: 9, name: "bad" }), /name: not allowed/);
    await viaHelper.insert({ id: 9, name: "ok" });
  } finally {
    restore();
  }
});

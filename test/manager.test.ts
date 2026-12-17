import assert from "node:assert/strict";
import { test } from "node:test";

import { SheetConnection } from "../src/connection.ts";
import { DuplicateKeyError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";

const SID = "SHEET_ID";
const schema = new Schema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    plan: { type: "string", default: "free" },
  },
});

// Default grid: header + one row (id 1, Ada, pro).
const GRID = [
  ["id", "name", "plan"],
  ["1", "Ada", "pro"],
];

interface Call {
  url: string;
  method: string;
  body: any;
}

/** Install a fake global fetch that routes Sheets/Drive calls to canned JSON and records
 *  every request, so we can assert the exact write the manager issued. */
function installFetch(grid: unknown[][] = GRID) {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, method, body });
    let json: unknown = {};
    if (u.endsWith("/v4/spreadsheets") && method === "POST") json = { spreadsheetId: "NEW_ID" };
    else if (u.includes("?fields=sheets.properties"))
      json = { sheets: [{ properties: { sheetId: 0, title: "users" } }] };
    else if (u.includes("/drive/v3/") && method === "GET")
      json = { permissions: [{ id: "perm1", type: "anyone" }] };
    else if (u.includes("/drive/v3/") && method === "POST") json = { id: "perm1" };
    else if (u.includes("/values/") && method === "GET") json = { values: grid };
    // append / values:batchUpdate / :batchUpdate / PUT header / DELETE -> {}
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function boundDb() {
  const conn = new SheetConnection({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  return conn.sheet(schema);
}

test("createSheet posts a create + writes the header row + binds the id", async () => {
  const conn = new SheetConnection({ auth: { getToken: async () => "TOK" } }); // unbound
  const db = conn.sheet(schema);
  const { calls, restore } = installFetch();
  try {
    const id = await db.createSheet("My DB");
    assert.equal(id, "NEW_ID");
    assert.equal(conn.spreadsheetId, "NEW_ID");
    const create = calls.find((c) => c.url.endsWith("/v4/spreadsheets") && c.method === "POST");
    assert.equal(create!.body.properties.title, "My DB");
    assert.equal(create!.body.sheets[0].properties.title, "users");
    const header = calls.find((c) => c.method === "PUT");
    assert.deepEqual(header!.body.values, [["id", "name", "plan"]]);
  } finally {
    restore();
  }
});

test("insert appends a coerced row with defaults and enforces the primary key", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    await db.insert({ id: 2, name: "Linus" }); // plan defaults to "free"
    const append = calls.find((c) => c.url.includes(":append"));
    assert.deepEqual(append!.body.values, [[2, "Linus", "free"]]);
  } finally {
    restore();
  }
});

test("insert rejects a duplicate primary key with DuplicateKeyError", async () => {
  const db = boundDb();
  const { restore } = installFetch();
  try {
    await assert.rejects(() => db.insert({ id: 1, name: "Clone" }), DuplicateKeyError);
  } finally {
    restore();
  }
});

test("bulkInsert appends many rows and returns the count", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    const n = await db.bulkInsert([
      { id: 2, name: "Linus" },
      { id: 3, name: "Grace", plan: "pro" },
    ]);
    assert.equal(n, 2);
    const append = calls.find((c) => c.url.includes(":append"));
    assert.deepEqual(append!.body.values, [
      [2, "Linus", "free"],
      [3, "Grace", "pro"],
    ]);
  } finally {
    restore();
  }
});

test("update writes ONLY the changed cell (targeted, not the whole row)", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    const n = await db.update({ id: 1 }, { plan: "team" });
    assert.equal(n, 1);
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"));
    assert.equal(batch!.body.data.length, 1); // one cell, not the 3-column row
    assert.equal(batch!.body.data[0].range, "'users'!C2"); // 'plan' is column C, data row 2
    assert.deepEqual(batch!.body.data[0].values, [["team"]]);
  } finally {
    restore();
  }
});

test("update writes one cell per changed field, leaving others untouched", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    await db.update({ id: 1 }, { name: "Ada2", plan: "team" });
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"));
    const ranges = batch!.body.data.map((d: any) => d.range).sort();
    assert.deepEqual(ranges, ["'users'!B2", "'users'!C2"]); // name=B, plan=C; id (A) untouched
  } finally {
    restore();
  }
});

test("delete removes matching rows bottom-up via deleteDimension", async () => {
  const db = boundDb();
  const grid = [
    ["id", "name", "plan"],
    ["1", "Ada", "free"],
    ["2", "Linus", "free"],
    ["3", "Grace", "free"],
  ];
  const { calls, restore } = installFetch(grid);
  try {
    const n = await db.delete({ plan: "free" }); // matches rows 2,3,4
    assert.equal(n, 3);
    const del = calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`));
    assert.deepEqual(del!.body.requests, [
      {
        deleteDimension: {
          range: { sheetId: 0, dimension: "ROWS", startIndex: 1, endIndex: 4 },
        },
      },
    ]); // contiguous sheet rows 2–4 coalesce into one bottom-up range
  } finally {
    restore();
  }
});

test("upsert updates an existing key and inserts a new one", async () => {
  const db = boundDb();
  {
    const { calls, restore } = installFetch();
    try {
      assert.equal(await db.upsert({ id: 1, plan: "team" }), "updated");
      assert.ok(calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
  {
    const { calls, restore } = installFetch();
    try {
      assert.equal(await db.upsert({ id: 9, name: "New" }), "inserted");
      assert.ok(calls.some((c) => c.url.includes(":append")));
    } finally {
      restore();
    }
  }
});

test("string keys/filters coerce to match a stored integer column", async () => {
  // Values from LLM/MCP callers, URLs and forms arrive as strings; they must line up with
  // the schema-coerced (numeric) stored values instead of silently missing.
  const db = boundDb();
  {
    // upsert with a string key must UPDATE the stored numeric id 1, not insert a duplicate.
    const { calls, restore } = installFetch();
    try {
      assert.equal(await db.upsert({ id: "1", plan: "team" }), "updated");
      assert.ok(calls.some((c) => c.url.endsWith("/values:batchUpdate")));
      assert.ok(!calls.some((c) => c.url.includes(":append")));
    } finally {
      restore();
    }
  }
  {
    // insert with a string key colliding with the stored numeric id must be rejected.
    const { restore } = installFetch();
    try {
      await assert.rejects(() => db.insert({ id: "1", name: "Clone" }), DuplicateKeyError);
    } finally {
      restore();
    }
  }
  {
    // update with a string filter must match the numeric row.
    const { calls, restore } = installFetch();
    try {
      assert.equal(await db.update({ id: "1" }, { plan: "team" }), 1);
      assert.ok(calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
  {
    // $in with a string element must match the numeric row on delete.
    const { calls, restore } = installFetch();
    try {
      assert.equal(await db.delete({ id: { $in: ["1"] } }), 1);
      assert.ok(calls.some((c) => c.url.endsWith(`${SID}:batchUpdate`)));
    } finally {
      restore();
    }
  }
});

test("share creates an anyone permission (editor -> writer) and returns the URL", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    const url = await db.share("editor");
    assert.equal(url, `https://docs.google.com/spreadsheets/d/${SID}/edit`);
    const perm = calls.find((c) => c.url.includes("/permissions") && c.method === "POST");
    assert.deepEqual(perm!.body, { type: "anyone", role: "writer" });
  } finally {
    restore();
  }
});

test("delete coalesces contiguous groups but keeps non-contiguous groups separate, bottom-up", async () => {
  const db = boundDb();
  const grid = [
    ["id", "name", "plan"],
    ["1", "Ada", "free"],   // physical row 2
    ["2", "Linus", "free"], // physical row 3
    ["3", "Grace", "free"], // physical row 4
    ["4", "Alan", "free"],  // physical row 5
  ];
  const { calls, restore } = installFetch(grid);
  try {
    assert.equal(await db.delete({ id: { $in: [1, 2, 4] } }), 3);
    const del = calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`))!;
    const ranges = del.body.requests.map((r: any) => r.deleteDimension.range);
    assert.deepEqual(ranges, [
      { sheetId: 0, dimension: "ROWS", startIndex: 4, endIndex: 5 }, // row 5 first
      { sheetId: 0, dimension: "ROWS", startIndex: 1, endIndex: 3 }, // coalesced rows 2–3
    ]);
  } finally {
    restore();
  }
});

test("A1 ranges quote tab names with spaces and escape apostrophes", async () => {
  const quotedSchema = new Schema({
    name: "Team's Sheet",
    fields: {
      id: { type: "integer", primaryKey: true },
      name: { type: "string", required: true },
      plan: { type: "string", default: "free" },
    },
  });
  const conn = new SheetConnection({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  const db = conn.sheet(quotedSchema);
  const { calls, restore } = installFetch();
  try {
    assert.equal(await db.update({ id: 1 }, { plan: "team" }), 1);
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"))!;
    assert.equal(batch.body.data[0].range, "'Team''s Sheet'!C2");
    const gridRead = calls.find((c) => c.url.includes("/values/") && c.method === "GET")!;
    assert.match(gridRead.url, /\/values\/'Team''s%20Sheet'/);
  } finally {
    restore();
  }
});

test("bulkInsert chunks large appends at 500 rows per request", async () => {
  const db = boundDb();
  const { calls, restore } = installFetch();
  try {
    const records = Array.from({ length: 501 }, (_, i) => ({ id: i + 100, name: `User ${i}` }));
    assert.equal(await db.bulkInsert(records), 501);
    const appends = calls.filter((c) => c.url.includes(":append"));
    assert.equal(appends.length, 2);
    assert.equal(appends[0].body.values.length, 500);
    assert.equal(appends[1].body.values.length, 1);
    assert.equal(appends[1].body.values[0][0], 600); // order is preserved across chunks
  } finally {
    restore();
  }
});

test("values:batchUpdate chunks large cell-write batches at 500 ranges", async () => {
  const db = boundDb();
  const grid = [
    ["id", "name", "plan"],
    ...Array.from({ length: 251 }, (_, i) => [String(i + 10), `User ${i}`, "free"]),
  ];
  const { calls, restore } = installFetch(grid);
  try {
    assert.equal(await db.update({ plan: "free" }, { name: "Updated", plan: "pro" }), 251);
    const writes = calls.filter((c) => c.url.endsWith("/values:batchUpdate"));
    assert.equal(writes.length, 2); // 251 rows x two changed cells = 502 ranges
    assert.equal(writes[0].body.data.length, 500);
    assert.equal(writes[1].body.data.length, 2);
  } finally {
    restore();
  }
});

test("csvUrl includes the resolved tab gid after a delete metadata lookup", async () => {
  const db = boundDb();
  assert.equal(db.csvUrl.includes("gid="), false);
  const { restore } = installFetch();
  try {
    assert.equal(await db.delete({ id: 1 }), 1);
    assert.match(db.csvUrl, /format=csv&gid=0$/);
  } finally {
    restore();
  }
});

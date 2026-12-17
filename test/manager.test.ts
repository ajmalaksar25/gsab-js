import assert from "node:assert/strict";
import { test } from "node:test";

import { connect } from "../src/index.ts";
import { DuplicateKeyError, NotFoundError, ValidationError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";
import {
  RICH_GVIZ_ROWS,
  RICH_GRID,
  RICH_HEADERS,
  SID,
  captureFetch,
  gvizPayload,
  richSchema,
  sheetFor,
  userSchema,
  withSheets,
} from "./helpers.ts";

const db = () => sheetFor(userSchema());
const richDb = () => sheetFor(richSchema());
const richMock = { grid: RICH_GRID, headers: RICH_HEADERS, gvizRows: RICH_GVIZ_ROWS };

test("createSheet posts a create, writes the header row, and binds the id", async () => {
  const conn = connect({ auth: { getToken: async () => "TOK" } });
  const manager = conn.sheet(userSchema());
  await withSheets({ createdId: "NEW_ID" }, async (calls) => {
    assert.equal(await manager.createSheet("My DB"), "NEW_ID");
    assert.equal(conn.spreadsheetId, "NEW_ID");
    const create = calls.find((c) => c.url.endsWith("/v4/spreadsheets") && c.method === "POST")!;
    assert.equal(create.body.properties.title, "My DB");
    assert.equal(create.body.sheets[0].properties.title, "users");
    assert.deepEqual(calls.find((c) => c.method === "PUT")!.body.values, [["id", "name", "plan"]]);
  });
});

test("insert appends coerced rows with defaults and enforces the primary key", async () => {
  await withSheets({}, async (calls) => {
    await db().insert({ id: 2, name: "Linus" });
    assert.deepEqual(calls.find((c) => c.url.includes(":append"))!.body.values, [[2, "Linus", "free"]]);
    await assert.rejects(() => db().insert({ id: 1, name: "Clone" }), DuplicateKeyError);
  });
});

test("bulkInsert appends many rows and returns the count", async () => {
  await withSheets({}, async (calls) => {
    assert.equal(await db().bulkInsert([{ id: 2, name: "Linus" }, { id: 3, name: "Grace", plan: "pro" }]), 2);
    assert.deepEqual(calls.find((c) => c.url.includes(":append"))!.body.values, [
      [2, "Linus", "free"],
      [3, "Grace", "pro"],
    ]);
  });
});

test("update writes only changed cells, one per changed field", async () => {
  await withSheets({}, async (calls) => {
    assert.equal(await db().update({ id: 1 }, { plan: "team" }), 1);
    let batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"))!;
    assert.deepEqual(batch.body.data, [{ range: "'users'!C2", values: [["team"]] }]);

    await db().update({ id: 1 }, { name: "Ada2", plan: "team" });
    batch = calls.filter((c) => c.url.endsWith("/values:batchUpdate")).at(-1)!;
    assert.deepEqual(batch.body.data.map((d: any) => d.range), ["'users'!B2", "'users'!C2"]);
  });
});

test("delete removes rows bottom-up, coalescing contiguous groups only", async () => {
  const grid = [
    ["id", "name", "plan"],
    ["1", "Ada", "free"],
    ["2", "Linus", "free"],
    ["3", "Grace", "free"],
    ["4", "Alan", "free"],
  ];
  await withSheets({ grid }, async (calls) => {
    assert.equal(await db().delete({ plan: "free" }), 4);
    let ranges = calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`))!.body.requests.map(
      (r: any) => r.deleteDimension.range,
    );
    assert.deepEqual(ranges, [{ sheetId: 42, dimension: "ROWS", startIndex: 1, endIndex: 5 }]);

    assert.equal(await db().delete({ id: { $in: [1, 2, 4] } }), 3);
    ranges = calls.filter((c) => c.url.endsWith(`${SID}:batchUpdate`)).at(-1)!.body.requests.map(
      (r: any) => r.deleteDimension.range,
    );
    assert.deepEqual(ranges, [
      { sheetId: 42, dimension: "ROWS", startIndex: 4, endIndex: 5 },
      { sheetId: 42, dimension: "ROWS", startIndex: 1, endIndex: 3 },
    ]);
  });
});

test("upsert updates an existing key and inserts a new one", async () => {
  await withSheets({}, async (calls) => {
    assert.equal(await db().upsert({ id: 1, plan: "team" }), "updated");
    assert.ok(calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    assert.equal(await db().upsert({ id: 9, name: "New" }), "inserted");
    assert.ok(calls.some((c) => c.url.includes(":append")));
  });
});

test("string keys and filters coerce to the stored integer column", async () => {
  await withSheets({}, async (calls) => {
    assert.equal(await db().upsert({ id: "1", plan: "team" }), "updated");
    assert.ok(!calls.some((c) => c.url.includes(":append")));
    await assert.rejects(() => db().insert({ id: "1", name: "Clone" }), DuplicateKeyError);
    assert.equal(await db().update({ id: "1" }, { plan: "team" }), 1);
    assert.equal(await db().delete({ id: { $in: ["1"] } }), 1);
  });
});

test("A1 ranges quote tab names with spaces and escape apostrophes", async () => {
  const quoted = new Schema({
    name: "Team's Sheet",
    fields: {
      id: { type: "integer", primaryKey: true },
      name: { type: "string", required: true },
      plan: { type: "string", default: "free" },
    },
  });
  const manager = sheetFor(quoted);
  await withSheets({}, async (calls) => {
    assert.equal(await manager.update({ id: 1 }, { plan: "team" }), 1);
    assert.equal(calls.find((c) => c.url.endsWith("/values:batchUpdate"))!.body.data[0].range, "'Team''s Sheet'!C2");
    assert.match(calls.find((c) => c.url.includes("/values/") && c.method === "GET")!.url, /\/values\/'Team''s%20Sheet'/);
  });
});

test("bulk appends and cell-write batches chunk at 500 entries", async () => {
  await withSheets({}, async (calls) => {
    const records = Array.from({ length: 501 }, (_, i) => ({ id: i + 100, name: `User ${i}` }));
    assert.equal(await db().bulkInsert(records), 501);
    const appends = calls.filter((c) => c.url.includes(":append"));
    assert.deepEqual(appends.map((c) => c.body.values.length), [500, 1]);
    assert.equal(appends[1].body.values[0][0], 600);
  });

  const grid = [["id", "name", "plan"], ...Array.from({ length: 251 }, (_, i) => [String(i + 10), `User ${i}`, "free"])];
  await withSheets({ grid }, async (calls) => {
    assert.equal(await db().update({ plan: "free" }, { name: "Updated", plan: "pro" }), 251);
    const writes = calls.filter((c) => c.url.endsWith("/values:batchUpdate"));
    assert.deepEqual(writes.map((c) => c.body.data.length), [500, 2]);
  });
});

test("csvUrl includes the resolved tab gid after metadata lookup", async () => {
  const manager = db();
  assert.equal(manager.csvUrl.includes("gid="), false);
  await withSheets({}, async () => {
    assert.equal(await manager.delete({ id: 1 }), 1);
    assert.match(manager.csvUrl, /format=csv&gid=42$/);
  });
});

test("_grid uses typed render options and blank spacers do not shift real row indices", async () => {
  await withSheets(richMock, async (calls) => {
    assert.equal(await richDb().update({ id: 2 }, { plan: "team" }), 1);
    const gridRead = calls.find((c) => c.url.includes("/values/") && c.method === "GET")!;
    assert.match(gridRead.url, /valueRenderOption=UNFORMATTED_VALUE/);
    assert.match(gridRead.url, /dateTimeRenderOption=FORMATTED_STRING/);
    assert.equal(calls.find((c) => c.url.endsWith("/values:batchUpdate"))!.body.data[0].range, "'users'!D4");
  });
});

test("update and delete validate filters and schema fields before touching the network", async () => {
  await withSheets(richMock, async (calls) => {
    await assert.rejects(() => richDb().update({}, { plan: "x" }), ValidationError);
    await assert.rejects(() => richDb().delete({}), ValidationError);
    await assert.rejects(() => richDb().update(undefined as any, { plan: "x" }), ValidationError);
    await assert.rejects(() => richDb().update({ emial: "ada@x" }, { plan: "x" }), /filter.*not in the schema/);
    await assert.rejects(() => richDb().update({ id: 1 }, { emial: "a@x" }), /update\(\).*not in the schema/);
    await assert.rejects(() => richDb().upsert({ id: 1, emial: "a@x" }), /upsert\(\).*not in the schema/);
    await assert.rejects(() => richDb().update({ id: 999 }, { age: 3.9 }), ValidationError);
    assert.equal(calls.length, 0);
  });
});

test("unique fields reject other-row and multi-row conflicts but allow the row's own value", async () => {
  await withSheets(richMock, async (calls) => {
    await assert.rejects(() => richDb().update({ id: 1 }, { email: "linus@x" }), DuplicateKeyError);
    await assert.rejects(
      () => richDb().update({ age: { $gt: 20 } }, { email: "same@x" }),
      (e: unknown) => e instanceof DuplicateKeyError && /3 rows/.test((e as Error).message),
    );
    assert.ok(!calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    assert.equal(await richDb().update({ id: 1 }, { email: "ada@x" }), 1);
  });
});

test("upsert enforces non-key unique fields on insert and update branches", async () => {
  await withSheets(richMock, async (calls) => {
    await assert.rejects(() => richDb().upsert({ id: 9, name: "New", email: "ada@x" }), DuplicateKeyError);
    await assert.rejects(() => richDb().upsert({ id: 1, email: "linus@x" }), DuplicateKeyError);
    assert.ok(!calls.some((c) => c.url.includes(":append") || c.url.endsWith("/values:batchUpdate")));
    assert.equal(await richDb().upsert({ id: 1, email: "ada@x", plan: "pro" }), "updated");
  });
});

test("_sheetGid throws NotFoundError and refreshes the live gid before destructive deletes", async () => {
  await withSheets({ ...richMock, tabs: [{ sheetId: 42, title: "OtherTab" }] }, async (calls) => {
    await assert.rejects(
      () => richDb().delete({ id: 1 }),
      (e: unknown) => e instanceof NotFoundError && /OtherTab/.test((e as Error).message),
    );
    assert.ok(!calls.some((c) => c.url.endsWith(`${SID}:batchUpdate`)));
  });

  await withSheets(richMock, async (calls) => {
    const manager = richDb();
    assert.equal(await manager.delete({ id: 1 }), 1);
    assert.equal(await manager.delete({ id: 1 }), 1);
    assert.equal(calls.filter((c) => c.url.includes("?fields=sheets.properties")).length, 2);
    const deletes = calls.filter((c) => c.url.endsWith(`${SID}:batchUpdate`));
    assert.equal(deletes.length, 2);
    assert.equal(deletes[0].body.requests[0].deleteDimension.range.sheetId, 42);
    assert.ok(manager.csvUrl.includes("gid=42"));
  });
});

test("read applies all ten filter operators with null-safe semantics", async () => {
  const cases: Array<[Record<string, unknown>, number[]]> = [
    [{ age: { $eq: 36 } }, [1]],
    [{ age: { $ne: 36 } }, [2, 3]],
    [{ age: { $gt: 30 } }, [1, 3]],
    [{ age: { $gte: 36 } }, [1, 3]],
    [{ age: { $lt: 36 } }, [2]],
    [{ age: { $lte: 30 } }, [2]],
    [{ age: { $in: [30, 40] } }, [2, 3]],
    [{ age: { $nin: [30, 40] } }, [1]],
    [{ note: { $contains: "world" } }, [1, 3]],
    [{ note: { $regex: "^hello" } }, [1]],
    [{ note: { $regex: /^hello/ } }, [1]],
    [{ nullfield: { $contains: "null" } }, []],
    [{ nullfield: { $regex: "^null$" } }, []],
    [{ note: { $contains: null } }, []],
    [{ note: { $regex: null } }, []],
    [{ nullfield: { $gt: "a" } }, []],
    [{ meta: { $eq: { a: 1, b: 2 } } }, [1, 2]],
  ];
  await withSheets(richMock, async () => {
    for (const [filters, expected] of cases) {
      assert.deepEqual((await richDb().read(filters)).map((r) => r.id), expected, JSON.stringify(filters));
    }
  });
});

test("object equality filters are key-order insensitive and invalid operators are rejected", async () => {
  await withSheets(richMock, async () => {
    assert.deepEqual((await richDb().read({ meta: { b: 2, a: 1 } })).map((r) => r.id), [1, 2]);
    await assert.rejects(() => richDb().read({ note: { $regex: "[" } }), ValidationError);
    await assert.rejects(() => richDb().read({ note: { $bogus: "x" } }), /Unknown filter operator/);
  });
});

test("query forwards SQL and the tab to gviz", async () => {
  await withSheets(richMock, async (calls) => {
    assert.equal((await richDb().query("SELECT A, D WHERE D = 'pro' ORDER BY A")).length, 3);
    const url = new URL(calls.find((c) => c.url.includes("/gviz/tq"))!.url);
    assert.equal(url.searchParams.get("tq"), "SELECT A, D WHERE D = 'pro' ORDER BY A");
    assert.equal(url.searchParams.get("sheet"), "users");
  });
});

test("watch never yields rows read after abort", async () => {
  const controller = new AbortController();
  let respond!: (resp: Response) => void;
  const mock = captureFetch(() => new Promise<Response>((resolve) => (respond = resolve)));
  try {
    const it = richDb().watch({ signal: controller.signal, interval: 1 });
    const first = it.next();
    await new Promise((r) => setImmediate(r));
    controller.abort();
    respond(new Response(gvizPayload(RICH_HEADERS, RICH_GVIZ_ROWS), { status: 200 }));
    assert.equal((await first).done, true);
  } finally {
    mock.restore();
  }
});

test("watch ends cleanly when abort interrupts the underlying fetch", async () => {
  const controller = new AbortController();
  const mock = captureFetch((_, init) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }),
  );
  try {
    const it = richDb().watch({ signal: controller.signal, interval: 1 });
    const first = it.next();
    await new Promise((r) => setImmediate(r));
    controller.abort();
    assert.equal((await first).done, true);
  } finally {
    mock.restore();
  }
});

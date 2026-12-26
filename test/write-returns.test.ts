import assert from "node:assert/strict";
import { test } from "node:test";

import { connect } from "../src/index.ts";
import type { StandardSchemaV1 } from "../src/index.ts";
import { appendCalls, gvizPayload, makeSchema, sheetFor, userSchema, withSheets, SID } from "./helpers.ts";

const schema = () =>
  makeSchema({
    id: { type: "integer", primaryKey: true },
    name: { type: "string" },
    plan: { type: "string", default: "free" },
    age: { type: "integer" },
    active: { type: "boolean" },
    born: { type: "date" },
    seenAt: { type: "datetime" },
    meta: { type: "json" },
  });

test("insert() returns the stored row in the shape read() gives it back", async () => {
  // The live tab has its columns in another order, one added by hand and one without a header.
  const headers = ["name", "id", "notes", "", "plan", "age", "active", "born", "seenAt", "meta"];
  await withSheets({ grid: [headers] }, async (calls) => {
    const row = await sheetFor(schema()).insert({
      id: "7",
      name: "",
      active: "yes",
      born: new Date("2024-01-15T12:00:00Z"),
      seenAt: new Date("2024-01-15T12:30:00Z"),
      meta: { a: [1] },
    } as any);
    assert.deepEqual(row, {
      name: null,
      id: 7,
      notes: null,
      plan: "free",
      age: null,
      active: true,
      born: "2024-01-15",
      seenAt: "2024-01-15T12:30:00.000Z",
      meta: { a: [1] },
    });
    assert.deepEqual(Object.keys(row), headers.filter(Boolean));

    // What Google would answer for the cells just written.
    const cells = appendCalls(calls)[0]!.body.values[0] as unknown[];
    const labelled = headers.flatMap((h, i) => (h ? [[h, cells[i] === "" ? null : cells[i]] as const] : []));
    const gviz = gvizPayload(labelled.map(([h]) => h), [labelled.map(([, v]) => v)]);
    await withSheets({ gvizText: gviz }, async () => {
      assert.deepEqual(await sheetFor(schema()).read(), [row]);
    });
  });
});

test("insert() returns the row without extra requests, adding columns it needs", async () => {
  await withSheets({}, async (calls) => {
    assert.deepEqual(await sheetFor(userSchema()).insert({ id: 2, name: "Linus" }), { id: 2, name: "Linus", plan: "free" });
    assert.equal(calls.length, 2); // the grid read and the append, as before
  });
  await withSheets({ grid: [] }, async () => {
    assert.deepEqual(await sheetFor(userSchema()).insert({ id: 1, name: "Ada" }), { id: 1, name: "Ada", plan: "free" });
  });
});

test("insert() on a schemaless sheet keeps numbers and booleans", async () => {
  const db = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet();
  await withSheets({ grid: [["id", "city"]], tabs: [{ sheetId: 0, title: "Sheet1" }] }, async () => {
    assert.deepEqual(await db.insert({ id: 2, active: false, tags: null }), { id: 2, city: null, active: false, tags: null });
  });
});

test("insert() returns what the validator makes of the stored row", async () => {
  const validator: StandardSchemaV1<any, any> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v: any) => ({ value: { ...v, label: `${v.id}:${v.name}` } }),
    },
  };
  await withSheets({ grid: [["id", "name", "plan"]] }, async () => {
    const db = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(userSchema(), { validator });
    assert.equal((await db.insert({ id: 2, name: "Linus" }) as any).label, "2:Linus");
  });
});

test("insert() still resolves when the validator rejects the row it has just written", async () => {
  // Accepts the input once, then rejects: a throw here would invite a retry and a second row.
  let calls = 0;
  const validator: StandardSchemaV1<any, any> = {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (v: any) => (calls++ ? { issues: [{ message: "no" }] } : { value: v }),
    },
  };
  await withSheets({ grid: [["id", "name", "plan"]] }, async (requests) => {
    const db = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(userSchema(), { validator });
    assert.deepEqual(await db.insert({ id: 2, name: "Linus" }), { id: 2, name: "Linus", plan: "free" });
    assert.equal(appendCalls(requests).length, 1);
  });
});

test("bulkInsert() still returns the count", async () => {
  await withSheets({}, async () => {
    assert.equal(await sheetFor(userSchema()).bulkInsert([{ id: 2, name: "Linus" }]), 1);
    assert.equal(await sheetFor(userSchema()).bulkInsert([]), 0);
  });
});

test("a function default is called once per inserted row and only when the value is missing", async () => {
  let n = 0;
  const ids = makeSchema({
    id: { type: "string", primaryKey: true, default: () => `id-${++n}` },
    name: { type: "string" },
  });
  const grid = [["id", "name"], ["a", "Ada"]];
  await withSheets({ grid }, async (calls) => {
    const db = sheetFor(ids);
    assert.equal((await db.insert({ name: "one" })).id, "id-1");
    await db.bulkInsert([{ name: "two" }, { id: "mine", name: "three" }, { name: "four" }]);
    assert.deepEqual(appendCalls(calls)[1]!.body.values, [["id-2", "two"], ["mine", "three"], ["id-3", "four"]]);
    assert.equal(n, 3);
    await db.update({ id: "a" }, { name: "Ada2" });
    await db.upsert({ id: "a", name: "Ada3" });
    assert.equal(n, 3); // updates never take a default
    await db.upsert({ id: "new", name: "five" });
    assert.equal(n, 3);
  });
});

test("a function default for another field fills upsert() inserts", async () => {
  let n = 0;
  const s = makeSchema({ id: { type: "integer", primaryKey: true }, token: { type: "string", default: () => `t${++n}` } });
  await withSheets({ grid: [["id", "token"], [1, "old"]] }, async (calls) => {
    assert.deepEqual(await sheetFor(s).bulkUpsert([{ id: 1 }, { id: 2 }, { id: 3 }]), { inserted: 2, updated: 1 });
    assert.deepEqual(appendCalls(calls)[0]!.body.values, [[2, "t1"], [3, "t2"]]);
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { ValidationError } from "../src/errors.ts";
import { connect } from "../src/index.ts";
import { PEOPLE_GVIZ_ROWS, PEOPLE_MOCK, SID, authorizations, makeSchema, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const db = () => sheetFor(peopleSchema());

test("columns returns live letters for every named column on the linked tab", async () => {
  const url = `https://docs.google.com/spreadsheets/d/${SID}/edit#gid=123`;
  const sheet = connect(url).sheet();
  const headers = ["name", "", "id", "name"];
  await withSheets({ headers }, async (calls) => {
    assert.deepEqual(await sheet.columns(), [
      { name: "name", letter: "A" },
      { name: "id", letter: "C" },
      { name: "name", letter: "D" },
    ]);
    assert.equal(new URL(calls[0].url).searchParams.get("gid"), "123");
    headers.splice(0, headers.length, "id");
    assert.deepEqual(await sheet.columns(), [{ name: "id", letter: "A" }]);
    assert.deepEqual(await sheetFor(peopleSchema(), undefined, url).columns(), [{ name: "id", letter: "A" }]);
    assert.equal(new URL(calls[2].url).searchParams.get("sheet"), "users");
    assert.deepEqual(authorizations(calls), [undefined, undefined, "Bearer TOK"]);
  });
});

test("read supports sort, offset, limit, and projection; invalid options fail before network", async () => {
  const manager = db();
  await withSheets(PEOPLE_MOCK, async (calls) => {
    assert.deepEqual(await manager.read(undefined, { limit: 0 }), []);
    assert.equal(calls.length, 0);
    assert.deepEqual(await manager.read(undefined, { sort: "-age", offset: 1, limit: 1, fields: ["name", "age"] }), [
      { name: "Ada", age: 36 },
    ]);
    assert.deepEqual((await manager.read(undefined, { sort: ["active", "-age"] })).map((r) => r.id), [2, 3, 1]);
    assert.deepEqual((await manager.read(undefined, { fields: ["id"] })).map((r) => Object.keys(r)), [["id"], ["id"], ["id"]]);
    const before = calls.length;
    for (const opts of [
      { limit: -1 },
      { offset: 0.5 },
      { sort: "missing" },
      { fields: ["missing"] },
      { sort: ["age", "missing"] },
      { fields: 3 as any },
    ]) {
      await assert.rejects(() => manager.read(undefined, opts as any), ValidationError);
    }
    assert.equal(calls.length, before);
  });
});

test("read keeps nulls last when descending and accepts a single-field projection", async () => {
  const rowsWithNull = [...PEOPLE_GVIZ_ROWS, [4, "Null", null, true, null, null, "null@x"]];
  await withSheets({ ...PEOPLE_MOCK, gvizRows: rowsWithNull }, async () => {
    const manager = db();
    assert.deepEqual((await manager.read(undefined, { sort: "-age" })).map((r) => r.id), [3, 1, 2, 4]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: "id" as any }), [{ id: 1 }]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: [] }), [{}]);
  });
});

test("get, findOne, and count are ergonomic reads with key coercion", async () => {
  const manager = db();
  await withSheets(PEOPLE_MOCK, async () => {
    assert.equal((await manager.get(1))?.name, "Ada");
    assert.equal((await manager.get("2"))?.name, "Linus");
    assert.equal(await manager.get(99), null);
    assert.equal((await manager.findOne({ age: { $gt: 35 } }))?.name, "Ada");
    assert.equal(await manager.findOne({ age: 99 }), null);
    assert.equal(await manager.count(), 3);
    assert.equal(await manager.count({ active: true }), 2);
    assert.equal((await manager.get("ada@x", { key: "email" }))?.id, 1);
  });
});

test("get requires a primary key or an explicit valid key", async () => {
  const manager = sheetFor(makeSchema({ name: { type: "string" } }));
  await assert.rejects(() => manager.get("Ada"), ValidationError);
  await assert.rejects(() => manager.get("Ada", { key: "missing" }), ValidationError);
});

test("an unfiltered read asks Google for no more rows than its limit", async () => {
  const sql = async (read: (manager: ReturnType<typeof db>) => Promise<unknown>, manager = db()) =>
    withSheets(PEOPLE_MOCK, async (calls) => {
      await read(manager);
      return new URL(calls[0].url).searchParams.get("tq");
    });
  assert.equal(await sql((m) => m.read(undefined, { limit: 2 })), "SELECT * LIMIT 2");
  assert.equal(await sql((m) => m.read({}, { limit: 2, offset: 1 })), "SELECT * LIMIT 3");
  for (const read of [
    (m: ReturnType<typeof db>) => m.read({ id: 1 }, { limit: 2 }),
    (m: ReturnType<typeof db>) => m.read(undefined, { limit: 2, sort: "age" }),
    (m: ReturnType<typeof db>) => m.read(undefined, { limit: Number.MAX_SAFE_INTEGER }),
    (m: ReturnType<typeof db>) => m.read(undefined, { offset: 1 }),
  ]) {
    assert.equal(await sql(read), "SELECT *");
  }
  const validated = db().setValidator({ "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } });
  assert.equal(await sql((m) => m.read(undefined, { limit: 2 }), validated), "SELECT *");
  await withSheets(PEOPLE_MOCK, async () => {
    assert.deepEqual((await db().read(undefined, { limit: 1, offset: 1 })).map((r) => r.id), [2]);
  });
});

test("values that sort alike fall through to the next sort term", async () => {
  const schemaless = connect(SID).sheet();
  const gvizRows = [[1, "c"], ["1", "a"], [1, "b"]];
  await withSheets({ headers: ["code", "name"], gvizRows }, async () => {
    const names = async (sort: string[]) => (await schemaless.read(undefined, { sort })).map((r) => r.name);
    assert.deepEqual(await names(["code", "name"]), ["a", "b", "c"]);
    assert.deepEqual(await names(["-code", "name"]), ["a", "b", "c"]);
  });
});

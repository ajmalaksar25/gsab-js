import assert from "node:assert/strict";
import { test } from "node:test";

import { connect } from "../src/index.ts";
import { ValidationError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";
import { PEOPLE_GRID, PEOPLE_GVIZ_ROWS, PEOPLE_HEADERS, SID, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const mock = { grid: PEOPLE_GRID, headers: PEOPLE_HEADERS, gvizRows: PEOPLE_GVIZ_ROWS };
const db = () => sheetFor(peopleSchema());

test("read supports sort, offset, limit, and projection; invalid options fail before network", async () => {
  const manager = db();
  await withSheets(mock, async (calls) => {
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
  await withSheets({ ...mock, gvizRows: rowsWithNull }, async () => {
    const manager = db();
    assert.deepEqual((await manager.read(undefined, { sort: "-age" })).map((r) => r.id), [3, 1, 2, 4]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: "id" as any }), [{ id: 1 }]);
    assert.deepEqual(await manager.read(undefined, { limit: 1, fields: [] }), [{}]);
  });
});

test("get, findOne, and count are ergonomic reads with key coercion", async () => {
  const manager = db();
  await withSheets(mock, async () => {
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
  const noKey = new Schema({ name: "users", fields: { name: { type: "string" } } });
  const manager = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(noKey);
  await assert.rejects(() => manager.get("Ada"), ValidationError);
  await assert.rejects(() => manager.get("Ada", { key: "missing" }), ValidationError);
});

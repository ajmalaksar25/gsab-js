import assert from "node:assert/strict";
import { test } from "node:test";

import { DuplicateKeyError, ValidationError } from "../src/errors.ts";
import { appendCalls, cellBatches, gvizPayload, makeSchema, sheetFor, withSheets } from "./helpers.ts";

const dailySchema = () => makeSchema({ day: { type: "date", primaryKey: true }, visits: { type: "integer" } }, "daily");
const day = new Date("2024-01-15T00:00:00Z");
const DAILY = {
  grid: [["day", "visits"], ["2024-01-15", 1]],
  gvizRows: [["2024-01-15", 1]],
  tabs: [{ sheetId: 1, title: "daily" }],
};

test("a Date finds the row its own write stored", async () => {
  await withSheets(DAILY, async (calls) => {
    const db = sheetFor(dailySchema());
    assert.equal(await db.upsert({ day, visits: 2 }), "updated");
    assert.equal(cellBatches(calls).length, 1);
    await assert.rejects(() => db.insert({ day, visits: 3 }), DuplicateKeyError);
    assert.equal(appendCalls(calls).length, 0);
    assert.deepEqual(await db.get(day), { day: "2024-01-15", visits: 1 });
    assert.equal(await db.delete({ day }), 1);
    assert.deepEqual(await db.read({ day: new Date(Number.NaN) }), []);
  });
});

test("filters match every row they describe and nothing else", async () => {
  const schema = makeSchema({ id: { type: "integer" }, name: { type: "string" }, active: { type: "boolean" } });
  const rows = [[1, "ab", false], [2, "ab", true], [3, "ab", false], [0, "ab", false]];
  const mock = { grid: [schema.fieldNames, ...rows], gvizText: gvizPayload(schema.fieldNames, rows) };
  const cases: Array<[Record<string, unknown>, unknown[]]> = [
    [{ name: { $regex: /ab/g } }, [1, 2, 3, 0]],
    [{ id: { $lt: 2.5 } }, [1, 2, 0]],
    [{ id: { $gte: 2.5 } }, [3]],
    [{ id: 1.5 }, []],
    [{ id: { $in: [1.5, "2"] } }, [2]],
    [{ id: "abc" }, []],
    [{ id: " " }, []],
    [{ active: "maybe" }, []],
    [{ active: { $in: ["maybe", "TRUE"] } }, [2]],
  ];
  await withSheets(mock, async () => {
    const db = sheetFor(schema);
    for (const [filters, ids] of cases) {
      assert.deepEqual((await db.read(filters)).map((r) => r.id), ids, JSON.stringify(filters));
      assert.equal(await db.delete(filters), ids.length, JSON.stringify(filters));
    }
  });
});

test("a fraction typed into an integer column does not match the integer below it", async () => {
  await withSheets({ grid: [["day", "visits"], ["2024-01-15", 2.5]], tabs: DAILY.tabs }, async () => {
    assert.equal(await sheetFor(dailySchema()).update({ visits: 2 }, { visits: 9 }), 0);
  });
});

test("a bad operator or pattern throws only when a row reaches it", async () => {
  const schema = makeSchema({ id: { type: "integer" }, name: { type: "string" } });
  const db = sheetFor(schema);
  const bad = [{ name: { $bogus: 1 } }, { name: { $regex: "[" } }];
  await withSheets({ headers: schema.fieldNames, gvizRows: [] }, async () => {
    for (const filters of bad) assert.deepEqual(await db.read(filters), []);
  });
  await withSheets({ headers: schema.fieldNames, gvizRows: [[1, "Ada"], [2, null]] }, async () => {
    for (const filters of bad) {
      assert.deepEqual(await db.read({ id: 9, ...filters }), []);
      await assert.rejects(() => db.read(filters), ValidationError);
    }
    assert.deepEqual(await db.read({ id: 2, name: { $regex: "[" } }), []);
  });
});

test("$in and $nin match objects by content and never match NaN", async () => {
  const schema = makeSchema({ id: { type: "integer" }, score: { type: "float" }, meta: { type: "json" } });
  const grid = [schema.fieldNames, [1, "n/a", '{"a":1,"b":2}'], [2, 5, "[1,2]"]];
  await withSheets({ grid }, async () => {
    const db = sheetFor(schema);
    const count = (filters: Record<string, unknown>) => db.update(filters, { score: 1 });
    assert.equal(await count({ meta: { $in: [{ b: 2, a: 1 }] } }), 1);
    assert.equal(await count({ meta: { $nin: [[1, 2], { b: 2, a: 1 }] } }), 0);
    assert.equal(await count({ score: { $in: [Number.NaN] } }), 0);
    assert.equal(await count({ score: { $nin: [Number.NaN] } }), 2);
    assert.equal(await count({ id: { $nin: 1 } }), 0);
  });
});

test("an empty string matches blank cells, whatever the column type", async () => {
  const schema = makeSchema({ id: { type: "integer" }, name: { type: "string" }, active: { type: "boolean" } });
  const rows = [[1, "ab", false], [2, null, null], [null, "c", true]];
  await withSheets({ gvizText: gvizPayload(schema.fieldNames, rows) }, async () => {
    const db = sheetFor(schema);
    assert.deepEqual((await db.read({ name: "" })).map((r) => r.id), [2]);
    assert.deepEqual((await db.read({ active: "" })).map((r) => r.id), [2]);
    assert.deepEqual((await db.read({ id: "" })).map((r) => r.name), ["c"]);
  });
});

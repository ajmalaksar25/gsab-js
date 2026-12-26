import assert from "node:assert/strict";
import { test } from "node:test";

import { DuplicateKeyError } from "../src/errors.ts";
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

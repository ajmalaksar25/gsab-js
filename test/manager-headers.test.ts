import assert from "node:assert/strict";
import { test } from "node:test";

import { connect } from "../src/index.ts";
import { SID, appendCalls, cellBatches, makeSchema, sheetFor, userSchema, wideSchema, withSheets } from "./helpers.ts";
import type { Call } from "./helpers.ts";

const db = () => sheetFor(userSchema());
const headerWrites = (calls: Call[]) =>
  calls.filter((c) => c.method === "PUT").map((c) => [decodeURIComponent(c.url).match(/values\/(.*)\?/)![1], c.body.values[0]]);

test("the first write to a blank tab writes the schema header before the row", async () => {
  for (const grid of [[], [[], [7, "Below", "pro"]]]) {
    await withSheets({ grid }, async (calls) => {
      await db().insert({ id: 1, name: "Ada" });
      assert.deepEqual(headerWrites(calls), [["'users'!A1:C1", ["id", "name", "plan"]]]);
      assert.deepEqual(appendCalls(calls)[0]!.body.values, [[1, "Ada", "free"]]);
      assert.ok(calls.findIndex((c) => c.method === "PUT") < calls.findIndex((c) => c.url.includes(":append")));
    });
  }
});

test("ensureTab writes the header of an existing blank tab and leaves a live one alone", async () => {
  await withSheets({ grid: [] }, async (calls) => {
    assert.equal(await db().ensureTab(), 42);
    assert.deepEqual(headerWrites(calls), [["'users'!A1:C1", ["id", "name", "plan"]]]);
  });
  await withSheets({}, async (calls) => {
    assert.equal(await db().ensureTab(), 42);
    assert.deepEqual(headerWrites(calls), []);
  });
});

test("a schema field missing from the live header gets a new column on the right", async () => {
  // Reordered header, and a data column nobody labelled: neither may receive the new field.
  const grid = [["name", "id"], ["Ada", 1, "a loose note"]];
  await withSheets({ grid }, async (calls) => {
    assert.equal(await db().update({ id: 1 }, { plan: "pro" }), 1);
    assert.deepEqual(headerWrites(calls), [["'users'!D1:D1", ["plan"]]]);
    assert.deepEqual(cellBatches(calls)[0]!.body.data, [{ range: "'users'!D2", values: [["pro"]] }]);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "PUT", "POST"]); // the tab is read once
  });
  await withSheets({ grid }, async (calls) => {
    assert.deepEqual(await db().bulkUpsert([{ id: 1, plan: "pro" }, { id: 2, name: "Linus" }]), { inserted: 1, updated: 1 });
    assert.deepEqual(cellBatches(calls)[0]!.body.data.map((d: any) => d.range), ["'users'!B2", "'users'!D2"]);
    assert.deepEqual(appendCalls(calls)[0]!.body.values, [["Linus", 2, "", "free"]]);
  });
  await withSheets({ grid }, async (calls) => {
    const keyless = sheetFor(makeSchema({ id: { type: "integer" }, name: { type: "string" }, plan: { type: "string" } }));
    await keyless.insert({ id: 2, name: "Linus", plan: "team" });
    assert.deepEqual(headerWrites(calls), [["'users'!D1:D1", ["plan"]]]);
    assert.deepEqual(appendCalls(calls)[0]!.body.values, [["Linus", 2, "", "team"]]);
  });
});

test("createSheet sizes the grid for schemas beyond column Z", async () => {
  await withSheets({}, async (calls) => {
    await connect({ auth: { getToken: async () => "TOK" } }).sheet(wideSchema("wide", 30)).createSheet("Wide");
    assert.deepEqual(calls[0]!.body.sheets, [{ properties: { title: "wide", gridProperties: { columnCount: 32 } } }]);
  });
});

test("schemaless writes find the rows reads return, keep cell types, and use the first tab", async () => {
  const schemaless = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet();
  const tabs = [{ sheetId: 5, title: "people" }, { sheetId: 6, title: "Sheet1" }];
  await withSheets({ tabs, grid: [["id", "age", "active"], [1, 30, true]] }, async (calls) => {
    assert.equal(await schemaless.update({ id: 1 }, { age: 31 }), 1);
    assert.deepEqual(cellBatches(calls)[0]!.body.data, [{ range: "'people'!B2", values: [[31]] }]);
    await schemaless.insert({ id: 2, age: 40, active: false, city: "Pune" });
    assert.deepEqual(headerWrites(calls), [["'people'!D1:D1", ["city"]]]);
    assert.deepEqual(appendCalls(calls)[0]!.body.values, [[2, 40, false, "Pune"]]);
    assert.equal(await schemaless.delete({ id: 1 }), 1);
    assert.equal(calls.at(-1)!.body.requests[0].deleteDimension.range.sheetId, 5);
  });
});

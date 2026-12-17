import assert from "node:assert/strict";
import { test } from "node:test";

import { DuplicateKeyError, ValidationError } from "../src/errors.ts";
import { PEOPLE_GRID, PEOPLE_GVIZ_ROWS, PEOPLE_HEADERS, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const mock = { grid: PEOPLE_GRID, headers: PEOPLE_HEADERS, gvizRows: PEOPLE_GVIZ_ROWS };
const db = () => sheetFor(peopleSchema());

test("bulkUpsert reads once, appends inserts, batch-updates cells, and applies last write per key", async () => {
  await withSheets(mock, async (calls) => {
    const result = await db().bulkUpsert([
      { id: 1, name: "first duplicate name" },
      { id: 1, name: "Ada Lovelace", age: 37 },
      { id: 9, name: "New", email: "new@x" },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 1 });
    assert.equal(calls.filter((c) => c.url.includes("/values/") && c.method === "GET").length, 1);
    assert.deepEqual(calls.find((c) => c.url.includes(":append"))!.body.values, [[9, "New", "", "", "", "", "new@x"]]);
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"))!;
    assert.deepEqual(batch.body.data.map((d: any) => d.range), ["'users'!A2", "'users'!B2", "'users'!C2"]);
    assert.deepEqual(batch.body.data[1].values, [["Ada Lovelace"]]);
  });
});

test("bulkUpsert rejects existing and intra-batch unique conflicts before writing", async () => {
  await withSheets(mock, async (calls) => {
    await assert.rejects(() => db().bulkUpsert([{ id: 9, name: "New", email: "ada@x" }]), DuplicateKeyError);
    await assert.rejects(
      () => db().bulkUpsert([
        { id: 9, name: "One", email: "same@x" },
        { id: 10, name: "Two", email: "same@x" },
      ]),
      DuplicateKeyError,
    );
    await assert.rejects(() => db().bulkUpsert([{ id: 1, email: "linus@x" }]), DuplicateKeyError);
    assert.ok(!calls.some((c) => c.url.includes(":append") || c.url.endsWith("/values:batchUpdate")));
    assert.deepEqual(await db().bulkUpsert([{ id: 1, email: "changed@x" }]), { inserted: 0, updated: 1 });
  });
});

test("bulkUpsert unique checks use row-level final states without false positives", async () => {
  const duplicateEmailGrid = [
    PEOPLE_HEADERS,
    ["1", "Ada", "36", "true", "1988-12-10", "2024-01-01T10:00:00", "same@x"],
    ["2", "Linus", "30", "false", "1994-01-01", "2024-01-02T10:00:00", "same@x"],
    ["3", "Grace", "40", "true", "1984-01-01", "2024-01-03T10:00:00", "grace@x"],
  ];
  const duplicated = { ...mock, grid: duplicateEmailGrid };
  await withSheets(duplicated, async () => {
    assert.deepEqual(await db().bulkUpsert([{ id: 3, age: 41 }]), { inserted: 0, updated: 1 });
  });
  await withSheets(duplicated, async () => {
    await assert.rejects(() => db().bulkUpsert([{ id: 1, email: "same@x" }]), DuplicateKeyError);
    await assert.rejects(
      () => db().bulkUpsert([
        { id: 1, email: "new@x" },
        { id: 9, name: "New", email: "same@x" },
      ]),
      DuplicateKeyError,
    );
  });
  await withSheets(mock, async (calls) => {
    const result = await db().bulkUpsert([
      { id: 1, email: "changed@x" },
      { id: 9, name: "New", email: "ada@x" },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 1 });
    assert.ok(calls.some((c) => c.url.includes(":append")));
  });
});

test("bulkUpsert validates even overwritten duplicate-key records", async () => {
  await withSheets(mock, async () => {
    await assert.rejects(
      () => db().bulkUpsert([
        { id: 1, age: 3.5 },
        { id: 1, age: 37 },
      ]),
      ValidationError,
    );
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { DuplicateKeyError, ValidationError } from "../src/errors.ts";
import { connect } from "../src/index.ts";
import { cellBatches, PEOPLE_HEADERS, PEOPLE_MOCK, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const db = () => sheetFor(peopleSchema());

test("bulkUpsert reads once, appends inserts, batch-updates cells, and applies last write per key", async () => {
  await withSheets(PEOPLE_MOCK, async (calls) => {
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
  await withSheets(PEOPLE_MOCK, async (calls) => {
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
  const duplicated = { ...PEOPLE_MOCK, grid: duplicateEmailGrid };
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
  await withSheets(PEOPLE_MOCK, async (calls) => {
    const result = await db().bulkUpsert([
      { id: 1, email: "changed@x" },
      { id: 9, name: "New", email: "ada@x" },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 1 });
    assert.ok(calls.some((c) => c.url.includes(":append")));
  });
});

test("bulkUpsert validates even overwritten duplicate-key records", async () => {
  await withSheets(PEOPLE_MOCK, async () => {
    await assert.rejects(
      () => db().bulkUpsert([
        { id: 1, age: 3.5 },
        { id: 1, age: 37 },
      ]),
      ValidationError,
    );
  });
});

test("the first conflict in batch order is the one reported", async () => {
  await withSheets(PEOPLE_MOCK, async () => {
    const batch = [
      { id: 1, email: "linus@x" },
      { id: 8, name: "Eight", email: "grace@x" },
      { id: 9, name: "Nine", email: "linus2@x" },
    ];
    await assert.rejects(() => db().bulkUpsert(batch), { message: `Duplicate value for unique field 'email': "grace@x" already exists.` });
    batch[2].email = "linus@x";
    await assert.rejects(() => db().bulkUpsert(batch), {
      message: `Duplicate value for unique field 'email': "linus@x" appears more than once in this batch.`,
    });
    await assert.rejects(
      () => db().bulkInsert([{ id: 8, name: "A", email: "new@x" }, { id: 9, name: "B", email: "new@x" }, { id: 7, name: "C", email: "ada@x" }]),
      { message: `Duplicate value for unique field 'email': "new@x". Use upsert().` },
    );
  });
});

test("cells are updated before rows are appended, which could move them", async () => {
  await withSheets(PEOPLE_MOCK, async (calls) => {
    await db().bulkUpsert([{ id: 9, name: "New", email: "new@x" }, { id: 1, name: "Ada L" }]);
    const writes = calls.filter((c) => c.method === "POST").map((c) => (c.url.includes(":append") ? "append" : "update"));
    assert.deepEqual(writes, ["update", "append"]);
  });
});

test("a NaN key does not match a row whose key cell is blank", async () => {
  await withSheets({ grid: [["id", "name"], ["", "no id"]] }, async (calls) => {
    assert.equal(await connect({ spreadsheetId: "S", auth: { getToken: async () => "TOK" } }).sheet().upsert({ id: NaN, name: "New" }, { key: "id" }), "inserted");
    assert.equal(cellBatches(calls).length, 0);
  });
});

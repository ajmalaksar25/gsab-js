import assert from "node:assert/strict";
import { test } from "node:test";

import * as gsab from "../src/index.ts";
import { RICH_MOCK, SID, richSchema, sheetFor, userSchema, withSheets } from "./helpers.ts";

test("one stale match stops the entire update or delete before even a header write", async () => {
  const grid = [["id", "name"], [1, "Ada"], ["2", "Linus"], [], [3, "Grace"], [4, "Other"]];
  const db = sheetFor(userSchema());
  const filters = { id: { $lte: 3 } };
  const opts = { expect: { name: "Ada" } };
  for (const write of [
    () => db.update(filters, { plan: "team" }, opts),
    () => db.delete(filters, opts),
  ]) {
    await withSheets({ grid }, async (calls) => {
      await assert.rejects(write, (error) => {
        assert.ok(error instanceof gsab.ConflictError);
        assert.ok(error instanceof gsab.GSABError);
        assert.match(error.message, /re-read.*try again/i);
        assert.doesNotMatch(error.message, /Ada|Linus|Grace/);
        assert.deepEqual(error.conflicts, [{ id: 2, name: "Linus" }, { id: 3, name: "Grace" }]);
        return true;
      });
      assert.deepEqual(calls.map((c) => c.method), ["GET"]);
    });
  }
});

test("expect compares typed values and empty cells in the existing read", async () => {
  const db = sheetFor(richSchema(), new gsab.AccessPolicy({ confirmDestructive: true }));
  const expect = { age: "36", active: "yes", meta: { b: 2, a: 1 }, nick: null };
  await withSheets(RICH_MOCK, async (calls) => {
    assert.equal(await db.update({ id: 1 }, { age: 37 }, { expect }), 1);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "POST"]);
    calls.length = 0;
    assert.equal(await db.delete({ id: 1 }, { confirm: true, expect }), 1);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "POST"]);
    calls.length = 0;
    await assert.rejects(db.update({ id: 2 }, { age: 31 }, { expect: { age: 30, nick: null } }), gsab.ConflictError);
    assert.equal(await db.update({ id: 99 }, { age: 37 }, { expect }), 0);
    assert.equal(await db.delete({ id: 99 }, { confirm: true, expect }), 0);
    assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "GET"]);
  });
});

test("expect uses the values passed at save time even if the caller edits them during the read", async () => {
  await withSheets({}, async (calls) => {
    const expect = { plan: "free" };
    const save = sheetFor(userSchema()).update({ id: 1 }, { plan: "team" }, { expect });
    expect.plan = "pro";
    await assert.rejects(save, gsab.ConflictError);
    assert.deepEqual(calls.map((c) => c.method), ["GET"]);
  });
});

test("expect compares JSON literally even when it resembles a filter operator", async () => {
  const db = sheetFor(richSchema());
  await withSheets(RICH_MOCK, async (calls) => {
    await assert.rejects(db.delete({ id: 1 }, { expect: { meta: { $ne: null } } }), gsab.ConflictError);
    assert.equal(calls.length, 1);
  });
});

test("empty or unknown expectations fail before a request with a schema", async () => {
  const db = sheetFor(userSchema());
  await withSheets({}, async (calls) => {
    for (const expect of [{}, { naem: "Ada" }]) {
      await assert.rejects(db.update({ id: 1 }, { name: "A" }, { expect }), gsab.ValidationError);
      await assert.rejects(db.delete({ id: 1 }, { expect }), gsab.ValidationError);
    }
    assert.equal(calls.length, 0);
  });
});

test("without a schema, expect checks the live headers and cell values", async () => {
  const db = gsab.connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet();
  await withSheets({}, async (calls) => {
    await assert.rejects(db.delete({ id: "1" }, { expect: { naem: null } }), gsab.ValidationError);
    await assert.rejects(db.update({ id: "1" }, { plan: "team" }, { expect: { plan: "free" } }), gsab.ConflictError);
    assert.ok(calls.every((c) => c.method === "GET"));
  });
});

test("a blank cell read through a validator is not a conflict", async () => {
  const identity: any = { "~standard": { version: 1, vendor: "test", validate: (value: unknown) => ({ value }) } };
  await withSheets(RICH_MOCK, async () => {
    const db = sheetFor(richSchema()).setValidator(identity);
    const row: any = (await db.read())[1];
    assert.equal(row.nullfield, "");
    assert.equal(await db.update({ id: row.id }, { nick: "new" }, { expect: { nullfield: row.nullfield } }), 1);
  });
});

test("an inherited property name is an unknown expectation", async () => {
  const expect = JSON.parse('{"__proto__": {}}');
  await withSheets({ grid: [["id"], [1]] }, async (calls) => {
    await assert.rejects(gsab.connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet().delete({ id: 1 }, { expect }), gsab.ValidationError);
    assert.ok(calls.every((call) => call.method === "GET" || call.method === undefined));
  });
});

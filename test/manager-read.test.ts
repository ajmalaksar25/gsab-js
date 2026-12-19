import assert from "node:assert/strict";
import { test } from "node:test";

import { ValidationError } from "../src/errors.ts";
import { PEOPLE_GVIZ_ROWS, PEOPLE_MOCK, gvizPayload, makeSchema, peopleSchema, sheetFor, userSchema, withSheets } from "./helpers.ts";

const db = () => sheetFor(peopleSchema());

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

test("watch yields the initial rows, then added/updated/removed keyed on the primary key", async () => {
  const headers = ["id", "name", "plan"];
  const polls = [
    [[1, "Ada", "free"], [2, "Bob", "free"]],
    [[1, "Ada", "free"], [2, "Bob", "free"]],
    [[1, "Ada", "pro"], [3, "Linus", "free"]],
  ];
  let poll = 0;
  const route = (u: string) =>
    u.includes("/gviz/tq") ? new Response(gvizPayload(headers, polls[Math.min(poll++, polls.length - 1)]!)) : undefined;
  await withSheets({ route }, async () => {
    const changes = [];
    for await (const change of sheetFor(userSchema()).watch({ interval: 0 })) {
      changes.push(change);
      if (changes.length === 2) break;
    }
    assert.deepEqual(changes, [
      { added: [{ id: 1, name: "Ada", plan: "free" }, { id: 2, name: "Bob", plan: "free" }], updated: [], removed: [] },
      {
        added: [{ id: 3, name: "Linus", plan: "free" }],
        updated: [{ id: 1, name: "Ada", plan: "pro" }],
        removed: [{ id: 2, name: "Bob", plan: "free" }],
      },
    ]);
  });
});

test("aborting watch ends the generator during its sleep", async () => {
  await withSheets({ gvizRows: [[1, "Ada", "free"]] }, async () => {
    const controller = new AbortController();
    const changes = sheetFor(userSchema()).watch({ interval: 60_000, signal: controller.signal });
    assert.equal((await changes.next()).done, false);
    const next = changes.next();
    controller.abort();
    assert.deepEqual(await next, { done: true, value: undefined });
  });
});

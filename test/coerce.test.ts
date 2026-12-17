import assert from "node:assert/strict";
import { test } from "node:test";

import { coerceRows, fromCell, recordToRow, rowToRecord, toCell, valuesEqual } from "../src/coerce.ts";
import { Schema } from "../src/schema.ts";

const schema = new Schema({
  name: "t",
  fields: {
    id: { type: "integer", primaryKey: true },
    price: { type: "float" },
    active: { type: "boolean" },
    meta: { type: "json" },
    name: { type: "string" },
  },
});

test("toCell coerces by field type", () => {
  assert.equal(toCell(3.9, "integer"), 3);
  assert.equal(toCell("2.5", "float"), 2.5);
  assert.equal(toCell(1, "boolean"), true);
  assert.equal(toCell({ a: 1 }, "json"), '{"a":1}');
  assert.equal(toCell(null, "string"), "");
  assert.equal(toCell(undefined, "integer"), "");
});

test("toCell parses string booleans symmetrically with fromCell", () => {
  assert.equal(toCell("false", "boolean"), false); // NOT Boolean("false") === true
  assert.equal(toCell("true", "boolean"), true);
  assert.equal(toCell("0", "boolean"), false);
  assert.equal(toCell(true, "boolean"), true);
});

test("fromCell reverses, tolerating string cells from values.get", () => {
  assert.equal(fromCell("3", "integer"), 3);
  assert.equal(fromCell("TRUE", "boolean"), true);
  assert.equal(fromCell(false, "boolean"), false);
  assert.deepEqual(fromCell('{"a":1}', "json"), { a: 1 });
  assert.equal(fromCell("", "string"), null);
  assert.equal(fromCell("oops{", "json"), "oops{"); // bad JSON falls back to the raw string
});

test("recordToRow / rowToRecord round-trip in header order", () => {
  const headers = ["id", "price", "active", "meta", "name"];
  const row = recordToRow({ id: 1, price: 9.5, active: true, meta: { x: 1 }, name: "Ada" }, headers, schema);
  assert.deepEqual(row, [1, 9.5, true, '{"x":1}', "Ada"]);
  const rec = rowToRecord(row, headers, schema);
  assert.deepEqual(rec, { id: 1, price: 9.5, active: true, meta: { x: 1 }, name: "Ada" });
});

test("coerceRows parses JSON fields on the gviz read path", () => {
  const rows = coerceRows([{ id: 1, meta: '{"a":1}', name: "Ada" }], schema);
  assert.deepEqual(rows[0].meta, { a: 1 });
});

test("toCell writes DATE as YYYY-MM-DD and leaves DATETIME as an ISO datetime", () => {
  assert.equal(toCell(new Date(Date.UTC(2024, 1, 3, 12, 30)), "date"), "2024-02-03");
  assert.equal(toCell("2024-02-03T12:30:00Z", "date"), "2024-02-03");
  assert.equal(toCell(new Date(Date.UTC(2024, 1, 3, 12, 30)), "datetime"), "2024-02-03T12:30:00.000Z");
});

test("fromCell boolean accepts true/false, 1/0 and yes/no case-insensitively", () => {
  for (const v of ["true", "TRUE", "1", "yes", "Yes"]) assert.equal(fromCell(v, "boolean"), true, v);
  for (const v of ["false", "FALSE", "0", "no", "NO"]) assert.equal(fromCell(v, "boolean"), false, v);
});

test("valuesEqual compares plain objects independent of key order", async () => {
  const { valuesEqual } = await import("../src/coerce.ts");
  assert.equal(valuesEqual({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }), true);
  assert.equal(valuesEqual({ a: [1, 2] }, { a: [2, 1] }), false); // array order still matters
  assert.equal(valuesEqual({ a: 1 }, { a: 1, b: 2 }), false);
});

test("coerceRows parses gviz Date(...) literals with the 0-indexed month", () => {
  const dateSchema = new Schema({
    name: "events",
    fields: {
      day: { type: "date" },
      at: { type: "datetime" },
    },
  });
  const rows = coerceRows([
    { day: "Date(2024,0,5)", at: "Date(2024,11,31,23,59,58)" },
  ], dateSchema);
  assert.equal(rows[0].day, "2024-01-05"); // month 0 -> January, not undefined/December
  assert.equal(rows[0].at, "2024-12-31T23:59:58");
});

test("valuesEqual does not collapse distinct Date or RegExp instances", () => {
  assert.equal(valuesEqual(new Date("2024-01-01"), new Date("2024-01-02")), false);
  assert.equal(valuesEqual(new Date("2024-01-01"), {}), false);
  assert.equal(valuesEqual(/a/, /b/), false);
  assert.equal(valuesEqual([{ b: 2, a: 1 }], [{ a: 1, b: 2 }]), true);
});

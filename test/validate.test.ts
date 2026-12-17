import assert from "node:assert/strict";
import { test } from "node:test";

import { ValidationError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";
import { applyDefaults, validateRecord } from "../src/validate.ts";

const schema = new Schema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true, minValue: 1 },
    name: { type: "string", required: true, minLength: 2, maxLength: 10 },
    email: { type: "string", pattern: "^[^@]+@[^@]+$" },
    plan: { type: "string", default: "free" },
  },
});

test("applyDefaults fills missing fields with their default", () => {
  assert.equal(applyDefaults(schema, { id: 1, name: "Ada" }).plan, "free");
  assert.equal(applyDefaults(schema, { id: 1, name: "Ada", plan: "pro" }).plan, "pro");
});

test("required fields are enforced (unless a default exists or partial)", () => {
  assert.throws(() => validateRecord(schema, { id: 1 }), ValidationError); // name missing
  validateRecord(schema, { id: 1, name: "Ada" }); // plan has a default -> ok
  validateRecord(schema, { plan: "pro" }, true); // partial update -> ok
});

test("numeric and string constraints are enforced", () => {
  assert.throws(() => validateRecord(schema, { id: 0, name: "Ada" }), ValidationError); // minValue
  assert.throws(() => validateRecord(schema, { id: 1, name: "A" }), ValidationError); // minLength
  assert.throws(() => validateRecord(schema, { id: 1, name: "x".repeat(11) }), ValidationError); // maxLength
  assert.throws(
    () => validateRecord(schema, { id: 1, name: "Ada", email: "nope" }),
    ValidationError,
  ); // pattern
  validateRecord(schema, { id: 1, name: "Ada", email: "a@b.co" }); // ok
});

test("partial updates distinguish omission from explicitly clearing required/primaryKey fields", () => {
  validateRecord(schema, {}, true); // omitted fields keep their value
  assert.throws(() => validateRecord(schema, { id: null }, true), /cannot be cleared/);
  assert.throws(() => validateRecord(schema, { name: "" }, true), /cannot be cleared/);
  validateRecord(schema, { email: null }, true); // optional fields may still be cleared
});

test("integer/float reject non-finite, fractional, boolean, array and empty-string values", () => {
  const numeric = new Schema({
    name: "n",
    fields: {
      i: { type: "integer" },
      f: { type: "float" },
    },
  });
  for (const bad of [3.9, Infinity, -Infinity, NaN, true, [], ""]) {
    assert.throws(() => validateRecord(numeric, { i: bad }, true), ValidationError, `i=${String(bad)}`);
  }
  for (const bad of [Infinity, -Infinity, NaN, true, [], ""]) {
    assert.throws(() => validateRecord(numeric, { f: bad }, true), ValidationError, `f=${String(bad)}`);
  }
  validateRecord(numeric, { i: 3, f: 3.9 }, true);
  validateRecord(numeric, { i: "3", f: "3.9" }, true); // wire-format numeric strings remain valid
});

test("boolean, date, datetime and json values are type-validated", () => {
  const typed = new Schema({
    name: "typed",
    fields: {
      b: { type: "boolean" },
      d: { type: "date" },
      dt: { type: "datetime" },
      j: { type: "json" },
    },
  });
  validateRecord(typed, { b: true, d: "2024-02-03", dt: "2024-02-03T10:00:00Z", j: { a: 1 } }, true);
  validateRecord(typed, { b: "yes", d: new Date("2024-02-03"), dt: new Date(), j: [1] }, true);
  assert.throws(() => validateRecord(typed, { b: "maybe" }, true), ValidationError);
  assert.throws(() => validateRecord(typed, { d: "not a date" }, true), ValidationError);
  assert.throws(() => validateRecord(typed, { dt: "not a datetime" }, true), ValidationError);
  const circular: any = {};
  circular.self = circular;
  assert.throws(() => validateRecord(typed, { j: circular }, true), ValidationError);
});

test("object and array defaults are cloned for every record", () => {
  const withDefaults = new Schema({
    name: "d",
    fields: {
      obj: { type: "json", default: { nested: { n: 1 } } },
      arr: { type: "json", default: [{ x: 1 }] },
    },
  });
  const a = applyDefaults(withDefaults, {});
  const b = applyDefaults(withDefaults, {});
  assert.notEqual(a.obj, b.obj);
  assert.notEqual((a.obj as any).nested, (b.obj as any).nested);
  assert.notEqual(a.arr, b.arr);
  (a.obj as any).nested.n = 99;
  (a.arr as any)[0].x = 99;
  assert.equal((b.obj as any).nested.n, 1);
  assert.equal((b.arr as any)[0].x, 1);
});

test("date validation rejects impossible or trailing-garbage dates", () => {
  const dates = new Schema({
    name: "dates",
    fields: {
      d: { type: "date" },
      dt: { type: "datetime" },
    },
  });
  for (const bad of ["2024-02-30", "2024-13-01", "2024-02-03junk"]) {
    assert.throws(() => validateRecord(dates, { d: bad }, true), ValidationError, bad);
  }
  validateRecord(dates, { d: "2024-02-29" }, true); // 2024 is a leap year
  assert.throws(() => validateRecord(dates, { d: "2023-02-29" }, true), ValidationError);
  assert.throws(() => validateRecord(dates, { dt: "2024-02-03T25:00:00Z" }, true), ValidationError);
  validateRecord(dates, { dt: "2024-02-03T23:59:59Z" }, true);
  validateRecord(dates, { dt: "2024-02-03T23:59:59.123456Z" }, true);
});

test("json validation rejects functions and other non-serializable values", () => {
  const json = new Schema({ name: "j", fields: { j: { type: "json" } } });
  assert.throws(() => validateRecord(json, { j: () => 1 }, true), ValidationError);
  assert.throws(() => validateRecord(json, { j: 1n }, true), ValidationError);
  assert.throws(() => validateRecord(json, { j: Number.NaN }, true), ValidationError);
  assert.throws(() => validateRecord(json, { j: { nested: () => 1 } }, true), ValidationError);
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.throws(() => validateRecord(json, { j: circular }, true), ValidationError);
  validateRecord(json, { j: { ok: [1, "x", true, null] } }, true);
});

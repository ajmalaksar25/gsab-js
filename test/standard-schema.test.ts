import assert from "node:assert/strict";
import { test } from "node:test";

import { connect, isStandardSchema, validateStandardSchema, withValidator } from "../src/index.ts";
import { ValidationError } from "../src/errors.ts";
import type { StandardSchemaV1 } from "../src/standard-schema.ts";
import { PEOPLE_GRID, PEOPLE_GVIZ_ROWS, PEOPLE_HEADERS, SID, peopleSchema, withSheets } from "./helpers.ts";

function mockStandard(
  validate: (value: unknown) => any,
): StandardSchemaV1<any, { id: number; name: string; age?: number | null; upper?: string }> {
  return { "~standard": { version: 1, vendor: "mock", validate } };
}

const mock = { grid: PEOPLE_GRID, headers: PEOPLE_HEADERS, gvizRows: PEOPLE_GVIZ_ROWS };

test("isStandardSchema recognizes only the structural v1 interface", () => {
  const cases: Array<[unknown, boolean]> = [
    [mockStandard(() => ({ value: {} })), true],
    [{ "~standard": { version: 2, vendor: "mock", validate: () => ({ value: {} }) } }, false],
    [{ "~standard": { version: 1, validate: () => ({ value: {} }) } }, false],
    [{}, false],
  ];
  for (const [value, expected] of cases) assert.equal(isStandardSchema(value), expected);
});

test("validateStandardSchema maps sync and async issues to ValidationError", async () => {
  const syncBad = mockStandard(() => ({ issues: [{ message: "Required", path: ["name"] }] }));
  await assert.rejects(() => validateStandardSchema(syncBad, {}, "insert"), /insert validation failed: name: Required/);
  const asyncBad = mockStandard(async () => ({ issues: [{ message: "bad", path: [{ key: "age" }] }] }));
  await assert.rejects(() => validateStandardSchema(asyncBad, {}, "write"), /write validation failed: age: bad/);
  const good = mockStandard((value: any) => ({ value: { ...value, parsed: true } }));
  assert.deepEqual(await validateStandardSchema(good, { id: 1 }), { id: 1, parsed: true });
});

test("Standard Schema validates writes, transforms write values, and parses read rows", async () => {
  const validator = mockStandard((value: any) =>
    value.name ? { value: { ...value, name: String(value.name).toUpperCase() } } : { issues: [{ message: "Required", path: ["name"] }] },
  );
  const manager = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(peopleSchema(), { validator });
  await withSheets(mock, async (calls) => {
    await assert.rejects(() => manager.insert({ id: 9, name: "" as any }), ValidationError);
    await manager.insert({ id: 9, name: "ada" });
    assert.equal(calls.find((c) => c.url.includes(":append"))!.body.values[0][1], "ADA");
    assert.equal((await manager.read(undefined, { limit: 1 }))[0].name, "ADA");
  });
});

test("withValidator and sheet(validate:) both wire a validator, including async validation", async () => {
  const validator = mockStandard(async (value: any) =>
    value.name === "bad" ? { issues: [{ message: "not allowed", path: ["name"] }] } : { value },
  );
  const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  const viaHelper = withValidator(conn.sheet(peopleSchema()), validator);
  const viaValidate = conn.sheet(peopleSchema(), { validate: validator });
  await withSheets(mock, async () => {
    await assert.rejects(() => viaHelper.insert({ id: 9, name: "bad" }), /name: not allowed/);
    await assert.rejects(() => viaValidate.insert({ id: 9, name: "bad" }), /name: not allowed/);
    await viaHelper.insert({ id: 9, name: "ok" });
  });
});

test("expect and read filters use the values the validator returns", async () => {
  const validator = mockStandard((value: any) => ({
    value: Object.defineProperty({ ...value, upper: String(value.name).toUpperCase() }, "hidden", { value: 1 }),
  }));
  const manager = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(peopleSchema(), { validator });
  await withSheets(mock, async () => {
    const [first] = await manager.read();
    assert.deepEqual(await manager.read({ upper: first.upper } as any), [first]);
    assert.equal(await manager.update({ id: first.id }, { name: "New" }, { expect: first }), 1);
    assert.equal(await manager.update({ id: first.id }, { name: "New" }, { expect: { hidden: 1 } as any }), 1);
    await assert.rejects(manager.delete({ id: first.id }, { expect: { upper: "other" } as any }), { name: "ConflictError" });
    await assert.rejects(manager.delete({ id: first.id }, { expect: { nmae: null } as any }), { name: "ValidationError", message: /'nmae'/ });
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { ValidationError } from "../src/errors.ts";
import { QueryBuilder, formatGvizLiteral } from "../src/query-builder.ts";
import type { Call } from "./helpers.ts";
import { PEOPLE_MOCK, makeSchema, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const db = () => sheetFor(peopleSchema());
const gvizQueries = (calls: Call[]) =>
  calls.filter((c) => c.url.includes("/gviz/tq")).map((c) => new URL(c.url).searchParams.get("tq"));

test("QueryBuilder generates injection-safe translated gviz SQL", () => {
  const builder = db()
    .select("name", "age")
    .where("age", ">=", 30)
    .where("name", "contains", "x' OR 1=1 --")
    .where("born", "=", "2024-02-29")
    .where("seenAt", "<", "2024-01-02T03:04:05")
    .where("active", "=", true)
    .where("id", "in", [1, 2])
    .orderBy("age", true)
    .limit(10)
    .offset(5);
  assert.equal(
    builder.toSql(),
    `SELECT B, C WHERE C >= 30 AND B contains "x' OR 1=1 --" ` +
      "AND E = '2024-02-29' AND F < '2024-01-02T03:04:05' " +
      "AND D = true AND (A = 1 OR A = 2) ORDER BY C DESC LIMIT 10 OFFSET 5",
  );

  const sqlCases: Array<[() => string, string]> = [
    [() => db().select().where("name", "starts_with", "Ada").where("email", "ends_with", "@x").toSql(),
      "SELECT * WHERE B starts with 'Ada' AND G ends with '@x'"],
    [() => db().select().where("name", "is_null").where("name", "is_not_null").toSql(),
      "SELECT * WHERE B is null AND B is not null"],
    [() => formatGvizLiteral("x' OR 1=1 -- \\"), `"x' OR 1=1 -- \\"`],
    [() => formatGvizLiteral(String.raw`C:\tmp "a"`), String.raw`'C:\tmp "a"'`],
    [() => db().select().where("id", "in", new Set([1, 2])).toSql(), "SELECT * WHERE (A = 1 OR A = 2)"],
    [() => db().select().where("name", "=", null).toSql(), "SELECT * WHERE B = null"],
    [() => db().select().where("name", "!=", null).toSql(), "SELECT * WHERE B != null"],
    [() => db().select().where("name", "in", ["Ada", null]).toSql(), "SELECT * WHERE (B = 'Ada' OR B = null)"],
    [() => formatGvizLiteral(1e-7), "0.0000001"],
    [() => formatGvizLiteral(1.23e21), "1230000000000000000000"],
    [() => db().select("id").orderBy("age", true).orderBy("name").toSql(), "SELECT A ORDER BY C DESC, B"],
  ];
  for (const [actual, expected] of sqlCases) assert.equal(actual(), expected);

  const invalid: Array<() => void> = [
    () => void db().select("missing" as any),
    () => void db().select("name").where("age", "=", Number.NaN),
    () => void db().select("name").where("id", "in", []),
    () => void db().select("name").where("id", "in", "123"),
    () => void db().select("name").where("id", "is_null", true),
    () => void db().select("name").where("id", "=", { bad: true }),
    () => void db().select("name").where("name", "=", `5' 11"`), // gviz can't quote it
    () => void db().select("name").limit(-1),
    () => void db().select("name").offset(true as any),
  ];
  for (const fn of invalid) assert.throws(fn, ValidationError);
});

test("QueryBuilder runs through manager.query and returns rows", async () => {
  await withSheets(PEOPLE_MOCK, async (calls) => {
    const rows = await db().select("id", "name").where("id", "=", 1).run();
    assert.equal(rows.length, 3);
    assert.deepEqual(gvizQueries(calls), ["SELECT * LIMIT 1", "SELECT A, B WHERE A = 1"]);
    calls.length = 0;
    await db().select().limit(2).run(); // names no column, so needs no header lookup
    assert.deepEqual(gvizQueries(calls), ["SELECT * LIMIT 2"]);
    assert.ok(db().select("id") instanceof QueryBuilder);
  });
});

test("dates compare as the ISO text gsab stores", () => {
  const born = new Date("1988-12-10T15:30:00.000Z");
  const cases: Array<["born" | "seenAt", unknown, string]> = [
    ["born", born, "E = '1988-12-10'"],
    ["born", "1988-12-10", "E = '1988-12-10'"],
    ["seenAt", born, "F = '1988-12-10T15:30:00.000Z'"],
    ["seenAt", "1988-12-10 15:30:00", "F = '1988-12-10T15:30:00'"],
  ];
  for (const [field, value, where] of cases) {
    assert.equal(db().select().where(field, "=", value).toSql(), `SELECT * WHERE ${where}`);
  }
});

test("run() uses the live column letters, not schema order", async () => {
  await withSheets({ headers: ["name", "notes", "id"], gvizRows: [["Ada", "", 1]] }, async (calls) => {
    await db().select("id", "name").where("name", "=", "O'Hara").orderBy("id").run();
    assert.equal(gvizQueries(calls)[1], `SELECT C, A WHERE A = "O'Hara" ORDER BY C`);
    await assert.rejects(() => db().select("age").run(), /Field 'age' has no column in tab 'users' yet/);
  });
});

test("run() decodes rows like read()", async () => {
  const schema = makeSchema({ id: { type: "integer" }, born: { type: "date" }, seenAt: { type: "datetime" }, meta: { type: "json" } });
  const row = [1, "Date(1988,11,10)", "Date(2024,0,1,10,0,0)", '{"a":1}'];
  await withSheets({ headers: schema.fieldNames, gvizRows: [row] }, async () => {
    const selected = await sheetFor(schema).select().run();
    assert.deepEqual(selected, [{ id: 1, born: "1988-12-10", seenAt: "2024-01-01T10:00:00", meta: { a: 1 } }]);
    assert.deepEqual(selected, await sheetFor(schema).read());
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { ValidationError } from "../src/errors.ts";
import { QueryBuilder, formatGvizLiteral } from "../src/query-builder.ts";
import { PEOPLE_MOCK, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const db = () => sheetFor(peopleSchema());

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
    "SELECT B, C WHERE C >= 30 AND B contains 'x\\' OR 1=1 --' " +
      "AND E = date '2024-02-29' AND F < datetime '2024-01-02 03:04:05' " +
      "AND D = true AND (A = 1 OR A = 2) ORDER BY C DESC LIMIT 10 OFFSET 5",
  );

  const sqlCases: Array<[() => string, string]> = [
    [() => db().select().where("name", "starts_with", "Ada").where("email", "ends_with", "@x").toSql(),
      "SELECT * WHERE B starts with 'Ada' AND G ends with '@x'"],
    [() => db().select().where("name", "is_null").where("name", "is_not_null").toSql(),
      "SELECT * WHERE B is null AND B is not null"],
    [() => formatGvizLiteral("x' OR 1=1 -- \\"), "'x\\' OR 1=1 -- \\\\'"],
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
    () => void db().select("name").limit(-1),
    () => void db().select("name").offset(true as any),
  ];
  for (const fn of invalid) assert.throws(fn, ValidationError);
});

test("QueryBuilder runs through manager.query and returns rows", async () => {
  await withSheets(PEOPLE_MOCK, async (calls) => {
    const rows = await db().select("id", "name").where("id", "=", 1).run();
    assert.equal(rows.length, 3);
    const url = new URL(calls.find((c) => c.url.includes("/gviz/tq"))!.url);
    assert.equal(url.searchParams.get("tq"), "SELECT A, B WHERE A = 1");
    assert.ok(db().select("id") instanceof QueryBuilder);
  });
});

test("Date values become gviz date and datetime literals; invalid Dates are rejected", () => {
  const when = new Date("2024-01-02T03:04:05Z");
  assert.equal(
    db().select().where("born", "=", new Date("2024-02-29T00:00:00Z")).where("seenAt", "<", when).toSql(),
    "SELECT * WHERE E = date '2024-02-29' AND F < datetime '2024-01-02 03:04:05'",
  );
  assert.equal(formatGvizLiteral(when), "datetime '2024-01-02 03:04:05'");
  assert.throws(() => db().select().where("born", "=", new Date("nope")), ValidationError);
  assert.throws(() => db().select().where("seenAt", "=", new Date("nope")), ValidationError);
});

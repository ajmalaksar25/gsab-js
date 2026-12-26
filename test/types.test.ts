import assert from "node:assert/strict";
import { test } from "node:test";

import { connect, createCache, defineSchema, Schema, withValidator } from "../src/index.ts";
import type { InferInsert, InferRow, StandardSchemaV1 } from "../src/index.ts";
import { useQuery, useSheet } from "../src/react.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;
type Assert<T extends true> = T;

const users = defineSchema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    plan: { type: "string", default: "free" },
    age: { type: "integer" },
    active: { type: "boolean" },
    born: { type: "date" },
    seenAt: { type: "datetime" },
    meta: { type: "json" },
  },
});

type UsersRow = InferRow<typeof users>;
type UsersInsert = InferInsert<typeof users>;

type _IdIsNumber = Assert<Equal<UsersRow["id"], number>>;
type _NameIsString = Assert<Equal<UsersRow["name"], string>>;
type _DefaultedPlanIsString = Assert<Equal<UsersRow["plan"], string>>;
type _AgeIsNullableNumber = Assert<Equal<UsersRow["age"], number | null>>;
type _ActiveIsNullableBoolean = Assert<Equal<UsersRow["active"], boolean | null>>;
type _BornIsNullableString = Assert<Equal<UsersRow["born"], string | null>>;
type _SeenAtIsNullableString = Assert<Equal<UsersRow["seenAt"], string | null>>;

const inferenceChecks: [
  _IdIsNumber,
  _NameIsString,
  _DefaultedPlanIsString,
  _AgeIsNullableNumber,
  _ActiveIsNullableBoolean,
  _BornIsNullableString,
  _SeenAtIsNullableString,
] = [true, true, true, true, true, true, true];
void inferenceChecks;

const db = connect("1abcDEF-_xyz").sheet(users);

async function compileTimeApiTypes() {
  const rows = await db.read({ age: { $gte: 30 }, plan: "pro" });
  const id: number = rows[0].id;
  const name: string = rows[0].name;
  const age: number | null = rows[0].age;
  const active: boolean | null = rows[0].active;
  void [id, name, age, active];

  await db.read({ id: { $in: [1, 2], $ne: 3 } });
  await db.read({ $or: [{ age: { $gte: 30 } }, { $or: [{ plan: "pro" }, { active: null as any }] }], name: "Ada" });
  await db.count({ $or: [] });
  await db.delete({ $or: [{ id: 1 }, { id: 2 }] });
  await db.update({ $or: [{ name: { $contains: "a" } }] }, { plan: "pro" });
  createCache(db, { filters: { $or: [{ plan: "pro" }] } });
  // @ts-expect-error nested filters reject unknown fields
  await db.read({ $or: [{ emial: "ada@example.com" }] });
  // @ts-expect-error nested operators reject the wrong value type
  await db.delete({ $or: [{ $or: [{ id: { $gt: "1" } }] }] });
  // @ts-expect-error nested values are typed
  await db.read({ $or: [{ plan: 3 }] });
  // @ts-expect-error $or takes a list
  await db.read({ $or: { plan: "pro" } });
  // @ts-expect-error schema-typed filters reject unknown fields
  await db.read({ emial: "ada@example.com" });
  // @ts-expect-error schema-typed operators reject the wrong value type
  await db.read({ id: { $gt: "1" } });

  await db.insert({ id: 1, name: "Ada" });
  await db.insert({ id: 1, name: "Ada", age: null, meta: { nested: true } });
  const stored = await db.insert({ id: 2, name: "Ada" });
  type _Stored = Assert<Equal<typeof stored, UsersRow>>;
  const storedCheck: _Stored = true;
  const count: number = await db.bulkInsert([{ id: 3, name: "Ada" }]);
  void [storedCheck, count];
  // @ts-expect-error id must be a number
  await db.insert({ id: "1", name: "Ada" });
  // @ts-expect-error required name cannot be omitted
  await db.insert({ id: 1 });

  await db.update({ id: 1 }, { plan: "pro", age: 36 });
  // @ts-expect-error update data is schema-typed too
  await db.update({ id: 1 }, { plan: 3 });

  await db.upsert({ id: 1, name: "Ada" });
  // @ts-expect-error upsert requires the same typed insert shape
  await db.upsert({ id: "1", name: "Ada" });

  for await (const change of db.watch()) {
    const changedId: number = change.added[0]?.id ?? 0;
    void changedId;
  }

  const cache = createCache(db);
  const cachedId: number | undefined = cache.get(1)?.id;
  const allIds: number[] = cache.all().map((r) => r.id);
  void [cachedId, allIds];
}

function compileTimeReactTypes() {
  const sheet = useSheet(db);
  const id: number = sheet.rows[0]?.id ?? 0;
  const cacheId: number | undefined = sheet.cache.get(1)?.id;
  void [id, cacheId];

  async function writes() {
    const stored = await sheet.insert({ id: 1, name: "Ada" });
    type _Stored = Assert<Equal<typeof stored, UsersRow>>;
    const check: _Stored = true;
    await sheet.update({ $or: [{ id: 1 }] }, { plan: "pro" });
    await sheet.upsert({ id: 1, name: "Ada" });
    await sheet.delete({ id: 1 }, { confirm: true });
    // @ts-expect-error insert through the hook takes the insert shape
    await sheet.insert({ id: "1", name: "Ada" });
    // @ts-expect-error update through the hook is typed too
    await sheet.update({ id: 1 }, { plan: 3 });
    const shared = useSheet(createCache(db));
    await shared.insert({ id: 1, name: "Ada" });
    // @ts-expect-error a shared cache keeps the insert shape
    await shared.insert({ id: 1 });
    void check;
  }
  void writes;

  const query = useQuery<{ name: string; total: number }>(db, "SELECT B, D");
  const total: number = query.rows[0]?.total ?? 0;
  void total;
}


const userValidator: StandardSchemaV1<
  { id: number; name: string; plan?: string | null },
  { id: number; name: string; upper: string }
> = {
  "~standard": {
    version: 1,
    vendor: "types-test",
    validate: (value) => ({ value: value as { id: number; name: string; upper: string } }),
  },
};

async function compileTimeStandardSchemaTypes() {
  const validated = connect("1abcDEF-_xyz").sheet(users, { validator: userValidator });
  const rows = await validated.read();
  const upper: string = rows[0].upper;
  void upper;
  // @ts-expect-error the parsed output replaces the unvalidated row shape
  rows[0].plan;
  await validated.insert({ id: 1, name: "Ada" });
  // @ts-expect-error standard-schema input still rejects a wrong id type
  await validated.insert({ id: "1", name: "Ada" });

  const helper = withValidator(connect("1abcDEF-_xyz").sheet(users), userValidator);
  const helperRows = await helper.read();
  const helperUpper: string = helperRows[0].upper;
  void helperUpper;
}
void compileTimeStandardSchemaTypes;

void compileTimeApiTypes;
void compileTimeReactTypes;

test("defineSchema returns a runtime Schema with the same fields and key metadata", () => {
  assert.ok(users instanceof Schema);
  assert.equal(users.name, "users");
  assert.equal(users.primaryKey, "id");
  assert.deepEqual(users.fieldNames, ["id", "name", "plan", "age", "active", "born", "seenAt", "meta"]);
});

test("plain Schema and schemaless sheet() remain Row-compatible", async () => {
  const plain = new Schema({ name: "plain", fields: { id: { type: "integer" } } });
  const plainDb = connect("1abcDEF-_xyz").sheet(plain);
  const schemaless = connect("1abcDEF-_xyz").sheet();
  const plainRows: Record<string, unknown>[] = [] as Awaited<ReturnType<typeof plainDb.read>>;
  const schemalessRows: Record<string, unknown>[] = [] as Awaited<ReturnType<typeof schemaless.read>>;
  assert.deepEqual(plainRows, []);
  assert.deepEqual(schemalessRows, []);
});

test("InferInsert marks required key/name required but defaulted/optional fields omittable", () => {
  const valid: UsersInsert = { id: 1, name: "Ada" };
  assert.equal(valid.id, 1);
  // @ts-expect-error missing required name is invalid
  const invalid: UsersInsert = { id: 1 };
  void invalid;
});

test("sheet<TRow>() remains available as an explicit typing escape hatch", () => {
  type ManualRow = { id: number; name: string };
  const manual = connect("1abcDEF-_xyz").sheet<ManualRow>({
    name: "manual",
    fields: { id: { type: "integer" }, name: { type: "string" } },
  });
  async function compileOnly() {
    const rows = await manual.read();
    const id: number = rows[0].id;
    await manual.insert({ id: 1, name: "Ada" });
    // @ts-expect-error explicit row typing rejects wrong insert fields
    await manual.insert({ id: "1", name: "Ada" });
    return id;
  }
  void compileOnly;
  assert.equal(manual.schema?.name, "manual");
});

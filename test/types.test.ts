import assert from "node:assert/strict";
import { test } from "node:test";

import { connect, createCache, defineSchema, Schema, withValidator } from "../src/index.ts";
import type { InferInsert, InferKey, InferRow, StandardSchemaV1, UpsertInput } from "../src/index.ts";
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

const _keyIsId: Assert<Equal<InferKey<typeof users>, "id">> = true;
void _keyIsId;
const _onlyTheKey: UpsertInput<UsersInsert, InferKey<typeof users>> = { id: 1 };
void _onlyTheKey;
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
  await db.update({ id: 1 }, { age: 36 }, { expect: { age: null } });
  await db.delete({ id: 1 }, { confirm: true, expect: { plan: "free" } });
  // @ts-expect-error expect takes row values
  await db.update({ id: 1 }, { age: 36 }, { expect: { age: "35" } });
  // @ts-expect-error expect takes known fields
  await db.delete({ id: 1 }, { expect: { emial: "ada@x" } });
  // @ts-expect-error update data is schema-typed too
  await db.update({ id: 1 }, { plan: 3 });

  await db.upsert({ id: 1, name: "Ada" });
  // @ts-expect-error upsert requires the same typed insert shape
  await db.upsert({ id: "1", name: "Ada" });
  await db.upsert({ id: 1, plan: "free" });
  await db.bulkUpsert([{ id: 1, plan: "free" }, { id: 2, age: null }]);
  // @ts-expect-error the key is required
  await db.upsert({ plan: "free" });
  // @ts-expect-error the key is required in every record
  await db.bulkUpsert([{ id: 1 }, { plan: "free" }]);
  // @ts-expect-error a required field may be left out, not cleared
  await db.upsert({ id: 1, name: null });
  // @ts-expect-error unknown fields are rejected
  await db.upsert({ id: 1, emial: "ada@example.com" });
  await db.upsert({ name: "Ada", plan: "pro" }, { key: "name" });
  await db.bulkUpsert([{ name: "Ada", plan: "pro" }], { key: "name" });
  // @ts-expect-error the named key is required
  await db.upsert({ plan: "pro" }, { key: "name" });
  const dynamicKey: { key?: string } = {};
  await db.upsert({ id: 1, name: "Ada" }, dynamicKey);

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
    await sheet.upsert({ id: 1, plan: "free" });
    await sheet.upsert({ name: "Ada", plan: "pro" }, { key: "name" });
    // @ts-expect-error upsert through the hook needs the key too
    await sheet.upsert({ plan: "free" });
    await sheet.delete({ id: 1 }, { confirm: true });
    // @ts-expect-error insert through the hook takes the insert shape
    await sheet.insert({ id: "1", name: "Ada" });
    // @ts-expect-error update through the hook is typed too
    await sheet.update({ id: 1 }, { plan: 3 });
    const shared = useSheet(createCache(db));
    await shared.update({ id: 1 }, { age: 36 }, { expect: { age: 35 } });
    // @ts-expect-error a shared cache keeps the expected row type
    await shared.delete({ id: 1 }, { expect: { active: 1 } });
    await shared.insert({ id: 1, name: "Ada" });
    // @ts-expect-error a shared cache keeps the insert shape
    await shared.insert({ id: 1 });
    await shared.upsert({ id: 1, plan: "free" });
    // @ts-expect-error a shared cache keeps the key
    await shared.upsert({ plan: "free" });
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

  await validated.upsert({ id: 1, plan: "free" });
  // @ts-expect-error a validated sheet keeps the key
  await validated.upsert({ plan: "free" });

  const helper = withValidator(connect("1abcDEF-_xyz").sheet(users), userValidator);
  await helper.upsert({ id: 1, plan: "free" });
  const helperRows = await helper.read();
  const helperUpper: string = helperRows[0].upper;
  void helperUpper;
}
void compileTimeStandardSchemaTypes;

async function compileTimeUpsertTypes() {
  const conn = connect("1abcDEF-_xyz");
  const tokens = conn.sheet(
    defineSchema({
      name: "tokens",
      fields: { id: { type: "string", primaryKey: true, default: () => "new" }, owner: { type: "string", required: true } },
    }),
  );
  const insertShape: Parameters<typeof tokens.insert>[0] = { owner: "Ada" };
  await tokens.upsert(insertShape);
  await tokens.upsert({ id: "a" });

  const keyless = conn.sheet(
    defineSchema({ name: "keyless", fields: { email: { type: "string", required: true }, name: { type: "string", required: true } } }),
  );
  await keyless.upsert({ email: "ada@example.com" }, { key: "email" });
  // @ts-expect-error a schema without a primary key needs { key } for a partial record
  await keyless.upsert({ email: "ada@example.com" });

  await conn.sheet().upsert({ id: 1, note: null }, { key: "id" });
  await conn.sheet<{ id: number; name: string }>({ name: "manual", fields: {} }).upsert({ id: 1 });
}
void compileTimeUpsertTypes;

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

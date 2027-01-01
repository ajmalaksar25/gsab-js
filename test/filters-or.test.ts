import assert from "node:assert/strict";
import { test } from "node:test";

import { createCache } from "../src/cache.ts";
import { connect } from "../src/index.ts";
import { PolicyError, ValidationError } from "../src/errors.ts";
import { AccessPolicy } from "../src/policy.ts";
import { SID, cellBatches, gvizPayload, makeSchema, sheetFor, withSheets, type Call } from "./helpers.ts";

const schema = () =>
  makeSchema({
    id: { type: "integer", primaryKey: true },
    name: { type: "string" },
    status: { type: "string" },
    age: { type: "integer" },
    active: { type: "boolean" },
    born: { type: "date" },
    seenAt: { type: "datetime" },
    meta: { type: "json" },
  });

const ROWS = [
  [1, "O'Brien", "open", 36, true, "1988-12-10", "2024-01-01T10:00:00", '{"a":1}'],
  [2, 'say "hi"', "closed", 0, false, "1994-01-01", "2024-01-02T10:00:00", ""],
  [3, `both ' and "`, "open", "", "", "", "", ""],
  [4, "10", "", 9, true, "2000-02-29", "2024-01-03T10:00:00", ""],
  [5, "", "open", 100, false, "1984-01-01", "2024-01-01T10:00:00", ""],
];
const headers = () => schema().fieldNames;
const MOCK = () => ({ grid: [headers(), ...ROWS], gvizText: gvizPayload(headers(), ROWS.map((r) => r.map((v) => (v === "" ? null : v)))) });
const db = () => sheetFor(schema());

const deletedIds = (calls: Call[]) =>
  calls
    .filter((c) => c.url.endsWith(`${SID}:batchUpdate`))
    .flatMap((c) => c.body.requests)
    .filter((r: any) => r.deleteDimension)
    .flatMap(({ deleteDimension: { range } }: any) =>
      Array.from({ length: range.endIndex - range.startIndex }, (_, i) => range.startIndex + i),
    )
    .sort((a, b) => a - b);
const updatedIds = (calls: Call[]) =>
  cellBatches(calls).flatMap((c) => c.body.data).map((d: any) => Number(d.range.match(/\d+$/)[0]) - 1);

async function expectMatches(filters: Record<string, unknown>, ids: number[]) {
  const label = JSON.stringify(filters);
  await withSheets(MOCK(), async (calls) => {
    assert.deepEqual((await db().read(filters)).map((r) => r.id), ids, `read ${label}`);
    assert.equal(await db().count(filters), ids.length, `count ${label}`);
    assert.equal((await db().findOne(filters))?.id ?? null, ids[0] ?? null, `findOne ${label}`);
    assert.equal(await db().update(filters, { status: "done" }), ids.length, `update ${label}`);
    assert.deepEqual(updatedIds(calls), ids, `update rows ${label}`);
    assert.equal(await db().delete(filters), ids.length, `delete ${label}`);
    assert.deepEqual(deletedIds(calls), ids, `delete rows ${label}`);
  });
}

test("$or means any branch, ANDed with the fields beside it", async () => {
  await expectMatches({ $or: [{ id: 1 }, { id: 2 }] }, [1, 2]);
  await expectMatches({ $or: [{ id: 1 }, { id: 2 }, { id: 4 }], status: "open" }, [1]);
  await expectMatches({ status: "open", $or: [{ age: { $gt: 30 } }, { active: false }] }, [1, 5]);
  await expectMatches({ $or: [{ status: "closed", age: 0 }, { status: "open", age: 100 }] }, [2, 5]);
});

test("$or nests", async () => {
  await expectMatches({ $or: [{ $or: [{ id: 1 }, { id: 3 }], active: true }, { id: 5 }] }, [1, 5]);
  await expectMatches({ $or: [{ $or: [] }, { $or: [{ $or: [{ id: 4 }] }] }] }, [4]);
});

test("an empty $or matches no rows", async () => {
  await expectMatches({ $or: [] }, []);
  await expectMatches({ $or: [], status: "open" }, []);
  await expectMatches({ $or: [{ $or: [] }] }, []);
});

test("a $or that is not a list of filters matches no rows", async () => {
  for (const $or of [undefined, null, "id", { id: 1 }, [null], [undefined], [false]]) {
    await expectMatches({ $or } as any, []);
  }
  await expectMatches({ $or: [false, { id: 2 }] } as any, [2]);
});

test("$or branches treat blank cells, types and quotes exactly as plain filters do", async () => {
  await expectMatches({ $or: [{ age: null }, { age: 0 }] }, [2, 3]);
  await expectMatches({ $or: [{ age: { $lt: 10 } }, { born: { $lt: "1985-01-01" } }] }, [2, 4, 5]);
  await expectMatches({ $or: [{ active: false }, { name: "nobody" }] }, [2, 5]);
  await expectMatches({ $or: [{ status: { $ne: "open" } }] }, [2, 4]);
  await expectMatches({ $or: [{ name: null }, { status: null }] }, [4, 5]);
  await expectMatches({ $or: [{ age: "36" }, { active: "no" }, { id: { $in: ["3"] } }] }, [1, 2, 3, 5]);
  await expectMatches({ $or: [{ born: new Date("2000-02-29T00:00:00Z") }, { born: "1994-01-01" }] }, [2, 4]);
  await expectMatches({ $or: [{ seenAt: { $gt: "2024-01-02T10:00:00" } }, { meta: { $eq: { a: 1 } } }] }, [1, 4]);
  await expectMatches({ $or: [{ name: "O'Brien" }, { name: 'say "hi"' }, { name: `both ' and "` }] }, [1, 2, 3]);
  await expectMatches({ $or: [{ name: 10 }, { name: { $contains: "' OR 1=1" } }] }, [4]);
});

test("$or equals the union of its branches, and intersects with its neighbours", async () => {
  const atoms: Record<string, unknown>[] = [
    { id: 1 },
    { status: "open" },
    { status: { $ne: "open" } },
    { age: null },
    { age: { $lte: 9 } },
    { active: { $nin: [true] } },
    { born: { $gte: "1988-12-10" } },
    { name: { $regex: /o/i } },
  ];
  await withSheets(MOCK(), async (calls) => {
    const ids = async (f: Record<string, unknown>) => (await db().read(f)).map((r) => r.id as number);
    const own = new Map<Record<string, unknown>, number[]>();
    for (const atom of atoms) own.set(atom, await ids(atom));
    for (const a of atoms) {
      for (const b of atoms) {
        const union = [1, 2, 3, 4, 5].filter((i) => own.get(a)!.includes(i) || own.get(b)!.includes(i));
        assert.deepEqual(await ids({ $or: [a, b] }), union, JSON.stringify([a, b]));
        const both = union.filter((i) => own.get(atoms[1])!.includes(i));
        const filters = { $or: [a, b], ...atoms[1] };
        assert.deepEqual(await ids(filters), both, JSON.stringify(filters));
        calls.length = 0;
        assert.equal(await db().delete(filters), both.length);
        assert.deepEqual(deletedIds(calls), both, JSON.stringify(filters));
      }
    }
  });
});

test("watch() and createCache() take $or filters", async () => {
  await withSheets(MOCK(), async () => {
    const filters = { $or: [{ id: 2 }, { id: 4 }] };
    const watched = db().watch({ filters });
    assert.deepEqual((await watched.next()).value!.added.map((r: any) => r.id), [2, 4]);
    await watched.return(undefined);
    const cache = createCache(db(), { filters, interval: 60_000 });
    await cache.start();
    assert.deepEqual(cache.all().map((r) => r.id), [2, 4]);
    cache.stop();
  });
});

test("a field missing from the schema is refused inside $or too, before any request", async () => {
  await withSheets(MOCK(), async (calls) => {
    const typo = { $or: [{ id: 1 }, { $or: [{ emial: { $ne: "x" } }] }] };
    await assert.rejects(() => db().delete(typo), /filter.*not in the schema: emial/);
    await assert.rejects(() => db().update(typo, { status: "x" }), ValidationError);
    await assert.rejects(db().read({ emial: "x" }), /filter.*not in the schema: emial/);
    await assert.rejects(db().read(typo, { limit: 0 }), ValidationError);
    await assert.rejects(db().findOne(typo), ValidationError);
    await assert.rejects(db().count(typo), ValidationError);
    await assert.rejects(db().watch({ filters: typo }).next(), ValidationError);
    const cache = createCache(db(), { filters: typo });
    try {
      await assert.rejects(cache.start(), ValidationError);
      await assert.rejects(cache.refresh(), ValidationError);
    } finally {
      cache.stop();
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(await connect(SID).sheet().read({ emial: "x" }), []);
  });
});

test("update() and delete() need a condition; a blank $or branch is not one", async () => {
  await withSheets(MOCK(), async (calls) => {
    for (const filters of [undefined, {}, [], { $or: [{}] }, { $or: [{ id: 1 }, {}] }, { $or: [{ $or: [{}] }] }] as any[]) {
      await assert.rejects(() => db().delete(filters), /would delete every row/, JSON.stringify(filters));
      await assert.rejects(() => db().update(filters, { status: "x" }), /would update every row/);
    }
    assert.equal(calls.length, 0);
    assert.equal((await db().read({ $or: [{}] })).length, ROWS.length);
    assert.equal(await db().delete({ $or: [{}], id: 1 }), 1);
    assert.equal(await db().delete({ $or: [] }), 0);
  });
});

test("deleteAll() and updateAll() take every row, on purpose, and follow the policy", async () => {
  const every = ROWS.map((r) => r[0]);
  await withSheets(MOCK(), async (calls) => {
    assert.equal(await db().updateAll({ status: "x" }), every.length);
    assert.deepEqual(updatedIds(calls), every);
    assert.equal(await db().deleteAll(), every.length);
    assert.deepEqual(deletedIds(calls), every);
    assert.ok(calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`))?.body.requests[0].appendDimension);
  });
  await withSheets(MOCK(), async (calls) => {
    const guarded = sheetFor(schema(), new AccessPolicy({ confirmDestructive: true }));
    await assert.rejects(() => guarded.deleteAll(), /confirm: true/);
    const readOnly = sheetFor(schema(), new AccessPolicy({ readOnly: true }));
    await assert.rejects(() => readOnly.deleteAll({ confirm: true }), PolicyError);
    await assert.rejects(() => readOnly.updateAll({ status: "x" }), PolicyError);
    assert.equal(calls.length, 0);
  });
});

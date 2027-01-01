import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inspect } from "node:util";
import { getCrypto } from "../src/crypto.ts";
import { importFernet } from "../src/fernet.ts";
import {
  ConflictError, connect, createCache, defineSchema, DuplicateKeyError, EncryptionError, FieldType, Schema, ValidationError,
} from "../src/index.ts";
import type { Row } from "../src/index.ts";
import { appendCalls, cellBatches, gvizPayload, hasCellWrite, makeSchema, SID, withFetch, withSheets } from "./helpers.ts";

const encryptionKey = "A".repeat(43) + "=";
const connection = connect({ spreadsheetId: SID, auth: { getToken: async () => "test" } });
const schema = defineSchema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true, encrypted: true },
    name: { type: "string", unique: true, encrypted: true },
    plan: { type: "string", default: "free" },
  },
});
const headers = ["name", "plan", "id"];
const db = () => connection.sheet(schema, { encryptionKey });

async function cells(name: string, id: number) {
  const cipher = await importFernet(encryptionKey);
  return [await cipher.encrypt(JSON.stringify(name)), "free", await cipher.encrypt(String(id))];
}

test("a missing or invalid key fails at binding, before any request. Node can supply the key", async () => {
  const previous = process.env.ENCRYPTION_KEY;
  try {
    delete process.env.ENCRYPTION_KEY;
    await withSheets({}, async (calls) => {
      assert.throws(() => connection.sheet(schema), EncryptionError);
      process.env.ENCRYPTION_KEY = encryptionKey;
      assert.doesNotThrow(() => connection.sheet(schema));
      for (const key of ["", "invalid", "A".repeat(44), "+".repeat(43) + "="]) {
        assert.throws(() => connection.sheet(schema, { encryptionKey: key }), EncryptionError);
      }
      process.env.ENCRYPTION_KEY = "invalid";
      assert.doesNotThrow(db);
      assert.doesNotThrow(() => connection.sheet());
      assert.equal(calls.length, 0);
    });
  } finally {
    if (previous === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previous;
  }
});

test("Python gsab encode_cell fixtures and JS writes agree on all seven field types", async () => {
  const fields = Object.values(FieldType);
  const all = makeSchema(Object.fromEntries(fields.map((type) => [type, { type, encrypted: true }])));
  const manager = connection.sheet(all, { encryptionKey });
  // gsab fd8dd5b, cryptography 51.0.1, 32 zero bytes as the test key.
  const python = JSON.parse(readFileSync(new URL("./fixtures/fernet/python.json", import.meta.url), "utf8"));
  const row = {
    string: "Café 🗝", integer: -42, float: 1.25, boolean: false,
    date: "2024-02-29", datetime: "2025-01-02T03:04:05+00:00", json: { nested: [1, true, null, "雪"] },
  };
  await withSheets({ grid: [fields, python], gvizRows: [python] }, async (calls) => {
    assert.deepEqual(await manager.read(), [row]);
    assert.deepEqual(await manager.select().run(), [row]);
    assert.deepEqual((await manager.query("SELECT *"))[0], Object.fromEntries(fields.map((f, i) => [f, python[i]])));
    assert.deepEqual(await manager.insert({ ...row, integer: "-42", boolean: "no", date: new Date(row.date) }), row);
    const written = appendCalls(calls)[0].body.values[0];
    const cipher = await importFernet(encryptionKey);
    const plaintext = await Promise.all(written.map(async (token: string) => JSON.parse(await cipher.decrypt(token))));
    assert.deepEqual(plaintext, [...Object.values(row).slice(0, -1), JSON.stringify(row.json)]);
    assert.equal(await manager.update({ json: row.json, boolean: false }, { integer: 0 }), 1);
    assert.equal(await cipher.decrypt(cellBatches(calls)[0].body.data[0].values[0][0]), "0");
  });
});

test("optional blanks stay empty across all encrypted columns", async () => {
  const fields = Object.values(FieldType);
  const all = makeSchema(Object.fromEntries(fields.map((type) => [type, { type, encrypted: true }])));
  const manager = connection.sheet(all, { encryptionKey });
  const blank = fields.map(() => "");
  const expected = Object.fromEntries(fields.map((f) => [f, null]));
  await withSheets({ grid: [fields], gvizRows: [blank] }, async (calls) => {
    assert.deepEqual(await manager.insert(Object.fromEntries(fields.map((f) => [f, ""]))), expected);
    assert.deepEqual(await manager.insert(expected), expected);
    assert.deepEqual(await manager.read(), [expected]);
    for (const call of appendCalls(calls)) assert.deepEqual(call.body.values, [blank]);
  });
});

test("reads, client-side comparisons and projection see plaintext. Encrypted SQL conditions stay local", async () => {
  const rows = [await cells("Linus", 2), await cells("Ada", 1)];
  const manager = db();
  await withSheets({ headers, gvizRows: rows }, async (calls) => {
    assert.throws(() => manager.select().where("name", "=", "Ada"), ValidationError);
    assert.throws(() => manager.select().orderBy("id"), ValidationError);
    assert.equal(calls.length, 0);
    assert.deepEqual(await manager.read({ id: { $gte: 1 } }, { sort: "name", fields: ["id"] }), [{ id: 1 }, { id: 2 }]);
    assert.equal((await manager.get(2))?.name, "Linus");
    assert.equal((await manager.findOne({ name: "Ada" }))?.id, 1);
    assert.equal(await manager.count({ name: { $contains: "da" } }), 1);
    assert.equal((await manager.select("name").where("plan", "=", "free").run())[0].name, "Linus");
    assert.ok(calls.every((c) => !c.url.includes("Ada")));
  });
});

test("writes use live columns, fresh IVs, plaintext key matching and one key import per manager", async (t) => {
  const existing = await cells("Ada", 1);
  const second = await cells("Other", 2);
  const cipher = await importFernet(encryptionKey);
  const imports = t.mock.method((await getCrypto()).subtle, "importKey");
  const manager = db();
  await withSheets({ grid: [headers, existing, [], second] }, async (calls) => {
    const input = { name: "Grace", id: 3 };
    assert.deepEqual(await manager.insert(input), { ...input, plan: "free" });
    assert.equal(await manager.bulkInsert([input, { id: 4 }]), 2);
    const [single, bulk] = appendCalls(calls).map((c) => c.body.values);
    assert.equal(single[0][1], "free");
    assert.equal(bulk[1][0], "");
    assert.notEqual(single[0][0], bulk[0][0]);
    assert.equal(await cipher.decrypt(single[0][0]), '"Grace"');
    assert.equal(await cipher.decrypt(single[0][2]), "3");
    assert.equal(await manager.update({ id: 2 }, { name: "Linus" }), 1);
    assert.equal(await manager.updateAll({ name: null }), 2);
    assert.equal(await manager.upsert({ id: 1, name: "Augusta" }), "updated");
    assert.equal(await manager.upsert(input), "inserted");
    assert.deepEqual(await manager.bulkUpsert([
      { id: 1, name: "ignored" }, { id: 1, name: "Last" }, input,
    ]), { updated: 1, inserted: 1 });
    assert.equal(await manager.upsert({ name: "Ada", plan: "pro" }, { key: "name" }), "updated");
    const updates = cellBatches(calls).map((c) => c.body.data);
    assert.equal(updates[0][0].range, "'users'!A4");
    assert.equal(await cipher.decrypt(updates[0][0].values[0][0]), '"Linus"');
    assert.deepEqual(updates[1].map((u: any) => u.values), [[[""]], [[""]]]);
    assert.equal(await cipher.decrypt(updates[2][0].values[0][0]), '"Augusta"');
    assert.equal(await cipher.decrypt(updates[3][0].values[0][0]), '"Last"');
    assert.equal(updates[4][1].values[0][0], "pro");
    assert.equal(await manager.delete({ name: "Ada" }), 1);
    assert.equal(imports.mock.callCount(), 2);
  });
});

test("encrypted unique fields check existing, batch and final values without exposing them", async () => {
  const manager = db();
  await withSheets({ grid: [headers, await cells("Private", 1), await cells("Other", 2)] }, async (calls) => {
    const duplicate = (error: unknown) => error instanceof DuplicateKeyError && !error.message.includes("Private");
    await assert.rejects(manager.insert({ id: 1 }), duplicate);
    await assert.rejects(manager.insert({ id: 3, name: "Private" }), duplicate);
    await assert.rejects(manager.update({ id: 2 }, { name: "Private" }), duplicate);
    await assert.rejects(manager.updateAll({ name: "Private" }), duplicate);
    await assert.rejects(manager.bulkUpsert([{ id: 1, name: "Private" }, { id: 2, name: "Private" }]), duplicate);
    assert.equal(hasCellWrite(calls), false);
    assert.deepEqual(await manager.bulkUpsert([{ id: 1, name: "Other" }, { id: 2, name: "Private" }]), {
      inserted: 0, updated: 2,
    });
  });
});

test("wrong keys, plaintext, damaged tokens and non-JSON payloads cannot become row data", async () => {
  const cipher = await importFernet(encryptionKey);
  const wrong = await importFernet("B".repeat(42) + "A=");
  const [valid] = await cells("Private", 1);
  for (const value of ["Private", 9, valid.slice(1), await wrong.encrypt('"Private"'), await cipher.encrypt("Private")]) {
    const row = [value, "free", ""];
    const fail = (e: unknown) => e instanceof EncryptionError && !e.message.includes("Private") && !e.cause;
    await withSheets({ grid: [headers, row], gvizRows: [row] }, async (calls) => {
      const manager = db();
      await assert.rejects(manager.read(), fail);
      await assert.rejects(manager.updateAll({ plan: "pro" }), fail);
      assert.equal(hasCellWrite(calls), false);
    });
  }
});

test("validators see decrypted values, and errors and activity omit the secret and key", async () => {
  const events: Row[] = [];
  const manager = connection.sheet(schema, {
    encryptionKey,
    policy: { onActivity: (event) => { events.push(event); } },
    validator: {
      "~standard": {
        version: 1, vendor: "test",
        validate(input) {
          const row = input as Row;
          if (row.plan === "reject") return { issues: [{ message: String(row.name) }] };
          if (row.plan === "throw") throw new Error(String(row.name));
          return { value: { ...row, name: String(row.name).toUpperCase() } };
        },
      },
    },
  });
  const row = await cells("Private", 1);
  await withSheets({ grid: [headers, row], gvizRows: [row] }, async (calls) => {
    assert.equal((await manager.read())[0].name, "PRIVATE");
    assert.equal((await manager.insert({ id: 2, name: "Ada" })).name, "ADA");
    const cipher = await importFernet(encryptionKey);
    assert.equal(await cipher.decrypt(appendCalls(calls)[0].body.values[0][0]), '"ADA"');
    const fail = (e: unknown) => e instanceof ValidationError && !/private/i.test(e.message) && !e.cause;
    await assert.rejects(manager.update({ id: 1 }, { plan: "reject" }), fail);
    await assert.rejects(manager.update({ id: 1 }, { plan: "throw" }), fail);
    await assert.rejects(manager.update({ id: 1 }, { id: "Private" as any }), fail);
    assert.ok(events.length);
    const output = JSON.stringify([manager, events, calls]);
    assert.doesNotMatch(output, /private/i);
    assert.ok(!output.includes(encryptionKey));
  });
});

test("watch and cache ignore fresh ciphertext for equal values", async () => {
  const rows = [await cells("Ada", 1), await cells("Ada", 1), await cells("Grace", 1)];
  let i = 0;
  await withFetch(() => new Response(gvizPayload(headers, [rows[i++]])), async () => {
    const manager = db();
    const cache = createCache(manager);
    await cache.refresh();
    const first = cache.get(1);
    assert.equal(first?.name, "Ada");
    await cache.refresh();
    assert.equal(cache.get(1), first);
    await cache.refresh();
    assert.equal(cache.get(1)?.name, "Grace");
    i = 0;
    const watch = manager.watch({ interval: 0 });
    try {
      assert.equal((await watch.next()).value.added[0].name, "Ada");
      assert.equal((await watch.next()).value.updated[0].name, "Grace");
      assert.equal(i, 3);
    } finally {
      await watch.return(undefined);
    }
  });
});

test("matching an encrypted non-unique key keeps single and bulk upsert semantics", async () => {
  const manager = connection.sheet(makeSchema({
    name: { type: "string", encrypted: true }, plan: { type: "string" }, id: { type: "integer", primaryKey: true, encrypted: true },
  }), { encryptionKey });
  const grid = [headers, await cells("Ada", 1), await cells("Ada", 2)];
  await withSheets({ grid }, async (calls) => {
    const patch = { name: "Ada", plan: "pro" };
    assert.equal(await manager.upsert(patch, { key: "name" }), "updated");
    assert.deepEqual(await manager.bulkUpsert([patch], { key: "name" }), { inserted: 0, updated: 2 });
    assert.deepEqual(cellBatches(calls).map((batch) => batch.body.data.length), [2, 4]);
  });
});

test("a logged ConflictError does not print decrypted values", async () => {
  await withSheets({ grid: [headers, await cells("Secret name", 1)] }, async () => {
    const error: any = await db().delete({ id: 1 }, { expect: { plan: "pro" } }).catch((e) => e);
    assert.equal(error.conflicts[0].name, "Secret name");
    assert.doesNotMatch(JSON.stringify(error) + inspect(error), /Secret name/);
  });
});

test("expect tells JSON types apart", async () => {
  const notes = makeSchema({ id: { type: "integer" }, data: { type: "json", encrypted: true } });
  const cipher = await importFernet(encryptionKey);
  for (const [before, after] of [["1", 1], [[true], [1]], [{ a: 1 }, null]]) {
    const grid = [["id", "data"], [1, await cipher.encrypt(JSON.stringify(JSON.stringify(before)))]];
    await withSheets({ grid }, async () => {
      const manager = connection.sheet(notes, { encryptionKey });
      assert.equal(await manager.update({ id: 1 }, { id: 2 }, { expect: { data: before } }), 1);
      await assert.rejects(manager.delete({ id: 1 }, { expect: { data: after } }), ConflictError);
    });
  }
});

test("encryption set before the sheet is opened counts, and a later change stops every write", async () => {
  class Column { type = "string" as const; get encrypted() { return true; } }
  const fields: any = { id: { type: "integer" }, note: new Column(), plain: { type: "string" } };
  const late = new Schema({ name: "t", fields });
  fields.plain.encrypted = true;
  const open = () => connection.sheet(late, { encryptionKey });
  await withSheets({ grid: [["id", "note", "plain"], [1, "", ""]] }, async (calls) => {
    await open().insert({ id: 2, note: "private", plain: "late" });
    for (const cell of appendCalls(calls)[0].body.values[0].slice(1)) assert.match(cell, /^gAAAA/);
    const changes = [
      () => { fields.plain.encrypted = false; },
      () => { fields.id.encrypted = true; },
      () => { late.fields = { id: { type: "integer" }, note: { type: "string" } }; },
    ];
    for (const change of changes) {
      const manager = open();
      change();
      calls.length = 0;
      await assert.rejects(manager.insert({ id: 3, note: "x", plain: "y" }), EncryptionError);
      await assert.rejects(manager.update({ id: 1 }, { note: "x" }), EncryptionError);
      await assert.rejects(manager.upsert({ id: 1, note: "x" }, { key: "id" }), EncryptionError);
      assert.throws(() => manager.select("id").where("note", "=", "x"), EncryptionError);
      assert.equal(calls.length, 0);
    }
  });
});

test("expect tells an empty JSON string and unreadable numbers from a blank cell", async () => {
  const notes = makeSchema({ id: { type: "integer" }, data: { type: "json" }, qty: { type: "integer" } });
  const sheet = (data: string, qty: string) => ({ grid: [["id", "data", "qty"], [1, data, qty]] });
  const remove = (expect: any) => connection.sheet(notes).delete({ id: 1 }, { expect });
  await withSheets(sheet('""', "pending"), async () => {
    await assert.rejects(remove({ qty: null }), ConflictError);
    await assert.rejects(remove({ data: null }), ConflictError);
    assert.equal(await remove({ data: "" }), 1);
  });
  await withSheets(sheet("", ""), async () => {
    await assert.rejects(remove({ data: "" }), ConflictError);
    assert.equal(await remove({ data: null, qty: "" }), 1);
  });
});

test("charts refuse encrypted fields before any request", async () => {
  await withSheets({}, async (calls) => {
    await assert.rejects(db().chart({ x: "plan", y: "id" }), { name: "ValidationError", message: /encrypted field 'id'/ });
    assert.equal(calls.length, 0);
  });
});

test("hiding or reordering fields keeps their encryption", async () => {
  const note = { type: "string", encrypted: true } as const;
  const plain = { type: "string", encrypted: true } as const;
  const id = { type: "integer", primaryKey: true } as const;
  const cipher = await importFernet(encryptionKey);
  const grid = [["id", "note", "plain"], [1, await cipher.encrypt('"a"'), await cipher.encrypt('"b"')]];
  const changes: ((s: Schema) => void)[] = [
    (s) => { Object.defineProperty(s.fields, "note", { enumerable: false }); },
    (s) => { s.fields = { plain, note, id }; },
  ];
  for (const change of changes) {
    for (const reopen of [false, true]) {
      const users = new Schema({ name: "users", fields: { id, note, plain } });
      let manager = connection.sheet(users, { encryptionKey });
      change(users);
      if (reopen) manager = connection.sheet(users, { encryptionKey });
      await withSheets({ grid }, async (calls) => {
        assert.equal(await manager.update({ id: 1 }, { note: "Private" }), 1);
        const [[cell]] = cellBatches(calls)[0].body.data[0].values;
        assert.equal(await cipher.decrypt(cell), '"Private"');
      });
    }
  }
});

test("a field added after the schema was defined stops writes instead of being dropped", async () => {
  for (const encrypted of [false, true]) {
    const users = makeSchema({ id: { type: "integer", primaryKey: true } });
    const before = connection.sheet(users);
    users.fields.note = { type: "string", encrypted };
    for (const manager of [before, connection.sheet(users)]) {
      await withSheets({ grid: [["id"], [1]] }, async (calls) => {
        const refused = (e: unknown) => e instanceof ValidationError && e.message.includes("note");
        await assert.rejects(manager.update({ id: 1 }, { note: "x" }), refused);
        await assert.rejects(manager.insert({ id: 2, note: "x" }), refused);
        assert.equal(calls.length, 0);
      });
      await withSheets({ headers: ["id"], gvizRows: [[1]] }, async () => {
        assert.equal((await manager.read()).length, 1);
        await assert.rejects(manager.read({ note: "x" }), ValidationError);
      });
    }
  }
});

test("a compiled module works as schema fields", async () => {
  const module = Object.defineProperty({ id: { type: "integer", primaryKey: true }, note: { type: "string" } } as const, "__esModule", { value: true });
  const manager = connection.sheet(new Schema({ name: "users", fields: module }));
  await withSheets({ grid: [["id", "note"], [1, "a"]] }, async (calls) => {
    assert.equal(await manager.update({ id: 1 }, { note: "b" }), 1);
    await manager.insert({ id: 2, note: "c" });
    assert.equal(cellBatches(calls).length, 1);
    assert.equal(appendCalls(calls).length, 1);
  });
});

test("names every object inherits are not fields", async () => {
  for (const name of ["constructor", "toString"]) {
    const users = makeSchema({ id: { type: "integer", primaryKey: true }, [name]: { type: "integer" } });
    delete users.fields[name];
    for (const schema of [users, makeSchema({ id: { type: "integer", primaryKey: true } })]) {
      const manager = connection.sheet(schema);
      await withSheets({ grid: [["id", name], [1, "1"]] }, async (calls) => {
        await assert.rejects(manager.delete({ [name]: { $ne: 1 } }), ValidationError);
        await assert.rejects(manager.read({ [name]: 1 }), ValidationError);
        await assert.rejects(manager.read({}, { sort: name }), ValidationError);
        await assert.rejects(manager.read({}, { fields: [name] }), ValidationError);
        await assert.rejects(manager.upsert({ id: 1 }, { key: name }), ValidationError);
        assert.equal(calls.length, 0);
      });
    }
  }
});

test("a field removed after the schema was defined stops writes and filters on it", async () => {
  const removals: ((fields: Row) => void)[] = [(f) => { delete f.qty; }, (f) => { f.qty = undefined; }];
  for (const remove of removals) {
    const users = makeSchema({ id: { type: "integer", primaryKey: true }, qty: { type: "integer" } });
    remove(users.fields);
    const manager = connection.sheet(users);
    await withSheets({ grid: [["id", "qty"], [1, "1"]] }, async (calls) => {
      await assert.rejects(manager.delete({ qty: { $ne: 1 } }), ValidationError);
      await assert.rejects(manager.read({ qty: 1 }), ValidationError);
      assert.equal(calls.length, 0);
    });
  }
});

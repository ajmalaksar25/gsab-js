import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { connect, createClient } from "../src/index.ts";
import { AccessPolicy } from "../src/policy.ts";
import { GSABError, PolicyError, ValidationError } from "../src/errors.ts";
import { loadAccessPolicy, saveAccessPolicy } from "../src/node.ts";
import { PEOPLE_GRID, PEOPLE_GVIZ_ROWS, PEOPLE_HEADERS, SID, peopleSchema, sheetFor, withSheets } from "./helpers.ts";

const mock = { grid: PEOPLE_GRID, headers: PEOPLE_HEADERS, gvizRows: PEOPLE_GVIZ_ROWS };
const db = (policy?: AccessPolicy) => sheetFor(peopleSchema(), policy);

test("AccessPolicy defaults are permissive and PolicyError subclasses GSABError", () => {
  const p = new AccessPolicy();
  p.ensureWritable("insert");
  p.ensureSheetAllowed("ANY");
  p.ensureDestructiveOk("delete", false);
  assert.equal(p.resolveShareRole(), "reader");
  assert.equal(p.resolveShareRole("editor"), "writer");
  assert.equal(p.resolveShareRole("viewer"), "reader");
  assert.ok(new PolicyError("x") instanceof GSABError);
});

test("AccessPolicy validates roles, role ordering, and allowedSheets", () => {
  const p = new AccessPolicy({ defaultShareRole: "editor", maxShareRole: "edit" });
  assert.equal(p.defaultShareRole, "writer");
  assert.equal(p.maxShareRole, "writer");
  const invalid: Array<() => void> = [
    () => void new AccessPolicy({ defaultShareRole: "owner" as any }),
    () => void new AccessPolicy({ defaultShareRole: "writer", maxShareRole: "reader" }),
    () => void new AccessPolicy({ allowedSheets: "SHEET" as any }),
    () => void new AccessPolicy({ allowedSheets: ["ok", 2] as any }),
    () => new AccessPolicy({ readOnly: true }).ensureWritable("insert"),
    () => new AccessPolicy({ allowedSheets: ["A"] }).ensureSheetAllowed("B"),
    () => new AccessPolicy({ allowShare: false }).resolveShareRole("reader"),
    () => new AccessPolicy({ maxShareRole: "reader" }).resolveShareRole("writer"),
    () => new AccessPolicy({ confirmDestructive: true }).ensureDestructiveOk("delete", false),
  ];
  for (const fn of invalid) assert.throws(fn);
  assert.throws(invalid[0], ValidationError);
  assert.throws(invalid[1], /exceeds/);
  for (const fn of invalid.slice(4)) assert.throws(fn, PolicyError);
});

test("AccessPolicy emits activity without ever throwing", async () => {
  const events: unknown[] = [];
  new AccessPolicy({ onActivity: (event) => void events.push(event) }).emit({ op: "read" });
  assert.deepEqual(events, [{ op: "read" }]);
  new AccessPolicy({
    onActivity: () => {
      throw new Error("boom");
    },
  }).emit({ op: "read" });
  new AccessPolicy({ onActivity: async () => Promise.reject(new Error("boom")) }).emit({ op: "read" });
  await new Promise((resolve) => setImmediate(resolve));
});

test("AccessPolicy snake_case JSON round-trips the Python profile format exactly", () => {
  const p = new AccessPolicy({
    readOnly: true,
    allowedSheets: ["A", "B"],
    allowShare: false,
    defaultShareRole: "viewer",
    maxShareRole: "editor",
    confirmDestructive: true,
    onActivity: () => {},
  });
  assert.deepEqual(p.toJSON(), {
    read_only: true,
    allowed_sheets: ["A", "B"],
    allow_share: false,
    default_share_role: "reader",
    max_share_role: "writer",
    confirm_destructive: true,
  });
  const loaded = AccessPolicy.fromJSON(JSON.stringify(p));
  assert.deepEqual(loaded.toJSON(), p.toJSON());
  assert.equal(loaded.onActivity, undefined);
  assert.equal(AccessPolicy.fromJSON({ read_only: true, bogus: 1 }).readOnly, true);
  assert.throws(() => AccessPolicy.fromJSON("{"), ValidationError);
});

test("loadAccessPolicy and saveAccessPolicy round-trip a Node profile", () => {
  const dir = mkdtempSync(join(tmpdir(), "gsab-policy-"));
  try {
    const path = join(dir, "policy.json");
    const original = new AccessPolicy({ readOnly: true, allowedSheets: ["A"], maxShareRole: "reader" });
    saveAccessPolicy(original, path);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf-8"))), [
      "read_only",
      "allowed_sheets",
      "allow_share",
      "default_share_role",
      "max_share_role",
      "confirm_destructive",
    ]);
    assert.deepEqual(loadAccessPolicy(path).toJSON(), original.toJSON());
    writeFileSync(path, "\uFEFF" + JSON.stringify({ default_share_role: "viewer", max_share_role: "comment" }));
    const bom = loadAccessPolicy(path);
    assert.equal(bom.defaultShareRole, "reader");
    assert.equal(bom.maxShareRole, "commenter");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readOnly policy blocks every mutation before any network call", async () => {
  const manager = db(new AccessPolicy({ readOnly: true }));
  await withSheets(mock, async (calls) => {
    const mutations: Array<() => Promise<unknown>> = [
      () => manager.insert({ id: 9, name: "x" }),
      () => manager.bulkInsert([{ id: 9, name: "x" }]),
      () => manager.update({ id: 1 }, { name: "x" }),
      () => manager.upsert({ id: 1, name: "x" }),
      () => manager.bulkUpsert([{ id: 1, name: "x" }]),
      () => manager.delete({ id: 1 }),
      () => manager.share(),
      () => manager.unshare(),
      () => manager.addTab(),
      () => manager.ensureTab(),
      () => manager.renameSheet("x"),
      () => manager.deleteSheet({ confirm: true }),
    ];
    for (const mutate of mutations) await assert.rejects(mutate, PolicyError);
    const unbound = createClient({ auth: { getToken: async () => "TOK" }, policy: new AccessPolicy({ readOnly: true }) }).sheet(peopleSchema());
    await assert.rejects(() => unbound.createSheet("x"), PolicyError);
    assert.equal(calls.length, 0);
  });
});

test("allowedSheets is enforced before network calls, while created sheets are exempt", async () => {
  await withSheets(mock, async (calls) => {
    const manager = db(new AccessPolicy({ allowedSheets: ["OTHER"] }));
    await assert.rejects(() => manager.read(), PolicyError);
    await assert.rejects(() => manager.insert({ id: 9, name: "x" }), PolicyError);
    assert.equal(calls.length, 0);
  });
  await withSheets({ ...mock, createdId: "MINE" }, async (calls) => {
    const conn = connect({ auth: { getToken: async () => "TOK" }, policy: { allowedSheets: [] } });
    const manager = conn.sheet(peopleSchema());
    assert.equal(await manager.createSheet("created"), "MINE");
    await manager.insert({ id: 9, name: "Ada" });
    assert.ok(calls.some((c) => c.url.includes(":append")));
  });
});

test("sheet() policy overrides connection policy and share uses defaults/caps", async () => {
  const conn = connect({
    spreadsheetId: SID,
    auth: { getToken: async () => "TOK" },
    policy: new AccessPolicy({ allowShare: false }),
  });
  const manager = conn.sheet(peopleSchema(), {
    policy: new AccessPolicy({ defaultShareRole: "commenter", maxShareRole: "commenter" }),
  });
  await withSheets(mock, async (calls) => {
    await manager.share();
    assert.equal(calls.find((c) => c.url.includes("/permissions") && c.method === "POST")!.body.role, "commenter");
    await assert.rejects(() => manager.share("writer"), PolicyError);
  });
});

test("confirmDestructive gates delete/deleteSheet and activity events fire", async () => {
  const events: Record<string, unknown>[] = [];
  const manager = db(new AccessPolicy({ confirmDestructive: true, onActivity: (e) => void events.push(e) }));
  await withSheets(mock, async (calls) => {
    await assert.rejects(() => manager.delete({ id: 1 }), PolicyError);
    await assert.rejects(() => manager.deleteSheet(), PolicyError);
    assert.equal(calls.length, 0);
    assert.equal(await manager.delete({ id: 1 }, { confirm: true }), 1);
    await manager.deleteSheet({ confirm: true });
    assert.ok(calls.some((c) => c.url.includes("/drive/v3/files/") && c.method === "DELETE"));
    assert.deepEqual(events.map((e) => e.op), ["delete", "delete_sheet"]);
  });
});

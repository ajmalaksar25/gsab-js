import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSheetId, SheetConnection } from "../src/connection.ts";
import {
  APIError,
  AuthError,
  GSABError,
  NotFoundError,
  PermissionDeniedError,
  QuotaExceededError,
  ValidationError,
  errorForStatus,
} from "../src/errors.ts";
import { Schema } from "../src/schema.ts";
import { cellBatches, hasCellWrite, withSheets } from "./helpers.ts";

test("Schema rejects encrypted fields instead of silently writing plaintext", () => {
  assert.throws(
    () =>
      new Schema({
        name: "users",
        fields: {
          id: { type: "integer", primaryKey: true },
          secret: { type: "string", encrypted: true },
        },
      }),
    (e: unknown) =>
      e instanceof ValidationError &&
      /not yet supported/.test((e as Error).message) &&
      /secret/.test((e as Error).message),
  );
});

test("Schema still accepts unencrypted fields and derives primary/unique fields", () => {
  const schema = new Schema({
    name: "users",
    fields: {
      id: { type: "integer", primaryKey: true },
      email: { type: "string", unique: true },
      name: { type: "string", encrypted: false },
    },
  });
  assert.equal(schema.primaryKey, "id");
  assert.deepEqual(schema.uniqueFields.sort(), ["email", "id"]);
});

test("parseSheetId extracts the complete id segment from a Google Sheets URL", () => {
  const id = "1abcDEF-_xyz";
  assert.equal(parseSheetId(`https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`), id);
  assert.equal(parseSheetId(`https://docs.google.com/spreadsheets/u/0/d/${id}/edit?usp=sharing`), id);
  assert.equal(parseSheetId(id), id);
});

test("parseSheetId rejects malformed ids instead of allowing path/query injection", () => {
  for (const bad of ["abc/def", "abc?x=1", "abc#x", "abc def", "", "abc$def"]) {
    assert.throws(() => parseSheetId(bad), ValidationError, bad);
  }
  assert.throws(
    () => parseSheetId("https://docs.google.com/spreadsheets/d/abc$def/edit"),
    ValidationError,
  );
});

test("SheetConnection applies validation to both string and object forms", () => {
  assert.throws(() => new SheetConnection("bad/id"), ValidationError);
  assert.throws(() => new SheetConnection({ spreadsheetId: "bad?id" }), ValidationError);
});

test("GSABError carries cause and subclasses map HTTP statuses", () => {
  const cause = new Error("socket reset");
  const err = new GSABError("wrapped", { cause });
  assert.equal(err.cause, cause);
  assert.equal(err.name, "GSABError");

  assert.ok(errorForStatus(401, "bad token") instanceof AuthError);
  assert.ok(errorForStatus(403, "userRateLimitExceeded") instanceof QuotaExceededError);
  assert.ok(errorForStatus(403, "insufficient permissions") instanceof PermissionDeniedError);
  assert.ok(errorForStatus(404, "missing") instanceof NotFoundError);
  assert.ok(errorForStatus(429, "slow down") instanceof QuotaExceededError);
  assert.ok(errorForStatus(400, "bad request") instanceof ValidationError);
  assert.ok(errorForStatus(500, "boom") instanceof APIError);
});

test("parseSheetId rejects the URL of another kind of Google file", () => {
  for (const kind of ["document", "presentation", "forms"]) {
    assert.throws(() => parseSheetId(`https://docs.google.com/${kind}/d/1abc/edit`), /not a spreadsheet/);
  }
});

test("an empty string is refused, and empty options leave the connection unbound", () => {
  assert.throws(() => new SheetConnection(""), ValidationError);
  assert.equal(new SheetConnection({}).spreadsheetId, "");
  assert.equal(new SheetConnection({ url: "" }).spreadsheetId, "");
});

test("a URL's gid selects the tab of a schemaless sheet, for reads and queries", async () => {
  const base = "https://docs.google.com/spreadsheets/d/1abc/edit";
  const tabOf = (conn: SheetConnection, schema?: { name: string; fields: {} }) =>
    withSheets({ gvizRows: [] }, async (calls) => {
      const db = conn.sheet(schema);
      await db.read();
      await db.query("SELECT A");
      const picked = calls.map((c) => ["sheet", "gid"].map((p) => new URL(c.url).searchParams.get(p)));
      assert.deepEqual(picked[0], picked[1]);
      return picked[0];
    });
  assert.deepEqual(await tabOf(new SheetConnection(`${base}#gid=123`)), [null, "123"]);
  assert.deepEqual(await tabOf(new SheetConnection({ url: `${base}?gid=123` })), [null, "123"]);
  assert.deepEqual(await tabOf(new SheetConnection(`${base}?usp=sharing&gid=1#gid=0&range=A1`)), [null, "0"]);
  assert.deepEqual(await tabOf(new SheetConnection(`${base}#gid=123`), { name: "users", fields: {} }), ["users", null]);
  for (const plain of [base, "1abc", `${base}?usp=sharing`]) {
    assert.deepEqual(await tabOf(new SheetConnection(plain)), [null, null], plain);
  }
  const rebound = new SheetConnection(`${base}#gid=123`);
  rebound.spreadsheetId = "another";
  assert.deepEqual(await tabOf(rebound), [null, null]);
});

test("a gid Google rejects is reported, not replaced by the first tab", async () => {
  const gvizText = 'setResponse({"status":"error","errors":[{"message":"INVALID_GID"}]});';
  await withSheets({ gvizText }, async (calls) => {
    await assert.rejects(() => new SheetConnection("https://docs.google.com/spreadsheets/d/1abc/edit#gid=9").sheet().read(), /INVALID_GID/);
    assert.equal(calls.length, 1);
  });
});

test("schemaless writes go to the tab the reads use", async () => {
  const tabs = [{ sheetId: 0, title: "first" }, { sheetId: 7, title: "second" }];
  const open = (gid: number) =>
    new SheetConnection({ url: `https://docs.google.com/spreadsheets/d/1abc/edit#gid=${gid}`, auth: { getToken: async () => "TOK" } }).sheet();
  await withSheets({ tabs }, async (calls) => {
    assert.equal(await open(7).update({ id: "1" }, { plan: "x" }), 1);
    assert.equal(cellBatches(calls)[0]!.body.data[0].range, "'second'!C2");
    assert.match(open(7).csvUrl, /&gid=7$/);
    calls.length = 0;
    await assert.rejects(() => open(8).insert({ id: 2 }), NotFoundError);
    assert.equal(hasCellWrite(calls), false);
  });
});

test("a schemaless write follows a tab renamed since the last write", async () => {
  const tabs = [{ sheetId: 0, title: "old" }];
  await withSheets({ tabs }, async (calls) => {
    const db = new SheetConnection({ spreadsheetId: "S", auth: { getToken: async () => "TOK" } }).sheet();
    await db.update({ id: "1" }, { plan: "x" });
    tabs[0]!.title = "new";
    await db.update({ id: "1" }, { plan: "y" });
    assert.deepEqual(cellBatches(calls).map((c) => c.body.data[0].range), ["'old'!C2", "'new'!C2"]);
  });
});

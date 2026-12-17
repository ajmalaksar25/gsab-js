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

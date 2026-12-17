import assert from "node:assert/strict";
import { test } from "node:test";

import { connect } from "../src/index.ts";
import { AccessPolicy } from "../src/policy.ts";
import { ValidationError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";
import {
  PEOPLE_GRID,
  PEOPLE_GVIZ_ROWS,
  PEOPLE_HEADERS,
  SID,
  jsonResponse,
  peopleSchema,
  sheetFor,
  withSheets,
} from "./helpers.ts";

const mock = { grid: PEOPLE_GRID, headers: PEOPLE_HEADERS, gvizRows: PEOPLE_GVIZ_ROWS };
const db = () => sheetFor(peopleSchema());

test("column maps schema field names to base-26 letters and rejects unknown/no schema", () => {
  assert.equal(db().column("id"), "A");
  assert.equal(db().column("email"), "G");
  const wide = new Schema({
    name: "wide",
    fields: Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`f${i}`, { type: "string" as const }])),
  });
  const wideDb = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(wide);
  assert.equal(wideDb.column("f25"), "Z");
  assert.equal(wideDb.column("f26"), "AA");
  assert.equal(wideDb.column("f27"), "AB");
  assert.throws(() => db().column("missing"), ValidationError);
  assert.throws(() => connect(SID).sheet().column("id"), ValidationError);
});

test("addTab writes addSheet plus headers and caches the gid; ensureTab no-ops when present", async () => {
  const manager = db();
  await withSheets(mock, async (calls) => {
    assert.equal(await manager.addTab(), 77);
    const add = calls.find((c) => c.body?.requests?.[0]?.addSheet)!;
    assert.equal(add.url, `https://sheets.googleapis.com/v4/spreadsheets/${SID}:batchUpdate`);
    assert.equal(add.body.requests[0].addSheet.properties.title, "users");
    assert.equal(add.body.requests[0].addSheet.properties.gridProperties.columnCount, 26);
    const header = calls.find((c) => c.method === "PUT")!;
    assert.match(header.url, /A1%3AG1/);
    assert.deepEqual(header.body.values, [PEOPLE_HEADERS]);
    const before = calls.length;
    assert.equal(await manager.ensureTab(), 77);
    assert.equal(calls.length, before);
    assert.equal(manager.csvUrl.endsWith("&gid=77"), true);
  });
});

test("ensureTab checks tabs first and adds only when absent", async () => {
  await withSheets({ ...mock, tabs: [{ sheetId: 5, title: "users" }] }, async (calls) => {
    assert.equal(await db().ensureTab(), 5);
    assert.ok(!calls.some((c) => c.body?.requests?.[0]?.addSheet));
  });
  await withSheets({ ...mock, tabs: [{ sheetId: 5, title: "other" }] }, async (calls) => {
    assert.equal(await db().ensureTab(), 77);
    assert.ok(calls.some((c) => c.body?.requests?.[0]?.addSheet));
  });
});

test("renameSheet uses updateSpreadsheetProperties", async () => {
  await withSheets(mock, async (calls) => {
    await db().renameSheet("Renamed DB");
    assert.deepEqual(calls.find((c) => c.url.endsWith(`${SID}:batchUpdate`))!.body.requests, [
      { updateSpreadsheetProperties: { properties: { title: "Renamed DB" }, fields: "title" } },
    ]);
    await assert.rejects(() => db().renameSheet(" "), ValidationError);
  });
});

test("deleteSheet deletes through Drive and unbinds; permission failure falls back to clearing rows", async () => {
  for (const driveDeleteStatus of [200, 403]) {
    const conn = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
    const manager = conn.sheet(peopleSchema());
    await withSheets({ ...mock, driveDeleteStatus }, async (calls) => {
      await manager.deleteSheet();
      if (driveDeleteStatus === 200) {
        assert.ok(calls.some((c) => c.url === `https://www.googleapis.com/drive/v3/files/${SID}?supportsAllDrives=true` && c.method === "DELETE"));
      } else {
        const clear = calls.find((c) => c.url.includes(":clear"))!;
        assert.equal(clear.method, "POST");
        assert.match(clear.url, /A2%3AG:clear$/);
      }
      assert.equal(conn.spreadsheetId, "");
    });
  }
});

test("deleteSheet falls back for accessNotConfigured and clears beyond Z with a quoted tab", async () => {
  const wideTab = new Schema({
    name: "Ada's Data",
    fields: Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`c${i}`, { type: "string" as const }])),
  });
  const manager = connect({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } }).sheet(wideTab);
  await withSheets(
    {
      route: (u, init) =>
        u.includes("/drive/v3/files/") && (init.method ?? "GET") === "DELETE"
          ? jsonResponse({ error: { message: "accessNotConfigured: Drive API has not been used" } }, 403)
          : undefined,
    },
    async (calls) => {
      await manager.deleteSheet({ confirm: true });
      assert.match(decodeURIComponent(calls.find((c) => c.url.includes(":clear"))!.url), /'Ada''s Data'!A2:AB:clear$/);
    },
  );
});

test("share creates an anyone permission with canonical roles and returns the URL", async () => {
  await withSheets(mock, async (calls) => {
    assert.equal(await db().share("editor"), `https://docs.google.com/spreadsheets/d/${SID}/edit`);
    assert.deepEqual(calls.find((c) => c.url.includes("/permissions") && c.method === "POST")!.body, {
      type: "anyone",
      role: "writer",
    });
  });
});

test("count and addTab emit Python-compatible activity ops", async () => {
  const events: Record<string, unknown>[] = [];
  const manager = sheetFor(peopleSchema(), new AccessPolicy({ onActivity: (e) => void events.push(e) }));
  await withSheets(mock, async () => {
    assert.equal(await manager.count(), 3);
    assert.equal(await manager.addTab(), 77);
    assert.deepEqual(events, [
      { op: "count", sheet_id: SID, count: 3 },
      { op: "create_tab", sheet_id: SID, tab: "users", tab_id: 77 },
    ]);
  });
});

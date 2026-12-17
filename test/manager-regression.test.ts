import assert from "node:assert/strict";
import { test } from "node:test";

import { SheetConnection } from "../src/connection.ts";
import { DuplicateKeyError, NotFoundError, ValidationError } from "../src/errors.ts";
import { Schema } from "../src/schema.ts";

const SID = "SHEET_ID";
const schema = new Schema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    email: { type: "string", unique: true },
    plan: { type: "string", default: "free" },
    age: { type: "integer" },
    active: { type: "boolean" },
    meta: { type: "json" },
    note: { type: "string" },
    nick: { type: "string" },
    nullfield: { type: "string" },
  },
});
const HEADERS = ["id", "name", "email", "plan", "age", "active", "meta", "note", "nick", "nullfield"];

const GRID = [
  HEADERS,
  ["1", "Ada", "ada@x", "pro", "36", "true", '{"a":1,"b":2}', "hello world", "", ""],
  [], // blank spacer at sheet row 3 — row 4 below must keep its true rowIndex
  ["2", "Linus", "linus@x", "free", "30", "false", '{"b":2,"a":1}', "other", "linus", ""],
  ["3", "Grace", "grace@x", "team", "40", "true", '{"x":1}', "world peace", "", ""],
];

const GVIZ_ROWS = [
  [1, "Ada", "ada@x", "pro", 36, true, '{"a":1,"b":2}', "hello world", null, null],
  [2, "Linus", "linus@x", "free", 30, false, '{"b":2,"a":1}', "other", "linus", ""],
  [3, "Grace", "grace@x", "team", 40, true, '{"x":1}', "world peace", null, null],
];

interface Call {
  url: string;
  method: string;
  body: any;
  init: RequestInit;
}

function gvizPayload(rows: unknown[][] = GVIZ_ROWS): string {
  return `google.visualization.Query.setResponse(${JSON.stringify({
    table: {
      cols: HEADERS.map((label) => ({ label })),
      rows: rows.map((r) => ({ c: r.map((v) => (v === null ? null : { v })) })),
    },
  })});`;
}

function installFetch(opts: { grid?: unknown[][]; tabTitle?: string; gvizText?: string } = {}) {
  const calls: Call[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, method, body, init });
    let json: unknown = {};
    let text: string | undefined;
    if (u.includes("/gviz/tq")) text = opts.gvizText ?? gvizPayload();
    else if (u.includes("?fields=sheets.properties"))
      json = { sheets: [{ properties: { sheetId: 42, title: opts.tabTitle ?? "users" } }] };
    else if (u.includes("/values/") && method === "GET") json = { values: opts.grid ?? GRID };
    if (text !== undefined) return new Response(text, { status: 200 });
    return new Response(JSON.stringify(json), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function db() {
  const conn = new SheetConnection({ spreadsheetId: SID, auth: { getToken: async () => "TOK" } });
  return conn.sheet(schema);
}

test("_grid uses typed render options and blank spacers do not shift real row indices", async () => {
  const { calls, restore } = installFetch();
  try {
    assert.equal(await db().update({ id: 2 }, { plan: "team" }), 1);
    const gridRead = calls.find((c) => c.url.includes("/values/") && c.method === "GET")!;
    assert.match(gridRead.url, /valueRenderOption=UNFORMATTED_VALUE/);
    assert.match(gridRead.url, /dateTimeRenderOption=FORMATTED_STRING/);
    const batch = calls.find((c) => c.url.endsWith("/values:batchUpdate"))!;
    assert.equal(batch.body.data[0].range, "'users'!D4"); // row 4, not compacted row 3
  } finally {
    restore();
  }
});

test("update and delete reject empty filters before touching the network", async () => {
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(() => db().update({}, { plan: "x" }), ValidationError);
    await assert.rejects(() => db().delete({}), ValidationError);
    await assert.rejects(() => db().update(undefined as any, { plan: "x" }), ValidationError);
    assert.equal(calls.length, 0);
  } finally {
    restore();
  }
});

test("update and upsert reject unknown or misspelled schema fields", async () => {
  const { restore } = installFetch();
  try {
    await assert.rejects(() => db().update({ emial: "ada@x" }, { plan: "x" }), /filter.*not in the schema/);
    await assert.rejects(() => db().update({ id: 1 }, { emial: "a@x" }), /update\(\).*not in the schema/);
    await assert.rejects(() => db().upsert({ id: 1, emial: "a@x" }), /upsert\(\).*not in the schema/);
  } finally {
    restore();
  }
});

test("update enforces unique fields against other rows but allows the row's own value", async () => {
  {
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(() => db().update({ id: 1 }, { email: "linus@x" }), DuplicateKeyError);
      assert.ok(!calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
  {
    const { restore } = installFetch();
    try {
      assert.equal(await db().update({ id: 1 }, { email: "ada@x" }), 1);
    } finally {
      restore();
    }
  }
});

test("multi-row update setting a unique column to one non-null value is rejected", async () => {
  const { calls, restore } = installFetch();
  try {
    await assert.rejects(
      () => db().update({ age: { $gt: 20 } }, { email: "same@x" }),
      (e: unknown) => e instanceof DuplicateKeyError && /3 rows/.test((e as Error).message),
    );
    assert.ok(!calls.some((c) => c.url.endsWith("/values:batchUpdate")));
  } finally {
    restore();
  }
});

test("upsert enforces non-key unique fields on both insert and update branches", async () => {
  {
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(
        () => db().upsert({ id: 9, name: "New", email: "ada@x" }),
        DuplicateKeyError,
      );
      assert.ok(!calls.some((c) => c.url.includes(":append")));
    } finally {
      restore();
    }
  }
  {
    const { calls, restore } = installFetch();
    try {
      await assert.rejects(() => db().upsert({ id: 1, email: "linus@x" }), DuplicateKeyError);
      assert.ok(!calls.some((c) => c.url.endsWith("/values:batchUpdate")));
    } finally {
      restore();
    }
  }
  {
    const { restore } = installFetch();
    try {
      assert.equal(await db().upsert({ id: 1, email: "ada@x", plan: "pro" }), "updated");
    } finally {
      restore();
    }
  }
});

test("_sheetGid throws NotFoundError instead of falling back to the first tab", async () => {
  const { calls, restore } = installFetch({ tabTitle: "OtherTab" });
  try {
    await assert.rejects(
      () => db().delete({ id: 1 }),
      (e: unknown) => e instanceof NotFoundError && /OtherTab/.test((e as Error).message),
    );
    assert.ok(!calls.some((c) => c.url.endsWith(`${SID}:batchUpdate`)));
  } finally {
    restore();
  }
});

test("_sheetGid refreshes live gid on destructive delete so renamed tabs cannot be hit", async () => {
  const { calls, restore } = installFetch();
  try {
    const manager = db();
    assert.equal(await manager.delete({ id: 1 }), 1);
    assert.equal(await manager.delete({ id: 1 }), 1);
    const metadataReads = calls.filter((c) => c.url.includes("?fields=sheets.properties"));
    assert.equal(metadataReads.length, 2);
    const deletes = calls.filter((c) => c.url.endsWith(`${SID}:batchUpdate`));
    assert.equal(deletes.length, 2);
    assert.equal(deletes[0].body.requests[0].deleteDimension.range.sheetId, 42);
    assert.ok(manager.csvUrl.includes("gid=42"));
  } finally {
    restore();
  }
});

test("read applies all ten filter operators with null-safe semantics", async () => {
  const cases: Array<[Record<string, unknown>, number[]]> = [
    [{ age: { $eq: 36 } }, [1]],
    [{ age: { $ne: 36 } }, [2, 3]],
    [{ age: { $gt: 30 } }, [1, 3]],
    [{ age: { $gte: 36 } }, [1, 3]],
    [{ age: { $lt: 36 } }, [2]],
    [{ age: { $lte: 30 } }, [2]],
    [{ age: { $in: [30, 40] } }, [2, 3]],
    [{ age: { $nin: [30, 40] } }, [1]],
    [{ note: { $contains: "world" } }, [1, 3]],
    [{ note: { $regex: "^hello" } }, [1]],
    [{ note: { $regex: /^hello/ } }, [1]], // native RegExp targets use the regex itself
    [{ nullfield: { $contains: "null" } }, []], // null never stringifies into a match
    [{ nullfield: { $regex: "^null$" } }, []],
    [{ note: { $contains: null } }, []],
    [{ note: { $regex: null } }, []],
    [{ nullfield: { $gt: "a" } }, []],
    [{ meta: { $eq: { a: 1, b: 2 } } }, [1, 2]], // key order insensitive
  ];
  const { restore } = installFetch();
  try {
    for (const [filters, expected] of cases) {
      const rows = await db().read(filters);
      assert.deepEqual(rows.map((r) => r.id), expected, JSON.stringify(filters));
    }
  } finally {
    restore();
  }
});

test("object equality filters are key-order insensitive and invalid regex throws ValidationError", async () => {
  const { restore } = installFetch();
  try {
    assert.deepEqual((await db().read({ meta: { b: 2, a: 1 } })).map((r) => r.id), [1, 2]);
    await assert.rejects(() => db().read({ note: { $regex: "[" } }), ValidationError);
    await assert.rejects(() => db().read({ note: { $bogus: "x" } }), /Unknown filter operator/);
  } finally {
    restore();
  }
});

test("query forwards SQL and the tab to gviz", async () => {
  const { calls, restore } = installFetch();
  try {
    const rows = await db().query("SELECT A, D WHERE D = 'pro' ORDER BY A");
    assert.equal(rows.length, 3);
    const url = new URL(calls.find((c) => c.url.includes("/gviz/tq"))!.url);
    assert.equal(url.searchParams.get("tq"), "SELECT A, D WHERE D = 'pro' ORDER BY A");
    assert.equal(url.searchParams.get("sheet"), "users");
  } finally {
    restore();
  }
});

test("watch passes signal into read and does not yield rows read after abort", async () => {
  const controller = new AbortController();
  const orig = globalThis.fetch;
  let respond!: (resp: Response) => void;
  globalThis.fetch = (() =>
    new Promise<Response>((resolve) => {
      respond = resolve;
    })) as typeof fetch;
  try {
    const it = db().watch({ signal: controller.signal, interval: 1 });
    const first = it.next();
    await new Promise((r) => setImmediate(r)); // let watch reach the in-flight read
    controller.abort();
    respond(new Response(gvizPayload(), { status: 200 }));
    const result = await first;
    assert.equal(result.done, true); // no stale initial yield after the abort
  } finally {
    globalThis.fetch = orig;
  }
});

test("watch ends cleanly when abort interrupts the underlying fetch", async () => {
  const controller = new AbortController();
  const orig = globalThis.fetch;
  globalThis.fetch = ((_: string | URL, init: RequestInit = {}) =>
    new Promise<Response>((_, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })) as typeof fetch;
  try {
    const it = db().watch({ signal: controller.signal, interval: 1 });
    const first = it.next();
    await new Promise((r) => setImmediate(r));
    controller.abort();
    const result = await first;
    assert.equal(result.done, true);
  } finally {
    globalThis.fetch = orig;
  }
});

test("update validates the write even when no row matches", async () => {
  const { restore } = installFetch();
  try {
    await assert.rejects(() => db().update({ id: 999 }, { age: 3.9 }), ValidationError);
  } finally {
    restore();
  }
});

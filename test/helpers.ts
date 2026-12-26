import { connect } from "../src/index.ts";
import { Schema } from "../src/schema.ts";
import type { AccessPolicy } from "../src/policy.ts";

export const SID = "SHEET_ID";

export interface Call {
  url: string;
  method: string;
  body: any;
  init: RequestInit;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function captureFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, init });
    return handler(u, init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = original) };
}

export async function withFetch<T>(
  handler: (url: string, init: RequestInit) => Promise<Response> | Response,
  fn: (calls: Call[]) => Promise<T> | T,
): Promise<T> {
  const mock = captureFetch(handler);
  try {
    return await fn(mock.calls);
  } finally {
    mock.restore();
  }
}

export function onceThen(
  first: () => Promise<Response> | Response,
  then: () => Promise<Response> | Response,
): () => Promise<Response> | Response {
  let calls = 0;
  return () => (calls++ === 0 ? first() : then());
}

export function refreshingAuth() {
  const auth = {
    invalidations: 0,
    invalidate() {
      auth.invalidations += 1;
    },
    async getToken() {
      return auth.invalidations ? "FRESH" : "STALE";
    },
  };
  return auth;
}

export function authorizations(calls: Call[]): (string | undefined)[] {
  return calls.map((c) => (c.init.headers as Record<string, string> | undefined)?.Authorization);
}

export function appendCalls(calls: Call[]): Call[] {
  return calls.filter((c) => c.url.includes(":append"));
}

export function cellBatches(calls: Call[]): Call[] {
  return calls.filter((c) => c.url.endsWith("/values:batchUpdate"));
}

export function hasCellWrite(calls: Call[]): boolean {
  return calls.some((c) => c.url.includes(":append") || c.url.endsWith("/values:batchUpdate"));
}

export function gvizPayload(headers: string[], rows: unknown[][]): string {
  return `google.visualization.Query.setResponse(${JSON.stringify({
    table: {
      cols: headers.map((label, i) => ({ id: String.fromCharCode(65 + i), label })),
      rows: rows.map((r) => ({ c: r.map((v) => (v === null ? null : { v })) })),
    },
  })});`;
}

interface SheetsMockOptions {
  grid?: unknown[][];
  tabs?: { sheetId: number; title: string }[];
  headers?: string[];
  gvizRows?: unknown[][];
  gvizText?: string;
  driveDeleteStatus?: number;
  createdId?: string;
  addSheetId?: number;
  route?: (url: string, init: RequestInit) => Response | undefined;
}

export function installSheetsFetch(opts: SheetsMockOptions = {}) {
  const grid = opts.grid ?? [["id", "name", "plan"], ["1", "Ada", "pro"]];
  const headers = opts.headers ?? grid[0]?.map(String) ?? [];
  const tabs = opts.tabs ?? [{ sheetId: 42, title: "users" }];
  return captureFetch((u, init) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const custom = opts.route?.(u, init);
    if (custom) return custom;
    if (u.includes("/gviz/tq")) return new Response(opts.gvizText ?? gvizPayload(headers, opts.gvizRows ?? []), { status: 200 });
    if (u.endsWith("/v4/spreadsheets") && method === "POST") return jsonResponse({ spreadsheetId: opts.createdId ?? "CREATED_ID" });
    if (u.includes("?fields=sheets.properties")) return jsonResponse({ sheets: tabs.map((properties) => ({ properties })) });
    if (u.includes("/drive/v3/files/") && method === "DELETE") {
      const status = opts.driveDeleteStatus ?? 200;
      return jsonResponse(status >= 400 ? { error: { message: "Access denied: insufficient scope" } } : {}, status);
    }
    if (u.includes("/drive/v3/") && method === "GET") return jsonResponse({ permissions: [{ id: "perm1", type: "anyone" }] });
    if (u.includes("/drive/v3/") && method === "POST") return jsonResponse({ id: "perm1" });
    if (u.includes(":batchUpdate") && method === "POST" && body?.requests?.[0]?.addSheet) {
      const properties = { sheetId: opts.addSheetId ?? 77, title: body.requests[0].addSheet.properties.title };
      return jsonResponse({ replies: [{ addSheet: { properties } }] });
    }
    if (u.includes("/values/") && method === "GET") return jsonResponse({ values: grid });
    return jsonResponse({});
  });
}

export async function withSheets<T>(opts: SheetsMockOptions, fn: (calls: Call[]) => Promise<T> | T): Promise<T> {
  const mock = installSheetsFetch(opts);
  try {
    return await fn(mock.calls);
  } finally {
    mock.restore();
  }
}

export function makeSchema(fields: Schema["fields"], name = "users"): Schema {
  return new Schema({ name, fields });
}

export function userSchema(name = "users"): Schema {
  return makeSchema(
    {
      id: { type: "integer", primaryKey: true },
      name: { type: "string", required: true },
      plan: { type: "string", default: "free" },
    },
    name,
  );
}

export function wideSchema(name: string, columns = 28): Schema {
  return makeSchema(Object.fromEntries(Array.from({ length: columns }, (_, i) => [`f${i}`, { type: "string" as const }])), name);
}

export function sheetFor(schema: Schema, policy?: AccessPolicy, spreadsheetId = SID) {
  return connect({ spreadsheetId, auth: { getToken: async () => "TOK" }, policy }).sheet(schema);
}

export function richSchema(): Schema {
  return makeSchema({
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
  });
}

export const RICH_HEADERS = ["id", "name", "email", "plan", "age", "active", "meta", "note", "nick", "nullfield"];
export const RICH_GRID = [
  RICH_HEADERS,
  ["1", "Ada", "ada@x", "pro", "36", "true", '{"a":1,"b":2}', "hello world", "", ""],
  [],
  ["2", "Linus", "linus@x", "free", "30", "false", '{"b":2,"a":1}', "other", "linus", ""],
  ["3", "Grace", "grace@x", "team", "40", "true", '{"x":1}', "world peace", "", ""],
];
export const RICH_GVIZ_ROWS = [
  [1, "Ada", "ada@x", "pro", 36, true, '{"a":1,"b":2}', "hello world", null, null],
  [2, "Linus", "linus@x", "free", 30, false, '{"b":2,"a":1}', "other", "linus", ""],
  [3, "Grace", "grace@x", "team", 40, true, '{"x":1}', "world peace", null, null],
];
export const RICH_MOCK = { grid: RICH_GRID, gvizRows: RICH_GVIZ_ROWS };

export function peopleSchema(): Schema {
  return makeSchema({
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    age: { type: "integer" },
    active: { type: "boolean" },
    born: { type: "date" },
    seenAt: { type: "datetime" },
    email: { type: "string", unique: true },
  });
}

export const PEOPLE_HEADERS = ["id", "name", "age", "active", "born", "seenAt", "email"];
export const PEOPLE_GRID = [
  PEOPLE_HEADERS,
  ["1", "Ada", "36", "true", "1988-12-10", "2024-01-01T10:00:00", "ada@x"],
  ["2", "Linus", "30", "false", "1994-01-01", "2024-01-02T10:00:00", "linus@x"],
  ["3", "Grace", "40", "true", "1984-01-01", "2024-01-03T10:00:00", "grace@x"],
];
export const PEOPLE_GVIZ_ROWS = [
  [1, "Ada", 36, true, "Date(1988,11,10)", "Date(2024,0,1,10,0,0)", "ada@x"],
  [2, "Linus", 30, false, "Date(1994,0,1)", "Date(2024,0,2,10,0,0)", "linus@x"],
  [3, "Grace", 40, true, "Date(1984,0,1)", "Date(2024,0,3,10,0,0)", "grace@x"],
];
export const PEOPLE_MOCK = { grid: PEOPLE_GRID, gvizRows: PEOPLE_GVIZ_ROWS };

export function fakeManager(rows: any[]) {
  return { schema: { primaryKey: "id" }, rows, async read() { return this.rows; } } as any;
}

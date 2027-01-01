import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Window } from "happy-dom";

const domWindow = new Window();
(globalThis as any).window = domWindow;
(globalThis as any).document = domWindow.document;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { createCache } from "../src/cache.ts";
import { useQuery, useSheet } from "../src/react.ts";
import type { UseSheetResult } from "../src/react.ts";
import { connect, ValidationError } from "../src/index.ts";
import { importFernet } from "../src/fernet.ts";
import { fakeManager, sheetFor, userSchema, withSheets } from "./helpers.ts";

const mountedHooks: Array<{ unmount(): void }> = [];
const sharedCaches: Array<{ stop(): void }> = [];
afterEach(() => {
  while (mountedHooks.length) mountedHooks.pop()!.unmount();
  while (sharedCaches.length) sharedCaches.pop()!.stop();
});

function renderHook<T>(useHook: () => T, wrap?: (node: React.ReactNode) => React.ReactNode) {
  const results: T[] = [];
  function Probe() {
    results.push(useHook());
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () => act(() => root.render(wrap ? wrap(React.createElement(Probe)) : React.createElement(Probe)));
  render();
  let mounted = true;
  const hook = {
    get current() {
      return results[results.length - 1];
    },
    rerender: render,
    unmount: () => {
      if (!mounted) return;
      mounted = false;
      act(() => root.unmount());
    },
  };
  mountedHooks.push(hook);
  return hook;
}

const flush = () => act(async () => {});
const refresh = (hook: { current: { refresh(): Promise<unknown> } }) => act(async () => hook.current.refresh());
const sheetHook = (manager: any, opts: Record<string, unknown> = {}, wrap?: (node: React.ReactNode) => React.ReactNode) =>
  renderHook<UseSheetResult>(() => useSheet(manager, { key: "id", interval: 60_000, ...opts }), wrap);
const strict = (node: React.ReactNode) => React.createElement(React.StrictMode, null, node);

function sharedSheet(rowsOrManager: any) {
  const manager = Array.isArray(rowsOrManager) ? fakeManager(rowsOrManager) : rowsOrManager;
  const cache = createCache(manager, { key: "id", interval: 60_000 });
  sharedCaches.push(cache);
  return { manager, cache };
}

function pendingRead(rows: any[] = []) {
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const manager = {
    schema: { primaryKey: "id" },
    async read() {
      await new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
      return rows;
    },
  } as any;
  return { manager, resolve: () => settle.resolve(), reject: (e: Error) => settle.reject(e) };
}

function failRead(manager: any, message: string) {
  manager.read = async () => {
    throw new Error(message);
  };
}

test("useSheet loads rows, flips loading, and stops its own poller on unmount", async () => {
  const hook = sheetHook(fakeManager([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]));
  assert.equal(hook.current.loading, true);
  assert.equal(hook.current.rows.length, 0);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows.map((r) => r.id).sort(), [1, 2]);
  assert.equal(hook.current.error, undefined);
  assert.equal(hook.current.cache.running, true);
  const cache = hook.current.cache;
  hook.unmount();
  assert.equal(cache.running, false);
});

test("useSheet re-renders when the sheet changes", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  const hook = sheetHook(m);
  await flush();
  m.rows = [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }];
  await refresh(hook);
  assert.deepEqual(hook.current.rows, [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }]);
});

test("poll errors surface in error, keep the last rows, and clear on recovery", async () => {
  const m = fakeManager([{ id: 1 }]);
  const hook = sheetHook(m);
  await flush();
  failRead(m, "boom");
  await refresh(hook);
  assert.match(String(hook.current.error), /boom/);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  m.read = async () => [{ id: 1 }];
  await act(async () => hook.current.cache.refresh());
  assert.equal(hook.current.error, undefined);
});

test("useSheet surfaces an unknown filter in error without fetching", async () => {
  await withSheets({}, async (calls) => {
    const hook = sheetHook(sheetFor(userSchema()), { filters: { $or: [{ emial: "x" }] } });
    await flush();
    assert.ok(hook.current.error instanceof ValidationError);
    assert.equal(hook.current.loading, false);
    assert.equal(calls.length, 0);
  });
});

test("useSheet passes expect through and leaves the cached rows alone on conflict", async () => {
  await withSheets({ gvizRows: [[1, "Ada", "free"]] }, async (calls) => {
    const hook = sheetHook(sheetFor(userSchema()));
    await flush();
    const rows = hook.current.rows;
    const opts = { expect: { plan: "free" } };
    await act(async () => {
      await assert.rejects(hook.current.update({ id: 1 }, { plan: "team" }, opts), { name: "ConflictError" });
      await assert.rejects(hook.current.delete({ id: 1 }, opts), { name: "ConflictError" });
    });
    assert.equal(hook.current.rows, rows);
    assert.deepEqual(hook.current.cache.get(1), { id: 1, name: "Ada", plan: "free" });
    assert.deepEqual(calls.map((c) => c.method), ["GET", "GET", "GET"]);
  });
});

test("a failed initial load lands in error and refresh() retries", async () => {
  const m = fakeManager([]);
  failRead(m, "offline");
  const hook = sheetHook(m);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.match(String(hook.current.error), /offline/);
  m.read = async () => [{ id: 7 }];
  await refresh(hook);
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(hook.current.cache.running, true);
});

test("useSheet recovers by itself when only the first read fails", async () => {
  const m = fakeManager([{ id: 7 }]);
  const online = m.read;
  failRead(m, "offline");
  const hook = sheetHook(m, { interval: 5 });
  await act(async () => {});
  assert.equal(hook.current.loading, false);
  assert.match(String(hook.current.error), /offline/);
  m.read = online;
  await act(async () => void (await new Promise((r) => setTimeout(r, 60))));
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(hook.current.loading, false);
  assert.equal(hook.current.error, undefined);
});

test("unmounting during the initial load neither throws nor keeps polling", async () => {
  const pending = pendingRead([{ id: 1 }]);
  const hook = sheetHook(pending.manager, { interval: 10 });
  const cache = hook.current.cache;
  hook.unmount();
  pending.resolve();
  await act(async () => {});
  assert.equal(cache.running, false);
  assert.equal(cache.size, 0);
});

test("a shared SheetCache feeds many components and is never stopped by them", async () => {
  const { manager: m, cache } = sharedSheet([{ id: 1, name: "Ada" }]);
  await cache.start();
  const a = sheetHook(cache);
  const b = sheetHook(cache);
  assert.equal(a.current.loading, false);
  assert.deepEqual(a.current.rows, [{ id: 1, name: "Ada" }]);
  m.rows = [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }];
  await act(async () => cache.refresh());
  assert.equal(a.current.rows.length, 2);
  assert.equal(b.current.rows.length, 2);
  a.unmount();
  b.unmount();
  assert.equal(cache.running, true);
});

test("a shared cache that is starting still reports loading", async () => {
  const { cache } = sharedSheet([{ id: 1 }]);
  const started = cache.start();
  const hook = sheetHook(cache);
  assert.equal(hook.current.loading, true);
  await act(async () => started);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
});

test("a never-started shared cache is started by the hook and left running", async () => {
  const { cache } = sharedSheet([{ id: 1 }]);
  const hook = sheetHook(cache);
  await flush();
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
  assert.equal(cache.running, true);
});

test("every component on a shared cache sees its first load fail", async () => {
  const pending = pendingRead();
  const { cache } = sharedSheet(pending.manager);
  const hooks = [sheetHook(cache), sheetHook(cache)];
  await flush();
  pending.reject(new Error("offline"));
  await flush();
  for (const hook of hooks) {
    assert.equal(hook.current.loading, false);
    assert.match(String(hook.current.error), /offline/);
  }
});

test("a deliberately stopped shared cache shows its rows and is not restarted", async () => {
  const { cache } = sharedSheet([{ id: 1 }]);
  await cache.start();
  cache.stop();
  const hook = sheetHook(cache);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(cache.running, false);
});

test("useSheet survives React StrictMode double-mounting", async () => {
  const hook = sheetHook(fakeManager([{ id: 1 }]), {}, strict);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(hook.current.cache.running, true);
  hook.unmount();
  assert.equal(hook.current.cache.running, false);
});

test("initialData renders immediately and is replaced by the first live snapshot", async () => {
  const hook = sheetHook(fakeManager([{ id: 2, name: "live" }]), { initialData: [{ id: 1, name: "ssr" }] });
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1, name: "ssr" }]);
  await flush();
  assert.deepEqual(hook.current.rows, [{ id: 2, name: "live" }]);
});

test("getServerSnapshot is deterministic and uses initialData for SSR", async () => {
  const { renderToString } = await import("react-dom/server");
  function Probe() {
    const { rows, loading } = useSheet(fakeManager([]), {
      key: "id",
      initialData: [{ id: 1, name: "server" }],
    });
    return React.createElement("div", null, `${String(rows[0]?.name)}:${String(loading)}`);
  }
  const first = renderToString(React.createElement(Probe));
  assert.equal(first, renderToString(React.createElement(Probe)));
  assert.match(first, /server:false/);
});

test("RegExp filters serialize by source+flags, so changing the pattern rebuilds the store", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  let pattern = /a/i;
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 60_000, filters: { name: pattern } }));
  const firstCache = hook.current.cache;
  pattern = /a/i;
  hook.rerender();
  assert.equal(hook.current.cache, firstCache);
  pattern = /z/;
  hook.rerender();
  assert.notEqual(hook.current.cache, firstCache);
});

test("a shared cache recovers polling after a failed initial load via refresh()", async () => {
  const m = fakeManager([]);
  failRead(m, "offline");
  const { cache } = sharedSheet(m);
  const hook = sheetHook(cache);
  await flush();
  assert.match(String(hook.current.error), /offline/);
  assert.equal(cache.running, true);
  m.read = async () => [{ id: 7 }];
  await refresh(hook);
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(cache.running, true);
  hook.unmount();
});

test("StrictMode ignores a stale initial-load rejection and still surfaces the real error", async () => {
  const pending = pendingRead();
  const hook = sheetHook(pending.manager, {}, strict);
  pending.reject(new Error("late failure"));
  await flush();
  assert.match(String(hook.current.error), /late failure/);
  assert.equal(hook.current.loading, false);
});

test("useSheet({ enabled: false }) skips fetching, polling, and manual refresh", async () => {
  let reads = 0;
  const m = fakeManager([{ id: 1 }]);
  const base = m.read.bind(m);
  m.read = async () => (reads++, base());
  const hook = sheetHook(m, { interval: 1, enabled: false, initialData: [{ id: 99 }] });
  await flush();
  assert.equal(reads, 0);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 99 }]);
  assert.equal(hook.current.cache.running, false);
  await refresh(hook);
  assert.equal(reads, 0);
});

const queryManager = (rows: any[] = [], respond?: (manager: any) => any[]) =>
  ({
    rows,
    calls: 0,
    sqls: [] as string[],
    async query(sql: string) {
      this.calls += 1;
      this.sqls.push(sql);
      return respond?.(this) ?? this.rows;
    },
  }) as any;

const queryHook = (manager: any, opts: Record<string, unknown> = {}, sql = "SELECT A") =>
  renderHook(() => useQuery(manager, sql, { interval: 60_000, ...opts }));

test("useQuery runs gviz SQL, exposes rows, and refresh() re-runs it", async () => {
  const m = queryManager([{ name: "Ada", total: 2 }]);
  const hook = renderHook(() => useQuery<{ name: string; total: number }>(m, "SELECT B, D", { interval: 60_000 }));
  assert.equal(hook.current.loading, true);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ name: "Ada", total: 2 }]);
  assert.deepEqual(m.sqls, ["SELECT B, D"]);
  m.rows = [{ name: "Grace", total: 3 }];
  await refresh(hook);
  assert.deepEqual(hook.current.rows, [{ name: "Grace", total: 3 }]);
  assert.equal(m.calls, 2);
});

test("useQuery polls reactively on its interval and stops on unmount", async () => {
  const m = queryManager([], (manager) => [{ n: manager.calls }]);
  const hook = queryHook(m, { interval: 5 });
  await flush();
  assert.equal(m.calls, 1);
  await act(async () => new Promise((r) => setTimeout(r, 22)));
  const beforeUnmount = m.calls;
  assert.ok(beforeUnmount > 1, `expected polling, got ${beforeUnmount} call(s)`);
  assert.deepEqual(hook.current.rows, [{ n: beforeUnmount }]);
  hook.unmount();
  await act(async () => new Promise((r) => setTimeout(r, 15)));
  assert.equal(m.calls, beforeUnmount);
});

test("useQuery shows the rows of a query slower than its interval", async () => {
  const manager = {
    async query() {
      await new Promise((r) => setTimeout(r, 30));
      return [{ n: 1 }];
    },
  } as any;
  const hook = queryHook(manager, { interval: 5 });
  await act(async () => new Promise((r) => setTimeout(r, 80)));
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
});

test("useQuery surfaces errors, keeps prior rows, and recovers on refresh", async () => {
  let fail = false;
  const m = queryManager([], () => {
    if (fail) throw new Error("query failed");
    return [{ n: 1 }];
  });
  const hook = queryHook(m);
  await flush();
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
  fail = true;
  await refresh(hook);
  assert.match(String(hook.current.error), /query failed/);
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
  fail = false;
  await refresh(hook);
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
});

test("useQuery({ enabled: false }) skips fetching", async () => {
  const m = queryManager([{ n: 1 }]);
  const hook = queryHook(m, { enabled: false, initialData: [{ n: 99 }] as any, interval: 1 });
  await flush();
  assert.equal(m.calls, 0);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ n: 99 }]);
  await refresh(hook);
  assert.equal(m.calls, 0);
});

function writableSheet(initial: any[] = [{ id: 1 }]) {
  return {
    schema: { primaryKey: "id" },
    rows: initial,
    reads: 0,
    queries: 0,
    fail: false,
    async read() {
      this.reads += 1;
      return this.rows;
    },
    async query() {
      this.queries += 1;
      return [{ n: this.rows.length }];
    },
    async insert(row: any) {
      if (this.fail) throw new Error("write failed");
      this.rows = [...this.rows, row];
      return { ...row, plan: "free" };
    },
    async update(filters: any, updates: any) {
      this.rows = this.rows.map((r: any) => (r.id === filters.id ? { ...r, ...updates } : r));
      return 1;
    },
    async upsert(row: any) {
      this.rows = [...this.rows.filter((r: any) => r.id !== row.id), row];
      return "updated" as const;
    },
    async delete(filters: any, opts?: any) {
      this.rows = this.rows.filter((r: any) => r.id !== filters.id);
      return opts?.confirm ? 1 : 0;
    },
  } as any;
}

const ids = (rows: any[]) => rows.map((r) => r.id);

test("a write through useSheet() refreshes every mounted query of that sheet", async () => {
  const sheet = writableSheet();
  const other = writableSheet();
  const { cache } = sharedSheet(sheet);
  const writer = sheetHook(sheet);
  const sibling = sheetHook(sheet);
  const shared = sheetHook(cache);
  const query = queryHook(sheet);
  const unrelated = sheetHook(other);
  await flush();
  const otherReads = other.reads;

  let stored: any;
  await act(async () => void (stored = await writer.current.insert({ id: 2 })));
  assert.deepEqual(stored, { id: 2, plan: "free" });
  for (const hook of [writer, sibling, shared]) assert.deepEqual(ids(hook.current.rows), [1, 2]);
  assert.deepEqual(query.current.rows, [{ n: 2 }]);
  assert.equal(other.reads, otherReads);
  assert.deepEqual(unrelated.current.rows, [{ id: 1 }]);
});

test("update, upsert and delete through the hook refresh too, and pass their arguments on", async () => {
  const sheet = writableSheet();
  const hook = sheetHook(sheet);
  await flush();
  await act(async () => void (await hook.current.update({ id: 1 }, { name: "Ada" })));
  assert.deepEqual(hook.current.rows, [{ id: 1, name: "Ada" }]);
  await act(async () => void (await hook.current.upsert({ id: 2 })));
  assert.deepEqual(ids(hook.current.rows), [1, 2]);
  let deleted: unknown;
  await act(async () => void (deleted = await hook.current.delete({ id: 1 }, { confirm: true })));
  assert.equal(deleted, 1);
  assert.deepEqual(ids(hook.current.rows), [2]);
});

test("writes through a hook on a shared cache go to its sheet", async () => {
  const sheet = writableSheet();
  const { cache } = sharedSheet(sheet);
  const hook = sheetHook(cache);
  const query = queryHook(sheet);
  await flush();
  await act(async () => void (await hook.current.insert({ id: 2 })));
  assert.deepEqual(ids(hook.current.rows), [1, 2]);
  assert.deepEqual(query.current.rows, [{ n: 2 }]);
});

test("a failed write rejects to the caller and reads nothing again", async () => {
  const sheet = writableSheet();
  const hook = sheetHook(sheet);
  await flush();
  const reads = sheet.reads;
  sheet.fail = true;
  await act(async () => assert.rejects(() => hook.current.insert({ id: 2 }), /write failed/));
  assert.equal(sheet.reads, reads);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(hook.current.error, undefined);
});

test("a component that unmounts during its write still gets the result, and others refresh", async () => {
  const sheet = writableSheet();
  const writer = sheetHook(sheet);
  const sibling = sheetHook(sheet);
  await flush();
  let finish!: () => void;
  const insert = sheet.insert.bind(sheet);
  sheet.insert = async (row: any) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return insert(row);
  };
  const pending = writer.current.insert({ id: 2 });
  writer.unmount();
  const reads = sheet.reads;
  await act(async () => {
    finish();
    assert.equal(((await pending) as any).id, 2);
  });
  assert.equal(sheet.reads, reads + 1);
  assert.deepEqual(ids(sibling.current.rows), [1, 2]);
  assert.equal(writer.current.cache.running, false);
});

test("disabled and unmounted queries are not read after a write", async () => {
  const sheet = writableSheet();
  const writer = sheetHook(sheet, { enabled: false });
  const gone = queryHook(sheet);
  const off = queryHook(sheet, { enabled: false });
  await flush();
  gone.unmount();
  const { reads, queries } = sheet;
  await act(async () => void (await writer.current.insert({ id: 2 })));
  assert.equal(sheet.reads, reads);
  assert.equal(sheet.queries, queries);
  assert.deepEqual(off.current.rows, []);
});

test("a write during the first load is followed by a fresh read", async () => {
  const sheet = writableSheet();
  let release!: () => void;
  const read = sheet.read.bind(sheet);
  let first = true;
  sheet.read = async () => {
    const rows = await read();
    if (first) {
      first = false;
      await new Promise<void>((resolve) => (release = resolve));
    }
    return rows;
  };
  const hook = sheetHook(sheet);
  await act(async () => void (await hook.current.insert({ id: 2 })));
  await act(async () => release());
  await flush();
  assert.deepEqual(ids(hook.current.rows), [1, 2]);
});

test("useSheet() keeps working under StrictMode after a write", async () => {
  const sheet = writableSheet();
  const hook = sheetHook(sheet, {}, strict);
  await flush();
  const reads = sheet.reads;
  await act(async () => void (await hook.current.insert({ id: 2 })));
  assert.equal(sheet.reads, reads + 1);
  assert.deepEqual(ids(hook.current.rows), [1, 2]);
});

test("useSheet() follows rows that only changed places", async () => {
  const m = fakeManager([{ id: 1 }, { id: 2 }]);
  const hook = sheetHook(m);
  await flush();
  m.rows = [{ id: 2 }, { id: 1 }];
  await act(async () => hook.current.cache.refresh());
  assert.deepEqual(ids(hook.current.rows), [2, 1]);
});

test("a read that finds nothing new keeps the rows and does not render", async () => {
  let renders = 0;
  const m = { ...fakeManager([{ id: 1, tags: ["a"] }]), read: async () => [{ id: 1, tags: ["a"] }] };
  const sheet = renderHook<UseSheetResult>(() => (renders++, useSheet(m, { key: "id", interval: 60_000 })));
  await flush();
  const q = { query: m.read } as any;
  const query = renderHook(() => (renders++, useQuery(q, "SELECT A", { interval: 60_000 })));
  await flush();
  const before = { renders, sheet: sheet.current.rows, query: query.current.rows };
  await refresh(sheet);
  await refresh(query);
  assert.deepEqual(before.query, [{ id: 1, tags: ["a"] }]);
  assert.equal(renders, before.renders);
  assert.equal(sheet.current.rows, before.sheet);
  assert.equal(query.current.rows, before.query);
});

test("an invalid Date in a filter matches nothing instead of crashing the render", async () => {
  const hook = sheetHook(fakeManager([]), { filters: { day: new Date(Number.NaN) } });
  await flush();
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, []);
});

test("useSheet and useQuery keep the same rows when only the encrypted cells' IVs change", async () => {
  const encryptionKey = "A".repeat(43) + "=";
  const cipher = await importFernet(encryptionKey);
  const manager = connect("mock").sheet({
    name: "users", fields: { id: { type: "integer" }, name: { type: "string", encrypted: true } },
  }, { encryptionKey });
  const gvizRows = [[1, await cipher.encrypt('"Ada"')]];
  await withSheets({ headers: ["id", "name"], gvizRows }, async () => {
    const sheet = sheetHook(manager);
    const query = renderHook(() => useQuery(manager, "SELECT *", { interval: 0 }));
    await refresh(sheet);
    await refresh(query);
    const first = [sheet.current.rows, query.current.rows];
    for (const rows of first) assert.deepEqual(rows, [{ id: 1, name: "Ada" }]);
    gvizRows[0][1] = await cipher.encrypt('"Ada"');
    await refresh(sheet);
    await refresh(query);
    assert.equal(sheet.current.rows, first[0]);
    assert.equal(query.current.rows, first[1]);
  });
});

test("useQuery never shows the old manager's rows under a new manager", async () => {
  let manager = queryManager([{ note: "private" }]);
  const shown: number[] = [];
  const hook = renderHook(() => {
    const result = useQuery(manager, "SELECT A", { interval: 60_000 });
    shown.push(result.rows.length);
    return result;
  });
  await flush();
  assert.equal(hook.current.rows.length, 1);
  const refreshOld = hook.current.refresh;
  shown.length = 0;
  manager = queryManager([], () => { throw new Error("wrong key"); });
  hook.rerender();
  await flush();
  await act(async () => refreshOld());
  assert.deepEqual([Math.max(...shown), (hook.current.error as Error).message], [0, "wrong key"]);
});

test("a disabled useQuery does not inherit the old manager's error", async () => {
  let manager = queryManager([], () => { throw new Error("old"); });
  let enabled = true;
  const hook = renderHook(() => useQuery(manager, "SELECT A", { interval: 60_000, enabled }), strict);
  await flush();
  assert.equal((hook.current.error as Error).message, "old");
  manager = queryManager([{ id: 1 }]);
  enabled = false;
  hook.rerender();
  await flush();
  assert.deepEqual([hook.current.error, hook.current.rows, hook.current.loading], [undefined, [], false]);
});


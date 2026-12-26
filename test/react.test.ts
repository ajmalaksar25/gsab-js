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
import { fakeManager } from "./helpers.ts";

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
  assert.equal(cache.running, false);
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

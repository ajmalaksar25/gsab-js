import assert from "node:assert/strict";
import { test } from "node:test";

import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).window = dom.window;
(globalThis as any).document = dom.window.document;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { createCache } from "../src/cache.ts";
import { useQuery, useSheet } from "../src/react.ts";
import type { UseSheetResult } from "../src/react.ts";
import { fakeManager } from "./helpers.ts";

function renderHook<T>(useHook: () => T, wrap?: (node: React.ReactNode) => React.ReactNode) {
  const results: T[] = [];
  function Probe() {
    results.push(useHook());
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(wrap ? wrap(React.createElement(Probe)) : React.createElement(Probe)));
  return {
    get current() {
      return results[results.length - 1];
    },
    unmount: () => act(() => root.unmount()),
  };
}

const flush = () => act(async () => {});
const sheetHook = (manager: any, opts: Record<string, unknown> = {}, wrap?: (node: React.ReactNode) => React.ReactNode) =>
  renderHook<UseSheetResult>(() => useSheet(manager, { key: "id", interval: 60_000, ...opts }), wrap);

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
  await act(async () => hook.current.refresh());
  assert.deepEqual(hook.current.rows, [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }]);
  hook.unmount();
});

test("poll errors surface in error, keep the last rows, and clear on recovery", async () => {
  const m = fakeManager([{ id: 1 }]);
  const hook = sheetHook(m);
  await flush();
  m.read = async () => {
    throw new Error("boom");
  };
  await act(async () => hook.current.refresh());
  assert.match(String(hook.current.error), /boom/);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  m.read = async () => [{ id: 1 }];
  await act(async () => hook.current.cache.refresh());
  assert.equal(hook.current.error, undefined);
  hook.unmount();
});

test("a failed initial load lands in error and refresh() retries", async () => {
  const m = fakeManager([]);
  m.read = async () => {
    throw new Error("offline");
  };
  const hook = sheetHook(m);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.match(String(hook.current.error), /offline/);
  m.read = async () => [{ id: 7 }];
  await act(async () => hook.current.refresh());
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(hook.current.cache.running, true);
  hook.unmount();
});

test("unmounting during the initial load neither throws nor keeps polling", async () => {
  let release!: () => void;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      await new Promise<void>((r) => (release = r));
      return [{ id: 1 }];
    },
  } as any;
  const hook = sheetHook(m, { interval: 10 });
  const cache = hook.current.cache;
  hook.unmount();
  release();
  await act(async () => {});
  assert.equal(cache.running, false);
  assert.equal(cache.size, 0);
});

test("a shared SheetCache feeds many components and is never stopped by them", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  const cache = createCache(m, { key: "id", interval: 60_000 });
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
  cache.stop();
});

test("a shared cache that is starting still reports loading", async () => {
  const cache = createCache(fakeManager([{ id: 1 }]), { key: "id", interval: 60_000 });
  const started = cache.start();
  const hook = sheetHook(cache);
  assert.equal(hook.current.loading, true);
  await act(async () => started);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
  cache.stop();
});

test("a never-started shared cache is started by the hook and left running", async () => {
  const cache = createCache(fakeManager([{ id: 1 }]), { key: "id", interval: 60_000 });
  const hook = sheetHook(cache);
  await flush();
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
  assert.equal(cache.running, true);
  cache.stop();
});

test("a deliberately stopped shared cache shows its rows and is not restarted", async () => {
  const cache = createCache(fakeManager([{ id: 1 }]), { key: "id", interval: 60_000 });
  await cache.start();
  cache.stop();
  const hook = sheetHook(cache);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(cache.running, false);
  hook.unmount();
});

test("useSheet survives React StrictMode double-mounting", async () => {
  const hook = sheetHook(fakeManager([{ id: 1 }]), {}, (node) => React.createElement(React.StrictMode, null, node));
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
  hook.unmount();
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
  const results: UseSheetResult[] = [];
  function Probe() {
    results.push(useSheet(m, { key: "id", interval: 60_000, filters: { name: pattern } }));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(React.createElement(Probe)));
  const firstCache = results.at(-1)!.cache;
  pattern = /a/i;
  act(() => root.render(React.createElement(Probe)));
  assert.equal(results.at(-1)!.cache, firstCache);
  pattern = /z/;
  act(() => root.render(React.createElement(Probe)));
  assert.notEqual(results.at(-1)!.cache, firstCache);
  act(() => root.unmount());
});

test("a shared cache recovers polling after a failed initial load via refresh()", async () => {
  const m = fakeManager([]);
  m.read = async () => {
    throw new Error("offline");
  };
  const cache = createCache(m, { key: "id", interval: 60_000 });
  const hook = sheetHook(cache);
  await flush();
  assert.match(String(hook.current.error), /offline/);
  assert.equal(cache.running, false);
  m.read = async () => [{ id: 7 }];
  await act(async () => hook.current.refresh());
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(cache.running, true);
  hook.unmount();
  cache.stop();
});

test("StrictMode ignores a stale initial-load rejection and still surfaces the real error", async () => {
  let rejectRead!: (e: Error) => void;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      await new Promise<void>((_, reject) => (rejectRead = reject));
      return [];
    },
  } as any;
  const hook = sheetHook(m, {}, (node) => React.createElement(React.StrictMode, null, node));
  rejectRead(new Error("late failure"));
  await flush();
  assert.match(String(hook.current.error), /late failure/);
  assert.equal(hook.current.loading, false);
  hook.unmount();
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
  await act(async () => hook.current.refresh());
  assert.equal(reads, 0);
  hook.unmount();
});

const queryManager = (rows: any[] = []) => ({
  rows,
  calls: 0,
  sqls: [] as string[],
  async query(sql: string) {
    this.calls += 1;
    this.sqls.push(sql);
    return this.rows;
  },
}) as any;

test("useQuery runs gviz SQL, exposes rows, and refresh() re-runs it", async () => {
  const m = queryManager([{ name: "Ada", total: 2 }]);
  const hook = renderHook(() => useQuery<{ name: string; total: number }>(m, "SELECT B, D", { interval: 60_000 }));
  assert.equal(hook.current.loading, true);
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ name: "Ada", total: 2 }]);
  assert.deepEqual(m.sqls, ["SELECT B, D"]);
  m.rows = [{ name: "Grace", total: 3 }];
  await act(async () => hook.current.refresh());
  assert.deepEqual(hook.current.rows, [{ name: "Grace", total: 3 }]);
  assert.equal(m.calls, 2);
  hook.unmount();
});

test("useQuery polls reactively on its interval and stops on unmount", async () => {
  const m = {
    calls: 0,
    async query() {
      this.calls += 1;
      return [{ n: this.calls }];
    },
  } as any;
  const hook = renderHook(() => useQuery(m, "SELECT A", { interval: 5 }));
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

test("useQuery surfaces errors, keeps prior rows, and recovers on refresh", async () => {
  let fail = false;
  const m = {
    async query() {
      if (fail) throw new Error("query failed");
      return [{ n: 1 }];
    },
  } as any;
  const hook = renderHook(() => useQuery(m, "SELECT A", { interval: 60_000 }));
  await flush();
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
  fail = true;
  await act(async () => hook.current.refresh());
  assert.match(String(hook.current.error), /query failed/);
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
  fail = false;
  await act(async () => hook.current.refresh());
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ n: 1 }]);
  hook.unmount();
});

test("useQuery({ enabled: false }) skips fetching", async () => {
  let calls = 0;
  const m = {
    async query() {
      calls += 1;
      return [{ n: 1 }];
    },
  } as any;
  const hook = renderHook(() => useQuery(m, "SELECT A", { enabled: false, initialData: [{ n: 99 }] as any, interval: 1 }));
  await flush();
  assert.equal(calls, 0);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ n: 99 }]);
  await act(async () => hook.current.refresh());
  assert.equal(calls, 0);
  hook.unmount();
});

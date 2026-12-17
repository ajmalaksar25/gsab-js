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

/** Same fake as cache.test.ts: mutate `m.rows`, then refresh() to drive a deterministic diff. */
function fakeManager(rows: any[]) {
  return { schema: { primaryKey: "id" }, rows, async read() { return this.rows; } } as any;
}

/** Render a hook into a probe component; `current` is the latest render's return value. */
function renderHook<T>(useHook: () => T, wrap?: (node: React.ReactNode) => React.ReactNode) {
  const results: T[] = [];
  function Probe() {
    results.push(useHook());
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const node = wrap ? wrap(React.createElement(Probe)) : React.createElement(Probe);
  act(() => root.render(node));
  return {
    get current() {
      return results[results.length - 1];
    },
    unmount: () => act(() => root.unmount()),
  };
}

const flush = () => act(async () => {}); // let the initial start() promise + events settle

test("useSheet loads rows, flips loading, and stops its own poller on unmount", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]);
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 60_000 }));

  assert.equal(hook.current.loading, true); // before the first snapshot
  assert.equal(hook.current.rows.length, 0);
  await flush();

  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows.map((r) => r.id).sort(), [1, 2]);
  assert.equal(hook.current.error, undefined);
  assert.equal(hook.current.cache.running, true);

  const cache = hook.current.cache;
  hook.unmount();
  assert.equal(cache.running, false); // hook-owned cache is stopped
});

test("useSheet re-renders when the sheet changes", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 60_000 }));
  await flush();

  m.rows = [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }];
  await act(async () => hook.current.refresh());

  assert.deepEqual(hook.current.rows, [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }]);
  hook.unmount();
});

test("poll errors surface in `error`, keep the last rows, and clear on recovery", async () => {
  const m = fakeManager([{ id: 1 }]);
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 60_000 }));
  await flush();

  m.read = async () => {
    throw new Error("boom");
  };
  await act(async () => hook.current.refresh());
  assert.match(String(hook.current.error), /boom/);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]); // stale rows stay readable

  m.read = async () => [{ id: 1 }]; // recovers with NO diff — `sync` must clear the error
  await act(async () => hook.current.cache.refresh());
  assert.equal(hook.current.error, undefined);
  hook.unmount();
});

test("a failed initial load lands in `error` (loading false) and refresh() retries", async () => {
  const m = fakeManager([]);
  m.read = async () => {
    throw new Error("offline");
  };
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 60_000 }));
  await flush();
  assert.equal(hook.current.loading, false);
  assert.match(String(hook.current.error), /offline/);

  m.read = async () => [{ id: 7 }];
  await act(async () => hook.current.refresh());
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(hook.current.cache.running, true); // refresh() restarted the dead poller
  hook.unmount();
});

test("unmounting while the initial load is in flight neither throws nor keeps polling", async () => {
  let release!: () => void;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      await new Promise<void>((r) => (release = r));
      return [{ id: 1 }];
    },
  } as any;
  const hook = renderHook<UseSheetResult>(() => useSheet(m, { key: "id", interval: 10 }));
  const cache = hook.current.cache;
  hook.unmount(); // stop() races the pending first read
  release();
  await act(async () => {});
  assert.equal(cache.running, false);
  assert.equal(cache.size, 0); // the superseded start didn't write the snapshot
});

test("a shared SheetCache feeds many components and is never stopped by them", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  const cache = createCache(m, { key: "id", interval: 60_000 });
  await cache.start();

  const a = renderHook<UseSheetResult>(() => useSheet(cache));
  const b = renderHook<UseSheetResult>(() => useSheet(cache));
  assert.equal(a.current.loading, false); // cache already running: no false loading state
  assert.deepEqual(a.current.rows, [{ id: 1, name: "Ada" }]);

  m.rows = [{ id: 1, name: "Ada" }, { id: 2, name: "Grace" }];
  await act(async () => cache.refresh());
  assert.equal(a.current.rows.length, 2);
  assert.equal(b.current.rows.length, 2); // one poller, both components updated

  a.unmount();
  b.unmount();
  assert.equal(cache.running, true); // caller owns the lifecycle
  cache.stop();
});

test("a shared cache that is starting (not yet loaded) still reports loading", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 60_000 });
  const started = cache.start(); // NOT awaited — running, but no snapshot yet
  const hook = renderHook<UseSheetResult>(() => useSheet(cache));
  assert.equal(hook.current.loading, true); // running-but-empty must not read as loaded
  await act(async () => started);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
  cache.stop();
});

test("a never-started shared cache is started by the hook and left running", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 60_000 });
  const hook = renderHook<UseSheetResult>(() => useSheet(cache));
  await flush();
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  hook.unmount();
  assert.equal(cache.running, true); // not owned: the hook never stops it
  cache.stop();
});

test("a deliberately stopped shared cache shows its rows and is NOT restarted", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 60_000 });
  await cache.start();
  cache.stop();
  const hook = renderHook<UseSheetResult>(() => useSheet(cache));
  await flush();
  assert.equal(hook.current.loading, false); // loaded data, not a spinner
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(cache.running, false); // the caller stopped it; the hook respects that
  hook.unmount();
});

test("survives React StrictMode double-mounting", async () => {
  const m = fakeManager([{ id: 1 }]);
  const hook = renderHook<UseSheetResult>(
    () => useSheet(m, { key: "id", interval: 60_000 }),
    (node) => React.createElement(React.StrictMode, null, node),
  );
  await flush();
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1 }]);
  assert.equal(hook.current.cache.running, true);
  hook.unmount();
  assert.equal(hook.current.cache.running, false);
});

test("initialData renders immediately and is replaced by the first live snapshot", async () => {
  const m = fakeManager([{ id: 2, name: "live" }]);
  const hook = renderHook<UseSheetResult>(() =>
    useSheet(m, { key: "id", interval: 60_000, initialData: [{ id: 1, name: "ssr" }] }),
  );
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ id: 1, name: "ssr" }]);
  await flush();
  assert.deepEqual(hook.current.rows, [{ id: 2, name: "live" }]);
  hook.unmount();
});

test("getServerSnapshot is deterministic and uses initialData for SSR", async () => {
  const { renderToString } = await import("react-dom/server");
  const m = fakeManager([]);
  function Probe() {
    const { rows, loading } = useSheet(m, {
      key: "id",
      initialData: [{ id: 1, name: "server" }],
    });
    return React.createElement("div", null, `${String(rows[0]?.name)}:${String(loading)}`);
  }
  const first = renderToString(React.createElement(Probe));
  const second = renderToString(React.createElement(Probe));
  assert.equal(first, second);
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
  pattern = /a/i; // same effective regex: no rebuild
  act(() => root.render(React.createElement(Probe)));
  assert.equal(results.at(-1)!.cache, firstCache);
  pattern = /z/; // different regex must not collapse to the same "{}" dependency key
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
  const hook = renderHook<UseSheetResult>(() => useSheet(cache));
  await flush();
  assert.match(String(hook.current.error), /offline/);
  assert.equal(cache.running, false);

  m.read = async () => [{ id: 7 }];
  await act(async () => hook.current.refresh());
  assert.equal(hook.current.error, undefined);
  assert.deepEqual(hook.current.rows, [{ id: 7 }]);
  assert.equal(cache.running, true); // restart works for shared caches too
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
  const hook = renderHook<UseSheetResult>(
    () => useSheet(m, { key: "id", interval: 60_000 }),
    (node) => React.createElement(React.StrictMode, null, node),
  );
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
  m.read = async () => {
    reads += 1;
    return base();
  };
  const hook = renderHook<UseSheetResult>(() =>
    useSheet(m, { key: "id", interval: 1, enabled: false, initialData: [{ id: 99 }] }),
  );
  await flush();
  assert.equal(reads, 0);
  assert.equal(hook.current.loading, false); // deliberately disabled is not "loading"
  assert.deepEqual(hook.current.rows, [{ id: 99 }]);
  assert.equal(hook.current.cache.running, false);
  await act(async () => hook.current.refresh());
  assert.equal(reads, 0);
  hook.unmount();
});

test("useQuery runs gviz SQL, exposes rows, and refresh() re-runs it", async () => {
  const m = {
    rows: [{ name: "Ada", total: 2 }],
    calls: 0,
    sqls: [] as string[],
    async query(sql: string) {
      this.calls += 1;
      this.sqls.push(sql);
      return this.rows;
    },
  } as any;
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
  assert.equal(m.calls, beforeUnmount); // interval was cleaned up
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
  const hook = renderHook(() =>
    useQuery(m, "SELECT A", { enabled: false, initialData: [{ n: 99 }] as any, interval: 1 }),
  );
  await flush();
  assert.equal(calls, 0);
  assert.equal(hook.current.loading, false);
  assert.deepEqual(hook.current.rows, [{ n: 99 }]);
  await act(async () => hook.current.refresh());
  assert.equal(calls, 0);
  hook.unmount();
});

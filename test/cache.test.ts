import assert from "node:assert/strict";
import { test } from "node:test";

import { createCache } from "../src/cache.ts";
import { fakeManager } from "./helpers.ts";

const make = (rows: any[], opts: Record<string, unknown> = {}) => {
  const manager = fakeManager(rows);
  return { manager, cache: createCache(manager, { key: "id", interval: 10_000, ...opts }) };
};

test("start loads the initial snapshot and fires ready without per-row insert spam", async () => {
  const { cache } = make([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]);
  let readyRows: any[] | undefined;
  let inserts = 0;
  cache.on("ready", (rows) => (readyRows = rows));
  cache.on("insert", () => inserts++);
  await cache.start();
  assert.equal(cache.size, 2);
  assert.deepEqual(readyRows!.map((r) => r.id).sort(), [1, 2]);
  assert.deepEqual(cache.get(1), { id: 1, name: "Ada" });
  assert.equal(inserts, 0);
  cache.stop();
});

test("refresh diffs and emits insert/update/delete plus a change batch", async () => {
  const { manager, cache } = make([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]);
  const ev: Record<string, any[]> = { insert: [], update: [], delete: [], change: [] };
  cache.on("insert", (r) => ev.insert.push(r));
  cache.on("update", (r, prev) => ev.update.push([r, prev]));
  cache.on("delete", (r) => ev.delete.push(r));
  cache.on("change", (c) => ev.change.push(c));
  await cache.start();
  manager.rows = [{ id: 1, name: "Ada2" }, { id: 3, name: "Grace" }];
  await cache.refresh();
  assert.deepEqual(ev.insert, [{ id: 3, name: "Grace" }]);
  assert.deepEqual(ev.update, [[{ id: 1, name: "Ada2" }, { id: 1, name: "Ada" }]]);
  assert.deepEqual(ev.delete, [{ id: 2, name: "Linus" }]);
  assert.deepEqual(ev.change, [{
    added: [{ id: 3, name: "Grace" }],
    updated: [{ id: 1, name: "Ada2" }],
    removed: [{ id: 2, name: "Linus" }],
  }]);
  assert.deepEqual(cache.all().map((r) => r.id).sort(), [1, 3]);
  cache.stop();
});

test("unsubscribe stops delivery while duplicate registrations remain independent", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  await cache.start();
  let count = 0;
  const handler = () => count++;
  const off = cache.on("insert", handler);
  manager.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(count, 1);
  off();
  manager.rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  await cache.refresh();
  assert.equal(count, 1);

  const off1 = cache.on("insert", handler);
  cache.on("insert", handler);
  off1();
  manager.rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  await cache.refresh();
  assert.equal(count, 2);
  cache.stop();
});

test("sync fires after every successful refresh but not after a failure", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  const syncs: any[] = [];
  cache.on("sync", (rows) => syncs.push(rows));
  await cache.start();
  assert.equal(syncs.length, 0);
  await cache.refresh();
  await cache.refresh();
  manager.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(syncs.length, 3);
  assert.equal(syncs[2].length, 2);
  manager.read = async () => {
    throw new Error("boom");
  };
  await assert.rejects(() => cache.refresh());
  assert.equal(syncs.length, 3);
  cache.stop();
});

test("a failed start cleans up so a later start retries", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  let calls = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => {
    if (++calls === 1) throw new Error("offline");
    return base();
  };
  await assert.rejects(() => cache.start(), /offline/);
  assert.equal(cache.running, false);
  await cache.start();
  assert.equal(cache.running, true);
  assert.equal(cache.size, 1);
  cache.stop();
});

test("stop during a pending start supersedes it without snapshot rollback or duplicate ready", async () => {
  const release: Array<() => void> = [];
  const results = [[{ id: 99, stale: true }], [{ id: 1 }]];
  let call = 0;
  const manager = {
    schema: { primaryKey: "id" },
    async read() {
      const i = call++;
      await new Promise<void>((r) => release.push(r));
      return results[i];
    },
  } as any;
  const cache = createCache(manager, { key: "id", interval: 10_000 });
  let readies = 0;
  cache.on("ready", () => readies++);
  const first = cache.start();
  cache.stop();
  const second = cache.start();
  release[1]!();
  await second;
  release[0]!();
  await first;
  assert.deepEqual(cache.all(), [{ id: 1 }]);
  assert.equal(readies, 1);
  assert.equal(cache.running, true);
  cache.stop();
});

test("overlapping refresh calls share one read", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  let reads = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => (reads++, base());
  await cache.start();
  reads = 0;
  await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
  assert.equal(reads, 1);
  cache.stop();
});

test("loaded flips on the first snapshot and survives stop", async () => {
  const { cache } = make([{ id: 1 }]);
  assert.equal(cache.loaded, false);
  await cache.start();
  assert.equal(cache.loaded, true);
  cache.stop();
  assert.equal(cache.loaded, true);
});

test("a throwing listener does not break the loop or other listeners", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  cache.on("insert", () => {
    throw new Error("boom");
  });
  let ok = 0;
  cache.on("insert", () => ok++);
  await cache.start();
  manager.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(ok, 1);
  cache.stop();
});

test("listeners observe the already-committed snapshot", async () => {
  const { manager, cache } = make([{ id: 1, name: "Ada" }]);
  const seen: any[] = [];
  cache.on("insert", (row) => seen.push(["insert", cache.get((row as any).id), cache.all()]));
  cache.on("update", (row) => seen.push(["update", cache.get((row as any).id)]));
  cache.on("delete", () => seen.push(["delete", cache.size]));
  await cache.start();
  manager.rows = [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }];
  await cache.refresh();
  assert.deepEqual(seen.find((e) => e[0] === "update"), ["update", { id: 1, name: "Ada2" }]);
  const insert = seen.find((e) => e[0] === "insert")!;
  assert.deepEqual(insert[1], { id: 2, name: "Grace" });
  assert.equal(insert[2].length, 2);
  manager.rows = [];
  await cache.refresh();
  assert.deepEqual(seen.at(-1), ["delete", 0]);
  cache.stop();
});

test("concurrent start calls share one initial load and resolve after it", async () => {
  let reads = 0;
  let release!: () => void;
  const manager = {
    schema: { primaryKey: "id" },
    async read() {
      reads++;
      await new Promise<void>((r) => (release = r));
      return [{ id: 1 }];
    },
  } as any;
  const cache = createCache(manager, { key: "id", interval: 10_000 });
  const a = cache.start();
  const b = cache.start();
  assert.equal(a, b);
  let settled = false;
  void a.then(() => (settled = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  release();
  await Promise.all([a, b]);
  assert.equal(reads, 1);
  assert.equal(cache.size, 1);
  cache.stop();
});

test("start coordinates with an in-flight refresh instead of racing it", async () => {
  const releases: Array<() => void> = [];
  let reads = 0;
  const manager = {
    schema: { primaryKey: "id" },
    async read() {
      const i = reads++;
      await new Promise<void>((r) => releases.push(r));
      return [{ id: i + 1 }];
    },
  } as any;
  const cache = createCache(manager, { key: "id", interval: 10_000 });
  const refreshing = cache.refresh();
  const starting = cache.start();
  let started = false;
  void starting.then(() => (started = true));
  releases[0]!();
  await refreshing;
  await new Promise((r) => setImmediate(r));
  assert.equal(started, false);
  assert.equal(reads, 2);
  releases[1]!();
  await starting;
  assert.deepEqual(cache.all(), [{ id: 2 }]);
  cache.stop();
});

test("stop prevents an in-flight refresh from writing state or emitting post-stop events", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  await cache.start();
  let release!: () => void;
  manager.read = async () => {
    await new Promise<void>((r) => (release = r));
    return [{ id: 1 }, { id: 2 }];
  };
  let events = 0;
  cache.on("insert", () => events++);
  cache.on("sync", () => events++);
  const pending = cache.refresh();
  cache.stop();
  release();
  await pending;
  assert.deepEqual(cache.all(), [{ id: 1 }]);
  assert.equal(events, 0);
});

test("poll backoff is exponential and capped", () => {
  const { cache } = make([], { interval: 10 });
  for (const [failures, expected] of [[0, 10], [1, 20], [3, 80], [20, 640]]) {
    (cache as any).pollFailures = failures;
    assert.equal((cache as any)._pollDelay(), expected);
  }
});

test("polling pauses while hidden and resumes on visibilitychange", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html>");
  const oldDocument = (globalThis as any).document;
  let visible = false;
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (visible ? "visible" : "hidden") });
  const { manager, cache } = make([{ id: 1 }], { interval: 1 });
  let reads = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => (reads++, base());
  try {
    await cache.start();
    assert.equal(reads, 1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reads, 1);
    visible = true;
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(reads > 1, `expected polling to resume, got ${reads} reads`);
  } finally {
    cache.stop();
    dom.window.close();
    if (oldDocument === undefined) delete (globalThis as any).document;
    else Object.defineProperty(globalThis, "document", { value: oldDocument, configurable: true });
  }
});

test("start after a successful start is a no-op and does not spawn a second poll loop", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  let reads = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => (reads++, base());
  await cache.start();
  const task = (cache as any).task;
  await cache.start();
  assert.equal((cache as any).task, task);
  assert.equal(reads, 1);
  cache.stop();
});

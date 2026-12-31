import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { createCache } from "../src/cache.ts";
import { fakeManager } from "./helpers.ts";

const caches: Array<{ stop(): void }> = [];
afterEach(() => {
  while (caches.length) caches.pop()!.stop();
});

function track<T extends { stop(): void }>(cache: T): T {
  caches.push(cache);
  return cache;
}

const make = (rows: any[], opts: Record<string, unknown> = {}) => {
  const manager = fakeManager(rows);
  return { manager, cache: track(createCache(manager, { key: "id", interval: 10_000, ...opts })) };
};

function countReads(manager: { read(): Promise<any> }) {
  let reads = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => (reads++, base());
  return {
    get count() {
      return reads;
    },
    reset() {
      reads = 0;
    },
  };
}

function deferredManager(resultFor: (readIndex: number) => any[]) {
  const releases: Array<() => void> = [];
  let reads = 0;
  const manager = {
    schema: { primaryKey: "id" },
    async read() {
      const i = reads++;
      await new Promise<void>((r) => releases.push(r));
      return resultFor(i);
    },
  } as any;
  return {
    manager,
    releases,
    get reads() {
      return reads;
    },
  };
}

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
});

test("a later start retries a failed one", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  let calls = 0;
  const base = manager.read.bind(manager);
  manager.read = async () => {
    if (++calls === 1) throw new Error("offline");
    return base();
  };
  await assert.rejects(() => cache.start(), /offline/);
  assert.equal(cache.running, true);
  await cache.start();
  assert.equal(cache.running, true);
  assert.equal(cache.size, 1);
});

test("stop during a pending start supersedes it without snapshot rollback or duplicate ready", async () => {
  const results = [[{ id: 99, stale: true }], [{ id: 1 }]];
  const pending = deferredManager((i) => results[i]);
  const cache = track(createCache(pending.manager, { key: "id", interval: 10_000 }));
  let readies = 0;
  cache.on("ready", () => readies++);
  const first = cache.start();
  cache.stop();
  const second = cache.start();
  pending.releases[1]!();
  await second;
  pending.releases[0]!();
  await first;
  assert.deepEqual(cache.all(), [{ id: 1 }]);
  assert.equal(readies, 1);
  assert.equal(cache.running, true);
});

test("refresh calls made during a read share one follow-up read", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  const reads = countReads(manager);
  await cache.start();
  reads.reset();
  await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
  assert.equal(reads.count, 2);
});

test("refresh after a write sees the write even while an older read is in flight", async () => {
  let sheet = [{ id: 1, name: "old" }];
  const pending = deferredManager(() => sheet);
  const cache = track(createCache(pending.manager, { key: "id", interval: 10_000 }));
  const poll = cache.refresh();
  sheet = [{ id: 1, name: "new" }];
  const refreshed = cache.refresh();
  pending.releases[0]!();
  await poll;
  await new Promise((r) => setImmediate(r));
  pending.releases[1]?.();
  await refreshed;
  assert.equal(pending.reads, 2);
  assert.deepEqual(cache.get(1), { id: 1, name: "new" });
});

test("refresh during the initial load reads again after it", async () => {
  const pending = deferredManager((i) => [{ id: 1, name: ["old", "new"][i] }]);
  const cache = track(createCache(pending.manager, { key: "id", interval: 10_000 }));
  const starting = cache.start();
  await new Promise((r) => setImmediate(r));
  const refreshed = cache.refresh();
  pending.releases[0]!();
  await starting;
  await new Promise((r) => setImmediate(r));
  pending.releases[1]!();
  await refreshed;
  assert.deepEqual(cache.get(1), { id: 1, name: "new" });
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
});

test("concurrent start calls share one initial load and resolve after it", async () => {
  const pending = deferredManager(() => [{ id: 1 }]);
  const cache = track(createCache(pending.manager, { key: "id", interval: 10_000 }));
  const a = cache.start();
  const b = cache.start();
  assert.equal(a, b);
  let settled = false;
  void a.then(() => (settled = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  pending.releases[0]!();
  await Promise.all([a, b]);
  assert.equal(pending.reads, 1);
  assert.equal(cache.size, 1);
});

test("start coordinates with an in-flight refresh instead of racing it", async () => {
  const pending = deferredManager((i) => [{ id: i + 1 }]);
  const cache = track(createCache(pending.manager, { key: "id", interval: 10_000 }));
  const refreshing = cache.refresh();
  const starting = cache.start();
  let started = false;
  void starting.then(() => (started = true));
  pending.releases[0]!();
  await refreshing;
  await new Promise((r) => setImmediate(r));
  assert.equal(started, false);
  assert.equal(pending.reads, 2);
  pending.releases[1]!();
  await starting;
  assert.deepEqual(cache.all(), [{ id: 2 }]);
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
  const { Window } = await import("happy-dom");
  const domWindow = new Window();
  const oldDocument = (globalThis as any).document;
  let visible = false;
  Object.defineProperty(globalThis, "document", { value: domWindow.document, configurable: true });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (visible ? "visible" : "hidden") });
  const { manager, cache } = make([{ id: 1 }], { interval: 1 });
  const reads = countReads(manager);
  try {
    await cache.start();
    assert.equal(reads.count, 1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reads.count, 1);
    visible = true;
    document.dispatchEvent(new domWindow.Event("visibilitychange") as unknown as Event);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(reads.count > 1, `expected polling to resume, got ${reads.count} reads`);
  } finally {
    cache.stop();
    domWindow.close();
    if (oldDocument === undefined) delete (globalThis as any).document;
    else Object.defineProperty(globalThis, "document", { value: oldDocument, configurable: true });
  }
});

test("start after a successful start is a no-op and does not spawn a second poll loop", async () => {
  const { manager, cache } = make([{ id: 1 }]);
  const reads = countReads(manager);
  await cache.start();
  const task = (cache as any).task;
  await cache.start();
  assert.equal((cache as any).task, task);
  assert.equal(reads.count, 1);
});

test("a refresh keeps the object of every row that did not change", async () => {
  const sheet = () => [{ id: 1, meta: { a: [1] } }, { id: 2, meta: { a: [2] } }];
  const { manager, cache } = make(sheet());
  await cache.start();
  const [first, second] = cache.all();
  manager.rows = sheet();
  manager.rows[1].meta.a = [3];
  await cache.refresh();
  assert.equal(cache.get(1), first);
  assert.notEqual(cache.get(2), second);
  assert.deepEqual(cache.get(2), { id: 2, meta: { a: [3] } });
});

test("a refresh repairs a cached row the caller changed in place", async () => {
  const { manager, cache } = make([{ id: 1, name: "Ada" }]);
  await cache.start();
  (cache.get(1) as any).name = "edited locally";
  manager.rows = [{ id: 1, name: "Ada" }];
  await cache.refresh();
  assert.deepEqual(cache.all(), [{ id: 1, name: "Ada" }]);
});

test("rows are compared by the JSON they serialize to", async () => {
  const seen = new Date("2024-01-01T00:00:00Z");
  const { manager, cache } = make([{ id: 1, seen, n: Number.NaN }]);
  const updates: any[] = [];
  cache.on("update", (row) => updates.push(row));
  await cache.start();
  manager.rows = [{ id: 1, seen: new Date(seen), n: Number.NaN }];
  await cache.refresh();
  assert.equal(updates.length, 0);
  manager.rows = [{ id: 1, seen: new Date("2024-01-02T00:00:00Z"), n: Number.NaN }];
  await cache.refresh();
  manager.rows = [{ n: Number.NaN, id: 1, seen: new Date("2024-01-02T00:00:00Z") }];
  await cache.refresh();
  assert.equal(updates.length, 2);
});

function offlineSheet(rows: any[], interval = 1) {
  const { manager, cache } = make(rows, { interval });
  const online = manager.read;
  manager.read = async () => {
    throw new Error("offline");
  };
  const events: string[] = [];
  for (const event of ["ready", "sync"] as const) cache.on(event, () => events.push(event));
  cache.on("insert", () => events.push("insert"));
  return { manager, cache, events, goOnline: () => (manager.read = online) };
}

const withinHalfASecond = (promise: Promise<void>) =>
  Promise.race([promise, new Promise<void>((_, reject) => setTimeout(() => reject(new Error("nothing happened")), 500))]);

test("polling goes on after a failed first read, and the first success fires ready", async () => {
  const { cache, events, goOnline } = offlineSheet([{ id: 1 }, { id: 2 }]);
  await assert.rejects(() => cache.start(), /offline/);
  assert.equal(cache.loaded, false);
  assert.equal(events.length, 0);
  const ready = new Promise<void>((resolve) => cache.on("ready", () => resolve()));
  goOnline();
  await withinHalfASecond(ready);
  assert.deepEqual(cache.all(), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(events.slice(0, 2), ["ready", "sync"]);
  await cache.refresh();
  assert.equal(events.filter((e) => e === "ready").length, 1);
  assert.ok(!events.includes("insert"));
});

test("stop() after a failed first read ends the polling", async () => {
  const { manager, cache, events, goOnline } = offlineSheet([{ id: 1 }]);
  await assert.rejects(() => cache.start(), /offline/);
  goOnline();
  const reads = countReads(manager);
  cache.stop();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads.count, 0);
  assert.equal(cache.running, false);
  assert.deepEqual(events, []);
});

test("start() again after a failed first read tries at once and keeps a single poll loop", async () => {
  const { manager, cache, events, goOnline } = offlineSheet([{ id: 1 }], 100);
  await assert.rejects(() => cache.start(), /offline/);
  await assert.rejects(() => cache.start(), /offline/);
  goOnline();
  const reads = countReads(manager);
  await Promise.all([cache.start(), cache.start()]);
  await cache.start();
  assert.equal(reads.count, 1);
  assert.deepEqual(events, ["ready"]);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(reads.count, 2);
});

test("start() during a poll that recovers the first read does not read or fire ready again", async () => {
  const { manager, cache, events } = offlineSheet([]);
  await assert.rejects(() => cache.start(), /offline/);
  let answer!: (rows: any[]) => void;
  let reads = 0;
  const polled = new Promise<void>((resolve) => {
    manager.read = () => {
      reads++;
      resolve();
      return new Promise((r) => (answer = r));
    };
  });
  await withinHalfASecond(polled);
  const started = cache.start();
  answer([{ id: 1 }]);
  await started;
  assert.equal(reads, 1);
  assert.deepEqual(cache.all(), [{ id: 1 }]);
  assert.deepEqual(events, ["ready", "sync"]);
});

test("a stopped load that fails late leaves the newer poll loop alone", async () => {
  const fails: Array<(e: Error) => void> = [];
  const { manager, cache } = make([{ id: 1 }]);
  const online = manager.read;
  manager.read = () => new Promise((_, reject) => fails.push(reject));
  const first = cache.start();
  cache.stop();
  manager.read = online;
  await cache.start();
  const task = (cache as any).task;
  assert.ok(task);
  fails[0]!(new Error("late"));
  await assert.rejects(() => first, /late/);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((cache as any).task, task);
});

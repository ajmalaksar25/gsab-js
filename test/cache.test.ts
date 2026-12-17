import assert from "node:assert/strict";
import { test } from "node:test";

import { createCache } from "../src/cache.ts";

/** A minimal fake SheetManager: a mutable `rows` array + a schema for keying. Reassign
 *  `m.rows` then call `cache.refresh()` to drive a deterministic diff (no network, no timers). */
function fakeManager(rows: any[]) {
  return { schema: { primaryKey: "id" }, rows, async read() { return this.rows; } } as any;
}

test("start loads the initial snapshot and fires ready (no per-row insert spam)", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  let readyRows: any[] | undefined;
  let inserts = 0;
  cache.on("ready", (rows) => (readyRows = rows));
  cache.on("insert", () => inserts++);
  await cache.start();
  assert.equal(cache.size, 2);
  assert.deepEqual(readyRows!.map((r) => r.id).sort(), [1, 2]);
  assert.deepEqual(cache.get(1), { id: 1, name: "Ada" });
  assert.equal(inserts, 0); // initial rows arrive via `ready`, not as inserts
  cache.stop();
});

test("refresh diffs and emits insert / update / delete + a change batch", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }, { id: 2, name: "Linus" }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  const ev: Record<string, any[]> = { insert: [], update: [], delete: [], change: [] };
  cache.on("insert", (r) => ev.insert.push(r));
  cache.on("update", (r, prev) => ev.update.push([r, prev]));
  cache.on("delete", (r) => ev.delete.push(r));
  cache.on("change", (c) => ev.change.push(c));
  await cache.start();

  m.rows = [{ id: 1, name: "Ada2" }, { id: 3, name: "Grace" }]; // change 1, add 3, drop 2
  await cache.refresh();

  assert.deepEqual(ev.insert, [{ id: 3, name: "Grace" }]);
  assert.deepEqual(ev.update, [[{ id: 1, name: "Ada2" }, { id: 1, name: "Ada" }]]);
  assert.deepEqual(ev.delete, [{ id: 2, name: "Linus" }]);
  assert.equal(ev.change.length, 1);
  assert.deepEqual(ev.change[0], {
    added: [{ id: 3, name: "Grace" }],
    updated: [{ id: 1, name: "Ada2" }],
    removed: [{ id: 2, name: "Linus" }],
  });
  assert.deepEqual(cache.all().map((r) => r.id).sort(), [1, 3]);
  cache.stop();
});

test("unsubscribe stops delivering events", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id" });
  let count = 0;
  const off = cache.on("insert", () => count++);
  await cache.start();
  m.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(count, 1);
  off();
  m.rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
  await cache.refresh();
  assert.equal(count, 1); // no longer subscribed
  cache.stop();
});

test("sync fires after every successful refresh, changed or not", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  const syncs: any[] = [];
  cache.on("sync", (rows) => syncs.push(rows));
  await cache.start();
  assert.equal(syncs.length, 0); // the initial snapshot arrives via `ready`
  await cache.refresh(); // no diff
  await cache.refresh(); // no diff
  m.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh(); // diff
  assert.equal(syncs.length, 3);
  assert.equal(syncs[2].length, 2);
  m.read = async () => {
    throw new Error("boom");
  };
  await assert.rejects(() => cache.refresh());
  assert.equal(syncs.length, 3); // no sync on a failed poll
  cache.stop();
});

test("a failed start() cleans up so a later start() retries", async () => {
  const m = fakeManager([{ id: 1 }]);
  let calls = 0;
  const rows = m.read.bind(m);
  m.read = async () => {
    if (++calls === 1) throw new Error("offline");
    return rows();
  };
  const cache = createCache(m, { key: "id", interval: 10_000 });
  await assert.rejects(() => cache.start(), /offline/);
  assert.equal(cache.running, false); // not left half-started
  await cache.start(); // retry succeeds
  assert.equal(cache.running, true);
  assert.equal(cache.size, 1);
  cache.stop();
});

test("stop() during a pending start() supersedes it — no snapshot rollback, one ready", async () => {
  const release: Array<() => void> = [];
  const results = [[{ id: 99, stale: true }], [{ id: 1 }]];
  let call = 0;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      const i = call++;
      await new Promise<void>((r) => release.push(r));
      return results[i];
    },
  } as any;
  const cache = createCache(m, { key: "id", interval: 10_000 });
  let readies = 0;
  cache.on("ready", () => readies++);

  const first = cache.start(); // read #1 in flight (would return stale rows)
  cache.stop();
  const second = cache.start(); // read #2 in flight
  release[1]!(); // resolve #2 first…
  await second;
  release[0]!(); // …then the superseded #1
  await first;

  assert.deepEqual(cache.all(), [{ id: 1 }]); // #1 must NOT roll the snapshot back
  assert.equal(readies, 1); // and must not re-emit ready or spawn a second loop
  assert.equal(cache.running, true);
  cache.stop();
});

test("overlapping refresh() calls share one read (no out-of-order rollback)", async () => {
  const m = fakeManager([{ id: 1 }]);
  let reads = 0;
  const base = m.read.bind(m);
  m.read = async () => {
    reads++;
    return base();
  };
  const cache = createCache(m, { key: "id", interval: 10_000 });
  await cache.start();
  reads = 0;
  await Promise.all([cache.refresh(), cache.refresh(), cache.refresh()]);
  assert.equal(reads, 1);
  cache.stop();
});

test("loaded flips on the first snapshot and survives stop()", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  assert.equal(cache.loaded, false);
  await cache.start();
  assert.equal(cache.loaded, true);
  cache.stop();
  assert.equal(cache.loaded, true); // the snapshot stays readable, so loaded stays true
});

test("a throwing listener doesn't break the loop or other listeners", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id" });
  cache.on("insert", () => {
    throw new Error("boom");
  });
  let ok = 0;
  cache.on("insert", () => ok++);
  await cache.start();
  m.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(ok, 1);
  cache.stop();
});

test("insert/update/delete listeners observe the already-committed snapshot", async () => {
  const m = fakeManager([{ id: 1, name: "Ada" }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  const seen: any[] = [];
  cache.on("insert", (row) => seen.push(["insert", cache.get((row as any).id), cache.all()]));
  cache.on("update", (row) => seen.push(["update", cache.get((row as any).id)]));
  cache.on("delete", () => seen.push(["delete", cache.size]));
  await cache.start();
  m.rows = [{ id: 1, name: "Ada2" }, { id: 2, name: "Grace" }];
  await cache.refresh();
  const updateEvent = seen.find((e) => e[0] === "update");
  const insertEvent = seen.find((e) => e[0] === "insert");
  assert.deepEqual(updateEvent, ["update", { id: 1, name: "Ada2" }]);
  assert.deepEqual(insertEvent![1], { id: 2, name: "Grace" });
  assert.equal(insertEvent![2].length, 2); // insertion is already visible during its own event
  m.rows = [];
  await cache.refresh();
  assert.deepEqual(seen.at(-1), ["delete", 0]);
  cache.stop();
});

test("concurrent start() calls share one initial load and resolve after it", async () => {
  let reads = 0;
  let release!: () => void;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      reads++;
      await new Promise<void>((r) => (release = r));
      return [{ id: 1 }];
    },
  } as any;
  const cache = createCache(m, { key: "id", interval: 10_000 });
  const a = cache.start();
  const b = cache.start();
  assert.equal(a, b); // literally one shared in-flight start
  let settled = false;
  void a.then(() => (settled = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false); // it does not resolve before the initial load
  release();
  await Promise.all([a, b]);
  assert.equal(reads, 1);
  assert.equal(cache.size, 1);
  cache.stop();
});

test("start() coordinates with an in-flight refresh instead of racing it", async () => {
  const releases: Array<() => void> = [];
  let reads = 0;
  const m = {
    schema: { primaryKey: "id" },
    async read() {
      const i = reads++;
      await new Promise<void>((r) => releases.push(r));
      return [{ id: i + 1 }];
    },
  } as any;
  const cache = createCache(m, { key: "id", interval: 10_000 });
  const refreshing = cache.refresh(); // read #0
  const starting = cache.start(); // must wait for #0, then use read #1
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

test("stop() prevents an in-flight refresh from writing state or emitting post-stop events", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  await cache.start();
  let release!: () => void;
  m.read = async () => {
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

test("unsubscribing one duplicate registration leaves the other active", async () => {
  const m = fakeManager([{ id: 1 }]);
  const cache = createCache(m, { key: "id", interval: 10_000 });
  await cache.start();
  let count = 0;
  const handler = () => count++;
  const off1 = cache.on("insert", handler);
  cache.on("insert", handler);
  off1();
  m.rows = [{ id: 1 }, { id: 2 }];
  await cache.refresh();
  assert.equal(count, 1); // one registration remains; the old filter() removed both
  cache.stop();
});

test("poll backoff is exponential and capped", () => {
  const m = fakeManager([]);
  const cache = createCache(m, { key: "id", interval: 10 });
  assert.equal((cache as any)._pollDelay(), 10);
  (cache as any).pollFailures = 1;
  assert.equal((cache as any)._pollDelay(), 20);
  (cache as any).pollFailures = 3;
  assert.equal((cache as any)._pollDelay(), 80);
  (cache as any).pollFailures = 20;
  assert.equal((cache as any)._pollDelay(), 640); // capped at x64, not 10 * 2^20
});

test("polling pauses while document.visibilityState is hidden and resumes on visibilitychange", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html>");
  const oldDocument = (globalThis as any).document;
  let visible = false;
  Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (visible ? "visible" : "hidden"),
  });
  const m = fakeManager([{ id: 1 }]);
  let reads = 0;
  const base = m.read.bind(m);
  m.read = async () => {
    reads++;
    return base();
  };
  const cache = createCache(m, { key: "id", interval: 1 });
  try {
    await cache.start(); // initial load still happens
    assert.equal(reads, 1);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reads, 1); // hidden: no polling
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

test("start() after a successful start is a no-op and does not spawn a second poll loop", async () => {
  const m = fakeManager([{ id: 1 }]);
  let reads = 0;
  const base = m.read.bind(m);
  m.read = async () => {
    reads++;
    return base();
  };
  const cache = createCache(m, { key: "id", interval: 10_000 });
  await cache.start();
  const task = (cache as any).task;
  await cache.start();
  assert.equal((cache as any).task, task);
  assert.equal(reads, 1);
  cache.stop();
});

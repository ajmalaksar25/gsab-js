/** A reactive in-memory cache over one sheet: keeps a single snapshot, polls + diffs, and
 *  dispatches granular events (`insert` / `update` / `delete`). One poller feeds many
 *  listeners — cheaper than each view re-reading, and a Convex-like feel for a live UI.
 *
 *      const cache = createCache(db, { key: "id" });
 *      cache.on("insert", (row) => ...);
 *      cache.on("update", (row, prev) => ...);
 *      cache.on("delete", (row) => ...);
 *      await cache.start();        // resolves once the initial snapshot is loaded
 *      cache.all();                // the current rows
 *      cache.stop();               // stop polling
 *
 *  Experimental — polling (not push), inheriting the same envelope as `watch()`. */
import { sleep } from "./util";
import type { ChangeSet, Filters, Row, SheetManager } from "./manager";

export interface CacheOptions<TRow extends Row = Row> {
  /** Milliseconds between polls (default 2000). */
  interval?: number;
  filters?: Filters<TRow>;
  /** Field to key rows on (defaults to the schema's primary key, else whole-row identity). */
  key?: string;
}

export type CacheEvent = "insert" | "update" | "delete" | "change" | "ready" | "sync" | "error";

type Handler = (...args: any[]) => void;

function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Resolve once the page is visible again (or immediately outside a browser). Polling while
 *  hidden wastes the user's Sheets quota on a tab nobody is looking at. */
function waitForVisible(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (!pageHidden() || signal.aborted) return resolve();
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      document.removeEventListener("visibilitychange", onVisible);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const onVisible = () => {
      if (!pageHidden()) done();
    };
    document.addEventListener("visibilitychange", onVisible);
    signal.addEventListener("abort", done);
  });
}

export class SheetCache<TRow extends Row = Row> {
  private manager: SheetManager<TRow, any>;
  private interval: number;
  private filters?: Filters<TRow>;
  private key?: string;
  private snapshot = new Map<unknown, TRow>();
  private listeners: Map<CacheEvent, Handler[]> = new Map();
  private controller?: AbortController;
  private task?: Promise<void>;
  private inflight?: Promise<void>;
  private startPromise?: Promise<this>;
  private generation = 0;
  private pollFailures = 0;
  private _loaded = false;

  constructor(manager: SheetManager<TRow, any>, opts: CacheOptions<TRow> = {}) {
    this.manager = manager;
    this.interval = opts.interval ?? 2000;
    this.filters = opts.filters;
    this.key = opts.key ?? manager.schema?.primaryKey ?? undefined;
  }

  private _k(row: TRow): unknown {
    return this.key ? row[this.key] : JSON.stringify(row);
  }

  /** Subscribe to an event. Returns an unsubscribe function.
   *  `insert`/`delete` → (row); `update` → (row, prev); `change` → (ChangeSet);
   *  `ready` → (rows); `sync` → (rows) after every successful poll, changed or not;
   *  `error` → (err). */
  on(event: "insert" | "delete", handler: (row: TRow) => void): () => void;
  on(event: "update", handler: (row: TRow, prev: TRow | undefined) => void): () => void;
  on(event: "change", handler: (change: ChangeSet<TRow>) => void): () => void;
  on(event: "ready" | "sync", handler: (rows: TRow[]) => void): () => void;
  on(event: "error", handler: (err: unknown) => void): () => void;
  on(event: CacheEvent, handler: Handler): () => void {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    return () => {
      // Remove ONE registration: subscribing the same handler twice must need two unsubscribes.
      const current = this.listeners.get(event) ?? [];
      const idx = current.indexOf(handler);
      if (idx === -1) return;
      const next = current.slice();
      next.splice(idx, 1);
      this.listeners.set(event, next);
    };
  }

  private _emit(event: CacheEvent, ...args: unknown[]): void {
    for (const handler of (this.listeners.get(event) ?? []).slice()) {
      try {
        handler(...args);
      } catch {
        // A listener must never break the poll loop.
      }
    }
  }

  /** Current cached rows (from the last poll). */
  all(): TRow[] {
    return [...this.snapshot.values()];
  }

  /** The cached row for a key value, or undefined. */
  get(key: unknown): TRow | undefined {
    return this.snapshot.get(key);
  }

  get size(): number {
    return this.snapshot.size;
  }

  /** True while polling (between `start()` and `stop()`). */
  get running(): boolean {
    return this.controller !== undefined;
  }

  /** True once a snapshot has loaded at least once (it survives `stop()`). */
  get loaded(): boolean {
    return this._loaded;
  }

  /** Read once and diff against the current snapshot, emitting events. `start()` calls this
   *  on the interval; call it yourself to force an immediate refresh. Overlapping calls
   *  share one read — two in-flight reads could otherwise resolve out of order and roll
   *  the snapshot back. */
  refresh(): Promise<void> {
    return (this.inflight ??= this._refresh().finally(() => (this.inflight = undefined)));
  }

  private async _refresh(): Promise<void> {
    const generation = this.generation;
    const rows = await this.manager.read(this.filters);
    // stop() while the read was in flight supersedes it: no post-stop state writes or events.
    if (generation !== this.generation) return;
    const next = new Map<unknown, TRow>(rows.map((r) => [this._k(r), r]));
    const added: TRow[] = [];
    const updated: [TRow, TRow | undefined][] = [];
    const removed: TRow[] = [];
    for (const [k, row] of next) {
      const prev = this.snapshot.get(k);
      if (prev === undefined) added.push(row);
      else if (JSON.stringify(row) !== JSON.stringify(prev)) updated.push([row, prev]);
    }
    for (const [k, row] of this.snapshot) {
      if (!next.has(k)) removed.push(row);
    }
    // Commit BEFORE emitting: listeners reading cache.all()/get() must see the new snapshot.
    this.snapshot = next;
    this._loaded = true;
    this.pollFailures = 0;
    for (const row of added) this._emit("insert", row);
    for (const [row, prev] of updated) this._emit("update", row, prev);
    for (const row of removed) this._emit("delete", row);
    if (added.length || updated.length || removed.length) {
      this._emit("change", {
        added,
        updated: updated.map(([row]) => row),
        removed,
      });
    }
    this._emit("sync", this.all());
  }

  /** Load the initial snapshot (emitting `ready`), then poll for changes in the background.
   *  Resolves once the initial snapshot is loaded. Concurrent calls share the same load. */
  start(): Promise<this> {
    if (this.startPromise) return this.startPromise;
    if (this.controller) return Promise.resolve(this); // already polling — idempotent
    const controller = new AbortController();
    this.controller = controller;
    let promise!: Promise<this>;
    promise = (async () => {
      try {
        return await this._start(controller);
      } finally {
        if (this.startPromise === promise) this.startPromise = undefined;
      }
    })();
    this.startPromise = promise;
    return promise;
  }

  private async _start(controller: AbortController): Promise<this> {
    // Coordinate with a manual/in-flight refresh instead of racing it with a second read.
    if (this.inflight) await this.inflight.catch(() => {});
    if (controller.signal.aborted || this.controller !== controller) return this;
    let rows: TRow[];
    try {
      rows = await this.manager.read(this.filters);
    } catch (e) {
      // Don't leave a half-started cache — a later start() must retry.
      if (this.controller === controller) this.stop();
      throw e;
    }
    // stop() (or stop()+start()) ran while the read was in flight: this call was superseded —
    // don't touch the snapshot or spawn a second poll loop.
    if (controller.signal.aborted || this.controller !== controller) return this;
    this.snapshot = new Map<unknown, TRow>(rows.map((r) => [this._k(r), r]));
    this._loaded = true;
    this.pollFailures = 0;
    this._emit("ready", this.all());
    this.task = this._loop(controller.signal);
    return this;
  }

  private _pollDelay(): number {
    // Consecutive poll errors back off exponentially (x1, x2, x4, …), capped at x64.
    return this.interval * 2 ** Math.min(this.pollFailures, 6);
  }

  private async _loop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      await waitForVisible(signal);
      if (signal.aborted) break;
      await sleep(this._pollDelay(), signal);
      if (signal.aborted) break;
      await waitForVisible(signal);
      if (signal.aborted) break;
      try {
        await this.refresh();
      } catch (e) {
        if (signal.aborted) break;
        this.pollFailures += 1;
        this._emit("error", e);
      }
    }
  }

  /** Stop polling. The cached snapshot stays readable. */
  stop(): void {
    this.generation += 1; // supersede in-flight reads so they can't write or emit post-stop
    this.pollFailures = 0;
    this.controller?.abort();
    this.controller = undefined;
    this.startPromise = undefined;
  }
}

/** Create a reactive cache over a sheet. See {@link SheetCache}. */
export function createCache<TRow extends Row = Row>(
  manager: SheetManager<TRow, any>,
  opts: CacheOptions<TRow> = {},
): SheetCache<TRow> {
  return new SheetCache(manager, opts);
}

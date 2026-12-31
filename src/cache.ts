import { diffKeepingUnchanged, rowKey } from "./diff";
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

const MAX_BACKOFF_DOUBLINGS = 6;

function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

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

export class SheetCache<TRow extends Row = Row, TInsert extends Row = any, TKey extends string = string> {
  readonly manager: SheetManager<TRow, TInsert, TKey>;
  private interval: number;
  private filters?: Filters<TRow>;
  private key?: string;
  private snapshot = new Map<unknown, TRow>();
  private listeners: Map<CacheEvent, Handler[]> = new Map();
  private controller?: AbortController;
  private task?: Promise<void>;
  private inflight?: Promise<void>;
  private queued?: Promise<void>;
  private startPromise?: Promise<this>;
  private generation = 0;
  private pollFailures = 0;
  private readyDue = false;
  private _loaded = false;

  constructor(manager: SheetManager<TRow, TInsert, TKey>, opts: CacheOptions<TRow> = {}) {
    this.manager = manager;
    this.interval = opts.interval ?? 2000;
    this.filters = opts.filters;
    this.key = opts.key ?? manager.schema?.primaryKey ?? undefined;
  }

  private _commit(next: Map<unknown, TRow>): void {
    this.snapshot = next;
    this._loaded = true;
    this.pollFailures = 0;
  }

  private _index(rows: TRow[]): Map<unknown, TRow> {
    return new Map(rows.map((r) => [rowKey(r, this.key), r]));
  }

  /** Subscribe to insert/update/delete/change/ready/sync/error events. */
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
      } catch {}
    }
  }

  /** Current cached rows (from the last poll). Treat them as read-only: an unchanged row stays the
   *  same object between polls. */
  all(): TRow[] {
    return [...this.snapshot.values()];
  }

  /** The cached row for a key value, or undefined. Treat it as read-only, like the rows of `all()`. */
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

  get needsStart(): boolean {
    return !this._loaded && !this.startPromise;
  }

  /** Read and diff once. A read already in flight may predate the caller's own write, so calls
   *  made during one share a single follow-up read instead of joining it. */
  refresh(): Promise<void> {
    if (!this.inflight) return this._track(this._refresh());
    if (!this.queued) {
      const generation = this.generation;
      const queued: Promise<void> = this.inflight
        .catch(() => {})
        .then(() => {
          if (this.queued === queued) this.queued = undefined;
          if (generation === this.generation) return this._track(this._refresh());
        });
      this.queued = queued;
    }
    return this.queued;
  }

  private _track(read: Promise<void>): Promise<void> {
    const tracked: Promise<void> = read.finally(() => {
      if (this.inflight === tracked) this.inflight = undefined;
    });
    return (this.inflight = tracked);
  }

  private async _refresh(): Promise<void> {
    const generation = this.generation;
    const recoversFirstLoad = this.readyDue;
    const rows = await this.manager.read(this.filters);
    if (generation !== this.generation) return;
    const next = this._index(rows);
    if (recoversFirstLoad) {
      this._commit(next);
      this._emitReady();
    } else this._commitChanges(next);
    this._emit("sync", this.all());
  }

  private _emitReady(): void {
    this.readyDue = false;
    this._emit("ready", this.all());
  }

  private _commitChanges(next: Map<unknown, TRow>): void {
    const { added, updated, removed } = diffKeepingUnchanged(this.snapshot, next);
    this._commit(next);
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
  }

  /** Load the initial snapshot, then poll in the background; concurrent calls share one load.
   *  Rejects when that load fails, but polling goes on and the first success fires `ready`. */
  start(): Promise<this> {
    if (this.startPromise) return this.startPromise;
    if (this.controller && !this.readyDue) return Promise.resolve(this);
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.readyDue = true;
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
    const superseded = () => controller.signal.aborted || this.controller !== controller;
    while (this.queued ?? this.inflight) await (this.queued ?? this.inflight)!.catch(() => {});
    if (superseded()) return this;
    const load = async () => {
      const rows = await this.manager.read(this.filters);
      if (!superseded()) this._commit(this._index(rows));
    };
    try {
      if (this.readyDue) await this._track(load());
    } catch (e) {
      this._poll(controller);
      throw e;
    }
    if (superseded()) return this;
    if (this.readyDue) this._emitReady();
    this._poll(controller);
    return this;
  }

  private _poll(controller: AbortController): void {
    if (this.controller !== controller) return;
    const task = this._loop(controller.signal).finally(() => {
      if (this.task === task) this.task = undefined;
    });
    this.task = task;
  }

  private _pollDelay(): number {
    return this.interval * 2 ** Math.min(this.pollFailures, MAX_BACKOFF_DOUBLINGS);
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
        await (this.inflight ?? this.refresh());
      } catch (e) {
        if (signal.aborted) break;
        this.pollFailures += 1;
        this._emit("error", e);
      }
    }
  }

  /** Stop polling. The cached snapshot stays readable. */
  stop(): void {
    this.generation += 1;
    this.pollFailures = 0;
    this.readyDue = false;
    this.controller?.abort();
    this.controller = undefined;
    this.startPromise = undefined;
    this.inflight = undefined;
    this.queued = undefined;
  }
}

/** Create a reactive cache over a sheet. */
export function createCache<TRow extends Row = Row, TInsert extends Row = any, TKey extends string = string>(
  manager: SheetManager<TRow, TInsert, TKey>,
  opts: CacheOptions<TRow> = {},
): SheetCache<TRow, TInsert, TKey> {
  return new SheetCache(manager, opts);
}

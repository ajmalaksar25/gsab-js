/** React bindings — a live sheet as a hook, built on `createCache()`.
 *
 *      import { connect } from "gsab-js";
 *      import { useSheet } from "gsab-js/react";
 *
 *      const db = connect(SHEET_URL).sheet();          // module scope
 *      function Users() {
 *        const { rows, loading, error } = useSheet(db, { key: "id" });
 *        if (loading) return <Spinner />;
 *        return <ul>{rows.map((r) => <li key={String(r.id)}>{String(r.name)}</li>)}</ul>;
 *      }
 *
 *  Passing a SheetManager gives the component its own poller (started on mount, stopped on
 *  unmount). To share ONE poller across many components, create the cache yourself and pass
 *  it in — a never-started cache is started for you (and left running); one you stopped
 *  stays stopped, and the hook never stops a cache it didn't create:
 *
 *      const cache = createCache(db, { key: "id" });   // app level / context
 *      useSheet(cache);
 *
 *  Experimental — same polling envelope as `createCache()`. */
"use client";

import { useMemo, useSyncExternalStore } from "react";

import { SheetCache, createCache } from "./cache";
import type { CacheOptions } from "./cache";
import type { Row, SheetManager } from "./manager";

export interface UseSheetOptions extends CacheOptions {
  /** Rows already available from SSR/initial render. They render immediately (loading=false)
   *  and are replaced by the first live snapshot. */
  initialData?: Row[];
}

export interface UseSheetResult<T extends Row = Row> {
  /** Current rows (empty until the first snapshot loads). */
  rows: T[];
  /** True until the initial snapshot has loaded. */
  loading: boolean;
  /** The last poll error, or undefined. Cleared by the next successful poll; if the
   *  INITIAL load failed there is no next poll — `refresh()` retries and restarts it. */
  error: unknown;
  /** The underlying cache — escape hatch for `get()`, `on()`, `size`, … */
  cache: SheetCache;
  /** Re-read now instead of waiting for the next poll. Failures land in `error`. */
  refresh: () => Promise<void>;
}

type State = { rows: Row[]; loading: boolean; error: unknown };

interface Store {
  cache: SheetCache;
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => State;
  getServerSnapshot: () => State;
  refresh: () => Promise<void>;
}

/** Serialize option values for dependency keys: objects key-order-insensitively, and RegExp
 *  by source+flags — never collapsing every regex to "{}". */
function serializeForDeps(v: unknown): string {
  if (v instanceof RegExp) return `RegExp(${v.source})/${v.flags}`;
  if (v instanceof Date) return `Date(${v.toISOString()})`;
  if (Array.isArray(v)) return `[${v.map(serializeForDeps).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${serializeForDeps((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "undefined";
}

function makeStore(source: SheetManager | SheetCache, opts: UseSheetOptions): Store {
  const owned = !(source instanceof SheetCache);
  const cache = owned ? createCache(source, opts) : source;
  const hasInitial = opts.initialData !== undefined;
  let state: State = cache.loaded
    ? { rows: cache.all(), loading: false, error: undefined }
    : hasInitial
      ? { rows: opts.initialData!, loading: false, error: undefined }
      : { rows: cache.all(), loading: true, error: undefined };
  // A fixed object — useSyncExternalStore's server snapshot must be deterministic.
  const serverSnapshot: State = {
    rows: opts.initialData ?? [],
    loading: !hasInitial,
    error: undefined,
  };
  const listeners = new Set<() => void>();
  const offs: Array<() => void> = [];
  let attachGeneration = 0;

  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    for (const onChange of listeners) onChange();
  };

  const attach = () => {
    attachGeneration += 1;
    const generation = attachGeneration;
    offs.push(
      cache.on("ready", (rows) => set({ rows, loading: false, error: undefined })),
      cache.on("change", () => set({ rows: cache.all(), error: undefined })),
      // A successful no-change poll emits no `change`; still clear a stale error.
      cache.on("sync", () => {
        if (state.error !== undefined) set({ error: undefined });
      }),
      cache.on("error", (error) => set({ error })),
    );
    // A shared cache may have synced between our render and this subscribe — catch up.
    if (cache.loaded) set({ rows: cache.all(), loading: false });
    // Start our own cache always (idempotent); a shared one only if it was never started —
    // a cache the caller deliberately stopped stays stopped. Concurrent start() calls share
    // one load, so StrictMode's remount doesn't double-read.
    if (owned || (!cache.running && !cache.loaded)) {
      cache.start().then(
        () => {
          if (generation === attachGeneration && state.loading) {
            set({ rows: cache.all(), loading: false });
          }
        },
        (error) => {
          // A detached (StrictMode/unmounted) store must not swallow or apply a stale rejection.
          if (generation === attachGeneration) set({ error, loading: false });
        },
      );
    }
  };

  const detach = () => {
    attachGeneration += 1; // stale-start guards below compare against this
    for (const off of offs.splice(0)) off();
    if (owned) cache.stop();
  };

  return {
    cache,
    subscribe(onChange) {
      listeners.add(onChange);
      if (listeners.size === 1) attach();
      return () => {
        listeners.delete(onChange);
        if (listeners.size === 0) detach();
      };
    },
    getSnapshot: () => state,
    getServerSnapshot: () => serverSnapshot,
    async refresh() {
      const generation = attachGeneration;
      try {
        // If the poller never got going (failed initial load), retry the whole start —
        // a bare refresh() would fetch rows but leave the cache unpolled forever. This
        // applies to shared caches too, not just hook-owned ones.
        if (!cache.running && !cache.loaded) await cache.start();
        else await cache.refresh();
        if (generation === attachGeneration) {
          set({ rows: cache.all(), loading: false, error: undefined });
        }
      } catch (error) {
        if (generation === attachGeneration) set({ error });
      }
    },
  };
}

/** Subscribe a component to a sheet's live rows. See the module docs above.
 *
 *  `source` — a SheetManager (`connect(url).sheet()`; the hook owns the poller) or a shared
 *  SheetCache (`createCache(...)`; the hook only subscribes). `opts` applies when a manager
 *  is passed; `opts.filters` is compared by value (RegExp included), so an inline literal is fine. */
export function useSheet<T extends Row = Row>(
  source: SheetManager | SheetCache,
  opts: UseSheetOptions = {},
): UseSheetResult<T> {
  const { interval, key } = opts;
  const filtersKey = serializeForDeps(opts.filters ?? null);
  const initialDataKey = serializeForDeps(opts.initialData ?? null);
  // Recreate the store only when the source or a meaningful option actually changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const store = useMemo(
    () => makeStore(source, opts),
    [source, interval, key, filtersKey, initialDataKey],
  );
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  return {
    rows: state.rows as T[],
    loading: state.loading,
    error: state.error,
    cache: store.cache,
    refresh: store.refresh,
  };
}

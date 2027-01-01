"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { SheetCache, createCache } from "./cache";
import type { CacheOptions } from "./cache";
import { stableStringify } from "./coerce";
import { sameJson } from "./diff";
import type { Row, SheetManager, UpsertInput } from "./manager";

export interface UseSheetOptions<TRow extends Row = Row> extends CacheOptions<TRow> {
  /** SSR/initial rows rendered immediately and replaced by the first live snapshot. */
  initialData?: TRow[];
  /** Set false to skip starting/fetching (for conditional queries). Defaults to true. */
  enabled?: boolean;
}

type SheetWrites<T extends Row, TInsert extends Row, TKey extends string> = Pick<
  SheetManager<T, TInsert, TKey>,
  "insert" | "update" | "upsert" | "delete"
>;

export interface UseSheetResult<T extends Row = Row, TInsert extends Row = any, TKey extends string = string>
  extends SheetWrites<T, TInsert, TKey> {
  /** Current rows: `initialData`, or none, until the first read. */
  rows: T[];
  /** True until the first read succeeds or fails; false from the start with `initialData` or `enabled: false`. */
  loading: boolean;
  /** Last poll error; cleared by the next successful poll or manual retry. */
  error: unknown;
  /** The underlying cache — escape hatch for `get()`, `on()`, `size`, … */
  cache: SheetCache<T, TInsert, TKey>;
  /** Re-read now instead of waiting for the next poll. Failures land in `error`. */
  refresh: () => Promise<void>;
}

type State<TRow extends Row = Row> = { rows: TRow[]; loading: boolean; error: unknown };

const refreshersByManager = new WeakMap<object, Set<() => Promise<void>>>();

function onWrite(manager: object, refresh: () => Promise<void>): () => void {
  const queries = refreshersByManager.get(manager) ?? new Set();
  refreshersByManager.set(manager, queries.add(refresh));
  return () => void queries.delete(refresh);
}

async function refreshAfter<R>(manager: object, write: Promise<R>): Promise<R> {
  const result = await write;
  for (const refresh of refreshersByManager.get(manager) ?? []) void refresh();
  return result;
}

function writesThrough<T extends Row, TInsert extends Row, TKey extends string>(
  manager: SheetManager<T, TInsert, TKey>,
): SheetWrites<T, TInsert, TKey> {
  return {
    insert: (data) => refreshAfter(manager, manager.insert(data)),
    update: (filters, updates, opts) => refreshAfter(manager, manager.update(filters, updates, opts)),
    upsert: (data: UpsertInput<TInsert, TKey>, opts?: { key?: string }) => refreshAfter(manager, manager.upsert(data, opts)),
    delete: (filters, opts) => refreshAfter(manager, manager.delete(filters, opts)),
  };
}

interface Store<TRow extends Row = Row> {
  cache: SheetCache<TRow>;
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => State<TRow>;
  getServerSnapshot: () => State<TRow>;
  refresh: () => Promise<void>;
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

type StoreConfig<TRow extends Row> = Pick<UseSheetOptions<TRow>, "interval" | "key" | "filters" | "initialData"> & {
  enabled: boolean;
};

function makeStore<TRow extends Row>(
  source: SheetManager<TRow, any> | SheetCache<TRow>,
  { interval, key, filters, initialData, enabled }: StoreConfig<TRow>,
): Store<TRow> {
  const owned = !(source instanceof SheetCache);
  const cache = owned ? createCache(source, { interval, key, filters }) : source;
  const hasInitial = initialData !== undefined;
  let state: State<TRow> = {
    rows: cache.loaded ? cache.all() : (initialData ?? []),
    loading: enabled && !cache.loaded && !hasInitial,
    error: undefined,
  };
  // A fixed object — useSyncExternalStore's server snapshot must be deterministic.
  const serverSnapshot: State<TRow> = {
    rows: initialData ?? [],
    loading: enabled && !hasInitial,
    error: undefined,
  };
  const listeners = new Set<() => void>();
  const offs: Array<() => void> = [];
  let attachGeneration = 0;

  const set = (patch: Partial<State<TRow>>) => {
    const next = { ...state, ...patch };
    if (sameItems(next.rows, state.rows)) next.rows = state.rows;
    if (next.rows === state.rows && next.loading === state.loading && next.error === state.error) return;
    state = next;
    for (const onChange of listeners) onChange();
  };

  const refresh = async () => {
    if (!enabled) return;
    const generation = attachGeneration;
    try {
      if (cache.needsStart) await cache.start();
      else await cache.refresh();
      if (generation === attachGeneration) {
        set({ rows: cache.all(), loading: false, error: undefined });
      }
    } catch (error) {
      if (generation === attachGeneration) set({ error });
    }
  };

  const attach = () => {
    attachGeneration += 1;
    const generation = attachGeneration;
    if (!enabled) return;
    offs.push(
      onWrite(cache.manager, refresh),
      cache.on("ready", (rows) => set({ rows, loading: false, error: undefined })),
      cache.on("sync", () => set({ rows: cache.all(), error: undefined })),
      cache.on("error", (error) => set({ error })),
    );
    if (cache.loaded) set({ rows: cache.all(), loading: false });
    if (owned || !cache.loaded) {
      cache.start().then(
        () => {
          if (generation === attachGeneration && state.loading) {
            set({ rows: cache.all(), loading: false });
          }
        },
        (error) => {
          if (generation === attachGeneration) set({ error, loading: false });
        },
      );
    }
  };

  const detach = () => {
    attachGeneration += 1;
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
    refresh,
  };
}

/** Subscribe a component to a SheetManager or shared SheetCache's live rows. */
export function useSheet<T extends Row = Row, TInsert extends Row = any, TKey extends string = string>(
  source: SheetManager<T, TInsert, TKey> | SheetCache<T, TInsert, TKey>,
  opts: UseSheetOptions<T> = {},
): UseSheetResult<T, TInsert, TKey> {
  const { interval, key, filters, initialData, enabled = true } = opts;
  const filtersKey = stableStringify(filters ?? null);
  const initialDataKey = useMemo(() => stableStringify(initialData ?? null), [initialData]);
  const store = useMemo(
    () => makeStore(source, { interval, key, filters, initialData, enabled: enabled !== false }),
    [source, interval, key, enabled, filtersKey, initialDataKey],
  );
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  const manager = store.cache.manager as SheetManager<T, TInsert, TKey>;
  const writes = useMemo(() => writesThrough(manager), [manager]);
  return {
    ...writes,
    rows: state.rows as T[],
    loading: state.loading,
    error: state.error,
    cache: store.cache as SheetCache<T, TInsert, TKey>,
    refresh: store.refresh,
  };
}

export interface UseQueryOptions<TRow extends Row = Row> {
  /** Milliseconds between reactive query refreshes (default 2000). Set <=0 for manual-only. */
  interval?: number;
  /** Set false to skip fetching. Defaults to true. */
  enabled?: boolean;
  /** Rows already available from SSR/initial render. */
  initialData?: TRow[];
}

export interface UseQueryResult<TRow extends Row = Row> {
  rows: TRow[];
  loading: boolean;
  error: unknown;
  /** Re-run the gviz query now. */
  refresh: () => Promise<void>;
}

/** Subscribe a component to a reactive server-side gviz SQL query. */
export function useQuery<TRow extends Row = Row>(
  manager: Pick<SheetManager<any, any>, "query" | "_decodeQueryRows">,
  sql: string,
  opts: UseQueryOptions<TRow> = {},
): UseQueryResult<TRow> {
  const { interval = 2000, enabled = true } = opts;
  const request = useRef(0);
  const [state, setState] = useState<State<TRow> & { source: unknown }>(() => ({
    source: manager,
    rows: opts.initialData ?? [],
    loading: enabled && opts.initialData === undefined,
    error: undefined,
  }));
  const latest = useRef(state);
  const source = useRef(manager);
  const update = useCallback((patch: Partial<typeof state>) => {
    setState((latest.current = { ...latest.current, ...patch }));
  }, []);

  const refresh = useCallback(async () => {
    if (!enabled || source.current !== manager) return;
    const id = ++request.current;
    try {
      const rows = (await manager.query(sql)) as TRow[];
      if (manager._decodeQueryRows) await manager._decodeQueryRows(rows);
      if (id !== request.current) return;
      const shown = latest.current;
      if (!shown.loading && shown.error === undefined && sameJson(rows, shown.rows)) return;
      update({ rows, loading: false, error: undefined });
    } catch (error) {
      if (id === request.current) update({ loading: false, error });
    }
  }, [manager, sql, enabled, update]);

  useEffect(() => {
    if (source.current !== manager) {
      source.current = manager;
      update({ source: manager, rows: [], error: undefined });
    }
    if (!enabled) {
      request.current += 1;
      update({ loading: false });
      return;
    }
    update({ loading: true, error: undefined });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async () => {
      await refresh();
      if (!stopped && interval > 0) timer = setTimeout(poll, interval);
    };
    void poll();
    const off = onWrite(manager, refresh);
    return () => {
      off();
      stopped = true;
      request.current += 1;
      clearTimeout(timer);
    };
  }, [manager, sql, interval, enabled, refresh, update]);

  if (state.source !== manager) return { rows: [], loading: enabled, error: undefined, refresh };
  return { rows: state.rows, loading: state.loading, error: state.error, refresh };
}

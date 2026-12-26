"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { SheetCache, createCache } from "./cache";
import type { CacheOptions } from "./cache";
import type { Row, SheetManager } from "./manager";

export interface UseSheetOptions<TRow extends Row = Row> extends CacheOptions<TRow> {
  /** SSR/initial rows rendered immediately and replaced by the first live snapshot. */
  initialData?: TRow[];
  /** Set false to skip starting/fetching (for conditional queries). Defaults to true. */
  enabled?: boolean;
}

export interface UseSheetResult<T extends Row = Row> {
  /** Current rows (empty until the first snapshot loads). */
  rows: T[];
  /** True until the initial snapshot has loaded. */
  loading: boolean;
  /** Last poll error; cleared by the next successful poll or manual retry. */
  error: unknown;
  /** The underlying cache — escape hatch for `get()`, `on()`, `size`, … */
  cache: SheetCache<T>;
  /** Re-read now instead of waiting for the next poll. Failures land in `error`. */
  refresh: () => Promise<void>;
}

type State<TRow extends Row = Row> = { rows: TRow[]; loading: boolean; error: unknown };

interface Store<TRow extends Row = Row> {
  cache: SheetCache<TRow>;
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => State<TRow>;
  getServerSnapshot: () => State<TRow>;
  refresh: () => Promise<void>;
}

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
    state = { ...state, ...patch };
    for (const onChange of listeners) onChange();
  };

  const attach = () => {
    attachGeneration += 1;
    const generation = attachGeneration;
    if (!enabled) return;
    offs.push(
      cache.on("ready", (rows) => set({ rows, loading: false, error: undefined })),
      cache.on("change", () => set({ rows: cache.all(), error: undefined })),
      cache.on("sync", () => {
        if (state.error !== undefined) set({ error: undefined });
      }),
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
    async refresh() {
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
    },
  };
}

/** Subscribe a component to a SheetManager or shared SheetCache's live rows. */
export function useSheet<T extends Row = Row>(
  source: SheetManager<T, any> | SheetCache<T>,
  opts: UseSheetOptions<T> = {},
): UseSheetResult<T> {
  const { interval, key, filters, initialData, enabled = true } = opts;
  const filtersKey = serializeForDeps(filters ?? null);
  const initialDataKey = serializeForDeps(initialData ?? null);
  const store = useMemo(
    () => makeStore(source, { interval, key, filters, initialData, enabled: enabled !== false }),
    [source, interval, key, enabled, filtersKey, initialDataKey],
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
  manager: Pick<SheetManager<any, any>, "query">,
  sql: string,
  opts: UseQueryOptions<TRow> = {},
): UseQueryResult<TRow> {
  const { interval = 2000, enabled = true } = opts;
  const request = useRef(0);
  const [state, setState] = useState<{ rows: TRow[]; loading: boolean; error: unknown }>(() => ({
    rows: opts.initialData ?? [],
    loading: enabled && opts.initialData === undefined,
    error: undefined,
  }));

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const id = ++request.current;
    try {
      const rows = (await manager.query(sql)) as TRow[];
      if (id === request.current) setState({ rows, loading: false, error: undefined });
    } catch (error) {
      if (id === request.current) {
        setState((prev) => ({ ...prev, loading: false, error }));
      }
    }
  }, [manager, sql, enabled]);

  useEffect(() => {
    if (!enabled) {
      request.current += 1;
      setState((prev) => ({ ...prev, loading: false }));
      return;
    }
    setState((prev) => ({ ...prev, loading: true, error: undefined }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    // Wait for each answer: a query slower than the interval would be superseded every time.
    const poll = async () => {
      await refresh();
      if (!stopped && interval > 0) timer = setTimeout(poll, interval);
    };
    void poll();
    return () => {
      stopped = true;
      request.current += 1;
      clearTimeout(timer);
    };
  }, [manager, sql, interval, enabled, refresh]);

  return { rows: state.rows, loading: state.loading, error: state.error, refresh };
}

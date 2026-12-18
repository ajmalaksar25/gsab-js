# Changelog

## 0.3.2 — 2026-12-18

Internal cleanup with no behavior changes: leaner core and periphery. All public exports are unchanged.

- **Core** — one tab-metadata lookup replaces the separate `_findSheetGid()`/`_sheetGid(refresh)` paths. Shared helpers now cover key resolution, empty-filter guards, writable checks, `batchUpdate` requests and A1 ranges. The 401 refresh in `fetchWithRetry` runs once, outside the backoff loop. `_parseReadRows()` now accepts plain `Row[]`.
- **Periphery** — `refreshTokenAuth()`, `serviceAccountAuth()` and `gisAuth()` share one token cache. `loopbackAuth()` and `deployEnv()` share one sign-in flow. The packed-vs-split credential precedence, the backoff cap and the legacy no-scope token rule are now named in code. `useSheet()` builds its store only from memoized options.
- **Added** — `SheetCache.needsStart`, a read-only getter (`!running && !loaded`).
- **Build** — `npm run build` clears `dist/` once before tsdown runs. Before this, two parallel tsdown configs could each clean the output, which sometimes deleted `dist/cli.js`.

## 0.3.1 — 2026-12-18

Lean cleanup pass and Next.js/webpack bundler polish.

- **Bundler polish** — added `/* webpackIgnore: true */` alongside `/* @vite-ignore */` on the Node 18 `node:crypto` dynamic fallback in `gsab-js/auth`, eliminating Next.js/webpack critical-dependency warnings while keeping core and auth bundles Edge-safe with zero static `node:` imports.
- **Lean internals & tests** — extracted shared retry/401-refresh HTTP transport into `src/http.ts`, trimmed noisy comments/docstrings across `src/`, and consolidated the test suite into domain-aligned modules with shared `test/helpers.ts`.

## 0.3.0 — 2026-12-18

Zero-dependency Edge/browser auth, full TypeScript inference, access-control parity, multi-tab management, and Standard Schema support.

### Added
- **Zero-dependency Web-standard auth (`gsab-js/auth`)** — `refreshTokenAuth()`, Web Crypto RS256 `serviceAccountAuth()`, and browser `gisAuth()` with expiry caching, single-flight refresh, popup error handling, and 401 invalidate-and-retry on idempotent requests. `@google-cloud/local-auth` and `google-auth-library` moved to `optionalDependencies` (`0` runtime `dependencies`).
- **Full TypeScript schema inference** — `defineSchema()`, `InferRow`, `InferInsert`, `InferRowFields`, `InferInsertFields`, generic `SheetManager`/`SheetCache`/`Filters`, and `.sheet<TRow>()` escape hatch.
- **Access control parity** — `AccessPolicy` and `PolicyError` matching the Python JSON profile format (with Node `load()`/`save()`).
- **Multi-tab & query ergonomics** — `addTab()`, `ensureTab()`, `renameSheet()`, `deleteSheet()`, `bulkUpsert()`, `column()`, `get()`, `findOne()`, `count()`, `read({ sort, limit, offset, fields })`, and fluent `select()` `QueryBuilder`.
- **Standard Schema v1** — zero-dependency support for Zod, Valibot, and ArkType schemas (with post-transform storage re-validation).
- **React** — `useSheet(..., { enabled })` and polling `useQuery()`.
- **CI** — GitHub Actions matrix across Node 18, 20, and 22 plus build-artifact verification (`"use client"`, zero `node:` imports in core/auth bundles).

### Changed & Fixed
- **Sheets efficiency & correctness** — proper A1 tab quoting, narrow `_sheetGid()` metadata fields (refreshed on `delete()`), contiguous bottom-up `deleteDimension` coalescing, 500-row write chunking, `&gid=` in `csvUrl`, `bulkUpsert()` updates before appends, and single `upsert()` scoped to the first matching row.
- **Safety & validation** — fail-fast `ValidationError` on `encrypted: true`, strict `parseSheetId()`, `NotFoundError` on missing tabs, stopped retrying non-idempotent `POST` requests, gviz HTML redirect and `Date(...)` handling, null-safe filter operators, per-row and transformed-key uniqueness checks, `SheetCache`/`useSheet` race/SSR/visibility fixes, and atomic `0600` Node token persistence.

## 0.2.0 — 2026-07-05

Deploy setup is now one command and one variable.

- **`npx gsab-js env`** — sign in once on your machine, get a single `GSAB_CREDENTIALS`
  value to set on your host (`--split` for the three-variable form). **`npx gsab-js doctor`**
  verifies a deploy environment end-to-end (presence + a real token refresh).
- `refreshTokenAuth()` accepts the packed `GSAB_CREDENTIALS` (env or `{ credentials }`)
  as well as the trio; partial configuration errors now name exactly the missing variable.
- `deployEnv()` returns `{ GSAB_CREDENTIALS }` by default (pass `{ split: true }` for the
  previous three-key shape).
- **Agent skill bundled** (`skills/gsab-js/SKILL.md`): teach Claude Code or any
  skills-aware agent to use gsab-js — copy it to `~/.claude/skills/gsab-js` (one-liner:
  `npx degit ajmalaksar25/gsab-js/skills/gsab-js ~/.claude/skills/gsab-js`, or copy from
  `node_modules/gsab-js/skills/gsab-js` after installing).
- Build quality: `node:` builtins declared external (no more UNRESOLVED_IMPORT warnings);
  publish/pack builds once instead of twice (dropped redundant `prepack`).

## 0.1.0 — 2026-07-05

First npm release.

- **No-auth public read tier** (browser + Node): `connect(url).sheet()` → `read()` (client-side
  filters + `$op` operators), server-side `query()` (gviz), `watch()` (async-generator
  poll + diff). Zero keys on "anyone with the link" sheets.
- **Authenticated CRUD in Node** (`gsab-js/node`): `loopbackAuth()` (reuses the Python gsab CLI's
  bundled OAuth client and token cache — sign in once in a browser), then `createSheet` /
  `insert` / `bulkInsert` / `update` / `delete` / `upsert` / `share`. `update()`/`upsert()`
  write only the **changed cells**, so concurrent edits to different fields of a row are safe.
- **Server deployment auth**: `refreshTokenAuth()` (env-var refresh token, for
  Vercel/serverless/CI) + `deployEnv()` to print the three values it needs.
- **Reactive cache**: `createCache()` — one poller, one snapshot, granular `insert` / `update` /
  `delete` / `change` / `ready` / `sync` / `error` events.
- **React bindings** (`gsab-js/react`): `useSheet(managerOrCache, opts?)` →
  `{ rows, loading, error, cache, refresh }`. React ≥18 optional peer dep; ships `"use client"`.
- **Schema & validation** parity with the Python library (types, required, defaults, primary
  key, min/max, pattern) and the full `GSABError` hierarchy with actionable messages.

Experimental surfaces (API may change): `watch()`, `createCache()`, `useSheet()`.

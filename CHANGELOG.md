# Changelog

## 0.6.1 — 2027-01-01

- **Sheet size** — `gsab-js` now allows up to 20 million cells, Google's current limit for one spreadsheet.
- **README** — now a short front page that links to the [docs](https://gsab.ajmalaksar.com/docs/javascript).

## 0.6.0 — 2027-01-01

Native charts, edit-conflict checks, encrypted fields shared with Python, and filters that reject fields a sheet doesn't have.

### Writes

- **`update()` and `delete()`** — pass `{ expect: { qty: 5 } }` to check the current values in the existing read. If any matching row differs, nothing is written. `ConflictError.conflicts` lists the current rows that differ. This also works through `useSheet`. An edit between the check and write can still be missed.
- **Fields added to or removed from `schema.fields` later** — writes, and filters on those fields, now throw `ValidationError`. A write could report success and drop the value. Define the schema again with every field.
- **Invalid expectations** — an empty `expect` or an unknown field throws `ValidationError`. Use `null` for an empty cell.

### Reads and connections

- **`columns()`** — lists the live header names and letters for `query()`, skipping blank headers. It works with or without a schema and follows the same tab selection as `read()`.
- **Unknown filter fields** — with a schema, `read()`, `findOne()`, `count()`, `watch()` and caches now reject unknown fields before any request, even inside `$or`. Previously a typo could silently match no rows. `useSheet` returns the `ValidationError` in `error`. Schemaless filters are unchanged, and so are sheets with a validator, which can add fields of its own.
- **Publish to web links** — `parseSheetId()` and `connect()` now throw `ValidationError` for `/d/e/…` links. They used to take `e` as the spreadsheet id. Copy the link from the address bar or Share.
- **Cancelled sign-in** — `loopbackAuth()` and `npx gsab-js env` now throw an `AuthError` that says so when Google sign-in is cancelled or fails. It used to be a plain `Error: access_denied`.

### Charts

- **`chart()`** — `sheet.chart({ x: "month", y: ["sales", "cost"], kind: "line" })` adds a native chart to the tab and returns its id. It finds columns by their current headers. Pie charts take one y field. Encrypted fields are refused.

### Encryption

- **Encrypted fields** — set `encrypted: true` on a field and pass `{ encryptionKey }` to `.sheet()` to share encrypted cells with Python `gsab`. Node can use `ENCRYPTION_KEY` instead. A missing key or unreadable cell throws `EncryptionError`. Writes stop with `EncryptionError` if the schema's encrypted fields change after the sheet was opened. Keep the key out of public browser code.
- **Queries** — filter and sort encrypted values with `read()`. `select().run()` decrypts its results, but `where()` and `orderBy()` reject encrypted fields. Raw `query()` returns ciphertext.

## 0.5.0 — 2026-12-31

Faster filters and bulk writes, fewer React renders, and fixes for reads that used the wrong tab, lost a retry or sorted wrongly.

### Breaking: a link to a tab now opens that tab

- **Without a schema** — `connect(".../edit#gid=123").sheet()` now reads **and writes** the tab the link points at. It used to be the first tab. This covers `read()`, `query()`, every write, `ensureTab()` and `csvUrl`.
- **A tab that no longer exists** — writes through a link to a deleted tab throw `NotFoundError`. They used to go to the first tab. Reads still show the first tab, because Google returns it without an error.
- **No change** — a schema's name still picks the tab, and a plain id or a link without a `gid` still means the first tab. To keep the old behaviour, remove the `gid` from the link.

### Speed and memory

- **`bulkUpsert()` and unique fields** — unique values are checked in one pass. 500 records into 20,000 rows take about 23 ms of work instead of 1.4 s, and 2,000 take 30 ms instead of 5.8 s. The requests are the same.
- **Filters** — each filter is prepared once per call, not once per row. A long `$in` list gains the most.
- **`read({ limit })`** — with no filter, sort or validator, Google sends only the rows asked for. Before, every row was downloaded.
- **Fewer requests** — a write that adds a column no longer reads the tab twice, and `select().run()` with no fields, filters or order skips the header lookup.

### Cache and React

- **Unchanged rows** — a poll or `refresh()` keeps the same object for every row that did not change, in the cache, the hooks and `watch()`. Treat rows from the cache as read-only: the same object is handed out again after every poll.
- **Fewer renders** — `useSheet()` and `useQuery()` render only when the answer changed.
- **A failed first read** — `cache.start()` still rejects and `useSheet()` still sets `error`, but polling goes on, and the first read that succeeds fires `ready`. Before, polling ended and the page stayed empty until a reload. `cache.running` is now true after such a failure, and `stop()` ends the polling. Calling `start()` again reads at once.
- **`useSheet()`** — follows rows that only changed places in the sheet.
- **Invalid dates** — an invalid `Date` in a hook's filter matches nothing instead of crashing the render.

### Reads and connections

- **Other Google files** — the URL of a Google document, presentation, form or drawing throws `ValidationError`.
- **`ensureTab()` without a schema** — returns the tab that reads and writes use. Before, it looked for "Sheet1" and added one when there was none.
- **Broken downloads** — a response that breaks or stalls after its headers is retried, and the timeout and abort signal cover it. It ends in `ConnectionError`.
- **Sorting** — `1` and `"1"` sort as equals, so the next sort field decides their order.

### Sign-in

- **`loopbackAuth()`** — with no `client_secret.json`, it uses the `bundled_client.json` the Python package's login saves, and on Linux it also looks in Python's own config folder. The error when there is none says what works. Tokens stay where they were.

### Types

- **`upsert()`, `bulkUpsert()` and `useSheet().upsert`** — accept a record with only the key and the fields to change, as they already did at runtime. `UpsertInput` and `InferKey` are exported.

## 0.4.0 — 2026-12-26

`$or` filters, `deleteAll()` / `updateAll()`, writes through React hooks, and fixes for writes that lost or missed data.

### `$or` in filters

- **`$or`** — `{ $or: [a, b], status: "open" }` means (a OR b) AND status is open, in `read`, `findOne`, `count`, `update`, `delete`, `watch`, caches and hooks, typed by the schema. Branches nest, and `{ $or: [] }` matches no rows. Before, `$or` was read as a field name: reads matched nothing, and `update()`/`delete()` rejected it as unknown.
- **Blank conditions** — `update()` and `delete()` refuse any filter with no condition in it, not only `{}`: `{ $or: [{ id: 1 }, {}] }` matches every row too. Use the new `deleteAll()` and `updateAll(updates)` to mean every row; they follow the access policy like `delete()` and `update()`. Reads are unchanged.

### Writes through React hooks

- **`useSheet()`** — also returns `insert`, `update`, `upsert` and `delete`. After one succeeds, the mounted `useSheet` and `useQuery` hooks on that manager read again, with no manual `refresh()`.
- **`cache.manager`** — the manager a `SheetCache` reads through is now public.

### Writes return the stored row

- **`insert()`** — returns the row as `read()` would give it back, typed by the schema, with defaults filled in and no extra request. It returned nothing before. `bulkInsert()` still returns the count.
- **Function defaults** — `default: () => …` is called once for each inserted row that lacks the field. Before, the function's source text was stored.

Fixes for writes and filters that reported success but lost or missed data. Most of them change
what a call returns.

### Writes

- **Missing columns** — a field with no column in the live header was silently dropped. Every write now adds the missing schema fields as new headers to the right of the existing data. Fields never go under another header.
- **Blank tabs** — the first write to an empty tab writes the schema's header row first, so the first record no longer becomes the header. `ensureTab()` writes it too.
- **Wide schemas** — `createSheet()` makes room for schemas with more than 26 fields, and `deleteSheet()`'s fallback clears every used column.
- **Schemaless** — writes go to the first tab, which is where reads look, and keep numbers and booleans instead of storing them as text. A new key adds a column.
- **Tokens** — each Sheets request asks for the current token, so a write no longer reuses one its own earlier read had to refresh.

### Filters and `select()`

- **Dates** — a `Date` in a filter or key matches the cell its own write stored, so `upsert()` updates the row instead of adding a duplicate.
- **Integers** — `1.5` matches nothing in an integer column instead of matching `1`, and an integer cell holding a fraction reads as that fraction.
- **Unconvertible values** — a value such as `"maybe"` for a boolean matches nothing instead of `false`.
- **`$regex`** — a RegExp with the `g` or `y` flag no longer skips rows.
- **`select()` dates** — compare as the ISO text gsab stores. Native Sheets date cells no longer match; use `db.query()` with a `date '…'` literal for those.
- **`select()` text** — values with an apostrophe are put in double quotes, because gviz has no backslash escapes. Text with both kinds of quote throws `ValidationError`.
- **`select().run()`** — looks up the live header first (one extra request), so moved columns work, and decodes dates and JSON like `read()`. A field with no column throws `NotFoundError`.

### Cache and React

- **`cache.refresh()`** — a call made during a read waits for one follow-up read, so refreshing after a write never returns the old row.
- **`useSheet()`** — every component sharing a cache sees a failed first load; only the first one did.
- **`useQuery()`** — the interval counts from each answer, so a query slower than its interval shows its rows.

### CI

- Tests also run on Windows and macOS, the packed package is installed and imported as ESM and CommonJS, and everything runs weekly.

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

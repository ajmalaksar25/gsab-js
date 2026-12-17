---
name: gsab-js
description: Use gsab-js — Google Sheets as a Backend for JavaScript/TypeScript (npm gsab-js). Zero-dependency public reads and Edge auth, authed CRUD, typed schemas, reactive cache, React useSheet/useQuery hooks, service-account and serverless deploy auth. Use when reading/writing Google Sheets from JS/TS, building a sheet-backed app, Edge worker, or React UI, or deploying sheet writes to Vercel/serverless.
---

# gsab-js — Google Sheets as a Backend (JS/TS)

`npm install gsab-js`. ESM + CJS, TypeScript types included, Node ≥18. Entry points:
`gsab-js` (isomorphic core + zero-dep auth), `gsab-js/auth` (auth-only), `gsab-js/node`
(loopback auth/deploy helpers, Node-only), `gsab-js/react` (`useSheet`, `useQuery`; React ≥18
optional peer). Mirrors the Python `gsab` library (PyPI) — same schema/error model.

The core and `gsab-js/auth` are zero-dependency Web-standard code (`fetch` + Web Crypto) and
run in browsers, Node, Cloudflare Workers, Vercel Edge, Deno Deploy, and Bun. The Google auth
libraries used by `loopbackAuth()` are optional dependencies and lazy-loaded only there.

## Read a PUBLIC sheet — zero auth, works in the browser

```js
import { connect } from "gsab-js";
const db = connect("<sheet url or id>").sheet();          // "anyone with link" sheet
const rows = await db.read();                              // all rows, keyed by header
const pro  = await db.read({ plan: "pro" });               // client-side filter
const older = await db.read({ age: { $gte: 30 } });        // $eq/$ne/$gt/$gte/$lt/$lte/$in/$nin/$contains/$regex
const top  = await db.query("SELECT A, D ORDER BY D DESC LIMIT 10"); // server-side gviz SQL
for await (const c of db.watch({ interval: 2000 })) { /* { added, updated, removed } */ }
```

## Typed schemas

```ts
import { connect, defineSchema } from "gsab-js";
const users = defineSchema({ name: "users", fields: {
  id: { type: "integer", primaryKey: true },
  name: { type: "string", required: true },
  plan: { type: "string", default: "free" },
  age: { type: "integer" },
}});
const db = connect("<sheet url or id>").sheet(users);
const rows = await db.read();       // rows[0].id is number; age is number | null
await db.insert({ id: 1, name: "Ada" });  // plan optional because defaulted
await db.update({ id: { $gt: 0 } }, { plan: "pro" });
```

Plain object schemas, `new Schema(...)`, and schemaless `.sheet()` remain valid; untyped rows
are `Record<string, unknown>`. `InferRow<typeof users>` and `InferInsert<typeof users>` are
exported when a manual annotation is unavoidable.

## Authed CRUD (Node local dev)

```js
import { connect } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";               // browser opens ONCE, token cached
const db = connect({ auth: await loopbackAuth() }).sheet(users);
const id = await db.createSheet("My App DB");              // or connect({ url/spreadsheetId, auth })
await db.insert({ id: 1, name: "Ada" });
await db.bulkInsert([{ id: 2, name: "Linus" }]);
await db.upsert({ id: 1, plan: "team" });                  // insert-or-update on primary key
await db.update({ id: 1 }, { plan: "pro" });               // writes ONLY changed cells
await db.delete({ id: 2 });
const url = await db.share("reader");                      // "reader" | "commenter" | "writer"
```

`loopbackAuth()` reuses the Python CLI's bundled OAuth client — if it errors with "No OAuth
client secrets", run `pip install gsab && gsab auth login` once (or pass `{clientSecretPath}`).
Its Google libraries are optional dependencies; a missing-dependency error means install them
(or don't use `--omit=optional`).

## Server / serverless / Edge deploy

```js
import { connect, refreshTokenAuth } from "gsab-js";       // sync, module-scope safe
// or "gsab-js/auth"; gsab-js/node re-exports it too
const db = connect({ spreadsheetId, auth: refreshTokenAuth() }).sheet(users);
```

Reads the single `GSAB_CREDENTIALS` env var (or the `GSAB_CLIENT_ID` / `GSAB_CLIENT_SECRET` /
`GSAB_REFRESH_TOKEN` trio). To mint it, run `npx gsab-js env` ONCE on the developer's machine
(never in CI) and set the printed value in the host's secret store. `npx gsab-js env --split`
prints the trio. To debug a deployment, run `npx gsab-js doctor` in that environment — it
names what's missing and tests a real token refresh. Scope is drive.file (only gsab-created
sheets); revocable at myaccount.google.com.

## Service accounts

```js
import { serviceAccountAuth } from "gsab-js/auth";
const auth = serviceAccountAuth({
  key: process.env.GSAB_SERVICE_ACCOUNT_JSON,       // JSON string or parsed key object
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});
```

This signs RS256 JWTs with Web Crypto and exchanges them with `fetch`; no Node builtins or
npm auth dependencies. Share the sheet with the service account's `client_email`.

## Browser Google sign-in

```js
import { gisAuth } from "gsab-js/auth";
const auth = gisAuth({
  clientId: "<web oauth client id>",
  scope: "https://www.googleapis.com/auth/spreadsheets",
});
// first auth.getToken() belongs in a click/user gesture; then pass auth to connect()
```

You can pass an initialized GIS token client as `{ client }`. Tokens are cached until 60s
before expiry; concurrent requests share one GIS prompt.

## Reactive cache + React

```js
import { createCache } from "gsab-js";
const cache = createCache(db, { key: "id", interval: 2000 });
cache.on("insert", (row) => {}); cache.on("update", (row, prev) => {});
cache.on("delete", (row) => {}); cache.on("change", (set) => {});    // batched diff
cache.on("sync", (rows) => {}); cache.on("error", (e) => {});        // every poll / poll failed
await cache.start(); cache.all(); cache.get(1); cache.stop();
```

```jsx
import { useQuery, useSheet } from "gsab-js/react";
const { rows, loading, error, cache, refresh } = useSheet(db, {
  key: "id",
  enabled: isVisible,            // false skips fetching for conditional views
});
// or useSheet(sharedCache) — many components, ONE poller.

const stats = useQuery(db, "SELECT A, D ORDER BY D DESC LIMIT 10", {
  interval: 5000,
  enabled: isVisible,
});
// useQuery returns { rows, loading, error, refresh } and polls reactive gviz SQL.
```

## Rules of thumb

- Public-read tier needs NO keys — don't add API keys or OAuth for reads of public sheets.
- Prefer `defineSchema` and always give schemas a `primaryKey`; `upsert()` and cache/watch
  diffing key on it.
- Credentials are cached until 60s before expiry; concurrent refreshes are single-flight.
  gsab-js invalidates and refreshes once after a 401 for idempotent requests.
- `update()`/`upsert()` write per-cell: concurrent edits to different fields of a row are
  safe; a same-cell edit is last-write-wins (Sheets has no transactions or conditional writes).
- Physical row indices are not stable identity. Concurrent row inserts above rows, concurrent
  deletes, or manual edits in the Sheets UI shift positions. `unique`/`primaryKey` checks are
  read-check-write, so concurrent inserts of the same new key can race.
- Large bulk writes are chunked (500 rows/ranges/request); a part-way failure can leave
  earlier chunks applied. `delete()` coalesces contiguous rows and deletes bottom-up.
- Errors subclass `GSABError` (AuthError, ValidationError, DuplicateKeyError, NotFoundError,
  PermissionDeniedError, QuotaExceededError, APIError) — messages state the fix; surface them.
- Rate limits: ~60 reads+writes/min/user on Google's API. Poll at ≥2000ms; share one
  `createCache` rather than N pollers.
- `watch()`, `createCache()`, `useSheet()`, and `useQuery()` are Experimental.

Docs: https://gsab.ajmalaksar.com/docs/javascript (raw MD: /docs/javascript.md) ·
live demo: https://gsab.ajmalaksar.com/demo · Python sibling: `pip install gsab`.

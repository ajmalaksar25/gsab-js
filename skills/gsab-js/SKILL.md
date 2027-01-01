---
name: gsab-js
description: Use gsab-js — Google Sheets as a Backend for JavaScript/TypeScript (npm gsab-js). Zero-dependency public reads and Edge auth, authed CRUD, bulkUpsert, typed schemas, Standard Schema validation, AccessPolicy guardrails, safe query builder, reactive cache, React useSheet/useQuery hooks, service-account and serverless deploy auth. Use when reading/writing Google Sheets from JS/TS, building a sheet-backed app, Edge worker, or React UI, or deploying sheet writes to Vercel/serverless.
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

Use the link from the address bar or Share. Publish to web links lack the spreadsheet
id and throw `ValidationError`. Use `await db.columns()` for the live column letters
on public or signed-in sheets. It skips blank headers and returns entries like
`{ name: "id", letter: "A" }` in sheet order.

```js
import { connect } from "gsab-js";
const db = connect("<sheet url or id>").sheet();          // "anyone with link" sheet
const rows = await db.read();                              // all rows, keyed by header
const pro  = await db.read({ plan: "pro" });               // client-side filter
const older = await db.read({ age: { $gte: 30 } });        // $eq/$ne/$gt/$gte/$lt/$lte/$in/$nin/$contains/$regex
const some = await db.read({ $or: [{ plan: "pro" }, { age: { $gte: 30 } }], active: true }); // (a OR b) AND active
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
const ada = await db.insert({ id: 1, name: "Ada" });  // plan optional because defaulted; returns the stored row
// a default may be a function, e.g. () => crypto.randomUUID() (once per inserted row)
await db.update({ id: { $gt: 0 } }, { plan: "pro" });
```

Plain object schemas, `new Schema(...)`, and schemaless `.sheet()` remain valid; untyped rows
are `Record<string, unknown>`, use the link's `gid` or the first tab, and keep numbers/booleans. `InferRow<typeof users>` and `InferInsert<typeof users>` are
exported when a manual annotation is unavoidable.

With a schema, unknown filter fields throw `ValidationError` before any request, including
inside `$or`, watches and caches. Read filters skip this check when a validator is attached. `useSheet` reports bad read filters in `error`.

## Encrypted fields

Use `{ type: "string", encrypted: true }` (any field type works) and
`connect({ spreadsheetId, auth }).sheet(schema, { encryptionKey })`. Supply the same
Fernet key as Python `gsab` (32 random bytes in padded URL-safe base64). Node also
reads `ENCRYPTION_KEY`. Keep the key on a server or in a tool only you run. Anyone who
opens a page that receives it can get the key. Sheet viewers can see headers, row
counts, blank cells and unencrypted fields.

`EncryptionError` means a missing or malformed key at setup, or a cell that cannot
be decrypted. Existing plaintext needs migration. Use `read()` for filters and sort
on encrypted fields. `select().where()` and `orderBy()` reject them. `select().run()`,
caches and hooks decrypt matching columns. Raw `query()` and CSV return ciphertext.
Keep private values out of SQL, logs and validator messages.

## Authed CRUD (Node local dev)

```js
import { connect } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";               // browser opens ONCE, token cached
const db = connect({ auth: await loopbackAuth() }).sheet(users);
const id = await db.createSheet("My App DB");              // or connect({ url/spreadsheetId, auth })
await db.insert({ id: 1, name: "Ada" });
await db.bulkInsert([{ id: 2, name: "Linus" }]);
await db.upsert({ id: 1, plan: "team" });                  // insert-or-update on primary key
await db.bulkUpsert([{ id: 2, name: "Linus" }, { id: 3, name: "Grace" }]);
await db.update({ id: 1 }, { plan: "pro" });               // writes ONLY changed cells
await db.delete({ id: 2 });
const url = await db.share("reader");                      // "reader" | "commenter" | "writer"
```

`loopbackAuth()` reuses the Python CLI's bundled OAuth client — if it errors with "No OAuth
client secrets", run `pip install --upgrade gsab && gsab auth login` once, or pass `{clientSecretPath}`
with a Google OAuth client of type Desktop app.
Its Google libraries are optional dependencies; a missing-dependency error means install them
(or don't use `--omit=optional`).

## Check for edits

```js
await db.update({ id: 1 }, { plan: "pro" }, { expect: { plan: "free" } });
await db.delete({ id: 2 }, { expect: { age: null }, confirm: true });
```

Pass the last values the editor saw. The check uses the existing read and compares by
column type. Use `null` for an empty cell. An empty `expect` or unknown field throws
`ValidationError`. With no schema, use live header names.

If any matching row differs, the call writes nothing and throws `ConflictError`.
`error.conflicts` contains the current rows that differ. Re-read before retrying.
No match returns `0`. This also works through `useSheet`. Sheets has no conditional
write, so an edit between the check and write can still be missed.

## Charts

With write access, `chart()` adds a native chart to the tab and returns its numeric id.

```js
const chartId = await db.chart({
  x: "month",
  y: ["sales", "cost"],
  kind: "line",
  title: "Sales and costs by month",
});
```

Use field names for `x` and `y`. Pass one name or a list for `y`. Pie charts take exactly
one series. Kinds are case-insensitive and include `column` (default), `bar`, `line`, `area`,
`scatter`, `combo`, `stepped_area` and `pie`. `combo` draws the first field as columns and
the others as lines.

The title defaults to the tab name. The chart starts in row 1 with one blank column
after the data. Set `anchorCol` to choose a column (`0` is A). Each call adds a new
chart, so check the tab before retrying a failed request.

## Ergonomic reads, lookup helpers, and safe query builder

```js
await db.read({ active: true }, {
  limit: 20, offset: 40,                    // limit: 0 => [], no network
  sort: ["plan", "-age"],                   // "-" descends; nulls sort last
  fields: ["id", "name"],                   // projection; a single string also works
});
await db.get(1);                            // primary-key lookup, null when absent
await db.get("ada@x", { key: "email" });
await db.findOne({ plan: "pro" });
await db.count({ active: true });
db.column("email");                         // A..Z, AA.. for a schema field, in schema order

const rows = await db.select("id", "name")
  .where("age", ">=", 30)
  .where("name", "contains", "ada")
  .where("id", "in", [1, 2, 3])             // expands to safe OR equality (gviz has no IN)
  .orderBy("age", true).limit(10).offset(0)
  .run();
const sql = db.select("id").where("plan", "=", "pro").toSql();
```

`select()` is the safe way to build server-side gviz SQL: field names become column letters
and literals are typed/quoted. Operators: `= != < <= > >= contains starts_with ends_with in
is_null is_not_null`. Unknown fields/operators, empty `in`, objects, NaN and Infinity throw
`ValidationError` before any SQL reaches Google; so does text with both `'` and `"` (gviz can't
quote it: filter with `read()`). `run()` uses the live column letters (one extra lookup);
`toSql()` uses schema order. Dates compare as stored ISO text; for native Sheets dates use
`db.query()` with `date '2026-01-31'`.

## bulkUpsert + tab/spreadsheet lifecycle

```js
const counts = await db.bulkUpsert(records);       // { inserted, updated }; last key write wins
await db.addTab();                                 // add this schema tab + header row
await db.ensureTab();                              // add tab if missing, header if row 1 is empty
await db.renameSheet("Production DB");             // spreadsheet title, not tab title
await db.deleteSheet({ confirm: true });           // deletes the WHOLE spreadsheet, then unbinds
```

`bulkUpsert()` uses one read, chunked appends and chunked targeted per-cell batch updates;
non-key `unique` conflicts are rejected before writing, including intra-batch duplicates.
`deleteSheet()` uses Drive delete and falls back to clearing data rows on Drive scope /
permission / configuration failure. It is never a delete-one-tab operation.

## AccessPolicy guardrails

```js
import { AccessPolicy } from "gsab-js";
const policy = new AccessPolicy({
  readOnly: false,
  allowedSheets: [spreadsheetId],
  allowShare: true,
  defaultShareRole: "reader",       // viewer/editor aliases canonicalize
  maxShareRole: "commenter",
  confirmDestructive: true,
  onActivity: (event) => {},        // hook failures never break ops
});
const conn = connect({ spreadsheetId, auth, policy });
const db = conn.sheet(users);                       // inherits conn policy
const ro = conn.sheet(users, { policy: { readOnly: true } });
```

Read-only blocks every mutation; `allowedSheets` is enforced before network calls (ids created
by that manager are exempt); share roles are capped; destructive ops need
`delete(filters, { confirm: true })` / `deleteSheet({ confirm: true })`. Violations throw
`PolicyError`. `policy.toJSON()` is the same snake_case JSON profile as Python gsab
(`read_only`, `allowed_sheets`, `allow_share`, `default_share_role`, `max_share_role`,
`confirm_destructive`). Use `AccessPolicy.fromJSON(textOrObject)` anywhere, or Node helpers
`loadAccessPolicy(path)` / `saveAccessPolicy(policy, path)` from `gsab-js/node` (`onActivity`
is never serialized).

## Standard Schema v1 validators (Zod / Valibot / ArkType)

```ts
const db = connect(SHEET_URL).sheet(users, { validator: userValidator });
// alias: { validate: userValidator }; later: withValidator(db, userValidator)
```

Any library implementing Standard Schema v1 (`~standard.version === 1`) works with zero
validation dependency in gsab-js. Writes are validated and transformed values are written;
reads are parsed and TypeScript infers the validator output. Issues map to `ValidationError`
with paths. Sync and async validators work. The validator is additive: gsab's own schema
required/type/unique checks still run first.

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
await cache.refresh();                                               // read now, e.g. after a write
```

```jsx
import { useQuery, useSheet } from "gsab-js/react";
const { rows, loading, error, cache, refresh } = useSheet(db, {
  key: "id",
  enabled: isVisible,            // false skips fetching for conditional views
});
// or useSheet(sharedCache) — many components, ONE poller.

const { insert, update, upsert, delete: remove } = useSheet(db);
// after one succeeds, mounted useSheet/useQuery hooks on the same manager object re-read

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
- Writes follow the live header row, so columns may be moved. A schema field without a column
  gets one on the right; an empty tab gets the header row first.
- `update()`/`upsert()` write per-cell: concurrent edits to different fields of a row are
  safe. Without `expect`, the last write to a cell wins.
- Physical row indices are not stable identity. Concurrent row inserts above rows, concurrent
  deletes, or manual edits in the Sheets UI shift positions. `unique`/`primaryKey` checks are
  read-check-write, so concurrent inserts of the same new key can race.
- Large bulk writes are chunked (500 rows/ranges/request); a part-way failure can leave
  earlier chunks applied. `delete()` coalesces contiguous rows and deletes bottom-up.
- Use `bulkUpsert()` for imports/sync jobs; use an `AccessPolicy` for agent-facing or
  production managers, and require `confirmDestructive` anywhere deletes are possible.
- Errors subclass `GSABError` (AuthError, EncryptionError, ValidationError, DuplicateKeyError, ConflictError, NotFoundError,
  PermissionDeniedError, QuotaExceededError, APIError, PolicyError) — messages state the fix; surface them.
- Rate limits: ~60 reads+writes/min/user on Google's API. Poll at ≥2000ms; share one
  `createCache` rather than N pollers.
- `watch()`, `createCache()`, `useSheet()`, and `useQuery()` are Experimental.

Docs: https://gsab.ajmalaksar.com/docs/javascript (raw MD: /docs/javascript.md) ·
live demo: https://gsab.ajmalaksar.com/demo · Python sibling: `pip install gsab`.

# gsab-js — Google Sheets as a Backend (JavaScript / TypeScript)

A lightweight client that treats a Google Spreadsheet like a database: CRUD, server-side
queries, live polling, a reactive cache, and React hooks — in the browser, Node, and Edge
runtimes. Companion to the Python library ([`gsab` on PyPI](https://pypi.org/project/gsab/)).

- Docs: https://gsab.ajmalaksar.com
- Status: **early** (`0.2.0`) — the API is usable and tested, but still evolving.
- Runtime core: **zero npm dependencies** (`gsab-js` and `gsab-js/auth` use Web-standard
  `fetch` and Web Crypto). Node loopback sign-in libraries are optional dependencies and are
  loaded only by `loopbackAuth()`.

## Install and entry points

```sh
npm install gsab-js
```

- `gsab-js` — isomorphic core, schema inference, CRUD, cache, and zero-dep auth helpers.
- `gsab-js/auth` — the same zero-dependency auth helpers, for tree-shaken Edge/browser imports.
- `gsab-js/node` — Node loopback sign-in and deploy helpers; re-exports the zero-dep auth.
- `gsab-js/react` — `useSheet` and `useQuery` (React ≥18 optional peer).

## No-auth public read (zero setup)

Reading a **public** ("anyone with the link") sheet needs no OAuth and no API key — it runs
in a plain browser page, Node, or an Edge worker:

```js
import { connect } from "gsab-js";

const db = connect("https://docs.google.com/spreadsheets/d/<ID>/edit").sheet();

const rows = await db.read();                          // every row
const pro  = await db.read({ plan: "pro" });           // client-side filter
const top  = await db.query("SELECT A, D ORDER BY D DESC LIMIT 10"); // server-side gviz

for await (const change of db.watch({ interval: 2000 })) {
  console.log(change); // { added, updated, removed }
}
```

Filter operators: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$contains`,
and `$regex`.

## Typed schemas with `defineSchema`

`defineSchema()` is a small runtime schema plus end-to-end TypeScript inference. Passing it
to `.sheet()` types `read()`, `watch()`, `insert()`, `update()`, `upsert()`, caches, and
hooks without manual casts:

```ts
import { connect, defineSchema } from "gsab-js";

const users = defineSchema({
  name: "users",
  fields: {
    id: { type: "integer", primaryKey: true },
    name: { type: "string", required: true },
    plan: { type: "string", default: "free" },
    age: { type: "integer" },
    active: { type: "boolean" },
    meta: { type: "json" },
  },
});

const db = connect(SHEET_URL).sheet(users);
const rows = await db.read({ age: { $gte: 30 } });
// rows[0].id: number, rows[0].name: string, rows[0].age: number | null

await db.insert({ id: 1, name: "Ada" }); // plan may be omitted because it has a default
await db.update({ id: 1 }, { plan: "pro" });
```

Plain object schemas and `new Schema(...)` remain supported; schemaless `.sheet()` still
returns `Record<string, unknown>` rows. For manual type plumbing, `InferRow<typeof users>`
and `InferInsert<typeof users>` are exported.

## Reactive cache

`createCache(db)` keeps one in-memory snapshot of a sheet, polls + diffs, and dispatches
granular events — one poller feeds many listeners:

```js
import { connect, createCache } from "gsab-js";

const db = connect(SHEET_URL).sheet(users);
const cache = createCache(db, { key: "id", interval: 2000 });

cache.on("insert", (row) => console.log("added", row));
cache.on("update", (row, prev) => console.log("changed", prev, "→", row));
cache.on("delete", (row) => console.log("removed", row));
cache.on("sync",   (rows) => {});  // after EVERY successful poll, changed or not
cache.on("error",  (err) => {});   // a poll failed (polling continues)

await cache.start();     // resolves once the initial snapshot is loaded ("ready")
cache.all();             // typed current rows; cache.get(1); cache.size; cache.running
cache.stop();            // stop polling (the snapshot stays readable)
```

Experimental — polling (~1–2s), not push (same envelope as `watch()`).

## React bindings (`useSheet` and `useQuery`)

`gsab-js/react` turns sheets and gviz queries into live component state:

```tsx
import { connect } from "gsab-js";
import { useQuery, useSheet } from "gsab-js/react";

const db = connect(SHEET_URL).sheet(users); // module scope

function Users() {
  const { rows, loading, error } = useSheet(db, { key: "id" });
  const stats = useQuery(db, "SELECT A, D ORDER BY D DESC LIMIT 10", {
    interval: 5000,
    enabled: true,
  });

  if (loading) return <p>Loading…</p>;
  if (error) return <p>Sheet unreachable — showing the last known rows.</p>;
  return (
    <>
      <p>{stats.rows.length} query rows</p>
      <ul>{rows.map((r) => <li key={String(r.id)}>{String(r.name)}</li>)}</ul>
    </>
  );
}
```

Both hooks return `{ rows, loading, error, refresh }`; `useSheet` also returns the underlying
`cache`. Both accept `enabled: false` to skip fetching for conditional views. Passing a
manager to `useSheet` gives the component its own poller (started on mount, stopped on
unmount). To share **one** poller across many components, create the cache yourself and pass
it in — a never-started cache is started for you (and left running); one you stopped stays
stopped, and the hook never stops a cache it didn't create:

```js
const cache = createCache(db, { key: "id" });  // app level (or via context)
const { rows } = useSheet(cache);              // any number of components
```

`useQuery(manager, sql, opts)` polls reactive server-side gviz SQL. Remember that gviz
columns are referenced by letter (`SELECT A, D ...`), not by header name.

## Authenticated CRUD

Writes (and reads of private sheets) need Google auth. All credential objects implement the
same `{ getToken(), invalidate?() }` interface. gsab-js caches access tokens until 60 seconds
before expiry, coalesces concurrent refreshes, and retries an idempotent API request once
after a 401 with a refreshed token.

### Node local development: `loopbackAuth()`

In Node, `loopbackAuth()` reuses the same OAuth client the [Python `gsab` CLI](https://pypi.org/project/gsab/)
installed — sign in once in the browser; the token is cached after:

```js
import { connect } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";

const db = connect({ auth: await loopbackAuth() }).sheet(users);

const id = await db.createSheet("My App DB");    // creates the spreadsheet, returns its id
await db.insert({ id: 1, name: "Ada", plan: "pro" });
await db.bulkInsert([{ id: 2, name: "Linus" }]);
await db.upsert({ id: 1, plan: "team" });        // insert-or-update on the primary key
await db.update({ id: 2 }, { plan: "team" });
await db.delete({ id: 2 });
const url = await db.share("reader");            // public link (reader | commenter | writer)
```

`loopbackAuth()` lazily imports `@google-cloud/local-auth` and `google-auth-library`. They
are optional dependencies, so `--omit=optional` installs stay zero-dependency; if you then
call `loopbackAuth()` without them, the error tells you exactly what to install.

### Servers and Edge: `refreshTokenAuth()`

A serverless/Edge deployment has no browser to sign in with, so it uses a long-lived refresh
token. One command on your own machine, **one env var** on the host:

```sh
npx gsab-js env
# GSAB_CREDENTIALS=…        ← set this one value on Vercel / Netlify / CI (it's a secret)
```

Server code is one line different, and works in Node, Cloudflare Workers, Vercel Edge, Deno
Deploy, and Bun because it uses only Web `fetch`:

```js
import { connect, refreshTokenAuth } from "gsab-js";
// or: import { refreshTokenAuth } from "gsab-js/auth";

const db = connect({ spreadsheetId, auth: refreshTokenAuth() }).sheet(users);
```

Debugging a deploy? `npx gsab-js doctor` (in that environment) says what's configured and
does a real token refresh. Prefer separate variables? `npx gsab-js env --split` prints the
`GSAB_CLIENT_ID` / `GSAB_CLIENT_SECRET` / `GSAB_REFRESH_TOKEN` trio, which
`refreshTokenAuth()` also accepts.

**If it leaks:** the credential is scoped to `drive.file` — it can only touch sheets gsab
created, never the rest of your Drive — and you can revoke it any time at
myaccount.google.com → Security → Third-party access. Keep it in your host's secret store;
never commit it.

### Service accounts: `serviceAccountAuth()`

For a sheet owned by or shared with a Google Cloud service account, `serviceAccountAuth()`
signs RS256 JWTs with Web Crypto and exchanges them with Web `fetch` — no Node builtins and
no npm auth dependency:

```js
import { connect, serviceAccountAuth } from "gsab-js";

const auth = serviceAccountAuth({
  key: JSON.parse(process.env.GSAB_SERVICE_ACCOUNT_JSON!), // or pass the object/string
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

const db = connect({ spreadsheetId, auth }).sheet(users);
```

Share the spreadsheet with the service account's `client_email`. A service account cannot
open a user's private sheet merely because the key exists.

### Browser sign-in: `gisAuth()`

`gisAuth()` wraps a Google Identity Services token client with expiry-aware caching. Load
the GIS script and use your own Web OAuth client:

```js
import { connect, gisAuth } from "gsab-js/auth";

const auth = gisAuth({
  clientId: "<web oauth client id>",
  scope: "https://www.googleapis.com/auth/spreadsheets",
});

// Call getToken() from a click/user gesture the first time; GIS requires it.
button.onclick = async () => {
  await auth.getToken();
  const db = connect({ spreadsheetId, auth }).sheet(users);
  await db.update({ id: 1 }, { plan: "pro" });
};
```

You can also pass an initialized token client as `{ client }`. Browser OAuth needs the
correct authorized JavaScript origins in Google Cloud Console.

## Sheets API behavior and concurrency notes

- `update()` and the update branch of `upsert()` write only the **changed cells**, so two
  clients editing *different fields of the same row* don't clobber each other. A true
  same-cell edit is last-write-wins.
- Large `bulkInsert()` and `values:batchUpdate` writes are chunked (500 rows/ranges per
  request) to stay well below Sheets payload limits. A failure part-way through a bulk write
  can leave earlier chunks applied — Sheets has no transactions.
- `delete()` coalesces contiguous matching physical rows into merged `deleteDimension`
  ranges and applies ranges bottom-up.
- Physical row indices are not stable identity. Concurrent row inserts above existing rows,
  concurrent deletes, or a person inserting/deleting rows in the Sheets UI can shift row
  positions. `unique`/`primaryKey` checks are read-check-write, so concurrent inserts of the
  same new key can still race. Use a real primary key in your data and `upsert()` where
  appropriate.
- A1 tab ranges are quoted and apostrophes escaped (`'Team''s Sheet'!A1`), including tabs
  with spaces.

Errors subclass `GSABError` (`AuthError`, `ValidationError`, `DuplicateKeyError`,
`NotFoundError`, `PermissionDeniedError`, `QuotaExceededError`, `APIError`) and carry
plain-language remediation. The Sheets/Drive API retry layer retries transient status codes
and rate-limit 403s for idempotent requests only; non-idempotent POSTs are never retried
automatically.

## Teach your coding agent

A ready-made agent skill ships with the package (`skills/gsab-js/`) — quickstarts, deploy
recipes, auth choices, and the rules of thumb. Install it for Claude Code (or any
skills-aware agent):

```bash
npx degit ajmalaksar25/gsab-js/skills/gsab-js ~/.claude/skills/gsab-js
# or, from a project that already has gsab-js installed:
cp -r node_modules/gsab-js/skills/gsab-js ~/.claude/skills/
```

The docs are also agent-friendly directly: every page has a raw-Markdown twin
(`https://gsab.ajmalaksar.com/docs/javascript.md`) and the whole set is indexed at
[/llms.txt](https://gsab.ajmalaksar.com/llms.txt).

## Roadmap

- **Now:** public no-auth `read`/`query`/`watch`; authenticated CRUD; zero-dependency Edge
  auth (`refreshTokenAuth`, `serviceAccountAuth`); browser GIS auth; typed schemas; reactive
  cache; React `useSheet`/`useQuery`.
- **Next:** a hosted sign-in page for near-zero-setup browser auth and richer realtime
  transport where Google makes one available.

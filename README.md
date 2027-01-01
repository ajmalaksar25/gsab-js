# gsab-js — Google Sheets as a Backend (JavaScript / TypeScript)

A lightweight client that treats a Google Spreadsheet like a database: CRUD, server-side
queries, live polling, a reactive cache, and React hooks — in the browser, Node, and Edge
runtimes. Companion to the Python library ([`gsab` on PyPI](https://pypi.org/project/gsab/)).

- Docs: https://gsab.ajmalaksar.com
- Status: **early** (`0.6.0`) — the API is usable and tested, but still evolving.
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

Copy the link from the address bar or **Share**. A **Publish to web** link
(`…/d/e/…`) lacks the spreadsheet id and throws `ValidationError`.

Without a schema, `.sheet()` reads and writes the tab in the URL's `gid` (`…/edit#gid=123`), or the first tab when
there is none. A schema's name always wins over the `gid`.

Filter operators: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$contains`,
and `$regex`.

Fields in one filter are ANDed. For OR, give `$or` a list of filters; it can sit beside other
fields and can nest:

```js
// (plan is "pro" OR age is 30 or more) AND active
await db.read({ $or: [{ plan: "pro" }, { age: { $gte: 30 } }], active: true });
```

`$or` works wherever a filter object does (`read`, `findOne`, `count`, `update`, `delete`,
`watch`, caches and hooks), and is applied in your process, not by Google. `{ $or: [] }` matches
no rows. The `select()` builder has no OR: its `where()` calls are always ANDed.

With a schema, an unknown filter field throws `ValidationError` before any request, even
inside `$or`. `useSheet` reports a bad read filter in `error`. With a shared cache, set
`filters` on `createCache()`. Without a schema, filters can use any field name. With a validator,
read filters can too, because a validator can add fields.

`update()` and `delete()` need at least one condition, so a blank filter can't wipe the sheet. To
take every row on purpose, call `updateAll(updates)` or `deleteAll()`.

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

const ada = await db.insert({ id: 1, name: "Ada" }); // plan may be omitted because it has a default
ada.plan; // "free": insert() returns the stored row, shaped like a row from read()
await db.update({ id: 1 }, { plan: "pro" });
```

A `default` can be a function, called once for each inserted row that lacks the field:

```js
const fields = { id: { type: "string", primaryKey: true, default: () => crypto.randomUUID() } };
// Node 18 has no global `crypto`: import { randomUUID } from "node:crypto" and use that.
```

`insert()` builds the row it returns from the cells it wrote, with no extra request. With a
validator, it returns the parsed row; if the validator rejects the stored row, `insert()` still
resolves with the unparsed one, because the row is already written. `bulkInsert()` returns the
number of rows.

Plain object schemas and `new Schema(...)` remain supported; schemaless `.sheet()` still
returns `Record<string, unknown>` rows, writes to the tab it reads, and keeps numbers and
booleans as they are. For manual type plumbing, `InferRow<typeof users>`
and `InferInsert<typeof users>` are exported.

## Encrypted fields

Set `encrypted: true` on a field and pass a [Fernet key](https://cryptography.io/en/latest/fernet/)
to `.sheet()`. Python `gsab` can read and write the same cells with the same key.

```js
const contacts = defineSchema({
  name: "contacts",
  fields: {
    id: { type: "integer", primaryKey: true },
    email: { type: "string", encrypted: true, unique: true },
  },
});

const db = connect({ spreadsheetId, auth }).sheet(contacts, { encryptionKey });
await db.insert({ id: 1, email: "ada@example.com" });
const ada = await db.findOne({ email: "ada@example.com" });
```

For a new sheet, generate the key once with Python's `Fernet.generate_key().decode()`
or Node's `randomBytes(32).toString("base64url") + "="` from `node:crypto`. Keep it in a
secret store. In Node, omit `encryptionKey` to read `ENCRYPTION_KEY` from the environment.
A missing or malformed key throws `EncryptionError` before any request. A wrong key, a
damaged token or existing plaintext in an encrypted column throws `EncryptionError` on
read. Marking a column encrypted does not convert old cells.

**Keep the key on a server or in a tool only you run.** Anyone who can open a browser
page that receives the key can get it. People with sheet access still see column names,
row counts, empty cells, approximate lengths and [Fernet timestamps](https://cryptography.io/en/latest/fernet/).
Sharing a sheet or exporting CSV exposes all unencrypted fields and the encrypted tokens.

- Empty cells stay empty. All seven field types work, including JSON and dates.
- Reads, validators, unique checks, upserts, polling and caches use decrypted values.
  On encrypted sheets, validator errors omit the validator's message to protect row data.
- Use `read(filters, { sort })` to filter or sort encrypted fields. You can select them
  with `select().run()`, but `where()` and `orderBy()` reject them.
- Raw `query()` returns ciphertext. Never put private values in SQL sent to Google.
  `useQuery` decrypts result columns whose labels match encrypted fields before comparing rows.

## Standard Schema validation (Zod / Valibot / ArkType)

gsab-js implements the [Standard Schema v1](https://standardschema.dev) structural interface
with **no validation dependency**. Use a Zod, Valibot, ArkType, or compatible schema to
validate writes and parse/transform read rows; TypeScript reads are typed from the validator's
output:

```ts
import { z } from "zod"; // your dependency — not bundled by gsab-js

const userValidator = z.object({
  id: z.number(),
  name: z.string().min(1),
  plan: z.string().default("free"),
  age: z.number().nullish(),
  active: z.boolean().nullish(),
  meta: z.unknown().nullish(),
});

const db = connect(SHEET_URL).sheet(users, { validator: userValidator });
// `{ validate: userValidator }` is an alias, and withValidator(db, userValidator) attaches one later.

await db.insert({ id: 1, name: "Ada" }); // built-in schema validation, then Standard Schema validation
const rows = await db.read();            // parsed/typed as the validator's output
```

Validation issues become `ValidationError` with their paths included. Inserts validate the
record after gsab defaults are applied; updates validate the merged row and write the
validator's transformed values. Sync and async `~standard.validate()` implementations are
both supported.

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
                         // rejects if that read fails, but polling goes on until stop()
cache.all();             // typed current rows; cache.get(1); cache.size; cache.running
await cache.refresh();   // read again now, e.g. right after a write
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
`cache` and the writes `insert`, `update`, `upsert` and `delete`. Both accept `enabled: false` to skip fetching for conditional views. Passing a
manager to `useSheet` gives the component its own poller (started on mount, stopped on
unmount). To share **one** poller across many components, create the cache yourself and pass
it in — a never-started cache is started for you (and left running); one you stopped stays
stopped, and the hook never stops a cache it didn't create:

```js
const cache = createCache(db, { key: "id" });  // app level (or via context)
const { rows } = useSheet(cache);              // any number of components
```

Write through the hook and the screen follows:

```tsx
function AddUser() {
  const { rows, insert } = useSheet(db);
  const add = () => insert({ id: Date.now(), name: "Ada" }).catch(alert);
  return <button onClick={add}>Add ({rows.length})</button>;
}
```

These take the same arguments and return the same results as the manager's methods. After a
write succeeds, every mounted `useSheet` and `useQuery` on the same manager object (`db` here,
including caches made from it) reads again. A failed write rejects to your code and changes no
rows. A write still finishes if its component unmounts. Writes made directly on `db`, bulk
writes included, and a second `.sheet()` object for the same tab appear at the next poll, or
when you call `refresh()`.

`useQuery(manager, sql, opts)` polls reactive server-side gviz SQL, waiting `interval` after
each answer. Remember that gviz
columns are referenced by letter (`SELECT A, D ...`), not by header name.

## Authenticated CRUD

Writes (and reads of private sheets) need Google auth. All credential objects implement the
same `{ getToken(), invalidate?() }` interface. gsab-js caches access tokens until 60 seconds
before expiry, coalesces concurrent refreshes, and retries an idempotent API request once
after a 401 with a refreshed token.

### Node local development: `loopbackAuth()`

In Node, `loopbackAuth()` signs in once in the browser and caches the token. It needs a Google OAuth client of
type Desktop app: pass its JSON file as `{ clientSecretPath }`, or upgrade the
[Python `gsab` CLI](https://pypi.org/project/gsab/) and run `gsab auth login` once to use the same client as Python:

```js
import { connect } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";

const db = connect({ auth: await loopbackAuth() }).sheet(users);

const id = await db.createSheet("My App DB");    // creates the spreadsheet, returns its id
await db.insert({ id: 1, name: "Ada", plan: "pro" });
await db.bulkInsert([{ id: 2, name: "Linus" }]);
await db.upsert({ id: 1, plan: "team" });        // insert-or-update on the primary key
await db.bulkUpsert([{ id: 2, name: "Linus" }, { id: 3, name: "Grace" }]);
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

## Ergonomic reads, lookup helpers, and safe queries

`read()` remains backwards-compatible and now supports pagination, sorting, and projection:

```js
const page = await db.read(
  { active: true },
  {
    limit: 20,                    // limit: 0 returns [] without a network call
    offset: 40,
    sort: ["plan", "-age"],       // "-" means descending; nulls sort last
    fields: ["id", "name"],       // or fields: "id"
  },
);

const byId = await db.get(1);
const byEmail = await db.get("ada@example.com", { key: "email" });
const firstPro = await db.findOne({ plan: "pro" });
const total = await db.count({ active: true });
const col = db.column("email");   // "G" for the seventh schema field (AA, AB, … after Z), in schema order
```

Use `columns()` to find the letters for `query()`. It reads the live header row on public
and signed-in sheets, even without a schema. It skips blank headers and keeps the actual
letters, including gaps.

```js
const tab = connect(SHEET_URL).sheet();
await tab.columns(); // [{ name: "id", letter: "A" }, { name: "plan", letter: "C" }]
await tab.query("SELECT A, C");
```

For server-side filtering/sorting, `select()` builds injection-safe gviz SQL. Field names are
translated to column letters and values are emitted as quoted typed literals — never string-
interpolated raw:

```js
const rows = await db
  .select("id", "name")
  .where("age", ">=", 30)
  .where("name", "contains", "ada")
  .where("id", "in", [1, 2, 3])   // expanded to safe ORed equality; gviz has no IN operator
  .orderBy("age", true)
  .limit(10)
  .offset(0)
  .run();

console.log(db.select("id").where("plan", "=", "pro").toSql());
// SELECT A WHERE C = 'pro' with the example schema (fields translate to column letters)
```

Operators: `=`, `!=`, `<`, `<=`, `>`, `>=`, `contains`, `starts_with`, `ends_with`, `in`,
`is_null`, and `is_not_null`. Strings, finite numbers, booleans, `null`, dates, and datetimes
are supported; unsupported or non-finite values throw `ValidationError` instead of reaching
the query string, and so does text containing both `'` and `"`, which gviz cannot quote.

`run()` first looks up the tab's live header, so it also works when columns were moved or
added; `toSql()` and `column()` use schema order. Dates compare as the ISO text gsab stores
(`"2026-01-31"`). For a column of native Sheets dates, use `db.query()` with a gviz
`date '2026-01-31'` literal.

## Bulk upsert and spreadsheet lifecycle

`bulkUpsert()` reads the tab once, then performs chunked appends and chunked targeted
per-cell `values:batchUpdate` writes. The last record for a key wins inside the batch,
unique constraints are checked before any write (including conflicts inside the batch), and
the result is a row count summary:

```js
const result = await db.bulkUpsert([
  { id: 1, plan: "team" },              // updates the existing id=1 row
  { id: 4, name: "New", plan: "free" }, // inserts when id=4 is absent
]);
// { inserted: 1, updated: 1 }
```

Multi-tab and lifecycle helpers operate on the bound spreadsheet:

```js
await db.addTab();          // add this schema's tab and write its header row
await db.ensureTab();       // add the tab if missing, and its header row if row 1 is empty
await db.renameSheet("Production DB"); // rename the spreadsheet title (not the tab)
await db.deleteSheet({ confirm: true }); // DELETE THE WHOLE SPREADSHEET, then unbind
```

`deleteSheet()` uses Drive `DELETE /files/{id}?supportsAllDrives=true`. When Drive deletion
is unavailable because of scope/permission/configuration, it falls back to clearing this
tab's data rows (matching the Python library). It never deletes just one tab — pass it only
when the spreadsheet is disposable.

## AccessPolicy guardrails and Python-compatible profiles

`AccessPolicy` adds client-side guardrails (Google permissions remain the real security
boundary). Attach one connection-wide or override it for a single sheet:

```js
import { AccessPolicy, connect } from "gsab-js";

const policy = new AccessPolicy({
  readOnly: false,
  allowedSheets: [spreadsheetId],   // null/undefined means unrestricted
  allowShare: true,
  defaultShareRole: "reader",       // viewer/editor aliases canonicalize to reader/writer
  maxShareRole: "commenter",
  confirmDestructive: true,
  onActivity: (event) => console.log(event), // hook errors never break operations
});

const conn = connect({ spreadsheetId, auth, policy });
const db = conn.sheet(users);                 // inherits it
const strict = conn.sheet(users, { policy: new AccessPolicy({ readOnly: true }) });
```

A read-only policy blocks every mutation (`createSheet`, tab lifecycle, inserts, updates,
upserts, deletes, charts, share/unshare, rename, delete). `allowedSheets` is checked before network
calls (spreadsheets created by that manager are exempt). `confirmDestructive` requires
`db.delete(filters, { confirm: true })` and `db.deleteSheet({ confirm: true })`. Violations
throw `PolicyError`.

`policy.toJSON()` uses the exact snake_case profile format shared with Python `gsab`, so one
file can configure the Python library, MCP/TUI surfaces, and gsab-js:

```json
{
  "read_only": false,
  "allowed_sheets": ["SPREADSHEET_ID"],
  "allow_share": true,
  "default_share_role": "reader",
  "max_share_role": "commenter",
  "confirm_destructive": true
}
```

Load one with `AccessPolicy.fromJSON(textOrObject)` in any runtime. In Node, the
`gsab-js/node` entry also has filesystem helpers:

```js
import { loadAccessPolicy, saveAccessPolicy } from "gsab-js/node";

const policy = loadAccessPolicy("./gsab-policy.json");
saveAccessPolicy(policy, "./gsab-policy.json"); // onActivity is deliberately not serialized
```

## Check for edits before saving

Pass the values you last saw as `expect` to `update()` or `delete()`. For example, upgrade
a user only if their plan is still free, or delete a user only if they are still inactive.

```js
await db.update({ id: 1 }, { plan: "pro" }, { expect: { plan: "free" } });
await db.delete({ id: 2 }, { expect: { active: false }, confirm: true });
```

Every matching row must have all the expected values. If any differ, the call writes
nothing and throws `ConflictError`. The `error.conflicts` array holds the current rows that
differ, in sheet order. Re-read before retrying. If no rows match the filter, the call
returns `0`. The same options work through `useSheet`.

Values compare by column type, as in filters. Use `null` for an empty cell. An empty
`expect` or an unknown field throws `ValidationError`. Without a schema, the header
names determine which fields you can check.

The check uses the write's existing read. **Sheets has no conditional write.** An edit
between the check and the write can still be missed.

## Sheets API behavior and concurrency notes

- Writes go to the column whose live header matches the field, so columns can be reordered or
  added by hand. A schema field with no column yet gets one to the right of the existing data,
  and an empty tab gets the schema's header row first.
- `update()` and the update branch of `upsert()` write only the **changed cells**, so two
  clients editing *different fields of the same row* don't clobber each other. Without
  `expect`, the last write to a cell wins.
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

Errors subclass `GSABError` (`AuthError`, `EncryptionError`, `ValidationError`, `DuplicateKeyError`, `ConflictError`,
`NotFoundError`, `PermissionDeniedError`, `QuotaExceededError`, `APIError`, `PolicyError`) and carry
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
  auth (`refreshTokenAuth`, `serviceAccountAuth`); browser GIS auth; typed schemas; Standard
  Schema validation; AccessPolicy profiles; bulk upsert; multi-tab lifecycle helpers;
  ergonomic reads/query builder; reactive cache; React `useSheet`/`useQuery`.
- **Next:** a hosted sign-in page for near-zero-setup browser auth and richer realtime
  transport where Google makes one available.

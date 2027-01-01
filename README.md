<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ajmalaksar25/gsab-js/master/assets/banner-dark.svg">
  <img src="https://raw.githubusercontent.com/ajmalaksar25/gsab-js/master/assets/banner-light.svg" alt="A database your whole team can edit." width="100%">
</picture>

# gsab-js

Use Google Sheets as a typed database from JavaScript and TypeScript. Your code reads and writes rows, your team edits the same sheet, and nobody has to build an admin page.

[Website](https://gsab.ajmalaksar.com) | [Docs](https://gsab.ajmalaksar.com/docs/javascript) | [Live demo](https://gsab.ajmalaksar.com/demo) | [Python (gsab)](https://pypi.org/project/gsab/)

[![npm](https://img.shields.io/npm/v/gsab-js.svg)](https://www.npmjs.com/package/gsab-js) [![Tests](https://github.com/ajmalaksar25/gsab-js/actions/workflows/ci.yml/badge.svg)](https://github.com/ajmalaksar25/gsab-js/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-1b7a4b.svg)](https://github.com/ajmalaksar25/gsab-js/blob/master/LICENSE)

## Install

Requires Node 18 or newer for Node auth helpers. The core entry point and `gsab-js/auth` have zero runtime dependencies and run in browsers, Node, and Edge runtimes.

```bash
npm install gsab-js
```

## Read a public sheet

Reading a public ("anyone with the link") sheet needs no sign-in or API key. Save this as `read.mjs` and run `node read.mjs`:

```js
import { connect } from "gsab-js";
const db = connect("https://docs.google.com/spreadsheets/d/1BMBNi1bfavrJEeYt_86yuxE-ImBC5-UXyCG-8OqF65g/edit").sheet();
console.log(await db.read());
```

## Sign in

Writing or reading private sheets uses Google OAuth. By default, Node sign-in requests the `drive.file` scope, which reaches only sheets GSAB made and sheets you choose.

| Where your code runs | How it signs in |
| --- | --- |
| Your computer (Node) | `loopbackAuth()` from `gsab-js/node` opens a browser once and caches a token ([Writes](https://gsab.ajmalaksar.com/docs/javascript#writes-node)) |
| A server or CI | Set up the OAuth client below, run `npx gsab-js env` on your computer, and set the printed `GSAB_CREDENTIALS` on the server for `refreshTokenAuth()`. Or use `serviceAccountAuth()` with a sheet shared with that account ([Servers](https://gsab.ajmalaksar.com/docs/servers)) |
| Edge runtimes | Zero-dependency `refreshTokenAuth()` or `serviceAccountAuth()` from `gsab-js/auth` ([Edge runtimes](https://gsab.ajmalaksar.com/docs/javascript#edge-runtimes--browser-sign-in)) |
| The browser | `gisAuth()` from `gsab-js/auth` with your own Google Web OAuth client ID ([Browser sign-in](https://gsab.ajmalaksar.com/docs/javascript#edge-runtimes--browser-sign-in)) |

## Create and write a sheet

Before running the Node example below, `loopbackAuth()` needs a Google Desktop OAuth client. Pick one:

- Run `pip install gsab` and `gsab auth login` once; `gsab-js` then reuses that client.
- Or create a Desktop OAuth client in Google Cloud and pass `loopbackAuth({ clientSecretPath: "./client_secret.json" })`.

Save this as `tasks.mjs` and run `node tasks.mjs`:

```js
import { connect, defineSchema } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";

const tasks = defineSchema({
  name: "tasks",
  fields: {
    id: { type: "integer", primaryKey: true },
    title: { type: "string", required: true },
    owner: { type: "string", required: true },
    status: { type: "string", default: "open" },
  },
});

const db = connect({ auth: await loopbackAuth() }).sheet(tasks);
const sheetId = await db.createSheet("Team Tasks");
await db.insert({ id: 1, title: "Export invoices", owner: "Ada" });
await db.insert({ id: 2, title: "Review vendor list", owner: "Sam", status: "review" });
console.log(await db.read({ status: "open" }));
await db.update({ id: 1 }, { status: "done" });
console.log(`https://docs.google.com/spreadsheets/d/${sheetId}/edit`);
```

Open the printed link to see the rows. Use the Share button in Google Sheets to let teammates edit them.

| id | title | owner | status |
| --- | --- | --- | --- |
| 1 | Export invoices | Ada | done |
| 2 | Review vendor list | Sam | review |

## Use a sheet you already have

For a public sheet, pass its link to `connect(link).sheet()`. For a private sheet under `drive.file`, pick it once with `gsab open "<link>"` from the Python CLI (`0.14.0` or newer) using the same account and client, or pass `{ scopes: FULL_SCOPES }` (from `gsab-js/node`) to `loopbackAuth()`.

```js
import { connect } from "gsab-js";
import { loopbackAuth } from "gsab-js/node";

const db = connect({
  spreadsheetId: "https://docs.google.com/spreadsheets/d/...",
  auth: await loopbackAuth(),
}).sheet();
const rows = await db.read();
```

Without a schema, a link with `#gid=...` opens that tab; with a schema, `schema.name` picks the tab ([Connecting](https://gsab.ajmalaksar.com/docs/connecting)).

## What you can do

- **[Schemas](https://gsab.ajmalaksar.com/docs/schemas)**: Infer TypeScript row types with `defineSchema()` and plug in Zod, Valibot, or ArkType validators.
- **[CRUD](https://gsab.ajmalaksar.com/docs/crud)**: Insert, read, update, delete, and `bulkUpsert()` rows, with `expect` checks for conflicting edits.
- **[Querying](https://gsab.ajmalaksar.com/docs/querying)**: Filter rows locally, build safe queries with `select()`, or run server-side `query()`.
- **[Realtime](https://gsab.ajmalaksar.com/docs/realtime)**: Poll for live changes with `watch()` or share one poller via `createCache()` (Experimental).
- **[React hooks](https://gsab.ajmalaksar.com/docs/javascript#react)**: Bind live sheet rows and queries to components with `useSheet` and `useQuery` (Experimental).
- **[Encryption](https://gsab.ajmalaksar.com/docs/encryption)**: Encrypt sensitive fields with Fernet before writing, using keys compatible with Python `gsab`.
- **[Charts](https://gsab.ajmalaksar.com/docs/charts)**: Embed native Google charts directly into a tab with `chart()`.
- **[Access control](https://gsab.ajmalaksar.com/docs/access-control)**: Guard reads, writes, and sharing with `AccessPolicy` using Python-compatible JSON profiles.

## AI agents

Run `gsab mcp` from the Python package (`pip install "gsab[mcp]"`) to let Claude Code, Codex, Cursor, or another MCP client read and write your sheets ([MCP server](https://gsab.ajmalaksar.com/docs/mcp)). For coding agents, install the bundled `gsab-js` skill below or point them at [llms.txt](https://gsab.ajmalaksar.com/llms.txt):

```bash
npx degit ajmalaksar25/gsab-js/skills/gsab-js ~/.claude/skills/gsab-js
```

## When not to use it

- Large data: Google Sheets holds up to 20 million cells or 100 MB per spreadsheet. `read()` pulls the whole tab into your process before filtering.
- Two people changing the same rows: Adding rows at the same time is safe because each insert adds its own rows. Updates and deletes use row positions read earlier, so concurrent deletes or inserts above a row can shift them.
- Transactions: Google Sheets has no transactions, row locking, or atomic conditional writes. Primary key and unique checks are read-check-write, so concurrent inserts of the same new key can race.
- High request rates: Google's default quota is 60 reads and 60 writes a minute per user, and 300 of each for a whole Google Cloud project.
- Server-side joins: `query()` runs against one tab and cannot join tables. Join related tabs in your application code instead.

If you need any of these, use SQLite for a single-server tool or PostgreSQL (such as Supabase or Neon) for multi-writer apps.

## Releases and license

[Changelog](https://github.com/ajmalaksar25/gsab-js/blob/master/CHANGELOG.md) | [Roadmap](https://github.com/ajmalaksar25/gsab/blob/master/ROADMAP.md) | [MIT License](https://github.com/ajmalaksar25/gsab-js/blob/master/LICENSE). gsab-js is an independent project, not affiliated with Google LLC.

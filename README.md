<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/ajmalaksar25/gsab-js/master/assets/banner-dark.svg">
  <img src="https://raw.githubusercontent.com/ajmalaksar25/gsab-js/master/assets/banner-light.svg" alt="A database your whole team can edit." width="100%">
</picture>

# gsab-js

Use Google Sheets as a typed database from JavaScript and TypeScript. Your code reads and writes rows, your team edits the same sheet, and nobody has to build an admin page.

[Website](https://gsab.ajmalaksar.com) | [Docs](https://gsab.ajmalaksar.com/docs/javascript) | [Live demo](https://gsab.ajmalaksar.com/demo) | [Python (gsab)](https://pypi.org/project/gsab/)

[![npm](https://img.shields.io/npm/v/gsab-js.svg)](https://www.npmjs.com/package/gsab-js) [![Tests](https://github.com/ajmalaksar25/gsab-js/actions/workflows/ci.yml/badge.svg)](https://github.com/ajmalaksar25/gsab-js/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-1b7a4b.svg)](https://github.com/ajmalaksar25/gsab-js/blob/master/LICENSE)

## Install

```bash
npm install gsab-js
```

Runs in browsers, Edge runtimes and Node 18 or newer. The core has no dependencies.

## Read a public sheet

No sign-in or API key. Save this as `read.mjs` and run `node read.mjs`:

```js
import { connect } from "gsab-js";
const db = connect("https://docs.google.com/spreadsheets/d/1BMBNi1bfavrJEeYt_86yuxE-ImBC5-UXyCG-8OqF65g/edit").sheet();
console.log(await db.read());
```

## Create and write a sheet

Writing needs a Google sign-in. Run `pip install gsab` and `gsab auth login` once to set up a Google client, or [bring your own](https://gsab.ajmalaksar.com/docs/javascript#writes-node). Then save this as `tasks.mjs` and run `node tasks.mjs`, which opens the browser to sign in the first time:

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

## Next steps

- [Open a sheet you already have](https://gsab.ajmalaksar.com/docs/connecting#use-an-existing-spreadsheet)
- [Run on a server or in CI](https://gsab.ajmalaksar.com/docs/javascript#deploying-vercel--serverless--ci)
- [Sign people in from the browser](https://gsab.ajmalaksar.com/docs/javascript#edge-runtimes--browser-sign-in)
- [Show live rows in React](https://gsab.ajmalaksar.com/docs/javascript#react)
- [Filter, sort and count](https://gsab.ajmalaksar.com/docs/querying)
- [Catch two people editing the same row](https://gsab.ajmalaksar.com/docs/crud#catch-conflicting-edits)
- [Hide sensitive columns](https://gsab.ajmalaksar.com/docs/encryption)

[All the docs](https://gsab.ajmalaksar.com/docs/javascript) also cover charts, validation with Zod, caching and access control.

## For AI agents

- **Writing code with gsab-js:** run `npx degit ajmalaksar25/gsab-js/skills/gsab-js ~/.claude/skills/gsab-js`, or read [llms.txt](https://gsab.ajmalaksar.com/llms.txt). Every docs page is also Markdown, such as [javascript.md](https://gsab.ajmalaksar.com/docs/javascript.md).
- **Working in your sheets:** use the [MCP server](https://gsab.ajmalaksar.com/docs/mcp) in the Python package.

## When not to use it

Choose SQLite or PostgreSQL if you need transactions, more than about one request a second, or many programs changing the same rows. [See the limits](https://gsab.ajmalaksar.com/docs/introduction#when-not-to-use-it).

---

[Changelog](https://github.com/ajmalaksar25/gsab-js/blob/master/CHANGELOG.md) | [Roadmap](https://github.com/ajmalaksar25/gsab/blob/master/ROADMAP.md) | [MIT License](https://github.com/ajmalaksar25/gsab-js/blob/master/LICENSE). gsab-js is an independent project, not affiliated with Google LLC.

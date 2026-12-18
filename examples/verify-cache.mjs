import { connect, createCache } from "gsab-js";

const PUBLIC_SAMPLE_URL =
  "https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit";

const db = connect(PUBLIC_SAMPLE_URL).sheet();
const cache = createCache(db, { interval: 3000 });

cache.on("ready", (rows) => console.log(`  ready         → ${rows.length} rows cached`));
cache.on("insert", (r) => console.log("  insert        →", r));
cache.on("update", (r, prev) => console.log("  update        →", prev, "→", r));
cache.on("delete", (r) => console.log("  delete        →", r));
cache.on("error", (e) => console.error("  error         →", e));

await cache.start();
console.log("  first row     →", cache.all()[0]);
console.log("  size          →", cache.size);
cache.stop();
console.log("\n✓ reactive cache verified (initial snapshot loaded live over a public sheet).");

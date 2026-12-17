import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = (name: string) => join(root, "dist", name);
const readDist = (name: string) => readFileSync(dist(name), "utf-8");

test('"use client" is the first statement of dist/react.js and dist/react.cjs', () => {
  for (const file of ["react.js", "react.cjs"]) {
    assert.match(readDist(file).trimStart(), /^["']use client["'];/, `${file} must start with use client`);
  }
});

test("the CLI builds ESM-only without unused cjs or declaration artifacts", () => {
  assert.equal(existsSync(dist("cli.js")), true);
  for (const file of ["cli.cjs", "cli.d.ts", "cli.d.cts"]) {
    assert.equal(existsSync(dist(file)), false, `${file} should not be emitted`);
  }
});

test("dist/index.js and dist/auth.js are zero-dependency Edge-safe bundles", () => {
  const seen = new Set<string>();
  const queue = ["index.js", "auth.js"];
  const importPattern = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.\/[^"']+)["']|import\(\s*["'](\.\/[^"']+)["']\s*\)/g;
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readDist(file);
    assert.equal(/["']node:[^"']*["']/.test(text), false, `${file} imports a Node builtin`);
    assert.equal(text.includes("@google-cloud/local-auth"), false, `${file} references optional Node auth`);
    assert.equal(text.includes("google-auth-library"), false, `${file} references optional Node auth`);
    for (const match of text.matchAll(importPattern)) {
      const spec = match[1] ?? match[2];
      if (spec) queue.push(spec.replace(/^\.\//, ""));
    }
  }
  assert.ok(seen.has("index.js"));
  assert.ok(seen.has("auth.js"));
});

test("package exports include gsab-js/auth and Google auth libraries are optional", async () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
  assert.ok(pkg.exports["./auth"], "./auth subpath export missing");
  assert.equal(pkg.optionalDependencies["@google-cloud/local-auth"], "^3.0.1");
  assert.equal(pkg.optionalDependencies["google-auth-library"], "^10.9.0");
  assert.equal(pkg.dependencies?.["@google-cloud/local-auth"], undefined);
  assert.equal(pkg.dependencies?.["google-auth-library"], undefined);

  const rootBundle = await import("../dist/index.js");
  const authBundle = await import("../dist/auth.js");
  const nodeBundle = await import("../dist/node.js");
  for (const mod of [rootBundle, authBundle, nodeBundle]) {
    assert.equal(typeof mod.refreshTokenAuth, "function");
    assert.equal(typeof mod.serviceAccountAuth, "function");
    assert.equal(typeof mod.gisAuth, "function");
  }
  assert.equal(typeof rootBundle.defineSchema, "function");
  assert.equal(typeof nodeBundle.loopbackAuth, "function");

  // CJS consumers keep working too (backwards compatibility for require("gsab-js")).
  const require = createRequire(import.meta.url);
  for (const subpath of ["index.cjs", "auth.cjs", "node.cjs", "react.cjs"]) {
    const mod = require(join(root, "dist", subpath));
    if (subpath !== "react.cjs") assert.equal(typeof mod.refreshTokenAuth, "function");
    if (subpath === "index.cjs") assert.equal(typeof mod.defineSchema, "function");
    if (subpath === "react.cjs") {
      assert.equal(typeof mod.useSheet, "function");
      assert.equal(typeof mod.useQuery, "function");
    }
  }
});

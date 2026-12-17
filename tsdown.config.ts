import { defineConfig } from "tsdown";

const shared = {
  dts: true,
  platform: "neutral" as const, // isomorphic: no Node-only globals baked in
  external: [/^node:/, "@google-cloud/local-auth", "google-auth-library"], // Node builtins and lazy optional auth deps
};

export default defineConfig([
  {
    ...shared,
    entry: ["src/index.ts", "src/auth.ts", "src/node.ts", "src/react.ts"],
    format: ["esm", "cjs"],
    clean: true,
  },
  {
    ...shared,
    entry: ["src/cli.ts"],
    format: ["esm"], // the bin is ESM-only; don't emit unused cli.cjs/.d.ts/.d.cts
    dts: false,
    clean: false,
    platform: "node",
  },
]);

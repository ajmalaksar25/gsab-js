import { defineConfig } from "tsdown";

const shared = {
  dts: true,
  clean: false,
  platform: "neutral" as const,
  external: [/^node:/, "@google-cloud/local-auth", "google-auth-library"],
};

export default defineConfig([
  {
    ...shared,
    entry: ["src/index.ts", "src/auth.ts", "src/node.ts", "src/react.ts"],
    format: ["esm", "cjs"],
  },
  {
    ...shared,
    entry: ["src/cli.ts"],
    format: ["esm"],
    dts: false,
    platform: "node",
  },
]);

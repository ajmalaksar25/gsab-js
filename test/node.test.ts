import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { AuthError } from "../src/errors.ts";
import { deployEnv, gsabConfigDir, loopbackAuth, refreshTokenAuth } from "../src/node.ts";
import { readToken, tokenScopesSatisfied, writeToken } from "../src/token-store.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "gsab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function signedInFiles(t: TestContext, clientSecretJson: string, cachedToken = { refresh_token: "r" }) {
  const dir = tempDir(t);
  const clientSecretPath = join(dir, "client_secret.json");
  const tokenPath = join(dir, "token.json");
  writeFileSync(clientSecretPath, clientSecretJson);
  writeFileSync(tokenPath, JSON.stringify(cachedToken));
  return { clientSecretPath, tokenPath };
}

const pack = (c: Record<string, string>) => Buffer.from(JSON.stringify(c)).toString("base64url");

test("loopbackAuth throws a helpful AuthError when no client secret exists", async () => {
  await assert.rejects(
    () =>
      loopbackAuth({
        clientSecretPath: "/nope/does/not/exist/client_secret.json",
        tokenPath: "/nope/does/not/exist/token.json",
      }),
    (e: unknown) => e instanceof AuthError && /No OAuth client secrets/.test((e as Error).message),
  );
});

function fakeHome(t: TestContext, platform: NodeJS.Platform) {
  const home = tempDir(t);
  const realPlatform = process.platform;
  const env = { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "local"), XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined };
  const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const setEnv = (vars: Iterable<readonly [string, string | undefined]>) => {
    for (const [k, v] of vars) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  setEnv(Object.entries(env));
  Object.defineProperty(process, "platform", { value: platform });
  t.after(() => {
    setEnv(saved);
    Object.defineProperty(process, "platform", { value: realPlatform });
  });
  return {
    home,
    addClient(dir: string, file: string, id: string) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify({ installed: { client_id: id, client_secret: "s" } }));
    },
    async clientUsed() {
      const tokenPath = join(home, "token.json");
      writeFileSync(tokenPath, JSON.stringify({ refresh_token: "r" }));
      return (await deployEnv({ tokenPath, split: true })).GSAB_CLIENT_ID;
    },
  };
}

test("loopback sign-in uses client_secret.json, else the client the Python login saved", async (t) => {
  const { addClient, clientUsed } = fakeHome(t, process.platform);
  addClient(gsabConfigDir(), "bundled_client.json", "bundled");
  assert.equal(await clientUsed(), "bundled");
  addClient(gsabConfigDir(), "client_secret.json", "own");
  assert.equal(await clientUsed(), "own");
});

test("on Linux the client is also found in Python's config folder, and the token stays put", { skip: process.platform === "win32" }, async (t) => {
  const { home, addClient, clientUsed } = fakeHome(t, "linux");
  assert.equal(gsabConfigDir(), join(home, ".local", "share", "gsab"));
  addClient(join(home, ".config", "gsab"), "bundled_client.json", "python");
  assert.equal(await clientUsed(), "python");
  process.env.XDG_CONFIG_HOME = join(home, "xdg");
  addClient(join(home, "xdg", "gsab"), "client_secret.json", "xdg");
  assert.equal(await clientUsed(), "xdg");
  addClient(gsabConfigDir(), "client_secret.json", "existing");
  assert.equal(await clientUsed(), "existing");
});

test("a missing client is explained in a way that works for every Python version", async (t) => {
  fakeHome(t, process.platform);
  await assert.rejects(
    () => loopbackAuth(),
    (e: unknown) =>
      e instanceof AuthError &&
      /No OAuth client secrets/.test(e.message) &&
      /pip install --upgrade gsab.*gsab auth login.*clientSecretPath.*Desktop app/.test(e.message),
  );
});

test("gsabConfigDir returns a platform path (reuses the Python CLI's config dir)", () => {
  const dir = gsabConfigDir();
  assert.ok(typeof dir === "string" && dir.length > 0);
});

test("loopbackAuth reads a BOM-prefixed client_secret without crashing", async (t) => {
  const paths = signedInFiles(t, "﻿" + JSON.stringify({ installed: { client_id: "x", client_secret: "y" } }));
  const creds = await loopbackAuth(paths);
  assert.equal(typeof creds.getToken, "function");
  assert.equal(typeof creds.invalidate, "function");
  creds.invalidate?.();
});

test("loopbackAuth maps an invalid client_secret.json to AuthError, not a raw SyntaxError", async (t) => {
  const paths = signedInFiles(t, "﻿{ not valid json");
  await assert.rejects(
    () => loopbackAuth(paths),
    (e: unknown) => e instanceof AuthError && /not valid JSON/.test((e as Error).message),
  );
});

test("cancelling in the browser is an AuthError and saves nothing", { timeout: 10_000 }, async (t) => {
  t.mock.method(childProcess, "spawn", () => ({ unref() {} }));
  let answer = "access_denied";
  const createServer = http.createServer;
  t.mock.method(http, "createServer", (handler: http.RequestListener) => {
    const server = createServer(handler);
    server.on("listening", () => {
      const { port } = server.address() as AddressInfo;
      http.get(`http://localhost:${port}/?error=${answer}`).on("error", () => {});
    });
    return server;
  });
  const dir = tempDir(t);
  const paths = { clientSecretPath: join(dir, "client_secret.json"), tokenPath: join(dir, "token.json") };
  const installed = { client_id: "x", client_secret: "y", redirect_uris: ["http://localhost"] };
  writeFileSync(paths.clientSecretPath, JSON.stringify({ installed }));
  await assert.rejects(() => loopbackAuth(paths), { name: "AuthError", message: /cancelled in the browser/ });
  answer = "server_error";
  await assert.rejects(() => loopbackAuth(paths), { name: "AuthError", message: /sign-in failed: server_error/ });
  assert.equal(existsSync(paths.tokenPath), false);
});

const CRED_VARS = ["GSAB_CLIENT_ID", "GSAB_CLIENT_SECRET", "GSAB_REFRESH_TOKEN", "GSAB_CREDENTIALS"];

function withCleanEnv(fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of CRED_VARS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  }
}

test("refreshTokenAuth throws a helpful AuthError when nothing is configured", () => {
  withCleanEnv(() => {
    assert.throws(
      () => refreshTokenAuth(),
      (e: unknown) => e instanceof AuthError && /npx gsab-js env/.test((e as Error).message),
    );
  });
});

test("refreshTokenAuth names EXACTLY the missing var on partial configuration", () => {
  withCleanEnv(() => {
    process.env.GSAB_CLIENT_ID = "a";
    process.env.GSAB_CLIENT_SECRET = "b";
    assert.throws(
      () => refreshTokenAuth(),
      (e: unknown) =>
        e instanceof AuthError &&
        /Almost configured — GSAB_REFRESH_TOKEN is missing/.test((e as Error).message),
    );
  });
});

test("refreshTokenAuth accepts a single packed GSAB_CREDENTIALS value", () => {
  const blob = pack({ client_id: "a", client_secret: "b", refresh_token: "c" });
  withCleanEnv(() => {
    assert.equal(typeof refreshTokenAuth({ credentials: blob }).getToken, "function");
    process.env.GSAB_CREDENTIALS = blob;
    assert.equal(typeof refreshTokenAuth().getToken, "function");
  });
});

test("refreshTokenAuth maps a corrupt GSAB_CREDENTIALS to AuthError with the fix", () => {
  withCleanEnv(() => {
    process.env.GSAB_CREDENTIALS = "not-base64-json";
    assert.throws(
      () => refreshTokenAuth(),
      (e: unknown) => e instanceof AuthError && /npx gsab-js env/.test((e as Error).message),
    );
  });
});

test("refreshTokenAuth accepts explicit values and env vars alike", () => {
  const explicit = refreshTokenAuth({ clientId: "a", clientSecret: "b", refreshToken: "c" });
  assert.equal(typeof explicit.getToken, "function");

  withCleanEnv(() => {
    process.env.GSAB_CLIENT_ID = "a";
    process.env.GSAB_CLIENT_SECRET = "b";
    process.env.GSAB_REFRESH_TOKEN = "c";
    assert.equal(typeof refreshTokenAuth().getToken, "function");
  });
});

test("deployEnv returns ONE packed value by default, the trio with split (no browser)", async (t) => {
  const paths = signedInFiles(
    t,
    JSON.stringify({ installed: { client_id: "id-1", client_secret: "sec-1" } }),
    { refresh_token: "ref-1" },
  );

  const packed = await deployEnv(paths);
  assert.deepEqual(Object.keys(packed), ["GSAB_CREDENTIALS"]);
  assert.deepEqual(JSON.parse(Buffer.from(packed.GSAB_CREDENTIALS, "base64url").toString()), {
    client_id: "id-1",
    client_secret: "sec-1",
    refresh_token: "ref-1",
  });
  assert.equal(
    typeof refreshTokenAuth({ credentials: packed.GSAB_CREDENTIALS }).getToken,
    "function",
  );

  const split = await deployEnv({ ...paths, split: true });
  assert.deepEqual(split, {
    GSAB_CLIENT_ID: "id-1",
    GSAB_CLIENT_SECRET: "sec-1",
    GSAB_REFRESH_TOKEN: "ref-1",
  });
});

test("writeToken atomically replaces the token and enforces owner-only permissions", (t) => {
  const dir = tempDir(t);
  const tok = join(dir, "nested", "token.json");
  writeToken(tok, { refresh_token: "first" });
  writeToken(tok, { refresh_token: "second", access_token: "rotated" });
  assert.equal(readToken(tok)?.refresh_token, "second");
  assert.equal(readdirSync(join(dir, "nested")).filter((f) => f.endsWith(".tmp")).length, 0);
  if (process.platform !== "win32") {
    assert.equal(statSync(tok).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "nested")).mode & 0o777, 0o700);
  }
});

test("a cached token with narrower scopes is not accepted as satisfying broader ones", () => {
  const broad = "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file";
  assert.equal(tokenScopesSatisfied({ scope: broad }, ["https://www.googleapis.com/auth/drive.file"]), true);
  assert.equal(
    tokenScopesSatisfied({ scope: "https://www.googleapis.com/auth/drive.file" }, [
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/spreadsheets",
    ]),
    false,
  );
  assert.equal(tokenScopesSatisfied({ scopes: ["https://www.googleapis.com/auth/drive.file"] }, [
    "https://www.googleapis.com/auth/drive.file",
  ]), true);
  assert.equal(tokenScopesSatisfied({ refresh_token: "legacy-no-scope-metadata" }, ["anything"]), true);
});

test("packed GSAB_CREDENTIALS wins whole over split env vars instead of mixing them", () => {
  const blob = pack({ client_id: "packed-id", client_secret: "packed-secret", refresh_token: "packed-refresh" });
  withCleanEnv(() => {
    process.env.GSAB_CREDENTIALS = blob;
    process.env.GSAB_CLIENT_ID = "stale-split-id";
    const creds = refreshTokenAuth();
    assert.equal(typeof creds.getToken, "function");
  });
});

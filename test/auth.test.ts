import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";

const subtle = globalThis.crypto?.subtle ?? webcrypto.subtle;

import { gisAuth, refreshTokenAuth, serviceAccountAuth } from "../src/auth.ts";
import type { GisTokenClient, GisTokenResponse } from "../src/auth.ts";
import { AuthError } from "../src/errors.ts";
import { jsonResponse } from "./helpers.ts";

type TokenCall = { url: string; init: RequestInit; body: string };

async function withAuthFetch<T>(
  handler: () => Response,
  fn: (calls: TokenCall[]) => Promise<T> | T,
): Promise<T> {
  const calls: TokenCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, body: String(init.body ?? "") });
    return handler();
  }) as typeof fetch;
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const SPLIT = { clientId: "cid", clientSecret: "sec", refreshToken: "ref" };

test("refreshTokenAuth exchanges over Web fetch, caches, single-flights, and invalidates", async () => {
  let n = 0;
  await withAuthFetch(
    () => jsonResponse({ access_token: `access-${++n}`, expires_in: 3600 }),
    async (calls) => {
      const auth = refreshTokenAuth(SPLIT);
      const [a, b] = await Promise.all([auth.getToken(), auth.getToken()]);
      assert.equal(a, "access-1");
      assert.equal(b, "access-1");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "https://oauth2.googleapis.com/token");
      assert.equal(calls[0].init.method, "POST");
      const params = new URLSearchParams(calls[0].body);
      assert.equal(params.get("client_id"), "cid");
      assert.equal(params.get("client_secret"), "sec");
      assert.equal(params.get("refresh_token"), "ref");
      assert.equal(params.get("grant_type"), "refresh_token");

      assert.equal(await auth.getToken(), "access-1");
      assert.equal(calls.length, 1);
      auth.invalidate!();
      assert.equal(await auth.getToken(), "access-2");
      assert.equal(calls.length, 2);
    },
  );
});

test("refreshTokenAuth treats tokens inside the 60s expiry margin as expired", async () => {
  let n = 0;
  await withAuthFetch(
    () => jsonResponse({ access_token: `short-${++n}`, expires_in: 30 }),
    async (calls) => {
      const auth = refreshTokenAuth(SPLIT);
      assert.equal(await auth.getToken(), "short-1");
      assert.equal(await auth.getToken(), "short-2");
      assert.equal(calls.length, 2);
    },
  );
});

test("refreshTokenAuth accepts packed credentials without Node Buffer or google-auth-library", async () => {
  const packed = Buffer.from(
    JSON.stringify({ client_id: "packed-id", client_secret: "packed-secret", refresh_token: "packed-ref" }),
  ).toString("base64url");
  await withAuthFetch(
    () => jsonResponse({ access_token: "tok", expires_in: 3600 }),
    async (calls) => {
      const auth = refreshTokenAuth({ credentials: packed });
      assert.equal(await auth.getToken(), "tok");
      const params = new URLSearchParams(calls[0].body);
      assert.equal(params.get("client_id"), "packed-id");
      assert.equal(params.get("client_secret"), "packed-secret");
      assert.equal(params.get("refresh_token"), "packed-ref");
    },
  );
});

test("refreshTokenAuth maps token endpoint failures to AuthError", async () => {
  await withAuthFetch(
    () => jsonResponse({ error: "invalid_grant", error_description: "Token has been revoked" }, 400),
    async () => {
      const auth = refreshTokenAuth(SPLIT);
      await assert.rejects(
        () => auth.getToken(),
        (e: unknown) => e instanceof AuthError && /Token has been revoked/.test((e as Error).message),
      );
    },
  );
});

async function rsaPemKeyPair() {
  const pair = await subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = Buffer.from(await subtle.exportKey("pkcs8", pair.privateKey));
  const pem =
    "-----BEGIN PRIVATE KEY-----\n" +
    der.toString("base64").match(/.{1,64}/g)!.join("\n") +
    "\n-----END PRIVATE KEY-----\n";
  return { pair, pem };
}

test("serviceAccountAuth signs a valid RS256 JWT with Web Crypto and exchanges it", async () => {
  const { pair, pem } = await rsaPemKeyPair();
  let n = 0;
  await withAuthFetch(
    () => jsonResponse({ access_token: `sa-${++n}`, expires_in: 3600 }),
    async (calls) => {
      const auth = serviceAccountAuth({
        key: JSON.stringify({
          client_email: "svc@example.iam.gserviceaccount.com",
          private_key: pem,
        }),
        scopes: ["scope-one", "scope-two"],
      });
      const [a, b] = await Promise.all([auth.getToken(), auth.getToken()]);
      assert.equal(a, "sa-1");
      assert.equal(b, "sa-1");
      assert.equal(calls.length, 1);

      const params = new URLSearchParams(calls[0].body);
      assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type-jwt-bearer");
      const assertion = params.get("assertion")!;
      const [header64, claims64, signature64] = assertion.split(".");
      assert.deepEqual(JSON.parse(Buffer.from(header64, "base64url").toString()), {
        alg: "RS256",
        typ: "JWT",
      });
      const claims = JSON.parse(Buffer.from(claims64, "base64url").toString());
      assert.equal(claims.iss, "svc@example.iam.gserviceaccount.com");
      assert.equal(claims.scope, "scope-one scope-two");
      assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
      assert.equal(claims.exp - claims.iat, 3600);
      const verified = await subtle.verify(
        "RSASSA-PKCS1-v1_5",
        pair.publicKey,
        Buffer.from(signature64, "base64url"),
        new TextEncoder().encode(`${header64}.${claims64}`),
      );
      assert.equal(verified, true);

      assert.equal(await auth.getToken(), "sa-1");
      assert.equal(calls.length, 1);
      auth.invalidate!();
      assert.equal(await auth.getToken(), "sa-2");
      assert.equal(calls.length, 2);
    },
  );
});

test("serviceAccountAuth accepts a key object and uses its token_uri", async () => {
  const { pem } = await rsaPemKeyPair();
  await withAuthFetch(
    () => jsonResponse({ access_token: "tok", expires_in: 3600 }),
    async (calls) => {
      const auth = serviceAccountAuth({
        key: {
          client_email: "svc@example.iam.gserviceaccount.com",
          private_key: pem.replace(/\n/g, "\\n"),
          token_uri: "https://oauth2.example.test/token",
        },
        scopes: "scope-one scope-two",
      });
      assert.equal(await auth.getToken(), "tok");
      assert.equal(calls[0].url, "https://oauth2.example.test/token");
      const assertion = new URLSearchParams(calls[0].body).get("assertion")!;
      const claims = JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString());
      assert.equal(claims.aud, "https://oauth2.example.test/token");
    },
  );
});

test("serviceAccountAuth validates missing and malformed keys as AuthError", () => {
  assert.throws(() => serviceAccountAuth({ key: "{bad json" }), AuthError);
  assert.throws(() => serviceAccountAuth({ key: { client_email: "x" } as any }), AuthError);
});

function fakeGisClient(responseFor: (requestCount: number) => GisTokenResponse) {
  const client: GisTokenClient & { requests: number; prompts: unknown[] } = {
    requests: 0,
    prompts: [],
    requestAccessToken(overrides) {
      this.requests += 1;
      this.prompts.push(overrides?.prompt);
      const count = this.requests;
      queueMicrotask(() => this.callback?.(responseFor(count)));
    },
  };
  return client;
}

test("gisAuth caches GIS tokens, coalesces concurrent requests, and invalidates", async () => {
  const client = fakeGisClient((n) => ({ access_token: `gis-${n}`, expires_in: 3600 }));
  const auth = gisAuth({ client });
  const [a, b] = await Promise.all([auth.getToken(), auth.getToken()]);
  assert.equal(a, "gis-1");
  assert.equal(b, "gis-1");
  assert.equal(client.requests, 1);
  assert.equal(await auth.getToken(), "gis-1");
  assert.equal(client.requests, 1);
  auth.invalidate!();
  assert.equal(await auth.getToken(), "gis-2");
  assert.equal(client.requests, 2);
});

test("gisAuth prompts with the configured prompt until it holds a token, then silently", async () => {
  const client = fakeGisClient((n) => ({ access_token: `gis-${n}`, expires_in: 30 }));
  const auth = gisAuth({ client, prompt: "consent" });
  assert.equal(await auth.getToken(), "gis-1");
  assert.equal(await auth.getToken(), "gis-2");
  auth.invalidate!();
  assert.equal(await auth.getToken(), "gis-3");
  assert.deepEqual(client.prompts, ["consent", "", "consent"]);
});

test("gisAuth can initialize a token client from clientId/scope and surfaces GIS errors", async () => {
  let config: any;
  const client = fakeGisClient(() => ({ error: "access_denied", error_description: "user closed the popup" }));
  const google = {
    accounts: {
      oauth2: {
        initTokenClient(c: any) {
          config = c;
          return client;
        },
      },
    },
  };
  const auth = gisAuth({ google, clientId: "web-client", scope: ["scope-a", "scope-b"] });
  assert.equal(config.client_id, "web-client");
  assert.equal(config.scope, "scope-a scope-b");
  await assert.rejects(() => auth.getToken(), /user closed the popup/);
});

test("gisAuth rejects and clears inflight when user closes popup (error_callback)", async () => {
  let reqs = 0;
  let capturedErrorCb: ((err: { type?: string }) => void) | undefined;
  let capturedCb: ((resp: { access_token?: string; expires_in?: number }) => void) | undefined;
  const fakeGoogle = {
    accounts: {
      oauth2: {
        initTokenClient(cfg: { error_callback?: (err: { type?: string }) => void }) {
          capturedErrorCb = cfg.error_callback;
          return {
            set callback(fn: (resp: { access_token?: string; expires_in?: number }) => void) {
              capturedCb = fn;
            },
            requestAccessToken() {
              reqs += 1;
              if (reqs === 1) capturedErrorCb?.({ type: "popup_closed" });
              else capturedCb?.({ access_token: "retry-ok", expires_in: 3600 });
            },
          };
        },
      },
    },
  };
  const auth = gisAuth({ clientId: "cid", scope: "s", google: fakeGoogle });
  await assert.rejects(() => auth.getToken(), /popup_closed/);
  assert.equal(await auth.getToken(), "retry-ok");
  assert.equal(reqs, 2);
});

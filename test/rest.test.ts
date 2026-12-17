import assert from "node:assert/strict";
import { test } from "node:test";

import { APIError, ConnectionError, PermissionDeniedError, QuotaExceededError } from "../src/errors.ts";
import { sheetsApi } from "../src/rest.ts";
import { backoffDelay, retryAfterMs } from "../src/util.ts";
import { jsonResponse, withFetch } from "./helpers.ts";

const api = (method = "GET", opts: Record<string, unknown> = {}) =>
  sheetsApi("TOK", "/x", { method, body: method === "GET" ? undefined : {}, retries: 4, baseDelay: 0, ...opts });

test("idempotent methods retry transient failures; non-idempotent POSTs do not", async () => {
  let n = 0;
  await withFetch(
    () => (++n === 1 ? jsonResponse({ error: { message: "boom" } }, 500) : jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi("TOK", "/x", { retries: 2, baseDelay: 0 }), { ok: true });
      assert.equal(calls.length, 2);
    },
  );

  await withFetch(() => jsonResponse({ error: { message: "boom" } }, 500), async (calls) => {
    await assert.rejects(() => api("POST"), APIError);
    assert.equal(calls.length, 1);
  });

  const failure = new TypeError("socket");
  await withFetch(() => Promise.reject(failure), async (calls) => {
    await assert.rejects(
      () => api("POST"),
      (e: unknown) => e instanceof ConnectionError && (e as ConnectionError).cause === failure,
    );
    assert.equal(calls.length, 1);
  });

  n = 0;
  await withFetch(
    () => (++n === 1 ? Promise.reject(new TypeError("offline")) : jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi("TOK", "/x", { method: "PUT", body: {}, retries: 1, baseDelay: 0 }), { ok: true });
      assert.equal(calls.length, 2);
    },
  );
});

test("Google rate-limit 403 reasons retry; permission 403s do not", async () => {
  let n = 0;
  const limited = () =>
    ++n === 1
      ? jsonResponse({ error: { errors: [{ reason: "rateLimitExceeded" }], message: "slow down" } }, 403)
      : jsonResponse({ ok: true });
  await withFetch(limited, async (calls) => {
    assert.deepEqual(await sheetsApi("TOK", "/x", { retries: 1, baseDelay: 0 }), { ok: true });
    assert.equal(calls.length, 2);
  });

  await withFetch(() => jsonResponse({ error: { message: "insufficient permissions" } }, 403), async (calls) => {
    await assert.rejects(() => api(), PermissionDeniedError);
    assert.equal(calls.length, 1);
  });
});

test("backoff is jittered inside the exponential range and Retry-After parses", () => {
  for (let i = 0; i < 20; i++) {
    const delay = backoffDelay(100, 2);
    assert.ok(delay >= 0 && delay < 400, `delay ${delay} outside [0,400)`);
  }
  const ms = retryAfterMs(new Response("", { headers: { "retry-after": "2" } }))!;
  assert.ok(ms > 1500 && ms <= 2000, `retry-after ms ${ms}`);
  assert.equal(retryAfterMs(new Response("", { headers: { "retry-after": "not a date" } })), undefined);
});

test("an exhausted rate-limit 403 still maps to QuotaExceededError from its reason", async () => {
  await withFetch(
    () => jsonResponse({ error: { errors: [{ reason: "rateLimitExceeded" }], message: "slow down" } }, 403),
    async () => {
      await assert.rejects(() => api("POST", { retries: 0 }), QuotaExceededError);
    },
  );
});

test("idempotent GET invalidates and refreshes once after a 401", async () => {
  let refreshed = false;
  let invalidateCalls = 0;
  const auth = {
    invalidate() {
      invalidateCalls += 1;
      refreshed = true;
    },
    async getToken() {
      return refreshed ? "FRESH" : "STALE";
    },
  };
  let n = 0;
  await withFetch(
    () => (++n === 1 ? jsonResponse({ error: { message: "expired" } }, 401) : jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi("STALE", "/x", { auth, retries: 0 }), { ok: true });
      assert.equal(calls.length, 2);
      assert.equal(invalidateCalls, 1);
      assert.deepEqual(calls.map((c) => (c.init.headers as Record<string, string>).Authorization), ["Bearer STALE", "Bearer FRESH"]);
    },
  );
});

test("non-idempotent POST does not invalidate or retry after a 401", async () => {
  let invalidateCalls = 0;
  const auth = {
    invalidate() {
      invalidateCalls += 1;
    },
    async getToken() {
      return "FRESH";
    },
  };
  await withFetch(() => jsonResponse({ error: { message: "expired" } }, 401), async (calls) => {
    await assert.rejects(() => sheetsApi("STALE", "/x", { method: "POST", body: {}, auth, retries: 4, baseDelay: 0 }), /Not authenticated/);
    assert.equal(calls.length, 1);
    assert.equal(invalidateCalls, 0);
  });
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { APIError, ConnectionError, PermissionDeniedError, QuotaExceededError } from "../src/errors.ts";
import { runGvizQuery } from "../src/gviz.ts";
import { sheetsApi } from "../src/rest.ts";
import { backoffDelay, retryAfterMs } from "../src/util.ts";
import { connect } from "../src/index.ts";
import { SID, authorizations, jsonResponse, onceThen, refreshingAuth, userSchema, withFetch, withSheets } from "./helpers.ts";

const TOK = { getToken: async () => "TOK" };
const api = (method = "GET", opts: Record<string, unknown> = {}) =>
  sheetsApi(TOK, "/x", { method, body: method === "GET" ? undefined : {}, retries: 4, baseDelay: 0, ...opts });

test("idempotent methods retry transient failures; non-idempotent POSTs do not", async () => {
  await withFetch(
    onceThen(() => jsonResponse({ error: { message: "boom" } }, 500), () => jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi(TOK, "/x", { retries: 2, baseDelay: 0 }), { ok: true });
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

  await withFetch(
    onceThen(() => Promise.reject(new TypeError("offline")), () => jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi(TOK, "/x", { method: "PUT", body: {}, retries: 1, baseDelay: 0 }), { ok: true });
      assert.equal(calls.length, 2);
    },
  );
});

test("Google rate-limit 403 reasons retry; permission 403s do not", async () => {
  const limited = onceThen(
    () => jsonResponse({ error: { errors: [{ reason: "rateLimitExceeded" }], message: "slow down" } }, 403),
    () => jsonResponse({ ok: true }),
  );
  await withFetch(limited, async (calls) => {
    assert.deepEqual(await sheetsApi(TOK, "/x", { retries: 1, baseDelay: 0 }), { ok: true });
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
  const auth = refreshingAuth();
  await withFetch(
    onceThen(() => jsonResponse({ error: { message: "expired" } }, 401), () => jsonResponse({ ok: true })),
    async (calls) => {
      assert.deepEqual(await sheetsApi(auth, "/x", { retries: 0 }), { ok: true });
      assert.equal(calls.length, 2);
      assert.equal(auth.invalidations, 1);
      assert.deepEqual(authorizations(calls), ["Bearer STALE", "Bearer FRESH"]);
    },
  );
});

test("non-idempotent POST does not invalidate or retry after a 401", async () => {
  const auth = refreshingAuth();
  await withFetch(() => jsonResponse({ error: { message: "expired" } }, 401), async (calls) => {
    await assert.rejects(() => sheetsApi(auth, "/x", { method: "POST", body: {}, retries: 4, baseDelay: 0 }), /Not authenticated/);
    assert.equal(calls.length, 1);
    assert.equal(auth.invalidations, 0);
  });
});

test("a write uses the token its own earlier read refreshed", async () => {
  const auth = refreshingAuth();
  const db = connect({ spreadsheetId: SID, auth }).sheet(userSchema());
  const stale = (_: string, init: RequestInit) =>
    (init.headers as Record<string, string>).Authorization === "Bearer STALE"
      ? jsonResponse({ error: { message: "expired" } }, 401)
      : undefined;
  await withSheets({ route: stale }, async (calls) => {
    await db.insert({ id: 2, name: "Linus" });
    assert.deepEqual(authorizations(calls), ["Bearer STALE", "Bearer FRESH", "Bearer FRESH"]);
  });
});

const stalled = (_: string, init: RequestInit) =>
  new Response(
    new ReadableStream({
      start: (body) => init.signal!.addEventListener("abort", () => body.error(new DOMException("Aborted", "AbortError"))),
    }),
  );
const broken = () => new Response(new ReadableStream({ pull: (body) => body.error(new TypeError("terminated")) }));

test("a connection that breaks while the body downloads is retried like any network error", async () => {
  await withFetch(onceThen(broken, () => jsonResponse({ ok: true })), async (calls) => {
    assert.deepEqual(await api("GET", { retries: 1 }), { ok: true });
    assert.equal(calls.length, 2);
  });
  await withFetch(broken, async (calls) => {
    await assert.rejects(() => api("POST"), ConnectionError);
    assert.equal(calls.length, 1);
  });
});

test("the timeout and the caller's signal also cover the body", { timeout: 2000 }, async () => {
  const { signal } = new AbortController();
  await withFetch(stalled, () =>
    assert.rejects(() => runGvizQuery("ID", "SELECT *", { signal, timeout: 5, retries: 0 }), ConnectionError),
  );
  const controller = new AbortController();
  await withFetch(stalled, async () => {
    const read = runGvizQuery("ID", "SELECT *", { signal: controller.signal, retries: 0 });
    setTimeout(() => controller.abort(), 5);
    await assert.rejects(read, { name: "AbortError" });
  });
});

test("a failed request's timeout timer is cleared before the wait for the next try", async (t) => {
  const timeout = 54_321;
  const timers = new Set<unknown>();
  let runningDuringBackoff: number | undefined;
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, "setTimeout", ((fn: () => void, ms: number) => {
    const id = set(fn, ms);
    if (ms === timeout) timers.add(id);
    else runningDuringBackoff ??= timers.size;
    return id;
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((id: any) => {
    timers.delete(id);
    clear(id);
  }) as typeof clearTimeout);
  await withFetch(onceThen(() => Promise.reject(new TypeError("socket")), () => jsonResponse({ ok: true })), async () => {
    await api("GET", { timeout, baseDelay: 1, signal: new AbortController().signal });
  });
  assert.equal(runningDuringBackoff, 0);
});

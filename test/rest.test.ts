import assert from "node:assert/strict";
import { test } from "node:test";

import {
  APIError,
  ConnectionError,
  PermissionDeniedError,
} from "../src/errors.ts";
import { sheetsApi } from "../src/rest.ts";
import { backoffDelay, retryAfterMs } from "../src/util.ts";

function installFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

test("idempotent GET retries a transient 500 and succeeds", async () => {
  let n = 0;
  const { calls, restore } = installFetch(() => {
    n++;
    return n === 1 ? json({ error: { message: "boom" } }, 500) : json({ ok: true });
  });
  try {
    assert.deepEqual(await sheetsApi("TOK", "/x", { retries: 2, baseDelay: 0 }), { ok: true });
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("non-idempotent POST is not retried on a 500", async () => {
  const { calls, restore } = installFetch(() => json({ error: { message: "boom" } }, 500));
  try {
    await assert.rejects(
      () => sheetsApi("TOK", "/x", { method: "POST", body: {}, retries: 4, baseDelay: 0 }),
      APIError,
    );
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test("non-idempotent POST is not retried on a network failure", async () => {
  const failure = new TypeError("socket");
  const { calls, restore } = installFetch(() => Promise.reject(failure));
  try {
    await assert.rejects(
      () => sheetsApi("TOK", "/x", { method: "POST", body: {}, retries: 4, baseDelay: 0 }),
      (e: unknown) => e instanceof ConnectionError && (e as ConnectionError).cause === failure,
    );
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test("idempotent PUT retries a network failure", async () => {
  let n = 0;
  const { calls, restore } = installFetch(() => {
    n++;
    if (n === 1) return Promise.reject(new TypeError("offline"));
    return json({ ok: true });
  });
  try {
    assert.deepEqual(
      await sheetsApi("TOK", "/x", { method: "PUT", body: {}, retries: 1, baseDelay: 0 }),
      { ok: true },
    );
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("Google rate-limit 403 reasons retry; permission 403s do not", async () => {
  {
    let n = 0;
    const { calls, restore } = installFetch(() => {
      n++;
      return n === 1
        ? json({ error: { errors: [{ reason: "rateLimitExceeded" }], message: "slow down" } }, 403)
        : json({ ok: true });
    });
    try {
      assert.deepEqual(await sheetsApi("TOK", "/x", { retries: 1, baseDelay: 0 }), { ok: true });
      assert.equal(calls.length, 2);
    } finally {
      restore();
    }
  }
  {
    const { calls, restore } = installFetch(() =>
      json({ error: { message: "insufficient permissions" } }, 403),
    );
    try {
      await assert.rejects(
        () => sheetsApi("TOK", "/x", { retries: 4, baseDelay: 0 }),
        PermissionDeniedError,
      );
      assert.equal(calls.length, 1);
    } finally {
      restore();
    }
  }
});

test("backoff is jittered inside the exponential range and Retry-After parses", () => {
  for (let i = 0; i < 20; i++) {
    const d = backoffDelay(100, 2);
    assert.ok(d >= 0 && d < 400, `delay ${d} outside [0,400)`);
  }
  const resp = new Response("", { headers: { "retry-after": "2" } });
  const ms = retryAfterMs(resp)!;
  assert.ok(ms > 1500 && ms <= 2000, `retry-after ms ${ms}`);
  const undated = new Response("", { headers: { "retry-after": "not a date" } });
  assert.equal(retryAfterMs(undated), undefined);
});

test("an exhausted rate-limit 403 still maps to QuotaExceededError from its reason", async () => {
  const { QuotaExceededError } = await import("../src/errors.ts");
  const { restore } = installFetch(() =>
    json({ error: { errors: [{ reason: "rateLimitExceeded" }], message: "slow down" } }, 403),
  );
  try {
    await assert.rejects(
      () => sheetsApi("TOK", "/x", { method: "POST", body: {}, retries: 0, baseDelay: 0 }),
      QuotaExceededError,
    );
  } finally {
    restore();
  }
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
  const { calls, restore } = installFetch(() => {
    n += 1;
    return n === 1 ? json({ error: { message: "expired" } }, 401) : json({ ok: true });
  });
  try {
    assert.deepEqual(await sheetsApi("STALE", "/x", { auth, retries: 0 }), { ok: true });
    assert.equal(calls.length, 2);
    assert.equal(invalidateCalls, 1);
    assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer STALE");
    assert.equal((calls[1].init.headers as Record<string, string>).Authorization, "Bearer FRESH");
  } finally {
    restore();
  }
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
  const { calls, restore } = installFetch(() => json({ error: { message: "expired" } }, 401));
  try {
    await assert.rejects(
      () => sheetsApi("STALE", "/x", { method: "POST", body: {}, auth, retries: 4, baseDelay: 0 }),
      /Not authenticated/,
    );
    assert.equal(calls.length, 1);
    assert.equal(invalidateCalls, 0);
  } finally {
    restore();
  }
});

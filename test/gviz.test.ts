import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AuthError,
  ConnectionError,
  PermissionDeniedError,
  ValidationError,
} from "../src/errors.ts";
import { buildGvizUrl, parseGvizResponse, runGvizQuery } from "../src/gviz.ts";

function payload(rows: unknown[][], labels = ["id", "name"]): string {
  return `google.visualization.Query.setResponse(${JSON.stringify({
    table: {
      cols: labels.map((label) => ({ label })),
      rows: rows.map((r) => ({ c: r.map((v) => (v === null ? null : { v })) })),
    },
  })});`;
}

function jsonResponse(text: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(text, { status, headers });
}

function installFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response) {
  const calls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push(String(url));
    return handler(String(url), init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

test("parseGvizResponse unwraps JSONP and keys rows by column label", () => {
  assert.deepEqual(parseGvizResponse(payload([[1, "Ada"], [2, null]])), [
    { id: 1, name: "Ada" },
    { id: 2, name: null },
  ]);
});

test("parseGvizResponse drops unlabeled columns only when asked", () => {
  const text = `x(${JSON.stringify({
    table: {
      cols: [{ label: "id" }, { id: "B" }],
      rows: [{ c: [{ v: 1 }, { v: "hidden" }] }],
    },
  })})`;
  assert.deepEqual(parseGvizResponse(text, true), [{ id: 1 }]);
  assert.deepEqual(parseGvizResponse(text, false), [{ id: 1, B: "hidden" }]);
});

test("parseGvizResponse wraps malformed JSON and reversed braces in ValidationError", () => {
  assert.throws(() => parseGvizResponse("not json at all"), ValidationError);
  assert.throws(() => parseGvizResponse("}{"), ValidationError);
  assert.throws(() => parseGvizResponse("x({bad json})"), ValidationError);
  assert.throws(() => parseGvizResponse("x({bad json})"), (e: unknown) => !(e instanceof SyntaxError));
});

test("parseGvizResponse maps Google login HTML to AuthError", () => {
  const html = "<html><body>Sign in with your Google Account</body></html>";
  assert.throws(() => parseGvizResponse(html), AuthError);
  assert.throws(
    () =>
      parseGvizResponse("<html>redirect</html>", false, {
        redirected: true,
        url: "https://accounts.google.com/ServiceLogin",
      }),
    AuthError,
  );
});

test("parseGvizResponse maps non-login HTML to PermissionDeniedError", () => {
  assert.throws(() => parseGvizResponse("<html><body>Sorry, unable to open the file</body></html>"), PermissionDeniedError);
});

test("parseGvizResponse surfaces Google's query error as ValidationError", () => {
  const text = `x(${JSON.stringify({
    status: "error",
    errors: [{ detailed_message: "unknown column Z" }],
  })})`;
  assert.throws(() => parseGvizResponse(text), /Query rejected by Google: unknown column Z/);
});

test("buildGvizUrl URL-encodes sql and sheet names", () => {
  const url = buildGvizUrl("ID", "SELECT A WHERE B = 'x y'", "Tab Name");
  assert.match(url, /^https:\/\/docs\.google\.com\/spreadsheets\/d\/ID\/gviz\/tq\?/);
  assert.match(url, /tq=SELECT%20A%20WHERE%20B%20%3D%20'x%20y'/);
  assert.match(url, /sheet=Tab%20Name/);
});

test("runGvizQuery retries transient 500s and then parses the success", async () => {
  let n = 0;
  const { calls, restore } = installFetch(() => {
    n++;
    return n === 1 ? jsonResponse("server error", 500) : jsonResponse(payload([[1, "Ada"]]));
  });
  try {
    const rows = await runGvizQuery("ID", "SELECT *", { retries: 2, baseDelay: 0 });
    assert.deepEqual(rows, [{ id: 1, name: "Ada" }]);
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("runGvizQuery retries Google's rate-limit 403 reasons", async () => {
  let n = 0;
  const { calls, restore } = installFetch(() => {
    n++;
    if (n === 1) {
      return jsonResponse(
        JSON.stringify({ error: { errors: [{ reason: "userRateLimitExceeded" }], message: "slow down" } }),
        403,
      );
    }
    return jsonResponse(payload([[1, "Ada"]]));
  });
  try {
    const rows = await runGvizQuery("ID", "SELECT *", { retries: 1, baseDelay: 0 });
    assert.equal(rows.length, 1);
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("runGvizQuery does not retry a permission-denied 403", async () => {
  const { calls, restore } = installFetch(() => jsonResponse("insufficient permissions", 403));
  try {
    await assert.rejects(
      () => runGvizQuery("ID", "SELECT *", { retries: 4, baseDelay: 0 }),
      PermissionDeniedError,
    );
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test("runGvizQuery maps a 200 login redirect to AuthError instead of SyntaxError", async () => {
  const { restore } = installFetch(() =>
    jsonResponse("<html><body>Sign in with your Google Account</body></html>"),
  );
  try {
    await assert.rejects(() => runGvizQuery("ID", "SELECT *", { retries: 0 }), AuthError);
  } finally {
    restore();
  }
});

test("runGvizQuery exhausts network retries with ConnectionError carrying cause", async () => {
  const failure = new TypeError("offline");
  const { calls, restore } = installFetch(() => Promise.reject(failure));
  try {
    await assert.rejects(
      () => runGvizQuery("ID", "SELECT *", { retries: 1, baseDelay: 0 }),
      (e: unknown) => e instanceof ConnectionError && (e as ConnectionError).cause === failure,
    );
    assert.equal(calls.length, 2);
  } finally {
    restore();
  }
});

test("runGvizQuery passes the caller's AbortSignal to fetch", async () => {
  const controller = new AbortController();
  controller.abort();
  const { restore } = installFetch(() => jsonResponse(payload([[1, "Ada"]])));
  try {
    await assert.rejects(
      () => runGvizQuery("ID", "SELECT *", { signal: controller.signal, retries: 0 }),
      /Abort/,
    );
  } finally {
    restore();
  }
});

test("runGvizQuery invalidates and refreshes a token once after a 401", async () => {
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
  const orig = globalThis.fetch;
  const authorizations: unknown[] = [];
  let n = 0;
  globalThis.fetch = (async (_url: string | URL, init: RequestInit = {}) => {
    authorizations.push((init.headers as Record<string, string> | undefined)?.Authorization);
    n += 1;
    return n === 1 ? jsonResponse("expired", 401) : jsonResponse(payload([[1, "Ada"]]));
  }) as typeof fetch;
  try {
    const rows = await runGvizQuery("ID", "SELECT *", { token: "STALE", auth, retries: 0 });
    assert.deepEqual(rows, [{ id: 1, name: "Ada" }]);
    assert.equal(invalidateCalls, 1);
    assert.deepEqual(authorizations, ["Bearer STALE", "Bearer FRESH"]);
  } finally {
    globalThis.fetch = orig;
  }
});

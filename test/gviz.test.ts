import assert from "node:assert/strict";
import { test } from "node:test";

import { AuthError, ConnectionError, PermissionDeniedError, ValidationError } from "../src/errors.ts";
import { buildGvizUrl, parseGvizResponse, runGvizQuery } from "../src/gviz.ts";
import { captureFetch, gvizPayload, jsonResponse, withFetch } from "./helpers.ts";

const payload = (rows: unknown[][], labels = ["id", "name"]) => gvizPayload(labels, rows);
const textResponse = (text: string, status = 200) => new Response(text, { status });

test("parseGvizResponse unwraps JSONP and keys rows by column label", () => {
  assert.deepEqual(parseGvizResponse(payload([[1, "Ada"], [2, null]])), [
    { id: 1, name: "Ada" },
    { id: 2, name: null },
  ]);
});

test("parseGvizResponse drops unlabeled columns only when asked", () => {
  const text = `x(${JSON.stringify({
    table: { cols: [{ label: "id" }, { id: "B" }], rows: [{ c: [{ v: 1 }, { v: "hidden" }] }] },
  })})`;
  assert.deepEqual(parseGvizResponse(text, true), [{ id: 1 }]);
  assert.deepEqual(parseGvizResponse(text, false), [{ id: 1, B: "hidden" }]);
});

test("parseGvizResponse wraps malformed JSON and reversed braces in ValidationError", () => {
  for (const text of ["not json at all", "}{", "x({bad json})"]) {
    assert.throws(() => parseGvizResponse(text), ValidationError);
  }
  assert.throws(() => parseGvizResponse("x({bad json})"), (e: unknown) => !(e instanceof SyntaxError));
});

test("parseGvizResponse maps Google login HTML to AuthError", () => {
  assert.throws(() => parseGvizResponse("<html><body>Sign in with your Google Account</body></html>"), AuthError);
  assert.throws(
    () => parseGvizResponse("<html>redirect</html>", false, {
      redirected: true,
      url: "https://accounts.google.com/ServiceLogin",
    }),
    AuthError,
  );
});

test("parseGvizResponse maps non-login HTML and Google query errors correctly", () => {
  assert.throws(() => parseGvizResponse("<html><body>Sorry, unable to open the file</body></html>"), PermissionDeniedError);
  const text = `x(${JSON.stringify({ status: "error", errors: [{ detailed_message: "unknown column Z" }] })})`;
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
  await withFetch(
    () => (++n === 1 ? textResponse("server error", 500) : textResponse(payload([[1, "Ada"]]))),
    async (calls) => {
      assert.deepEqual(await runGvizQuery("ID", "SELECT *", { retries: 2, baseDelay: 0 }), [{ id: 1, name: "Ada" }]);
      assert.equal(calls.length, 2);
    },
  );
});

test("runGvizQuery retries Google's rate-limit 403 reasons but not permission-denied 403s", async () => {
  let n = 0;
  await withFetch(
    () =>
      ++n === 1
        ? jsonResponse({ error: { errors: [{ reason: "userRateLimitExceeded" }], message: "slow down" } }, 403)
        : textResponse(payload([[1, "Ada"]])),
    async (calls) => {
      assert.equal((await runGvizQuery("ID", "SELECT *", { retries: 1, baseDelay: 0 })).length, 1);
      assert.equal(calls.length, 2);
    },
  );
  await withFetch(() => textResponse("insufficient permissions", 403), async (calls) => {
    await assert.rejects(() => runGvizQuery("ID", "SELECT *", { retries: 4, baseDelay: 0 }), PermissionDeniedError);
    assert.equal(calls.length, 1);
  });
});

test("runGvizQuery maps a 200 login redirect to AuthError instead of SyntaxError", async () => {
  await withFetch(
    () => textResponse("<html><body>Sign in with your Google Account</body></html>"),
    async () => {
      await assert.rejects(() => runGvizQuery("ID", "SELECT *", { retries: 0 }), AuthError);
    },
  );
});

test("runGvizQuery exhausts network retries with ConnectionError carrying cause", async () => {
  const failure = new TypeError("offline");
  await withFetch(() => Promise.reject(failure), async (calls) => {
    await assert.rejects(
      () => runGvizQuery("ID", "SELECT *", { retries: 1, baseDelay: 0 }),
      (e: unknown) => e instanceof ConnectionError && (e as ConnectionError).cause === failure,
    );
    assert.equal(calls.length, 2);
  });
});

test("runGvizQuery passes the caller's AbortSignal to fetch", async () => {
  const controller = new AbortController();
  controller.abort();
  await withFetch(() => textResponse(payload([[1, "Ada"]])), async () => {
    await assert.rejects(() => runGvizQuery("ID", "SELECT *", { signal: controller.signal, retries: 0 }), /Abort/);
  });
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
  let n = 0;
  const mock = captureFetch((_, init) => {
    mock.calls.at(-1)!.init = init;
    return ++n === 1 ? textResponse("expired", 401) : textResponse(payload([[1, "Ada"]]));
  });
  try {
    const rows = await runGvizQuery("ID", "SELECT *", { token: "STALE", auth, retries: 0 });
    assert.deepEqual(rows, [{ id: 1, name: "Ada" }]);
    assert.equal(invalidateCalls, 1);
    assert.deepEqual(
      mock.calls.map((c) => (c.init.headers as Record<string, string> | undefined)?.Authorization),
      ["Bearer STALE", "Bearer FRESH"],
    );
  } finally {
    mock.restore();
  }
});

/** Authenticated Google REST calls (Sheets v4 + Drive v3) for the write path.
 *
 *  All endpoints are CORS-enabled, so this same code runs in the browser (with a GIS token)
 *  and in Node (with a loopback token). Transient failures retry with backoff; other failures
 *  map to the GSAB error hierarchy. Non-idempotent POSTs are NEVER retried automatically —
 *  a retried append or batchUpdate could apply the write twice. */
import type { Credentials } from "./connection";
import { AuthError, ConnectionError, errorForStatus, RETRYABLE_STATUSES } from "./errors";
import { backoffDelay, drainBody, retryAfterMs, sleep } from "./util";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3";

/** Methods safe to retry automatically: idempotent verbs only. POST/PATCH are not — a
 *  retried non-idempotent write can double-apply (append twice, batch-update twice). */
const RETRYABLE_METHODS = new Set(["GET", "PUT", "DELETE", "HEAD", "OPTIONS"]);

export interface ApiOptions {
  method?: string;
  body?: unknown;
  retries?: number;
  baseDelay?: number;
  timeout?: number;
  /** Token provider used for a one-time invalidate-and-refresh retry after a 401. */
  auth?: Credentials;
}

/** Pull the human-readable message out of a Google JSON error body ({error:{message}}). */
function detailFrom(text: string): string {
  try {
    const j = JSON.parse(text);
    const err = j?.error;
    if (!err) return text.slice(0, 200);
    // Keep machine-readable reasons in the detail too — errorForStatus() uses them to
    // distinguish rate-limit 403s from permission 403s after retries are exhausted.
    const reasons = Array.isArray(err.errors)
      ? err.errors.map((e: { reason?: string }) => e.reason).filter(Boolean).join(" ")
      : "";
    return [err.message, reasons].filter(Boolean).join(" ") || text.slice(0, 200);
  } catch {
    return text.slice(0, 200).trim();
  }
}

/** Google's 403 rate-limit errors (rateLimitExceeded / userRateLimitExceeded) are transient
 *  quota errors — retryable, unlike a real permission-denied 403. */
function isRateLimitError(text: string): boolean {
  const low = text.toLowerCase();
  return low.includes("ratelimitexceeded") || low.includes("userratelimitexceeded");
}

async function apiFetch(url: string, initialToken: string, opts: ApiOptions = {}): Promise<any> {
  const { method = "GET", body, retries = 4, baseDelay = 500, timeout = 30000, auth } = opts;
  let token = initialToken;
  const canRetry = RETRYABLE_METHODS.has(method.toUpperCase());
  let refreshedUnauthorized = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    };
    let resp: Response;
    try {
      resp = await fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      if (canRetry && attempt < retries) {
        await sleep(backoffDelay(baseDelay, attempt));
        continue;
      }
      throw new ConnectionError(
        `Network error calling Google (${(e as Error).message}). Check your connection and try again.`,
        { cause: e },
      );
    }
    // A cached access token can expire or be revoked between getToken() and the API call.
    // For idempotent methods only, invalidate it and retry once with a fresh token. (Even
    // though a 401 normally means no write happened, non-idempotent writes deliberately get
    // no automatic retry — same conservative rule as transient failures.)
    if (
      resp.status === 401 &&
      canRetry &&
      !refreshedUnauthorized &&
      auth?.invalidate &&
      auth !== undefined
    ) {
      refreshedUnauthorized = true;
      auth.invalidate();
      const fresh = await auth.getToken();
      if (fresh && fresh !== token) {
        await drainBody(resp);
        token = fresh;
        attempt -= 1; // the unauthorized attempt does not consume the transient-retry budget
        continue;
      }
    }
    if (resp.status >= 400) {
      let text: string | undefined;
      if (canRetry && attempt < retries && RETRYABLE_STATUSES.has(resp.status)) {
        await drainBody(resp); // free the socket before backing off
        await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt));
        continue;
      }
      if (resp.status === 403) {
        text = await resp.text(); // needed to tell rate-limit 403s from permission 403s
        if (isRateLimitError(text) && canRetry && attempt < retries) {
          await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt));
          continue;
        }
      }
      text ??= await resp.text();
      throw errorForStatus(resp.status, detailFrom(text) || resp.statusText);
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : {};
  }
  throw new ConnectionError("Request failed after retries.");
}

function requireToken(token: string | null): string {
  if (!token) {
    throw new AuthError(
      "This operation needs authentication. Provide credentials via connect({ url, auth }) — " +
        'Node: `import { loopbackAuth } from "gsab-js/node"`; browser: a Google Identity Services token.',
    );
  }
  return token;
}

/** Call the Sheets v4 API. `path` is appended to .../v4/spreadsheets (e.g. "" to create, or
 *  "/{id}/values/Tab!A:Z:append?valueInputOption=RAW"). */
export function sheetsApi(
  token: string | null,
  path: string,
  opts: ApiOptions = {},
): Promise<any> {
  return apiFetch(`${SHEETS}${path}`, requireToken(token), opts);
}

/** Call the Drive v3 API (used for public sharing via permissions). */
export function driveApi(token: string | null, path: string, opts: ApiOptions = {}): Promise<any> {
  return apiFetch(`${DRIVE}${path}`, requireToken(token), opts);
}

/** Authenticated Google REST calls (Sheets v4 + Drive v3) for the write path. */
import type { Credentials } from "./connection";
import { AuthError } from "./errors";
import { fetchWithRetry } from "./http";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3";

/** Idempotent methods are safe to retry; a repeated POST/PATCH can double-apply a write. */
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

/** Pull the human-readable message and machine-readable reasons out of a Google JSON error. */
function detailFrom(text: string): string {
  try {
    const err = JSON.parse(text)?.error;
    if (!err) return text.slice(0, 200);
    const reasons = Array.isArray(err.errors)
      ? err.errors.map((e: { reason?: string }) => e.reason).filter(Boolean).join(" ")
      : "";
    return [err.message, reasons].filter(Boolean).join(" ") || text.slice(0, 200);
  } catch {
    return text.slice(0, 200).trim();
  }
}

async function apiFetch(url: string, initialToken: string, opts: ApiOptions = {}): Promise<any> {
  const { method = "GET", body, retries = 4, baseDelay = 500, timeout = 30000, auth } = opts;
  const resp = await fetchWithRetry(url, {
    token: initialToken,
    auth,
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    retries,
    baseDelay,
    timeout,
    idempotent: RETRYABLE_METHODS.has(method.toUpperCase()),
    errorDetail: (text, r) => detailFrom(text) || r.statusText,
  });
  const text = await resp.text();
  return text ? JSON.parse(text) : {};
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

/** Call the Sheets v4 API. */
export function sheetsApi(token: string | null, path: string, opts: ApiOptions = {}): Promise<any> {
  return apiFetch(`${SHEETS}${path}`, requireToken(token), opts);
}

/** Call the Drive v3 API. */
export function driveApi(token: string | null, path: string, opts: ApiOptions = {}): Promise<any> {
  return apiFetch(`${DRIVE}${path}`, requireToken(token), opts);
}

import type { Credentials } from "./connection";
import { AuthError } from "./errors";
import { fetchWithRetry } from "./http";

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3";

const RETRYABLE_METHODS = new Set(["GET", "PUT", "DELETE", "HEAD", "OPTIONS"]);

export interface ApiOptions {
  method?: string;
  body?: unknown;
  retries?: number;
  baseDelay?: number;
  timeout?: number;
}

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

async function apiFetch(auth: Credentials, url: string, opts: ApiOptions = {}): Promise<any> {
  const { method = "GET", body, ...retry } = opts;
  const resp = await fetchWithRetry(url, {
    ...retry,
    auth,
    // Asked for on every request, so a write uses the token its own earlier read refreshed.
    token: requireToken(await auth.getToken()),
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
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

export function sheetsApi(auth: Credentials, path: string, opts?: ApiOptions): Promise<any> {
  return apiFetch(auth, `${SHEETS}${path}`, opts);
}

export function driveApi(auth: Credentials, path: string, opts?: ApiOptions): Promise<any> {
  return apiFetch(auth, `${DRIVE}${path}`, opts);
}

import { ConnectionError, errorForStatus, RETRYABLE_STATUSES } from "./errors";
import { backoffDelay, drainBody, requestSignal, retryAfterMs, sleep } from "./util";

export interface TokenRefresher {
  invalidate?(): void;
  getToken(): Promise<string | null>;
}

export interface RetryFetchOptions {
  token?: string | null;
  auth?: TokenRefresher;
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  retries?: number;
  baseDelay?: number;
  timeout?: number;
  signal?: AbortSignal;
  idempotent?: boolean;
  networkError?: (cause: unknown) => string;
  errorDetail?: (text: string, resp: Response) => string;
}

/** True for Google's transient quota 403s rather than real permission failures. */
export function isRateLimitError(text: string): boolean {
  const low = text.toLowerCase();
  return low.includes("ratelimitexceeded") || low.includes("userratelimitexceeded");
}

/** Fetch with bounded retries, Retry-After support, and one authenticated token refresh. */
export async function fetchWithRetry(url: string, opts: RetryFetchOptions = {}): Promise<Response> {
  const {
    method = "GET",
    headers = {},
    body,
    retries = 4,
    baseDelay = 500,
    timeout = 30000,
    signal,
    auth,
    idempotent = true,
    networkError = (e) => `Network error calling Google (${(e as Error).message}). Check your connection and try again.`,
    errorDetail = (text, resp) => text.slice(0, 200).trim() || resp.statusText,
  } = opts;
  let token = opts.token;
  let refreshedUnauthorized = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    const linked = requestSignal(timeout, signal);
    let resp: Response;
    try {
      resp = await fetch(url, { method, headers: requestHeaders, body, signal: linked.signal });
    } catch (e) {
      linked.cleanup();
      if (signal?.aborted) throw e;
      if (idempotent && attempt < retries) {
        await sleep(backoffDelay(baseDelay, attempt), signal);
        continue;
      }
      throw new ConnectionError(networkError(e), { cause: e });
    }
    linked.cleanup();
    // A cached access token can expire or be revoked between getToken() and the API call.
    // Retry it once without consuming the transient-retry budget.
    if (resp.status === 401 && idempotent && !refreshedUnauthorized && auth?.invalidate) {
      refreshedUnauthorized = true;
      auth.invalidate();
      const fresh = await auth.getToken();
      if (fresh && fresh !== token) {
        await drainBody(resp);
        token = fresh;
        attempt -= 1;
        continue;
      }
    }
    if (resp.status >= 400) {
      let text: string | undefined;
      if (idempotent && attempt < retries && RETRYABLE_STATUSES.has(resp.status)) {
        await drainBody(resp);
        await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt), signal);
        continue;
      }
      if (resp.status === 403) {
        text = await resp.text();
        if (isRateLimitError(text) && idempotent && attempt < retries) {
          await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt), signal);
          continue;
        }
      }
      text ??= await resp.text();
      throw errorForStatus(resp.status, errorDetail(text, resp));
    }
    return resp;
  }
  throw new ConnectionError("Request failed after retries.");
}

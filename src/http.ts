import { AuthError, ConnectionError, errorForStatus, RETRYABLE_STATUSES } from "./errors";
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

export async function fetchWithRetry(url: string, opts: RetryFetchOptions = {}): Promise<Response> {
  try {
    return await fetchWithBackoff(url, opts, opts.token);
  } catch (e) {
    const { auth, idempotent = true } = opts;
    if (!(e instanceof AuthError) || !idempotent || !auth?.invalidate) throw e;
    auth.invalidate();
    const fresh = await auth.getToken();
    if (!fresh || fresh === opts.token) throw e;
    return fetchWithBackoff(url, opts, fresh);
  }
}

async function fetchWithBackoff(url: string, opts: RetryFetchOptions, token?: string | null): Promise<Response> {
  const {
    method = "GET",
    headers = {},
    body,
    retries = 4,
    baseDelay = 500,
    timeout = 30000,
    signal,
    idempotent = true,
    networkError = (e) => `Network error calling Google (${(e as Error).message}). Check your connection and try again.`,
    errorDetail = (text, resp) => text.slice(0, 200).trim() || resp.statusText,
  } = opts;
  const requestHeaders = token ? { ...headers, Authorization: `Bearer ${token}` } : headers;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const canRetry = idempotent && attempt < retries;
    const linked = requestSignal(timeout, signal);
    let resp: Response;
    try {
      resp = await fetch(url, { method, headers: requestHeaders, body, signal: linked.signal });
    } catch (e) {
      linked.cleanup();
      if (signal?.aborted) throw e;
      if (canRetry) {
        await sleep(backoffDelay(baseDelay, attempt), signal);
        continue;
      }
      throw new ConnectionError(networkError(e), { cause: e });
    }
    linked.cleanup();
    if (resp.status < 400) return resp;
    if (canRetry && RETRYABLE_STATUSES.has(resp.status)) {
      await drainBody(resp);
      await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt), signal);
      continue;
    }
    const text = await resp.text();
    if (canRetry && resp.status === 403 && isRateLimitError(text)) {
      await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt), signal);
      continue;
    }
    throw errorForStatus(resp.status, errorDetail(text, resp));
  }
  throw new ConnectionError("Request failed after retries.");
}

import { AuthError, ConnectionError, errorForStatus, RETRYABLE_STATUSES } from "./errors";
import { backoffDelay, requestSignal, retryAfterMs, sleep } from "./util";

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

export interface TextResponse {
  text: string;
  url: string;
  redirected: boolean;
}

function isRateLimitError(text: string): boolean {
  return /ratelimitexceeded/i.test(text);
}

export async function fetchWithRetry(url: string, opts: RetryFetchOptions = {}): Promise<TextResponse> {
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

async function fetchText(
  url: string,
  init: RequestInit,
  timeout: number,
  signal?: AbortSignal,
): Promise<{ resp: Response; text: string }> {
  const linked = requestSignal(timeout, signal);
  try {
    const resp = await fetch(url, { ...init, signal: linked.signal });
    return { resp, text: await resp.text() };
  } finally {
    linked.cleanup();
  }
}

async function fetchWithBackoff(url: string, opts: RetryFetchOptions, token?: string | null): Promise<TextResponse> {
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
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const canRetry = idempotent && attempt < retries;
    let resp: Response;
    let text: string;
    try {
      ({ resp, text } = await fetchText(url, { method, headers: requestHeaders, body }, timeout, signal));
    } catch (e) {
      if (signal?.aborted) throw e;
      if (!canRetry) throw new ConnectionError(networkError(e), { cause: e });
      await sleep(backoffDelay(baseDelay, attempt), signal);
      continue;
    }
    if (resp.status < 400) return { text, url: resp.url, redirected: resp.redirected };
    const transient = RETRYABLE_STATUSES.has(resp.status) || (resp.status === 403 && isRateLimitError(text));
    if (!canRetry || !transient) throw errorForStatus(resp.status, errorDetail(text, resp));
    await sleep(retryAfterMs(resp) ?? backoffDelay(baseDelay, attempt), signal);
  }
}

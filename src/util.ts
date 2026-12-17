/** Sleep that resolves early (without rejecting) if the AbortSignal fires — lets a
 *  watch() loop wake up, see signal.aborted, and return cleanly. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    // Detach from the (long-lived, reused) signal on BOTH paths — leaving the abort
    // listener behind would accumulate one listener per poll for the loop's lifetime.
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/** Exponential backoff with full jitter: a random delay in [0, base * 2^attempt).
 *  Jitter spreads simultaneous retries instead of letting clients synchronize. */
export function backoffDelay(baseDelay: number, attempt: number): number {
  return Math.random() * baseDelay * 2 ** attempt;
}

/** Parse a Retry-After header (delta seconds or an HTTP date) into milliseconds. */
export function retryAfterMs(resp: Response): number | undefined {
  const raw = resp.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** Cancel an error response body before retrying, so keep-alive sockets can be reused. */
export async function drainBody(resp: Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {
    // Already locked/consumed — the retry decision doesn't depend on the body.
  }
}

/** Combine a per-request timeout with a caller's AbortSignal (gviz watch()). The returned
 *  cleanup must run after every fetch so the timer and listener don't leak across retries. */
export function requestSignal(
  timeout: number,
  signal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!signal) return { signal: AbortSignal.timeout(timeout), cleanup: () => {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

/** GSAB error hierarchy — every error subclasses GSABError, with a plain-language,
 *  actionable message (for people and LLM agents alike). Mirrors the Python package. */
export class GSABError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}
export class EncryptionError extends GSABError {}
export class AuthError extends GSABError {}
export class ConnectionError extends GSABError {}
export class NotFoundError extends GSABError {}
export class PermissionDeniedError extends GSABError {}
export class QuotaExceededError extends GSABError {}
export class ValidationError extends GSABError {}
export class DuplicateKeyError extends GSABError {}
export class ConflictError extends GSABError {
  /** Current rows that differ. Not enumerable, so logging the error does not print decrypted values. */
  declare readonly conflicts: Record<string, unknown>[];

  constructor(conflicts: Record<string, unknown>[]) {
    super("Some matching rows differ from the expected values. Nothing was written. Re-read the rows and try again.");
    Object.defineProperty(this, "conflicts", { value: conflicts });
  }
}
export class APIError extends GSABError {}
export class PolicyError extends GSABError {}

export const RETRYABLE_STATUSES: Set<number> = new Set([429, 500, 502, 503, 504]);

export function errorForStatus(status: number, detail: string): GSABError {
  if (status === 401) {
    return new AuthError(
      `Not authenticated with Google (${detail}). Sign in again (Node: run the loopback login; browser: request a fresh token).`,
    );
  }
  if (status === 403) {
    if (/quota|rate ?limit/i.test(detail)) {
      return new QuotaExceededError(`Google API quota exceeded (${detail}). Wait, then retry.`);
    }
    return new PermissionDeniedError(
      `Access denied (${detail}). Check this account can open the spreadsheet and that the needed scopes were granted.`,
    );
  }
  if (status === 404) {
    return new NotFoundError(
      `Spreadsheet or tab not found (${detail}). Check the sheet id and tab name.`,
    );
  }
  if (status === 429) {
    return new QuotaExceededError(
      `Rate limited by Google (${detail}). Retried with backoff — try again shortly.`,
    );
  }
  if (status === 400) {
    return new ValidationError(`Google rejected the request (${detail}).`);
  }
  return new APIError(`Google Sheets API error ${status || "?"}: ${detail}`);
}

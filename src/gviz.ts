/** Server-side querying via the Google Visualization API (gviz).
 *
 *  Pushes filtering / sorting / aggregation to Google's servers (a SQL subset) instead
 *  of fetching every row. On a PUBLIC sheet this needs no auth and works cross-origin in
 *  the browser; on a private sheet, pass an OAuth access token. */
import { AuthError, PermissionDeniedError, ValidationError } from "./errors";
import type { Credentials } from "./connection";
import type { Row } from "./manager";
import { fetchWithRetry } from "./http";

const GVIZ = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/gviz/tq`;

interface GvizMeta {
  redirected?: boolean;
  url?: string;
}

/** Classify an HTML response: a login redirect needs auth; other HTML means the sheet
 *  isn't visible to this account (gviz returns HTML, not JSON, in both cases). */
function htmlError(text: string, meta?: GvizMeta): AuthError | PermissionDeniedError | null {
  const trimmed = text.trimStart().toLowerCase();
  const looksHtml = trimmed.startsWith("<");
  const url = (meta?.url ?? "").toLowerCase();
  if (!looksHtml && !url.includes("accounts.google.com")) return null;
  if (
    url.includes("accounts.google.com") ||
    meta?.redirected ||
    trimmed.includes("sign in") ||
    trimmed.includes("servicelogin")
  ) {
    return new AuthError(
      "The sheet redirected to a Google sign-in page — the token is missing, expired, or the sheet " +
        "is private. Sign in again or share the sheet publicly.",
    );
  }
  if (looksHtml) {
    return new PermissionDeniedError(
      "Google returned an HTML page instead of query results — this account likely can't open the " +
        "spreadsheet. Check access and scopes.",
    );
  }
  return null;
}

/** Parse the JSONP-wrapped gviz payload (a leading `google.visualization.Query.setResponse({...})`
 *  wrapper) into row objects keyed by column label. */
export function parseGvizResponse(text: string, dropUnlabeled = false, meta?: GvizMeta): Row[] {
  const html = htmlError(text, meta);
  if (html) throw html;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new ValidationError(`Unexpected gviz response: ${JSON.stringify(text.slice(0, 120))}`);
  }
  let payload: any;
  try {
    payload = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    throw new ValidationError(
      `Malformed gviz response: ${JSON.stringify(text.slice(0, 120))}`,
      { cause: e },
    );
  }
  if (payload.status === "error") {
    const err = (payload.errors && payload.errors[0]) || {};
    const msg = err.detailed_message || err.message || "invalid query";
    throw new ValidationError(`Query rejected by Google: ${msg}. Columns are referenced by letter.`);
  }
  const table = payload.table || {};
  const cols: { label: string; labeled: boolean }[] = (table.cols || []).map(
    (c: { label?: string; id?: string }, i: number) => ({
      label: c.label || c.id || `c${i}`,
      labeled: Boolean(c.label),
    }),
  );
  const rows: Row[] = [];
  for (const r of table.rows || []) {
    const cells = r.c || [];
    const row: Row = {};
    cols.forEach((col, i) => {
      // A SELECT * over a grid with blank trailing columns yields header-less columns;
      // drop them on the read path (they have no header label).
      if (dropUnlabeled && !col.labeled) return;
      row[col.label] = cells[i] ? (cells[i].v ?? null) : null;
    });
    rows.push(row);
  }
  return rows;
}

/** Build the gviz request URL (sql + sheet are URL-encoded; tqx kept literal). */
export function buildGvizUrl(id: string, sql: string, sheet?: string, headers = 1): string {
  const enc = encodeURIComponent;
  let qs = `tq=${enc(sql)}&tqx=out:json&headers=${headers}`;
  if (sheet) qs += `&sheet=${enc(sheet)}`;
  return `${GVIZ(id)}?${qs}`;
}

export interface GvizOptions {
  sheet?: string;
  token?: string | null;
  retries?: number;
  baseDelay?: number;
  timeout?: number;
  /** Drop header-less columns (used by read() so a SELECT * skips blank grid columns). */
  dropUnlabeled?: boolean;
  /** Abort the query (used by watch()). */
  signal?: AbortSignal;
  /** Token provider used for a one-time invalidate-and-refresh retry after a 401. */
  auth?: Credentials;
}

/** Execute a gviz query, retrying transient failures and mapping final failures to GSAB errors. */
export async function runGvizQuery(id: string, sql: string, opts: GvizOptions = {}): Promise<Row[]> {
  const resp = await fetchWithRetry(buildGvizUrl(id, sql, opts.sheet), {
    token: opts.token,
    auth: opts.auth,
    retries: opts.retries,
    baseDelay: opts.baseDelay,
    timeout: opts.timeout,
    signal: opts.signal,
    networkError: (e) =>
      `Network error running query (${(e as Error).message}). Check your connection and try again.`,
  });
  return parseGvizResponse(await resp.text(), opts.dropUnlabeled, {
    redirected: resp.redirected,
    url: resp.url,
  });
}


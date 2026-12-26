import { AuthError, PermissionDeniedError, ValidationError } from "./errors";
import type { Credentials } from "./connection";
import type { Row } from "./manager";
import { fetchWithRetry } from "./http";

const GVIZ = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/gviz/tq`;

interface GvizMeta {
  redirected?: boolean;
  url?: string;
}

function htmlError(text: string, meta?: GvizMeta): AuthError | PermissionDeniedError | null {
  const trimmed = text.trimStart().toLowerCase();
  const onLoginPage = (meta?.url ?? "").toLowerCase().includes("accounts.google.com");
  if (!trimmed.startsWith("<") && !onLoginPage) return null;
  if (onLoginPage || meta?.redirected || trimmed.includes("sign in") || trimmed.includes("servicelogin")) {
    return new AuthError(
      "The sheet redirected to a Google sign-in page — the token is missing, expired, or the sheet " +
        "is private. Sign in again or share the sheet publicly.",
    );
  }
  return new PermissionDeniedError(
    "Google returned an HTML page instead of query results — this account likely can't open the " +
      "spreadsheet. Check access and scopes.",
  );
}

interface GvizTable {
  cols?: { label?: string; id?: string }[];
  rows?: { c?: ({ v?: unknown } | null)[] }[];
}

/** Unwrap the JSONP gviz payload (`google.visualization.Query.setResponse({...})`) to its table. */
function parseGvizTable(text: string, meta?: GvizMeta): GvizTable {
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
    const err = payload.errors?.[0] ?? {};
    const msg = err.detailed_message || err.message || "invalid query";
    throw new ValidationError(`Query rejected by Google: ${msg}. Columns are referenced by letter.`);
  }
  return payload.table || {};
}

/** Parse a gviz payload into row objects keyed by column label. */
export function parseGvizResponse(text: string, dropUnlabeled = false, meta?: GvizMeta): Row[] {
  const table = parseGvizTable(text, meta);
  const cols = (table.cols || []).map((c, i) => ({ label: c.label || c.id || `c${i}`, labeled: Boolean(c.label) }));
  return (table.rows || []).map((r) => {
    const row: Row = {};
    cols.forEach((col, i) => {
      // A SELECT * over a grid with blank trailing columns yields header-less columns;
      // drop them on the read path (they have no header label).
      if (dropUnlabeled && !col.labeled) return;
      row[col.label] = r.c?.[i]?.v ?? null;
    });
    return row;
  });
}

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
  dropUnlabeled?: boolean;
  signal?: AbortSignal;
  auth?: Credentials;
}

async function fetchGviz(id: string, sql: string, opts: GvizOptions): Promise<[text: string, meta: GvizMeta]> {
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
  return [await resp.text(), { redirected: resp.redirected, url: resp.url }];
}

export async function runGvizQuery(id: string, sql: string, opts: GvizOptions = {}): Promise<Row[]> {
  const [text, meta] = await fetchGviz(id, sql, opts);
  return parseGvizResponse(text, opts.dropUnlabeled, meta);
}

/** Map each header label of the tab to its live column letter. */
export async function readGvizColumns(id: string, opts: GvizOptions = {}): Promise<Map<string, string>> {
  const { cols = [] } = parseGvizTable(...(await fetchGviz(id, "SELECT * LIMIT 1", opts)));
  return new Map(cols.flatMap((c) => (c.label && c.id ? [[c.label, c.id] as const] : [])));
}


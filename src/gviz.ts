import { AuthError, PermissionDeniedError, ValidationError } from "./errors";
import type { Credentials } from "./connection";
import type { Row } from "./manager";
import { fetchWithRetry } from "./http";
import type { TextResponse } from "./http";

const GVIZ = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/gviz/tq`;

type GvizMeta = Partial<Pick<TextResponse, "redirected" | "url">>;

function htmlError(text: string, meta?: GvizMeta): AuthError | PermissionDeniedError | null {
  const onLoginPage = (meta?.url ?? "").toLowerCase().includes("accounts.google.com");
  if (!text.trimStart().startsWith("<") && !onLoginPage) return null;
  if (onLoginPage || meta?.redirected || /sign in|servicelogin/i.test(text)) {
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

interface GvizPayload {
  status?: string;
  errors?: { message?: string; detailed_message?: string }[];
  table?: GvizTable;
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
  let payload: GvizPayload;
  try {
    payload = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    throw new ValidationError(
      `Malformed gviz response: ${JSON.stringify(text.slice(0, 120))}`,
      { cause: e },
    );
  }
  if (payload.status === "error") {
    const err = payload.errors?.[0];
    const msg = err?.detailed_message || err?.message || "invalid query";
    throw new ValidationError(`Query rejected by Google: ${msg}. Columns are referenced by letter.`);
  }
  return payload.table || {};
}

/** Parse a gviz payload into row objects keyed by column label. */
export function parseGvizResponse(text: string, dropUnlabeled = false, meta?: GvizMeta): Row[] {
  const table = parseGvizTable(text, meta);
  // A SELECT * over a grid with blank trailing columns yields header-less columns.
  const cols = (table.cols || [])
    .map((c, index) => ({ name: c.label || c.id || `c${index}`, index, labeled: Boolean(c.label) }))
    .filter((c) => c.labeled || !dropUnlabeled);
  return (table.rows || []).map((r) => {
    const row: Row = {};
    for (const { name, index } of cols) row[name] = r.c?.[index]?.v ?? null;
    return row;
  });
}

/** `gid` picks the tab when there is no `sheet` name; with neither, Google reads the first tab. */
export function buildGvizUrl(id: string, sql: string, sheet?: string, gid?: number): string {
  const enc = encodeURIComponent;
  let qs = `tq=${enc(sql)}&tqx=out:json&headers=1`;
  if (sheet) qs += `&sheet=${enc(sheet)}`;
  else if (gid !== undefined) qs += `&gid=${gid}`;
  return `${GVIZ(id)}?${qs}`;
}

export interface GvizOptions {
  sheet?: string;
  gid?: number;
  token?: string | null;
  retries?: number;
  baseDelay?: number;
  timeout?: number;
  dropUnlabeled?: boolean;
  signal?: AbortSignal;
  auth?: Credentials;
}

function fetchGviz(id: string, sql: string, opts: GvizOptions): Promise<TextResponse> {
  return fetchWithRetry(buildGvizUrl(id, sql, opts.sheet, opts.gid), {
    token: opts.token,
    auth: opts.auth,
    retries: opts.retries,
    baseDelay: opts.baseDelay,
    timeout: opts.timeout,
    signal: opts.signal,
    networkError: (e) =>
      `Network error running query (${(e as Error).message}). Check your connection and try again.`,
  });
}

export async function runGvizQuery(id: string, sql: string, opts: GvizOptions = {}): Promise<Row[]> {
  const resp = await fetchGviz(id, sql, opts);
  return parseGvizResponse(resp.text, opts.dropUnlabeled, resp);
}

/** Map each header label of the tab to its live column letter. */
export async function readGvizColumns(id: string, opts: GvizOptions = {}): Promise<Map<string, string>> {
  const resp = await fetchGviz(id, "SELECT * LIMIT 1", opts);
  const { cols = [] } = parseGvizTable(resp.text, resp);
  return new Map(cols.flatMap((c) => (c.label && c.id ? [[c.label, c.id] as const] : [])));
}


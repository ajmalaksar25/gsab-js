import {
  coerceRows,
  coerceValue,
  fromCell,
  recordToRow,
  rowToRecord,
  toCell,
  valuesEqual,
} from "./coerce";
import { DuplicateKeyError, NotFoundError, ValidationError } from "./errors";
import { runGvizQuery } from "./gviz";
import { driveApi, sheetsApi } from "./rest";
import type { ApiOptions } from "./rest";
import { sleep } from "./util";
import { applyDefaults, validateRecord } from "./validate";
import { FieldType } from "./schema";
import type { SheetConnection } from "./connection";
import type { Schema } from "./schema";

/** 0-based column index -> A1 column letters (0 -> "A", 25 -> "Z", 26 -> "AA"). */
function colLetter(index: number): string {
  let s = "";
  for (let n = index; n >= 0; n = Math.floor(n / 26) - 1) {
    s = String.fromCharCode(65 + (n % 26)) + s;
  }
  return s;
}

export type Row = Record<string, unknown>;

/** Typed filter operators for one field. `$regex` accepts a pattern string or a native RegExp;
 *  the other operators carry the field's value type. */
export type FilterOperators<T = unknown> = {
  $eq?: T;
  $ne?: T;
  $gt?: T;
  $gte?: T;
  $lt?: T;
  $lte?: T;
  $in?: T[];
  $nin?: T[];
  $contains?: unknown;
  $regex?: string | RegExp;
};

type TypedFilters<TRow extends Row> = {
  [K in keyof TRow]?: TRow[K] | FilterOperators<TRow[K]>;
};

/** Client-side read/update/delete filters. Schemaless managers keep the original open
 *  `Record<string, unknown>` shape; a defineSchema()-typed manager restricts keys and
 *  operator values to the inferred row shape. */
export type Filters<TRow extends Row = Row> = string extends keyof TRow
  ? Record<string, unknown>
  : TypedFilters<TRow>;
/** Public-link roles for share(); "editor"/"viewer" are aliases (Sheets UI terms). */
export type ShareRole = "reader" | "commenter" | "writer" | "editor" | "viewer";

export interface ChangeSet<TRow extends Row = Row> {
  added: TRow[];
  updated: TRow[];
  removed: TRow[];
}

export interface WatchOptions<TRow extends Row = Row> {
  /** Milliseconds between polls (JS convention; the Python lib uses seconds). */
  interval?: number;
  filters?: Filters<TRow>;
  /** Field to diff on (defaults to the schema's primary key, else whole-row identity). */
  key?: string;
  /** Yield the current rows as `added` before watching for changes. */
  emitInitial?: boolean;
  /** Abort to stop polling (interrupts the sleep and ends the generator). */
  signal?: AbortSignal;
}

export interface ReadOptions {
  /** Abort the underlying gviz read (used by watch()). */
  signal?: AbortSignal;
}

// Mirror the Python read() filter operators.
const OPERATORS: Record<string, (a: any, t: any) => boolean> = {
  $eq: (a, t) => valuesEqual(a, t),
  $ne: (a, t) => !valuesEqual(a, t),
  $gt: (a, t) => a != null && t != null && a > t,
  $gte: (a, t) => a != null && t != null && a >= t,
  $lt: (a, t) => a != null && t != null && a < t,
  $lte: (a, t) => a != null && t != null && a <= t,
  $in: (a, t) => Array.isArray(t) && t.some((x) => valuesEqual(a, x)),
  $nin: (a, t) => Array.isArray(t) && t.every((x) => !valuesEqual(a, x)),
  $contains: (a, t) => a != null && t != null && String(a).includes(String(t)),
  $regex: (a, t) => {
    if (a == null || t == null) return false;
    try {
      const re = t instanceof RegExp ? t : new RegExp(String(t));
      return re.test(String(a));
    } catch (e) {
      throw new ValidationError(`Invalid $regex pattern ${JSON.stringify(String(t))}.`, { cause: e });
    }
  },
};

/** A filter value is an operator map only if it's a plain object whose keys ALL start with "$"
 *  — so a plain object (a JSON-field value) or a Date is compared by value, not misread. */
function isOperatorMap(cond: unknown): boolean {
  if (!cond || typeof cond !== "object" || Array.isArray(cond) || cond instanceof Date) return false;
  const keys = Object.keys(cond);
  return keys.length > 0 && keys.every((k) => k.startsWith("$"));
}

function matchesFilters(record: Row, filters: Filters, schema?: Schema): boolean {
  for (const [field, cond] of Object.entries(filters)) {
    const type = schema?.fields[field]?.type;
    const actual = record[field];
    if (isOperatorMap(cond)) {
      for (const [op, target] of Object.entries(cond as Record<string, unknown>)) {
        const fn = OPERATORS[op];
        if (!fn) throw new ValidationError(`Unknown filter operator: ${op}.`);
        // Coerce the target to the field type so a string "1" matches a stored integer 1.
        // $contains/$regex are string ops; $in/$nin coerce each element.
        let cmp: unknown = target;
        if ((op === "$in" || op === "$nin") && Array.isArray(target)) {
          cmp = target.map((t) => coerceValue(t, type));
        } else if (op !== "$contains" && op !== "$regex") {
          cmp = coerceValue(target, type);
        }
        if (!fn(actual, cmp)) return false;
      }
    } else if (!valuesEqual(actual, coerceValue(cond, type))) {
      return false;
    }
  }
  return true;
}

function rowKey(record: Row, key: string | undefined, schema?: Schema): unknown {
  if (key) return record[key];
  return JSON.stringify(schema ? schema.fieldNames.map((n) => record[n]) : record);
}

const SHARE_ALIASES: Record<string, string> = { editor: "writer", viewer: "reader" };

function normShareRole(role: string): string {
  const r = SHARE_ALIASES[role.toLowerCase()] ?? role.toLowerCase();
  if (!["reader", "commenter", "writer"].includes(r)) {
    throw new ValidationError(`share role must be reader, commenter or writer (got '${role}').`);
  }
  return r;
}

function blankRow(cells: unknown[] | undefined): boolean {
  return !cells?.length || cells.every((c) => c === null || c === undefined || c === "");
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Sheets comfortably accepts moderate batches; 500 rows/ranges per request stays well under
 *  URL/payload limits while avoiding one request per row on large writes. */
const WRITE_CHUNK_SIZE = 500;

/** Read / query / watch (over gviz, no auth on a public sheet) plus authenticated CRUD
 *  (create / insert / update / delete / upsert / share via the Sheets + Drive REST API). */
export class SheetManager<TRow extends Row = Row, TInsert extends Row = TRow> {
  connection: SheetConnection;
  schema?: Schema<TRow, TInsert>;
  private _gidCache = new Map<string, number>();

  constructor(connection: SheetConnection, schema?: Schema<TRow, TInsert>) {
    this.connection = connection;
    this.schema = schema;
  }

  private get _id(): string {
    if (!this.connection.spreadsheetId) {
      throw new ValidationError("No spreadsheet bound — call createSheet() or set a spreadsheetId.");
    }
    return this.connection.spreadsheetId;
  }

  private get _tab(): string {
    return this.schema?.name ?? "Sheet1";
  }

  private _qtab(): string {
    return `'${this._tab.replace(/'/g, "''")}'`;
  }

  private _valuesUrl(cells: string, query = ""): string {
    return `/${this._id}/values/${encodeURIComponent(`${this._qtab()}!${cells}`)}${query}`;
  }

  private _token(): Promise<string | null> {
    return this.connection.getToken();
  }

  private _api(opts: ApiOptions = {}): ApiOptions {
    return { ...opts, auth: this.connection.auth };
  }

  /** Reject misspelled fields on writes — silently ignoring them loses user data. */
  private _assertKnownFields(record: Row, what: string): void {
    if (!this.schema) return;
    const unknown = Object.keys(record).filter(
      (f) => !Object.prototype.hasOwnProperty.call(this.schema!.fields, f),
    );
    if (unknown.length) {
      throw new ValidationError(
        `${what} field(s) not in the schema: ${unknown.join(", ")}. ` +
          `Known fields: ${this.schema.fieldNames.join(", ")}.`,
      );
    }
  }

  // --- reads (gviz — work on a public sheet with no auth) --------------------

  /** Read rows, optionally filtered client-side (`{field: value}` or `{field: {$op: value}}`). */
  async read(filters?: Filters<TRow>, opts: ReadOptions = {}): Promise<TRow[]> {
    const token = await this._token();
    const rows = await runGvizQuery(this._id, "SELECT *", {
      sheet: this.schema?.name,
      token,
      auth: this.connection.auth,
      dropUnlabeled: true,
      signal: opts.signal,
    });
    const typed = coerceRows(rows, this.schema) as TRow[];
    return filters ? typed.filter((r) => matchesFilters(r, filters as Record<string, unknown>, this.schema)) : typed;
  }

  /** Run a server-side gviz query (columns by letter, e.g. "SELECT A, D WHERE D = 'pro'"). */
  async query(sql: string, opts: ReadOptions = {}): Promise<Row[]> {
    const token = await this._token();
    return runGvizQuery(this._id, sql, { sheet: this.schema?.name, token, auth: this.connection.auth, signal: opts.signal });
  }

  /** Poll + diff; yields `{added, updated, removed}`. Experimental — polling, not push. */
  async *watch(opts: WatchOptions<TRow> = {}): AsyncGenerator<ChangeSet<TRow>> {
    const { interval = 2000, filters, emitInitial = true, signal } = opts;
    const key = opts.key ?? this.schema?.primaryKey ?? undefined;
    let previous = new Map<unknown, TRow>();
    let first = true;
    while (true) {
      if (signal?.aborted) return;
      let rows: TRow[];
      try {
        rows = await this.read(filters, { signal });
      } catch (e) {
        if (signal?.aborted) return; // abort ends the generator rather than erroring it
        throw e;
      }
      if (signal?.aborted) return;
      const current = new Map<unknown, TRow>(rows.map((r) => [rowKey(r, key, this.schema), r]));
      if (first) {
        if (emitInitial && current.size) {
          yield { added: [...current.values()], updated: [], removed: [] };
        }
      } else {
        const added: TRow[] = [];
        const updated: TRow[] = [];
        const removed: TRow[] = [];
        for (const [k, r] of current) {
          if (!previous.has(k)) added.push(r);
          else if (JSON.stringify(r) !== JSON.stringify(previous.get(k))) updated.push(r);
        }
        for (const [k, r] of previous) if (!current.has(k)) removed.push(r);
        if (added.length || updated.length || removed.length) yield { added, updated, removed };
      }
      previous = current;
      first = false;
      await sleep(interval, signal);
    }
  }

  // --- write helpers (authenticated) ----------------------------------------

  private async _headers(token: string | null): Promise<string[]> {
    const res = await sheetsApi(token, this._valuesUrl("1:1"), this._api());
    const row: unknown[] = (res.values && res.values[0]) || [];
    if (row.length) return row.map(String);
    if (this.schema) return this.schema.fieldNames;
    throw new ValidationError(`Sheet '${this._tab}' has no header row and no schema was provided.`);
  }

  private async _grid(
    token: string | null,
  ): Promise<{ headers: string[]; rows: { rowIndex: number; record: TRow }[] }> {
    const res = await sheetsApi(
      token,
      `/${this._id}/values/${encodeURIComponent(this._qtab())}` +
        "?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING",
      this._api(),
    );
    const values: unknown[][] = res.values || [];
    const headers = values.length
      ? values[0].map(String)
      : this.schema
        ? this.schema.fieldNames
        : [];
    // Skip completely blank spacer rows, but keep rowIndex tied to the REAL 1-based sheet
    // row — a spacer must never shift the addresses of the rows below it.
    const rows = values
      .slice(1)
      .map((cells, i) => ({
        rowIndex: i + 2, // header occupies row 1
        record: rowToRecord(cells, headers, this.schema) as TRow,
        blank: blankRow(cells),
      }))
      .filter((x) => !x.blank)
      .map(({ rowIndex, record }) => ({ rowIndex, record }));
    return { headers, rows };
  }

  private async _sheetGid(token: string | null): Promise<number> {
    const cacheKey = `${this._id}::${this._tab}`;
    const cached = this._gidCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const meta = await sheetsApi(token, `/${this._id}?fields=sheets.properties(sheetId,title)`, this._api());
    const sheets: { properties?: { sheetId?: number; title?: string } }[] = meta.sheets || [];
    const match = sheets.find((s) => s.properties?.title === this._tab);
    if (!match || match.properties?.sheetId === undefined) {
      const titles = sheets.map((s) => s.properties?.title).filter(Boolean).join(", ") || "(none)";
      throw new NotFoundError(
        `Tab '${this._tab}' not found in the spreadsheet (available tabs: ${titles}). ` +
          "Check the schema name — the delete operation needs the exact tab.",
      );
    }
    const gid = match.properties.sheetId;
    this._gidCache.set(cacheKey, gid);
    return gid;
  }

  private _canonUnique(field: string, v: unknown): string | null {
    if (!this.schema) return null;
    if (v == null || v === "") return null;
    return JSON.stringify(fromCell(v, this.schema.fields[field].type));
  }

  private _checkUnique(existing: TRow[], incoming: TInsert[]): void {
    if (!this.schema?.uniqueFields.length) return;
    for (const field of this.schema.uniqueFields) {
      // Canonicalize both sides to the same typed form so "1" and 1 collide for an integer key.
      const seen = new Set(
        existing.map((r) => this._canonUnique(field, r[field])).filter((v) => v != null),
      );
      for (const rec of incoming) {
        const key = this._canonUnique(field, rec[field]);
        if (key == null) continue;
        if (seen.has(key)) {
          throw new DuplicateKeyError(
            `Duplicate value for unique field '${field}': ${JSON.stringify(rec[field])}. Use upsert().`,
          );
        }
        seen.add(key);
      }
    }
  }

  /** Enforce unique/primaryKey on update(): one row may take a value no OTHER row holds;
   *  writing one non-null unique value onto many rows can never succeed. */
  private _checkUpdateUnique(
    gridRows: { rowIndex: number; record: TRow }[],
    matches: { rowIndex: number; record: TRow }[],
    updates: Partial<TInsert>,
  ): void {
    if (!this.schema?.uniqueFields.length) return;
    for (const field of this.schema.uniqueFields) {
      if (!(field in updates)) continue;
      const key = this._canonUnique(field, updates[field]);
      if (key == null) continue; // clearing an optional unique column is allowed
      if (matches.length > 1) {
        throw new DuplicateKeyError(
          `Cannot set unique field '${field}' to the same value on ${matches.length} rows.`,
        );
      }
      const self = matches[0]?.rowIndex;
      for (const row of gridRows) {
        if (row.rowIndex === self) continue;
        if (this._canonUnique(field, row.record[field]) === key) {
          throw new DuplicateKeyError(
            `Duplicate value for unique field '${field}': ${JSON.stringify(updates[field])}.`,
          );
        }
      }
    }
  }

  /** Enforce the non-key unique fields on both upsert branches (the key itself is already
   *  matched by upsert's lookup). */
  private _checkUpsertUnique(
    gridRows: { rowIndex: number; record: TRow }[],
    data: TInsert,
    key: string,
    excludeRowIndex?: number,
  ): void {
    if (!this.schema?.uniqueFields.length) return;
    for (const field of this.schema.uniqueFields) {
      if (field === key || !(field in data)) continue;
      const canon = this._canonUnique(field, data[field]);
      if (canon == null) continue;
      for (const row of gridRows) {
        if (row.rowIndex === excludeRowIndex) continue;
        if (this._canonUnique(field, row.record[field]) === canon) {
          throw new DuplicateKeyError(
            `Duplicate value for unique field '${field}': ${JSON.stringify(data[field])}.`,
          );
        }
      }
    }
  }

  private async _append(
    token: string | null,
    rows: (string | number | boolean)[][],
  ): Promise<void> {
    // The append endpoint is a method suffix on the range: .../values/{range}:append.
    // Large imports are chunked sequentially to stay well under Sheets payload limits.
    for (const chunk of chunks(rows, WRITE_CHUNK_SIZE)) {
      await sheetsApi(
        token,
        this._valuesUrl("A1", ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"),
        this._api({ method: "POST", body: { values: chunk } }),
      );
    }
  }

  private async _batchWrite(
    token: string | null,
    data: { range: string; values: (string | number | boolean)[][] }[],
  ): Promise<void> {
    for (const chunk of chunks(data, WRITE_CHUNK_SIZE)) {
      await sheetsApi(token, `/${this._id}/values:batchUpdate`, this._api({
        method: "POST",
        body: { valueInputOption: "RAW", data: chunk },
      }));
    }
  }

  /** One targeted cell-write per changed field on a row (fields not in the header are skipped).
   *  Writing only the changed cells — not the whole row — lets two clients edit different fields
   *  of the same row concurrently without clobbering each other. */
  private _cellWrites(
    headers: string[],
    rowIndex: number,
    fields: Partial<TInsert>,
  ): { range: string; values: (string | number | boolean)[][] }[] {
    return Object.keys(fields)
      .map((f) => ({ f, idx: headers.indexOf(f) }))
      .filter((c) => c.idx >= 0)
      .map((c) => ({
        range: `${this._qtab()}!${colLetter(c.idx)}${rowIndex}`,
        values: [[toCell(fields[c.f], this.schema?.fields[c.f]?.type ?? FieldType.STRING)]],
      }));
  }

  // --- writes (authenticated) -----------------------------------------------

  /** Create the spreadsheet (tab named after the schema) and write its header row. Returns the id. */
  async createSheet(title: string): Promise<string> {
    const token = await this._token();
    const res = await sheetsApi(token, "", this._api({
      method: "POST",
      body: { properties: { title }, sheets: [{ properties: { title: this._tab } }] },
    }));
    this.connection.spreadsheetId = res.spreadsheetId;
    this._gidCache.clear();
    if (this.schema) {
      await sheetsApi(token, this._valuesUrl("A1", "?valueInputOption=RAW"), this._api({
        method: "PUT",
        body: { values: [this.schema.fieldNames] },
      }));
    }
    return res.spreadsheetId;
  }

  /** Append one row. Enforces `unique`/`primaryKey` (read-check-write); raises DuplicateKeyError. */
  async insert(data: TInsert): Promise<void> {
    await this.bulkInsert([data]);
  }

  /** Append many rows in one call; returns the count. Enforces `unique`/`primaryKey`. */
  async bulkInsert(records: TInsert[]): Promise<number> {
    if (!records.length) return 0;
    const token = await this._token();
    const prepared = records.map((r) => (this.schema ? (applyDefaults(this.schema, r) as TInsert) : r));
    if (this.schema) prepared.forEach((r) => validateRecord(this.schema!, r));
    let headers: string[];
    if (this.schema?.uniqueFields.length) {
      const grid = await this._grid(token);
      headers = grid.headers;
      this._checkUnique(
        grid.rows.map((x) => x.record),
        prepared,
      );
    } else {
      headers = await this._headers(token);
    }
    await this._append(
      token,
      prepared.map((r) => recordToRow(r, headers, this.schema)),
    );
    return prepared.length;
  }

  /** Update every row matching `filters` with `updates` (omitted fields keep their value).
   *  Returns the number of rows changed. */
  async update(filters: Filters<TRow>, updates: Partial<TInsert>): Promise<number> {
    if (!filters || Object.keys(filters).length === 0) {
      throw new ValidationError(
        "update() needs at least one filter — an empty filter would update every row.",
      );
    }
    this._assertKnownFields(filters ?? {}, "update() filter");
    this._assertKnownFields(updates ?? {}, "update()");
    if (this.schema) validateRecord(this.schema, updates, true);
    const token = await this._token();
    const grid = await this._grid(token);
    const matches = grid.rows.filter((x) => matchesFilters(x.record, filters as Record<string, unknown>, this.schema));
    if (!matches.length) return 0;
    this._checkUpdateUnique(grid.rows, matches, updates);
    // Write only the changed cells (not the whole row) so concurrent edits to different
    // fields of the same row don't clobber each other.
    const data = matches.flatMap((m) => this._cellWrites(grid.headers, m.rowIndex, updates));
    if (data.length) await this._batchWrite(token, data);
    return matches.length;
  }

  /** Delete every row matching `filters`. Returns the number of rows deleted. */
  async delete(filters: Filters<TRow>): Promise<number> {
    if (!filters || Object.keys(filters).length === 0) {
      throw new ValidationError(
        "delete() needs at least one filter — an empty filter would delete every row.",
      );
    }
    const token = await this._token();
    const grid = await this._grid(token);
    const matches = grid.rows.filter((x) => matchesFilters(x.record, filters as Record<string, unknown>, this.schema));
    if (!matches.length) return 0;
    const gid = await this._sheetGid(token);
    // Coalesce contiguous physical rows into one deleteDimension range. Groups are still
    // applied bottom-up so removing an upper range cannot shift a lower range's indices.
    const sorted = matches.map((m) => m.rowIndex).sort((a, b) => a - b);
    const ranges: { startIndex: number; endIndex: number }[] = [];
    for (const rowIndex of sorted) {
      const startIndex = rowIndex - 1;
      const endIndex = rowIndex;
      const last = ranges.at(-1);
      if (last && last.endIndex === startIndex) last.endIndex = endIndex;
      else ranges.push({ startIndex, endIndex });
    }
    const requests = ranges.reverse().map((range) => ({
      deleteDimension: {
        range: { sheetId: gid, dimension: "ROWS", ...range },
      },
    }));
    await sheetsApi(token, `/${this._id}:batchUpdate`, this._api({ method: "POST", body: { requests } }));
    return matches.length;
  }

  /** Insert, or update the row whose key matches (default key = the schema's primaryKey). */
  async upsert(data: TInsert, opts: { key?: string } = {}): Promise<"inserted" | "updated"> {
    const key = opts.key ?? this.schema?.primaryKey ?? undefined;
    if (!key) {
      throw new ValidationError(
        "upsert() needs a key — set a primaryKey on the schema or pass { key }.",
      );
    }
    this._assertKnownFields(data ?? {}, "upsert()");
    const keyValue = data[key];
    if (keyValue == null || keyValue === "") {
      throw new ValidationError(`upsert() record is missing its key field '${key}'.`);
    }
    const token = await this._token();
    const grid = await this._grid(token);
    // Coerce the incoming key to the field type so a string "1" matches a stored integer 1.
    const target = coerceValue(keyValue, this.schema?.fields[key]?.type);
    const match = grid.rows.find((x) => valuesEqual(x.record[key], target));
    if (match) {
      if (this.schema) validateRecord(this.schema, data, true);
      this._checkUpsertUnique(grid.rows, data, key, match.rowIndex);
      // Targeted cell-writes (only the supplied fields), same as update().
      const writes = this._cellWrites(grid.headers, match.rowIndex, data);
      if (writes.length) await this._batchWrite(token, writes);
      return "updated";
    }
    const prepared = (this.schema ? applyDefaults(this.schema, data) : data) as TInsert;
    if (this.schema) validateRecord(this.schema, prepared);
    this._checkUpsertUnique(grid.rows, prepared, key);
    await this._append(token, [recordToRow(prepared, grid.headers, this.schema)]);
    return "inserted";
  }

  // --- sharing (Drive) ------------------------------------------------------

  /** Make the sheet public (anyone with the link) and return its URL. */
  async share(role: ShareRole = "reader"): Promise<string> {
    const token = await this._token();
    await driveApi(token, `/files/${this._id}/permissions?fields=id`, this._api({
      method: "POST",
      body: { type: "anyone", role: normShareRole(role) },
    }));
    return `https://docs.google.com/spreadsheets/d/${this._id}/edit`;
  }

  /** Revoke public ("anyone with the link") access. */
  async unshare(): Promise<void> {
    const token = await this._token();
    const list = await driveApi(
      token,
      `/files/${this._id}/permissions?fields=permissions(id,type)`,
      this._api(),
    );
    const anyone = (list.permissions || []).find((p: { type?: string }) => p.type === "anyone");
    if (anyone) {
      await driveApi(token, `/files/${this._id}/permissions/${anyone.id}`, this._api({ method: "DELETE" }));
    }
  }

  /** The CSV-export URL (publicly fetchable once shared). Includes the tab gid once the
   *  manager has resolved it (so multi-tab spreadsheets export this tab, not the first). */
  get csvUrl(): string {
    const gid = this._gidCache.get(`${this._id}::${this._tab}`);
    return `https://docs.google.com/spreadsheets/d/${this._id}/export?format=csv` +
      (gid !== undefined ? `&gid=${gid}` : "");
  }
}

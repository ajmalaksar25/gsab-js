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
import { AccessPolicy, normalizeAccessPolicy } from "./policy";
import type { AccessPolicyOptions } from "./policy";
import { QueryBuilder } from "./query-builder";
import { validateStandardSchema } from "./standard-schema";
import type { InferStandardOutput, StandardSchemaV1 } from "./standard-schema";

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

export interface ReadOptions<TRow extends Row = Row> {
  /** Abort the underlying gviz read (used by watch()). */
  signal?: AbortSignal;
  /** Maximum rows to return after filtering/sorting/offset. `0` returns [] without a network read. */
  limit?: number;
  /** Rows to skip after filtering/sorting. */
  offset?: number;
  /** `"age"` ascending, `"-age"` descending, or an array of those terms. */
  sort?: string | readonly string[];
  /** Project only these fields (in the order given); a single field name is accepted too. */
  fields?: (keyof TRow & string) | readonly (keyof TRow & string)[];
}

export interface DeleteOptions {
  /** Required when the manager's AccessPolicy sets confirmDestructive. */
  confirm?: boolean;
}

export interface SheetManagerOptions {
  policy?: AccessPolicy | AccessPolicyOptions;
  /** Standard Schema validator used for writes and for parsing read rows. */
  validator?: StandardSchemaV1<any, any>;
  /** Alias for `validator` (matching the sheet() option name). */
  validate?: StandardSchemaV1<any, any>;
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

function isRecord(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function canonicalIdentity(value: unknown): string {
  if (value instanceof Date) return `date:${value.getTime()}`;
  if (Array.isArray(value)) return `array:[${value.map(canonicalIdentity).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `object:{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalIdentity(record[k])}`)
      .join(",")}}`;
  }
  return `${typeof value}:${JSON.stringify(value) ?? "undefined"}`;
}

function assertNonNegativeInteger(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new ValidationError(`${name} must be a non-negative integer.`);
  }
}

function compareCellValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  if (typeof a === "boolean" && typeof b === "boolean") return a === false ? -1 : 1;
  const sa = a instanceof Date ? a.toISOString() : String(a);
  const sb = b instanceof Date ? b.toISOString() : String(b);
  return sa < sb ? -1 : 1;
}

interface SortTerm {
  field: string;
  desc: boolean;
}

function normalizeSort(sort: string | readonly string[], schema?: Schema): SortTerm[] {
  const raw = Array.isArray(sort) ? [...sort] : [sort];
  return raw.map((term) => {
    if (typeof term !== "string" || !term || term === "-") {
      throw new ValidationError("sort entries must be field names, optionally prefixed with '-'.");
    }
    const desc = term.startsWith("-");
    const field = desc ? term.slice(1) : term;
    if (!field) throw new ValidationError("sort key '-' does not name a field.");
    if (schema && !schema.fields[field]) {
      throw new ValidationError(`Unknown sort field '${field}'. Fields: ${schema.fieldNames.join(", ")}.`);
    }
    return { field, desc };
  });
}

function sortRows(rows: Row[], terms: SortTerm[]): Row[] {
  return [...rows].sort((a, b) => {
    for (const { field, desc } of terms) {
      const av = a[field];
      const bv = b[field];
      if (valuesEqual(av, bv)) continue;
      const aNull = av === null || av === undefined;
      const bNull = bv === null || bv === undefined;
      // Nulls always sort last, including under descending keys.
      if (aNull || bNull) return aNull ? 1 : -1;
      const cmp = compareCellValues(av, bv);
      if (cmp) return desc ? -cmp : cmp;
    }
    return 0;
  });
}

function normalizeProjection(fields: string | readonly string[], schema?: Schema): string[] {
  const projection = Array.isArray(fields) ? [...fields] : typeof fields === "string" ? [fields] : undefined;
  if (!projection) {
    throw new ValidationError("fields must be a field name or an array of field names.");
  }
  for (const field of projection) {
    if (typeof field !== "string" || (schema && !schema.fields[field])) {
      throw new ValidationError(
        `Unknown projection field '${String(field)}'. Fields: ${schema ? schema.fieldNames.join(", ") : "(none)"}.`,
      );
    }
  }
  return projection;
}

function projectRows(rows: Row[], projection: readonly string[]): Row[] {
  return rows.map((row) => {
    const out: Row = {};
    for (const field of projection) out[field] = row[field];
    return out;
  });
}

/** Read / query / watch (over gviz, no auth on a public sheet) plus authenticated CRUD
 *  (create / insert / update / delete / upsert / share via the Sheets + Drive REST API). */
export class SheetManager<TRow extends Row = Row, TInsert extends Row = TRow> {
  connection: SheetConnection;
  schema?: Schema<TRow, TInsert>;
  /** The effective guardrail policy for this manager. */
  policy: AccessPolicy;
  /** Spreadsheet ids created by this manager; they are exempt from allowedSheets. */
  private _createdIds: Set<string> = new Set();
  private _gidCache = new Map<string, number>();
  private validator?: StandardSchemaV1<any, any>;

  constructor(
    connection: SheetConnection,
    schema?: Schema<TRow, TInsert>,
    opts: SheetManagerOptions | AccessPolicy = {},
  ) {
    this.connection = connection;
    this.schema = schema;
    const options = opts instanceof AccessPolicy ? { policy: opts } : opts;
    this.policy =
      normalizeAccessPolicy(options.policy) ?? normalizeAccessPolicy(connection.policy) ?? new AccessPolicy();
    this.validator = options.validator ?? options.validate;
  }

  /** Set/replace the Standard Schema validator and return this manager (used by withValidator()). */
  setValidator(validator: StandardSchemaV1<any, any>): this {
    this.validator = validator;
    return this;
  }

  private get _id(): string {
    if (!this.connection.spreadsheetId) {
      throw new ValidationError("No spreadsheet bound — call createSheet() or set a spreadsheetId.");
    }
    return this.connection.spreadsheetId;
  }

  /** Ensure a spreadsheet is bound and permitted by policy before any network call. */
  private _requireSheet(): string {
    const id = this._id;
    if (!this._createdIds.has(id)) this.policy.ensureSheetAllowed(id);
    return id;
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

  private _assertRecord(record: unknown, what: string): asserts record is Row {
    if (!isRecord(record)) throw new ValidationError(`${what} must be an object row.`);
  }

  private async _validateStandard(value: unknown, context: string): Promise<Row> {
    if (!this.validator) return value as Row;
    const parsed = await validateStandardSchema(this.validator, value, context);
    if (!isRecord(parsed)) {
      throw new ValidationError(`${context} validation failed: the validator output must be an object row.`);
    }
    return parsed;
  }

  /** Parse read rows through a configured Standard Schema validator. Internal (the query builder
   *  uses it); most callers should use read()/select(). */
  async _parseReadRows(rows: TRow[], context = "read row"): Promise<TRow[]> {
    if (!this.validator) return rows;
    const out: TRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      out.push((await this._validateStandard(rows[i], `${context} ${i + 1}`)) as TRow);
    }
    return out;
  }

  // --- reads (gviz — work on a public sheet with no auth) --------------------

  private async _readRows(filters: Filters<TRow> | undefined, opts: ReadOptions<TRow> = {}): Promise<Row[]> {
    assertNonNegativeInteger(opts.limit, "read limit");
    assertNonNegativeInteger(opts.offset, "read offset");
    // Validate every client-side read option before the network call, matching Python.
    const sortTerms = opts.sort !== undefined ? normalizeSort(opts.sort, this.schema) : [];
    const projection = opts.fields !== undefined ? normalizeProjection(opts.fields as string | readonly string[], this.schema) : undefined;
    this._requireSheet();
    if (opts.limit === 0) return [];

    const token = await this._token();
    const rows = await runGvizQuery(this._id, "SELECT *", {
      sheet: this.schema?.name,
      token,
      auth: this.connection.auth,
      dropUnlabeled: true,
      signal: opts.signal,
    });
    let typed = (await this._parseReadRows(coerceRows(rows, this.schema) as TRow[])) as Row[];
    if (filters) typed = typed.filter((r) => matchesFilters(r, filters as Record<string, unknown>, this.schema));
    if (sortTerms.length) typed = sortRows(typed, sortTerms);
    if (opts.offset) typed = typed.slice(opts.offset);
    if (opts.limit !== undefined) typed = typed.slice(0, opts.limit);
    if (projection !== undefined) typed = projectRows(typed, projection);
    return typed;
  }

  /** Read rows, optionally filtered client-side (`{field: value}` or `{field: {$op: value}}`).
   *  `opts` supports limit/offset/sort/fields projections plus the original abort signal. */
  async read<K extends keyof TRow & string>(
    filters: Filters<TRow> | undefined,
    opts: ReadOptions<TRow> & { fields: readonly K[] | K },
  ): Promise<Pick<TRow, K>[]>;
  async read(filters?: Filters<TRow>, opts?: ReadOptions<TRow>): Promise<TRow[]>;
  async read(filters?: Filters<TRow>, opts: ReadOptions<TRow> = {}): Promise<TRow[]> {
    const rows = await this._readRows(filters, opts);
    this.policy.emit({ op: "read", sheet_id: this._id, count: rows.length });
    return rows as TRow[];
  }

  /** Read one row by key value (default key: the schema primary key), or null when absent. */
  async get(keyValue: unknown, opts: { key?: string } = {}): Promise<TRow | null> {
    const key = opts.key ?? this.schema?.primaryKey ?? undefined;
    if (!key) {
      throw new ValidationError("get() needs a key — set a primaryKey on the schema or pass { key }.");
    }
    if (this.schema && !this.schema.fields[key]) {
      throw new ValidationError(`get() unknown key field '${key}'. Fields: ${this.schema.fieldNames.join(", ")}.`);
    }
    const rows = await this.read({ [key]: keyValue } as Filters<TRow>, { limit: 1 });
    return rows[0] ?? null;
  }

  /** Return the first row matching filters, or null. */
  async findOne(filters: Filters<TRow>): Promise<TRow | null> {
    const rows = await this.read(filters, { limit: 1 });
    return rows[0] ?? null;
  }

  /** Count rows matching filters (or every row when filters are omitted). */
  async count(filters?: Filters<TRow>): Promise<number> {
    const count = (await this._readRows(filters)).length;
    this.policy.emit({ op: "count", sheet_id: this._id, count });
    return count;
  }

  /** Return the spreadsheet column letter (A, B, …, AA) for a schema field. */
  column(fieldName: string): string {
    if (!this.schema) throw new ValidationError("column() needs a schema — schemaless sheets have no field order.");
    const index = this.schema.fieldNames.indexOf(fieldName);
    if (index === -1) {
      throw new ValidationError(`Unknown field: ${fieldName}. Fields: ${this.schema.fieldNames.join(", ")}.`);
    }
    return colLetter(index);
  }

  /** Start an injection-safe server-side query for the given schema fields (or SELECT * with none). */
  select(...fields: (keyof TRow & string)[]): QueryBuilder<TRow> {
    for (const field of fields) this.column(field); // fail fast on a misspelled field
    return new QueryBuilder<TRow>(this, fields as string[]);
  }

  /** Run a server-side gviz query (columns by letter, e.g. "SELECT A, D WHERE D = 'pro'"). */
  async query(sql: string, opts: ReadOptions = {}): Promise<Row[]> {
    this._requireSheet();
    const token = await this._token();
    const rows = await runGvizQuery(this._id, sql, { sheet: this.schema?.name, token, auth: this.connection.auth, signal: opts.signal });
    this.policy.emit({ op: "query", sheet_id: this._id, count: rows.length });
    return rows;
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

  private async _findSheetGid(token: string | null): Promise<number | undefined> {
    const cacheKey = `${this._id}::${this._tab}`;
    const cached = this._gidCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const meta = await sheetsApi(token, `/${this._id}?fields=sheets.properties(sheetId,title)`, this._api());
    const sheets: { properties?: { sheetId?: number; title?: string } }[] = meta.sheets || [];
    const match = sheets.find((s) => s.properties?.title === this._tab);
    const gid = match?.properties?.sheetId;
    if (gid !== undefined) this._gidCache.set(cacheKey, gid);
    return gid;
  }

  private async _sheetGid(token: string | null, refresh = false): Promise<number> {
    const cacheKey = `${this._id}::${this._tab}`;
    if (!refresh) {
      const cached = this._gidCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const meta = await sheetsApi(token, `/${this._id}?fields=sheets.properties(sheetId,title)`, this._api());
    const sheets: { properties?: { sheetId?: number; title?: string } }[] = meta.sheets || [];
    const match = sheets.find((s) => s.properties?.title === this._tab);
    if (match?.properties?.sheetId !== undefined) {
      const gid = match.properties.sheetId;
      this._gidCache.set(cacheKey, gid);
      return gid;
    }
    this._gidCache.delete(cacheKey);
    const titles = sheets.map((s) => s.properties?.title).filter(Boolean).join(", ") || "(none)";
    throw new NotFoundError(
      `Tab '${this._tab}' not found in the spreadsheet (available tabs: ${titles}). ` +
        "Check the schema name — the operation needs the exact tab.",
    );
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

  /** Enforce unique/primaryKey on update() using per-row effective patches (handles both
   *  uniform patches and row-specific Standard Schema validator transforms). */
  private _checkUpdateUnique(
    gridRows: { rowIndex: number; record: TRow }[],
    plannedByRow: Map<number, Row>,
  ): void {
    if (!this.schema?.uniqueFields.length) return;
    for (const field of this.schema.uniqueFields) {
      const counts = new Map<string, number>();
      const assignments: { rowIndex: number; canon: string; value: unknown }[] = [];
      for (const [rowIndex, patch] of plannedByRow) {
        if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
        const canon = this._canonUnique(field, patch[field]);
        if (canon == null) continue; // clearing an optional unique column is allowed
        counts.set(canon, (counts.get(canon) ?? 0) + 1);
        assignments.push({ rowIndex, canon, value: patch[field] });
      }
      for (const [canon, count] of counts) {
        if (count > 1) {
          throw new DuplicateKeyError(
            `Cannot set unique field '${field}' to the same value on ${count} rows (${canon}).`,
          );
        }
      }
      for (const { rowIndex, canon, value } of assignments) {
        for (const row of gridRows) {
          if (row.rowIndex === rowIndex) continue;
          const otherPatch = plannedByRow.get(row.rowIndex);
          const finalValue =
            otherPatch && Object.prototype.hasOwnProperty.call(otherPatch, field)
              ? otherPatch[field]
              : row.record[field];
          if (this._canonUnique(field, finalValue) === canon) {
            throw new DuplicateKeyError(
              `Duplicate value for unique field '${field}': ${JSON.stringify(value)}.`,
            );
          }
        }
      }
    }
  }

  /** Enforce EVERY unique/primaryKey field (including the lookup key, in case a validator
   *  transformed it) against post-upsert final row states. */
  private _checkBulkUpsertUnique(
    gridRows: { rowIndex: number; record: TRow }[],
    plans: {
      matches: { rowIndex: number; record: TRow }[];
      updates: Map<number, Row>;
      insert?: Row;
    }[],
  ): void {
    if (!this.schema?.uniqueFields.length) return;
    const fields = this.schema.uniqueFields;

    const updatesByRow = new Map<number, Row>();
    for (const plan of plans) {
      for (const [rowIndex, changes] of plan.updates) updatesByRow.set(rowIndex, changes);
    }

    const assignments: {
      field: string;
      canon: string;
      value: unknown;
      ownRows: Set<number>;
    }[] = [];
    for (const plan of plans) {
      for (const field of fields) {
        if (plan.insert) {
          if (!Object.prototype.hasOwnProperty.call(plan.insert, field)) continue;
          const value = plan.insert[field];
          const canon = this._canonUnique(field, value);
          if (canon == null) continue;
          assignments.push({ field, canon, value, ownRows: new Set() });
        } else {
          for (const match of plan.matches) {
            const changes = plan.updates.get(match.rowIndex);
            if (!changes || !Object.prototype.hasOwnProperty.call(changes, field)) continue;
            const value = changes[field];
            const canon = this._canonUnique(field, value);
            if (canon == null) continue;
            assignments.push({ field, canon, value, ownRows: new Set([match.rowIndex]) });
          }
        }
      }
    }

    for (const field of fields) {
      const fieldAssignments = assignments.filter((assignment) => assignment.field === field);
      const seen = new Set<string>();
      for (const assignment of fieldAssignments) {
        if (seen.has(assignment.canon)) {
          throw new DuplicateKeyError(
            `Duplicate value for unique field '${field}': ${JSON.stringify(assignment.value)} ` +
              "appears more than once in this batch.",
          );
        }
        seen.add(assignment.canon);
        for (const row of gridRows) {
          if (assignment.ownRows.has(row.rowIndex)) continue;
          const updating = updatesByRow.get(row.rowIndex);
          const finalValue =
            updating && Object.prototype.hasOwnProperty.call(updating, field) ? updating[field] : row.record[field];
          const canon = this._canonUnique(field, finalValue);
          if (canon !== null && canon === assignment.canon) {
            throw new DuplicateKeyError(
              `Duplicate value for unique field '${field}': ${JSON.stringify(assignment.value)} already exists.`,
            );
          }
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
    // Emit cells in sheet-column order, matching Python's schema-order writes. This keeps
    // batch payloads deterministic even when the caller's object keys were in another order.
    return headers
      .map((f, idx) => ({ f, idx }))
      .filter((c) => Object.prototype.hasOwnProperty.call(fields, c.f))
      .map((c) => ({
        range: `${this._qtab()}!${colLetter(c.idx)}${rowIndex}`,
        values: [[toCell(fields[c.f], this.schema?.fields[c.f]?.type ?? FieldType.STRING)]],
      }));
  }

  private async _writeSchemaHeaders(token: string | null): Promise<void> {
    if (!this.schema) return;
    const lastColumn = colLetter(Math.max(0, this.schema.fieldNames.length - 1));
    await sheetsApi(token, this._valuesUrl(`A1:${lastColumn}1`, "?valueInputOption=RAW"), this._api({
      method: "PUT",
      body: { values: [this.schema.fieldNames] },
    }));
  }

  // --- writes (authenticated) -----------------------------------------------

  /** Create the spreadsheet (tab named after the schema) and write its header row. Returns the id. */
  async createSheet(title: string): Promise<string> {
    this.policy.ensureWritable("create_sheet");
    const token = await this._token();
    const res = await sheetsApi(token, "", this._api({
      method: "POST",
      body: { properties: { title }, sheets: [{ properties: { title: this._tab } }] },
    }));
    this.connection.spreadsheetId = res.spreadsheetId;
    this._createdIds.add(res.spreadsheetId);
    this._gidCache.clear();
    const createdTabId = res.sheets?.[0]?.properties?.sheetId;
    if (createdTabId !== undefined) this._gidCache.set(`${res.spreadsheetId}::${this._tab}`, createdTabId);
    await this._writeSchemaHeaders(token);
    this.policy.emit({ op: "create_sheet", sheet_id: res.spreadsheetId, title });
    return res.spreadsheetId;
  }

  /** Append one row. Enforces `unique`/`primaryKey` (read-check-write); raises DuplicateKeyError. */
  async insert(data: TInsert): Promise<void> {
    await this.bulkInsert([data]);
  }

  /** Append many rows in one call; returns the count. Enforces `unique`/`primaryKey`. */
  async bulkInsert(records: TInsert[]): Promise<number> {
    this._requireSheet();
    this.policy.ensureWritable("insert");
    if (!records.length) return 0;
    const token = await this._token();
    const prepared: TInsert[] = [];
    for (let i = 0; i < records.length; i++) {
      const input = records[i];
      this._assertRecord(input, `bulkInsert() record ${i + 1}`);
      const withDefaults = (this.schema ? applyDefaults(this.schema, input) : { ...input }) as TInsert;
      if (this.schema) validateRecord(this.schema, withDefaults);
      const parsed = (await this._validateStandard(withDefaults, `insert record ${i + 1}`)) as TInsert;
      if (this.schema && this.validator) validateRecord(this.schema, parsed);
      prepared.push(parsed);
    }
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
    this.policy.emit({ op: "insert", sheet_id: this._id, count: prepared.length });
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
    this._requireSheet();
    this.policy.ensureWritable("update");
    this._assertRecord(updates, "update() updates");
    this._assertKnownFields(filters ?? {}, "update() filter");
    this._assertKnownFields(updates ?? {}, "update()");
    if (this.schema) validateRecord(this.schema, updates, true);
    const token = await this._token();
    const grid = await this._grid(token);
    const matches = grid.rows.filter((x) => matchesFilters(x.record, filters as Record<string, unknown>, this.schema));
    if (!matches.length) return 0;

    const writes: { range: string; values: (string | number | boolean)[][] }[] = [];
    const plannedByRow = new Map<number, Row>();
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      let writeUpdates = { ...updates } as Row;
      if (this.validator) {
        const merged = { ...match.record, ...updates };
        const parsed = await this._validateStandard(merged, `update row ${i + 1}`);
        writeUpdates = Object.fromEntries(
          Object.keys(updates)
            .filter((f) => f in parsed)
            .map((f) => [f, parsed[f]]),
        );
        if (this.schema) validateRecord(this.schema, writeUpdates, true);
      }
      plannedByRow.set(match.rowIndex, writeUpdates);
      writes.push(...this._cellWrites(grid.headers, match.rowIndex, writeUpdates as Partial<TInsert>));
    }
    this._checkUpdateUnique(grid.rows, plannedByRow);
    // Write only the changed cells (not the whole row) so concurrent edits to different
    // fields of the same row don't clobber each other.
    if (writes.length) await this._batchWrite(token, writes);
    this.policy.emit({ op: "update", sheet_id: this._id, count: matches.length });
    return matches.length;
  }

  /** Delete every row matching `filters`. Returns the number of rows deleted. */
  async delete(filters: Filters<TRow>, opts: DeleteOptions = {}): Promise<number> {
    if (!filters || Object.keys(filters).length === 0) {
      throw new ValidationError(
        "delete() needs at least one filter — an empty filter would delete every row.",
      );
    }
    this._requireSheet();
    this.policy.ensureWritable("delete");
    this.policy.ensureDestructiveOk("delete", opts.confirm);
    this._assertKnownFields(filters, "delete() filter");
    const token = await this._token();
    const grid = await this._grid(token);
    const matches = grid.rows.filter((x) => matchesFilters(x.record, filters as Record<string, unknown>, this.schema));
    if (!matches.length) return 0;
    // Always resolve the live tab gid before destructive row deletion so a tab
    // renamed/replaced in Google Sheets never deletes rows from the wrong tab.
    const gid = await this._sheetGid(token, true);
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
    this.policy.emit({ op: "delete", sheet_id: this._id, count: matches.length });
    return matches.length;
  }

  /** Insert, or update the row whose key matches (default key = the schema's primaryKey). */
  async upsert(data: TInsert, opts: { key?: string } = {}): Promise<"inserted" | "updated"> {
    const result = await this._bulkUpsert([data], opts, "upsert()", true);
    return result.updated ? "updated" : "inserted";
  }

  /** Insert-or-update many records keyed on `key` (default: the schema primary key). Reads once,
   *  then appends new rows and targeted per-cell updates in chunks. Last write wins per key. */
  async bulkUpsert(
    records: TInsert[],
    opts: { key?: string } = {},
  ): Promise<{ inserted: number; updated: number }> {
    return this._bulkUpsert(records, opts, "bulkUpsert()", false);
  }

  private async _bulkUpsert(
    records: TInsert[],
    opts: { key?: string },
    opLabel: string,
    firstOnly: boolean,
  ): Promise<{ inserted: number; updated: number }> {
    this._requireSheet();
    this.policy.ensureWritable("upsert");
    const key = opts.key ?? this.schema?.primaryKey ?? undefined;
    if (!key) {
      throw new ValidationError(
        `${opLabel} needs a key — set a primaryKey on the schema or pass { key }.`,
      );
    }
    if (this.schema && !this.schema.fields[key]) {
      throw new ValidationError(`${opLabel} unknown key field '${key}'. Fields: ${this.schema.fieldNames.join(", ")}.`);
    }
    if (!records.length) return { inserted: 0, updated: 0 };

    const keyType = this.schema?.fields[key]?.type;
    const deduped = new Map<string, { keyValue: unknown; record: TInsert }>();
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      this._assertRecord(record, `${opLabel} record ${i + 1}`);
      this._assertKnownFields(record, opLabel);
      const keyValue = record[key];
      if (keyValue == null || keyValue === "") {
        throw new ValidationError(`${opLabel} record ${i + 1} is missing its key field '${key}'.`);
      }
      // Validate every supplied record even when a later record with the same key wins.
      if (this.schema) validateRecord(this.schema, record, true);
      const typedKey = coerceValue(keyValue, keyType);
      deduped.set(canonicalIdentity(typedKey), { keyValue: typedKey, record });
    }

    const token = await this._token();
    const grid = await this._grid(token);
    const byKey = new Map<string, { rowIndex: number; record: TRow }[]>();
    for (const row of grid.rows) {
      const id = canonicalIdentity(row.record[key]);
      const list = byKey.get(id) ?? [];
      list.push(row);
      byKey.set(id, list);
    }

    const plans: {
      matches: { rowIndex: number; record: TRow }[];
      updates: Map<number, Row>;
      insert?: Row;
    }[] = [];
    const toAppend: TInsert[] = [];
    const updateData: { range: string; values: (string | number | boolean)[][] }[] = [];
    let updatedRows = 0;

    for (const [matchId, { record }] of deduped) {
      const allMatches = byKey.get(matchId) ?? [];
      const matches = firstOnly && allMatches.length ? [allMatches[0]] : allMatches;
      if (matches.length) {
        const updates = new Map<number, Row>();
        for (const match of matches) {
          let changes = { ...record } as Row;
          if (this.validator) {
            const parsed = await this._validateStandard(
              { ...match.record, ...record },
              `bulkUpsert update row ${match.rowIndex}`,
            );
            changes = Object.fromEntries(
              Object.keys(record)
                .filter((f) => f in parsed)
                .map((f) => [f, parsed[f]]),
            );
            if (this.schema) validateRecord(this.schema, changes, true);
          }
          updates.set(match.rowIndex, changes);
          updateData.push(...this._cellWrites(grid.headers, match.rowIndex, changes as Partial<TInsert>));
          updatedRows += 1;
        }
        plans.push({ matches, updates });
      } else {
        const prepared = (this.schema ? applyDefaults(this.schema, record) : { ...record }) as TInsert;
        if (this.schema) validateRecord(this.schema, prepared);
        const parsed = (await this._validateStandard(prepared, "bulkUpsert insert record")) as TInsert;
        if (this.schema && this.validator) validateRecord(this.schema, parsed);
        toAppend.push(parsed);
        plans.push({ matches, updates: new Map(), insert: { ...parsed } });
      }
    }

    this._checkBulkUpsertUnique(grid.rows, plans);
    // Apply addressed cell updates BEFORE row-inserting appends so a sheet with blank spacer
    // rows never shifts pending update coordinates.
    if (updateData.length) await this._batchWrite(token, updateData);
    if (toAppend.length) {
      await this._append(
        token,
        toAppend.map((r) => recordToRow(r, grid.headers, this.schema)),
      );
    }
    const result = { inserted: toAppend.length, updated: updatedRows };
    this.policy.emit({ op: "upsert", sheet_id: this._id, ...result });
    return result;
  }

  // --- tabs and spreadsheet lifecycle ----------------------------------------

  private async _addTab(token: string | null, op: string): Promise<number> {
    const columnCount = Math.max(26, (this.schema?.fieldNames.length ?? 0) + 2);
    const res = await sheetsApi(token, `/${this._id}:batchUpdate`, this._api({
      method: "POST",
      body: {
        requests: [
          { addSheet: { properties: { title: this._tab, gridProperties: { columnCount } } } },
        ],
      },
    }));
    let gid: number | undefined = res.replies?.[0]?.addSheet?.properties?.sheetId;
    if (gid !== undefined) {
      this._gidCache.set(`${this._id}::${this._tab}`, gid);
    }
    await this._writeSchemaHeaders(token);
    gid ??= await this._sheetGid(token);
    this.policy.emit({ op, sheet_id: this._id, tab: this._tab, tab_id: gid });
    return gid;
  }

  /** Add this manager's schema tab to the already-bound spreadsheet and write its headers.
   *  Returns the numeric tab sheetId. */
  async addTab(): Promise<number> {
    this._requireSheet();
    this.policy.ensureWritable("create_tab");
    const token = await this._token();
    return this._addTab(token, "create_tab");
  }

  /** Add this manager's tab only when it is absent; returns the numeric tab sheetId either way. */
  async ensureTab(): Promise<number> {
    this._requireSheet();
    this.policy.ensureWritable("create_tab");
    const token = await this._token();
    const existing = await this._findSheetGid(token);
    if (existing !== undefined) return existing;
    return this._addTab(token, "create_tab");
  }

  /** Rename the spreadsheet title (not the tab name). */
  async renameSheet(newTitle: string): Promise<void> {
    this._requireSheet();
    this.policy.ensureWritable("rename_sheet");
    if (typeof newTitle !== "string" || !newTitle.trim()) {
      throw new ValidationError("renameSheet() needs a non-empty spreadsheet title.");
    }
    const token = await this._token();
    await sheetsApi(token, `/${this._id}:batchUpdate`, this._api({
      method: "POST",
      body: {
        requests: [
          {
            updateSpreadsheetProperties: {
              properties: { title: newTitle },
              fields: "title",
            },
          },
        ],
      },
    }));
    this.policy.emit({ op: "rename_sheet", sheet_id: this._id, title: newTitle });
  }

  /** Delete the entire spreadsheet through Drive. If Drive deletion is unavailable because of
   *  scope/permission/configuration, clear this tab's data rows instead (the Python fallback). */
  async deleteSheet(opts: DeleteOptions = {}): Promise<void> {
    this._requireSheet();
    this.policy.ensureWritable("delete_sheet");
    this.policy.ensureDestructiveOk("delete_sheet", opts.confirm);
    const token = await this._token();
    const id = this._id;
    try {
      await driveApi(token, `/files/${id}?supportsAllDrives=true`, this._api({ method: "DELETE" }));
      this.policy.emit({ op: "delete_sheet", sheet_id: id });
    } catch (e) {
      const text = (e as Error).message.toLowerCase();
      const fallback =
        text.includes("accessnotconfigured") ||
        text.includes("has not been used") ||
        text.includes("insufficient") ||
        text.includes("scope") ||
        text.includes("access denied") ||
        text.includes("permission");
      if (!fallback) throw e;
      const lastColumn = this.schema ? colLetter(Math.max(0, this.schema.fieldNames.length - 1)) : "ZZ";
      await sheetsApi(token, this._valuesUrl(`A2:${lastColumn}`, ":clear"), this._api({ method: "POST", body: {} }));
      this.policy.emit({ op: "delete_sheet", sheet_id: id, fallback: "clear" });
    }
    this._createdIds.delete(id);
    this._gidCache.clear();
    this.connection.spreadsheetId = "";
  }

  // --- sharing (Drive) --------------------------------------------------------

  /** Make the sheet public (anyone with the link) and return its URL. */
  async share(role?: ShareRole): Promise<string> {
    this._requireSheet();
    this.policy.ensureWritable("share");
    const resolved = this.policy.resolveShareRole(role ?? null);
    const token = await this._token();
    await driveApi(token, `/files/${this._id}/permissions?fields=id`, this._api({
      method: "POST",
      body: { type: "anyone", role: resolved },
    }));
    const url = `https://docs.google.com/spreadsheets/d/${this._id}/edit`;
    this.policy.emit({ op: "share", sheet_id: this._id, role: resolved, url });
    return url;
  }

  /** Revoke public ("anyone with the link") access. */
  async unshare(): Promise<void> {
    this._requireSheet();
    this.policy.ensureWritable("unshare");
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
    this.policy.emit({ op: "unshare", sheet_id: this._id });
  }

  /** The CSV-export URL (publicly fetchable once shared). Includes the tab gid once the
   *  manager has resolved it (so multi-tab spreadsheets export this tab, not the first). */
  get csvUrl(): string {
    this._requireSheet();
    const gid = this._gidCache.get(`${this._id}::${this._tab}`);
    return `https://docs.google.com/spreadsheets/d/${this._id}/export?format=csv` +
      (gid !== undefined ? `&gid=${gid}` : "");
  }
}

/** Attach a Standard Schema validator to a manager. Writes are validated with
 *  `~standard.validate()` and read rows are parsed into the validator's output shape. */
export function withValidator<TRow extends Row, TInsert extends Row, V extends StandardSchemaV1<any, any>>(
  manager: SheetManager<TRow, TInsert>,
  validator: V,
): SheetManager<InferStandardOutput<V> extends Row ? InferStandardOutput<V> : Row, TInsert> {
  manager.setValidator(validator);
  return manager as unknown as SheetManager<InferStandardOutput<V> extends Row ? InferStandardOutput<V> : Row, TInsert>;
}

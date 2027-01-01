import { chartRequest, prepareChart, type ChartOptions } from "./charts";
import { coerceRows, coerceValue, recordToRow, rowToRecord, stableStringify, toFieldCell } from "./coerce";
import { diffKeepingUnchanged, rowKey } from "./diff";
import { ConflictError, EncryptionError, NotFoundError, ValidationError } from "./errors";
import { readGvizColumns, runGvizQuery } from "./gviz";
import type { GvizOptions } from "./gviz";
import { driveApi, sheetsApi } from "./rest";
import type { ApiOptions } from "./rest";
import { fieldEncryption } from "./encryption";
import { sleep } from "./util";
import { applyDefaults, validateRecord } from "./validate";
import type { SheetConnection } from "./connection";
import { FieldType } from "./schema";
import type { Schema } from "./schema";
import { AccessPolicy, normalizeAccessPolicy } from "./policy";
import type { AccessPolicyOptions } from "./policy";
import { QueryBuilder } from "./query-builder";
import { validateStandardSchema } from "./standard-schema";
import type { InferStandardOutput, StandardSchemaV1 } from "./standard-schema";
import {
  WRITE_CHUNK_SIZE,
  assertNonNegativeInteger,
  assertUniqueFinalStates,
  assertUniqueInsertValues,
  blankRow,
  chunks,
  colLetter,
  filterFields,
  hasCondition,
  isRecord,
  normalizeProjection,
  normalizeSort,
  projectRows,
  rowMatcher,
  sortRows,
} from "./rows";
import type { GridRow, Row, WrittenCell } from "./rows";

export type { Row } from "./rows";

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
} & {
  /** At least one of these must match, as well as the fields beside it. `[]` matches nothing. */
  $or?: readonly TypedFilters<TRow>[];
};

/** Client-side read/update/delete filters: every field must match, and `$or` takes a list of
 *  filters of which one must. Schemaless managers keep the original open
 *  `Record<string, unknown>` shape; a defineSchema()-typed manager restricts keys and
 *  operator values to the inferred row shape. */
export type Filters<TRow extends Row = Row> = string extends keyof TRow
  ? Record<string, unknown>
  : TypedFilters<TRow>;

export type UpsertInput<TInsert extends Row, TKey extends string = string> =
  | TInsert
  | (string extends TKey
      ? Partial<TInsert>
      : [TKey] extends [never]
        ? never
        : Partial<TInsert> & { [K in TKey & keyof TInsert]-?: NonNullable<TInsert[K]> });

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

export interface UpdateOptions<TRow extends Row = Row> {
  /** Every matching row must still have these values. Sheets cannot make the check and write atomic. */
  expect?: Partial<TRow>;
}

export interface DeleteOptions<TRow extends Row = Row> extends UpdateOptions<TRow> {
  /** Required when the manager's AccessPolicy sets confirmDestructive. */
  confirm?: boolean;
}

export interface SheetManagerOptions {
  /** Fernet key for encrypted fields (32 bytes encoded as URL-safe base64). */
  encryptionKey?: string;
  policy?: AccessPolicy | AccessPolicyOptions;
  /** Standard Schema validator used for writes and for parsing read rows. */
  validator?: StandardSchemaV1<any, any>;
  /** Alias for `validator` (matching the sheet() option name). */
  validate?: StandardSchemaV1<any, any>;
}

const FIRST_DATA_ROW = 2;
/** Google caps a spreadsheet at 10 million cells. */
const MAX_SHEET_ROWS = 10_000_000;

const UNLABELED_COLUMN = "";
const DEFAULT_TAB = "Sheet1";

type TabProperties = { sheetId?: number; title?: string };

type CellWrite = { range: string; values: WrittenCell[][] };

interface Grid<TRow extends Row> {
  gid?: number;
  headers: string[];
  rows: GridRow<TRow>[];
  usedColumns: number;
  headerOnly: boolean;
}

function keyIdentity(value: unknown): string {
  return typeof value === "number" ? String(value) : stableStringify(value);
}

/** Read / query / watch (over gviz, no auth on a public sheet) plus authenticated CRUD
 *  (create / insert / update / delete / upsert / share via the Sheets + Drive REST API). */
export class SheetManager<TRow extends Row = Row, TInsert extends Row = TRow, TKey extends string = string> {
  connection: SheetConnection;
  schema?: Schema<TRow, TInsert>;
  /** The effective guardrail policy for this manager. */
  policy: AccessPolicy;
  private _createdIds: Set<string> = new Set();
  private _gidCache = new Map<string, number>();
  private _schemalessTab?: string;
  #cipher?: ReturnType<typeof fieldEncryption>;
  readonly #encrypted: readonly string[];
  readonly _decodeQueryRows?: (rows: Row[]) => Promise<void>;
  private validator?: StandardSchemaV1<any, any>;

  constructor(
    connection: SheetConnection,
    schema?: Schema<TRow, TInsert, TKey>,
    opts: SheetManagerOptions | AccessPolicy = {},
  ) {
    this.connection = connection;
    this.schema = schema;
    const options = opts instanceof AccessPolicy ? { policy: opts } : opts;
    this.policy =
      normalizeAccessPolicy(options.policy) ?? normalizeAccessPolicy(connection.policy) ?? new AccessPolicy();
    this.validator = options.validator ?? options.validate;
    const encrypted = schema?.encryptedFields ?? [];
    this.#encrypted = encrypted;
    if (schema && encrypted.length) {
      const cipher = fieldEncryption(options.encryptionKey);
      this.#cipher = cipher;
      this._decodeQueryRows = async (rows) => {
        await cipher(rows, encrypted, "decrypt");
        coerceRows(rows, schema);
      };
    }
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

  private _requireSheet(): void {
    const id = this._id;
    if (!this._createdIds.has(id)) this.policy.ensureSheetAllowed(id);
  }

  private _ensureWritable(op: string): void {
    this._requireSheet();
    this.policy.ensureWritable(op);
    this._assertSameEncryption();
    this._assertSameFields();
  }

  /** Writes only know the fields a schema was defined with, so a later one would be lost without a word. */
  private _assertSameFields(): void {
    const { schema } = this;
    if (!schema) return;
    const { fields, fieldNames } = schema;
    // A compiled module used as `fields` also carries __esModule, which is not a definition.
    const added = Object.getOwnPropertyNames(fields).filter((n) => isRecord(fields[n]) && !fieldNames.includes(n));
    const removed = fieldNames.filter((n) => !fields[n]);
    if (added.length || removed.length) {
      throw new ValidationError(
        `The schema's fields changed after it was defined: ${[...added, ...removed].join(", ")}. ` +
          "Define the schema again with every field, then call .sheet() again.",
      );
    }
  }

  _assertSameEncryption(): void {
    if (stableStringify(this.schema?.encryptedFields ?? []) !== stableStringify(this.#encrypted)) {
      throw new EncryptionError("The schema's encrypted fields changed after this sheet was opened. Call .sheet() again.");
    }
  }

  private get _tab(): string {
    return this.schema?.name ?? this._schemalessTab ?? DEFAULT_TAB;
  }

  private get _newTabTitle(): string {
    return this.schema?.name ?? DEFAULT_TAB;
  }

  private get _urlGid(): number | undefined {
    const { spreadsheetId, urlTab } = this.connection;
    return urlTab?.spreadsheetId === spreadsheetId ? urlTab.gid : undefined;
  }

  private _gidKey(tab = this._tab): string {
    return `${this._id}::${tab}`;
  }

  /** Properties for a new tab. Sheets defaults to 26 columns, too few for a schema beyond Z. */
  private get _newTab(): object {
    const columnCount = Math.max(26, (this.schema?.fieldNames.length ?? 0) + 2);
    return { title: this._newTabTitle, gridProperties: { columnCount } };
  }

  private _range(cells?: string): string {
    const tab = `'${this._tab.replace(/'/g, "''")}'`;
    return cells ? `${tab}!${cells}` : tab;
  }

  private _valuesUrl(range: string, suffix = ""): string {
    return `/${this._id}/values/${encodeURIComponent(range)}${suffix}`;
  }

  private _sheets(path: string, opts?: ApiOptions): Promise<any> {
    return sheetsApi(this.connection.auth, path, opts);
  }

  private _drive(path: string, opts?: ApiOptions): Promise<any> {
    return driveApi(this.connection.auth, path, opts);
  }

  private _batchUpdate(requests: object[]): Promise<any> {
    return this._sheets(`/${this._id}:batchUpdate`, { method: "POST", body: { requests } });
  }

  private async _gvizOptions(opts: GvizOptions): Promise<GvizOptions> {
    const { auth } = this.connection;
    return { ...opts, sheet: this.schema?.name, gid: this._urlGid, token: await auth.getToken(), auth };
  }

  private async _gviz(sql: string, opts: GvizOptions): Promise<Row[]> {
    return runGvizQuery(this._id, sql, await this._gvizOptions(opts));
  }

  /** Read the current header names and column letters for query(). */
  async columns(signal?: AbortSignal): Promise<{ name: string; letter: string }[]> {
    this._requireSheet();
    return readGvizColumns(this._id, await this._gvizOptions({ signal }));
  }

  async _liveColumns(signal?: AbortSignal): Promise<(field: string) => string> {
    const columns = new Map((await this.columns(signal)).map(({ name, letter }) => [name, letter]));
    return (field) => {
      const letter = columns.get(field);
      if (letter) return letter;
      throw new NotFoundError(
        `Field '${field}' has no column in tab '${this._tab}' yet (live headers: ${[...columns.keys()].join(", ")}). ` +
          "The next write adds it.",
      );
    };
  }

  private _assertKnownFields(fields: string[], what: string): void {
    const { schema } = this;
    if (!schema) return;
    const unknown = fields.filter((f) => !schema.fieldNames.includes(f) || !schema.fields[f]);
    if (unknown.length) {
      throw new ValidationError(
        `${what} field(s) not in the schema: ${unknown.join(", ")}. ` +
          `Known fields: ${schema.fieldNames.join(", ")}.`,
      );
    }
  }

  private _assertRecord(record: unknown, what: string): asserts record is Row {
    if (!isRecord(record)) throw new ValidationError(`${what} must be an object row.`);
  }

  private _assertHasFilters(filters: Filters<TRow> | undefined, op: "update" | "delete"): void {
    if (!filters || !hasCondition(filters)) {
      throw new ValidationError(
        `${op}() needs a filter with a condition — this one would ${op} every row. ` +
          `Leave out blank conditions, or call ${op}All() to ${op} every row on purpose.`,
      );
    }
  }

  private _assertSchemaField(fieldName: string): asserts this is { schema: Schema<TRow, TInsert> } {
    if (!this.schema) throw new ValidationError("column() needs a schema — schemaless sheets have no field order.");
    if (!this.schema.fieldNames.includes(fieldName)) {
      throw new ValidationError(`Unknown field: ${fieldName}. Fields: ${this.schema.fieldNames.join(", ")}.`);
    }
  }

  private _resolveKey(label: string, opts: { key?: string }): string {
    const key = opts.key ?? this.schema?.primaryKey;
    if (!key) throw new ValidationError(`${label} needs a key — set a primaryKey on the schema or pass { key }.`);
    if (this.schema && !this.schema.fields[key]) {
      throw new ValidationError(`${label} unknown key field '${key}'. Fields: ${this.schema.fieldNames.join(", ")}.`);
    }
    return key;
  }

  private async _validateStandard(value: unknown, context: string): Promise<Row> {
    if (!this.validator) return value as Row;
    let parsed: unknown;
    try {
      parsed = await validateStandardSchema(this.validator, value, context);
    } catch (error) {
      if (this.#cipher) throw new ValidationError(`${context} validation failed.`);
      throw error;
    }
    if (!isRecord(parsed)) {
      throw new ValidationError(`${context} validation failed: the validator output must be an object row.`);
    }
    return parsed;
  }

  private async _prepareInsert(input: TInsert, context: string): Promise<TInsert> {
    const withDefaults = (this.schema ? applyDefaults(this.schema, input) : { ...input }) as TInsert;
    if (this.schema) validateRecord(this.schema, withDefaults);
    const parsed = (await this._validateStandard(withDefaults, context)) as TInsert;
    if (this.schema && this.validator) validateRecord(this.schema, parsed);
    return parsed;
  }

  private async _validatedPatch(base: Row, patch: Row, context: string): Promise<Row> {
    if (!this.validator) return { ...patch };
    const parsed = await this._validateStandard({ ...base, ...patch }, context);
    const changes = Object.fromEntries(
      Object.keys(patch)
        .filter((f) => f in parsed)
        .map((f) => [f, parsed[f]]),
    );
    if (this.schema) validateRecord(this.schema, changes, true);
    return changes;
  }

  async _parseReadRows(rows: Row[], context = "read row"): Promise<TRow[]> {
    if (this._decodeQueryRows) await this._decodeQueryRows(rows);
    else coerceRows(rows, this.schema);
    if (!this.validator) return rows as TRow[];
    const out: TRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      out.push((await this._validateStandard(rows[i], `${context} ${i + 1}`)) as TRow);
    }
    return out;
  }

  private async _readRows(filters: Filters<TRow> | undefined, opts: ReadOptions<TRow> = {}): Promise<Row[]> {
    if (filters && !this.validator) this._assertKnownFields(filterFields(filters), "read() filter");
    assertNonNegativeInteger(opts.limit, "read limit");
    assertNonNegativeInteger(opts.offset, "read offset");
    const sortTerms = opts.sort !== undefined ? normalizeSort(opts.sort, this.schema) : [];
    const projection = opts.fields !== undefined ? normalizeProjection(opts.fields, this.schema) : undefined;
    this._requireSheet();
    if (opts.limit === 0) return [];

    const wanted = (opts.offset ?? 0) + (opts.limit ?? Infinity);
    const mustSeeEveryRow = sortTerms.length > 0 || Object.keys(filters ?? {}).length > 0 || this.validator !== undefined;
    const raw = await this._gviz(mustSeeEveryRow || wanted > MAX_SHEET_ROWS ? "SELECT *" : `SELECT * LIMIT ${wanted}`, {
      dropUnlabeled: true,
      signal: opts.signal,
    });
    let rows: Row[] = await this._parseReadRows(raw);
    if (filters) rows = rows.filter(rowMatcher(filters, this.schema));
    if (sortTerms.length) rows = sortRows(rows, sortTerms);
    if (opts.offset) rows = rows.slice(opts.offset);
    if (opts.limit !== undefined) rows = rows.slice(0, opts.limit);
    return projection ? projectRows(rows, projection) : rows;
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
    const key = this._resolveKey("get()", opts);
    return this.findOne({ [key]: keyValue } as Filters<TRow>);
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
    this._assertSchemaField(fieldName);
    return colLetter(this.schema.fieldNames.indexOf(fieldName));
  }

  /** Start an injection-safe server-side query for the given schema fields (or SELECT * with none). */
  select(...fields: (keyof TRow & string)[]): QueryBuilder<TRow> {
    for (const field of fields) this._assertSchemaField(field);
    return new QueryBuilder<TRow>(this, fields);
  }

  /** Run a server-side gviz query (columns by letter, e.g. "SELECT A, D WHERE D = 'pro'"). */
  async query(sql: string, opts: ReadOptions = {}): Promise<Row[]> {
    this._requireSheet();
    const rows = await this._gviz(sql, { signal: opts.signal });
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
        if (signal?.aborted) return;
        throw e;
      }
      if (signal?.aborted) return;
      const current = new Map<unknown, TRow>(rows.map((r) => [rowKey(r, key, this.schema), r]));
      if (first) {
        if (emitInitial && current.size) {
          yield { added: [...current.values()], updated: [], removed: [] };
        }
      } else {
        const { added, updated, removed } = diffKeepingUnchanged(previous, current);
        if (added.length || updated.length || removed.length) {
          yield { added, updated: updated.map(([row]) => row), removed };
        }
      }
      previous = current;
      first = false;
      await sleep(interval, signal);
    }
  }

  private async _grid(range?: "1:1"): Promise<Grid<TRow>> {
    const tab = this.schema ? undefined : await this._findSchemalessTab();
    if (!this.schema) this._schemalessTab = tab?.title;
    const res = await this._sheets(
      this._valuesUrl(this._range(range), "?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING"),
    );
    const values: unknown[][] = res.values || [];
    const headers = blankRow(values[0]) ? [] : values[0].map(String);
    const names = headers.length ? headers : (this.schema?.fieldNames ?? []);
    const rows: GridRow<TRow>[] = [];
    const data = values.slice(1);
    if (this.#cipher && data.length) await this.#cipher(data, this._encryptedColumns(names), "decrypt");
    data.forEach((cells, i) => {
      if (blankRow(cells)) return;
      rows.push({ rowIndex: FIRST_DATA_ROW + i, record: rowToRecord(cells, names, this.schema) as TRow });
    });
    const usedColumns = values.reduce((w, cells) => Math.max(w, cells.length), 0);
    return { gid: tab?.sheetId, headers, rows, usedColumns, headerOnly: range !== undefined };
  }

  private async _ensureHeaders(grid: Grid<TRow>, records: Iterable<Row>): Promise<string[]> {
    const fields = this.schema?.fieldNames ?? [...records].flatMap((r) => Object.keys(r));
    const missing = [...new Set(fields)].filter((f) => !grid.headers.includes(f));
    if (!missing.length) return grid.headers;
    const start = grid.headers.length ? (grid.headerOnly ? await this._grid() : grid).usedColumns : 0;
    await this._writeHeaders(start, missing);
    return [...grid.headers, ...Array(start - grid.headers.length).fill(UNLABELED_COLUMN), ...missing];
  }

  private async _findSchemalessTab(): Promise<TabProperties | undefined> {
    const tabs = await this._tabs();
    const gid = this._urlGid;
    if (gid === undefined) return tabs[0];
    const tab = tabs.find((t) => t.sheetId === gid);
    if (tab) return tab;
    throw new NotFoundError(`The spreadsheet has no tab with the URL's gid ${gid}. Open the tab and copy its URL again.`);
  }

  private async _tabs(): Promise<TabProperties[]> {
    const meta = await this._sheets(`/${this._id}?fields=sheets.properties(sheetId,title)`);
    return (meta.sheets || []).map((s: { properties?: object }) => s.properties ?? {});
  }

  private async _lookupTab(tab = this._tab): Promise<{ gid?: number; titles: string[] }> {
    const tabs = await this._tabs();
    const gid = tabs.find((t) => t.title === tab)?.sheetId;
    if (gid === undefined) this._gidCache.delete(this._gidKey(tab));
    else this._gidCache.set(this._gidKey(tab), gid);
    return { gid, titles: tabs.flatMap((t) => (t.title ? [t.title] : [])) };
  }

  private async _liveSheetGid(tab = this._tab): Promise<number> {
    const { gid, titles } = await this._lookupTab(tab);
    if (gid !== undefined) return gid;
    throw new NotFoundError(
      `Tab '${tab}' not found in the spreadsheet (available tabs: ${titles.join(", ") || "(none)"}). ` +
        "Check the schema name — the operation needs the exact tab.",
    );
  }

  private _encryptedColumns(headers: string[]): number[] {
    return headers.flatMap((name, i) => this.#encrypted.includes(name) ? [i] : []);
  }

  private async _append(headers: string[], rows: WrittenCell[][]): Promise<void> {
    for (let values of chunks(rows, WRITE_CHUNK_SIZE)) {
      if (this.#cipher) {
        values = values.map((row) => row.slice());
        await this.#cipher(values, this._encryptedColumns(headers), "encrypt");
      }
      await this._sheets(
        this._valuesUrl(this._range("A1"), ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"),
        { method: "POST", body: { values } },
      );
    }
  }

  private async _batchWrite(data: CellWrite[]): Promise<void> {
    for (const chunk of chunks(data, WRITE_CHUNK_SIZE)) {
      await this._sheets(
        `/${this._id}/values:batchUpdate`,
        { method: "POST", body: { valueInputOption: "RAW", data: chunk } },
      );
    }
  }

  private async _writeUpdates(headers: string[], updatesByRow: ReadonlyMap<number, Row>): Promise<void> {
    const encrypted: WrittenCell[][] | undefined = this.#cipher ? [] : undefined;
    const data = [...updatesByRow].flatMap(([row, fields]) => this._cellWrites(headers, row, fields, encrypted));
    if (this.#cipher && encrypted?.length) await this.#cipher<number>(encrypted, [0], "encrypt");
    await this._batchWrite(data);
  }

  private _cellWrites(headers: string[], rowIndex: number, fields: Row, encrypted?: WrittenCell[][]): CellWrite[] {
    return headers.flatMap((field, column) => {
      if (!Object.hasOwn(fields, field)) return [];
      const cell = [toFieldCell(fields[field], this.schema?.fields[field])];
      if (this.#encrypted.includes(field)) encrypted?.push(cell);
      return [{ range: this._range(`${colLetter(column)}${rowIndex}`), values: [cell] }];
    });
  }

  private async _writeHeaders(start = 0, names = this.schema?.fieldNames): Promise<void> {
    if (!names?.length) return;
    const range = this._range(`${colLetter(start)}1:${colLetter(start + names.length - 1)}1`);
    await this._sheets(this._valuesUrl(range, "?valueInputOption=RAW"), { method: "PUT", body: { values: [names] } });
  }

  /** Create the spreadsheet (tab named after the schema) and write its header row. Returns the id. */
  async createSheet(title: string): Promise<string> {
    this.policy.ensureWritable("create_sheet");
    const res = await this._sheets("", {
      method: "POST",
      body: { properties: { title }, sheets: [{ properties: this._newTab }] },
    });
    this.connection.spreadsheetId = res.spreadsheetId;
    this._createdIds.add(res.spreadsheetId);
    this._gidCache.clear();
    this._schemalessTab = DEFAULT_TAB;
    const createdTabId = res.sheets?.[0]?.properties?.sheetId;
    if (createdTabId !== undefined) this._gidCache.set(this._gidKey(), createdTabId);
    await this._writeHeaders();
    this.policy.emit({ op: "create_sheet", sheet_id: res.spreadsheetId, title });
    return res.spreadsheetId;
  }

  /** Append one row and return it as read() would: every column, defaults filled in, values as the
   *  cells hold them. Enforces `unique`/`primaryKey` (read-check-write); raises DuplicateKeyError. */
  async insert(data: TInsert): Promise<TRow> {
    const { headers, cells } = await this._insert([data]);
    const row = rowToRecord(cells[0]!, headers, this.schema);
    delete row[UNLABELED_COLUMN];
    const alreadyWritten = row as TRow;
    if (!this.validator) return alreadyWritten;
    return this._validateStandard(row, "read row 1").catch(() => alreadyWritten) as Promise<TRow>;
  }

  /** Append many rows in one call; returns the count. Enforces `unique`/`primaryKey`. */
  async bulkInsert(records: TInsert[]): Promise<number> {
    return (await this._insert(records)).cells.length;
  }

  private async _insert(records: TInsert[]): Promise<{ headers: string[]; cells: WrittenCell[][] }> {
    this._ensureWritable("insert");
    if (!records.length) return { headers: [], cells: [] };
    const prepared: TInsert[] = [];
    for (let i = 0; i < records.length; i++) {
      const input = records[i];
      this._assertRecord(input, `bulkInsert() record ${i + 1}`);
      prepared.push(await this._prepareInsert(input, `insert record ${i + 1}`));
    }
    const unique = Boolean(this.schema?.uniqueFields.length);
    const grid = await this._grid(unique ? undefined : "1:1");
    assertUniqueInsertValues(grid.rows, prepared, this.schema);
    const headers = await this._ensureHeaders(grid, prepared);
    const cells = prepared.map((r) => recordToRow(r, headers, this.schema));
    await this._append(headers, cells);
    this.policy.emit({ op: "insert", sheet_id: this._id, count: prepared.length });
    return { headers, cells };
  }

  private async _matchingRows(filters: Filters<TRow>, expect?: Partial<TRow>) {
    let checks: { field: string; text: string }[] = [];
    const isJson = (field: string) => this.schema?.fields[field]?.type === FieldType.JSON;
    const asText = (field: string, value: unknown) =>
      stableStringify(value === "" && !isJson(field) ? null : value ?? null);
    if (expect !== undefined) {
      this._assertRecord(expect, "expect");
      const fields = Object.keys(expect);
      if (!fields.length) throw new ValidationError("expect needs at least one field to check.");
      if (!this.validator) this._assertKnownFields(fields, "expect");
      checks = fields.map((field) => {
        const value = expect[field];
        const typed = this.validator || isJson(field) ? value : coerceValue(value, this.schema?.fields[field]?.type);
        return { field, text: asText(field, typed) };
      });
    }
    const grid = await this._grid();
    const isMatch = rowMatcher(filters, this.schema);
    const matches = grid.rows.filter((x) => isMatch(x.record));
    if (checks.length) {
      const assertPresent = (row: Row) => {
        const unknown = checks.find(
          ({ field }) => !Object.hasOwn(row, field) && !this.schema?.fieldNames.includes(field) && !grid.headers.includes(field),
        );
        if (unknown) throw new ValidationError(`Unknown expect field '${unknown.field}'. Check the sheet headers.`);
      };
      if (!this.validator) assertPresent({});
      const conflicts: Row[] = [];
      for (const { rowIndex, record } of matches) {
        const seen = this.validator ? await this._validateStandard({ ...record }, `row ${rowIndex}`) : record;
        assertPresent(seen);
        if (checks.some(({ field, text }) => asText(field, seen[field]) !== text)) conflicts.push(seen);
      }
      if (conflicts.length) throw new ConflictError(conflicts);
    }
    return { grid, matches };
  }

  /** Update every row matching `filters` with `updates` (omitted fields keep their value).
   *  Returns the number of rows changed. */
  async update(filters: Filters<TRow>, updates: Partial<TInsert>, opts: UpdateOptions<TRow> = {}): Promise<number> {
    this._assertHasFilters(filters, "update");
    return this._update(filters, updates, opts.expect);
  }

  /** Update every row with `updates`. Returns the number of rows changed. */
  async updateAll(updates: Partial<TInsert>): Promise<number> {
    return this._update({} as Filters<TRow>, updates);
  }

  private async _update(filters: Filters<TRow>, updates: Partial<TInsert>, expect?: Partial<TRow>): Promise<number> {
    this._ensureWritable("update");
    this._assertRecord(updates, "update() updates");
    this._assertKnownFields(filterFields(filters), "update() filter");
    this._assertKnownFields(Object.keys(updates), "update()");
    if (this.schema) validateRecord(this.schema, updates, true);
    const { grid, matches } = await this._matchingRows(filters, expect);
    if (!matches.length) return 0;

    const updatesByRow = new Map<number, Row>();
    for (let i = 0; i < matches.length; i++) {
      const { rowIndex, record } = matches[i];
      updatesByRow.set(rowIndex, await this._validatedPatch(record, updates, `update row ${i + 1}`));
    }
    assertUniqueFinalStates({ schema: this.schema, rows: grid.rows, updatesByRow, operation: "update" });
    await this._writeUpdates(await this._ensureHeaders(grid, updatesByRow.values()), updatesByRow);
    this.policy.emit({ op: "update", sheet_id: this._id, count: matches.length });
    return matches.length;
  }

  /** Delete every row matching `filters`. Returns the number of rows deleted. */
  async delete(filters: Filters<TRow>, opts: DeleteOptions<TRow> = {}): Promise<number> {
    this._assertHasFilters(filters, "delete");
    return this._delete(filters, opts);
  }

  /** Delete every row, keeping the header. Returns the number of rows deleted. */
  async deleteAll(opts: Pick<DeleteOptions, "confirm"> = {}): Promise<number> {
    return this._delete({} as Filters<TRow>, opts);
  }

  private async _delete(filters: Filters<TRow>, opts: DeleteOptions<TRow>): Promise<number> {
    this._ensureWritable("delete");
    this.policy.ensureDestructiveOk("delete", opts.confirm);
    this._assertKnownFields(filterFields(filters), "delete() filter");
    const { matches } = await this._matchingRows(filters, opts.expect);
    if (!matches.length) return 0;
    const gid = await this._liveSheetGid();
    // Sheets applies batchUpdate requests in order, so delete bottom-up to keep lower indices valid.
    const ranges: { startIndex: number; endIndex: number }[] = [];
    for (const { rowIndex } of matches) {
      const last = ranges.at(-1);
      if (last?.endIndex === rowIndex - 1) last.endIndex = rowIndex;
      else ranges.push({ startIndex: rowIndex - 1, endIndex: rowIndex });
    }
    // Google refuses to delete every unfrozen row, so deleteAll() leaves a blank one.
    const spare = Object.keys(filters).length ? [] : [{ appendDimension: { sheetId: gid, dimension: "ROWS", length: 1 } }];
    await this._batchUpdate([
      ...spare,
      ...ranges.reverse().map((range) => ({ deleteDimension: { range: { sheetId: gid, dimension: "ROWS", ...range } } })),
    ]);
    this.policy.emit({ op: "delete", sheet_id: this._id, count: matches.length });
    return matches.length;
  }

  /** Insert, or update the row whose key matches (default key = the schema's primaryKey). */
  upsert<K extends keyof TInsert & string>(
    data: UpsertInput<TInsert, K>,
    opts: { key: K },
  ): Promise<"inserted" | "updated">;
  upsert(data: UpsertInput<TInsert, TKey>, opts?: { key?: string }): Promise<"inserted" | "updated">;
  async upsert(data: Partial<TInsert>, opts: { key?: string } = {}): Promise<"inserted" | "updated"> {
    const result = await this._upsertCore([data], opts, "upsert()", true);
    return result.updated ? "updated" : "inserted";
  }

  /** Insert-or-update many records keyed on `key` (default: the schema primary key). Reads once,
   *  then appends new rows and targeted per-cell updates in chunks. Last write wins per key. */
  bulkUpsert<K extends keyof TInsert & string>(
    records: UpsertInput<TInsert, K>[],
    opts: { key: K },
  ): Promise<{ inserted: number; updated: number }>;
  bulkUpsert(
    records: UpsertInput<TInsert, TKey>[],
    opts?: { key?: string },
  ): Promise<{ inserted: number; updated: number }>;
  async bulkUpsert(
    records: Partial<TInsert>[],
    opts: { key?: string } = {},
  ): Promise<{ inserted: number; updated: number }> {
    return this._upsertCore(records, opts, "bulkUpsert()", false);
  }

  private async _upsertCore(
    records: Partial<TInsert>[],
    opts: { key?: string },
    opLabel: string,
    firstMatchOnly: boolean,
  ): Promise<{ inserted: number; updated: number }> {
    this._ensureWritable("upsert");
    const key = this._resolveKey(opLabel, opts);
    if (!records.length) return { inserted: 0, updated: 0 };

    const keyType = this.schema?.fields[key]?.type;
    const deduped = new Map<string, Partial<TInsert>>();
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      this._assertRecord(record, `${opLabel} record ${i + 1}`);
      this._assertKnownFields(Object.keys(record), opLabel);
      const keyValue = record[key];
      if (keyValue == null || keyValue === "") {
        throw new ValidationError(`${opLabel} record ${i + 1} is missing its key field '${key}'.`);
      }
      if (this.schema) validateRecord(this.schema, record, true);
      deduped.set(keyIdentity(coerceValue(keyValue, keyType)), record);
    }

    const grid = await this._grid();
    const rowsByKey = new Map<string, GridRow<TRow>[]>();
    for (const row of grid.rows) {
      const id = keyIdentity(row.record[key]);
      const list = rowsByKey.get(id) ?? [];
      list.push(row);
      rowsByKey.set(id, list);
    }

    const updatesByRow = new Map<number, Row>();
    const toAppend: TInsert[] = [];
    for (const [id, record] of deduped) {
      const allMatches = rowsByKey.get(id) ?? [];
      const matches = firstMatchOnly ? allMatches.slice(0, 1) : allMatches;
      for (const { rowIndex, record: existing } of matches) {
        updatesByRow.set(rowIndex, await this._validatedPatch(existing, record, `bulkUpsert update row ${rowIndex}`));
      }
      if (!matches.length) toAppend.push(await this._prepareInsert(record as TInsert, "bulkUpsert insert record"));
    }

    assertUniqueFinalStates({ schema: this.schema, rows: grid.rows, updatesByRow, inserts: toAppend, operation: "upsert" });
    const headers = await this._ensureHeaders(grid, [...updatesByRow.values(), ...toAppend]);
    await this._writeUpdates(headers, updatesByRow);
    await this._append(headers, toAppend.map((r) => recordToRow(r, headers, this.schema)));
    const result = { inserted: toAppend.length, updated: updatesByRow.size };
    this.policy.emit({ op: "upsert", sheet_id: this._id, ...result });
    return result;
  }

  /** Embed a native chart in this tab and return its chart id. */
  async chart(options: ChartOptions<keyof TRow & string>): Promise<number> {
    this._ensureWritable("chart");
    const chart = prepareChart(options, this.schema);
    const grid = await this._grid();
    const gid = grid.gid ?? await this._liveSheetGid();
    const result = await this._batchUpdate([chartRequest(chart, gid, this._tab, grid)]);
    const chartId = result.replies[0].addChart.chart.chartId;
    this.policy.emit({ op: "chart", sheet_id: this._id, chart_id: chartId, kind: chart.kind });
    return chartId;
  }

  private async _addTab(): Promise<number> {
    const tab = this._newTabTitle;
    const res = await this._batchUpdate([{ addSheet: { properties: this._newTab } }]);
    let gid: number | undefined = res.replies?.[0]?.addSheet?.properties?.sheetId;
    if (gid !== undefined) this._gidCache.set(this._gidKey(tab), gid);
    await this._writeHeaders();
    gid ??= await this._liveSheetGid(tab);
    this.policy.emit({ op: "create_tab", sheet_id: this._id, tab, tab_id: gid });
    return gid;
  }

  /** Add this manager's schema tab to the already-bound spreadsheet and write its headers.
   *  Returns the numeric tab sheetId. */
  async addTab(): Promise<number> {
    this._ensureWritable("create_tab");
    return this._addTab();
  }

  /** Add this manager's tab when it is absent, or write its header when row 1 is empty; returns
   *  the numeric tab sheetId either way. */
  async ensureTab(): Promise<number> {
    this._ensureWritable("create_tab");
    if (!this.schema) return (await this._findSchemalessTab())?.sheetId ?? this._addTab();
    const cached = this._gidCache.get(this._gidKey());
    if (cached !== undefined) return cached;
    const { gid } = await this._lookupTab();
    if (gid === undefined) return this._addTab();
    if (!(await this._grid("1:1")).headers.length) await this._writeHeaders();
    return gid;
  }

  /** Rename the spreadsheet title (not the tab name). */
  async renameSheet(newTitle: string): Promise<void> {
    this._ensureWritable("rename_sheet");
    if (typeof newTitle !== "string" || !newTitle.trim()) {
      throw new ValidationError("renameSheet() needs a non-empty spreadsheet title.");
    }
    await this._batchUpdate([
      { updateSpreadsheetProperties: { properties: { title: newTitle }, fields: "title" } },
    ]);
    this.policy.emit({ op: "rename_sheet", sheet_id: this._id, title: newTitle });
  }

  /** Delete the entire spreadsheet through Drive. If Drive deletion is unavailable because of
   *  scope/permission/configuration, clear this tab's data rows instead (the Python fallback). */
  async deleteSheet(opts: Pick<DeleteOptions, "confirm"> = {}): Promise<void> {
    this._ensureWritable("delete_sheet");
    this.policy.ensureDestructiveOk("delete_sheet", opts.confirm);
    const id = this._id;
    try {
      await this._drive(`/files/${id}?supportsAllDrives=true`, { method: "DELETE" });
      this.policy.emit({ op: "delete_sheet", sheet_id: id });
    } catch (e) {
      const unavailable = /accessnotconfigured|has not been used|insufficient|scope|access denied|permission/i;
      if (!unavailable.test((e as Error).message)) throw e;
      const lastColumn = colLetter(Math.max((await this._grid()).usedColumns, this.schema?.fieldNames.length ?? 1) - 1);
      await this._sheets(this._valuesUrl(this._range(`A2:${lastColumn}`), ":clear"), { method: "POST", body: {} });
      this.policy.emit({ op: "delete_sheet", sheet_id: id, fallback: "clear" });
    }
    this._createdIds.delete(id);
    this._gidCache.clear();
    this.connection.spreadsheetId = "";
  }

  /** Make the sheet public (anyone with the link) and return its URL. */
  async share(role?: ShareRole): Promise<string> {
    this._ensureWritable("share");
    const resolved = this.policy.resolveShareRole(role ?? null);
    await this._drive(`/files/${this._id}/permissions?fields=id`, {
      method: "POST",
      body: { type: "anyone", role: resolved },
    });
    const url = `https://docs.google.com/spreadsheets/d/${this._id}/edit`;
    this.policy.emit({ op: "share", sheet_id: this._id, role: resolved, url });
    return url;
  }

  /** Revoke public ("anyone with the link") access. */
  async unshare(): Promise<void> {
    this._ensureWritable("unshare");
    const list = await this._drive(`/files/${this._id}/permissions?fields=permissions(id,type)`);
    const anyone = (list.permissions || []).find((p: { type?: string }) => p.type === "anyone");
    if (anyone) {
      await this._drive(`/files/${this._id}/permissions/${anyone.id}`, { method: "DELETE" });
    }
    this.policy.emit({ op: "unshare", sheet_id: this._id });
  }

  /** The CSV-export URL (publicly fetchable once shared). Includes the tab gid once the
   *  manager has resolved it (so multi-tab spreadsheets export this tab, not the first). */
  get csvUrl(): string {
    this._requireSheet();
    const resolved = this.schema || this._schemalessTab ? this._gidCache.get(this._gidKey()) : undefined;
    const gid = this.schema ? resolved : (this._urlGid ?? resolved);
    return `https://docs.google.com/spreadsheets/d/${this._id}/export?format=csv` +
      (gid !== undefined ? `&gid=${gid}` : "");
  }
}

/** Attach a Standard Schema validator to a manager. Writes are validated with
 *  `~standard.validate()` and read rows are parsed into the validator's output shape. */
export function withValidator<
  TRow extends Row,
  TInsert extends Row,
  V extends StandardSchemaV1<any, any>,
  TKey extends string = string,
>(
  manager: SheetManager<TRow, TInsert, TKey>,
  validator: V,
): SheetManager<InferStandardOutput<V> extends Row ? InferStandardOutput<V> : Row, TInsert, TKey> {
  return manager.setValidator(validator) as SheetManager<any, TInsert, TKey>;
}

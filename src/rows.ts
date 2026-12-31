import { coerceValue, equalTo, isPlainObject, valuesEqual } from "./coerce";
import { DuplicateKeyError, ValidationError } from "./errors";
import type { FieldTypeName, Schema } from "./schema";

export type Row = Record<string, unknown>;
export type WrittenCell = string | number | boolean;

export interface GridRow<TRow extends Row = Row> {
  rowIndex: number;
  record: TRow;
}

export function colLetter(index: number): string {
  let s = "";
  for (let n = index; n >= 0; n = Math.floor(n / 26) - 1) {
    s = String.fromCharCode(65 + (n % 26)) + s;
  }
  return s;
}

type Test = (value: any) => boolean;

function regexTest(pattern: unknown): Test {
  if (pattern == null) return () => false;
  let re: RegExp;
  try {
    re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
  } catch (e) {
    return (v) => {
      if (v == null) return false;
      throw new ValidationError(`Invalid $regex pattern ${JSON.stringify(String(pattern))}.`, { cause: e });
    };
  }
  return (v) => v != null && String(v).search(re) !== -1; // unlike test(), ignores a /g pattern's lastIndex
}

function anyOf(list: unknown[], type?: FieldTypeName): Test {
  const values = list.map((t) => coerceValue(t, type));
  const structured = values.filter((t) => Array.isArray(t) || isPlainObject(t)).map(equalTo);
  const others = new Set(values.filter((t) => !Number.isNaN(t))); // a Set, unlike ===, finds NaN
  return (v) => others.has(v) || structured.some((equals) => equals(v));
}

/** Each takes the operand once, as written in the filter, and returns the test to run on every cell. */
const OPERATORS: Record<string, (operand: any, type?: FieldTypeName) => Test> = {
  $eq: (t, type) => equalTo(coerceValue(t, type)),
  $ne: (t, type) => not(equalTo(coerceValue(t, type))),
  $gt: (t, type) => ordered(coerceValue(t, type), (v, x) => v > x),
  $gte: (t, type) => ordered(coerceValue(t, type), (v, x) => v >= x),
  $lt: (t, type) => ordered(coerceValue(t, type), (v, x) => v < x),
  $lte: (t, type) => ordered(coerceValue(t, type), (v, x) => v <= x),
  $in: (t, type) => (Array.isArray(t) ? anyOf(t, type) : () => false),
  $nin: (t, type) => (Array.isArray(t) ? not(anyOf(t, type)) : () => false),
  $contains: (t) => ordered(t == null ? null : String(t), (v, text) => String(v).includes(text)),
  $regex: regexTest,
};

function not(test: Test): Test {
  return (v) => !test(v);
}

/** Null on either side never matches. */
function ordered(operand: any, compare: (value: any, operand: any) => boolean): Test {
  return (v) => v != null && operand != null && compare(v, operand);
}

function isOperatorMap(cond: unknown): boolean {
  if (!cond || typeof cond !== "object" || Array.isArray(cond) || cond instanceof Date) return false;
  const keys = Object.keys(cond);
  return keys.length > 0 && keys.every((k) => k.startsWith("$"));
}

/** False when nothing in the filter narrows the rows, as in `{}` or `{ $or: [{}] }`. */
export function hasCondition(filters: object): boolean {
  return Object.entries(filters).some(
    ([field, cond]) => field !== "$or" || !Array.isArray(cond) || cond.every((f) => !isRecord(f) || hasCondition(f)),
  );
}

/** Every field name the filters use, including those inside `$or`. */
export function filterFields(filters: object): string[] {
  return Object.entries(filters).flatMap(([field, cond]) => {
    if (field !== "$or") return [field];
    return Array.isArray(cond) ? cond.filter(isRecord).flatMap(filterFields) : [];
  });
}

/** Prepare the filters once and return the test for one row. A bad operator or pattern throws only
 *  when a row reaches it. */
export function rowMatcher(filters: object, schema?: Schema): (record: Row) => boolean {
  const tests = Object.entries(filters).flatMap(([field, cond]): ((record: Row) => boolean)[] => {
    if (field === "$or") {
      const branches = Array.isArray(cond) ? cond.filter(isRecord).map((f) => rowMatcher(f, schema)) : [];
      return [(record) => branches.some((matches) => matches(record))];
    }
    const type = schema?.fields[field]?.type;
    const cellTests = isOperatorMap(cond)
      ? Object.entries(cond as Record<string, unknown>).map(([op, operand]) => operatorTest(op, operand, type))
      : [equalTo(coerceValue(cond, type))];
    return cellTests.map((test) => (record) => test(record[field]));
  });
  return (record) => tests.every((test) => test(record));
}

function operatorTest(op: string, operand: unknown, type?: FieldTypeName): Test {
  const prepare = OPERATORS[op];
  if (prepare) return prepare(operand, type);
  return () => {
    throw new ValidationError(`Unknown filter operator: ${op}.`);
  };
}

export function blankRow(cells: unknown[] | undefined): boolean {
  return !cells?.length || cells.every((c) => c === null || c === undefined || c === "");
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const WRITE_CHUNK_SIZE = 500;

export function isRecord(value: unknown): value is Row {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function canonicalIdentity(value: unknown): string {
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

export function assertNonNegativeInteger(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new ValidationError(`${name} must be a non-negative integer.`);
  }
}

function compareCellValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
  if (typeof a === "boolean" && typeof b === "boolean") return a === false ? -1 : 1;
  const sa = a instanceof Date ? a.toISOString() : String(a);
  const sb = b instanceof Date ? b.toISOString() : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

export interface SortTerm {
  field: string;
  desc: boolean;
}

export function normalizeSort(sort: string | readonly string[], schema?: Schema): SortTerm[] {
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

export function sortRows(rows: Row[], terms: SortTerm[]): Row[] {
  return [...rows].sort((a, b) => {
    for (const { field, desc } of terms) {
      const av = a[field];
      const bv = b[field];
      if (valuesEqual(av, bv)) continue;
      const aNull = av === null || av === undefined;
      const bNull = bv === null || bv === undefined;
      if (aNull || bNull) return aNull ? 1 : -1;
      const cmp = compareCellValues(av, bv);
      if (cmp) return desc ? -cmp : cmp;
    }
    return 0;
  });
}

export function normalizeProjection(fields: unknown, schema?: Schema): string[] {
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

export function projectRows(rows: Row[], projection: readonly string[]): Row[] {
  return rows.map((row) => {
    const out: Row = {};
    for (const field of projection) out[field] = row[field];
    return out;
  });
}

function canonicalUniqueValue(schema: Schema, field: string, value: unknown): string | null {
  if (value == null || value === "") return null;
  return JSON.stringify(coerceValue(value, schema.fields[field].type));
}

/** Which of the `wanted` canonical values the rows already hold in `field`. */
function takenValues(schema: Schema, field: string, rows: readonly GridRow[], wanted: { has(canon: string): boolean }): Set<string> {
  const taken = new Set<string>();
  for (const { record } of rows) {
    const canon = canonicalUniqueValue(schema, field, record[field]);
    if (canon != null && wanted.has(canon)) taken.add(canon);
  }
  return taken;
}

export function assertUniqueInsertValues(existing: readonly GridRow[], incoming: readonly Row[], schema?: Schema): void {
  if (!schema?.uniqueFields.length) return;
  for (const field of schema.uniqueFields) {
    const canons = incoming.map((record) => canonicalUniqueValue(schema, field, record[field]));
    const seen = takenValues(schema, field, existing, new Set(canons));
    canons.forEach((canon, i) => {
      if (canon == null) return;
      if (seen.has(canon)) {
        throw new DuplicateKeyError(
          `Duplicate value for unique field '${field}': ${JSON.stringify(incoming[i][field])}. Use upsert().`,
        );
      }
      seen.add(canon);
    });
  }
}

export function assertUniqueFinalStates(args: {
  schema?: Schema;
  rows: readonly GridRow[];
  updatesByRow: ReadonlyMap<number, Row>;
  inserts?: readonly Row[];
  operation: "update" | "upsert";
}): void {
  const { schema, rows, updatesByRow, inserts = [], operation } = args;
  if (!schema) return;

  for (const field of schema.uniqueFields) {
    const assigned = new Map<string, { count: number; value: unknown }>();
    for (const changes of [...inserts, ...updatesByRow.values()]) {
      if (!Object.hasOwn(changes, field)) continue;
      const canon = canonicalUniqueValue(schema, field, changes[field]);
      if (canon == null) continue;
      const entry = assigned.get(canon);
      if (entry) entry.count += 1;
      else assigned.set(canon, { count: 1, value: changes[field] });
    }
    if (!assigned.size) continue;

    for (const [canon, { count, value }] of assigned) {
      if (count > 1) {
        throw new DuplicateKeyError(
          operation === "upsert"
            ? `Duplicate value for unique field '${field}': ${JSON.stringify(value)} appears more than once in this batch.`
            : `Cannot set unique field '${field}' to the same value on ${count} rows (${canon}).`,
        );
      }
    }

    const keeping = rows.filter(({ rowIndex }) => {
      const changes = updatesByRow.get(rowIndex);
      return !changes || !Object.hasOwn(changes, field);
    });
    const taken = takenValues(schema, field, keeping, assigned);
    for (const [canon, { value }] of assigned) {
      if (taken.has(canon)) {
        throw new DuplicateKeyError(
          `Duplicate value for unique field '${field}': ${JSON.stringify(value)}` +
            (operation === "upsert" ? " already exists." : "."),
        );
      }
    }
  }
}

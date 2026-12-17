import { coerceValue, fromCell, valuesEqual } from "./coerce";
import { DuplicateKeyError, ValidationError } from "./errors";
import type { Schema } from "./schema";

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

/** Plain objects and Dates are compared by value; only an object whose keys are all operators
 *  is treated as an operator map. */
function isOperatorMap(cond: unknown): boolean {
  if (!cond || typeof cond !== "object" || Array.isArray(cond) || cond instanceof Date) return false;
  const keys = Object.keys(cond);
  return keys.length > 0 && keys.every((k) => k.startsWith("$"));
}

export function matchesFilters(record: Row, filters: Record<string, unknown>, schema?: Schema): boolean {
  for (const [field, cond] of Object.entries(filters)) {
    const type = schema?.fields[field]?.type;
    const actual = record[field];
    if (isOperatorMap(cond)) {
      for (const [op, target] of Object.entries(cond as Record<string, unknown>)) {
        const fn = OPERATORS[op];
        if (!fn) throw new ValidationError(`Unknown filter operator: ${op}.`);
        // Coerce comparison values to the field type so wire-format strings match typed cells.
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

export function rowKey(record: Row, key: string | undefined, schema?: Schema): unknown {
  if (key) return record[key];
  return JSON.stringify(schema ? schema.fieldNames.map((n) => record[n]) : record);
}

export function blankRow(cells: unknown[] | undefined): boolean {
  return !cells?.length || cells.every((c) => c === null || c === undefined || c === "");
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 500 rows/ranges per request stays well under Sheets URL and payload limits. */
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
  return sa < sb ? -1 : 1;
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
      // Nulls sort last under both ascending and descending keys.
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

export function canonicalUniqueValue(schema: Schema, field: string, value: unknown): string | null {
  if (value == null || value === "") return null;
  return JSON.stringify(fromCell(value, schema.fields[field].type));
}

export function assertUniqueInsertValues(existing: readonly Row[], incoming: readonly Row[], schema?: Schema): void {
  if (!schema?.uniqueFields.length) return;
  for (const field of schema.uniqueFields) {
    const seen = new Set<string>();
    for (const row of existing) {
      const key = canonicalUniqueValue(schema, field, row[field]);
      if (key != null) seen.add(key);
    }
    for (const record of incoming) {
      const key = canonicalUniqueValue(schema, field, record[field]);
      if (key == null) continue;
      if (seen.has(key)) {
        throw new DuplicateKeyError(
          `Duplicate value for unique field '${field}': ${JSON.stringify(record[field])}. Use upsert().`,
        );
      }
      seen.add(key);
    }
  }
}

interface UniqueAssignment {
  field: string;
  canon: string;
  value: unknown;
  ownRows: ReadonlySet<number>;
}

/** Validate only the rows a write touches against their post-write final state.
 *  Pre-existing duplicate values elsewhere in the sheet are left alone. */
export function assertUniqueFinalStates<TRow extends Row>(args: {
  schema?: Schema;
  rows: readonly GridRow<TRow>[];
  updatesByRow?: ReadonlyMap<number, Row>;
  inserts?: readonly Row[];
  operation?: "update" | "upsert";
}): void {
  const { schema, rows } = args;
  if (!schema?.uniqueFields.length) return;
  const updatesByRow = args.updatesByRow ?? new Map<number, Row>();
  const inserts = args.inserts ?? [];
  const assignments: UniqueAssignment[] = [];

  for (const field of schema.uniqueFields) {
    for (const insert of inserts) {
      if (!Object.prototype.hasOwnProperty.call(insert, field)) continue;
      const canon = canonicalUniqueValue(schema, field, insert[field]);
      if (canon != null) assignments.push({ field, canon, value: insert[field], ownRows: new Set() });
    }
    for (const [rowIndex, changes] of updatesByRow) {
      if (!Object.prototype.hasOwnProperty.call(changes, field)) continue;
      const canon = canonicalUniqueValue(schema, field, changes[field]);
      if (canon != null) assignments.push({ field, canon, value: changes[field], ownRows: new Set([rowIndex]) });
    }
  }

  for (const field of schema.uniqueFields) {
    const fieldAssignments = assignments.filter((assignment) => assignment.field === field);
    const counts = new Map<string, { count: number; value: unknown }>();
    for (const assignment of fieldAssignments) {
      const current = counts.get(assignment.canon) ?? { count: 0, value: assignment.value };
      current.count += 1;
      counts.set(assignment.canon, current);
    }
    for (const [canon, { count, value }] of counts) {
      if (count > 1) {
        throw new DuplicateKeyError(
          args.operation === "upsert"
            ? `Duplicate value for unique field '${field}': ${JSON.stringify(value)} appears more than once in this batch.`
            : `Cannot set unique field '${field}' to the same value on ${count} rows (${canon}).`,
        );
      }
    }

    for (const assignment of fieldAssignments) {
      for (const row of rows) {
        if (assignment.ownRows.has(row.rowIndex)) continue;
        const updating = updatesByRow.get(row.rowIndex);
        const finalValue =
          updating && Object.prototype.hasOwnProperty.call(updating, field) ? updating[field] : row.record[field];
        const canon = canonicalUniqueValue(schema, field, finalValue);
        if (canon !== null && canon === assignment.canon) {
          throw new DuplicateKeyError(
            `Duplicate value for unique field '${field}': ${JSON.stringify(assignment.value)}` +
              (args.operation === "upsert" ? " already exists." : "."),
          );
        }
      }
    }
  }
}

/** Value coercion between JS and Google Sheets cells, mirroring the Python FieldType round-trip.
 *
 *  Writes go out with valueInputOption=RAW, so a JS number/boolean lands as a typed cell
 *  (which keeps server-side gviz numeric/boolean filters working); JSON is stored as a string. */
import { FieldType } from "./schema";
import type { FieldTypeName, Schema } from "./schema";

const TRUTHY = new Set(["true", "1", "yes"]);
const FALSY = new Set(["false", "0", "no"]);

/** Convert a JS value to the cell value written to a sheet (RAW input). */
export function toCell(value: unknown, type: FieldTypeName): string | number | boolean {
  if (value === null || value === undefined) return "";
  switch (type) {
    case FieldType.INTEGER:
      return Math.trunc(Number(value));
    case FieldType.FLOAT:
      return Number(value);
    case FieldType.BOOLEAN:
      // A non-empty string is truthy in JS, so Boolean("false") is true — parse strings instead.
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      return TRUTHY.has(String(value).trim().toLowerCase());
    case FieldType.JSON:
      return JSON.stringify(value);
    case FieldType.DATE: {
      if (value instanceof Date) return value.toISOString().slice(0, 10);
      const s = String(value);
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
      const d = new Date(s);
      return Number.isNaN(d.getTime()) ? s : d.toISOString().slice(0, 10);
    }
    case FieldType.DATETIME:
      return value instanceof Date ? value.toISOString() : String(value);
    default:
      return String(value);
  }
}

/** Convert a cell value read back from a sheet to a typed JS value. */
export function fromCell(value: unknown, type: FieldTypeName): unknown {
  if (value === null || value === undefined || value === "") return null;
  switch (type) {
    case FieldType.INTEGER:
      return Math.trunc(Number(value));
    case FieldType.FLOAT:
      return Number(value);
    case FieldType.BOOLEAN: {
      if (typeof value === "boolean") return value;
      const s = String(value).trim().toLowerCase();
      if (TRUTHY.has(s)) return true;
      if (FALSY.has(s)) return false;
      return false;
    }
    case FieldType.JSON:
      if (typeof value !== "string") return value;
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    default:
      return String(value);
  }
}

/** Build a sheet row (array in header order) from a record, coercing each field. */
export function recordToRow(
  record: Record<string, unknown>,
  headers: string[],
  schema?: Schema,
): (string | number | boolean)[] {
  return headers.map((h) => {
    const type = schema?.fields[h]?.type ?? FieldType.STRING;
    return toCell(record[h], type);
  });
}

/** Build a record from a sheet row (array in header order), coercing each field by schema. */
export function rowToRecord(
  cells: unknown[],
  headers: string[],
  schema?: Schema,
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  headers.forEach((h, i) => {
    const type = schema?.fields[h]?.type ?? FieldType.STRING;
    record[h] = fromCell(cells[i], type);
  });
  return record;
}

/** Normalize an incoming filter/key value to the same typed form stored values carry, so a
 *  raw string "1" compares equal to a schema-coerced integer 1 (values often arrive as strings
 *  from LLM/MCP callers, URLs and forms). */
export function coerceValue(value: unknown, type: FieldTypeName | undefined): unknown {
  if (value === null || value === undefined) return value;
  return type ? fromCell(value, type) : value;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Stable stringify with sorted object keys, so {a:1,b:2} equals {b:2,a:1}. */
function stableStringify(v: unknown): string {
  if (isPlainObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(",")}}`;
  }
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v instanceof Date) return `Date(${v.getTime()})`;
  if (v instanceof RegExp) return `RegExp(${v.source})/${v.flags}`;
  return JSON.stringify(v) ?? "undefined";
}

/** Equality that deep-compares plain objects/arrays key-order-insensitively (JSON fields)
 *  and uses `===` for primitives and class instances. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if ((isPlainObject(a) && isPlainObject(b)) || (Array.isArray(a) && Array.isArray(b))) {
    return stableStringify(a) === stableStringify(b);
  }
  return a === b;
}

const GVIZ_DATE = /^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+),(\d+))?\)$/;

/** Parse gviz's "Date(YYYY,M,D[,H,Min,S])" literal (0-indexed month!) into an ISO string. */
function parseGvizDate(v: string): { date: string; datetime: string } | null {
  const m = v.match(GVIZ_DATE);
  if (!m) return null;
  const pad = (n: string | undefined) => String(Number(n ?? 0)).padStart(2, "0");
  const date = `${m[1]}-${pad(String(Number(m[2]) + 1))}-${pad(m[3])}`;
  const datetime = m[4] !== undefined ? `${date}T${pad(m[4])}:${pad(m[5])}:${pad(m[6])}` : `${date}T00:00:00`;
  return { date, datetime };
}

/** Re-type JSON/date/datetime fields on rows returned by the gviz read path, per schema. */
export function coerceRows(
  rows: Record<string, unknown>[],
  schema?: Schema,
): Record<string, unknown>[] {
  if (!schema) return rows;
  const jsonFields = schema.fieldNames.filter((n) => schema.fields[n].type === FieldType.JSON);
  const dateFields = schema.fieldNames.filter(
    (n) => schema.fields[n].type === FieldType.DATE || schema.fields[n].type === FieldType.DATETIME,
  );
  if (!jsonFields.length && !dateFields.length) return rows;
  for (const row of rows) {
    for (const f of jsonFields) {
      if (f in row) row[f] = fromCell(row[f], FieldType.JSON);
    }
    for (const f of dateFields) {
      const v = row[f];
      if (typeof v !== "string") continue;
      const parsed = parseGvizDate(v);
      if (!parsed) continue;
      row[f] = schema.fields[f].type === FieldType.DATE ? parsed.date : parsed.datetime;
    }
  }
  return rows;
}

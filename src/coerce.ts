import { FieldType } from "./schema";
import type { FieldTypeName, Schema } from "./schema";

const TRUTHY = new Set(["true", "1", "yes"]);
export const BOOLEAN_WORDS: ReadonlySet<string> = new Set([...TRUTHY, "false", "0", "no"]);

const word = (value: unknown): string => String(value).trim().toLowerCase();

function isoText(value: unknown): string {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : String(value);
}

/** Encode one value for a cell. Without a type (no schema) numbers and booleans stay as they are. */
export function toCell(value: unknown, type?: FieldTypeName): string | number | boolean {
  if (value === null || value === undefined) return "";
  switch (type) {
    case undefined:
      return typeof value === "number" || typeof value === "boolean" ? value : String(value);
    case FieldType.INTEGER:
      return Math.trunc(Number(value));
    case FieldType.FLOAT:
      return Number(value);
    case FieldType.BOOLEAN:
      if (typeof value === "boolean") return value;
      if (typeof value === "number") return value !== 0;
      return TRUTHY.has(word(value));
    case FieldType.JSON:
      return JSON.stringify(value);
    case FieldType.DATE:
      return isoText(value).replace(/^(\d{4}-\d{2}-\d{2}).*/, "$1");
    case FieldType.DATETIME:
      return isoText(value);
    default:
      return String(value);
  }
}

export function fromCell(value: unknown, type?: FieldTypeName): unknown {
  if (value === null || value === undefined || value === "") return null;
  switch (type) {
    case undefined:
      return value;
    case FieldType.INTEGER:
    case FieldType.FLOAT:
      return Number(value);
    case FieldType.BOOLEAN:
      return typeof value === "boolean" ? value : TRUTHY.has(word(value));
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

export function recordToRow(
  record: Record<string, unknown>,
  headers: string[],
  schema?: Schema,
): (string | number | boolean)[] {
  return headers.map((h) => toCell(record[h], schema?.fields[h]?.type));
}

export function rowToRecord(
  cells: unknown[],
  headers: string[],
  schema?: Schema,
): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  headers.forEach((h, i) => {
    record[h] = fromCell(cells[i], schema?.fields[h]?.type);
  });
  return record;
}

function convertible(value: unknown, type: FieldTypeName): boolean {
  if (value === "") return true; // reads as null
  if (type === FieldType.BOOLEAN) return BOOLEAN_WORDS.has(word(value));
  if (type !== FieldType.INTEGER && type !== FieldType.FLOAT) return true;
  return typeof value === "number" || (typeof value === "string" && value.trim() !== "");
}

/** Bring a filter or key value to the form a stored cell of this type decodes to. A value that
 *  can't be converted is returned as it is, and so equals no cell. */
export function coerceValue(value: unknown, type: FieldTypeName | undefined): unknown {
  if (value === null || value === undefined || !type || !convertible(value, type)) return value;
  return value instanceof Date ? toCell(value, type) : fromCell(value, type);
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Serialize a value the same way whatever the order of its object keys. */
export function stableStringify(v: unknown): string {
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

export function valuesEqual(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "object" && typeof b === "object" && equalTo(b)(a));
}

/** `valuesEqual` against one target many times, serializing the target only once. */
export function equalTo(target: unknown): (value: unknown) => boolean {
  const sameKind = Array.isArray(target) ? Array.isArray : isPlainObject(target) ? isPlainObject : undefined;
  if (!sameKind) return (value) => value === target;
  const text = stableStringify(target);
  return (value) => sameKind(value) && stableStringify(value) === text;
}

const GVIZ_DATE = /^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+),(\d+))?\)$/;

/** Parse gviz's "Date(YYYY,M,D[,H,Min,S])" literal (0-indexed month!) into an ISO string. */
function parseGvizDate(v: string): { date: string; datetime: string } | null {
  const m = v.match(GVIZ_DATE);
  if (!m) return null;
  const pad = (n: string | number | undefined) => String(Number(n ?? 0)).padStart(2, "0");
  const date = `${m[1]}-${pad(Number(m[2]) + 1)}-${pad(m[3])}`;
  const datetime = m[4] !== undefined ? `${date}T${pad(m[4])}:${pad(m[5])}:${pad(m[6])}` : `${date}T00:00:00`;
  return { date, datetime };
}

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

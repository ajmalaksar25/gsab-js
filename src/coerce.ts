import { FieldType } from "./schema";
import type { FieldTypeName, Schema } from "./schema";

const TRUTHY = new Set(["true", "1", "yes"]);
const FALSY = new Set(["false", "0", "no"]);

export function toCell(value: unknown, type: FieldTypeName): string | number | boolean {
  if (value === null || value === undefined) return "";
  switch (type) {
    case FieldType.INTEGER:
      return Math.trunc(Number(value));
    case FieldType.FLOAT:
      return Number(value);
    case FieldType.BOOLEAN:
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

export function coerceValue(value: unknown, type: FieldTypeName | undefined): unknown {
  if (value === null || value === undefined) return value;
  return type ? fromCell(value, type) : value;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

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

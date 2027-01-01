import { BOOLEAN_WORDS, isPlainObject } from "./coerce";
import { FieldType } from "./schema";
import type { Schema } from "./schema";
import { ValidationError } from "./errors";

function isMissing(v: unknown): boolean {
  return v === undefined || v === null || v === "";
}

function cloneDefault(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(cloneDefault);
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(v));
    for (const [k, val] of Object.entries(v)) out[k] = cloneDefault(val);
    return out;
  }
  if (v && typeof v === "object" && typeof structuredClone === "function") return structuredClone(v);
  return v;
}

export function applyDefaults(schema: Schema, record: Record<string, unknown>): Record<string, unknown> {
  const out = { ...record };
  for (const name of schema.fieldNames) {
    const f = schema.fields[name];
    if (isMissing(out[name]) && f.default !== undefined) {
      out[name] = typeof f.default === "function" ? f.default() : cloneDefault(f.default);
    }
  }
  return out;
}

function isJsonValue(v: unknown, seen = new Set<object>()): boolean {
  if (v === null) return true;
  if (typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (!(Array.isArray(v) || isPlainObject(v)) || seen.has(v)) return false;
  seen.add(v);
  const ok = (Array.isArray(v) ? v : Object.values(v)).every((x) => isJsonValue(x, seen));
  seen.delete(v);
  return ok;
}

function validYmd(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function isValidDateString(v: unknown, datetime: boolean): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  if (typeof v !== "string") return false;
  const dateOnly = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) return validYmd(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]));
  if (!datetime) return false;
  const dt = v.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/,
  );
  if (!dt) return false;
  if (!validYmd(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return false;
  const hour = Number(dt[4]);
  const minute = Number(dt[5]);
  const second = Number(dt[6] ?? 0);
  return hour < 24 && minute < 60 && second < 60 && !Number.isNaN(new Date(v).getTime());
}

function received(value: unknown, encrypted?: boolean): string {
  return encrypted ? "" : ` (got ${JSON.stringify(value)})`;
}

function fail(field: string, problem: string): never {
  throw new ValidationError(`Field '${field}' ${problem}.`);
}

export function validateRecord(
  schema: Schema,
  record: Record<string, unknown>,
  partial = false,
): void {
  for (const name of schema.fieldNames) {
    const f = schema.fields[name];
    const present = Object.hasOwn(record, name);
    const v = record[name];
    const numeric = f.type === FieldType.INTEGER || f.type === FieldType.FLOAT;
    const mandatory = f.required || f.primaryKey;
    if (isMissing(v)) {
      if (present && v === "" && numeric && !f.encrypted) fail(name, "must be a number (got an empty string)");
      if (mandatory && partial && present) fail(name, "is required and cannot be cleared");
      if (mandatory && !partial && f.default === undefined) fail(name, "is required");
      continue;
    }
    if (numeric) {
      if (typeof v !== "number" && typeof v !== "string") fail(name, `must be a number${received(v, f.encrypted)}`);
      if (typeof v === "string" && v.trim() === "") fail(name, "must be a number (got an empty string)");
      const n = Number(v);
      if (!Number.isFinite(n)) fail(name, `must be a finite number${received(v, f.encrypted)}`);
      if (f.type === FieldType.INTEGER && !Number.isInteger(n)) fail(name, `must be an integer${received(n, f.encrypted)}`);
      if (f.minValue !== undefined && n < f.minValue) fail(name, `must be >= ${f.minValue}${received(n, f.encrypted)}`);
      if (f.maxValue !== undefined && n > f.maxValue) fail(name, `must be <= ${f.maxValue}${received(n, f.encrypted)}`);
    } else if (f.type === FieldType.BOOLEAN) {
      const ok =
        typeof v === "boolean" ||
        (typeof v === "number" && (v === 0 || v === 1)) ||
        (typeof v === "string" && BOOLEAN_WORDS.has(v.trim().toLowerCase()));
      if (!ok) fail(name, `must be a boolean${received(v, f.encrypted)}`);
    } else if (f.type === FieldType.DATE || f.type === FieldType.DATETIME) {
      if (!isValidDateString(v, f.type === FieldType.DATETIME)) fail(name, `must be a valid ${f.type}${received(v, f.encrypted)}`);
    } else if (f.type === FieldType.JSON) {
      if (!isJsonValue(v)) fail(name, "must contain only JSON-serializable values");
    } else if (f.type === FieldType.STRING) {
      const s = String(v);
      if (f.minLength !== undefined && s.length < f.minLength) fail(name, `must be at least ${f.minLength} chars`);
      if (f.maxLength !== undefined && s.length > f.maxLength) fail(name, `must be at most ${f.maxLength} chars`);
      if (f.pattern !== undefined && !new RegExp(f.pattern).test(s)) fail(name, `does not match pattern ${f.pattern}`);
    }
  }
}

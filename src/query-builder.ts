/** Injection-safe server-side query construction over gviz.
 *
 *  Field names are never interpolated: they are translated through SheetManager.column().
 *  Values are emitted as typed, escaped Google Visualization Query Language literals. */
import { ValidationError } from "./errors";
import { FieldType } from "./schema";
import type { Row, SheetManager } from "./manager";

export type QueryOperator =
  | "="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "contains"
  | "starts_with"
  | "ends_with"
  | "in"
  | "is_null"
  | "is_not_null";

const OPERATORS = new Set<QueryOperator>([
  "=",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "contains",
  "starts_with",
  "ends_with",
  "in",
  "is_null",
  "is_not_null",
]);

function quoteString(value: string): string {
  // gviz escapes string content with backslashes, not SQL-style doubled quotes.
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function expandExponent(text: string): string {
  const match = text.match(/^(-?)(\d+(?:\.\d+)?)[eE]([+-]?\d+)$/);
  if (!match) return text;
  const [, sign, coefficient, exponentText] = match;
  const exponent = Number(exponentText);
  const [integer, fraction = ""] = coefficient.split(".");
  const digits = integer + fraction;
  const point = integer.length + exponent;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Format one JavaScript value as a safely escaped gviz literal. Strings escape both
 *  backslashes and quotes; non-finite numbers and unsupported objects are rejected
 *  rather than interpolated into a query. */
export function formatGvizLiteral(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return quoteString(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ValidationError("Cannot use NaN or infinity as a query literal.");
    // gviz numbers are decimal notation only — expand JavaScript exponent notation.
    return expandExponent(String(value));
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return `datetime ${quoteString(dateTime(value))}`;
  throw new ValidationError(
    `Unsupported query literal type ${Array.isArray(value) ? "array" : typeof value}. ` +
      "Use a string, number, boolean, Date, or null; arrays are valid only with 'in'.",
  );
}

function validDateParts(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new ValidationError("Invalid Date value in query.");
    return value.toISOString().slice(0, 10);
  }
  const text = String(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match || !validDateParts(Number(match[1]), Number(match[2]), Number(match[3]))) {
    throw new ValidationError(`Invalid date literal ${JSON.stringify(text)} — expected YYYY-MM-DD.`);
  }
  return text;
}

function dateTime(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new ValidationError("Invalid Date value in query.");
    return value.toISOString().slice(0, 19).replace("T", " ");
  }
  const text = String(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) {
    const parsed = new Date(text);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 19).replace("T", " ");
    throw new ValidationError(`Invalid datetime literal ${JSON.stringify(text)} — expected YYYY-MM-DD HH:MM:SS.`);
  }
  const [, y, mo, d, h, mi, sec = "00"] = match;
  if (
    !validDateParts(Number(y), Number(mo), Number(d)) ||
    Number(h) >= 24 ||
    Number(mi) >= 60 ||
    Number(sec) >= 60
  ) {
    throw new ValidationError(`Invalid datetime literal ${JSON.stringify(text)}.`);
  }
  return `${y}-${mo}-${d} ${h}:${mi}:${sec}`;
}

function primitiveLiteral(value: unknown): string {
  return formatGvizLiteral(value);
}

/** A chainable gviz query builder bound to one schema-typed sheet. */
export class QueryBuilder<TRow extends Row = Row> {
  private readonly manager: SheetManager<TRow, any>;
  private readonly fields: string[];
  private readonly wheres: string[] = [];
  private readonly orders: string[] = [];
  private rowLimit?: number;
  private rowOffset?: number;

  constructor(manager: SheetManager<TRow, any>, fields: readonly string[]) {
    this.manager = manager;
    this.fields = [...fields];
  }

  private literal(field: string, value: unknown): string {
    const type = this.manager.schema?.fields[field]?.type;
    if (type === FieldType.DATE) return `date ${quoteString(dateOnly(value))}`;
    if (type === FieldType.DATETIME) return `datetime ${quoteString(dateTime(value))}`;
    return primitiveLiteral(value);
  }

  /** Add one ANDed condition. `is_null` and `is_not_null` take no value. */
  where(field: keyof TRow & string, op: QueryOperator, value?: unknown): this {
    if (!OPERATORS.has(op)) throw new ValidationError(`Unknown query operator: ${op}.`);
    const column = this.manager.column(field);
    if (op === "is_null" || op === "is_not_null") {
      if (value !== undefined && value !== null) {
        throw new ValidationError(`${op} does not take a comparison value.`);
      }
      this.wheres.push(`${column} is ${op === "is_null" ? "" : "not "}null`);
      return this;
    }
    if (op === "in") {
      const values = Array.isArray(value) ? value : value instanceof Set ? [...value] : undefined;
      if (!values?.length) {
        throw new ValidationError(`where('${field}', 'in', value) needs a non-empty array or set.`);
      }
      // gviz has no IN operator; expand to ORed equality comparisons.
      this.wheres.push(`(${values.map((v) => `${column} = ${this.literal(field, v)}`).join(" OR ")})`);
      return this;
    }
    const sqlOp =
      op === "contains" ? "contains" : op === "starts_with" ? "starts with" : op === "ends_with" ? "ends with" : op;
    const literal =
      op === "contains" || op === "starts_with" || op === "ends_with"
        ? primitiveLiteral(String(value))
        : this.literal(field, value);
    this.wheres.push(`${column} ${sqlOp} ${literal}`);
    return this;
  }

  /** Append a sort term (ascending by default; pass true for descending). */
  orderBy(field: keyof TRow & string, desc = false): this {
    if (typeof desc !== "boolean") throw new ValidationError("Query orderBy desc must be a boolean.");
    this.orders.push(`${this.manager.column(field)}${desc ? " DESC" : ""}`);
    return this;
  }

  /** Limit rows returned. Must be a non-negative integer. */
  limit(n: number): this {
    if (!Number.isInteger(n) || n < 0) throw new ValidationError("Query limit must be a non-negative integer.");
    this.rowLimit = n;
    return this;
  }

  /** Skip rows before returning results. Must be a non-negative integer. */
  offset(n: number): this {
    if (!Number.isInteger(n) || n < 0) throw new ValidationError("Query offset must be a non-negative integer.");
    this.rowOffset = n;
    return this;
  }

  /** Render the injection-safe gviz SQL. */
  toSql(): string {
    const columns = this.fields.length ? this.fields.map((f) => this.manager.column(f)).join(", ") : "*";
    let sql = `SELECT ${columns}`;
    if (this.wheres.length) sql += ` WHERE ${this.wheres.join(" AND ")}`;
    if (this.orders.length) sql += ` ORDER BY ${this.orders.join(", ")}`;
    if (this.rowLimit !== undefined) sql += ` LIMIT ${this.rowLimit}`;
    if (this.rowOffset !== undefined) sql += ` OFFSET ${this.rowOffset}`;
    return sql;
  }

  /** Execute the query server-side and parse rows through the manager's validator when one is configured. */
  async run(opts: { signal?: AbortSignal } = {}): Promise<TRow[]> {
    const rows = (await this.manager.query(this.toSql(), opts)) as TRow[];
    return this.manager._parseReadRows(rows, "query row");
  }
}

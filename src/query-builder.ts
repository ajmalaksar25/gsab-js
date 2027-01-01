import { toCell } from "./coerce";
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

/** gviz string literals have no escape character: the value picks the quote that delimits it. */
function quoteString(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  throw new ValidationError(
    `A query can't contain text with both ' and " (${value}): Google's query language has no escape ` +
      "for it. Filter client-side with read() instead.",
  );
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

/** Format one JavaScript value as a safely escaped gviz literal. */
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

const TEXT_OPERATORS: Partial<Record<QueryOperator, string>> = {
  contains: "contains",
  starts_with: "starts with",
  ends_with: "ends with",
};

function nonNegativeInteger(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0) throw new ValidationError(`Query ${what} must be a non-negative integer.`);
  return n;
}

function isoString(value: Date): string {
  if (Number.isNaN(value.getTime())) throw new ValidationError("Invalid Date value in query.");
  return value.toISOString();
}

function dateTime(value: Date): string {
  return isoString(value).slice(0, 19).replace("T", " ");
}

type ColumnOf = (field: string) => string;
type Clause = (column: ColumnOf) => string;

/** A chainable gviz query builder bound to one schema-typed sheet. */
export class QueryBuilder<TRow extends Row = Row> {
  private readonly manager: SheetManager<TRow, any>;
  private readonly fields: string[];
  private readonly wheres: Clause[] = [];
  private readonly orders: Clause[] = [];
  private rowLimit?: number;
  private rowOffset?: number;

  constructor(manager: SheetManager<TRow, any>, fields: readonly string[]) {
    this.manager = manager;
    this.fields = [...fields];
  }

  private assertQueryable(field: string): void {
    this.manager.column(field);
    this.manager._assertSameEncryption();
    if (this.manager.schema?.fields[field]?.encrypted) {
      throw new ValidationError(`Google cannot filter or sort encrypted field '${field}'. Use read() instead.`);
    }
  }

  private literal(field: string, value: unknown): string {
    const type = this.manager.schema?.fields[field]?.type;
    const storedAsIsoText = type === FieldType.DATE || type === FieldType.DATETIME;
    if (!storedAsIsoText || !(typeof value === "string" || value instanceof Date)) return formatGvizLiteral(value);
    const spaceBeforeTime = /^(\S{10}) /;
    return formatGvizLiteral(String(toCell(value, type)).replace(spaceBeforeTime, "$1T"));
  }

  /** Add one ANDed condition. `is_null` and `is_not_null` take no value. */
  where(field: keyof TRow & string, op: QueryOperator, value?: unknown): this {
    if (!OPERATORS.has(op)) throw new ValidationError(`Unknown query operator: ${op}.`);
    this.assertQueryable(field);
    if (op === "is_null" || op === "is_not_null") {
      if (value !== undefined && value !== null) {
        throw new ValidationError(`${op} does not take a comparison value.`);
      }
      this.wheres.push((column) => `${column(field)} is ${op === "is_null" ? "" : "not "}null`);
      return this;
    }
    if (op === "in") {
      const values = Array.isArray(value) ? value : value instanceof Set ? [...value] : undefined;
      if (!values?.length) {
        throw new ValidationError(`where('${field}', 'in', value) needs a non-empty array or set.`);
      }
      // gviz has no IN operator; expand to ORed equality comparisons.
      const literals = values.map((v) => this.literal(field, v));
      this.wheres.push((column) => `(${literals.map((v) => `${column(field)} = ${v}`).join(" OR ")})`);
      return this;
    }
    const textOp = TEXT_OPERATORS[op];
    const literal = textOp ? formatGvizLiteral(String(value)) : this.literal(field, value);
    this.wheres.push((column) => `${column(field)} ${textOp ?? op} ${literal}`);
    return this;
  }

  /** Append a sort term (ascending by default; pass true for descending). */
  orderBy(field: keyof TRow & string, desc = false): this {
    if (typeof desc !== "boolean") throw new ValidationError("Query orderBy desc must be a boolean.");
    this.assertQueryable(field);
    this.orders.push((column) => `${column(field)}${desc ? " DESC" : ""}`);
    return this;
  }

  /** Limit rows returned. Must be a non-negative integer. */
  limit(n: number): this {
    this.rowLimit = nonNegativeInteger(n, "limit");
    return this;
  }

  /** Skip rows before returning results. Must be a non-negative integer. */
  offset(n: number): this {
    this.rowOffset = nonNegativeInteger(n, "offset");
    return this;
  }

  /** Render the injection-safe gviz SQL, with column letters in schema order. */
  toSql(): string {
    return this.render((field) => this.manager.column(field));
  }

  private render(column: ColumnOf): string {
    const columns = this.fields.map(column).join(", ") || "*";
    let sql = `SELECT ${columns}`;
    if (this.wheres.length) sql += ` WHERE ${this.wheres.map((where) => where(column)).join(" AND ")}`;
    if (this.orders.length) sql += ` ORDER BY ${this.orders.map((order) => order(column)).join(", ")}`;
    if (this.rowLimit !== undefined) sql += ` LIMIT ${this.rowLimit}`;
    if (this.rowOffset !== undefined) sql += ` OFFSET ${this.rowOffset}`;
    return sql;
  }

  /** Execute the query server-side against the live column order, and decode rows like read(). */
  async run(opts: { signal?: AbortSignal } = {}): Promise<TRow[]> {
    const namesColumns = this.fields.length || this.wheres.length || this.orders.length;
    const sql = namesColumns ? this.render(await this.manager._liveColumns(opts.signal)) : this.toSql();
    const rows = await this.manager.query(sql, opts);
    return this.manager._parseReadRows(rows, "query row");
  }
}

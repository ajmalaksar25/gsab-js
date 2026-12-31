import { isPlainObject } from "./coerce";
import type { Row } from "./rows";
import type { Schema } from "./schema";

export function rowKey(record: Row, key: string | undefined, schema?: Schema): unknown {
  if (key) return record[key];
  return JSON.stringify(schema ? schema.fieldNames.map((n) => record[n]) : record);
}

/** Whether two values serialize to the same JSON, without serializing the parts that match. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((isPlainObject(a) && isPlainObject(b)) || (Array.isArray(a) && Array.isArray(b))) {
    const names = Object.keys(a);
    const otherNames = Object.keys(b);
    const x = a as Row;
    const y = b as Row;
    if (names.length === otherNames.length && names.every((n, i) => n === otherNames[i] && sameJson(x[n], y[n]))) return true;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Compare two reads indexed by row key. In `next`, an unchanged row is replaced by its `previous` object. */
export function diffRows<TRow extends Row>(
  previous: ReadonlyMap<unknown, TRow>,
  next: Map<unknown, TRow>,
): { added: TRow[]; updated: [row: TRow, prev: TRow][]; removed: TRow[] } {
  const added: TRow[] = [];
  const updated: [row: TRow, prev: TRow][] = [];
  const removed: TRow[] = [];
  for (const [key, row] of next) {
    const prev = previous.get(key);
    if (!prev) added.push(row);
    else if (sameJson(row, prev)) next.set(key, prev);
    else updated.push([row, prev]);
  }
  for (const [key, row] of previous) if (!next.has(key)) removed.push(row);
  return { added, updated, removed };
}

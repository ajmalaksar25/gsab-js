/** gsab — Google Sheets as a Backend (JavaScript / TypeScript client).
 *
 *  No-auth public read tier (browser + Node):
 *      import { connect } from "gsab-js";
 *      const db = connect("https://docs.google.com/spreadsheets/d/<ID>/edit").sheet();
 *      const rows = await db.read({ plan: "pro" });
 *      const top  = await db.query("SELECT A, D ORDER BY D DESC LIMIT 10");
 *      for await (const change of db.watch()) console.log(change);
 */
export { SheetConnection, parseSheetId, PUBLIC } from "./connection";
export type { ConnectOptions, Credentials, SheetOptions } from "./connection";
export { gisAuth, refreshTokenAuth, serviceAccountAuth } from "./auth";
export type {
  GisAuthOptions,
  GisTokenClient,
  GisTokenResponse,
  RefreshTokenOptions,
  ServiceAccountAuthOptions,
  ServiceAccountKey,
} from "./auth";
export { SheetManager, withValidator } from "./manager";
export type { ChangeSet, WatchOptions, ReadOptions, DeleteOptions, Row, Filters, FilterOperators, ShareRole, SheetManagerOptions } from "./manager";
export { SheetCache, createCache } from "./cache";
export type { CacheOptions, CacheEvent } from "./cache";
export { Schema, FieldType, normalizeSchema, defineSchema } from "./schema";
export { AccessPolicy } from "./policy";
export type { AccessPolicyOptions, AccessPolicyJSON, CanonicalShareRole } from "./policy";
export { QueryBuilder, formatGvizLiteral } from "./query-builder";
export type { QueryOperator } from "./query-builder";
export { isStandardSchema, validateStandardSchema } from "./standard-schema";
export type {
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StandardSchemaV1Props,
  StandardSchemaV1Result,
  InferStandardInput,
  InferStandardOutput,
} from "./standard-schema";
export type {
  FieldDef,
  SchemaDef,
  FieldTypeName,
  InferRow,
  InferInsert,
  InferRowFields,
  InferInsertFields,
} from "./schema";
export {
  GSABError,
  AuthError,
  ConnectionError,
  NotFoundError,
  PermissionDeniedError,
  QuotaExceededError,
  ValidationError,
  DuplicateKeyError,
  APIError,
  PolicyError,
} from "./errors";

import { SheetConnection } from "./connection";
import type { ConnectOptions } from "./connection";

/** Open a connection to a spreadsheet.
 *  Pass a URL/id string for a public read, or `{spreadsheetId | url, auth}` for
 *  authenticated access. Call `.sheet(schema?)` on the result to get a SheetManager. */
export function connect(opts: string | ConnectOptions): SheetConnection {
  return new SheetConnection(opts);
}

/** Alias for `connect()` (familiar to supabase-js / convex users). */
export const createClient: typeof connect = connect;

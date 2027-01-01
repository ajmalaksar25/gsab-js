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
export type { ChartKind, ChartOptions } from "./charts";
export { SheetManager, withValidator } from "./manager";
export type { ChangeSet, WatchOptions, ReadOptions, UpdateOptions, DeleteOptions, Row, Filters, FilterOperators, ShareRole, SheetManagerOptions, UpsertInput } from "./manager";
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
  InferKey,
  InferRowFields,
  InferInsertFields,
} from "./schema";
export {
  GSABError,
  AuthError,
  EncryptionError,
  ConnectionError,
  NotFoundError,
  PermissionDeniedError,
  QuotaExceededError,
  ValidationError,
  DuplicateKeyError,
  ConflictError,
  APIError,
  PolicyError,
} from "./errors";

import { SheetConnection } from "./connection";
import type { ConnectOptions } from "./connection";

/** Open a spreadsheet connection from a URL/id or options. */
export function connect(opts: string | ConnectOptions): SheetConnection {
  return new SheetConnection(opts);
}

/** Alias for `connect()` (familiar to supabase-js / convex users). */
export const createClient: typeof connect = connect;

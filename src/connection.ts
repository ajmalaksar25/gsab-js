import { ValidationError } from "./errors";
import { SheetManager } from "./manager";
import type { Row } from "./manager";
import { normalizeAccessPolicy } from "./policy";
import type { AccessPolicy, AccessPolicyOptions } from "./policy";
import { normalizeSchema } from "./schema";
import type { InferInsert, InferRow, Schema, SchemaDef } from "./schema";
import type { InferStandardInput, InferStandardOutput, StandardSchemaV1 } from "./standard-schema";

/** Supplies a Google OAuth access token, or null for an unauthenticated public read.
 *  Browser (GIS) and Node (loopback) auth both implement this single interface. */
export interface Credentials {
  getToken(): Promise<string | null>;
  /** Drop any cached access token so the next getToken() refreshes it. Optional for
   *  stateless/public credentials; the REST layer uses it to retry once after a 401. */
  invalidate?(): void;
}

export const PUBLIC: Credentials = { getToken: async () => null };

/** Pull a spreadsheet id out of a full Google Sheets URL, or pass an id straight through. */
export function parseSheetId(urlOrId: string): string {
  // In a URL the id is the complete /d/<segment> path segment; otherwise the input is the id.
  const m = urlOrId.match(/\/d\/([^/?#]+)/);
  const id = m ? m[1] : urlOrId;
  if (!/^[a-zA-Z0-9-_]+$/.test(id)) {
    throw new ValidationError(
      `Invalid spreadsheet id ${JSON.stringify(id)}. Pass a bare spreadsheet id or a full Google Sheets URL.`,
    );
  }
  return id;
}

export interface ConnectOptions {
  spreadsheetId?: string;
  url?: string;
  auth?: Credentials | "public";
  /** Guardrails inherited by every sheet manager made from this connection. */
  policy?: AccessPolicy | AccessPolicyOptions;
}

export interface SheetOptions<V extends StandardSchemaV1<any, any> = StandardSchemaV1<any, any>> {
  /** Override the connection policy for this one manager. */
  policy?: AccessPolicy | AccessPolicyOptions;
  /** Standard Schema v1 validator for writes and typed/parsed reads. */
  validator?: V;
  /** Alias for `validator`. */
  validate?: V;
}

type ValidatedRow<V> = InferStandardOutput<V> extends Row ? InferStandardOutput<V> : Row;
type ValidatedInsert<S, V> = unknown extends InferStandardInput<V>
  ? InferInsert<S>
  : InferStandardInput<V> extends Row
    ? InferInsert<S> & InferStandardInput<V>
    : InferInsert<S>;

export class SheetConnection {
  spreadsheetId: string;
  auth: Credentials;
  policy?: AccessPolicy;

  constructor(opts: string | ConnectOptions) {
    if (typeof opts === "string") {
      this.spreadsheetId = parseSheetId(opts);
      this.auth = PUBLIC;
      return;
    }
    const raw = opts.spreadsheetId ?? opts.url;
    // No id/url is allowed when authenticated: createSheet() makes a new spreadsheet and
    // binds it. Read/query/etc. throw until then (see SheetManager).
    this.spreadsheetId = raw ? parseSheetId(raw) : "";
    this.auth = !opts.auth || opts.auth === "public" ? PUBLIC : opts.auth;
    this.policy = normalizeAccessPolicy(opts.policy);
  }

  getToken(): Promise<string | null> {
    return this.auth.getToken();
  }

  /** Bind a tab (optionally typed by a schema) and return a SheetManager. A schema
   *  created with defineSchema() carries its row type through reads and writes. */
  sheet<S extends Schema<any, any>, V extends StandardSchemaV1<any, any>>(
    schema: S,
    opts: SheetOptions<V> & { validator: V },
  ): SheetManager<ValidatedRow<V>, ValidatedInsert<S, V>>;
  sheet<S extends Schema<any, any>, V extends StandardSchemaV1<any, any>>(
    schema: S,
    opts: SheetOptions<V> & { validate: V },
  ): SheetManager<ValidatedRow<V>, ValidatedInsert<S, V>>;
  sheet<S extends Schema<any, any>>(schema: S, opts?: SheetOptions): SheetManager<InferRow<S>, InferInsert<S>>;
  sheet<TRow extends Row = Row, TInsert extends Row = TRow>(
    schema?: Schema<any, any> | SchemaDef,
    opts?: SheetOptions,
  ): SheetManager<TRow, TInsert>;
  sheet(schema?: Schema | SchemaDef, opts: SheetOptions = {}): SheetManager<any, any> {
    return new SheetManager(this, schema ? normalizeSchema(schema) : undefined, opts);
  }
}

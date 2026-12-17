import { ValidationError } from "./errors";
import { SheetManager } from "./manager";
import type { Row } from "./manager";
import { normalizeSchema } from "./schema";
import type { InferInsert, InferRow, Schema, SchemaDef } from "./schema";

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
}

export class SheetConnection {
  spreadsheetId: string;
  auth: Credentials;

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
  }

  getToken(): Promise<string | null> {
    return this.auth.getToken();
  }

  /** Bind a tab (optionally typed by a schema) and return a SheetManager. A schema
   *  created with defineSchema() carries its row type through reads and writes. */
  sheet<S extends Schema<any, any>>(schema: S): SheetManager<InferRow<S>, InferInsert<S>>;
  sheet<TRow extends Row = Row, TInsert extends Row = TRow>(
    schema?: Schema<any, any> | SchemaDef,
  ): SheetManager<TRow, TInsert>;
  sheet(schema?: Schema | SchemaDef): SheetManager<any, any> {
    return new SheetManager(this, schema ? normalizeSchema(schema) : undefined);
  }
}

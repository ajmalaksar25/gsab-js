import { ValidationError } from "./errors";

/** Column data types. Mirrors the Python FieldType. */
export const FieldType = {
  STRING: "string",
  INTEGER: "integer",
  FLOAT: "float",
  BOOLEAN: "boolean",
  DATE: "date",
  DATETIME: "datetime",
  JSON: "json",
} as const;

export type FieldTypeName = (typeof FieldType)[keyof typeof FieldType];

/** One column in a Schema. `primaryKey` implies required + unique and is the default
 *  key upsert()/watch() match on. */
export interface FieldDef {
  type: FieldTypeName;
  required?: boolean;
  unique?: boolean;
  primaryKey?: boolean;
  /** A value, or a function called once for each inserted row that lacks the field. */
  default?: unknown;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minValue?: number;
  maxValue?: number;
  encrypted?: boolean;
}

/** A tab definition: a name plus ordered columns (JS preserves object key order). */
export interface SchemaDef {
  name: string;
  fields: Record<string, FieldDef>;
}

type FieldValueMap = {
  string: string;
  date: string;
  datetime: string;
  integer: number;
  float: number;
  boolean: boolean;
  json: unknown;
};

type ValueOf<F> = F extends { type: infer T }
  ? T extends keyof FieldValueMap
    ? FieldValueMap[T]
    : unknown
  : unknown;

type IsRequiredField<F> = F extends { primaryKey: true }
  ? true
  : F extends { required: true }
    ? true
    : F extends { default: unknown }
      ? true
      : false;

type IsDefaultedField<F> = F extends { default: unknown } ? true : false;

type IsRequiredInsertField<F> = IsDefaultedField<F> extends true
  ? false
  : F extends { primaryKey: true }
    ? true
    : F extends { required: true }
      ? true
      : false;

type InsertValue<F> = IsRequiredField<F> extends true ? ValueOf<F> : ValueOf<F> | null;

/** Row shape inferred from a defineSchema() fields object. */
export type InferRowFields<TFields extends Record<string, FieldDef>> = {
  [K in keyof TFields as IsRequiredField<TFields[K]> extends true ? K : never]: ValueOf<TFields[K]>;
} & {
  [K in keyof TFields as IsRequiredField<TFields[K]> extends true ? never : K]: ValueOf<TFields[K]> | null;
};

/** Insert shape inferred from a defineSchema() fields object: required/primary-key fields
 *  are required unless they carry a default; optional fields may be omitted or null. */
export type InferInsertFields<TFields extends Record<string, FieldDef>> = {
  [K in keyof TFields as IsRequiredInsertField<TFields[K]> extends true ? K : never]: ValueOf<TFields[K]>;
} & {
  [K in keyof TFields as IsRequiredInsertField<TFields[K]> extends true ? never : K]?: InsertValue<TFields[K]>;
};

/** The row type carried by a Schema returned from defineSchema() (plain Schema/records stay Row). */
export type InferRow<S> = S extends Schema<infer TRow, infer _TInsert> ? TRow : Record<string, unknown>;

/** The accepted insert/update row type carried by a Schema returned from defineSchema(). */
export type InferInsert<S> = S extends Schema<infer _TRow, infer TInsert> ? TInsert : Record<string, unknown>;

/** The name of the primary-key field carried by a Schema returned from defineSchema(). */
export type InferKey<S> = S extends Schema<infer _TRow, infer _TInsert, infer TKey> ? TKey : string;

type PrimaryKeyOf<TFields> = {
  [K in keyof TFields]: TFields[K] extends { primaryKey: true } ? K : never;
}[keyof TFields] & string;

export class Schema<
  TRow extends Record<string, unknown> = Record<string, unknown>,
  _TInsert extends Record<string, unknown> = TRow,
  _TKey extends string = string,
> {
  name: string;
  fields: Record<string, FieldDef>;
  fieldNames: string[];
  primaryKey: string | null;
  uniqueFields: string[];

  constructor(def: SchemaDef) {
    this.name = def.name;
    this.fields = def.fields;
    this.fieldNames = Object.keys(def.fields);
    const encrypted = this.fieldNames.filter((n) => def.fields[n].encrypted);
    if (encrypted.length) {
      throw new ValidationError(
        `Field encryption is not yet supported in gsab-js (field(s): ${encrypted.join(", ")}). ` +
          "Remove `encrypted: true` or use the Python gsab package, which implements encryption. " +
          "Writing encrypted fields as plaintext would expose sensitive data.",
      );
    }
    const pks = this.fieldNames.filter((n) => def.fields[n].primaryKey);
    if (pks.length > 1) {
      throw new ValidationError(`A schema can have at most one primaryKey (got ${pks.join(", ")}).`);
    }
    this.primaryKey = pks[0] ?? null;
    this.uniqueFields = this.fieldNames.filter(
      (n) => def.fields[n].unique || def.fields[n].primaryKey,
    );
  }
}

/** Define a schema with compile-time row and insert inference. */
export function defineSchema<const TFields extends Record<string, FieldDef>>(def: {
  name: string;
  fields: TFields;
}): Schema<InferRowFields<TFields>, InferInsertFields<TFields>, PrimaryKeyOf<TFields>> {
  return new Schema(def) as Schema<InferRowFields<TFields>, InferInsertFields<TFields>, PrimaryKeyOf<TFields>>;
}

export function normalizeSchema(s: Schema | SchemaDef): Schema {
  return s instanceof Schema ? s : new Schema(s);
}

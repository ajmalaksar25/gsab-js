/** Zero-dependency structural typing for Standard Schema v1.
 *
 *  Zod, Valibot, ArkType and other validation libraries implement this small interface;
 *  gsab-js only reads the shape, so no validation package is bundled or required. */
import { ValidationError } from "./errors";

export interface StandardSchemaV1Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export interface StandardSchemaV1Success<Output> {
  readonly value: Output;
  readonly issues?: undefined;
}

export interface StandardSchemaV1Failure {
  readonly issues: readonly StandardSchemaV1Issue[];
}

export type StandardSchemaV1Result<Output> =
  | StandardSchemaV1Success<Output>
  | StandardSchemaV1Failure;

export interface StandardSchemaV1Props<Input, Output> {
  readonly version: 1;
  readonly vendor: string;
  readonly validate: (value: unknown) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
  readonly types?: {
    readonly input: Input;
    readonly output: Output;
  } | undefined;
}

/** The Standard Schema v1 interface (https://standardschema.dev), declared structurally. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>;
}

export type InferStandardInput<S> = S extends StandardSchemaV1<infer Input, infer _Output> ? Input : never;
export type InferStandardOutput<S> = S extends StandardSchemaV1<infer _Input, infer Output> ? Output : never;

/** Narrow an unknown value to a Standard Schema v1 validator. */
export function isStandardSchema(value: unknown): value is StandardSchemaV1<any, any> {
  if (!value || typeof value !== "object") return false;
  const standard = (value as StandardSchemaV1)["~standard"];
  return Boolean(
    standard &&
      typeof standard === "object" &&
      standard.version === 1 &&
      typeof standard.vendor === "string" &&
      typeof standard.validate === "function",
  );
}

function pathText(path: StandardSchemaV1Issue["path"]): string {
  if (!path?.length) return "";
  const parts = path.map((part) =>
    part !== null && typeof part === "object" && "key" in part ? part.key : part,
  );
  return parts.map(String).join(".");
}

/** Validate one value with a Standard Schema validator, mapping issues to ValidationError.
 *  The parsed/transformed output is returned on success. Sync and async validators are both
 *  supported. */
export async function validateStandardSchema<Output>(
  validator: StandardSchemaV1<any, Output>,
  value: unknown,
  context = "value",
): Promise<Output> {
  if (!isStandardSchema(validator)) {
    throw new ValidationError(`${context}: expected a Standard Schema v1 validator.`);
  }
  let result: StandardSchemaV1Result<Output>;
  try {
    result = await validator["~standard"].validate(value);
  } catch (e) {
    throw new ValidationError(`${context} validation failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if ("issues" in result && result.issues?.length) {
    const details = result.issues
      .map((issue) => {
        const at = pathText(issue.path);
        return at ? `${at}: ${issue.message}` : issue.message;
      })
      .join("; ");
    throw new ValidationError(`${context} validation failed: ${details || "invalid value"}.`);
  }
  if (!("value" in result)) {
    throw new ValidationError(`${context} validation failed: the validator returned neither value nor issues.`);
  }
  return result.value;
}

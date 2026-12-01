import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

export type SchemaIssue = {
  path: string;
  message: string;
};

export function validateSchema<T extends TSchema>(
  schema: T,
  value: unknown,
): { ok: true; value: Static<T> } | { ok: false; issues: SchemaIssue[] } {
  if (Check(schema, value)) {
    return { ok: true, value: value as Static<T> };
  }
  const issues = Errors(schema, value).map((error) => ({
    path: error.instancePath || "/",
    message: error.message,
  }));
  return { ok: false, issues };
}

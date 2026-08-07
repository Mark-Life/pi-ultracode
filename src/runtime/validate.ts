/**
 * Minimal, dependency-free JSON Schema validator.
 *
 * Supports the subset ultracode schemas actually use: object/array/string/
 * number/integer/boolean/null, `required`, `properties`, `items`, `enum`,
 * and `additionalProperties: false`. Not a full Draft validator — enough to
 * catch shape drift in structured agent output.
 */

import type { JsonSchema } from "./types.ts";

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

const typeOf = (v: unknown): string => {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
};

const matchesType = (value: unknown, type: string): boolean => {
  switch (type) {
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number";
    case "object":
      return typeOf(value) === "object";
    default:
      return typeOf(value) === type;
  }
};

const check = (value: unknown, schema: JsonSchema, path: string, errors: string[]): void => {
  const type = schema.type;
  if (typeof type === "string" && !matchesType(value, type)) {
    errors.push(`${path || "value"}: expected ${type}, got ${typeOf(value)}`);
    return;
  }
  if (Array.isArray(type) && !type.some((t) => typeof t === "string" && matchesType(value, t))) {
    errors.push(`${path || "value"}: expected one of ${type.join("|")}, got ${typeOf(value)}`);
    return;
  }

  const enumValues = schema.enum;
  if (Array.isArray(enumValues) && !enumValues.some((e) => e === value)) {
    errors.push(`${path || "value"}: ${JSON.stringify(value)} not in enum ${JSON.stringify(enumValues)}`);
  }

  if (typeOf(value) === "object") {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties as Record<string, JsonSchema> | undefined) ?? {};
    const required = (schema.required as string[] | undefined) ?? [];
    for (const key of required) {
      if (!(key in obj)) errors.push(`${path}${path ? "." : ""}${key}: required`);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${path}${path ? "." : ""}${key}: unexpected property`);
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) check(obj[key], sub, `${path}${path ? "." : ""}${key}`, errors);
    }
  }

  if (typeOf(value) === "array" && schema.items && typeof schema.items === "object") {
    const items = schema.items as JsonSchema;
    (value as unknown[]).forEach((el, i) => check(el, items, `${path}[${i}]`, errors));
  }
};

/** Validate `value` against `schema`. Returns ok or a list of error strings. */
export const validate = (value: unknown, schema: JsonSchema): ValidationResult => {
  const errors: string[] = [];
  check(value, schema, "", errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
};

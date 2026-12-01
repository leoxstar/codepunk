import { parse as smolParse, stringify as smolStringify } from "smol-toml";

export type TomlPrimitive = string | number | boolean;
export type TomlValue =
  TomlPrimitive | TomlPrimitive[] | TomlTable | TomlTable[];

export interface TomlTable {
  [key: string]: TomlValue;
}

function isTomlTable(value: TomlValue): value is TomlTable {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class TomlError extends Error {
  readonly line: number;

  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`);
    this.name = "TomlError";
    this.line = line;
  }
}

function normalizeParsed(value: unknown, line: number): TomlValue {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return [];
    }
    const items = value.map((entry) => normalizeParsed(entry, line));
    const allTables = items.every(isTomlTable);
    if (allTables) {
      return items as TomlTable[];
    }
    const allPrimitives = items.every(
      (entry) =>
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean",
    );
    if (allPrimitives) {
      return items as TomlPrimitive[];
    }
    throw new TomlError("unsupported nested array value", line);
  }
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) {
      return value.toISOString();
    }
    const table: TomlTable = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      table[k] = normalizeParsed(v, line);
    }
    return table;
  }
  throw new TomlError("unsupported TOML value", line);
}

export function parseToml(content: string): TomlTable {
  try {
    const parsed = smolParse(content);
    return normalizeParsed(parsed, 1) as TomlTable;
  } catch (error) {
    if (error instanceof TomlError) {
      throw error;
    }
    const err = error as { message?: string; line?: number };
    const line = typeof err.line === "number" && err.line > 0 ? err.line : 1;
    const message =
      typeof err.message === "string" && err.message.length > 0
        ? err.message
        : "invalid TOML";
    throw new TomlError(message, line);
  }
}

export function flattenToml(
  table: TomlTable,
  prefix = "",
): Map<string, TomlValue> {
  const output = new Map<string, TomlValue>();
  for (const [key, value] of Object.entries(table)) {
    const dotted = prefix.length === 0 ? key : `${prefix}.${key}`;
    if (isTomlTable(value)) {
      for (const [nested, nestedValue] of flattenToml(value, dotted)) {
        output.set(nested, nestedValue);
      }
    } else {
      output.set(dotted, value);
    }
  }
  return output;
}

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function stringifyToml(table: Record<string, unknown>): string {
  return smolStringify(table);
}

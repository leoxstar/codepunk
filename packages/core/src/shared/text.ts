import { minimatch } from "minimatch";

export const APPROX_CHARS_PER_TOKEN = 4;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Match a simple `*` / `?` wildcard pattern against an entire string (where
 * `*` may cross `/` boundaries, such as `provider/*` or `*sonnet*`).
 */
export function globMatches(pattern: string, value: string): boolean {
  const sentinel = "\u0001";
  return minimatch(
    value.replaceAll("/", sentinel),
    pattern.replaceAll("/", sentinel),
    {
      dot: true,
      nobrace: true,
      noext: true,
      nocase: false,
    },
  );
}

export function estimateTextTokens(value: string): number {
  return Math.ceil(value.length / APPROX_CHARS_PER_TOKEN);
}

export function shortHash(
  value: string | null | undefined,
  length = 12,
): string {
  if (!value) {
    return "none";
  }
  const stripped = value.startsWith("sha256:") ? value.slice(7) : value;
  return stripped.slice(0, length);
}

export function extractContentText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .map((part) => {
      if (
        part !== null &&
        typeof part === "object" &&
        "text" in part &&
        typeof part.text === "string"
      ) {
        return part.text;
      }
      return "";
    })
    .join("");
}

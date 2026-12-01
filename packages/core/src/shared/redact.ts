import { normalizeAbsolute } from "../platform/path.ts";
import { escapeRegExp } from "./text.ts";

export interface SecretReplacement {
  readonly pattern: RegExp;
  readonly replacement: string;
}

export const SECRET_REPLACEMENTS: readonly SecretReplacement[] = [
  {
    pattern:
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern:
      /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/gu,
    replacement: "[REDACTED_JWT]",
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gu,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    pattern: /(authorization|proxy-authorization)\s*:\s*[^\n]+/giu,
    replacement: "$1: [REDACTED_HEADER]",
  },
  {
    pattern: /\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/gu,
    replacement: "[REDACTED_TOKEN]",
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/gu,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/gu,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern:
      /\b(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|password|secret)\b\s*[:=]\s*["']?[^"'\s]{8,}/giu,
    replacement: "$1=[REDACTED_SECRET]",
  },
];

export const SECRET_DETECTION_PATTERNS: readonly RegExp[] = [
  /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|password|secret)\b\s*[:=]\s*\S{8,}/iu,
  /\bsk-[A-Za-z0-9_-]{16,}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/u,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/u,
];

export function containsSecret(content: string): boolean {
  return SECRET_DETECTION_PATTERNS.some((pattern) => pattern.test(content));
}

export function redactSecrets(
  value: string,
  options: {
    readonly home?: string | undefined;
    readonly homePlaceholder?: string | undefined;
    readonly redactHomeSubpath?: boolean | undefined;
    readonly style?: "preview" | "export" | undefined;
  } = {},
): { text: string; count: number } {
  let text = value;
  let count = 0;

  if (options.home !== undefined && options.home.length > 1) {
    const placeholder = options.homePlaceholder ?? "~";
    if (options.redactHomeSubpath === true) {
      const homePattern = new RegExp(
        `${escapeRegExp(options.home)}(?:[/\\\\][^\\s"']*)?`,
        "gu",
      );
      const before = text;
      text = text.replace(homePattern, placeholder);
      if (text !== before) {
        count += 1;
      }
    } else {
      const normalized = normalizeAbsolute(options.home);
      const before = text;
      text = text.replaceAll(normalized, placeholder);
      if (options.home !== normalized) {
        text = text.replaceAll(options.home, placeholder);
      }
      if (text !== before) {
        count += 1;
      }
    }
  }

  const replacements: readonly SecretReplacement[] =
    options.style === "export"
      ? [
          SECRET_REPLACEMENTS[0]!,
          SECRET_REPLACEMENTS[1]!,
          SECRET_REPLACEMENTS[2]!,
          SECRET_REPLACEMENTS[3]!,
          SECRET_REPLACEMENTS[6]!,
          SECRET_REPLACEMENTS[5]!,
          SECRET_REPLACEMENTS[4]!,
          SECRET_REPLACEMENTS[7]!,
        ]
      : [
          SECRET_REPLACEMENTS[0]!,
          SECRET_REPLACEMENTS[1]!,
          SECRET_REPLACEMENTS[2]!,
          SECRET_REPLACEMENTS[4]!,
          SECRET_REPLACEMENTS[5]!,
          SECRET_REPLACEMENTS[6]!,
          SECRET_REPLACEMENTS[7]!,
        ];

  for (const { pattern, replacement } of replacements) {
    const before = text;
    text = text.replace(pattern, replacement);
    if (text !== before) {
      count += 1;
    }
  }

  return { text, count };
}

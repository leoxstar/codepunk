import { decodeHTML } from "entities";
import ipaddr from "ipaddr.js";

export const DEFAULT_HTTP_MAX_BYTES = 256 * 1024;
export const DEFAULT_HTTP_MAX_REDIRECTS = 3;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export function isPrivateHost(host: string): boolean {
  const lower = host
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  if (ipaddr.isValid(lower)) {
    const parsed = ipaddr.parse(lower);
    if (parsed.kind() === "ipv6") {
      const ipv6 = parsed as ipaddr.IPv6;
      if (ipv6.isIPv4MappedAddress()) {
        return ipv6.toIPv4Address().range() !== "unicast";
      }
      return ipv6.range() !== "unicast";
    }
    return parsed.range() !== "unicast";
  }
  return false;
}

/**
 * Trim any trailing incomplete multi-byte UTF-8 sequence so decoding never
 * emits a 3-byte U+FFFD replacement character that exceeds `maxBytes`.
 */
function decodeUtf8WithinBound(buffer: Buffer): {
  text: string;
  bytes: number;
} {
  let end = buffer.byteLength;
  if (end > 0) {
    // Walk back past at most 3 continuation bytes (10xxxxxx) to inspect the lead byte.
    let lead = end - 1;
    let continuations = 0;
    while (lead > 0 && continuations < 3 && (buffer[lead]! & 0xc0) === 0x80) {
      lead -= 1;
      continuations += 1;
    }
    const byte = buffer[lead]!;
    const expectedLen =
      (byte & 0x80) === 0
        ? 1
        : (byte & 0xe0) === 0xc0
          ? 2
          : (byte & 0xf0) === 0xe0
            ? 3
            : (byte & 0xf8) === 0xf0
              ? 4
              : 1;
    if (lead + expectedLen > end) {
      end = lead;
    }
  }
  const bounded = end === buffer.byteLength ? buffer : buffer.subarray(0, end);
  return { text: bounded.toString("utf8"), bytes: bounded.byteLength };
}

export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const text = await response.text();
    const raw = Buffer.from(text, "utf8");
    if (raw.byteLength <= maxBytes) {
      return { text, bytes: raw.byteLength, truncated: false };
    }
    const decoded = decodeUtf8WithinBound(raw.subarray(0, maxBytes));
    return { text: decoded.text, bytes: decoded.bytes, truncated: true };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done === true) {
      break;
    }
    const size = chunk.value.byteLength;
    if (total + size > maxBytes) {
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(chunk.value.subarray(0, remaining));
      }
      total = maxBytes;
      truncated = true;
      break;
    }
    total += size;
    chunks.push(chunk.value);
  }
  if (truncated) {
    await reader.cancel().catch(() => undefined);
  }
  const joined = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  if (!truncated) {
    return { text: joined.toString("utf8"), bytes: total, truncated: false };
  }
  const decoded = decodeUtf8WithinBound(joined);
  return { text: decoded.text, bytes: decoded.bytes, truncated: true };
}

export function decodeHtmlEntities(input: string): string {
  return decodeHTML(input);
}

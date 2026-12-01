import { decodeHTML } from "entities";
import ipaddr from "ipaddr.js";

export const DEFAULT_HTTP_MAX_BYTES = 256 * 1024;
export const DEFAULT_HTTP_MAX_REDIRECTS = 3;
export const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export function isPrivateHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/gu, "");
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

export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    const text = await response.text();
    const bytes = Buffer.byteLength(text);
    return {
      text: bytes > maxBytes ? text.slice(0, maxBytes) : text,
      bytes,
      truncated: bytes > maxBytes,
    };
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
  const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString(
    "utf8",
  );
  return { text, bytes: total, truncated };
}

export function decodeHtmlEntities(input: string): string {
  return decodeHTML(input);
}

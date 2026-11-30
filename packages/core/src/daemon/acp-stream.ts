import { randomUUID } from "node:crypto";
import type { AcpSessionUpdate, AcpToolCallKind } from "codepunk-protocol";
import { redactOutputPreview } from "../artifacts/index.ts";

const MAX_CHUNK_CHARS = 32_000;
const MAX_TITLE_CHARS = 240;
const MAX_REDACT_DEPTH = 6;
const MAX_REDACT_ENTRIES = 64;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return truncateText(redactOutputPreview(value), MAX_CHUNK_CHARS);
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_REDACT_ENTRIES)
      .map((entry) => redactUnknown(entry, depth + 1));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value)) {
      if (count >= MAX_REDACT_ENTRIES) {
        break;
      }
      out[key] = redactUnknown(entry, depth + 1);
      count += 1;
    }
    return out;
  }
  return truncateText(redactOutputPreview(String(value)), MAX_CHUNK_CHARS);
}

export function mapToolNameToAcpKind(toolName: string): AcpToolCallKind {
  const normalized = toolName.toLowerCase();
  if (normalized === "read" || normalized === "read_file") {
    return "read";
  }
  if (
    normalized === "edit" ||
    normalized === "write" ||
    normalized === "apply_patch"
  ) {
    return "edit";
  }
  if (normalized === "delete" || normalized === "remove") {
    return "delete";
  }
  if (normalized === "move" || normalized === "rename") {
    return "move";
  }
  if (
    normalized === "search" ||
    normalized === "grep" ||
    normalized === "find" ||
    normalized === "lsp_query" ||
    normalized === "memory_search" ||
    normalized === "tool_search"
  ) {
    return "search";
  }
  if (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized === "exec"
  ) {
    return "execute";
  }
  if (normalized === "web_fetch" || normalized === "web_search") {
    return "fetch";
  }
  if (normalized === "plan" || normalized === "todo") {
    return "think";
  }
  return "other";
}

export function extractToolLocations(
  args: unknown,
): Array<{ path: string; line?: number }> {
  if (!isRecord(args)) {
    return [];
  }
  const pathCandidate =
    typeof args["path"] === "string"
      ? args["path"]
      : typeof args["file_path"] === "string"
        ? args["file_path"]
        : typeof args["filePath"] === "string"
          ? args["filePath"]
          : null;
  if (pathCandidate === null || pathCandidate.trim().length === 0) {
    return [];
  }
  const lineCandidate =
    typeof args["line"] === "number" &&
    Number.isInteger(args["line"]) &&
    args["line"] >= 0
      ? args["line"]
      : typeof args["offset"] === "number" &&
          Number.isInteger(args["offset"]) &&
          args["offset"] >= 0
        ? args["offset"]
        : undefined;
  return [
    {
      path: pathCandidate.slice(0, 4_096),
      ...(lineCandidate === undefined ? {} : { line: lineCandidate }),
    },
  ];
}

export function formatToolTitle(
  toolName: string,
  detail?: string | null,
): string {
  const base = toolName.trim().length > 0 ? toolName.trim() : "tool";
  const trimmedDetail = detail?.trim();
  const raw =
    trimmedDetail !== undefined && trimmedDetail.length > 0
      ? `${base}: ${trimmedDetail}`
      : base;
  return truncateText(redactOutputPreview(raw), MAX_TITLE_CHARS);
}

export function buildToolCallTitle(toolName: string, args: unknown): string {
  if (isRecord(args)) {
    for (const key of ["command", "path", "query", "url"] as const) {
      const value = args[key];
      if (typeof value === "string" && value.trim().length > 0) {
        return formatToolTitle(toolName, value);
      }
    }
  }
  return formatToolTitle(toolName);
}

export function extractToolResultText(result: unknown): string {
  if (typeof result === "string") {
    return truncateText(redactOutputPreview(result), MAX_CHUNK_CHARS);
  }
  if (!isRecord(result)) {
    return "";
  }
  const content = result["content"];
  if (typeof content === "string") {
    return truncateText(redactOutputPreview(content), MAX_CHUNK_CHARS);
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (
        isRecord(item) &&
        item["type"] === "text" &&
        typeof item["text"] === "string"
      ) {
        parts.push(item["text"]);
      }
    }
    if (parts.length > 0) {
      return truncateText(
        redactOutputPreview(parts.join("\n")),
        MAX_CHUNK_CHARS,
      );
    }
  }
  return "";
}

export function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (
      isRecord(part) &&
      part["type"] === "text" &&
      typeof part["text"] === "string"
    ) {
      parts.push(part["text"]);
    }
  }
  return parts.join("");
}

export function extractSessionHistoryUpdates(
  messages: readonly unknown[],
): AcpSessionUpdate[] {
  const updates: AcpSessionUpdate[] = [];
  for (const candidate of messages) {
    if (!isRecord(candidate)) {
      continue;
    }
    const role = candidate["role"];
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const text = extractMessageText(candidate["content"]);
    if (text.length === 0) {
      continue;
    }
    const messageId = randomUUID();
    for (let offset = 0; offset < text.length; offset += MAX_CHUNK_CHARS) {
      const chunk = text.slice(offset, offset + MAX_CHUNK_CHARS);
      updates.push({
        sessionUpdate:
          role === "user" ? "user_message_chunk" : "agent_message_chunk",
        messageId,
        content: { type: "text", text: chunk },
      });
    }
  }
  return updates;
}

export interface PiToAcpBridge {
  onEvent(event: unknown): void;
  sawAssistantText(): boolean;
}

export function createPiToAcpUpdateBridge(
  emit: (update: AcpSessionUpdate) => void,
): PiToAcpBridge {
  let assistantMessageId = randomUUID();
  let streamedText = false;
  const startedTools = new Set<string>();

  const emitChunkedText = (
    kind: "agent_message_chunk" | "agent_thought_chunk",
    text: string,
  ): void => {
    for (let offset = 0; offset < text.length; offset += MAX_CHUNK_CHARS) {
      emit({
        sessionUpdate: kind,
        messageId: assistantMessageId,
        content: {
          type: "text",
          text: text.slice(offset, offset + MAX_CHUNK_CHARS),
        },
      });
    }
  };

  return {
    sawAssistantText: () => streamedText,
    onEvent(event: unknown): void {
      if (!isRecord(event) || typeof event["type"] !== "string") {
        return;
      }
      const type = event["type"];
      if (type === "message_start") {
        const message = isRecord(event["message"]) ? event["message"] : null;
        if (message?.["role"] === "assistant") {
          assistantMessageId = randomUUID();
        }
        return;
      }
      if (type === "message_update") {
        const deltaEvent = isRecord(event["assistantMessageEvent"])
          ? event["assistantMessageEvent"]
          : null;
        if (deltaEvent === null) {
          return;
        }
        if (
          deltaEvent["type"] === "text_delta" &&
          typeof deltaEvent["delta"] === "string" &&
          deltaEvent["delta"].length > 0
        ) {
          streamedText = true;
          emitChunkedText("agent_message_chunk", deltaEvent["delta"]);
          return;
        }
        if (
          deltaEvent["type"] === "thinking_delta" &&
          typeof deltaEvent["delta"] === "string" &&
          deltaEvent["delta"].length > 0
        ) {
          emitChunkedText("agent_thought_chunk", deltaEvent["delta"]);
        }
        return;
      }
      if (type === "tool_execution_start") {
        const toolCallId =
          typeof event["toolCallId"] === "string" &&
          event["toolCallId"].length > 0
            ? event["toolCallId"]
            : randomUUID();
        const toolName =
          typeof event["toolName"] === "string" && event["toolName"].length > 0
            ? event["toolName"]
            : "tool";
        const args = event["args"];
        const locations = extractToolLocations(args);
        startedTools.add(toolCallId);
        emit({
          sessionUpdate: "tool_call",
          toolCallId,
          title: buildToolCallTitle(toolName, args),
          kind: mapToolNameToAcpKind(toolName),
          status: "in_progress",
          ...(args === undefined ? {} : { rawInput: redactUnknown(args) }),
          ...(locations.length > 0 ? { locations } : {}),
        });
        return;
      }
      if (type === "tool_execution_update") {
        const toolCallId =
          typeof event["toolCallId"] === "string" &&
          event["toolCallId"].length > 0
            ? event["toolCallId"]
            : null;
        if (toolCallId === null) {
          return;
        }
        const partialText = extractToolResultText(event["partialResult"]);
        if (partialText.length === 0) {
          return;
        }
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          content: [
            { type: "content", content: { type: "text", text: partialText } },
          ],
        });
        return;
      }
      if (type === "tool_execution_end") {
        const toolCallId =
          typeof event["toolCallId"] === "string" &&
          event["toolCallId"].length > 0
            ? event["toolCallId"]
            : randomUUID();
        const toolName =
          typeof event["toolName"] === "string" && event["toolName"].length > 0
            ? event["toolName"]
            : "tool";
        if (!startedTools.has(toolCallId)) {
          startedTools.add(toolCallId);
          emit({
            sessionUpdate: "tool_call",
            toolCallId,
            title: buildToolCallTitle(toolName, undefined),
            kind: mapToolNameToAcpKind(toolName),
            status: "in_progress",
          });
        }
        const outputText = extractToolResultText(event["result"]);
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: event["isError"] === true ? "failed" : "completed",
          ...(outputText.length > 0
            ? {
                content: [
                  {
                    type: "content",
                    content: { type: "text", text: outputText },
                  },
                ],
              }
            : {}),
          ...(event["result"] === undefined
            ? {}
            : { rawOutput: redactUnknown(event["result"]) }),
        });
      }
    },
  };
}

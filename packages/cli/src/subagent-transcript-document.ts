export type SubagentTranscriptStatus =
  "running" | "completed" | "failed" | "stopped";

export interface SubagentTranscriptSource {
  childSessionId: string;
  profile: string | null;
  transcriptPath: string;
  status: () => SubagentTranscriptStatus;
  error: () => string | null;
}

export type SubagentTranscriptBlockKind =
  "user" | "assistant" | "tool" | "error" | "raw";

export interface SubagentTranscriptBlock {
  kind: SubagentTranscriptBlockKind;
  title: string;
  text: string;
  thinking: string;
  running: boolean;
  toolName?: string;
  toolArguments?: unknown;
  output?: string;
  details?: unknown;
  isError?: boolean;
  durationMs?: number;
}

interface LooseRecord {
  [key: string]: unknown;
  args?: unknown;
  assistantMessageEvent?: unknown;
  code?: unknown;
  content?: unknown;
  delta?: unknown;
  details?: unknown;
  durationMs?: unknown;
  error?: unknown;
  errorMessage?: unknown;
  isError?: unknown;
  message?: unknown;
  mimeType?: unknown;
  partialResult?: unknown;
  reason?: unknown;
  result?: unknown;
  role?: unknown;
  text?: unknown;
  thinking?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  type?: unknown;
}

export function recordValue(value: unknown): LooseRecord | null {
  return value !== null && typeof value === "object"
    ? (value as LooseRecord)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function contentText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .flatMap((part) => {
      const content = recordValue(part);
      if (content === null) {
        return [];
      }
      if (content.type === "text" && typeof content.text === "string") {
        return [content.text];
      }
      if (content.type === "image") {
        return [
          `[image ${typeof content.mimeType === "string" ? content.mimeType : "unknown"}]`,
        ];
      }
      return [];
    })
    .join("\n");
}

function contentThinking(value: unknown): string {
  if (!Array.isArray(value)) {
    return "";
  }
  return value
    .flatMap((part) => {
      const content = recordValue(part);
      return content?.type === "thinking" &&
        typeof content.thinking === "string"
        ? [content.thinking]
        : [];
    })
    .join("\n");
}

export function prettyJson(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function resultOutput(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  const result = recordValue(value);
  if (result === null) {
    return value === undefined ? "" : prettyJson(value);
  }
  if ("content" in result) {
    return contentText(result.content);
  }
  return prettyJson(result);
}

function resultDetails(value: unknown): unknown {
  const result = recordValue(value);
  return result !== null && "details" in result ? result.details : undefined;
}

function assistantBlock(
  text = "",
  thinking = "",
  running = true,
): SubagentTranscriptBlock {
  return {
    kind: "assistant",
    title: "ASSISTANT",
    text,
    thinking,
    running,
  };
}

/**
 * Incrementally builds the visible child transcript from the Pi JSONL stream.
 * The parser keeps one incomplete line between calls, so a transcript can be
 * read while the child is still writing it.
 */
export class SubagentTranscriptDocument {
  private readonly blocksValue: SubagentTranscriptBlock[] = [];
  private readonly tools = new Map<string, SubagentTranscriptBlock>();
  private pending = "";
  private liveAssistant: SubagentTranscriptBlock | null = null;
  private revisionValue = 0;
  private parsedEventsValue = 0;
  private unparsedLinesValue = 0;

  get blocks(): readonly SubagentTranscriptBlock[] {
    return this.blocksValue;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get parsedEvents(): number {
    return this.parsedEventsValue;
  }

  get unparsedLines(): number {
    return this.unparsedLinesValue;
  }

  clear(): void {
    this.blocksValue.length = 0;
    this.tools.clear();
    this.pending = "";
    this.liveAssistant = null;
    this.parsedEventsValue = 0;
    this.unparsedLinesValue = 0;
    this.revisionValue += 1;
  }

  append(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    this.pending += chunk;
    let newline = this.pending.indexOf("\n");
    while (newline !== -1) {
      const line = this.pending.slice(0, newline).replace(/\r$/u, "");
      this.pending = this.pending.slice(newline + 1);
      if (line.trim().length > 0) {
        this.consumeLine(line);
      }
      newline = this.pending.indexOf("\n");
    }
  }

  private consumeLine(line: string): void {
    let event: LooseRecord;
    try {
      const parsed = JSON.parse(line.replace(/^\uFEFF/u, "")) as unknown;
      const record = recordValue(parsed);
      if (record === null) {
        throw new Error("event is not an object");
      }
      event = record;
    } catch {
      this.unparsedLinesValue += 1;
      this.blocksValue.push({
        kind: "raw",
        title: "UNPARSED LINE",
        text: line,
        thinking: "",
        running: false,
      });
      this.revisionValue += 1;
      return;
    }
    this.parsedEventsValue += 1;
    this.applyEvent(event);
    this.revisionValue += 1;
  }

  private applyEvent(event: LooseRecord): void {
    const type = stringValue(event.type);
    if (type === "message_start") {
      const message = recordValue(event.message);
      if (message?.role === "assistant") {
        this.liveAssistant = assistantBlock();
        this.blocksValue.push(this.liveAssistant);
      }
      return;
    }
    if (type === "message_update") {
      const update = recordValue(event.assistantMessageEvent);
      if (update === null) {
        return;
      }
      const block =
        this.liveAssistant ??
        (() => {
          const created = assistantBlock();
          this.liveAssistant = created;
          this.blocksValue.push(created);
          return created;
        })();
      if (update.type === "text_delta" && typeof update.delta === "string") {
        block.text += update.delta;
      } else if (
        update.type === "text_end" &&
        typeof update.content === "string"
      ) {
        block.text = update.content;
      } else if (
        update.type === "thinking_delta" &&
        typeof update.delta === "string"
      ) {
        block.thinking += update.delta;
      } else if (
        update.type === "thinking_end" &&
        typeof update.content === "string"
      ) {
        block.thinking = update.content;
      } else if (update.type === "error") {
        block.running = false;
        block.kind = "error";
        block.title = "ASSISTANT ERROR";
        block.text =
          stringValue(update.error) ??
          stringValue(update.reason) ??
          "assistant stream failed";
      }
      return;
    }
    if (type === "message_end") {
      this.applyMessageEnd(recordValue(event.message));
      return;
    }
    if (type === "tool_execution_start") {
      const block = this.toolBlock(event);
      block.toolArguments = event.args;
      block.running = true;
      block.isError = false;
      return;
    }
    if (type === "tool_execution_update") {
      const block = this.toolBlock(event);
      block.toolArguments = event.args;
      block.output = resultOutput(event.partialResult);
      block.details = resultDetails(event.partialResult);
      block.running = true;
      block.isError = false;
      return;
    }
    if (type === "tool_execution_end") {
      const block = this.toolBlock(event);
      block.output = resultOutput(event.result);
      block.details = resultDetails(event.result);
      block.running = false;
      block.isError = event.isError === true;
      if (
        typeof event.durationMs === "number" &&
        Number.isFinite(event.durationMs)
      ) {
        block.durationMs = event.durationMs;
      }
      return;
    }
    if (type === "error" || type === "extension_error") {
      this.blocksValue.push({
        kind: "error",
        title: type === "extension_error" ? "EXTENSION ERROR" : "ERROR",
        text:
          stringValue(event.error) ??
          stringValue(event.errorMessage) ??
          prettyJson(event),
        thinking: "",
        running: false,
      });
    }
  }

  private applyMessageEnd(message: LooseRecord | null): void {
    if (message === null) {
      return;
    }
    const role = stringValue(message.role);
    if (role === "assistant") {
      const text = contentText(message.content);
      const thinking = contentThinking(message.content);
      if (this.liveAssistant === null) {
        this.blocksValue.push(assistantBlock(text, thinking, false));
      } else if (text.length === 0 && thinking.length === 0) {
        const index = this.blocksValue.indexOf(this.liveAssistant);
        if (index !== -1) {
          this.blocksValue.splice(index, 1);
        }
      } else {
        this.liveAssistant.text = text;
        this.liveAssistant.thinking = thinking;
        this.liveAssistant.running = false;
      }
      this.liveAssistant = null;
      return;
    }
    if (role === "user") {
      const text = contentText(message.content);
      if (text.length > 0) {
        this.blocksValue.push({
          kind: "user",
          title: "USER",
          text,
          thinking: "",
          running: false,
        });
      }
      return;
    }
    if (role === "toolResult") {
      const block = this.toolBlock({
        toolCallId: message.toolCallId,
        toolName: message.toolName,
      });
      block.output = contentText(message.content);
      block.details = message.details;
      block.running = false;
      block.isError = message.isError === true;
      return;
    }
    const text = contentText(message.content);
    if (text.length > 0) {
      this.blocksValue.push({
        kind: "raw",
        title: (role ?? "message").toUpperCase(),
        text,
        thinking: contentThinking(message.content),
        running: false,
      });
    }
  }

  private toolBlock(event: LooseRecord): SubagentTranscriptBlock {
    const toolCallId = stringValue(event.toolCallId) ?? "unknown-tool-call";
    const existing = this.tools.get(toolCallId);
    if (existing !== undefined) {
      return existing;
    }
    const block: SubagentTranscriptBlock = {
      kind: "tool",
      title: "TOOL",
      text: "",
      thinking: "",
      running: true,
      toolName: stringValue(event.toolName) ?? "tool",
      output: "",
    };
    this.tools.set(toolCallId, block);
    this.blocksValue.push(block);
    return block;
  }
}

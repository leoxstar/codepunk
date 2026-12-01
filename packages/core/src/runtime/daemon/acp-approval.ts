import type {
  AcpPermissionOption,
  AcpPermissionOptionId,
  AcpPermissionOutcome,
  AcpRequestPermissionRequest,
  ApprovalAnswer,
  ApprovalRequest,
} from "codepunk-protocol";
import type { ApprovalChannel } from "../../security/approval/index.ts";
import { redactOutputPreview } from "../../foundation/artifacts/index.ts";
import {
  formatToolTitle,
  mapToolNameToAcpKind,
  redactUnknown,
} from "./acp-stream.ts";

export interface AcpPermissionRequestOptions {
  timeoutMs?: number;
}

export type AcpPermissionRequester = (
  params: AcpRequestPermissionRequest["params"],
  options?: AcpPermissionRequestOptions,
) => Promise<AcpPermissionOutcome | null>;

const ALLOW_ONCE_OPTION_ID: AcpPermissionOptionId = "allow_once";
const ALLOW_SESSION_OPTION_ID: AcpPermissionOptionId = "allow_session";
const REJECT_ONCE_OPTION_ID: AcpPermissionOptionId = "reject_once";

const ACP_APPROVAL_OPTIONS: readonly AcpPermissionOption[] = [
  {
    optionId: ALLOW_ONCE_OPTION_ID,
    name: "Allow once",
    kind: "allow_once",
  },
  {
    optionId: ALLOW_SESSION_OPTION_ID,
    name: "Allow for this session",
    kind: "allow_always",
  },
  {
    optionId: REJECT_ONCE_OPTION_ID,
    name: "Reject",
    kind: "reject_once",
  },
];

function buildApprovalTitle(request: ApprovalRequest): string {
  const detail =
    request.command !== undefined && request.command.trim().length > 0
      ? request.command
      : request.path;
  return formatToolTitle(request.tool ?? "tool", detail);
}

function buildApprovalPreview(request: ApprovalRequest): string {
  const sections: string[] = [];
  if (request.reason !== undefined && request.reason.length > 0) {
    sections.push(`Reason: ${request.reason}`);
  }
  if (request.command !== undefined && request.command.length > 0) {
    sections.push(`Command: ${request.command}`);
  }
  if (request.path !== undefined && request.path.length > 0) {
    sections.push(`Path: ${request.path}`);
  }
  if (request.diff_preview !== undefined && request.diff_preview.length > 0) {
    sections.push(request.diff_preview);
  } else if (
    request.args_preview !== undefined &&
    request.args_preview.length > 0
  ) {
    sections.push(request.args_preview);
  }
  if (
    request.coverage_preview !== undefined &&
    request.coverage_preview.length > 0
  ) {
    sections.push(`Coverage: ${request.coverage_preview}`);
  }
  return redactOutputPreview(sections.join("\n")).slice(0, 32_000);
}

function buildRawInput(request: ApprovalRequest): Record<string, unknown> {
  return redactUnknown({
    ...(request.tool === undefined ? {} : { tool: request.tool }),
    ...(request.command === undefined ? {} : { command: request.command }),
    ...(request.argv === undefined ? {} : { argv: request.argv }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.path === undefined ? {} : { path: request.path }),
    ...(request.reason === undefined ? {} : { reason: request.reason }),
  }) as Record<string, unknown>;
}

export class AcpApprovalChannel implements ApprovalChannel {
  readonly id: string;
  readonly kind = "cli" as const;
  readonly isTTY = true;
  private readonly requester: AcpPermissionRequester;
  private readonly now: () => Date;

  constructor(
    requester: AcpPermissionRequester,
    options: { id?: string; now?: () => Date } = {},
  ) {
    this.requester = requester;
    this.id = options.id ?? "codepunk-acp";
    this.now = options.now ?? (() => new Date());
  }

  async ask(request: ApprovalRequest): Promise<ApprovalAnswer | null> {
    const preview = buildApprovalPreview(request);
    const params: AcpRequestPermissionRequest["params"] = {
      sessionId: request.session_id,
      toolCall: {
        toolCallId: request.tool_call_id,
        title: buildApprovalTitle(request),
        kind: mapToolNameToAcpKind(request.tool ?? "other"),
        status: "pending",
        rawInput: buildRawInput(request),
        ...(request.path !== undefined && request.path.length > 0
          ? { locations: [{ path: request.path.slice(0, 4_096) }] }
          : {}),
        ...(preview.length > 0
          ? {
              content: [
                {
                  type: "content",
                  content: { type: "text", text: preview },
                },
              ],
            }
          : {}),
      },
      options: [...ACP_APPROVAL_OPTIONS],
    };

    const expiresMs = Date.parse(request.expires_at);
    const untilExpiry = Number.isFinite(expiresMs)
      ? expiresMs - this.now().getTime()
      : request.ttl_ms;
    const timeoutMs = Math.max(1, Math.min(request.ttl_ms, untilExpiry));
    const outcome = await this.requester(params, { timeoutMs });
    if (outcome === null || outcome.outcome === "cancelled") {
      return null;
    }
    const base = {
      request_id: request.request_id,
      channel: "cli",
      channel_id: request.channel_id,
      nonce_sha256: request.nonce_sha256,
      worker_id: request.worker_id,
      session_id: request.session_id,
      tool_call_id: request.tool_call_id,
      answered_at: this.now().toISOString(),
    };
    if (outcome.optionId === ALLOW_ONCE_OPTION_ID) {
      return {
        ...base,
        answer: "allow",
        scope: "once",
      };
    }
    if (outcome.optionId === ALLOW_SESSION_OPTION_ID) {
      return {
        ...base,
        answer: "allow",
        scope: "session",
      };
    }
    return {
      ...base,
      answer: "deny",
      scope: "once",
    };
  }
}

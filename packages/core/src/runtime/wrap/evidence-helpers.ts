import path from "node:path";
import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";
import type {
  ApprovalAnswer,
  AutonomyEvidence,
  EvidenceRecord,
  SandboxDescriptor,
} from "codepunk-protocol";
import type { ApprovalMode } from "../../foundation/config/index.ts";
import { sha256Text } from "../../platform/hash.ts";
import { normalizeAbsolute } from "../../platform/path.ts";
import {
  coverageFor,
  effectsForTool,
  isMcpProductTool,
  isPluginProductTool,
} from "../../security/policy/index.ts";
import type { ShellProvider } from "../../security/sandbox/index.ts";
import type {
  AnyToolResult,
  PluginExecutionMetadata,
  ToolWrapOptions,
} from "./types.ts";

export function alreadyAppliedResult(
  tool: string,
  target: string,
  idempotencyKey: string,
): AnyToolResult {
  const message = `already_applied: ${tool} ${target} (${idempotencyKey})`;
  return {
    content: [{ type: "text", text: message }],
    details: {},
    structuredContent: {
      already_applied: true,
      idempotency_key: idempotencyKey,
      path: target,
    },
  };
}

export function resultText(result: AnyToolResult): string {
  return result.content
    .map((part) =>
      part.type === "text" ? part.text : `[${part.type} content omitted]`,
    )
    .join("\n");
}

export function resultWithBoundedOutput(
  result: AnyToolResult,
  output: string,
): AnyToolResult {
  // Artifact truncation may replace text, but it must not erase images or
  // other non-text blocks from the model-visible tool result.
  const content: AnyToolResult["content"] = [];
  let textInserted = false;
  for (const part of result.content) {
    if (part.type === "text") {
      if (!textInserted) {
        content.push({ type: "text", text: output });
        textInserted = true;
      }
      continue;
    }
    content.push(part);
  }
  if (!textInserted && output.length > 0) {
    content.push({ type: "text", text: output });
  }
  let structuredContent = result.structuredContent;
  if (
    structuredContent !== null &&
    typeof structuredContent === "object" &&
    !Array.isArray(structuredContent) &&
    typeof (structuredContent as Record<string, unknown>)["output"] === "string"
  ) {
    structuredContent = {
      ...(structuredContent as Record<string, unknown>),
      output,
    };
  }
  return {
    ...result,
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

export function structuredNumber(
  result: AnyToolResult,
  key: string,
): number | null {
  if (
    result.structuredContent === null ||
    typeof result.structuredContent !== "object" ||
    Array.isArray(result.structuredContent)
  ) {
    return null;
  }
  const value = (result.structuredContent as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

export function structuredString(
  result: AnyToolResult,
  key: string,
): string | null {
  if (
    result.structuredContent === null ||
    typeof result.structuredContent !== "object" ||
    Array.isArray(result.structuredContent)
  ) {
    return null;
  }
  const value = (result.structuredContent as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

export function targetPath(
  tool: string,
  params: Record<string, unknown>,
  cwd: string,
): string | null {
  const candidate = params["path"];
  if (typeof candidate === "string") {
    return normalizeAbsolute(
      path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate),
    );
  }
  // A workspace-wide search has no path argument, but the policy still
  // checks its cwd as the read target. Record that target so the evidence
  // class check and verdict describe the check that actually happened.
  return tool === "search" || tool === "lsp_query"
    ? normalizeAbsolute(cwd)
    : null;
}

export function diffHash(
  before: Buffer,
  after: Buffer,
  label: string,
): string | null {
  try {
    const patch = generateUnifiedPatch(
      label,
      before.toString("utf8"),
      after.toString("utf8"),
    );
    return sha256Text(patch);
  } catch {
    return null;
  }
}

export function shellCoverage(
  tool: string,
  allowed: boolean,
  sandbox: ShellProvider | null,
): "enforced" | "uncovered" | "app-layer" {
  if (isMcpProductTool(tool)) {
    return "uncovered";
  }
  if (tool === "bash" || tool === "exec" || tool === "user_bash") {
    return allowed && sandbox?.sandboxed === true ? "enforced" : "uncovered";
  }
  return coverageFor(tool, allowed ? "allow" : "deny");
}

export function evidenceSource(
  tool: string,
  pluginMeta?: PluginExecutionMetadata,
): EvidenceRecord["source"] {
  if (pluginMeta !== undefined || isPluginProductTool(tool)) {
    return "plugin";
  }
  return isMcpProductTool(tool) ? "mcp" : "tool";
}

export function resolveApprovalMode(options: ToolWrapOptions): ApprovalMode {
  return typeof options.approvalMode === "function"
    ? options.approvalMode()
    : (options.approvalMode ?? "ask");
}

export function baseRecord(
  options: ToolWrapOptions,
  input: {
    source: EvidenceRecord["source"];
    tool: string;
    toolCallId: string;
    decision: EvidenceRecord["decision"];
    outcome?: EvidenceRecord["outcome"];
    rule: string;
    ruleSha256: string;
    policyLayers: EvidenceRecord["policy_layers"];
    approval: EvidenceRecord["approval"];
    reviewer?: EvidenceRecord["reviewer"];
    command: string | null;
    commandArgv: string[] | null;
    pathTarget: string | null;
    sandbox: SandboxDescriptor;
    coverage: EvidenceRecord["coverage"];
    coverageBasis: string[];
    exitCode: number | null;
    durationMs: number | null;
    beforeSha256: string | null;
    afterSha256: string | null;
    diffSha256: string | null;
    outputRef: string | null;
    outputSha256: string | null;
    outputPreview: string;
    emptyResult: boolean | null;
    executor: string | null;
    memory?: EvidenceRecord["memory"];
    autonomy?: AutonomyEvidence | null;
    budgetExceeded?: EvidenceRecord["budget_exceeded"];
    idempotencyKey?: EvidenceRecord["idempotency_key"];
    reused?: EvidenceRecord["reused"];
    retry?: EvidenceRecord["retry"];
    verify?: EvidenceRecord["verify"];
    pluginMeta?: PluginExecutionMetadata;
  },
): Omit<
  EvidenceRecord,
  "version" | "id" | "seq" | "prev_sha256" | "created_at"
> {
  const pluginMeta = input.pluginMeta ?? options.pluginMeta;
  const executor =
    pluginMeta !== undefined && input.decision === "allow"
      ? "child-host"
      : input.executor;
  const coverageBasis =
    pluginMeta !== undefined &&
    input.decision === "allow" &&
    !input.coverageBasis.includes("child-host")
      ? [...input.coverageBasis, "child-host"]
      : input.coverageBasis;
  return {
    task_id: options.taskId ?? null,
    run_id: options.runId,
    session_id: options.sessionId,
    source: pluginMeta !== undefined ? "plugin" : input.source,
    tool: input.tool,
    tool_call_id: input.toolCallId,
    decision: input.decision,
    outcome:
      input.outcome ?? (input.decision === "allow" ? "completed" : "denied"),
    rule: input.rule,
    rule_sha256: input.ruleSha256,
    policy_layers: input.policyLayers,
    approval: input.approval,
    approval_mode: resolveApprovalMode(options),
    ...(input.reviewer === undefined ? {} : { reviewer: input.reviewer }),
    command: input.command,
    command_argv: input.commandArgv,
    cwd: normalizeAbsolute(options.cwd),
    workspace_root: normalizeAbsolute(options.workspaceRoot),
    path_check: {
      performed: input.pathTarget !== null,
      target: input.pathTarget,
    },
    sandbox: input.sandbox,
    effects: effectsForTool(input.tool),
    coverage: input.coverage,
    coverage_basis: coverageBasis,
    exit_code: input.exitCode,
    duration_ms: input.durationMs,
    before_sha256: input.beforeSha256,
    after_sha256: input.afterSha256,
    diff_sha256: input.diffSha256,
    output_ref: input.outputRef,
    output_sha256: input.outputSha256,
    output_preview: input.outputPreview,
    empty_result: input.emptyResult,
    executor,
    vcs: { commit: null, tree: null, base_commit: null },
    memory: input.memory ?? {
      ids: [],
      action: "none",
      query_sha256: null,
      cap: 0,
      truncated: false,
    },
    ...(pluginMeta === undefined
      ? {}
      : {
          plugin_id: pluginMeta.pluginId,
          plugin_manifest_sha256: pluginMeta.pluginManifestSha256,
        }),
    ...(input.autonomy !== undefined ? { autonomy: input.autonomy } : {}),
    ...(input.budgetExceeded !== undefined
      ? { budget_exceeded: input.budgetExceeded }
      : {}),
    ...(input.idempotencyKey !== undefined
      ? { idempotency_key: input.idempotencyKey }
      : {}),
    ...(input.reused !== undefined ? { reused: input.reused } : {}),
    ...(input.retry !== undefined ? { retry: input.retry } : {}),
    ...(input.verify !== undefined ? { verify: input.verify } : {}),
  };
}

function memoryQuery(params: Record<string, unknown>): string | null {
  return typeof params["query"] === "string" ? params["query"] : null;
}

export function memoryEvidence(
  params: Record<string, unknown>,
  result: AnyToolResult | null,
  cap: number,
): EvidenceRecord["memory"] {
  const query = memoryQuery(params);
  const queryHash = query === null ? null : sha256Text(query);
  if (result === null) {
    return {
      ids: [],
      action: "none",
      query_sha256: queryHash,
      cap,
      truncated: false,
    };
  }
  const structured = result.structuredContent;
  if (
    structured === null ||
    typeof structured !== "object" ||
    Array.isArray(structured)
  ) {
    return {
      ids: [],
      action: "read",
      query_sha256: queryHash,
      cap,
      truncated: false,
    };
  }
  const record = structured as Record<string, unknown>;
  const records = Array.isArray(record["records"]) ? record["records"] : [];
  const ids = records
    .map((entry) =>
      entry !== null &&
      typeof entry === "object" &&
      typeof (entry as Record<string, unknown>)["id"] === "string"
        ? String((entry as Record<string, unknown>)["id"])
        : null,
    )
    .filter((entry): entry is string => entry !== null);
  const returnedCap = typeof record["cap"] === "number" ? record["cap"] : cap;
  return {
    ids,
    action: "read",
    query_sha256: queryHash,
    cap: returnedCap,
    truncated: record["truncated"] === true,
  };
}

export function memoryRetrieval(result: AnyToolResult): {
  ids: string[];
  hashes: string[];
  query_sha256: string;
  cap: number;
  truncated: boolean;
  digest_sha256: string;
} | null {
  const structured = result.structuredContent;
  if (
    structured === null ||
    typeof structured !== "object" ||
    Array.isArray(structured)
  ) {
    return null;
  }
  const record = structured as Record<string, unknown>;
  if (
    !Array.isArray(record["records"]) ||
    typeof record["query_sha256"] !== "string" ||
    typeof record["cap"] !== "number"
  ) {
    return null;
  }
  const ids: string[] = [];
  const hashes: string[] = [];
  for (const entry of record["records"]) {
    if (entry === null || typeof entry !== "object") {
      continue;
    }
    const item = entry as Record<string, unknown>;
    if (typeof item["id"] !== "string") {
      continue;
    }
    ids.push(item["id"]);
    if (typeof item["content_sha256"] === "string") {
      hashes.push(item["content_sha256"]);
    }
  }
  return {
    ids,
    hashes,
    query_sha256: record["query_sha256"],
    cap: record["cap"],
    truncated: record["truncated"] === true,
    digest_sha256: sha256Text(
      JSON.stringify({
        ids,
        hashes,
        query_sha256: record["query_sha256"],
      }),
    ),
  };
}

export async function recordApprovalAnswer(
  options: ToolWrapOptions,
  answer: ApprovalAnswer | null,
): Promise<void> {
  if (answer !== null && options.onApprovalAnswer !== undefined) {
    await options.onApprovalAnswer(answer);
  }
}

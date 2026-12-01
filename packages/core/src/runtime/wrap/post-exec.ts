import type {
  AutonomyEvidence,
  EvidenceRecord,
  PolicyDecision,
} from "codepunk-protocol";
import {
  boundedToolOutput,
  estimateTextTokens,
  foldTestRunnerOutput,
  redactOutputPreview,
  writeToolOutputArtifact,
  type ToolOutputArtifact,
} from "../../foundation/artifacts/index.ts";
import { outputSha } from "../../foundation/evidence/index.ts";
import {
  diagnoseFileContent,
  formatDiagnosticsSummary,
  formatEditAnchorHints,
} from "../../capabilities/diagnostics/index.ts";
import { recordHash } from "../../platform/hash.ts";
import { relativeDisplayPath } from "../../platform/path.ts";
import {
  UnsandboxedShell,
  type ShellProvider,
} from "../../security/sandbox/index.ts";
import { extractEditReplacements } from "../../capabilities/tools/index.ts";
import {
  baseRecord,
  diffHash,
  evidenceSource,
  extractTaintOrigin,
  isShellTool,
  memoryEvidence,
  memoryRetrieval,
  resultText,
  resultWithBoundedOutput,
  shellCoverage,
  structuredNumber,
  structuredString,
  textResult,
} from "./helpers.ts";
import {
  NONE_SANDBOX,
  type AnyToolResult,
  type FileSnapshot,
  type PluginExecutionMetadata,
  type ToolExecutionState,
  type ToolWrapOptions,
} from "./types.ts";

export type PluginToolCallEmitter = (input: {
  toolCallId: string;
  decision: EvidenceRecord["decision"];
  approval: EvidenceRecord["approval"];
  outcome: "completed" | "failed" | "denied" | "cancelled";
  reason: string | null;
}) => Promise<void>;

export async function recordInvalidToolArguments(input: {
  toolName: string;
  toolCallId: string;
  issues: readonly { path: string; message: string }[];
  options: ToolWrapOptions;
  effectivePluginMeta: PluginExecutionMetadata | undefined;
  emitPluginToolCall: PluginToolCallEmitter;
}): Promise<AnyToolResult> {
  const {
    toolName,
    toolCallId,
    issues,
    options,
    effectivePluginMeta,
    emitPluginToolCall,
  } = input;
  const message = `invalid tool arguments: ${issues
    .map((issue) => `${issue.path} ${issue.message}`)
    .join("; ")}`;
  await options.ledger.append(
    baseRecord(options, {
      source: evidenceSource(toolName, effectivePluginMeta),
      tool: toolName,
      toolCallId,
      decision: "deny",
      rule: "tool.invalid_arguments",
      ruleSha256: recordHash({ rule: "tool.invalid_arguments" }),
      policyLayers: [],
      approval: null,
      command: null,
      commandArgv: null,
      pathTarget: null,
      sandbox: NONE_SANDBOX,
      coverage: "uncovered",
      coverageBasis: ["arguments"],
      exitCode: null,
      durationMs: 0,
      beforeSha256: null,
      afterSha256: null,
      diffSha256: null,
      outputRef: null,
      outputSha256: outputSha(message),
      outputPreview: message,
      emptyResult: null,
      executor: null,
      ...(effectivePluginMeta === undefined
        ? {}
        : { pluginMeta: effectivePluginMeta }),
    }),
  );
  options.onToolOutcome?.({
    decision: "deny",
    rule: "tool.invalid_arguments",
    reason: message,
  });
  await emitPluginToolCall({
    toolCallId,
    decision: "deny",
    approval: null,
    outcome: "denied",
    reason: message,
  });
  return textResult(message);
}

export async function recordDeniedToolCall(input: {
  toolName: string;
  toolCallId: string;
  params: Record<string, unknown>;
  finalRule: string;
  finalRuleSha256: string;
  finalReason: string;
  policy: PolicyDecision;
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  autonomyEvidence: () => AutonomyEvidence | null;
  command: string | null;
  commandArgv: string[] | null;
  target: string | null;
  before: FileSnapshot | null;
  sandboxProvider: ShellProvider | null;
  effectivePluginMeta: PluginExecutionMetadata | undefined;
  budgetExceeded: EvidenceRecord["budget_exceeded"];
  options: ToolWrapOptions;
  emitPluginToolCall: PluginToolCallEmitter;
}): Promise<AnyToolResult> {
  const {
    toolName,
    toolCallId,
    params,
    finalRule,
    finalRuleSha256,
    finalReason,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    command,
    commandArgv,
    target,
    before,
    sandboxProvider,
    effectivePluginMeta,
    budgetExceeded,
    options,
    emitPluginToolCall,
  } = input;
  const guidance = approvalEvidence?.guidance;
  const message = `${
    finalRule.startsWith("hook.")
      ? `blocked by ${finalRule.slice("hook.".length)} hook: ${finalReason}`
      : `denied: ${finalRule} (${finalReason})`
  }${guidance === undefined ? "" : `\nUser guidance: ${guidance}`}`;
  await options.ledger.append(
    baseRecord(options, {
      source: evidenceSource(toolName),
      tool: toolName,
      toolCallId,
      decision: "deny",
      rule: finalRule,
      ruleSha256: finalRuleSha256,
      policyLayers: policy.layers,
      approval: approvalEvidence,
      reviewer: reviewerEvidence,
      autonomy: autonomyEvidence(),
      command,
      commandArgv,
      pathTarget: target,
      sandbox: NONE_SANDBOX,
      coverage: shellCoverage(toolName, false, sandboxProvider),
      coverageBasis: ["policy"],
      exitCode: null,
      durationMs: 0,
      beforeSha256: before?.sha256 ?? null,
      afterSha256: before?.sha256 ?? null,
      diffSha256: null,
      outputRef: null,
      outputSha256: outputSha(message),
      outputPreview: message,
      emptyResult: toolName === "read" || toolName === "search" ? true : null,
      executor: null,
      ...(effectivePluginMeta === undefined
        ? {}
        : { pluginMeta: effectivePluginMeta }),
      ...(budgetExceeded === undefined ? {} : { budgetExceeded }),
      ...(toolName === "memory_search"
        ? {
            memory: memoryEvidence(
              params,
              null,
              options.memoryCap ??
                (typeof params["limit"] === "number" ? params["limit"] : 0),
            ),
          }
        : {}),
    }),
  );
  options.onToolOutcome?.({
    decision: "deny",
    rule: finalRule,
    reason: finalReason,
  });
  await emitPluginToolCall({
    toolCallId,
    decision: "deny",
    approval: approvalEvidence,
    outcome: "denied",
    reason: finalReason,
  });
  const denied = textResult(message);
  return budgetExceeded?.action === "abort_run"
    ? { ...denied, terminate: true }
    : denied;
}

export async function finalizeCompletedToolCall(input: {
  toolName: string;
  toolCallId: string;
  params: Record<string, unknown>;
  isMutation: boolean;
  mayMutateWorktree: boolean;
  target: string | null;
  command: string | null;
  commandArgv: string[] | null;
  before: FileSnapshot | null;
  after: FileSnapshot | null;
  shadowBeforeTree: string | null;
  signal: AbortSignal | undefined;
  result: AnyToolResult;
  executionError: unknown;
  hookFailure: { rule: string; reason: string } | null;
  durationMs: number;
  finalRule: string;
  finalReason: string;
  policy: PolicyDecision;
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  autonomyEvidence: () => AutonomyEvidence | null;
  verifyEvidence: EvidenceRecord["verify"];
  retryEvidence: EvidenceRecord["retry"];
  idempotencyKey: string | null;
  unsandboxedOnce: boolean;
  sandboxProvider: ShellProvider | null;
  effectivePluginMeta: PluginExecutionMetadata | undefined;
  executionState: ToolExecutionState;
  options: ToolWrapOptions;
  emitPluginToolCall: PluginToolCallEmitter;
}): Promise<AnyToolResult> {
  const {
    toolName,
    toolCallId,
    params,
    isMutation,
    mayMutateWorktree,
    target,
    command,
    commandArgv,
    before,
    after,
    shadowBeforeTree,
    signal,
    result,
    executionError,
    hookFailure,
    durationMs,
    finalRule,
    finalReason,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    verifyEvidence,
    retryEvidence,
    idempotencyKey,
    unsandboxedOnce,
    sandboxProvider,
    effectivePluginMeta,
    executionState,
    options,
    emitPluginToolCall,
  } = input;

  const outcome: EvidenceRecord["outcome"] =
    signal?.aborted === true ||
    (executionError instanceof Error &&
      (executionError.name === "AbortError" ||
        executionError.message === "aborted" ||
        executionError.message.includes("Command aborted")))
      ? "cancelled"
      : result.isError === true
        ? "failed"
        : "completed";
  if (
    outcome === "completed" &&
    (toolName === "web_fetch" || toolName === "web_search") &&
    executionState.taintedBy === null
  ) {
    executionState.taintedBy = extractTaintOrigin(toolName, params);
  }
  const { effectiveOutput, artifact, boundedResult } = await prepareToolOutput({
    toolName,
    result,
    command,
    commandArgv,
    options,
  });
  const exitCode = isShellTool(toolName)
    ? structuredNumber(result, "exit_code")
    : null;
  const effectiveShellProvider = unsandboxedOnce
    ? new UnsandboxedShell()
    : sandboxProvider;
  const sandbox =
    isShellTool(toolName) && effectiveShellProvider !== null
      ? effectiveShellProvider.descriptor
      : NONE_SANDBOX;
  const coverage = shellCoverage(toolName, true, effectiveShellProvider);
  const beforeBytes = before?.bytes ?? Buffer.alloc(0);
  const afterBytes = after?.bytes ?? beforeBytes;
  const label =
    target === null ? toolName : relativeDisplayPath(options.cwd, target);
  const patch =
    isMutation && before !== null && after !== null
      ? diffHash(beforeBytes, afterBytes, label)
      : null;
  if (
    isMutation &&
    target !== null &&
    before !== null &&
    after !== null &&
    outcome === "completed" &&
    options.checkpoints !== null &&
    options.checkpoints !== undefined
  ) {
    try {
      await options.checkpoints.record({
        tool: toolName as "write" | "edit",
        toolCallId,
        target,
        before,
        after,
      });
    } catch {
      // Undo is an auxiliary recovery surface. A full checkpoint store
      // must not turn a successful file mutation into a tool failure.
    }
  }
  if (
    mayMutateWorktree &&
    shadowBeforeTree !== null &&
    hookFailure === null &&
    options.shadowGit !== null &&
    options.shadowGit !== undefined
  ) {
    await options.shadowGit
      .recordStep({
        runId: options.runId,
        tool: toolName as "bash" | "write" | "edit",
        label:
          toolName === "bash"
            ? (command ?? "bash")
            : relativeDisplayPath(options.workspaceRoot, target ?? options.cwd),
        beforeTree: shadowBeforeTree,
      })
      .catch(() => null);
  }
  if (outcome === "completed" && idempotencyKey !== null && after !== null) {
    executionState.idempotentResults.set(idempotencyKey, after.sha256);
  }
  await options.ledger.append(
    baseRecord(options, {
      source: evidenceSource(toolName),
      tool: toolName,
      toolCallId,
      decision: hookFailure === null ? "allow" : "deny",
      outcome,
      rule: hookFailure?.rule ?? finalRule,
      ruleSha256: recordHash({ rule: hookFailure?.rule ?? finalRule }),
      policyLayers: policy.layers,
      approval: approvalEvidence,
      reviewer: reviewerEvidence,
      autonomy: autonomyEvidence(),
      command,
      commandArgv,
      pathTarget: target,
      sandbox,
      coverage,
      coverageBasis:
        hookFailure !== null
          ? ["policy", "hook"]
          : isShellTool(toolName)
            ? unsandboxedOnce
              ? ["policy", "unsandboxed-once"]
              : effectiveShellProvider?.sandboxed === true
                ? ["policy", "srt"]
                : ["policy", "unsandboxed"]
            : ["policy"],
      exitCode,
      durationMs,
      beforeSha256: before?.sha256 ?? null,
      afterSha256: after?.sha256 ?? null,
      diffSha256: patch,
      outputRef: artifact?.ref ?? null,
      outputSha256: outputSha(effectiveOutput),
      outputPreview: redactOutputPreview(
        effectiveOutput,
        options.codepunkHome,
      ).slice(0, 4_096),
      emptyResult:
        toolName === "read" || toolName === "search"
          ? effectiveOutput.trim().length === 0
          : null,
      executor:
        isShellTool(toolName) && effectiveShellProvider !== null
          ? effectiveShellProvider.sandboxed
            ? "srt"
            : "direct"
          : null,
      ...(effectivePluginMeta === undefined
        ? {}
        : { pluginMeta: effectivePluginMeta }),
      ...(idempotencyKey === null ? {} : { idempotencyKey }),
      ...(retryEvidence === undefined ? {} : { retry: retryEvidence }),
      ...(verifyEvidence === undefined ? {} : { verify: verifyEvidence }),
      ...(toolName === "memory_search"
        ? {
            memory: memoryEvidence(
              params,
              result,
              options.memoryCap ??
                (typeof params["limit"] === "number" ? params["limit"] : 0),
            ),
          }
        : {}),
    }),
  );
  const completedDecision = hookFailure === null ? "allow" : "deny";
  options.onToolOutcome?.({
    decision: completedDecision,
    rule: hookFailure?.rule ?? finalRule,
    reason:
      hookFailure !== null
        ? hookFailure.reason
        : outcome === "completed"
          ? null
          : effectiveOutput || finalReason,
  });
  await emitPluginToolCall({
    toolCallId,
    decision: completedDecision,
    approval: approvalEvidence,
    outcome: hookFailure === null ? outcome : "denied",
    reason:
      hookFailure !== null
        ? hookFailure.reason
        : outcome === "completed"
          ? null
          : effectiveOutput || null,
  });
  if (toolName === "memory_search") {
    const retrieval = memoryRetrieval(result);
    if (retrieval !== null) {
      await options.onMemorySearch?.(retrieval);
    }
  }
  return annotateMutationResult({
    toolName,
    isMutation,
    target,
    label,
    outcome,
    before,
    after,
    params,
    result: boundedResult,
  });
}

export async function prepareToolOutput(input: {
  toolName: string;
  result: AnyToolResult;
  command: string | null;
  commandArgv: string[] | null;
  options: ToolWrapOptions;
}): Promise<{
  effectiveOutput: string;
  artifact: ToolOutputArtifact | null;
  boundedResult: AnyToolResult;
}> {
  const { toolName, result, command, commandArgv, options } = input;
  const output = resultText(result);
  const shellOutput = structuredString(result, "output");
  const effectiveOutput = shellOutput ?? output;
  let artifact: ToolOutputArtifact | null = null;
  const artifactThreshold = Math.max(
    1,
    options.artifactThresholdTokens ?? 2_000,
  );
  if (
    options.artifactsDir !== undefined &&
    estimateTextTokens(effectiveOutput) > artifactThreshold
  ) {
    artifact = await writeToolOutputArtifact({
      artifactsDir: options.artifactsDir,
      sessionId: options.sessionId,
      output: effectiveOutput,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }
  const folded = isShellTool(toolName)
    ? foldTestRunnerOutput(effectiveOutput, {
        command,
        argv: commandArgv,
        artifact,
      })
    : { text: effectiveOutput, foldedPassingLines: 0 };
  const visibleOutput = boundedToolOutput(folded.text, {
    maxTokens: Math.max(1, options.maxToolOutputTokens ?? 8_000),
    artifact,
    home: options.codepunkHome,
  });
  const boundedResult =
    artifact === null && folded.foldedPassingLines === 0
      ? result
      : resultWithBoundedOutput(result, visibleOutput);
  return { effectiveOutput, artifact, boundedResult };
}

export function annotateMutationResult(input: {
  toolName: string;
  isMutation: boolean;
  target: string | null;
  label: string;
  outcome: "completed" | "failed" | "cancelled" | "denied";
  before: FileSnapshot | null;
  after: FileSnapshot | null;
  params: Record<string, unknown>;
  result: AnyToolResult;
}): AnyToolResult {
  const {
    toolName,
    isMutation,
    target,
    label,
    outcome,
    before,
    after,
    params,
  } = input;
  let finalResult = input.result;
  if (
    isMutation &&
    target !== null &&
    outcome === "completed" &&
    after !== null &&
    after.exists
  ) {
    const diagnostics = diagnoseFileContent(
      target,
      after.bytes.toString("utf8"),
    );
    if (diagnostics.length > 0) {
      const summary = formatDiagnosticsSummary(label, diagnostics);
      finalResult = {
        ...finalResult,
        content: [
          ...(finalResult.content ?? []),
          { type: "text", text: `\n${summary}` },
        ],
      };
    }
  } else if (
    toolName === "edit" &&
    outcome !== "completed" &&
    before !== null &&
    before.exists
  ) {
    const beforeText = before.bytes.toString("utf8");
    let searchText =
      typeof params["oldText"] === "string"
        ? params["oldText"]
        : typeof params["old_string"] === "string"
          ? params["old_string"]
          : "";
    if (searchText.length === 0) {
      const edits = extractEditReplacements(params);
      if (edits !== null && edits.length > 0) {
        const resultTextValue =
          finalResult.content
            ?.map((block) => (block.type === "text" ? block.text : ""))
            .join("\n") ?? "";
        const indexMatch = /edits\[(\d+)\]/u.exec(resultTextValue);
        const indexed =
          indexMatch !== null ? edits[Number(indexMatch[1])] : undefined;
        const missing =
          indexed ??
          edits.find((item) => !beforeText.includes(item.oldText)) ??
          edits[0];
        searchText = missing?.oldText ?? "";
      }
    }
    const hints =
      searchText.length > 0
        ? formatEditAnchorHints(beforeText, searchText)
        : null;
    if (hints !== null) {
      finalResult = {
        ...finalResult,
        content: [
          ...(finalResult.content ?? []),
          { type: "text", text: `\n${hints}` },
        ],
      };
    }
  }
  return finalResult;
}

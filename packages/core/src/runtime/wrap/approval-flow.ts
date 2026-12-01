import type {
  AutonomyEvidence,
  Decision,
  EvidenceRecord,
  PolicyDecision,
} from "codepunk-protocol";
import type { ApprovalMode } from "../../foundation/config/index.ts";
import { outputSha } from "../../foundation/evidence/index.ts";
import { recordHash } from "../../platform/hash.ts";
import { normalizeAbsolute } from "../../platform/path.ts";
import {
  canReviewerResolveApproval,
  type PermissionGate,
} from "../../security/permissions/index.ts";
import type { ShellProvider } from "../../security/sandbox/index.ts";
import type { ReviewResult } from "../reviewer/index.ts";
import {
  approvalArguments,
  approvalFailure,
  approvalReason,
  baseRecord,
  coveragePreview,
  diffPreview,
  evidenceSource,
  exactApprovalArgv,
  formatEscalatedApprovalReason,
  isShellTool,
  loopFingerprint,
  recordApprovalAnswer,
  textResult,
} from "./helpers.ts";
import {
  NONE_SANDBOX,
  type AnyToolResult,
  type FileSnapshot,
  type ToolExecutionState,
  type ToolWrapOptions,
} from "./types.ts";

export interface DecisionState {
  decision: Decision;
  rule: string;
  ruleSha256: string;
  reason: string;
  budgetExceeded: EvidenceRecord["budget_exceeded"];
}

export async function applyLoopAndBudgetGuards(input: {
  toolName: string;
  loopArgv: readonly string[] | null;
  options: ToolWrapOptions;
  executionState: ToolExecutionState;
  state: DecisionState;
}): Promise<void> {
  const { toolName, loopArgv, options, executionState, state } = input;
  if (state.decision !== "deny" && loopArgv !== null && isShellTool(toolName)) {
    const fingerprint = loopFingerprint(toolName, loopArgv, options.cwd);
    if (executionState.lastLoopFingerprint === fingerprint) {
      executionState.repeatCount += 1;
    } else {
      executionState.lastLoopFingerprint = fingerprint;
      executionState.repeatCount = 1;
    }
    const threshold = 3;
    if (executionState.repeatCount > threshold) {
      state.decision = "deny";
      state.rule = "loop_guard";
      state.ruleSha256 = recordHash({ rule: state.rule });
      state.reason = `the same command repeated ${executionState.repeatCount} times in a row (threshold ${threshold})`;
      await options.onExecutionEvent?.("loop_guard", {
        run_id: options.runId,
        tool: toolName,
        canonical_argv: [...loopArgv],
        cwd: normalizeAbsolute(options.cwd),
        repeat_count: executionState.repeatCount,
        threshold,
        decision: "deny",
      });
    }
  }

  if (state.decision !== "deny") {
    const maxToolCalls = options.budget?.maxToolCalls;
    if (
      maxToolCalls !== undefined &&
      executionState.usedToolCalls >= maxToolCalls
    ) {
      state.budgetExceeded = {
        run_id: options.runId,
        limit_kind: "tool_calls",
        limit: maxToolCalls,
        used: executionState.usedToolCalls,
        action: "reject_call",
      };
      state.decision = "deny";
      state.rule = "budget.tool_calls";
      state.ruleSha256 = recordHash({ rule: state.rule });
      state.reason = `tool call budget exhausted (${executionState.usedToolCalls}/${maxToolCalls}); the call was not executed`;
      await options.onExecutionEvent?.("budget/exceeded", state.budgetExceeded);
    } else {
      const maxWallMs = options.budget?.maxWallMs;
      const elapsedMs = Math.max(
        0,
        Math.round(performance.now() - executionState.wallStartedAt),
      );
      if (maxWallMs !== undefined && elapsedMs >= maxWallMs) {
        state.budgetExceeded = {
          run_id: options.runId,
          limit_kind: "wall_ms",
          limit: maxWallMs,
          used: elapsedMs,
          action: "abort_run",
        };
        state.decision = "deny";
        state.rule = "budget.wall_ms";
        state.ruleSha256 = recordHash({ rule: state.rule });
        state.reason = `wall-clock budget exhausted (${elapsedMs}/${maxWallMs} ms); the call was not executed`;
        await options.onExecutionEvent?.(
          "budget/exceeded",
          state.budgetExceeded,
        );
        await options.onBudgetAbort?.();
      } else {
        executionState.usedToolCalls += 1;
      }
    }
  }
}

export async function resolveApprovalAndReview(input: {
  toolName: string;
  toolCallId: string;
  params: Record<string, unknown>;
  command: string | null;
  commandArgv: string[] | null;
  target: string | null;
  before: FileSnapshot | null;
  policy: PolicyDecision;
  gate: PermissionGate;
  approvalMode: ApprovalMode;
  sandboxProvider: ShellProvider | null;
  taintEscalated: boolean;
  degradedShellEscalated: boolean;
  executionState: ToolExecutionState;
  options: ToolWrapOptions;
  signal: AbortSignal | undefined;
  state: DecisionState;
}): Promise<{
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  unsandboxedOnce: boolean;
}> {
  const {
    toolName,
    toolCallId,
    params,
    command,
    commandArgv,
    target,
    before,
    policy,
    gate,
    approvalMode,
    sandboxProvider,
    taintEscalated,
    degradedShellEscalated,
    executionState,
    options,
    signal,
    state,
  } = input;

  let approvalEvidence: EvidenceRecord["approval"] = null;
  let reviewerEvidence: EvidenceRecord["reviewer"] = null;
  let unsandboxedOnce = false;

  const approvalArgv = exactApprovalArgv(toolName, command, commandArgv);
  const preview = await diffPreview(
    toolName,
    params,
    target,
    before,
    options.workspaceRoot,
  );
  const coverage = coveragePreview(toolName, sandboxProvider);
  const args = approvalArguments(toolName, params);
  const approvalPath =
    typeof policy.match.path === "string" ? policy.match.path : target;
  const baseReason = approvalReason(
    policy,
    gate.reason,
    options.networkAllowedDomains,
    options.networkDeniedDomains,
  );
  const requestReason = formatEscalatedApprovalReason({
    baseReason,
    taintEscalated,
    degradedShellEscalated,
    taintedBy: executionState.taintedBy,
  });
  const reviewer = options.reviewer ?? null;
  let review: ReviewResult | null = null;
  if (
    !taintEscalated &&
    reviewer !== null &&
    approvalMode === "auto" &&
    gate.rule !== "scoped.unmatched" &&
    canReviewerResolveApproval(gate.approval_class)
  ) {
    try {
      review = await reviewer.review(
        {
          tool: toolName,
          command,
          argv: approvalArgv,
          cwd: options.cwd,
          path: approvalPath,
          approvalClass: gate.approval_class,
          policyRule: policy.rule,
          policyReason: policy.reason,
          approvalReason: requestReason,
          argsPreview: args?.preview ?? null,
          argsSha256: args?.sha256 ?? null,
          diffSha256: preview?.sha256 ?? null,
        },
        signal,
      );
    } catch {
      review = null;
    }
    if (review !== null) {
      reviewerEvidence = review.evidence;
    }
  }
  let reviewResolved = false;
  if (review !== null && review.decision === "allow") {
    state.decision = "allow";
    state.rule = "reviewer.model.allow";
    state.ruleSha256 = recordHash({ rule: state.rule });
    state.reason = `reviewer allowed: ${review.reason}`;
    reviewResolved = true;
  } else if (review !== null && review.decision === "deny") {
    state.decision = "deny";
    state.rule = "reviewer.model.deny";
    state.ruleSha256 = recordHash({ rule: state.rule });
    state.reason = `reviewer denied: ${review.reason}`;
    reviewResolved = true;
  }
  if (!reviewResolved) {
    if (options.approval === null || options.approval === undefined) {
      state.decision = "deny";
      state.rule = taintEscalated
        ? "taint.untrusted_context"
        : review === null
          ? "approval.unavailable"
          : "reviewer.abstained";
      state.ruleSha256 = recordHash({ rule: state.rule });
      state.reason = taintEscalated
        ? `${requestReason}; interactive human approval is required after untrusted web ingestion`
        : review === null
          ? gate.reason
          : `reviewer abstained and no interactive approval channel is available: ${review.reason}`;
    } else {
      const approval = await options.approval.request({
        sessionId: options.sessionId,
        workerId: options.workerId ?? "local",
        toolCallId,
        tool: toolName,
        command,
        ...(approvalArgv === null ? {} : { argv: approvalArgv }),
        cwd: options.cwd,
        path: approvalPath,
        reason: requestReason,
        ...(args === null
          ? {}
          : {
              argsPreview: args.preview,
              argsSha256: args.sha256,
            }),
        ...(preview === null
          ? {}
          : {
              diffPreview: preview.text,
              diffSha256: preview.sha256,
            }),
        ...(coverage === undefined ? {} : { coveragePreview: coverage }),
      });
      approvalEvidence = approval.evidence;
      await recordApprovalAnswer(options, approval.answer);
      if (!approval.approved) {
        const failure = approvalFailure(approval);
        state.decision = "deny";
        state.rule =
          taintEscalated && failure.rule === "approval.unavailable"
            ? "taint.untrusted_context"
            : failure.rule;
        state.ruleSha256 = recordHash({ rule: state.rule });
        state.reason =
          taintEscalated && failure.rule === "approval.unavailable"
            ? `${requestReason}; interactive human approval is required after untrusted web ingestion`
            : failure.reason;
      } else if (
        approval.unsandboxedOnce === true &&
        (options.mode !== "interactive" || !isShellTool(toolName))
      ) {
        state.decision = "deny";
        state.rule = "sandbox.unsandboxed_forbidden";
        state.ruleSha256 = recordHash({ rule: state.rule });
        state.reason =
          "single-call unsandboxed execution is only permitted for interactive shell calls";
      } else {
        state.decision = "allow";
        if (approval.unsandboxedOnce === true) {
          unsandboxedOnce = true;
        }
      }
    }
  }

  return { approvalEvidence, reviewerEvidence, unsandboxedOnce };
}

export async function verifyHeadlessExecCall(input: {
  toolName: string;
  toolCallId: string;
  commandArgv: string[] | null;
  policy: PolicyDecision;
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  autonomyEvidence: () => AutonomyEvidence | null;
  sandboxProvider: ShellProvider | null;
  options: ToolWrapOptions;
}): Promise<AnyToolResult | null> {
  const {
    toolName,
    toolCallId,
    commandArgv,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    sandboxProvider,
    options,
  } = input;
  if (
    toolName !== "exec" ||
    commandArgv === null ||
    options.verifyExec === undefined
  ) {
    return null;
  }
  let issue: string | null;
  try {
    issue = await options.verifyExec(commandArgv, options.cwd);
  } catch (error) {
    issue = `headless exec verification failed: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  if (issue === null) {
    return null;
  }
  await options.ledger.append(
    baseRecord(options, {
      source: evidenceSource(toolName),
      tool: toolName,
      toolCallId,
      decision: "deny",
      rule: "exec.verification_failed",
      ruleSha256: recordHash({ rule: "exec.verification_failed" }),
      policyLayers: policy.layers,
      approval: approvalEvidence,
      reviewer: reviewerEvidence,
      autonomy: autonomyEvidence(),
      command: null,
      commandArgv,
      pathTarget: null,
      sandbox: sandboxProvider?.descriptor ?? NONE_SANDBOX,
      coverage: "uncovered",
      coverageBasis: ["policy", "digest"],
      exitCode: null,
      durationMs: 0,
      beforeSha256: null,
      afterSha256: null,
      diffSha256: null,
      outputRef: null,
      outputSha256: outputSha(issue),
      outputPreview: issue,
      emptyResult: null,
      executor: null,
    }),
  );
  return textResult(`denied: ${issue}`);
}

import type {
  BashOperations,
  UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  AutonomyEvidence,
  EvidenceRecord,
  PolicyDecision,
} from "codepunk-protocol";
import type { ApprovalMode } from "../../foundation/config/index.ts";
import { outputSha } from "../../foundation/evidence/index.ts";
import {
  canReviewerResolveApproval,
  resolvePermissionGate,
  shellUnavailableReason as defaultShellUnavailableReason,
  type PermissionGate,
} from "../../security/permissions/index.ts";
import { recordHash, sha256Text } from "../../platform/hash.ts";
import {
  decidePolicy,
  policyRequestForCall,
} from "../../security/policy/index.ts";
import type { ReviewResult } from "../reviewer/index.ts";
import {
  UnsandboxedShell,
  agentShellEnvironment,
  type ShellProvider,
} from "../../security/sandbox/index.ts";
import { evaluatePlanModeGate } from "../../capabilities/work/index.ts";
import {
  applyLoopAndBudgetGuards,
  type DecisionState,
} from "./approval-flow.ts";
import {
  applyShellEscalations,
  approvalFailure,
  approvalReason,
  baseRecord,
  canonicalShellArgv,
  coveragePreview,
  denyPlanMode,
  exactApprovalArgv,
  executionStateFor,
  formatEscalatedApprovalReason,
  recordApprovalAnswer,
  resolveApprovalMode,
  resolveSandbox,
} from "./helpers.ts";
import {
  NONE_SANDBOX,
  type ToolExecutionState,
  type ToolWrapOptions,
} from "./types.ts";

async function resolveUserBashApproval(input: {
  command: string;
  toolCallId: string;
  policy: PolicyDecision;
  gate: PermissionGate;
  approvalMode: ApprovalMode;
  sandboxProvider: ShellProvider | null;
  taintEscalated: boolean;
  degradedShellEscalated: boolean;
  executionState: ToolExecutionState;
  options: ToolWrapOptions;
  state: DecisionState;
}): Promise<{
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  unsandboxedOnce: boolean;
}> {
  const {
    command,
    toolCallId,
    policy,
    gate,
    approvalMode,
    sandboxProvider,
    taintEscalated,
    degradedShellEscalated,
    executionState,
    options,
    state,
  } = input;
  let approvalEvidence: EvidenceRecord["approval"] = null;
  let reviewerEvidence: EvidenceRecord["reviewer"] = null;
  let unsandboxedOnce = false;

  const approvalArgv = exactApprovalArgv("user_bash", command, null);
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
      review = await reviewer.review({
        tool: "user_bash",
        command,
        argv: approvalArgv,
        cwd: options.cwd,
        path: null,
        approvalClass: gate.approval_class,
        policyRule: policy.rule,
        policyReason: policy.reason,
        approvalReason: requestReason,
        argsPreview: null,
        argsSha256: null,
        diffSha256: null,
      });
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
      state.rule =
        review === null ? "approval.unavailable" : "reviewer.abstained";
      state.ruleSha256 = recordHash({ rule: state.rule });
      state.reason =
        review === null
          ? gate.reason
          : `reviewer abstained and no interactive approval channel is available: ${review.reason}`;
    } else {
      const approval = await options.approval.request({
        sessionId: options.sessionId,
        workerId: options.workerId ?? "local",
        toolCallId,
        tool: "user_bash",
        command,
        ...(approvalArgv === null
          ? {}
          : { argv: approvalArgv, cwd: options.cwd }),
        reason: requestReason,
        coveragePreview: coveragePreview("user_bash", sandboxProvider)!,
      });
      approvalEvidence = approval.evidence;
      await recordApprovalAnswer(options, approval.answer);
      if (!approval.approved) {
        const failure = approvalFailure(approval);
        state.decision = "deny";
        state.rule = failure.rule;
        state.ruleSha256 = recordHash({ rule: state.rule });
        state.reason = failure.reason;
      } else if (
        approval.unsandboxedOnce === true &&
        options.mode !== "interactive"
      ) {
        state.decision = "deny";
        state.rule = "sandbox.unsandboxed_forbidden";
        state.ruleSha256 = recordHash({ rule: state.rule });
        state.reason =
          "single-call unsandboxed execution is only permitted in interactive sessions";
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

function createUserBashOperations(input: {
  sandbox: ShellProvider;
  command: string;
  toolCallId: string;
  finalRule: string;
  finalRuleSha256: string;
  policy: PolicyDecision;
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  autonomyEvidence: () => AutonomyEvidence | null;
  basisForRun: string[];
  options: ToolWrapOptions;
}): BashOperations {
  const {
    sandbox,
    command,
    toolCallId,
    finalRule,
    finalRuleSha256,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    basisForRun,
    options,
  } = input;
  return {
    async exec(actualCommand, cwd, executionOptions) {
      const start = performance.now();
      try {
        const result = await sandbox.execCommand(actualCommand, cwd, {
          onData: executionOptions.onData,
          ...(executionOptions.signal !== undefined
            ? { signal: executionOptions.signal }
            : {}),
          ...(executionOptions.timeout !== undefined
            ? { timeout: executionOptions.timeout }
            : {}),
          env: agentShellEnvironment(executionOptions.env),
        });
        const durationMs = Math.max(0, Math.round(performance.now() - start));
        await options.ledger.append(
          baseRecord(options, {
            source: "user_bash",
            tool: "user_bash",
            toolCallId,
            decision: "allow",
            rule: finalRule,
            ruleSha256: finalRuleSha256,
            policyLayers: policy.layers,
            approval: approvalEvidence,
            reviewer: reviewerEvidence,
            autonomy: autonomyEvidence(),
            command,
            commandArgv: null,
            pathTarget: null,
            sandbox: sandbox.descriptor,
            coverage: sandbox.sandboxed ? "enforced" : "uncovered",
            coverageBasis: basisForRun,
            exitCode: result.exitCode,
            durationMs,
            beforeSha256: null,
            afterSha256: null,
            diffSha256: null,
            outputRef: null,
            outputSha256: outputSha(result.output),
            outputPreview: result.output.slice(0, 4_096),
            emptyResult: null,
            executor: result.executor,
          }),
        );
        await options.onUserBashResult?.({
          command,
          output: result.output,
          exitCode: result.exitCode,
          cancelled: result.cancelled,
          timedOut: result.timedOut,
        });
        if (result.cancelled) {
          throw new Error("aborted");
        }
        return { exitCode: result.exitCode };
      } catch (error) {
        if (error instanceof Error && error.message === "aborted") {
          throw error;
        }
        const message = `user_bash failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
        await options.ledger.append(
          baseRecord(options, {
            source: "user_bash",
            tool: "user_bash",
            toolCallId,
            decision: "allow",
            rule: finalRule,
            ruleSha256: finalRuleSha256,
            policyLayers: policy.layers,
            approval: approvalEvidence,
            reviewer: reviewerEvidence,
            autonomy: autonomyEvidence(),
            command,
            commandArgv: null,
            pathTarget: null,
            sandbox: sandbox.descriptor,
            coverage: sandbox.sandboxed ? "enforced" : "uncovered",
            coverageBasis: basisForRun,
            exitCode: null,
            durationMs: Math.max(0, Math.round(performance.now() - start)),
            beforeSha256: null,
            afterSha256: null,
            diffSha256: null,
            outputRef: null,
            outputSha256: outputSha(message),
            outputPreview: message,
            emptyResult: null,
            executor: sandbox.sandboxed ? "srt" : "direct",
          }),
        );
        await options.onUserBashFailure?.(message);
        throw error;
      }
    },
  };
}

export async function wrapUserBashCommand(
  command: string,
  toolCallId: string,
  options: ToolWrapOptions,
): Promise<UserBashEventResult> {
  if (toolCallId.length === 0) {
    throw new Error("tool call id is required");
  }
  if (options.disableUserBash === true) {
    const message =
      "! is disabled while Pi plugins are enabled; use the product shell through an approval";
    await options.ledger.append(
      baseRecord(options, {
        source: "user_bash",
        tool: "user_bash",
        toolCallId,
        decision: "deny",
        rule: "user_bash.plugins_enabled",
        ruleSha256: recordHash({ rule: "user_bash.plugins_enabled" }),
        policyLayers: [
          {
            layer: "user",
            source: "product/plugins",
            sha256: sha256Text("user_bash.plugins_enabled"),
            rule_sha256: recordHash({ rule: "user_bash.plugins_enabled" }),
          },
        ],
        approval: null,
        autonomy: null,
        command,
        commandArgv: null,
        pathTarget: null,
        sandbox: resolveSandbox(options.sandbox)?.descriptor ?? NONE_SANDBOX,
        coverage: "uncovered",
        coverageBasis: ["plugin"],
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
      }),
    );
    return { result: deniedUserBashResult(message) };
  }
  const planModeState = options.planMode?.() ?? null;
  if (planModeState !== null && planModeState.mode !== "off") {
    const planGate = evaluatePlanModeGate({
      state: planModeState,
      plan: options.currentPlan?.() ?? null,
      tool: "user_bash",
    });
    if (!planGate.allowed) {
      const message = await denyPlanMode(options, {
        tool: "user_bash",
        toolCallId,
        command,
        commandArgv: null,
        pathTarget: null,
        rule: planGate.rule ?? "plan_mode.denied",
        reason: planGate.reason ?? "the active plan mode denied this call",
      });
      return { result: deniedUserBashResult(message) };
    }
  }
  const preferHostUserBash =
    options.mode === "interactive" && options.userBashUnsandboxed?.() === true;
  let sandboxProvider: ShellProvider | null = preferHostUserBash
    ? new UnsandboxedShell()
    : resolveSandbox(options.sandbox);
  if (
    !preferHostUserBash &&
    sandboxProvider !== null &&
    typeof sandboxProvider.awaitReady === "function"
  ) {
    const settled = await sandboxProvider.awaitReady();
    const refreshed = resolveSandbox(options.sandbox);
    sandboxProvider = refreshed === null ? null : settled;
  }
  const autonomy = options.autonomy ?? null;
  const approvalMode = resolveApprovalMode(options);
  const policy = decidePolicy(
    policyRequestForCall({
      tool: "user_bash",
      rawCommand: command,
      cwd: options.cwd,
      workspaceRoot: options.workspaceRoot,
      ...(options.additionalRoots !== undefined
        ? { additionalRoots: options.additionalRoots }
        : {}),
      deliveryRoot: options.deliveryRoot,
      codepunkHome: options.codepunkHome,
      ...(options.artifactsDir !== undefined
        ? { artifactRoot: options.artifactsDir }
        : {}),
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      approvalMode,
      ...(options.filesystem !== undefined
        ? { filesystem: options.filesystem }
        : {}),
      reviewerAvailable:
        options.reviewer !== null && options.reviewer !== undefined,
      ...(autonomy !== null ? { autonomy: autonomy.profile } : {}),
      ...(options.writeSet !== undefined ? { writeSet: options.writeSet } : {}),
      ...(options.readableSkillFiles !== undefined
        ? { readableSkillFiles: options.readableSkillFiles }
        : {}),
      ...(options.userRules !== undefined
        ? { userRules: options.userRules }
        : {}),
      ...(options.projectRules !== undefined
        ? { projectRules: options.projectRules }
        : {}),
      ...(options.layers !== undefined ? { layers: options.layers } : {}),
    }),
  );

  let approvalEvidence: EvidenceRecord["approval"] = null;
  let reviewerEvidence: EvidenceRecord["reviewer"] = null;
  let unsandboxedOnce = false;
  const gate = await resolvePermissionGate({
    policy,
    autonomy,
    approvalMode,
    tool: "user_bash",
    command,
    cwd: options.cwd,
  });
  const scopedRule = gate.scoped_rule;
  const executionState = executionStateFor(options);
  const escalated = applyShellEscalations({
    tool: "user_bash",
    policyDecision: policy.decision,
    decision: gate.decision,
    consultApproval: gate.consult_approval,
    scopedRule,
    executionState,
    ...(options.forceShellApproval !== undefined
      ? { forceShellApproval: options.forceShellApproval }
      : {}),
  });
  const decisionState: DecisionState = {
    decision: escalated.decision,
    rule: gate.rule,
    ruleSha256: gate.rule_sha256,
    reason: gate.reason,
    budgetExceeded: undefined,
  };
  const consultApproval = escalated.consultApproval;
  const taintEscalated = escalated.taintEscalated;
  const degradedShellEscalated = escalated.degradedShellEscalated;
  const loopArgv = canonicalShellArgv("user_bash", {}, command);
  const autonomyEvidence = () =>
    autonomy === null ? null : autonomy.evidence(scopedRule);
  if (sandboxProvider === null && decisionState.decision !== "deny") {
    decisionState.decision = "deny";
    decisionState.rule = "sandbox.unavailable";
    decisionState.ruleSha256 = recordHash({ rule: decisionState.rule });
    decisionState.reason =
      typeof options.shellUnavailableReason === "function"
        ? options.shellUnavailableReason()
        : (options.shellUnavailableReason ??
          defaultShellUnavailableReason("required"));
  }

  await applyLoopAndBudgetGuards({
    toolName: "user_bash",
    loopArgv,
    options,
    executionState,
    state: decisionState,
  });

  if (decisionState.decision !== "deny" && consultApproval) {
    const approvalResult = await resolveUserBashApproval({
      command,
      toolCallId,
      policy,
      gate,
      approvalMode,
      sandboxProvider,
      taintEscalated,
      degradedShellEscalated,
      executionState,
      options,
      state: decisionState,
    });
    approvalEvidence = approvalResult.approvalEvidence;
    reviewerEvidence = approvalResult.reviewerEvidence;
    unsandboxedOnce = approvalResult.unsandboxedOnce;
  }

  const finalDecision = decisionState.decision;
  const finalRule = decisionState.rule;
  const finalRuleSha256 = decisionState.ruleSha256;
  const finalReason = decisionState.reason;
  const budgetExceeded = decisionState.budgetExceeded;

  const guidance = approvalEvidence?.guidance;
  const denialMessage =
    finalDecision === "allow"
      ? null
      : `denied: ${finalRule} (${finalReason})${
          guidance === undefined ? "" : `\nUser guidance: ${guidance}`
        }`;
  if (denialMessage !== null) {
    await options.ledger.append(
      baseRecord(options, {
        source: "user_bash",
        tool: "user_bash",
        toolCallId,
        decision: "deny",
        rule: finalRule,
        ruleSha256: finalRuleSha256,
        policyLayers: policy.layers,
        approval: approvalEvidence,
        reviewer: reviewerEvidence,
        autonomy: autonomyEvidence(),
        command,
        commandArgv: null,
        pathTarget: null,
        sandbox: sandboxProvider?.descriptor ?? NONE_SANDBOX,
        coverage: "uncovered",
        coverageBasis: ["policy"],
        exitCode: null,
        durationMs: 0,
        beforeSha256: null,
        afterSha256: null,
        diffSha256: null,
        outputRef: null,
        outputSha256: outputSha(denialMessage),
        outputPreview: denialMessage,
        emptyResult: null,
        executor: null,
        ...(budgetExceeded === undefined ? {} : { budgetExceeded }),
      }),
    );
    return { result: deniedUserBashResult(denialMessage) };
  }

  const sandbox = unsandboxedOnce ? new UnsandboxedShell() : sandboxProvider;
  if (sandbox === null) {
    throw new Error("unreachable: denied sandbox-unavailable user_bash");
  }
  const basisForRun = sandbox.sandboxed
    ? ["policy", "srt"]
    : unsandboxedOnce
      ? ["policy", "unsandboxed-once"]
      : preferHostUserBash
        ? ["policy", "user-bash-uncovered"]
        : ["policy", "unsandboxed"];
  const operations = createUserBashOperations({
    sandbox,
    command,
    toolCallId,
    finalRule,
    finalRuleSha256,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    basisForRun,
    options,
  });
  return { operations };
}

export function deniedUserBashResult(message: string): {
  output: string;
  exitCode: number;
  cancelled: boolean;
  truncated: boolean;
} {
  return {
    output: message,
    exitCode: 1,
    cancelled: false,
    truncated: false,
  };
}

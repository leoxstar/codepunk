import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type {
  AutonomyEvidence,
  EvidenceRecord,
  PolicyDecision,
} from "codepunk-protocol";
import { validateSchema } from "codepunk-protocol";
import { outputSha } from "../../foundation/evidence/index.ts";
import {
  resolvePermissionGate,
  shellUnavailableReason as defaultShellUnavailableReason,
} from "../../security/permissions/index.ts";
import { canonicalJson, recordHash, sha256Text } from "../../platform/hash.ts";
import {
  decidePolicy,
  policyRequestForCall,
} from "../../security/policy/index.ts";
import { UnsandboxedShell } from "../../security/sandbox/index.ts";
import {
  toolExecutionPolicy,
  withShellProviderOverride,
} from "../../capabilities/tools/index.ts";
import { evaluatePlanModeGate } from "../../capabilities/work/index.ts";
import {
  applyLoopAndBudgetGuards,
  resolveApprovalAndReview,
  verifyHeadlessExecCall,
  type DecisionState,
} from "./approval-flow.ts";
import {
  acquireToolMutation,
  alreadyAppliedResult,
  applyShellEscalations,
  argvParam,
  baseRecord,
  boundedApprovalPreview,
  canonicalShellArgv,
  createToolExecutionState,
  denyPlanMode,
  evidenceSource,
  executionStateFor,
  isShellTool,
  mutationIdempotencyKey,
  redactApprovalValue,
  resolveApprovalMode,
  resolveSandbox,
  resultText,
  shellCoverage,
  snapshotFile,
  targetPath,
  textResult,
  verifyMutationResult,
} from "./helpers.ts";
import {
  finalizeCompletedToolCall,
  recordDeniedToolCall,
  recordInvalidToolArguments,
} from "./post-exec.ts";
import {
  NONE_SANDBOX,
  type AnyToolDefinition,
  type AnyToolResult,
  type FileSnapshot,
  type PluginExecutionMetadata,
  type TaintOrigin,
  type ToolExecutionState,
  type ToolLifecycleHookInput,
  type ToolLifecycleHookResult,
  type ToolWrapOptions,
} from "./types.ts";
import { deniedUserBashResult, wrapUserBashCommand } from "./user-bash.ts";

export {
  createToolExecutionState,
  deniedUserBashResult,
  wrapUserBashCommand,
  type AnyToolDefinition,
  type AnyToolResult,
  type PluginExecutionMetadata,
  type TaintOrigin,
  type ToolExecutionState,
  type ToolLifecycleHookInput,
  type ToolLifecycleHookResult,
  type ToolWrapOptions,
};

async function executeWithVerifyAndRetry(input: {
  definition: AnyToolDefinition;
  toolCallId: string;
  params: Record<string, unknown>;
  signal: AbortSignal | undefined;
  onUpdate: ((partial: AnyToolResult) => void) | undefined;
  context: ExtensionToolContext;
  unsandboxedOnce: boolean;
  isMutation: boolean;
  target: string | null;
  before: FileSnapshot | null;
  command: string | null;
  commandArgv: string[] | null;
  policy: PolicyDecision;
  approvalEvidence: EvidenceRecord["approval"];
  reviewerEvidence: EvidenceRecord["reviewer"];
  autonomyEvidence: () => AutonomyEvidence | null;
  idempotencyKey: string | null;
  hookInput: ToolLifecycleHookInput;
  options: ToolWrapOptions;
  prepareAttempt: (
    expected: FileSnapshot | null,
  ) => Promise<{ rule: string; reason: string } | null>;
}) {
  const {
    definition,
    toolCallId,
    params,
    signal,
    onUpdate,
    context,
    unsandboxedOnce,
    isMutation,
    target,
    before,
    command,
    commandArgv,
    policy,
    approvalEvidence,
    reviewerEvidence,
    autonomyEvidence,
    idempotencyKey,
    hookInput,
    options,
    prepareAttempt,
  } = input;
  const executionPolicy = toolExecutionPolicy(definition.name);
  let durationMs = 0;
  const executeOnce = async (): Promise<{
    result: AnyToolResult;
    executionError: unknown;
  }> => {
    const start = performance.now();
    let result: AnyToolResult;
    let executionError: unknown;
    try {
      const runTool = () =>
        definition.execute(toolCallId, params, signal, onUpdate, context);
      result = unsandboxedOnce
        ? await withShellProviderOverride(new UnsandboxedShell(), runTool)
        : await runTool();
    } catch (error) {
      executionError = error;
      result = textResult(
        `tool failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    durationMs += Math.max(0, Math.round(performance.now() - start));
    return { result, executionError };
  };
  const runAfterHook = async (
    result: AnyToolResult,
    executionError: unknown,
  ): Promise<{ rule: string; reason: string } | null> => {
    try {
      await options.afterToolHook?.({
        ...hookInput,
        is_error: result.isError === true || executionError !== undefined,
        output_sha256: sha256Text(canonicalJson(result.content ?? [])),
        duration_ms: durationMs,
      });
      return null;
    } catch (error) {
      return {
        rule: "hook.after_tool",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  };

  let attempt = await executeOnce();
  let result = attempt.result;
  let executionError = attempt.executionError;
  let hookFailure = await runAfterHook(result, executionError);
  if (hookFailure !== null) {
    executionError = new Error(hookFailure.reason);
    result = textResult(
      `blocked by ${hookFailure.rule.slice("hook.".length)} hook: ${
        hookFailure.reason
      }`,
    );
  }
  let after = isMutation && target !== null ? await snapshotFile(target) : null;
  let verifyEvidence: EvidenceRecord["verify"];
  let retryEvidence: EvidenceRecord["retry"];
  const maxAttempts =
    executionPolicy.retry === "safe" &&
    executionPolicy.idempotent &&
    executionPolicy.sideEffect === "write"
      ? 1
      : 0;
  const verifyResult = options.verifyToolResult ?? verifyMutationResult;
  if (
    isMutation &&
    target !== null &&
    before !== null &&
    after !== null &&
    result.isError !== true &&
    hookFailure === null
  ) {
    verifyEvidence = await verifyResult({
      tool: definition.name,
      params,
      target,
      before,
      after,
      result,
    });
    if (verifyEvidence.result === "fail" && maxAttempts > 0) {
      const reason = verifyEvidence.reason ?? "the mutation verifier failed";
      const failedMessage = `verification failed: ${reason}`;
      await options.ledger.append(
        baseRecord(options, {
          source: evidenceSource(definition.name),
          tool: definition.name,
          toolCallId,
          decision: "allow",
          outcome: "failed",
          rule: "verify.failed",
          ruleSha256: recordHash({ rule: "verify.failed" }),
          policyLayers: policy.layers,
          approval: approvalEvidence,
          reviewer: reviewerEvidence,
          autonomy: autonomyEvidence(),
          command,
          commandArgv,
          pathTarget: target,
          sandbox: NONE_SANDBOX,
          coverage: "app-layer",
          coverageBasis: ["policy", "verify"],
          exitCode: null,
          durationMs: 0,
          beforeSha256: before.sha256,
          afterSha256: after.sha256,
          diffSha256: null,
          outputRef: null,
          outputSha256: outputSha(failedMessage),
          outputPreview: failedMessage,
          emptyResult: null,
          executor: null,
          ...(idempotencyKey === null ? {} : { idempotencyKey }),
          verify: verifyEvidence,
          retry: { attempt: 0, max_attempts: maxAttempts, reason },
        }),
      );
      retryEvidence = { attempt: 1, max_attempts: maxAttempts, reason };
      const retryBefore = after;
      const retryIssue = await prepareAttempt(retryBefore);
      if (retryIssue !== null) {
        hookFailure = retryIssue;
        executionError = new Error(retryIssue.reason);
        result = textResult(
          retryIssue.rule.startsWith("hook.")
            ? `blocked by ${retryIssue.rule.slice("hook.".length)} hook: ${
                retryIssue.reason
              }`
            : `denied: ${retryIssue.rule} (${retryIssue.reason})`,
        );
      } else {
        attempt = await executeOnce();
        result = attempt.result;
        executionError = attempt.executionError;
        hookFailure = await runAfterHook(result, executionError);
        if (hookFailure !== null) {
          executionError = new Error(hookFailure.reason);
          result = textResult(
            `blocked by ${hookFailure.rule.slice("hook.".length)} hook: ${
              hookFailure.reason
            }`,
          );
        }
        after = await snapshotFile(target);
        if (hookFailure === null && result.isError !== true) {
          verifyEvidence = await verifyResult({
            tool: definition.name,
            params,
            target,
            before: retryBefore,
            after,
            result,
          });
        }
      }
    }
    if (
      hookFailure === null &&
      verifyEvidence !== undefined &&
      verifyEvidence.result === "fail"
    ) {
      result = textResult(
        `verification failed: ${
          verifyEvidence.reason ?? "the mutation verifier failed"
        }`,
      );
      executionError = null;
    }
  }
  return {
    result,
    executionError,
    hookFailure,
    after,
    verifyEvidence,
    retryEvidence,
    durationMs,
  };
}

function createPluginToolCallEmitter(
  effectivePluginMeta: ToolWrapOptions["pluginMeta"],
  options: ToolWrapOptions,
) {
  return async (input: {
    toolCallId: string;
    decision: EvidenceRecord["decision"];
    approval: EvidenceRecord["approval"];
    outcome: "completed" | "failed" | "denied" | "cancelled";
    reason: string | null;
  }): Promise<void> => {
    if (
      effectivePluginMeta === undefined ||
      options.onPluginToolCall === undefined
    ) {
      return;
    }
    const normalizedReason =
      input.reason !== null && input.reason.trim().length > 0
        ? input.reason
        : null;
    await options.onPluginToolCall({
      run_id: options.runId,
      tool_call_id: input.toolCallId,
      plugin_id: effectivePluginMeta.pluginId,
      plugin_manifest_sha256: effectivePluginMeta.pluginManifestSha256,
      executor: "child-host",
      decision: input.decision,
      approval: input.approval,
      outcome: input.outcome,
      reason: normalizedReason,
    });
  };
}

function evaluateToolPolicy(
  toolName: string,
  params: Record<string, unknown>,
  options: ToolWrapOptions,
  approvalMode: ReturnType<typeof resolveApprovalMode>,
) {
  const autonomy = options.autonomy ?? null;
  return decidePolicy(
    policyRequestForCall({
      tool: toolName,
      args: params,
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
}

async function resolveToolDecisionState(input: {
  toolName: string;
  command: string | null;
  commandArgv: string[] | null;
  loopArgv: string[] | null;
  policy: ReturnType<typeof decidePolicy>;
  approvalMode: ReturnType<typeof resolveApprovalMode>;
  sandboxProvider: ReturnType<typeof resolveSandbox>;
  executionState: ReturnType<typeof executionStateFor>;
  options: ToolWrapOptions;
}) {
  const {
    toolName,
    command,
    commandArgv,
    loopArgv,
    policy,
    approvalMode,
    sandboxProvider,
    executionState,
    options,
  } = input;
  const autonomy = options.autonomy ?? null;
  const gate = await resolvePermissionGate({
    policy,
    autonomy,
    approvalMode,
    tool: toolName,
    command,
    argv: commandArgv,
    cwd: options.cwd,
  });
  const scopedRule = gate.scoped_rule;
  const escalated = applyShellEscalations({
    tool: toolName,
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
  const autonomyEvidence = () =>
    autonomy === null ? null : autonomy.evidence(scopedRule);
  if (
    isShellTool(toolName) &&
    sandboxProvider === null &&
    decisionState.decision !== "deny"
  ) {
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
    toolName,
    loopArgv,
    options,
    executionState,
    state: decisionState,
  });
  return {
    gate,
    decisionState,
    consultApproval: escalated.consultApproval,
    taintEscalated: escalated.taintEscalated,
    degradedShellEscalated: escalated.degradedShellEscalated,
    autonomyEvidence,
  };
}

async function tryReplayIdempotentMutation(input: {
  toolName: string;
  toolCallId: string;
  command: string | null;
  commandArgv: string[] | null;
  target: string;
  idempotencyKey: string;
  policy: ReturnType<typeof decidePolicy>;
  sandboxProvider: ReturnType<typeof resolveSandbox>;
  executionState: ReturnType<typeof executionStateFor>;
  options: ToolWrapOptions;
}): Promise<AnyToolResult | null> {
  const {
    toolName,
    toolCallId,
    command,
    commandArgv,
    target,
    idempotencyKey,
    policy,
    sandboxProvider,
    executionState,
    options,
  } = input;
  const expectedAfter = executionState.idempotentResults.get(idempotencyKey);
  if (expectedAfter === undefined) {
    return null;
  }
  const current = await snapshotFile(target);
  if (current.sha256 !== expectedAfter) {
    return null;
  }
  const result = alreadyAppliedResult(toolName, target, idempotencyKey);
  const message = resultText(result);
  await options.ledger.append(
    baseRecord(options, {
      source: evidenceSource(toolName),
      tool: toolName,
      toolCallId,
      decision: "allow",
      outcome: "completed",
      rule: "idempotency.already_applied",
      ruleSha256: recordHash({ rule: "idempotency.already_applied" }),
      policyLayers: policy.layers,
      approval: null,
      command,
      commandArgv,
      pathTarget: target,
      sandbox: NONE_SANDBOX,
      coverage: shellCoverage(toolName, true, sandboxProvider),
      coverageBasis: ["policy", "idempotency"],
      exitCode: null,
      durationMs: 0,
      beforeSha256: current.sha256,
      afterSha256: current.sha256,
      diffSha256: null,
      outputRef: null,
      outputSha256: outputSha(message),
      outputPreview: message,
      emptyResult: null,
      executor: null,
      idempotencyKey,
      reused: true,
    }),
  );
  return result;
}

async function recheckMutationSnapshot(
  isMutation: boolean,
  target: string | null,
  expected: FileSnapshot | null,
): Promise<{ rule: string; reason: string } | null> {
  if (!isMutation || target === null || expected === null) {
    return null;
  }
  let recheck: FileSnapshot | null = null;
  let issue: string | null = null;
  try {
    recheck = await snapshotFile(target);
  } catch (error) {
    issue = error instanceof Error ? error.message : String(error);
  }
  if (
    issue === null &&
    recheck !== null &&
    (recheck.exists !== expected.exists ||
      recheck.sha256 !== expected.sha256 ||
      recheck.mode !== expected.mode)
  ) {
    issue = "mutation target changed after the approval decision";
  }
  return issue === null ? null : { rule: "path.recheck", reason: issue };
}

async function checkPlanModeForToolCall(input: {
  toolName: string;
  toolCallId: string;
  command: string | null;
  commandArgv: string[] | null;
  target: string | null;
  options: ToolWrapOptions;
}): Promise<AnyToolResult | null> {
  const { toolName, toolCallId, command, commandArgv, target, options } = input;
  const planModeState = options.planMode?.() ?? null;
  if (planModeState === null || planModeState.mode === "off") {
    return null;
  }
  const planGate = evaluatePlanModeGate({
    state: planModeState,
    plan: options.currentPlan?.() ?? null,
    tool: toolName,
  });
  if (planGate.allowed) {
    return null;
  }
  const message = await denyPlanMode(options, {
    tool: toolName,
    toolCallId,
    command,
    commandArgv,
    pathTarget: target,
    rule: planGate.rule ?? "plan_mode.denied",
    reason: planGate.reason ?? "the active plan mode denied this call",
  });
  return textResult(message);
}

export async function wrapToolDefinition(
  definition: AnyToolDefinition,
  options: ToolWrapOptions,
): Promise<AnyToolDefinition> {
  const effectivePluginMeta = definition.pluginMeta ?? options.pluginMeta;
  const emitPluginToolCall = createPluginToolCallEmitter(
    effectivePluginMeta,
    options,
  );
  return {
    ...definition,
    async execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: ((partial: AnyToolResult) => void) | undefined,
      context: ExtensionToolContext,
    ): Promise<AnyToolResult> {
      if (toolCallId.length === 0) {
        throw new Error("tool call id is required");
      }
      const argumentValidation = validateSchema(definition.parameters, params);
      if (!argumentValidation.ok) {
        return recordInvalidToolArguments({
          toolName: definition.name,
          toolCallId,
          issues: argumentValidation.issues,
          options,
          effectivePluginMeta,
          emitPluginToolCall,
        });
      }
      const hookInput: ToolLifecycleHookInput = {
        tool: definition.name,
        tool_call_id: toolCallId,
        args_sha256: sha256Text(canonicalJson(params)),
        args_preview: boundedApprovalPreview(
          JSON.stringify(redactApprovalValue(params), null, 2),
        ),
      };
      let sandboxProvider = resolveSandbox(options.sandbox);
      if (
        isShellTool(definition.name) &&
        sandboxProvider !== null &&
        typeof sandboxProvider.awaitReady === "function"
      ) {
        const settled = await sandboxProvider.awaitReady();
        const refreshed = resolveSandbox(options.sandbox);
        sandboxProvider = refreshed === null ? null : settled;
      }
      const target = targetPath(definition.name, params, options.cwd);
      const isMutation =
        definition.name === "write" || definition.name === "edit";
      const commandArgv = definition.name === "exec" ? argvParam(params) : null;
      const command =
        definition.name === "bash" && typeof params["command"] === "string"
          ? params["command"]
          : null;
      const planDenied = await checkPlanModeForToolCall({
        toolName: definition.name,
        toolCallId,
        command,
        commandArgv,
        target,
        options,
      });
      if (planDenied !== null) {
        return planDenied;
      }
      const executionState = executionStateFor(options);
      const loopArgv = canonicalShellArgv(definition.name, params);
      const idempotencyKey = mutationIdempotencyKey(
        definition.name,
        target,
        params,
      );
      const approvalMode = resolveApprovalMode(options);
      const policy = evaluateToolPolicy(
        definition.name,
        params,
        options,
        approvalMode,
      );
      const releaseMutation =
        isMutation && target !== null
          ? await acquireToolMutation(target)
          : null;
      try {
        const before =
          isMutation && target !== null && policy.decision !== "deny"
            ? await snapshotFile(target)
            : null;

        let approvalEvidence: EvidenceRecord["approval"] = null;
        let reviewerEvidence: EvidenceRecord["reviewer"] = null;
        let unsandboxedOnce = false;
        const {
          gate,
          decisionState,
          consultApproval,
          taintEscalated,
          degradedShellEscalated,
          autonomyEvidence,
        } = await resolveToolDecisionState({
          toolName: definition.name,
          command,
          commandArgv,
          loopArgv,
          policy,
          approvalMode,
          sandboxProvider,
          executionState,
          options,
        });

        if (
          decisionState.decision === "allow" &&
          idempotencyKey !== null &&
          target !== null &&
          before !== null
        ) {
          const replayed = await tryReplayIdempotentMutation({
            toolName: definition.name,
            toolCallId,
            command,
            commandArgv,
            target,
            idempotencyKey,
            policy,
            sandboxProvider,
            executionState,
            options,
          });
          if (replayed !== null) {
            return replayed;
          }
        }

        if (decisionState.decision !== "deny" && consultApproval) {
          const approvalResult = await resolveApprovalAndReview({
            toolName: definition.name,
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
            state: decisionState,
          });
          approvalEvidence = approvalResult.approvalEvidence;
          reviewerEvidence = approvalResult.reviewerEvidence;
          unsandboxedOnce = approvalResult.unsandboxedOnce;
        }

        const execVerifyDenied = await verifyHeadlessExecCall({
          toolName: definition.name,
          toolCallId,
          commandArgv,
          policy,
          approvalEvidence,
          reviewerEvidence,
          autonomyEvidence,
          sandboxProvider,
          options,
        });
        if (execVerifyDenied !== null) {
          return execVerifyDenied;
        }

        let finalDecision = decisionState.decision;
        let finalRule = decisionState.rule;
        let finalRuleSha256 = decisionState.ruleSha256;
        let finalReason = decisionState.reason;
        const budgetExceeded = decisionState.budgetExceeded;

        const prepareAttempt = async (
          expected: FileSnapshot | null,
        ): Promise<{ rule: string; reason: string } | null> => {
          try {
            await options.beforeToolHook?.(hookInput);
          } catch (error) {
            return {
              rule: "hook.before_tool",
              reason: error instanceof Error ? error.message : String(error),
            };
          }
          return recheckMutationSnapshot(isMutation, target, expected);
        };
        const hookIssue = await prepareAttempt(before);
        if (hookIssue !== null) {
          finalDecision = "deny";
          finalRule = hookIssue.rule;
          finalRuleSha256 = recordHash({ rule: finalRule });
          finalReason = hookIssue.reason;
        }

        if (finalDecision !== "allow") {
          return recordDeniedToolCall({
            toolName: definition.name,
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
          });
        }

        const mayMutateWorktree = isMutation || definition.name === "bash";
        const shadowBeforeTree =
          mayMutateWorktree &&
          options.shadowGit !== null &&
          options.shadowGit !== undefined
            ? await options.shadowGit.captureWorktree().catch(() => null)
            : null;
        const execOutcome = await executeWithVerifyAndRetry({
          definition,
          toolCallId,
          params,
          signal,
          onUpdate,
          context,
          unsandboxedOnce,
          isMutation,
          target,
          before,
          command,
          commandArgv,
          policy,
          approvalEvidence,
          reviewerEvidence,
          autonomyEvidence,
          idempotencyKey,
          hookInput,
          options,
          prepareAttempt,
        });
        return finalizeCompletedToolCall({
          toolName: definition.name,
          toolCallId,
          params,
          isMutation,
          mayMutateWorktree,
          target,
          command,
          commandArgv,
          before,
          after: execOutcome.after,
          shadowBeforeTree,
          signal,
          result: execOutcome.result,
          executionError: execOutcome.executionError,
          hookFailure: execOutcome.hookFailure,
          durationMs: execOutcome.durationMs,
          finalRule,
          finalReason,
          policy,
          approvalEvidence,
          reviewerEvidence,
          autonomyEvidence,
          verifyEvidence: execOutcome.verifyEvidence,
          retryEvidence: execOutcome.retryEvidence,
          idempotencyKey,
          unsandboxedOnce,
          sandboxProvider,
          effectivePluginMeta,
          executionState,
          options,
          emitPluginToolCall,
        });
      } finally {
        releaseMutation?.();
      }
    },
  };
}

export async function wrapToolDefinitions(
  definitions: readonly AnyToolDefinition[],
  options: ToolWrapOptions,
): Promise<AnyToolDefinition[]> {
  const wrapped: AnyToolDefinition[] = [];
  for (const definition of definitions) {
    wrapped.push(await wrapToolDefinition(definition, options));
  }
  return wrapped;
}

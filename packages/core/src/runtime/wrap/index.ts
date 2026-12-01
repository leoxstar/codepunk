import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { EvidenceRecord } from "codepunk-protocol";
import { validateSchema } from "codepunk-protocol";
import { redactOutputPreview } from "../../foundation/artifacts/index.ts";
import { outputSha } from "../../foundation/evidence/index.ts";
import {
  resolvePermissionGate,
  shellUnavailableReason as defaultShellUnavailableReason,
} from "../../security/permissions/index.ts";
import { canonicalJson, recordHash, sha256Text } from "../../platform/hash.ts";
import { relativeDisplayPath } from "../../platform/path.ts";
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
  diffHash,
  evidenceSource,
  executionStateFor,
  extractTaintOrigin,
  isShellTool,
  memoryEvidence,
  memoryRetrieval,
  mutationIdempotencyKey,
  redactApprovalValue,
  resolveApprovalMode,
  resolveSandbox,
  resultText,
  shellCoverage,
  snapshotFile,
  structuredNumber,
  targetPath,
  textResult,
  verifyMutationResult,
} from "./helpers.ts";
import { annotateMutationResult, prepareToolOutput } from "./post-exec.ts";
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

export async function wrapToolDefinition(
  definition: AnyToolDefinition,
  options: ToolWrapOptions,
): Promise<AnyToolDefinition> {
  const effectivePluginMeta = definition.pluginMeta ?? options.pluginMeta;
  const emitPluginToolCall = async (input: {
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
        const message = `invalid tool arguments: ${argumentValidation.issues
          .map((issue) => `${issue.path} ${issue.message}`)
          .join("; ")}`;
        await options.ledger.append(
          baseRecord(options, {
            source: evidenceSource(definition.name, effectivePluginMeta),
            tool: definition.name,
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
      const autonomy = options.autonomy ?? null;
      const target = targetPath(definition.name, params, options.cwd);
      const isMutation =
        definition.name === "write" || definition.name === "edit";
      const commandArgv = definition.name === "exec" ? argvParam(params) : null;
      const command =
        definition.name === "bash" && typeof params["command"] === "string"
          ? params["command"]
          : null;
      const planModeState = options.planMode?.() ?? null;
      if (planModeState !== null && planModeState.mode !== "off") {
        const planGate = evaluatePlanModeGate({
          state: planModeState,
          plan: options.currentPlan?.() ?? null,
          tool: definition.name,
        });
        if (!planGate.allowed) {
          const message = await denyPlanMode(options, {
            tool: definition.name,
            toolCallId,
            command,
            commandArgv,
            pathTarget: target,
            rule: planGate.rule ?? "plan_mode.denied",
            reason: planGate.reason ?? "the active plan mode denied this call",
          });
          return textResult(message);
        }
      }
      const executionState = executionStateFor(options);
      const executionPolicy = toolExecutionPolicy(definition.name);
      const loopArgv = canonicalShellArgv(definition.name, params);
      const idempotencyKey = mutationIdempotencyKey(
        definition.name,
        target,
        params,
      );
      const approvalMode = resolveApprovalMode(options);
      const policy = decidePolicy(
        policyRequestForCall({
          tool: definition.name,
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
          ...(options.writeSet !== undefined
            ? { writeSet: options.writeSet }
            : {}),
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
        const gate = await resolvePermissionGate({
          policy,
          autonomy,
          approvalMode,
          tool: definition.name,
          command,
          argv: commandArgv,
          cwd: options.cwd,
        });
        const scopedRule = gate.scoped_rule;
        const escalated = applyShellEscalations({
          tool: definition.name,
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
        const autonomyEvidence = () =>
          autonomy === null ? null : autonomy.evidence(scopedRule);
        if (isShellTool(definition.name) && sandboxProvider === null) {
          if (decisionState.decision !== "deny") {
            decisionState.decision = "deny";
            decisionState.rule = "sandbox.unavailable";
            decisionState.ruleSha256 = recordHash({ rule: decisionState.rule });
            decisionState.reason =
              typeof options.shellUnavailableReason === "function"
                ? options.shellUnavailableReason()
                : (options.shellUnavailableReason ??
                  defaultShellUnavailableReason("required"));
          }
        }

        await applyLoopAndBudgetGuards({
          toolName: definition.name,
          loopArgv,
          options,
          executionState,
          state: decisionState,
        });

        if (
          decisionState.decision === "allow" &&
          idempotencyKey !== null &&
          target !== null &&
          before !== null
        ) {
          const expectedAfter =
            executionState.idempotentResults.get(idempotencyKey);
          if (expectedAfter !== undefined) {
            const current = await snapshotFile(target);
            if (current.sha256 === expectedAfter) {
              const result = alreadyAppliedResult(
                definition.name,
                target,
                idempotencyKey,
              );
              const message = resultText(result);
              await options.ledger.append(
                baseRecord(options, {
                  source: evidenceSource(definition.name),
                  tool: definition.name,
                  toolCallId,
                  decision: "allow",
                  outcome: "completed",
                  rule: "idempotency.already_applied",
                  ruleSha256: recordHash({
                    rule: "idempotency.already_applied",
                  }),
                  policyLayers: policy.layers,
                  approval: null,
                  command,
                  commandArgv,
                  pathTarget: target,
                  sandbox: NONE_SANDBOX,
                  coverage: shellCoverage(
                    definition.name,
                    true,
                    sandboxProvider,
                  ),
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

        const recheckMutation = async (
          expected: FileSnapshot | null,
        ): Promise<{ rule: string; reason: string } | null> => {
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
          return issue === null
            ? null
            : { rule: "path.recheck", reason: issue };
        };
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
          return recheckMutation(expected);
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
        const hookIssue = await prepareAttempt(before);
        if (hookIssue !== null) {
          finalDecision = "deny";
          finalRule = hookIssue.rule;
          finalRuleSha256 = recordHash({ rule: finalRule });
          finalReason = hookIssue.reason;
        }

        if (finalDecision !== "allow") {
          const guidance = approvalEvidence?.guidance;
          const message = `${
            finalRule.startsWith("hook.")
              ? `blocked by ${finalRule.slice("hook.".length)} hook: ${finalReason}`
              : `denied: ${finalRule} (${finalReason})`
          }${guidance === undefined ? "" : `\nUser guidance: ${guidance}`}`;
          await options.ledger.append(
            baseRecord(options, {
              source: evidenceSource(definition.name),
              tool: definition.name,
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
              coverage: shellCoverage(definition.name, false, sandboxProvider),
              coverageBasis: ["policy"],
              exitCode: null,
              durationMs: 0,
              beforeSha256: before?.sha256 ?? null,
              afterSha256: before?.sha256 ?? null,
              diffSha256: null,
              outputRef: null,
              outputSha256: outputSha(message),
              outputPreview: message,
              emptyResult:
                definition.name === "read" || definition.name === "search"
                  ? true
                  : null,
              executor: null,
              ...(effectivePluginMeta === undefined
                ? {}
                : { pluginMeta: effectivePluginMeta }),
              ...(budgetExceeded === undefined ? {} : { budgetExceeded }),
              ...(definition.name === "memory_search"
                ? {
                    memory: memoryEvidence(
                      params,
                      null,
                      options.memoryCap ??
                        (typeof params["limit"] === "number"
                          ? params["limit"]
                          : 0),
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
          return textResult(message);
        }

        const mayMutateWorktree = isMutation || definition.name === "bash";
        const shadowBeforeTree =
          mayMutateWorktree &&
          options.shadowGit !== null &&
          options.shadowGit !== undefined
            ? await options.shadowGit.captureWorktree().catch(() => null)
            : null;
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
        let after =
          isMutation && target !== null ? await snapshotFile(target) : null;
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
            const reason =
              verifyEvidence.reason ?? "the mutation verifier failed";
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
                retry: {
                  attempt: 0,
                  max_attempts: maxAttempts,
                  reason,
                },
              }),
            );
            retryEvidence = {
              attempt: 1,
              max_attempts: maxAttempts,
              reason,
            };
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
          (definition.name === "web_fetch" ||
            definition.name === "web_search") &&
          executionState.taintedBy === null
        ) {
          executionState.taintedBy = extractTaintOrigin(
            definition.name,
            params,
          );
        }
        const { effectiveOutput, artifact, boundedResult } =
          await prepareToolOutput({
            toolName: definition.name,
            result,
            command,
            commandArgv,
            options,
          });
        const exitCode = isShellTool(definition.name)
          ? structuredNumber(result, "exit_code")
          : null;
        const effectiveShellProvider = unsandboxedOnce
          ? new UnsandboxedShell()
          : sandboxProvider;
        const sandbox =
          isShellTool(definition.name) && effectiveShellProvider !== null
            ? effectiveShellProvider.descriptor
            : NONE_SANDBOX;
        const coverage = shellCoverage(
          definition.name,
          true,
          effectiveShellProvider,
        );
        const beforeBytes = before?.bytes ?? Buffer.alloc(0);
        const afterBytes = after?.bytes ?? beforeBytes;
        const label =
          target === null
            ? definition.name
            : relativeDisplayPath(options.cwd, target);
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
              tool: definition.name as "write" | "edit",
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
              tool: definition.name as "bash" | "write" | "edit",
              label:
                definition.name === "bash"
                  ? (command ?? "bash")
                  : relativeDisplayPath(
                      options.workspaceRoot,
                      target ?? options.cwd,
                    ),
              beforeTree: shadowBeforeTree,
            })
            .catch(() => null);
        }
        if (
          outcome === "completed" &&
          idempotencyKey !== null &&
          after !== null
        ) {
          executionState.idempotentResults.set(idempotencyKey, after.sha256);
        }
        await options.ledger.append(
          baseRecord(options, {
            source: evidenceSource(definition.name),
            tool: definition.name,
            toolCallId,
            decision: hookFailure === null ? "allow" : "deny",
            outcome,
            rule: hookFailure?.rule ?? finalRule,
            ruleSha256: recordHash({
              rule: hookFailure?.rule ?? finalRule,
            }),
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
                : isShellTool(definition.name)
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
              definition.name === "read" || definition.name === "search"
                ? effectiveOutput.trim().length === 0
                : null,
            executor:
              isShellTool(definition.name) && effectiveShellProvider !== null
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
            ...(definition.name === "memory_search"
              ? {
                  memory: memoryEvidence(
                    params,
                    result,
                    options.memoryCap ??
                      (typeof params["limit"] === "number"
                        ? params["limit"]
                        : 0),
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
        if (definition.name === "memory_search") {
          const retrieval = memoryRetrieval(result);
          if (retrieval !== null) {
            await options.onMemorySearch?.(retrieval);
          }
        }
        return annotateMutationResult({
          toolName: definition.name,
          isMutation,
          target,
          label,
          outcome,
          before,
          after,
          params,
          result: boundedResult,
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

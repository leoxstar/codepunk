import type { HookEvidence } from "codepunk-protocol";
import { createPiHost, type PiHost } from "../adapters/pi/index.ts";
import { piSettings } from "../../foundation/config/index.ts";
import { readEvidenceFile } from "../../foundation/evidence/index.ts";
import { isFallbackModel } from "../../state/model/fallback.ts";
import { summarizeSessionModelUsage } from "../../state/model/index.ts";
import { shellUnavailableReason } from "../../security/permissions/index.ts";
import { createUlid } from "../../platform/hash.ts";
import type { IsolatedPluginBundle } from "../plugin/runtime-bridge.ts";
import {
  appendEvidenceIndex,
  deriveAndWriteVerdict,
  evidenceRunPath,
} from "../../security/verdict/store.ts";
import {
  readPlanModeState,
  readWorkState,
} from "../../capabilities/work/index.ts";
import {
  bootstrapRuntimeWorkspace,
  initializeRuntimeServices,
} from "./bootstrap.ts";
import {
  createRuntimeControls,
  recordPostHookStartupEvents,
  recordPreHookStartupEvents,
  startDeferredMcpLoad,
} from "./controls.ts";
import {
  closePendingSandboxForStartupFailure,
  signStandalone,
  verifyHeadlessExec,
} from "./helpers.ts";
import { createRuntimeReloaders } from "./reloaders.ts";
import { initializeRuntimeSandbox } from "./sandbox-setup.ts";
import {
  RunLedger,
  type AgentSession,
  type AgentSessionServices,
  type CodepunkRuntime,
  type ConfigReloadResult,
  type McpReloadResult,
  type McpReloadSkip,
  type PluginReloadResult,
  type RuntimeOptions,
  type RuntimeSignResult,
  type SessionManager,
  type SkillReloadResult,
} from "./types.ts";

export {
  RunLedger,
  signStandalone,
  type AgentSession,
  type AgentSessionServices,
  type CodepunkRuntime,
  type ConfigReloadResult,
  type McpReloadResult,
  type McpReloadSkip,
  type PluginReloadResult,
  type RuntimeOptions,
  type RuntimeSignResult,
  type SessionManager,
  type SkillReloadResult,
};

export async function createRuntime(
  options: RuntimeOptions,
): Promise<CodepunkRuntime> {
  const startupCleanup: { current: (() => Promise<void>) | null } = {
    current: null,
  };
  const resourceCleanups: Array<() => Promise<void>> = [];
  try {
    return await createRuntimeInner(options, startupCleanup, resourceCleanups);
  } catch (error) {
    await closePendingSandboxForStartupFailure(startupCleanup);
    for (let index = resourceCleanups.length - 1; index >= 0; index -= 1) {
      await resourceCleanups[index]!().catch(() => undefined);
    }
    throw error;
  }
}

function createRuntimePiHost(input: {
  options: RuntimeOptions;
  workspace: Awaited<ReturnType<typeof bootstrapRuntimeWorkspace>>;
  initialized: Awaited<ReturnType<typeof initializeRuntimeServices>>;
  sandboxSetup: ReturnType<typeof initializeRuntimeSandbox>;
  initialRunId: string;
  appendHookEvidence: (evidence: HookEvidence) => Promise<void>;
  runEnded: (runId: string) => Promise<void>;
}): Promise<PiHost> {
  const {
    options,
    workspace,
    initialized,
    sandboxSetup,
    initialRunId,
    appendHookEvidence,
    runEnded,
  } = input;
  const {
    paths,
    workspaceTrust,
    hooks,
    config,
    policy,
    headlessPolicy,
    memory,
    pluginState,
    skills,
    readableSkillFiles,
    writeSetWithAdditionalRoots,
    autonomy,
  } = workspace;
  const {
    modelRuntime,
    selectedModel,
    reviewer,
    session,
    checkpoints,
    shadowGit,
    mcp,
    settingsContextWindow,
    configuredContext,
    state,
    ledger,
    approval,
    layers,
    tools,
  } = initialized;
  const sessionSandboxMode = config.sandbox.mode;

  return createPiHost({
    cwd: paths.cwd,
    workspaceRoot: paths.deliveryRoot,
    additionalRoots: paths.additionalRoots,
    deliveryRoot: paths.deliveryRoot,
    codepunkHome: paths.home,
    sessionId: session.sessionId,
    runId: initialRunId,
    writeSet: writeSetWithAdditionalRoots,
    readableSkillFiles,
    filesystem: config.filesystem.mode,
    userRules: [...policy.userRules, ...(headlessPolicy?.rules ?? [])],
    projectRules: policy.projectRules,
    layers,
    mode: options.headless === true ? "headless" : "interactive",
    approval,
    autonomy,
    ledger,
    reviewer,
    sandbox: () => {
      if (sandboxSetup.getShellPreflightIssue() !== null) {
        return null;
      }
      if (
        sandboxSetup.isDegradedUnsandboxedFallback() &&
        !sandboxSetup.canFallbackToHumanApprovedShell()
      ) {
        return null;
      }
      return sandboxSetup.pendingSandboxProvider();
    },
    forceShellApproval: () => sandboxSetup.isDegradedUnsandboxedFallback(),
    userBashUnsandboxed: () =>
      options.headless !== true && config.sandbox.user_bash === "uncovered",
    closeSandbox: false,
    approvalMode: () => config.approval.mode,
    planMode: () => readPlanModeState(session.allEvents),
    currentPlan: () => readWorkState(session.allEvents).plan,
    networkAllowedDomains: config.sandbox.network_allow,
    networkDeniedDomains: config.sandbox.network_deny,
    shellUnavailableReason: () => {
      const issue = sandboxSetup.getShellPreflightIssue();
      return issue === null
        ? shellUnavailableReason(sessionSandboxMode)
        : `${shellUnavailableReason(sessionSandboxMode)} (${issue})`;
    },
    context: configuredContext,
    artifactsDir: paths.artifactsDir,
    checkpoints,
    shadowGit,
    projectTrusted: () => workspaceTrust.grants.config,
    artifactThresholdTokens: config.context.artifact_threshold_tokens,
    maxToolOutputTokens: config.context.max_tool_output_tokens,
    truncation: config.context.truncation,
    truncationThreshold: config.context.truncation_threshold,
    beforeToolHook: async (hookInput) => {
      await hooks.run("before_tool", hookInput, appendHookEvidence);
    },
    afterToolHook: async (hookInput) => {
      await hooks.run("after_tool", hookInput, appendHookEvidence);
    },
    beforeStopHook: async (hookInput) => {
      await hooks.run("before_stop", hookInput, appendHookEvidence);
    },
    sessionStore: session,
    settings: piSettings(config, settingsContextWindow),
    enabledTools: tools,
    memory,
    autoMemorySummary: config.memory.auto_summary,
    disableUserBash: pluginState.current.summary.enabled,
    extensionPaths: pluginState.current.legacyExtensionPaths,
    ...(options.additionalExtensionFactories !== undefined
      ? { additionalExtensionFactories: options.additionalExtensionFactories }
      : {}),
    bindMode: options.bindMode ?? (options.headless === true ? "print" : "tui"),
    modelRuntime,
    ...(selectedModel !== undefined ? { model: selectedModel } : {}),
    ...(selectedModel !== undefined && config.model.fallback.length > 0
      ? {
          fallbackModels: config.model.fallback,
          fallbackAllowCrossProvider:
            config.model.fallback_allow_cross_provider,
        }
      : {}),
    ...(config.model.thinking !== undefined
      ? { thinkingLevel: config.model.thinking as never }
      : {}),
    budget: {
      ...(config.budget.max_tokens === null
        ? {}
        : { maxTokens: config.budget.max_tokens }),
      ...(config.budget.max_cost_usd === null
        ? {}
        : { maxCostUsd: config.budget.max_cost_usd }),
      maxToolCalls: config.budget.max_tool_calls,
      maxWallMs: config.budget.max_wall_ms,
    },
    ...(state !== null ? { restore: state } : {}),
    runtimeFacts: {
      now: () => options.now?.() ?? new Date(),
      ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    },
    ...(headlessPolicy !== null
      ? {
          verifyExec: (argv: readonly string[], cwd: string) =>
            verifyHeadlessExec(headlessPolicy, argv, cwd),
        }
      : {}),
    onRunStart: async (runId: string) => {
      await ledger.prepare(runId);
    },
    onRunEnd: runEnded,
    extraTools: [
      ...mcp.tools,
      ...mcp.resourceTools,
      ...pluginState.current.tools,
    ],
    ...(options.questionChannel !== undefined
      ? { questionChannel: options.questionChannel }
      : {}),
    ...(options.subagentExecutor !== undefined
      ? { subagentExecutor: options.subagentExecutor }
      : {}),
    ...(skills.block.length > 0 ? { extraInstruction: skills.block } : {}),
  });
}

type RuntimeWorkspaceState = Awaited<
  ReturnType<typeof bootstrapRuntimeWorkspace>
>;
type RuntimeServicesState = Awaited<
  ReturnType<typeof initializeRuntimeServices>
>;

function assembleCodepunkRuntime(input: {
  workspace: RuntimeWorkspaceState;
  initialized: RuntimeServicesState;
  sandboxSetup: ReturnType<typeof initializeRuntimeSandbox>;
  host: PiHost;
  primaryModel: PiHost["primaryModel"];
  applyApprovalMode: ReturnType<
    typeof createRuntimeControls
  >["applyApprovalMode"];
  planMode: ReturnType<typeof createRuntimeControls>["planMode"];
  reloaders: ReturnType<typeof createRuntimeReloaders>;
  appendHookEvidence: (evidence: HookEvidence) => Promise<void>;
  getMcp: () => RuntimeServicesState["mcp"];
  getMcpStatus: () => CodepunkRuntime["mcpStatus"];
  getMcpReady: () => Promise<void>;
  mcpStartupWarnings: string[];
  markDisposed: () => void;
}): CodepunkRuntime {
  const {
    workspace,
    initialized,
    sandboxSetup,
    host,
    primaryModel,
    applyApprovalMode,
    planMode,
    reloaders,
    appendHookEvidence,
    getMcp,
    getMcpStatus,
    getMcpReady,
    mcpStartupWarnings,
    markDisposed,
  } = input;
  const {
    project,
    paths,
    config,
    configOverrides,
    loadedConfig,
    policy,
    pluginState,
    skillState,
    bare,
    disableContext,
    disableSkills,
    disablePlugins,
    disableMcp,
    workspaceTrust,
    memory,
    autonomy,
    hooks,
  } = workspace;
  const { session, checkpoints, shadowGit, ledger, approval } = initialized;

  return {
    project,
    paths,
    config,
    configOverrides,
    loadedConfig,
    policy,
    get plugins() {
      return pluginState.current.summary;
    },
    get skills() {
      return skillState.current.skills;
    },
    isolation: {
      bare,
      context: disableContext,
      skills: disableSkills,
      plugins: disablePlugins,
      mcp: disableMcp,
      memory: bare,
    },
    get mcpServers() {
      return getMcp().servers;
    },
    get mcpStatus() {
      return getMcpStatus();
    },
    get mcpReady() {
      return getMcpReady();
    },
    get mcpStartupWarnings() {
      return mcpStartupWarnings;
    },
    workspaceTrust,
    memory,
    session,
    checkpoints,
    shadowGit,
    ledger,
    get sandbox() {
      return sandboxSetup.getSandbox();
    },
    sandboxReady: sandboxSetup.runtimeSandboxReady,
    async shellPreflightSettled() {
      await sandboxSetup.shellPreflightSettled;
    },
    get shellPreflightIssue() {
      return sandboxSetup.getShellPreflightIssue();
    },
    autonomy,
    approval,
    host,
    primaryModel,
    fallbackModels: host.fallbackModels,
    runId: host.currentRunId,
    evidencePath: ledger.filePath,
    permissionSnapshot: {
      filesystem: config.filesystem.mode,
      readOnly: config.autonomy.profile === "read-only",
      networkAllow: [...config.sandbox.network_allow],
      networkDeny: [...config.sandbox.network_deny],
    },
    usage() {
      const stats = host.session.getSessionStats();
      return summarizeSessionModelUsage(session.allEvents, {
        ...stats.tokens,
        cost: stats.cost,
      });
    },
    setApprovalMode: applyApprovalMode,
    planMode,
    ...reloaders,
    async dispose() {
      markDisposed();
      let hookFailure: unknown = null;
      const sandboxClosed = sandboxSetup.closePendingSandbox();
      try {
        await hooks.run(
          "session_end",
          {
            session_id: session.sessionId,
            cwd: paths.cwd,
            project_id: paths.projectId,
          },
          appendHookEvidence,
        );
      } catch (error) {
        hookFailure = error;
      }
      await pluginState.current.close().catch(() => undefined);
      await getMcpReady().catch(() => undefined);
      await getMcp().close();
      autonomy.revoke();
      await host
        .recordEvent("autonomy/revoked", {
          profile: autonomy.profile,
          reason: "session_end",
        })
        .catch(() => undefined);
      await host.dispose();
      await sandboxClosed;
      if (hookFailure !== null) {
        throw hookFailure;
      }
    },
  };
}

async function createRuntimeInner(
  options: RuntimeOptions,
  startupCleanup: { current: (() => Promise<void>) | null },
  resourceCleanups: Array<() => Promise<void>>,
): Promise<CodepunkRuntime> {
  const workspace = await bootstrapRuntimeWorkspace(options, resourceCleanups);
  const {
    environment,
    configOverrides,
    disableSkills,
    disablePlugins,
    disableMcp,
    paths,
    workspaceTrust,
    hooks,
    loadedConfig,
    config,
    windowsShell,
    readOnly,
    pluginState,
    skills,
    readableSkillFiles,
    skillState,
    writeSetWithAdditionalRoots,
    autonomy,
  } = workspace;

  const initialRunId =
    options.runId ?? createUlid(options.now?.() ?? new Date());
  const hostRef: { current: PiHost | null } = { current: null };
  const appendHookEvidence = async (evidence: HookEvidence): Promise<void> => {
    if (hostRef.current === null) {
      throw new Error("hook evidence cannot be written before the host exists");
    }
    await hostRef.current.recordEvent("hook/result", evidence);
  };

  const sandboxSetup = initializeRuntimeSandbox({
    options,
    paths,
    config,
    loadedConfig,
    windowsShell,
    writeSetWithAdditionalRoots,
    hostRef,
    getInitialRunId: () => initialRunId,
    startupCleanup,
  });

  const initialized = await initializeRuntimeServices({
    options,
    workspace,
    sandboxSetup,
    initialRunId,
    startupCleanup,
    resourceCleanups,
  });
  const {
    session,
    mcpStarts,
    startDeferredMcp,
    projectMcpTrusted,
    ledger,
    approval,
    interactiveApprovalChannel,
  } = initialized;
  let mcp = initialized.mcp;
  let mcpStatus: CodepunkRuntime["mcpStatus"] = initialized.mcpStatus;
  let mcpReady: Promise<void> = Promise.resolve();
  const mcpStartupWarnings: string[] = [];

  const runEnded = async (runId: string): Promise<void> => {
    const evidence = await readEvidenceFile(
      evidenceRunPath(paths, session.sessionId, runId),
    );
    if (evidence.records.length > 0) {
      await appendEvidenceIndex(
        paths,
        session.sessionId,
        runId,
        evidence.records,
      );
      await deriveAndWriteVerdict({
        paths,
        sessionId: session.sessionId,
        runId,
        evidencePath: evidenceRunPath(paths, session.sessionId, runId),
        events: session.allEvents,
        ...(options.now !== undefined ? { now: options.now() } : {}),
      });
    }
  };

  const host = await createRuntimePiHost({
    options,
    workspace,
    initialized,
    sandboxSetup,
    initialRunId,
    appendHookEvidence,
    runEnded,
  });
  for (const diagnostic of host.services.diagnostics) {
    if (
      (diagnostic.type === "warning" || diagnostic.type === "error") &&
      diagnostic.message.length > 0 &&
      !loadedConfig.warnings.includes(diagnostic.message)
    ) {
      loadedConfig.warnings.push(diagnostic.message);
    }
  }
  resourceCleanups.push(async () => {
    await host.dispose();
  });

  hostRef.current = host;
  const wirePluginBundle = async (
    bundle: IsolatedPluginBundle,
  ): Promise<void> => {
    bundle.bindProductToolExecutor((input) =>
      host.executeProductToolAsPlugin(input),
    );
    await bundle.flushLifecycleEvents(async (kind, data) => {
      await host.recordEvent(kind, data).catch(() => undefined);
    });
  };
  await wirePluginBundle(pluginState.current);

  await recordPreHookStartupEvents({ host, autonomy, workspaceTrust });
  try {
    await hooks.run(
      "session_start",
      {
        session_id: session.sessionId,
        cwd: paths.cwd,
        project_id: paths.projectId,
      },
      appendHookEvidence,
    );
  } catch (error) {
    await closePendingSandboxForStartupFailure(startupCleanup);
    await pluginState.current.close().catch(() => undefined);
    await host.dispose().catch(() => undefined);
    throw error;
  }
  await recordPostHookStartupEvents({ host, skills, mcpStarts });

  let runtimeDisposed = false;
  if (startDeferredMcp) {
    mcpReady = startDeferredMcpLoad({
      paths,
      projectMcpTrusted,
      host,
      pluginState,
      runDeferredMcpReload: options.runDeferredMcpReload,
      isDisposed: () => runtimeDisposed,
      getMcp: () => mcp,
      setMcp: (next) => {
        mcp = next;
      },
      setMcpStatus: (status) => {
        mcpStatus = status;
      },
      mcpStartupWarnings,
    });
  }

  const { applyApprovalMode, applyAutonomy, planMode } = createRuntimeControls({
    config,
    paths,
    host,
    session,
    approval,
    interactiveApprovalChannel,
    autonomy,
    pluginState,
    getMcp: () => mcp,
    getSandbox: () => sandboxSetup.getSandbox(),
    readOnly,
    now: options.now,
  });

  const primaryModel =
    host.primaryModel ??
    (host.session.model !== undefined && !isFallbackModel(host.session.model)
      ? host.session.model
      : undefined);

  const reloaders = createRuntimeReloaders({
    options,
    paths,
    environment,
    config,
    configOverrides,
    workspaceTrust,
    host,
    session,
    ledger,
    autonomy,
    disableSkills,
    disablePlugins,
    disableMcp,
    projectMcpTrusted,
    readableSkillFiles,
    skillState,
    pluginState,
    getMcp: () => mcp,
    setMcp: (next) => {
      mcp = next;
    },
    getPrimaryModel: () => primaryModel,
    applyApprovalMode,
    applyAutonomy,
    wirePluginBundle,
  });

  return assembleCodepunkRuntime({
    workspace,
    initialized,
    sandboxSetup,
    host,
    primaryModel,
    applyApprovalMode,
    planMode,
    reloaders,
    appendHookEvidence,
    getMcp: () => mcp,
    getMcpStatus: () => mcpStatus,
    getMcpReady: () => mcpReady,
    mcpStartupWarnings,
    markDisposed: () => {
      runtimeDisposed = true;
    },
  });
}

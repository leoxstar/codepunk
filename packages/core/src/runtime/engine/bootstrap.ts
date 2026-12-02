import { promises as fs } from "node:fs";
import path from "node:path";
import { ApprovalBroker } from "../../security/approval/index.ts";
import {
  AutonomyController,
  type AutonomyRegistration,
  type ScopedRule,
} from "../../security/autonomy/index.ts";
import { loadScopedRules } from "../../security/autonomy/scoped-rules.ts";
import { HookRunner } from "../../capabilities/hooks/hooks.ts";
import {
  CheckpointStore,
  ShadowGitStore,
} from "../../state/checkpoints/index.ts";
import { ConfigError, loadConfig } from "../../foundation/config/index.ts";
import {
  headlessLayer,
  loadHeadlessPolicy,
  loadPolicyFiles,
  type HeadlessPolicy,
} from "../../security/policy/loader.ts";
import { loadContext } from "../../state/context/index.ts";
import {
  emptyMcpBundle,
  findProjectMcpConfigs,
  loadMcpTools,
  type McpBundle,
  type McpServerStart,
} from "../../capabilities/mcp/index.ts";
import { MemoryManager } from "../../state/memory/index.ts";
import {
  ModelError,
  openModelRuntime,
  resolveConfiguredModel,
  resolveFallbackContextWindow,
} from "../../state/model/index.ts";
import { filesystemFullStartupIssue } from "../../security/permissions/index.ts";
import { relativeDisplayPath } from "../../platform/path.ts";
import {
  assertProjectConfigSafe,
  ensureCodepunkHome,
  ensureProjectConfigDir,
  ensureProjectRegistration,
  findDeliveryRoot,
  projectPaths,
  resolveAdditionalWorkspaceRoots,
} from "../../platform/paths.ts";
import {
  loadIsolatedPluginBundle,
  type IsolatedPluginBundle,
} from "../plugin/runtime-bridge.ts";
import { initializeStateVersion } from "../../state/retention/lifecycle.ts";
import {
  DeferredActionReviewer,
  resolveActionReviewer,
  type ActionReviewer,
} from "../reviewer/index.ts";
import { resolveWindowsShell } from "../../security/sandbox/index.ts";
import { isBenignTailEventKind } from "../../state/session/index.ts";
import {
  loadSkills,
  type SkillBundle,
} from "../../capabilities/skills/index.ts";
import {
  resolveWorkspaceTrust,
  skippedProjectResources,
} from "../../foundation/trust/index.ts";
import {
  closePendingSandboxForStartupFailure,
  effectiveTools,
  openSession,
  pathsHome,
  sessionSelectorIssue,
} from "./helpers.ts";
import type { initializeRuntimeSandbox } from "./sandbox-setup.ts";
import {
  RunLedger,
  type CodepunkRuntime,
  type RuntimeOptions,
} from "./types.ts";

export async function bootstrapRuntimeWorkspace(
  options: RuntimeOptions,
  resourceCleanups: Array<() => Promise<void>>,
) {
  const selectorIssue = sessionSelectorIssue(options);
  if (selectorIssue !== null) {
    throw new Error(selectorIssue);
  }
  const environment = options.environment ?? process.env;
  const configOverrides = { ...(options.configOverrides ?? {}) };
  const project = await findDeliveryRoot(options.cwd);
  const home = pathsHome(options.environment);
  const bare = options.bare === true;
  const disableSkills = bare || options.disableSkills === true;
  const disablePlugins = bare || options.disablePlugins === true;
  const disableMcp = bare || options.disableMcp === true;
  const additionalRoots = await resolveAdditionalWorkspaceRoots({
    cwd: project.cwd,
    primaryRoot: project.deliveryRoot,
    codepunkHome: home,
    directories: options.additionalDirs ?? [],
  });
  const paths = projectPaths(project, home, additionalRoots);
  const [workspaceTrust] = await Promise.all([
    resolveWorkspaceTrust({
      cwd: project.cwd,
      root: project.deliveryRoot,
      home: paths.home,
      includeSkills: !disableSkills,
      includeInstructions: !bare,
      ...(options.projectTrust === undefined
        ? {}
        : {
            override: options.projectTrust,
            source: options.projectTrustSource ?? ("flag" as const),
            savedPath: options.projectTrustSavedPath ?? null,
          }),
    }),
    initializeStateVersion(paths.home).then(() =>
      ensureCodepunkHome(paths.home),
    ),
  ]);
  const hooks = new HookRunner({
    deliveryRoot: paths.deliveryRoot,
    userHome: paths.home,
    cwd: paths.cwd,
    projectTrusted: workspaceTrust.grants.config,
  });
  const projectResourceRequested =
    workspaceTrust.grants.config || workspaceTrust.grants.policy;
  const projectConfigSafety = projectResourceRequested
    ? await assertProjectConfigSafe(paths)
    : "project config and policy are not trusted";
  await ensureProjectRegistration(project, paths);
  if (projectConfigSafety === null && projectResourceRequested) {
    await ensureProjectConfigDir(paths);
  }
  const loadedConfig = await loadConfig(paths, environment, configOverrides, {
    projectTrusted: workspaceTrust.grants.config,
  });
  const config = loadedConfig.config;
  const windowsShell = await resolveWindowsShell(
    config.tools.shell,
    environment,
  );
  if (
    process.platform === "win32" &&
    windowsShell.kind !== "auto" &&
    config.sandbox.mode !== "required"
  ) {
    throw new ConfigError(
      `tools.shell=${windowsShell.kind} requires sandbox.mode=required on Windows`,
      "tools.shell",
    );
  }
  const disableContext = bare;
  if (bare) {
    config.memory.enabled = false;
    loadedConfig.warnings.push(
      "bare session: instruction files, skills, plugins, MCP servers, and memory are disabled",
    );
  } else {
    if (disableSkills) {
      loadedConfig.warnings.push(
        "skills are disabled for this session by --no-skills",
      );
    }
    if (disablePlugins) {
      loadedConfig.warnings.push(
        "user plugins are disabled for this session by --no-plugins",
      );
    }
  }
  if (
    options.allowUnsandboxedShell === true &&
    config.sandbox.mode !== "uncovered"
  ) {
    loadedConfig.warnings.push(
      "--allow-unsandboxed-shell has no effect because sandbox mode is required; pass --sandbox uncovered to use an explicitly unsandboxed shell",
    );
  }
  if (
    options.allowFullFilesystem === true &&
    config.autonomy.profile !== "ask"
  ) {
    throw new Error(
      `full access requires autonomy=ask; persisted autonomy=${config.autonomy.profile} cannot be combined with --dangerously-bypass-approvals-and-sandbox. Run codepunk permissions autonomy ask before starting full access.`,
    );
  }
  const filesystemIssue = filesystemFullStartupIssue(
    config.filesystem.mode,
    options.allowFullFilesystem === true,
  );
  if (filesystemIssue !== null) {
    throw new Error(filesystemIssue);
  }
  const readOnly = config.autonomy.profile === "read-only";
  if (disablePlugins && options.allowPlugins === true) {
    throw new Error(
      "plugins cannot be enabled when the session disables plugins",
    );
  }
  if (readOnly && options.allowPlugins === true) {
    throw new Error(
      "plugins cannot be enabled in read-only mode; choose standard or pass a different autonomy profile",
    );
  }
  const pluginsAllowed =
    !disablePlugins &&
    !readOnly &&
    options.headless !== true &&
    (options.allowPlugins === true || config.plugins.enabled === true);
  let loadedPlugins: IsolatedPluginBundle | null = null;
  resourceCleanups.push(async () => {
    await loadedPlugins?.close();
  });
  const [policy, projectMcpFiles, headlessPolicy, memory, plugins, skills] =
    await Promise.all([
      loadPolicyFiles(paths, {
        projectTrusted: workspaceTrust.grants.policy,
      }),
      findProjectMcpConfigs(paths),
      options.headlessPolicyPath !== undefined
        ? loadHeadlessPolicy(options.headlessPolicyPath, paths)
        : Promise.resolve<HeadlessPolicy | null>(null),
      MemoryManager.open({
        paths,
        enabled: config.memory.enabled,
        maxTokens: config.memory.max_tokens,
        defaultScope: config.memory.default_scope,
        ...(options.now !== undefined ? { now: options.now } : {}),
      }),
      loadIsolatedPluginBundle({
        allowed: pluginsAllowed,
        extensionDir: path.join(paths.home, "extensions"),
        ...(options.now !== undefined ? { now: options.now } : {}),
      }).then((bundle) => {
        loadedPlugins = bundle;
        return bundle;
      }),
      disableSkills
        ? Promise.resolve<SkillBundle>({ skills: [], block: "", warnings: [] })
        : loadSkills({
            deliveryRoot: paths.deliveryRoot,
            codepunkHome: paths.home,
            projectTrusted: workspaceTrust.grants.skills,
          }),
    ]);
  loadedConfig.warnings.push(...policy.warnings);
  if (!workspaceTrust.grants.config) {
    for (const projectMcpConfig of projectMcpFiles) {
      loadedConfig.warnings.push(
        `project MCP configuration ${relativeDisplayPath(
          paths.deliveryRoot,
          projectMcpConfig,
        )} skipped because workspace config is not trusted`,
      );
    }
  }
  const skippedTrustResources = skippedProjectResources(workspaceTrust);
  if (skippedTrustResources.length > 0) {
    loadedConfig.warnings.push(
      workspaceTrust.mode === "none"
        ? `workspace is not trusted; skipped ${skippedTrustResources.join(
            ", ",
          )}. Run codepunk trust grant to trust ${workspaceTrust.root}.`
        : `workspace trust is custom; skipped ${skippedTrustResources.join(
            ", ",
          )}. Run codepunk trust grant --resources <kinds> to change ${
            workspaceTrust.root
          }.`,
    );
  }
  const pluginState: { current: IsolatedPluginBundle } = { current: plugins };
  loadedPlugins = null;
  resourceCleanups.push(async () => {
    await pluginState.current.close();
  });
  for (const warning of plugins.summary.warnings) {
    loadedConfig.warnings.push(warning);
  }
  for (const error of plugins.summary.errors) {
    loadedConfig.warnings.push(`plugin skipped: ${error}`);
  }
  if (readOnly && config.plugins.enabled) {
    loadedConfig.warnings.push(
      "read-only autonomy does not load user plugins because plugin code runs outside the tool policy",
    );
  }
  const readableSkillFiles = skills.skills.map((skill) => skill.path);
  const skillState: { current: SkillBundle } = { current: skills };
  const writeSet =
    headlessPolicy?.write ??
    (policy.writeSet.length > 0 ? policy.writeSet : [paths.cwd]);
  const writeSetWithAdditionalRoots = [
    ...new Set([...writeSet, ...paths.additionalRoots]),
  ];
  if (
    options.headless === true &&
    config.autonomy.profile === "scoped" &&
    config.approval.mode !== "deny"
  ) {
    throw new Error(
      "scoped autonomy in headless mode requires approval=deny; unmatched commands fail closed",
    );
  }
  if (options.headless === true && options.allowUnsandboxedShell === true) {
    throw new Error("unsandboxed shell is never allowed in headless mode");
  }
  const autonomySource =
    options.configOverrides?.autonomy !== undefined ||
    options.configOverrides?.scopedRules !== undefined
      ? "cli"
      : config.autonomy.profile === "ask" &&
          config.autonomy.scoped_rules === null
        ? "default"
        : "user-config";
  let scopedRules: ScopedRule[] = [];
  let scopedRulesSha256: string | null = null;
  if (config.autonomy.profile === "scoped") {
    const loaded = await loadScopedRules(config.autonomy.scoped_rules!, paths);
    scopedRules = loaded.rules;
    scopedRulesSha256 = loaded.rulesSha256;
  }
  const autonomyRegistration: AutonomyRegistration = {
    profile: config.autonomy.profile,
    source: autonomySource,
    rules: scopedRules,
    rulesSha256: scopedRulesSha256,
  };
  const autonomy = new AutonomyController(autonomyRegistration);
  return {
    environment,
    configOverrides,
    project,
    bare,
    disableContext,
    disableSkills,
    disablePlugins,
    disableMcp,
    paths,
    workspaceTrust,
    hooks,
    loadedConfig,
    config,
    windowsShell,
    policy,
    projectMcpFiles,
    headlessPolicy,
    memory,
    readOnly,
    pluginState,
    skills,
    readableSkillFiles,
    skillState,
    writeSet,
    writeSetWithAdditionalRoots,
    autonomy,
  };
}

export async function initializeRuntimeServices(input: {
  options: RuntimeOptions;
  workspace: Awaited<ReturnType<typeof bootstrapRuntimeWorkspace>>;
  sandboxSetup: ReturnType<typeof initializeRuntimeSandbox>;
  initialRunId: string;
  startupCleanup: { current: (() => Promise<void>) | null };
  resourceCleanups: Array<() => Promise<void>>;
}) {
  const {
    options,
    workspace,
    sandboxSetup,
    initialRunId,
    startupCleanup,
    resourceCleanups,
  } = input;
  const {
    paths,
    config,
    loadedConfig,
    pluginState,
    workspaceTrust,
    projectMcpFiles,
    disableMcp,
    bare,
    readOnly,
    disableContext,
    policy,
    headlessPolicy,
    memory,
  } = workspace;

  const userMcpExistsPromise = fs
    .access(path.join(paths.home, "mcp.toml"))
    .then(() => true)
    .catch(() => false);
  const configuredContextPromise = loadContext({
    cwd: paths.cwd,
    deliveryRoot: paths.deliveryRoot,
    codepunkHome: paths.home,
    disabled: disableContext,
    appendFiles: config.context.append_files.map((entry) => ({ path: entry })),
    appendText: config.context.append,
    replaceSystemPrompt: config.context.replace_system_prompt,
    systemPromptFile: config.context.system_prompt_file,
    projectTrusted: workspaceTrust.grants.instructions,
  });
  void configuredContextPromise.catch(() => undefined);

  const modelRuntime = await openModelRuntime(paths);
  let selectedModel = options.model;
  if (selectedModel === undefined) {
    try {
      selectedModel = await resolveConfiguredModel(paths, config, modelRuntime);
    } catch (error) {
      if (!(
        options.allowMissingModel === true && error instanceof ModelError
      )) {
        await closePendingSandboxForStartupFailure(startupCleanup);
        await pluginState.current.close().catch(() => undefined);
        throw error;
      }
      loadedConfig.warnings.push(error.message);
    }
  }
  const reviewerReference = config.approval.reviewer_model;
  const reviewerSeparator =
    reviewerReference === null ? -1 : reviewerReference.indexOf("/");
  const reviewerIdentity =
    reviewerSeparator > 0
      ? {
          provider: reviewerReference!.slice(0, reviewerSeparator),
          model: reviewerReference!.slice(reviewerSeparator + 1),
        }
      : selectedModel === undefined
        ? {}
        : { provider: selectedModel.provider, model: selectedModel.id };
  const reviewer: ActionReviewer | null =
    config.approval.reviewer === "model"
      ? new DeferredActionReviewer({
          ...reviewerIdentity,
          resolve: () =>
            resolveActionReviewer({
              mode: config.approval.reviewer,
              runtime: modelRuntime,
              fallbackModel: selectedModel,
              modelReference: config.approval.reviewer_model,
              timeoutMs: config.approval.reviewer_timeout_ms,
            }),
        })
      : null;

  const session = await openSession(
    options,
    paths,
    config.session.heartbeat_seconds * 1_000,
    config.session.lease_seconds * 1_000,
  );
  const checkpoints = new CheckpointStore({
    sessionDir: session.paths.sessionDir,
    workspaceRoot: paths.deliveryRoot,
    additionalRoots: paths.additionalRoots,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const shadowGit = new ShadowGitStore({
    sessionDir: session.paths.sessionDir,
    workspaceRoot: paths.deliveryRoot,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (selectedModel === undefined && config.model.fallback.length > 0) {
    loadedConfig.warnings.push(
      "model fallback is ignored until a primary model is configured",
    );
  }
  const mcpStarts: McpServerStart[] = [];
  let mcp: McpBundle;
  let mcpStatus: CodepunkRuntime["mcpStatus"] = "ready";
  let startDeferredMcp = false;
  const userMcpExists = await userMcpExistsPromise;
  const hasMcpConfig =
    userMcpExists ||
    (workspaceTrust.grants.config && projectMcpFiles.length > 0);
  const projectMcpTrusted = workspaceTrust.grants.config;
  if (disableMcp) {
    mcp = emptyMcpBundle();
    mcpStatus = "skipped";
    if (hasMcpConfig) {
      loadedConfig.warnings.push(
        `MCP is disabled by ${bare ? "--bare" : "--no-mcp"}; user MCP servers are not started in this session`,
      );
    }
  } else if (selectedModel === undefined) {
    mcp = emptyMcpBundle();
    mcpStatus = "skipped";
    if (hasMcpConfig) {
      loadedConfig.warnings.push(
        "MCP servers are not started because no model is selected; select a model with /model and run /reload in the TUI (or restart) to load MCP tools",
      );
    }
  } else if (readOnly) {
    mcp = emptyMcpBundle();
    mcpStatus = "skipped";
    if (hasMcpConfig) {
      loadedConfig.warnings.push(
        "read-only autonomy does not start MCP servers; leave read-only and run /reload in the TUI (or restart) to start them",
      );
    }
  } else if (options.deferMcp === true && hasMcpConfig) {
    mcp = emptyMcpBundle();
    mcpStatus = "connecting";
    startDeferredMcp = true;
  } else {
    try {
      mcp = await loadMcpTools({
        paths,
        projectTrusted: projectMcpTrusted,
        strict: false,
        onServerStart: (start) => {
          mcpStarts.push(start);
        },
      });
    } catch (error) {
      throw new Error(
        `MCP startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    resourceCleanups.push(async () => {
      await mcp.close();
    });
  }
  for (const failure of mcp.failures) {
    loadedConfig.warnings.push(
      `MCP server ${failure.server} skipped: ${failure.message}`,
    );
  }
  const settingsContextWindow =
    selectedModel === undefined
      ? undefined
      : config.model.fallback.length === 0
        ? selectedModel.contextWindow
        : await resolveFallbackContextWindow(
            paths,
            config,
            selectedModel,
            modelRuntime,
          );
  const configuredContext = await configuredContextPromise;
  let state = await session.readAgentState().catch((error: unknown) => {
    throw new Error(
      `cannot read session state: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
  if (state !== null) {
    const resumed = await session.resume().catch((error: unknown) => {
      throw new Error(
        `cannot resume session state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
    if (
      resumed.uncommittedEvents.some(
        (event) => !isBenignTailEventKind(event.kind),
      )
    ) {
      throw new Error(
        `session has ${resumed.uncommittedEvents.length} uncommitted event(s) after the last agent-state snapshot; refusing to resume with a stale model transcript. Export the session log and start a new session.`,
      );
    }
    if (
      resumed.uncommittedEvents.length > 0 &&
      (resumed.state.entries === undefined ||
        resumed.state.leaf_id === undefined)
    ) {
      throw new Error(
        "session has benign uncommitted events but the agent-state entry tree is incomplete; refusing to resume without a complete Pi transcript",
      );
    }
    state = resumed.state;
  } else if (session.allEvents.length > 0) {
    throw new Error(
      "session has events but no agent-state.json; refusing to resume empty",
    );
  }

  const ledger = new RunLedger(paths, session.sessionId, initialRunId);
  await ledger.prepare(initialRunId);
  const approval = new ApprovalBroker({
    workspaceTrusted: workspaceTrust.trusted,
  });
  const interactiveApprovalChannel = options.approvalChannel ?? null;
  if (config.approval.mode !== "deny" && interactiveApprovalChannel !== null) {
    approval.registerChannel(interactiveApprovalChannel);
  }
  const layers = [...policy.layers];
  if (headlessPolicy !== null) {
    layers.push(headlessLayer(headlessPolicy));
  }
  const tools = effectiveTools(
    config,
    sandboxSetup.getSandbox(),
    memory,
    options.headless === true,
    headlessPolicy,
  );
  return {
    modelRuntime,
    selectedModel,
    reviewer,
    session,
    checkpoints,
    shadowGit,
    mcpStarts,
    mcp,
    mcpStatus,
    startDeferredMcp,
    projectMcpTrusted,
    settingsContextWindow,
    configuredContext,
    state,
    ledger,
    approval,
    interactiveApprovalChannel,
    layers,
    tools,
  };
}

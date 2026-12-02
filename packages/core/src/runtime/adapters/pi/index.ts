import { promises as fs } from "node:fs";
import {
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  type AgentSession,
  type AgentSessionServices,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { PlanStep, TodoItem } from "codepunk-protocol";
import {
  loadContext,
  truncateContextAtTurnBoundary,
} from "../../../state/context/index.ts";
import { isFallbackModel } from "../../../state/model/fallback.ts";
import { normalizeAbsolute } from "../../../platform/path.ts";
import {
  isBenignTailEventKind,
  type SessionStore,
} from "../../../state/session/index.ts";
import {
  createCodepunkToolDefinitions,
  type CodepunkToolName,
} from "../../../capabilities/tools/index.ts";
import { readWorkState } from "../../../capabilities/work/index.ts";
import {
  createToolExecutionState,
  wrapToolDefinitions,
  type ToolWrapOptions,
} from "../../wrap/index.ts";
import { configureHostModelSelection } from "./fallback-setup.ts";
import {
  additionalExtensionPaths,
  assertHostResources,
  assertNoForbiddenPiState,
  assertNoPiSessionFiles,
  assertWrappedToolRegistry,
  resolveSandbox,
  restoreEntries,
  restoreSessionLeaf,
  setHostEnvironment,
} from "./isolation.ts";
import { createProductExtension } from "./product-extension.ts";
import { PRODUCT_SYSTEM_SECTION, renderRuntimeEnvironment } from "./prompt.ts";
import {
  createHostRunController,
  type HostRunController,
} from "./run-lifecycle.ts";
import {
  activeToolNamesForWrapped,
  buildExtraToolDefinitions,
  executePluginProductTool,
} from "./tool-bridge.ts";
import {
  HostIsolationError,
  type CreatePiHostOptions,
  type PiHost,
  type ProductHookState,
  type ToolRegistrySnapshot,
} from "./types.ts";

export {
  HostIsolationError,
  PRODUCT_SYSTEM_SECTION,
  assertWrappedToolRegistry,
  renderRuntimeEnvironment,
  type CreatePiHostOptions,
  type PiHost,
  type ToolRegistrySnapshot,
};

function createPiHostHandle(input: {
  options: CreatePiHostOptions;
  cwd: string;
  codepunkHome: string;
  session: AgentSession;
  services: AgentSessionServices;
  sessionManager: SessionManager;
  sessionModel: CreatePiHostOptions["model"];
  fallbackModels: PiHost["fallbackModels"];
  baseDefinitions: readonly ToolDefinition<any, any, any>[];
  wrapped: ToolDefinition<any, any, any>[];
  wrapOptions: ToolWrapOptions;
  buildExtraDefinitions: (
    rawExtra: readonly ToolDefinition<any, any, any>[],
  ) => ToolDefinition<any, any, any>[];
  appendSystemPrompt: string[];
  extraInstructionIndex: number;
  allowedExtensionPaths: string[];
  validate: () => ToolRegistrySnapshot;
  lifecycle: HostRunController;
  getUnsubscribeRetryEvents: () => (() => void) | null;
  clearUnsubscribeRetryEvents: () => void;
  restoreEnvironment: () => void;
}): PiHost {
  const {
    options,
    cwd,
    codepunkHome,
    session,
    services,
    sessionManager,
    sessionModel,
    fallbackModels,
    baseDefinitions,
    wrapped,
    wrapOptions,
    buildExtraDefinitions,
    appendSystemPrompt,
    extraInstructionIndex,
    allowedExtensionPaths,
    validate,
    lifecycle,
    getUnsubscribeRetryEvents,
    clearUnsubscribeRetryEvents,
    restoreEnvironment,
  } = input;
  let disposed = false;
  const wrappedToolNames = wrapped.map((definition) => definition.name);

  const replaceExtraTools = async (
    tools: readonly ToolDefinition<any, any, any>[],
  ): Promise<void> => {
    const preparedExtra = buildExtraDefinitions(tools);
    const wrappedExtra = await wrapToolDefinitions(preparedExtra, wrapOptions);
    wrapped.splice(
      baseDefinitions.length,
      wrapped.length - baseDefinitions.length,
      ...wrappedExtra,
    );
    wrappedToolNames.splice(
      0,
      wrappedToolNames.length,
      ...wrapped.map((definition) => definition.name),
    );
  };
  const replaceExtraInstruction = (text: string): void => {
    if (appendSystemPrompt.length > extraInstructionIndex) {
      if (text.length === 0) {
        appendSystemPrompt.splice(extraInstructionIndex);
      } else {
        appendSystemPrompt[extraInstructionIndex] = text;
      }
      return;
    }
    if (text.length > 0) {
      appendSystemPrompt.push(text);
    }
  };
  const replaceExtensionPaths = (paths: readonly string[]): void => {
    const normalized = paths.map((candidate) => normalizeAbsolute(candidate));
    const loaderPaths = additionalExtensionPaths(services.resourceLoader);
    allowedExtensionPaths.splice(
      0,
      allowedExtensionPaths.length,
      ...normalized,
    );
    loaderPaths.splice(0, loaderPaths.length, ...normalized);
  };

  return {
    session,
    services,
    sessionManager,
    wrappedToolNames,
    primaryModel:
      sessionModel !== undefined && !isFallbackModel(sessionModel)
        ? sessionModel
        : options.model,
    fallbackModels,
    get currentRunId(): string {
      return lifecycle.getCurrentRunId();
    },
    async setModel(modelRef: string): Promise<void> {
      const separator = modelRef.indexOf("/");
      if (separator <= 0 || separator === modelRef.length - 1) {
        throw new Error(
          `model reference must be provider/modelId: ${modelRef}`,
        );
      }
      const providerId = modelRef.slice(0, separator);
      const modelId = modelRef.slice(separator + 1);
      const model = session.modelRuntime.getModel(providerId, modelId);
      if (model === undefined) {
        const runtimeError = session.modelRuntime.getError();
        throw new Error(
          runtimeError === undefined
            ? `model is not available: ${modelRef}`
            : `model is not available: ${modelRef} (${runtimeError})`,
        );
      }
      await session.setModel(model);
    },
    replaceExtraTools,
    replaceExtraInstruction,
    replaceExtensionPaths,
    validateToolRegistry: validate,
    beginRun: lifecycle.beginRun,
    endRun: lifecycle.endRun,
    saveAgentState: lifecycle.saveHostAgentState,
    async recordEvent(kind, data): Promise<void> {
      await lifecycle.appendEvent(kind, data);
    },
    async executeProductToolAsPlugin(call) {
      return executePluginProductTool({
        session,
        baseDefinitions,
        wrapOptions,
        currentRunId: lifecycle.getCurrentRunId(),
        cwd,
        call,
      });
    },
    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      let failure: unknown;
      try {
        await session.abort().catch(() => undefined);
        await session.waitForIdle().catch(() => undefined);
        await lifecycle.getRetryEventTail();
        getUnsubscribeRetryEvents()?.();
        clearUnsubscribeRetryEvents();
        const retryFailure = lifecycle.getRetryEventFailure();
        if (retryFailure !== null) {
          failure ??= retryFailure;
        }
        await lifecycle.endRun("cancelled", "host_dispose").catch((error) => {
          failure ??= error;
        });
        await lifecycle.saveHostAgentState().catch((error) => {
          failure ??= error;
        });
        session.dispose();
      } catch (error) {
        failure = error;
      } finally {
        getUnsubscribeRetryEvents()?.();
        clearUnsubscribeRetryEvents();
        try {
          await assertNoPiSessionFiles(codepunkHome);
          await lifecycle.getWriter()?.release();
        } finally {
          restoreEnvironment();
          if (options.closeSandbox !== false) {
            await resolveSandbox(options.sandbox)?.close?.();
          }
        }
      }
      if (failure !== undefined) {
        throw failure;
      }
    },
  };
}

function buildHostWrapAndExtension(input: {
  options: CreatePiHostOptions;
  cwd: string;
  codepunkHome: string;
  store: CreatePiHostOptions["sessionStore"] | null;
  lifecycle: HostRunController;
}) {
  const { options, cwd, codepunkHome, lifecycle } = input;
  const store = input.store ?? null;
  const runtimeFacts = options.runtimeFacts;
  const currentRuntimeEnvironment =
    runtimeFacts === undefined
      ? null
      : (): string =>
          renderRuntimeEnvironment(
            typeof runtimeFacts.now === "function"
              ? runtimeFacts.now()
              : runtimeFacts.now,
            runtimeFacts.timeZone,
          );
  const productHookState: ProductHookState = {
    session: null,
    assertRegistry: () => {},
  };

  const executionState = createToolExecutionState(lifecycle.getCurrentRunId());
  const wrapOptions: ToolWrapOptions = {
    ...options,
    cwd,
    runId: lifecycle.getCurrentRunId(),
    executionState,
    ...(options.disableUserBash !== undefined
      ? { disableUserBash: options.disableUserBash }
      : {}),
    ...(options.memory !== null && options.memory !== undefined
      ? { memoryCap: options.memory.maxTokens }
      : {}),
    onApprovalAnswer: async (answer) => {
      await lifecycle.appendEvent("approval/answer", answer);
    },
    onPluginToolCall: async (event) => {
      await lifecycle.appendEvent("plugin/tool_call", event);
    },
    onMemorySearch: async (retrieval) => {
      await lifecycle.appendEvent("memory/retrieve", {
        ids: retrieval.ids,
        hashes: retrieval.hashes,
        cap: retrieval.cap,
        truncated: retrieval.truncated,
        digest_sha256: retrieval.digest_sha256,
      });
    },
    onExecutionEvent: async (kind, data) => {
      if (
        kind === "budget/exceeded" &&
        typeof data === "object" &&
        data !== null &&
        "limit_kind" in data &&
        data.limit_kind === "wall_ms" &&
        !lifecycle.claimWallBudgetExceeded()
      ) {
        return;
      }
      await lifecycle.appendEvent(kind, data);
    },
    onBudgetAbort: () => {
      lifecycle.abortForWallBudget();
    },
  };
  lifecycle.bindWrapOptions(wrapOptions);

  const productExtension = createProductExtension({
    options,
    cwd,
    codepunkHome,
    store,
    productHookState,
    currentRuntimeEnvironment,
    extensionFailures: lifecycle.extensionFailures,
    assertNoExtensionFailures: lifecycle.assertNoExtensionFailures,
    getSession: lifecycle.getSession,
    getWriter: lifecycle.getWriter,
    getWrapOptions: () => wrapOptions,
    getEventAppendTail: lifecycle.getEventAppendTail,
    getRetryEventTail: lifecycle.getRetryEventTail,
    getRetryEventFailure: lifecycle.getRetryEventFailure,
    appendEvent: lifecycle.appendEvent,
    beginRun: lifecycle.beginRun,
    endRun: lifecycle.endRun,
    saveHostAgentState: lifecycle.saveHostAgentState,
    maybeSummarizeSession: lifecycle.maybeSummarizeSession,
    syncSessionUsage: lifecycle.syncSessionUsage,
    maybeExceedBudget: lifecycle.maybeExceedBudget,
    isBudgetExceeded: lifecycle.isBudgetExceeded,
    budgetExceededMessage: lifecycle.budgetExceededMessage,
    getCurrentRunId: lifecycle.getCurrentRunId,
    getInputRecorded: lifecycle.getInputRecorded,
    setInputRecorded: lifecycle.setInputRecorded,
    getLastMemoryDigestSha: lifecycle.getLastMemoryDigestSha,
    setLastMemoryDigestSha: lifecycle.setLastMemoryDigestSha,
    getLastAssistantStopReason: lifecycle.getLastAssistantStopReason,
    setLastAssistantStopReason: lifecycle.setLastAssistantStopReason,
    getLastAssistantErrorMessage: lifecycle.getLastAssistantErrorMessage,
    setLastAssistantErrorMessage: lifecycle.setLastAssistantErrorMessage,
    getBeforeStopAttempt: lifecycle.getBeforeStopAttempt,
    setBeforeStopAttempt: lifecycle.setBeforeStopAttempt,
    getBeforeStopBlockedReason: lifecycle.getBeforeStopBlockedReason,
    setBeforeStopBlockedReason: lifecycle.setBeforeStopBlockedReason,
    getLastDirectModel: lifecycle.getLastDirectModel,
    setLastDirectModel: lifecycle.setLastDirectModel,
    getLastRoutedModel: lifecycle.getLastRoutedModel,
  });

  return { productHookState, wrapOptions, productExtension };
}

function checkBenignTailRecovery(
  store: SessionStore | null,
  restore: CreatePiHostOptions["restore"],
): boolean {
  if (store === null || restore === undefined || restore === null) {
    return false;
  }
  const coveredSeq = store.metadata.state_covers_seq;
  const lastSeq = store.lastSeq;
  if (coveredSeq > lastSeq) {
    throw new HostIsolationError(
      "benign tail recovery found a snapshot ahead of the session log",
    );
  }
  if (coveredSeq < lastSeq) {
    const recoveryEvents = store.allEvents.filter(
      (event) => event.seq > coveredSeq,
    );
    if (
      recoveryEvents.length === 0 ||
      recoveryEvents.some((event) => !isBenignTailEventKind(event.kind))
    ) {
      throw new HostIsolationError(
        "benign tail recovery cannot verify the session snapshot coverage",
      );
    }
    return true;
  }
  return false;
}

function createHostWorkCallbacks(
  store: SessionStore | null,
  lifecycle: HostRunController,
) {
  if (store === null) {
    return null;
  }
  return {
    runId: lifecycle.getCurrentRunId,
    currentPlan: () => readWorkState(store.allEvents).plan,
    currentTodos: () => readWorkState(store.allEvents).todos,
    persistPlan: async (event: {
      run_id: string;
      steps: PlanStep[];
      explanation: string | null;
      updated_at: string;
      sha256: string;
    }) => {
      await lifecycle.appendEvent("plan/update", event);
    },
    persistTodos: async (event: {
      run_id: string;
      items: TodoItem[];
      updated_at: string;
      sha256: string;
    }) => {
      await lifecycle.appendEvent("todo/update", event);
    },
  };
}

function installHostContextTransform(
  session: AgentSession,
  options: CreatePiHostOptions,
  validate: () => unknown,
): void {
  const transformContext = session.agent.transformContext;
  session.agent.transformContext = async (messages, signal) => {
    validate();
    const transformed = transformContext
      ? await transformContext(messages, signal)
      : messages;
    if (options.truncation === null) {
      return transformed;
    }
    const contextWindow = session.model?.contextWindow;
    if (
      contextWindow === undefined ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow <= 0
    ) {
      return transformed;
    }
    const threshold = Math.min(
      1,
      Math.max(0, options.truncationThreshold ?? 0.8),
    );
    return truncateContextAtTurnBoundary(transformed, {
      maxTokens: Math.floor(contextWindow * threshold),
    }).messages;
  };
}

export async function createPiHost(
  options: CreatePiHostOptions,
): Promise<PiHost> {
  const cwd = normalizeAbsolute(options.cwd);
  const codepunkHome = normalizeAbsolute(options.codepunkHome);
  const store = options.sessionStore ?? null;
  if (options.model !== undefined && isFallbackModel(options.model)) {
    throw new HostIsolationError(
      "the codepunk/auto virtual model cannot be used as the host's primary model",
    );
  }
  if (store !== null && store.sessionId !== options.sessionId) {
    throw new HostIsolationError(
      "Pi host session id does not match the codepunk session store",
    );
  }
  await assertNoForbiddenPiState(
    cwd,
    normalizeAbsolute(options.deliveryRoot),
    codepunkHome,
  );
  await assertNoPiSessionFiles(codepunkHome);
  await fs.mkdir(codepunkHome, { recursive: true, mode: 0o700 });

  const restoreEnvironment = await setHostEnvironment(codepunkHome);
  const lifecycle = createHostRunController({ options, store, codepunkHome });
  let unsubscribeRetryEvents: (() => void) | null = null;

  const context =
    options.context ??
    (await loadContext({
      cwd,
      deliveryRoot: options.deliveryRoot,
      codepunkHome,
      projectTrusted: false,
    }));
  const warnings = context.warnings.map(
    (warning) => `${warning.code}:${warning.source}:${warning.message}`,
  );
  const { productHookState, wrapOptions, productExtension } =
    buildHostWrapAndExtension({
      options,
      cwd,
      codepunkHome,
      store,
      lifecycle,
    });

  try {
    if (store !== null) {
      lifecycle.setWriter(await store.acquireWriter());
      await store.refreshFromDisk();
    }
    const recoverBenignTail = checkBenignTailRecovery(store, options.restore);
    if (store !== null) {
      await lifecycle.appendEvent("context/loaded", {
        sources: context.sources,
        warnings,
        total_bytes: context.totalBytes,
        truncated: context.truncated,
      });
    }

    const appendSystemPrompt: string[] = [];
    if (context.instructionBlock.length > 0) {
      appendSystemPrompt.push(context.instructionBlock);
    }
    const extraInstructionIndex = appendSystemPrompt.length;
    if (
      options.extraInstruction !== undefined &&
      options.extraInstruction.length > 0
    ) {
      appendSystemPrompt.push(options.extraInstruction);
    }
    const allowedExtensionPaths = [
      ...(options.extensionPaths ?? []).map((candidate) =>
        normalizeAbsolute(candidate),
      ),
    ];
    const services = await createAgentSessionServices({
      cwd,
      agentDir: codepunkHome,
      settingsManager: SettingsManager.inMemory(options.settings ?? {}),
      ...(options.modelRuntime !== undefined
        ? { modelRuntime: options.modelRuntime }
        : {}),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        disabledBuiltinExtensions: ["mcp", "codemode", "tool-search"],
        systemPrompt: "",
        appendSystemPrompt,
        extensionFactories: [
          productExtension,
          ...(options.additionalExtensionFactories ?? []),
        ],
        ...(allowedExtensionPaths.length > 0
          ? { additionalExtensionPaths: [...allowedExtensionPaths] }
          : {}),
      },
    });

    const { sessionModel, fallbackModels, selectableFallbackModels } =
      await configureHostModelSelection({
        options,
        services,
        appendEvent: lifecycle.appendEvent,
        onObservation: (observation) => {
          lifecycle.setLastRoutedModel(observation.model);
          if (observation.reason === "direct") {
            lifecycle.setLastDirectModel(observation.model);
          }
        },
      });

    const restored =
      options.restore === undefined || options.restore === null
        ? undefined
        : restoreEntries(options.restore, cwd);
    const sessionManager = SessionManager.inMemory(
      cwd,
      store === null ? undefined : { id: store.sessionId },
      restored?.entries as Parameters<typeof SessionManager.inMemory>[2],
    );
    if (restored !== undefined) {
      restoreSessionLeaf(sessionManager, restored);
    }
    if (sessionManager.isPersisted()) {
      throw new HostIsolationError("Pi session manager is persisted");
    }

    const work = createHostWorkCallbacks(store, lifecycle);
    const baseDefinitions = createCodepunkToolDefinitions(
      cwd,
      resolveSandbox(options.sandbox),
      {
        mode: options.mode ?? "interactive",
        workspaceRoot: options.workspaceRoot,
        codepunkHome,
        ...(options.projectTrusted !== undefined
          ? { projectTrusted: options.projectTrusted }
          : {}),
        ...(options.additionalRoots !== undefined
          ? { additionalRoots: options.additionalRoots }
          : {}),
        ...(options.enabledTools !== undefined
          ? { enabledTools: options.enabledTools }
          : {}),
        ...(options.networkDeniedDomains !== undefined
          ? { networkDeny: options.networkDeniedDomains }
          : {}),
        ...(options.questionChannel !== undefined
          ? { questionChannel: options.questionChannel }
          : {}),
        ...(options.subagentExecutor !== undefined
          ? { subagentExecutor: options.subagentExecutor }
          : {}),
        memory: options.memory ?? null,
        work,
      },
    );
    const buildExtraDefinitions = (
      rawExtra: readonly ToolDefinition<any, any, any>[],
    ): ToolDefinition<any, any, any>[] =>
      buildExtraToolDefinitions(
        rawExtra,
        options.lazyMcp,
        lifecycle.getSession,
      );
    const definitions = [
      ...baseDefinitions,
      ...buildExtraDefinitions(options.extraTools ?? []),
    ];
    const wrapped = await wrapToolDefinitions(definitions, wrapOptions);
    const activeNames = activeToolNamesForWrapped(wrapped);
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      tools: activeNames,
      noTools: "all",
      excludeTools: ["codemode"],
      customTools: wrapped,
      ...(sessionModel !== undefined ? { model: sessionModel } : {}),
      ...(options.thinkingLevel !== undefined
        ? { thinkingLevel: options.thinkingLevel }
        : {}),
    });
    const session = created.session;
    lifecycle.setSession(session);
    unsubscribeRetryEvents = session.subscribe(lifecycle.queueRetryEvent);
    lifecycle.syncInitialBudget();
    if (selectableFallbackModels.length > 0) {
      session.setScopedModels(
        selectableFallbackModels.map((model) => ({ model })),
      );
    }
    productHookState.session = session;
    const validate = () => {
      lifecycle.assertNoExtensionFailures();
      assertHostResources(services, allowedExtensionPaths);
      return assertWrappedToolRegistry(session, wrapped);
    };
    productHookState.assertRegistry = () => {
      validate();
    };
    installHostContextTransform(session, options, validate);
    await session.bindExtensions({
      mode: options.bindMode ?? "print",
      onError: (error) => {
        lifecycle.extensionFailures.push(error);
      },
    });
    validate();
    if (
      store !== null &&
      (recoverBenignTail || restored?.migratedHeaderId === true)
    ) {
      await lifecycle.getEventAppendTail();
      await lifecycle.saveHostAgentState();
      if (
        recoverBenignTail &&
        store.metadata.state_covers_seq !== store.metadata.log_seq
      ) {
        throw new HostIsolationError(
          "benign tail recovery did not cover the current session log",
        );
      }
    }

    return createPiHostHandle({
      options,
      cwd,
      codepunkHome,
      session,
      services,
      sessionManager,
      sessionModel,
      fallbackModels,
      baseDefinitions,
      wrapped,
      wrapOptions,
      buildExtraDefinitions,
      appendSystemPrompt,
      extraInstructionIndex,
      allowedExtensionPaths,
      validate,
      lifecycle,
      getUnsubscribeRetryEvents: () => unsubscribeRetryEvents,
      clearUnsubscribeRetryEvents: () => {
        unsubscribeRetryEvents = null;
      },
      restoreEnvironment,
    });
  } catch (error) {
    unsubscribeRetryEvents?.();
    unsubscribeRetryEvents = null;
    lifecycle.getSession()?.dispose();
    await lifecycle
      .getWriter()
      ?.release()
      .catch(() => {});
    restoreEnvironment();
    if (options.closeSandbox !== false) {
      await resolveSandbox(options.sandbox)
        ?.close?.()
        .catch(() => {});
    }
    throw error;
  }
}

export type { CodepunkToolName };

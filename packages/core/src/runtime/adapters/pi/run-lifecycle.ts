import type {
  AgentSession,
  AgentSessionEvent,
  ExtensionError,
} from "@earendil-works/pi-coding-agent";
import type { AgentState } from "codepunk-protocol";
import { modelReference } from "../../../state/model/fallback.ts";
import {
  summarizeModelUsage,
  summarizeSessionModelUsage,
} from "../../../state/model/index.ts";
import { createUlid } from "../../../platform/hash.ts";
import type {
  SessionStore,
  SessionWriter,
} from "../../../state/session/index.ts";
import type { ToolWrapOptions } from "../../wrap/index.ts";
import { retryErrorEvidence } from "./prompt.ts";
import { createSessionSummarizer } from "./summary.ts";
import { HostIsolationError, type CreatePiHostOptions } from "./types.ts";

export interface HostRunController {
  readonly extensionFailures: ExtensionError[];
  setSession(session: AgentSession | null): void;
  getSession(): AgentSession | null;
  setWriter(writer: SessionWriter | null): void;
  getWriter(): SessionWriter | null;
  bindWrapOptions(wrapOptions: ToolWrapOptions): void;
  getCurrentRunId(): string;
  getEventAppendTail(): Promise<void>;
  getRetryEventTail(): Promise<void>;
  getRetryEventFailure(): unknown;
  isBudgetExceeded(): boolean;
  claimWallBudgetExceeded(): boolean;
  abortForWallBudget(): void;
  syncInitialBudget(): void;
  budgetExceededMessage(): string;
  assertNoExtensionFailures(): void;
  appendEvent(
    kind: Parameters<SessionStore["append"]>[0],
    data: unknown,
  ): Promise<void>;
  queueRetryEvent(event: AgentSessionEvent): void;
  maybeExceedBudget(runId: string): Promise<void>;
  syncSessionUsage(): void;
  beginRun(): Promise<void>;
  endRun(
    state?: "settled" | "failed" | "aborted" | "cancelled",
    termination?: string | null,
  ): Promise<void>;
  saveHostAgentState(): Promise<AgentState | null>;
  maybeSummarizeSession: ReturnType<typeof createSessionSummarizer>;
  getInputRecorded(): boolean;
  setInputRecorded(value: boolean): void;
  getLastMemoryDigestSha(): string | null;
  setLastMemoryDigestSha(value: string | null): void;
  getLastAssistantStopReason(): string | null;
  setLastAssistantStopReason(value: string | null): void;
  getLastAssistantErrorMessage(): string | null;
  setLastAssistantErrorMessage(value: string | null): void;
  getBeforeStopAttempt(): number;
  setBeforeStopAttempt(value: number): void;
  getBeforeStopBlockedReason(): string | null;
  setBeforeStopBlockedReason(value: string | null): void;
  getLastDirectModel(): string | null;
  setLastDirectModel(value: string | null): void;
  getLastRoutedModel(): string | null;
  setLastRoutedModel(value: string | null): void;
}

function buildRetryEventPayload(
  event: Extract<
    AgentSessionEvent,
    { type: "auto_retry_start" | "auto_retry_end" }
  >,
  runId: string,
  modelRef: string | null,
  codepunkHome: string,
): { kind: "model/retry_start" | "model/retry_end"; data: unknown } {
  if (event.type === "auto_retry_start") {
    const error = retryErrorEvidence(event.errorMessage, codepunkHome);
    return {
      kind: "model/retry_start",
      data: {
        run_id: runId,
        model: modelRef,
        attempt: event.attempt,
        max_attempts: event.maxAttempts,
        delay_ms: event.delayMs,
        error_sha256: error.sha256,
        error_preview: error.preview,
      },
    };
  }
  const error =
    event.finalError === undefined
      ? null
      : retryErrorEvidence(event.finalError, codepunkHome);
  return {
    kind: "model/retry_end",
    data: {
      run_id: runId,
      model: modelRef,
      attempt: event.attempt,
      success: event.success,
      final_error_sha256: error?.sha256 ?? null,
      final_error_preview: error?.preview ?? null,
    },
  };
}

async function saveSessionAgentState(
  session: AgentSession | null,
  store: SessionStore | null,
  writer: SessionWriter | null,
): Promise<AgentState | null> {
  if (session === null || store === null || writer === null) {
    return null;
  }
  if (session.sessionFile !== undefined) {
    throw new HostIsolationError(
      "Pi session unexpectedly has a persisted session file",
    );
  }
  const header = session.sessionManager.getHeader();
  if (header === null) {
    throw new HostIsolationError("Pi session header is missing");
  }
  return store.saveAgentState(header, session.sessionManager.getBranch(), {
    entries: session.sessionManager.getEntries(),
    leafId: session.sessionManager.getLeafId(),
  });
}

function formatBudgetExceededMessage(
  budget: CreatePiHostOptions["budget"],
  usedTokens: number,
  usedCostUsd: number,
): string {
  const limits: string[] = [];
  if (budget?.maxTokens !== undefined) {
    limits.push(`${usedTokens}/${budget.maxTokens} tokens`);
  }
  if (budget?.maxCostUsd !== undefined) {
    limits.push(`$${usedCostUsd}/$${budget.maxCostUsd}`);
  }
  return `session budget exhausted (${limits.join(", ")}); start a new session to continue`;
}

function scheduleSessionAbort(session: AgentSession | null): void {
  if (session === null) {
    return;
  }
  queueMicrotask(() => {
    void session.abort().catch(() => undefined);
  });
}

function createWallBudgetGuard(input: {
  getCurrentRunId: () => string;
  isRunEnded: () => boolean;
  getSession: () => AgentSession | null;
  appendEvent: (
    kind: Parameters<SessionStore["append"]>[0],
    data: unknown,
  ) => Promise<void>;
}) {
  let timer: NodeJS.Timeout | undefined;
  let exceeded = false;

  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const claimExceeded = (): boolean => {
    if (input.isRunEnded() || exceeded) {
      return false;
    }
    exceeded = true;
    clear();
    return true;
  };

  const abort = (): void => {
    exceeded = true;
    clear();
    scheduleSessionAbort(input.getSession());
  };

  const arm = (startedAt: number, maxWallMs: number | undefined): void => {
    exceeded = false;
    clear();
    if (maxWallMs === undefined) {
      return;
    }
    timer = setTimeout(() => {
      if (!claimExceeded()) {
        return;
      }
      const used = Math.max(0, Math.round(performance.now() - startedAt));
      void input
        .appendEvent("budget/exceeded", {
          run_id: input.getCurrentRunId(),
          limit_kind: "wall_ms",
          limit: maxWallMs,
          used,
          action: "abort_run",
        })
        .finally(() => {
          abort();
        });
    }, maxWallMs);
    timer.unref();
  };

  return { arm, clear, claimExceeded, abort };
}

export function createHostRunController(input: {
  options: CreatePiHostOptions;
  store: SessionStore | null;
  codepunkHome: string;
}): HostRunController {
  const { options, store, codepunkHome } = input;
  let writer: SessionWriter | null = null;
  let session: AgentSession | null = null;
  let wrapOptions: ToolWrapOptions | null = null;

  let eventAppendTail: Promise<void> = Promise.resolve();
  const appendEvent = (
    kind: Parameters<SessionStore["append"]>[0],
    data: unknown,
  ): Promise<void> => {
    const operation = eventAppendTail.then(async () => {
      if (store === null || writer === null) {
        return;
      }
      await store.append(kind, data);
    });
    eventAppendTail = operation.catch(() => undefined);
    return operation;
  };

  let retryEventTail: Promise<void> = Promise.resolve();
  let retryEventFailure: unknown = null;

  const eventAlreadyExists = (
    kind: "run/start" | "run/end",
    runId: string,
  ): boolean =>
    store?.allEvents.some(
      (event) =>
        event.kind === kind &&
        "run_id" in event.data &&
        event.data.run_id === runId,
    ) ?? false;

  let currentRunId = options.runId;
  let runStarted = eventAlreadyExists("run/start", currentRunId);
  let runEnded = eventAlreadyExists("run/end", currentRunId);
  let inputRecorded = false;
  const initialUsage =
    store === null ? null : summarizeModelUsage(store.allEvents);
  let usedTokens = initialUsage?.total_tokens ?? 0;
  let usedCostUsd = initialUsage?.cost_total ?? 0;
  let budgetExceeded =
    (options.budget?.maxTokens !== undefined &&
      usedTokens >= options.budget.maxTokens) ||
    (options.budget?.maxCostUsd !== undefined &&
      usedCostUsd >= options.budget.maxCostUsd);

  let lastAssistantStopReason: string | null = null;
  let lastAssistantErrorMessage: string | null = null;
  let beforeStopAttempt = 0;
  let beforeStopBlockedReason: string | null = null;
  let lastMemoryDigestSha: string | null = null;
  let lastRoutedModel: string | null = null;
  let lastDirectModel: string | null = null;
  let beginRunPromise: Promise<void> | null = null;
  const extensionFailures: ExtensionError[] = [];
  const wallGuard = createWallBudgetGuard({
    getCurrentRunId: () => currentRunId,
    isRunEnded: () => runEnded,
    getSession: () => session,
    appendEvent,
  });

  const queueRetryEvent = (event: AgentSessionEvent): void => {
    if (event.type !== "auto_retry_start" && event.type !== "auto_retry_end") {
      return;
    }
    const model = session?.model;
    const { kind, data } = buildRetryEventPayload(
      event,
      currentRunId,
      model === undefined ? null : modelReference(model),
      codepunkHome,
    );
    retryEventTail = retryEventTail
      .then(() => appendEvent(kind, data))
      .catch((error: unknown) => {
        retryEventFailure ??= error;
      });
  };

  const budgetExceededMessage = (): string =>
    formatBudgetExceededMessage(options.budget, usedTokens, usedCostUsd);

  const maybeExceedBudget = async (runId: string): Promise<void> => {
    if (budgetExceeded) {
      return;
    }
    const tokenLimit = options.budget?.maxTokens;
    const costLimit = options.budget?.maxCostUsd;
    if (
      (tokenLimit === undefined || usedTokens < tokenLimit) &&
      (costLimit === undefined || usedCostUsd < costLimit)
    ) {
      return;
    }
    budgetExceeded = true;
    const tokenExceeded = tokenLimit !== undefined && usedTokens >= tokenLimit;
    await appendEvent("budget/exceeded", {
      run_id: runId,
      limit_kind: tokenExceeded ? "tokens" : "cost",
      limit: tokenExceeded ? tokenLimit! : costLimit!,
      used: tokenExceeded
        ? usedTokens
        : Math.round(usedCostUsd * 1_000_000) / 1_000_000,
      action: "abort_run",
    });
    scheduleSessionAbort(session);
  };

  const syncSessionUsage = (): void => {
    if (session === null) {
      return;
    }
    const stats = session.getSessionStats();
    if (store === null) {
      usedTokens = Math.max(usedTokens, stats.tokens.total);
      usedCostUsd = Math.max(usedCostUsd, stats.cost);
      return;
    }
    const combined = summarizeSessionModelUsage(store.allEvents, {
      ...stats.tokens,
      cost: stats.cost,
    });
    usedTokens = combined.total_tokens;
    usedCostUsd = combined.cost_total;
  };

  const assertNoExtensionFailures = (): void => {
    if (extensionFailures.length === 0) {
      return;
    }
    const first = extensionFailures[0]!;
    throw new HostIsolationError(
      `product extension handler ${first.event} failed: ${first.error}`,
    );
  };

  const beginRun = async (): Promise<void> => {
    assertNoExtensionFailures();
    if (beginRunPromise !== null) {
      return beginRunPromise;
    }
    if (runEnded) {
      currentRunId = createUlid();
      runStarted = false;
      runEnded = false;
      inputRecorded = false;
      lastMemoryDigestSha = null;
      if (wrapOptions !== null) {
        wrapOptions.runId = currentRunId;
      }
    }
    if (runStarted) {
      return;
    }
    const pending = (async () => {
      lastAssistantStopReason = null;
      lastAssistantErrorMessage = null;
      beforeStopAttempt = 0;
      beforeStopBlockedReason = null;
      await options.onRunStart?.(currentRunId);
      await appendEvent("run/start", {
        run_id: currentRunId,
        session_id: options.sessionId,
      });
      runStarted = true;
      const startedAt = performance.now();
      if (wrapOptions?.executionState !== undefined) {
        wrapOptions.executionState.wallStartedAt = startedAt;
      }
      wallGuard.arm(startedAt, options.budget?.maxWallMs);
    })();
    beginRunPromise = pending;
    try {
      await pending;
    } finally {
      if (beginRunPromise === pending) {
        beginRunPromise = null;
      }
    }
  };

  const endRun = async (
    state: "settled" | "failed" | "aborted" | "cancelled" = "settled",
    termination: string | null = null,
  ): Promise<void> => {
    if (!runStarted || runEnded) {
      return;
    }
    wallGuard.clear();
    await appendEvent("run/end", {
      run_id: currentRunId,
      state,
      termination,
      evidence_head: options.ledger.head,
      actor: "local-user",
    });
    await options.onRunEnd?.(currentRunId);
    runEnded = true;
  };

  const saveHostAgentState = (): Promise<AgentState | null> =>
    saveSessionAgentState(session, store, writer);

  const maybeSummarizeSession = createSessionSummarizer({
    options,
    store,
    getSession: () => session,
    getCurrentRunId: () => currentRunId,
    getLastDirectModel: () => lastDirectModel,
    getLastRoutedModel: () => lastRoutedModel,
    appendEvent,
    syncSessionUsage,
    maybeExceedBudget,
  });

  return {
    extensionFailures,
    setSession: (next) => {
      session = next;
    },
    getSession: () => session,
    setWriter: (next) => {
      writer = next;
    },
    getWriter: () => writer,
    bindWrapOptions: (next) => {
      wrapOptions = next;
    },
    getCurrentRunId: () => currentRunId,
    getEventAppendTail: () => eventAppendTail,
    getRetryEventTail: () => retryEventTail,
    getRetryEventFailure: () => retryEventFailure,
    isBudgetExceeded: () => budgetExceeded,
    claimWallBudgetExceeded: wallGuard.claimExceeded,
    abortForWallBudget: wallGuard.abort,
    syncInitialBudget: () => {
      syncSessionUsage();
      budgetExceeded =
        budgetExceeded ||
        (options.budget?.maxTokens !== undefined &&
          usedTokens >= options.budget.maxTokens) ||
        (options.budget?.maxCostUsd !== undefined &&
          usedCostUsd >= options.budget.maxCostUsd);
    },
    budgetExceededMessage,
    assertNoExtensionFailures,
    appendEvent,
    queueRetryEvent,
    maybeExceedBudget,
    syncSessionUsage,
    beginRun,
    endRun,
    saveHostAgentState,
    maybeSummarizeSession,
    getInputRecorded: () => inputRecorded,
    setInputRecorded: (value) => {
      inputRecorded = value;
    },
    getLastMemoryDigestSha: () => lastMemoryDigestSha,
    setLastMemoryDigestSha: (value) => {
      lastMemoryDigestSha = value;
    },
    getLastAssistantStopReason: () => lastAssistantStopReason,
    setLastAssistantStopReason: (value) => {
      lastAssistantStopReason = value;
    },
    getLastAssistantErrorMessage: () => lastAssistantErrorMessage,
    setLastAssistantErrorMessage: (value) => {
      lastAssistantErrorMessage = value;
    },
    getBeforeStopAttempt: () => beforeStopAttempt,
    setBeforeStopAttempt: (value) => {
      beforeStopAttempt = value;
    },
    getBeforeStopBlockedReason: () => beforeStopBlockedReason,
    setBeforeStopBlockedReason: (value) => {
      beforeStopBlockedReason = value;
    },
    getLastDirectModel: () => lastDirectModel,
    setLastDirectModel: (value) => {
      lastDirectModel = value;
    },
    getLastRoutedModel: () => lastRoutedModel,
    setLastRoutedModel: (value) => {
      lastRoutedModel = value;
    },
  };
}

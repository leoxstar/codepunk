import { randomUUID } from "node:crypto";
import type {
  AcpModeId,
  AcpSessionModeState,
  AcpSessionUpdate,
  DaemonControlEvent,
  DaemonControlResult,
  DaemonScope,
  DaemonWriterLease,
} from "codepunk-protocol";
import { DAEMON_WRITE_LEASE_TTL_MS } from "codepunk-protocol";
import type { CodepunkRuntime } from "../engine/index.ts";
import { GoalController } from "../../state/session/goal.ts";
import {
  createPiToAcpUpdateBridge,
  extractMessageText,
  extractSessionHistoryUpdates,
} from "./acp-stream.ts";

export class ControlScopeError extends Error {
  readonly code = "control.scope_denied";

  constructor(message = "control scope is denied") {
    super(message);
    this.name = "ControlScopeError";
  }
}

export class ControlWriteConflictError extends Error {
  readonly code = "control.write_conflict";

  constructor(message = "writer lease conflict") {
    super(message);
    this.name = "ControlWriteConflictError";
  }
}

export class ControlApprovalError extends Error {
  readonly code = "control.approval_mismatch";

  constructor(message = "approval nonce does not match") {
    super(message);
    this.name = "ControlApprovalError";
  }
}

export class ControlNotFoundError extends Error {
  readonly code = "control.not_found";

  constructor(message = "control session was not found") {
    super(message);
    this.name = "ControlNotFoundError";
  }
}

export class ControlRunError extends Error {
  readonly code = "control.run_failed";
  readonly events: readonly DaemonControlEvent[];

  constructor(message: string, events: readonly DaemonControlEvent[]) {
    super(message);
    this.name = "ControlRunError";
    this.events = events;
  }
}

export interface ControlLease {
  writerLease?: DaemonWriterLease;
}

export interface ControlRun extends ControlLease {
  sessionId: string;
  prompt: string;
  reason: string;
  onUpdate?: (update: AcpSessionUpdate) => void;
}

export interface ControlAction extends ControlLease {
  sessionId: string;
  message: string;
  reason: string;
}

export interface ControlApproval extends ControlLease {
  sessionId: string;
  approvalId: string;
  nonceSha256: string;
  approved: boolean;
  reason: string;
}

export interface ControlSessionOpenOptions {
  cwd?: string;
}

export interface PreparedControlSession {
  sessionId: string;
  runId: string;
  autonomyProfile?: "read-only" | "ask" | "scoped";
  startRuntime: (signal: AbortSignal) => Promise<CodepunkRuntime | null>;
}

export interface ControlRunResult extends DaemonControlResult {
  assistantText?: string;
  streamedAssistantText?: boolean;
}

export interface ControlBackend {
  newSession(
    scopes: readonly DaemonScope[],
    options?: ControlSessionOpenOptions,
  ): Promise<{
    sessionId: string;
    writerLease: DaemonWriterLease;
  }>;
  loadSession?(
    sessionId: string,
    scopes: readonly DaemonScope[],
    options?: ControlSessionOpenOptions,
  ): Promise<{
    sessionId: string;
    writerLease: DaemonWriterLease;
  }>;
  run(request: ControlRun): Promise<ControlRunResult>;
  setModel?(sessionId: string, modelRef: string): Promise<void>;
  setMode?(sessionId: string, modeId: AcpModeId): Promise<AcpModeId>;
  getModeState?(sessionId: string): AcpSessionModeState | null;
  warmSession?(sessionId: string): void;
  getHistoryUpdates?(sessionId: string): readonly AcpSessionUpdate[];
  steer(request: ControlAction): Promise<DaemonControlResult>;
  stop(request: ControlAction): Promise<DaemonControlResult>;
  plan(request: ControlAction): Promise<DaemonControlResult>;
  goal(request: ControlAction): Promise<DaemonControlResult>;
  approve(request: ControlApproval): Promise<DaemonControlResult>;
  close?(): Promise<void>;
}

interface OpenRuntime {
  runtime: CodepunkRuntime | null;
  runtimePromise: Promise<CodepunkRuntime | null> | null;
  startRuntime:
    ((signal: AbortSignal) => Promise<CodepunkRuntime | null>) | null;
  warmupTimer: NodeJS.Timeout | null;
  abortStart: AbortController | null;
  initialAutonomyProfile: "read-only" | "ask" | "scoped";
  lease: DaemonWriterLease;
  activeRun: boolean;
  leaseHeartbeat: NodeJS.Timeout | null;
}

function extractLatestAssistantText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i] as
      { role?: unknown; content?: unknown } | undefined;
    if (candidate?.role !== "assistant") {
      continue;
    }
    return extractMessageText(candidate.content);
  }
  return "";
}

function extractLatestAssistantError(
  messages: readonly unknown[] | undefined,
): string | null {
  if (!Array.isArray(messages)) {
    return null;
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i] as
      | { role?: unknown; stopReason?: unknown; errorMessage?: unknown }
      | undefined;
    if (candidate?.role !== "assistant") {
      continue;
    }
    if (
      candidate.stopReason === "error" &&
      typeof candidate.errorMessage === "string" &&
      candidate.errorMessage.trim().length > 0
    ) {
      return candidate.errorMessage.trim();
    }
    return null;
  }
  return null;
}

export class RuntimeControlBackend implements ControlBackend {
  private readonly sessions = new Map<string, OpenRuntime>();
  private nextEventSeq = 1;
  private readonly options: {
    cwd: string;
    createRuntime: (input?: {
      sessionId?: string;
      cwd?: string;
    }) => Promise<CodepunkRuntime>;
    prepareSession?: (
      options?: ControlSessionOpenOptions,
    ) => Promise<PreparedControlSession>;
    now?: () => Date;
  };

  constructor(options: {
    cwd: string;
    createRuntime: (input?: {
      sessionId?: string;
      cwd?: string;
    }) => Promise<CodepunkRuntime>;
    prepareSession?: (
      options?: ControlSessionOpenOptions,
    ) => Promise<PreparedControlSession>;
    now?: () => Date;
  }) {
    this.options = options;
  }

  async newSession(
    _scopes: readonly DaemonScope[],
    options?: ControlSessionOpenOptions,
  ): Promise<{ sessionId: string; writerLease: DaemonWriterLease }> {
    if (this.options.prepareSession !== undefined) {
      const prepared = await this.options.prepareSession(options);
      const now = this.now();
      const writerLease = this.leaseForIds(
        prepared.sessionId,
        prepared.runId,
        now,
      );
      const abortStart = new AbortController();
      this.sessions.set(prepared.sessionId, {
        runtime: null,
        runtimePromise: null,
        startRuntime: prepared.startRuntime,
        warmupTimer: null,
        abortStart,
        initialAutonomyProfile: prepared.autonomyProfile ?? "ask",
        lease: writerLease,
        activeRun: false,
        leaseHeartbeat: null,
      });
      return { sessionId: prepared.sessionId, writerLease };
    }
    const runtime = await this.options.createRuntime(
      options?.cwd === undefined ? undefined : { cwd: options.cwd },
    );
    const now = this.now();
    const writerLease = this.lease(runtime, now);
    this.sessions.set(runtime.session.sessionId, {
      runtime,
      runtimePromise: null,
      startRuntime: null,
      warmupTimer: null,
      abortStart: null,
      initialAutonomyProfile: runtime.autonomy?.profile ?? "ask",
      lease: writerLease,
      activeRun: false,
      leaseHeartbeat: null,
    });
    return { sessionId: runtime.session.sessionId, writerLease };
  }

  warmSession(sessionId: string): void {
    const open = this.sessions.get(sessionId);
    if (
      open === undefined ||
      open.runtime !== null ||
      open.runtimePromise !== null ||
      open.startRuntime === null ||
      open.warmupTimer !== null
    ) {
      return;
    }
    const timer = setTimeout(() => {
      open.warmupTimer = null;
      void this.beginRuntimeStart(open);
    }, 25);
    timer.unref();
    open.warmupTimer = timer;
  }

  private beginRuntimeStart(
    open: OpenRuntime,
  ): Promise<CodepunkRuntime | null> | null {
    if (open.runtimePromise !== null) {
      return open.runtimePromise;
    }
    if (open.warmupTimer !== null) {
      clearTimeout(open.warmupTimer);
      open.warmupTimer = null;
    }
    if (open.startRuntime === null || open.abortStart === null) {
      return null;
    }
    if (open.abortStart.signal.aborted) {
      return null;
    }
    const start = open.startRuntime;
    open.startRuntime = null;
    const promise = start(open.abortStart.signal);
    void promise.catch(() => undefined);
    open.runtimePromise = promise;
    return promise;
  }

  async loadSession(
    sessionId: string,
    _scopes: readonly DaemonScope[],
    options?: ControlSessionOpenOptions,
  ): Promise<{ sessionId: string; writerLease: DaemonWriterLease }> {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) {
      this.refreshLease(existing);
      return { sessionId, writerLease: existing.lease };
    }
    let runtime: CodepunkRuntime;
    try {
      runtime = await this.options.createRuntime({
        sessionId,
        ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
      });
    } catch (error) {
      if (error instanceof Error && error.name === "SessionNotFoundError") {
        throw new ControlNotFoundError(
          `control session ${sessionId} was not found`,
        );
      }
      throw error;
    }
    const writerLease = this.lease(runtime, this.now());
    this.sessions.set(runtime.session.sessionId, {
      runtime,
      runtimePromise: null,
      startRuntime: null,
      warmupTimer: null,
      abortStart: null,
      initialAutonomyProfile: runtime.autonomy?.profile ?? "ask",
      lease: writerLease,
      activeRun: false,
      leaseHeartbeat: null,
    });
    return { sessionId: runtime.session.sessionId, writerLease };
  }

  private async ensureRuntime(open: OpenRuntime): Promise<CodepunkRuntime> {
    if (open.runtime !== null) {
      return open.runtime;
    }
    const pending = open.runtimePromise ?? this.beginRuntimeStart(open);
    if (pending === null) {
      throw new ControlNotFoundError(
        `control session ${open.lease.session_id} was closed`,
      );
    }
    const resolved = await pending;
    if (resolved === null) {
      throw new ControlNotFoundError(
        `control session ${open.lease.session_id} was closed`,
      );
    }
    open.runtime = resolved;
    open.runtimePromise = null;
    open.abortStart = null;
    return resolved;
  }

  async setModel(sessionId: string, modelRef: string): Promise<void> {
    const open = this.sessions.get(sessionId);
    if (open === undefined) {
      throw new ControlNotFoundError(
        `control session ${sessionId} was not found`,
      );
    }
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    await runtime.host.setModel(modelRef);
  }

  getModeState(sessionId: string): AcpSessionModeState | null {
    const open = this.sessions.get(sessionId);
    if (open === undefined) {
      return null;
    }
    const profile =
      open.runtime?.autonomy?.profile ?? open.initialAutonomyProfile;
    const planState = open.runtime?.planMode?.state?.();
    const currentModeId: AcpModeId =
      profile === "read-only"
        ? "read-only"
        : planState?.mode === "planning"
          ? "plan"
          : "ask";
    const availableModes: AcpSessionModeState["availableModes"] =
      profile === "read-only"
        ? [
            {
              id: "read-only",
              name: "Read-only",
              description: "Inspect and search only; edits and shell disabled",
            },
          ]
        : [
            {
              id: "ask",
              name: "Standard (Ask)",
              description:
                "Sandboxed coding with human approval for writes and shell commands",
            },
            {
              id: "plan",
              name: "Plan (Read-only)",
              description:
                "Read-only planning mode; edits and shell blocked until exiting plan mode",
            },
          ];
    return {
      availableModes,
      currentModeId,
    };
  }

  async setMode(sessionId: string, modeId: AcpModeId): Promise<AcpModeId> {
    const open = this.open({ sessionId });
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    const profile = runtime.autonomy?.profile ?? "ask";
    if (modeId === "plan") {
      if (profile === "read-only") {
        throw new ControlScopeError(
          "cannot switch to plan mode from a read-only session",
        );
      }
      await runtime.planMode.enter();
      return "plan";
    }
    if (modeId === "ask") {
      if (profile === "read-only") {
        throw new ControlScopeError(
          "cannot widen a read-only session to ask mode live",
        );
      }
      await runtime.planMode.exit();
      return "ask";
    }
    if (profile === "read-only") {
      return "read-only";
    }
    throw new ControlScopeError(
      "switching to read-only live is not supported; use plan mode or start a read-only session",
    );
  }

  getHistoryUpdates(sessionId: string): readonly AcpSessionUpdate[] {
    const open = this.sessions.get(sessionId);
    if (open === undefined || open.runtime === null) {
      return [];
    }
    const messages = (
      open.runtime.host.session as { messages?: readonly unknown[] }
    ).messages;
    if (!Array.isArray(messages)) {
      return [];
    }
    return extractSessionHistoryUpdates(messages);
  }

  async run(request: ControlRun): Promise<ControlRunResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    if (open.activeRun) {
      throw new ControlWriteConflictError(
        `session ${request.sessionId} already has an active run`,
      );
    }
    open.activeRun = true;
    this.startLeaseHeartbeat(open);
    try {
      const runtime = open.runtime ?? (await this.ensureRuntime(open));
      const events = [
        this.event(
          request.sessionId,
          open.lease.run_id,
          "control/accepted",
          request.reason,
        ),
      ];
      const bridge =
        request.onUpdate === undefined
          ? null
          : createPiToAcpUpdateBridge(request.onUpdate);
      const sessionWithSubscribe = runtime.host.session as {
        subscribe?: (listener: (event: unknown) => void) => () => void;
      };
      const unsubscribe =
        bridge !== null && typeof sessionWithSubscribe.subscribe === "function"
          ? sessionWithSubscribe.subscribe((event) => {
              bridge.onEvent(event);
            })
          : null;
      let failure: string | null = null;
      try {
        const before = runtime.session.allEvents.length;
        await runtime.host.session.prompt(request.prompt);
        failure = this.runFailure(runtime, before);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      } finally {
        unsubscribe?.();
      }
      if (failure !== null) {
        events.push(
          this.event(
            request.sessionId,
            open.lease.run_id,
            "control/error",
            failure,
          ),
        );
        throw new ControlRunError(failure, events);
      }
      events.push(
        this.event(request.sessionId, open.lease.run_id, "control/completed"),
      );
      const messages = (
        runtime.host.session as { messages?: readonly unknown[] }
      ).messages;
      const assistantText = Array.isArray(messages)
        ? extractLatestAssistantText(messages)
        : "";
      return {
        ...this.result(request, open.lease, events),
        ...(assistantText.length > 0 ? { assistantText } : {}),
        ...(bridge !== null
          ? { streamedAssistantText: bridge.sawAssistantText() }
          : {}),
      };
    } finally {
      open.activeRun = false;
      this.stopLeaseHeartbeat(open);
    }
  }

  private runFailure(
    runtime: CodepunkRuntime,
    eventStart: number,
  ): string | null {
    const terminal = runtime.session.allEvents
      .slice(eventStart)
      .filter((event) => event.kind === "run/end")
      .at(-1);
    if (terminal === undefined) {
      return "run resolved without a durable run/end event";
    }
    if (terminal.data.state === "settled") {
      return null;
    }
    const messages = (
      runtime.host?.session as { messages?: readonly unknown[] } | undefined
    )?.messages;
    return (
      terminal.data.termination ??
      extractLatestAssistantError(messages) ??
      `run ended with terminal state ${terminal.data.state}`
    );
  }

  async steer(request: ControlAction): Promise<DaemonControlResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    await runtime.host.session.steer(request.message);
    return this.result(request, open.lease, [
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/accepted",
        request.reason,
      ),
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/message",
        request.message,
      ),
    ]);
  }

  async stop(request: ControlAction): Promise<DaemonControlResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    if (open.runtime !== null) {
      await open.runtime.host.session.abort();
    } else if (open.runtimePromise !== null) {
      const runtime = await open.runtimePromise.catch(() => null);
      if (runtime !== null) {
        open.runtime = runtime;
        open.runtimePromise = null;
        await runtime.host.session.abort();
      }
    }
    return this.result(request, open.lease, [
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/stopped",
        request.reason,
      ),
    ]);
  }

  async plan(request: ControlAction): Promise<DaemonControlResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    await runtime.planMode.enter();
    return this.result(request, open.lease, [
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/accepted",
        request.reason,
      ),
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/message",
        request.message,
      ),
    ]);
  }

  async goal(request: ControlAction): Promise<DaemonControlResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    const controller = new GoalController(
      runtime.session,
      this.options.now === undefined ? {} : { now: this.options.now },
    );
    await controller.set(request.message);
    return this.result(request, open.lease, [
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/accepted",
        request.reason,
      ),
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/message",
        request.message,
      ),
    ]);
  }

  async approve(request: ControlApproval): Promise<DaemonControlResult> {
    const open = this.open(request);
    this.assertLease(open, request.writerLease);
    const runtime = open.runtime ?? (await this.ensureRuntime(open));
    const result = runtime.approval.answer(
      request.approvalId,
      request.nonceSha256,
      request.approved,
    );
    if (result.failure !== null) {
      throw new ControlApprovalError(result.reason);
    }
    return this.result(request, open.lease, [
      this.event(
        request.sessionId,
        open.lease.run_id,
        "control/accepted",
        request.reason,
      ),
    ]);
  }

  async close(): Promise<void> {
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const open of sessions) {
      this.stopLeaseHeartbeat(open);
      if (open.warmupTimer !== null) {
        clearTimeout(open.warmupTimer);
        open.warmupTimer = null;
      }
      open.startRuntime = null;
      open.abortStart?.abort();
      const runtime =
        open.runtime ??
        (open.runtimePromise !== null
          ? await open.runtimePromise.catch(() => null)
          : null);
      if (runtime !== null) {
        await runtime.dispose().catch(() => undefined);
      }
    }
  }

  private open(request: { sessionId: string }): OpenRuntime {
    const open = this.sessions.get(request.sessionId);
    if (open === undefined) {
      throw new ControlNotFoundError(
        `control session ${request.sessionId} was not found`,
      );
    }
    return open;
  }

  private assertLease(
    open: OpenRuntime,
    supplied: DaemonWriterLease | undefined,
  ): void {
    const expected = open.lease;
    if (
      supplied === undefined ||
      supplied.session_id !== expected.session_id ||
      supplied.run_id !== expected.run_id ||
      supplied.token !== expected.token ||
      supplied.channel_id !== expected.channel_id ||
      Date.parse(expected.expires_at) < this.now().getTime()
    ) {
      throw new ControlWriteConflictError();
    }
    this.refreshLease(open);
  }

  private lease(runtime: CodepunkRuntime, now: Date): DaemonWriterLease {
    return this.leaseForIds(runtime.session.sessionId, runtime.runId, now);
  }

  private leaseForIds(
    sessionId: string,
    runId: string,
    now: Date,
  ): DaemonWriterLease {
    return {
      session_id: sessionId,
      run_id: runId,
      token: randomUUID(),
      channel_id: "codepunk-acp",
      expires_at: new Date(
        now.getTime() + DAEMON_WRITE_LEASE_TTL_MS,
      ).toISOString(),
    };
  }

  private refreshLease(open: OpenRuntime): void {
    open.lease.expires_at = new Date(
      this.now().getTime() + DAEMON_WRITE_LEASE_TTL_MS,
    ).toISOString();
  }

  private startLeaseHeartbeat(open: OpenRuntime): void {
    this.stopLeaseHeartbeat(open);
    this.refreshLease(open);
    const heartbeat = setInterval(
      () => {
        this.refreshLease(open);
      },
      Math.max(1_000, Math.floor(DAEMON_WRITE_LEASE_TTL_MS / 2)),
    );
    heartbeat.unref();
    open.leaseHeartbeat = heartbeat;
  }

  private stopLeaseHeartbeat(open: OpenRuntime): void {
    if (open.leaseHeartbeat !== null) {
      clearInterval(open.leaseHeartbeat);
      open.leaseHeartbeat = null;
    }
  }

  private result(
    request: { sessionId: string },
    lease: DaemonWriterLease,
    events: DaemonControlEvent[],
  ): DaemonControlResult {
    return {
      session_id: request.sessionId,
      run_id: lease.run_id,
      events,
      writer_lease: lease,
    };
  }

  private event(
    sessionId: string,
    runId: string,
    kind: DaemonControlEvent["kind"],
    reason?: string,
  ): DaemonControlEvent {
    return {
      type: "codepunk/daemon-control-event",
      version: 1,
      session_id: sessionId,
      run_id: runId,
      seq: this.nextEventSeq++,
      kind,
      ...(reason === undefined ? {} : { reason }),
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }
}

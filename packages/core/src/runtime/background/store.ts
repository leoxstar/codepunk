import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { WriteStream } from "node:fs";
import { promises as fs } from "node:fs";
import { finished } from "node:stream/promises";
import { SCHEMA_VERSIONS } from "codepunk-protocol";
import { checkStoreVersion } from "../../foundation/compat/index.ts";
import type { EvidenceLedger } from "../../foundation/evidence/index.ts";
import type { ProjectPaths } from "../../platform/paths.ts";
import type { ClaimRecord, ClaimStore } from "../workers/claims.ts";

export const BACKGROUND_TASK_VERSION = SCHEMA_VERSIONS.backgroundTask;
export const BACKGROUND_DEFAULT_MAX_TASKS = 8;
export const BACKGROUND_DEFAULT_MAX_CONCURRENT = 2;
export const BACKGROUND_DEFAULT_MAX_STEERING = 16;
export const BACKGROUND_DEFAULT_MAX_LOG_BYTES = 8 * 1024 * 1024;
export const BACKGROUND_DEFAULT_STOP_TIMEOUT_MS = 2_000;

export type BackgroundTaskStatus =
  | "queued"
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "stopped"
  | "rejected";

export interface BackgroundTaskSpec {
  id?: string;
  title: string;
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface BackgroundTaskSnapshot {
  version: 1;
  id: string;
  session_id: string;
  title: string;
  command: string;
  argv: string[];
  cwd: string;
  status: BackgroundTaskStatus;
  pid: number | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  signal: string | null;
  stdout_ref: string;
  stderr_ref: string;
  evidence_ref: string;
  steering: string[];
  steering_history: string[];
  claim: ClaimRecord | null;
  error: string | null;
}

export interface BackgroundTaskLogs {
  id: string;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  evidence_ref: string;
}

export interface BackgroundTaskManagerOptions {
  paths: ProjectPaths;
  sessionId: string;
  now?: () => Date;
  maxTasks?: number;
  maxConcurrent?: number;
  maxSteeringQueue?: number;
  maxLogBytes?: number;
  stopTimeoutMs?: number;
  claimStore?: ClaimStore;
  claimLeaseMs?: number;
}

export class BackgroundTaskError extends Error {
  readonly code: string;
  readonly taskId: string | null;
  readonly evidenceRef: string | null;

  constructor(
    code: string,
    message: string,
    taskId: string | null = null,
    evidenceRef: string | null = null,
  ) {
    super(message);
    this.name = "BackgroundTaskError";
    this.code = code;
    this.taskId = taskId;
    this.evidenceRef = evidenceRef;
  }
}

export class BackgroundQueueFullError extends BackgroundTaskError {
  constructor(
    message: string,
    taskId: string | null,
    evidenceRef: string | null,
  ) {
    super("background.queue_full", message, taskId, evidenceRef);
    this.name = "BackgroundQueueFullError";
  }
}

export class BackgroundTaskNotFoundError extends BackgroundTaskError {
  constructor(taskId: string) {
    super(
      "background.not_found",
      `background task ${taskId} was not found`,
      taskId,
    );
    this.name = "BackgroundTaskNotFoundError";
  }
}

export interface ManagedTask {
  snapshot: BackgroundTaskSnapshot;
  ledger: EvidenceLedger;
  recordPath: string;
  evidencePath: string;
  stdoutPath: string;
  stderrPath: string;
  child: ChildProcessWithoutNullStreams | null;
  stdoutSink: BoundedLog | null;
  stderrSink: BoundedLog | null;
  claim: ClaimRecord | null;
  env: NodeJS.ProcessEnv;
  leaseTimer: NodeJS.Timeout | null;
  persistTail: Promise<void>;
  done: Promise<void>;
  resolveDone: () => void;
  finalized: boolean;
  stopRequested: boolean;
  stopFailed: boolean;
  logOverflow: boolean;
}

function snapshotStatus(value: unknown): value is BackgroundTaskStatus {
  return (
    value === "queued" ||
    value === "running" ||
    value === "stopping" ||
    value === "completed" ||
    value === "failed" ||
    value === "stopped" ||
    value === "rejected"
  );
}

export function parsePersistedSnapshot(
  value: unknown,
  id: string,
): BackgroundTaskSnapshot | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const snapshot = value as Partial<BackgroundTaskSnapshot>;
  // Spec 0016 C3: accept older snapshot versions, but refuse (skip) the
  // object when the version is missing, not a positive integer, or newer
  // than this build. Skipping never rewrites the persisted file.
  try {
    checkStoreVersion(
      "background task store",
      snapshot.version,
      BACKGROUND_TASK_VERSION,
    );
  } catch {
    return null;
  }
  if (
    snapshot.id !== id ||
    typeof snapshot.session_id !== "string" ||
    typeof snapshot.title !== "string" ||
    typeof snapshot.command !== "string" ||
    !Array.isArray(snapshot.argv) ||
    snapshot.argv.some((entry) => typeof entry !== "string") ||
    typeof snapshot.cwd !== "string" ||
    !snapshotStatus(snapshot.status) ||
    !(snapshot.pid === null || Number.isSafeInteger(snapshot.pid)) ||
    typeof snapshot.created_at !== "string" ||
    !(
      snapshot.started_at === null || typeof snapshot.started_at === "string"
    ) ||
    !(snapshot.ended_at === null || typeof snapshot.ended_at === "string") ||
    !(
      snapshot.exit_code === null || Number.isSafeInteger(snapshot.exit_code)
    ) ||
    !(snapshot.signal === null || typeof snapshot.signal === "string") ||
    typeof snapshot.stdout_ref !== "string" ||
    typeof snapshot.stderr_ref !== "string" ||
    typeof snapshot.evidence_ref !== "string" ||
    !Array.isArray(snapshot.steering) ||
    snapshot.steering.some((entry) => typeof entry !== "string") ||
    !Array.isArray(snapshot.steering_history) ||
    snapshot.steering_history.some((entry) => typeof entry !== "string") ||
    !(
      snapshot.claim === null ||
      (typeof snapshot.claim === "object" &&
        typeof snapshot.claim.claim_id === "string")
    ) ||
    !(snapshot.error === null || typeof snapshot.error === "string")
  ) {
    return null;
  }
  return snapshot as BackgroundTaskSnapshot;
}

export class BoundedLog {
  private readonly stream: WriteStream;
  private readonly maxBytes: number;
  private readonly onOverflow: () => void;
  private readonly onError: (error: Error) => void;
  private bytes = 0;
  private overflow = false;
  private failed = false;

  private constructor(
    stream: WriteStream,
    maxBytes: number,
    onOverflow: () => void,
    onError: (error: Error) => void,
  ) {
    this.stream = stream;
    this.maxBytes = maxBytes;
    this.onOverflow = onOverflow;
    this.onError = onError;
    this.stream.on("error", (error) => this.fail(error));
  }

  static async create(
    filePath: string,
    maxBytes: number,
    onOverflow: () => void,
    onError: (error: Error) => void,
  ): Promise<BoundedLog> {
    const handle = await fs.open(filePath, "w", 0o600);
    try {
      return new BoundedLog(
        handle.createWriteStream(),
        maxBytes,
        onOverflow,
        onError,
      );
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  private fail(error: Error): void {
    if (this.failed) {
      return;
    }
    this.failed = true;
    this.onError(error);
  }

  write(chunk: Buffer): void {
    if (this.failed || this.overflow) {
      return;
    }
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) {
      this.overflow = true;
      this.onOverflow();
      return;
    }
    const bytes = chunk.subarray(0, remaining);
    this.stream.write(bytes);
    this.bytes += bytes.byteLength;
    if (chunk.byteLength > remaining) {
      this.overflow = true;
      this.onOverflow();
    }
  }

  async close(): Promise<void> {
    if (!this.stream.destroyed) {
      this.stream.end();
    }
    await finished(this.stream).catch(() => undefined);
  }
}

export function cloneSnapshot(
  snapshot: BackgroundTaskSnapshot,
): BackgroundTaskSnapshot {
  return {
    ...snapshot,
    argv: [...snapshot.argv],
    steering: [...snapshot.steering],
    steering_history: [...snapshot.steering_history],
    claim: snapshot.claim === null ? null : { ...snapshot.claim },
  };
}

export function isTerminal(status: BackgroundTaskStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "stopped" ||
    status === "rejected"
  );
}

export function isActive(status: BackgroundTaskStatus): boolean {
  return status === "queued" || status === "running" || status === "stopping";
}

export function taskIdIsSafe(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/u.test(id);
}

export function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].join(" ");
}

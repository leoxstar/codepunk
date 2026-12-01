import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { EvidenceRecord } from "codepunk-protocol";
import { EvidenceLedger } from "../../foundation/evidence/index.ts";
import { ensurePrivateDir } from "../../platform/fs.ts";
import { createUlid, sha256Text } from "../../platform/hash.ts";
import { sanitizeChildProcessEnv } from "../../platform/shell.ts";
import type { ProjectPaths } from "../../platform/paths.ts";
import { ClaimStaleError, ClaimStore } from "../workers/claims.ts";
import {
  appendBackgroundEvidence,
  persistTaskSnapshot,
  processGroupExists,
  readBounded,
  signalProcessGroup,
  startTaskLeaseHeartbeat,
  stopTaskLeaseHeartbeat,
  waitForTaskDone,
} from "./process.ts";
import {
  BACKGROUND_DEFAULT_MAX_CONCURRENT,
  BACKGROUND_DEFAULT_MAX_LOG_BYTES,
  BACKGROUND_DEFAULT_MAX_STEERING,
  BACKGROUND_DEFAULT_MAX_TASKS,
  BACKGROUND_DEFAULT_STOP_TIMEOUT_MS,
  BACKGROUND_TASK_VERSION,
  BackgroundQueueFullError,
  BackgroundTaskError,
  BackgroundTaskNotFoundError,
  BoundedLog,
  cloneSnapshot,
  commandLine,
  isActive,
  isTerminal,
  parsePersistedSnapshot,
  taskIdIsSafe,
  type BackgroundTaskLogs,
  type BackgroundTaskManagerOptions,
  type BackgroundTaskSnapshot,
  type BackgroundTaskSpec,
  type BackgroundTaskStatus,
  type ManagedTask,
} from "./store.ts";

export {
  BACKGROUND_DEFAULT_MAX_CONCURRENT,
  BACKGROUND_DEFAULT_MAX_LOG_BYTES,
  BACKGROUND_DEFAULT_MAX_STEERING,
  BACKGROUND_DEFAULT_MAX_TASKS,
  BACKGROUND_DEFAULT_STOP_TIMEOUT_MS,
  BACKGROUND_TASK_VERSION,
  BackgroundQueueFullError,
  BackgroundTaskError,
  BackgroundTaskNotFoundError,
  type BackgroundTaskLogs,
  type BackgroundTaskManagerOptions,
  type BackgroundTaskSnapshot,
  type BackgroundTaskSpec,
  type BackgroundTaskStatus,
};

export class BackgroundTaskManager {
  private readonly paths: ProjectPaths;
  private sessionId: string;
  private readonly now: () => Date;
  private readonly maxTasks: number;
  private readonly maxConcurrent: number;
  private readonly maxSteeringQueue: number;
  private readonly maxLogBytes: number;
  private readonly stopTimeoutMs: number;
  private readonly claimStore: ClaimStore;
  private readonly tasks = new Map<string, ManagedTask>();
  private readonly stopOperations = new Map<
    string,
    Promise<BackgroundTaskSnapshot>
  >();
  private hydration: Promise<void> | null = null;
  private pumping = false;

  constructor(options: BackgroundTaskManagerOptions) {
    this.paths = options.paths;
    this.sessionId = options.sessionId;
    this.now = options.now ?? (() => new Date());
    this.maxTasks = Math.max(
      1,
      options.maxTasks ?? BACKGROUND_DEFAULT_MAX_TASKS,
    );
    this.maxConcurrent = Math.max(
      1,
      Math.min(
        this.maxTasks,
        options.maxConcurrent ?? BACKGROUND_DEFAULT_MAX_CONCURRENT,
      ),
    );
    this.maxSteeringQueue = Math.max(
      1,
      options.maxSteeringQueue ?? BACKGROUND_DEFAULT_MAX_STEERING,
    );
    this.maxLogBytes = Math.max(
      1,
      options.maxLogBytes ?? BACKGROUND_DEFAULT_MAX_LOG_BYTES,
    );
    this.stopTimeoutMs = Math.max(
      100,
      options.stopTimeoutMs ?? BACKGROUND_DEFAULT_STOP_TIMEOUT_MS,
    );
    this.claimStore =
      options.claimStore ??
      new ClaimStore({
        paths: this.paths,
        ...(options.claimLeaseMs === undefined
          ? {}
          : { leaseMs: options.claimLeaseMs }),
        now: this.now,
      });
  }

  ps(): BackgroundTaskSnapshot[] {
    return [...this.tasks.values()]
      .map((task) => cloneSnapshot(task.snapshot))
      .sort((left, right) => left.created_at.localeCompare(right.created_at));
  }

  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Loads durable task records so a fresh TUI process can observe tasks that
   * were started by an earlier process. A task that was active when the old
   * process went away is shown as failed instead of pretending the new
   * manager still owns its child process.
   */
  async hydrate(): Promise<void> {
    if (this.hydration !== null) {
      return this.hydration;
    }
    const pending = this.hydrateOnce().finally(() => {
      if (this.hydration === pending) {
        this.hydration = null;
      }
    });
    this.hydration = pending;
    return pending;
  }

  private async hydrateOnce(): Promise<void> {
    const root = path.join(this.paths.projectDir, "background");
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        !taskIdIsSafe(entry.name) ||
        this.tasks.has(entry.name)
      ) {
        continue;
      }
      const taskDir = path.join(root, entry.name);
      const recordPath = path.join(taskDir, "task.json");
      let snapshot: BackgroundTaskSnapshot | null = null;
      try {
        snapshot = parsePersistedSnapshot(
          JSON.parse(await fs.readFile(recordPath, "utf8")) as unknown,
          entry.name,
        );
      } catch {
        continue;
      }
      if (snapshot === null) {
        continue;
      }
      let ledger: EvidenceLedger;
      try {
        ledger = await EvidenceLedger.open(
          path.join(taskDir, "evidence.jsonl"),
        );
      } catch {
        continue;
      }
      const wasActive = isActive(snapshot.status);
      if (wasActive) {
        snapshot.status = "failed";
        snapshot.ended_at = this.now().toISOString();
        snapshot.error ??=
          "background manager restarted before the task reported a terminal state; inspect the process before restarting it";
      }
      const task: ManagedTask = {
        snapshot,
        ledger,
        recordPath,
        evidencePath: path.join(taskDir, "evidence.jsonl"),
        stdoutPath: path.join(
          this.paths.artifactsDir,
          "background",
          entry.name,
          "stdout.log",
        ),
        stderrPath: path.join(
          this.paths.artifactsDir,
          "background",
          entry.name,
          "stderr.log",
        ),
        child: null,
        stdoutSink: null,
        stderrSink: null,
        claim: snapshot.claim,
        env: { ...process.env },
        leaseTimer: null,
        persistTail: Promise.resolve(),
        done: Promise.resolve(),
        resolveDone: () => undefined,
        finalized: true,
        stopRequested: false,
        stopFailed: false,
        logOverflow: false,
      };
      if (wasActive) {
        await this.releaseClaim(task);
        await this.persist(task);
      }
      this.tasks.set(entry.name, task);
    }
  }

  status(id: string): BackgroundTaskSnapshot {
    return cloneSnapshot(this.task(id).snapshot);
  }

  async start(spec: BackgroundTaskSpec): Promise<BackgroundTaskSnapshot> {
    if (process.platform === "win32") {
      throw new BackgroundTaskError(
        "background.unsupported_platform",
        "background tasks require POSIX process groups",
      );
    }
    if (spec.command.trim().length === 0) {
      throw new BackgroundTaskError(
        "background.invalid_command",
        "background command is required",
      );
    }
    const id = spec.id ?? createUlid(this.now());
    if (!taskIdIsSafe(id)) {
      throw new BackgroundTaskError(
        "background.invalid_id",
        "background task id must be path-safe",
      );
    }
    const active = [...this.tasks.values()].filter((task) =>
      isActive(task.snapshot.status),
    );
    if (active.length >= this.maxTasks) {
      const rejected = await this.rejectStart(
        spec,
        "background task queue is full",
      );
      throw new BackgroundQueueFullError(
        "background task queue is full",
        rejected.snapshot.id,
        rejected.snapshot.evidence_ref,
      );
    }
    if (this.tasks.has(id)) {
      throw new BackgroundTaskError(
        "background.already_exists",
        `background task ${id} already exists`,
        id,
      );
    }
    const taskDir = path.join(this.paths.projectDir, "background", id);
    const artifactDir = path.join(this.paths.artifactsDir, "background", id);
    await ensurePrivateDir(taskDir);
    await ensurePrivateDir(artifactDir);
    const evidencePath = path.join(taskDir, "evidence.jsonl");
    const ledger = await EvidenceLedger.open(evidencePath);
    const snapshot: BackgroundTaskSnapshot = {
      version: BACKGROUND_TASK_VERSION,
      id,
      session_id: this.sessionId,
      title: spec.title.trim().length === 0 ? id : spec.title,
      command: spec.command,
      argv: [...(spec.args ?? [])],
      cwd: path.resolve(spec.cwd ?? this.paths.cwd),
      status: "queued",
      pid: null,
      created_at: this.now().toISOString(),
      started_at: null,
      ended_at: null,
      exit_code: null,
      signal: null,
      stdout_ref: path.posix.join("background", id, "stdout.log"),
      stderr_ref: path.posix.join("background", id, "stderr.log"),
      evidence_ref: path.posix.join("background", id, "evidence.jsonl"),
      steering: [],
      steering_history: [],
      claim: null,
      error: null,
    };
    const done = Promise.withResolvers<void>();
    const task: ManagedTask = {
      snapshot,
      ledger,
      recordPath: path.join(taskDir, "task.json"),
      evidencePath,
      stdoutPath: path.join(artifactDir, "stdout.log"),
      stderrPath: path.join(artifactDir, "stderr.log"),
      child: null,
      stdoutSink: null,
      stderrSink: null,
      claim: null,
      env: { ...process.env, ...spec.env },
      leaseTimer: null,
      persistTail: Promise.resolve(),
      done: done.promise,
      resolveDone: done.resolve,
      finalized: false,
      stopRequested: false,
      stopFailed: false,
      logOverflow: false,
    };
    try {
      const claim = await this.claimStore.acquire(
        `background:${id}`,
        `background:${this.sessionId}`,
      );
      task.claim = claim;
      snapshot.claim = claim;
      this.startLeaseHeartbeat(task);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      snapshot.status = "rejected";
      snapshot.ended_at = this.now().toISOString();
      snapshot.error = message;
      await this.appendEvidence(task, {
        rule: "background.lease_conflict",
        decision: "deny",
        outcome: "denied",
        message,
      });
      await this.persist(task);
      this.tasks.set(id, task);
      done.resolve();
      throw new BackgroundTaskError(
        "background.lease_conflict",
        message,
        id,
        snapshot.evidence_ref,
      );
    }
    try {
      await this.appendEvidence(task, {
        rule: "background.start",
        decision: "allow",
        message: commandLine(snapshot.command, snapshot.argv),
      });
      await this.persist(task);
    } catch (error) {
      this.stopLeaseHeartbeat(task);
      await this.releaseClaim(task);
      throw error;
    }
    this.tasks.set(id, task);
    await this.pump();
    return cloneSnapshot(task.snapshot);
  }

  async steer(id: string, message: string): Promise<BackgroundTaskSnapshot> {
    const task = this.task(id);
    if (isTerminal(task.snapshot.status)) {
      throw new BackgroundTaskError(
        "background.already_finished",
        `background task ${id} is already ${task.snapshot.status}`,
        id,
        task.snapshot.evidence_ref,
      );
    }
    if (message.trim().length === 0) {
      throw new BackgroundTaskError(
        "background.invalid_steering",
        "steering message is required",
        id,
        task.snapshot.evidence_ref,
      );
    }
    if (task.snapshot.steering.length >= this.maxSteeringQueue) {
      const messageText = "background steering queue is full";
      await this.appendEvidence(task, {
        rule: "background.queue_full",
        decision: "deny",
        outcome: "denied",
        message: messageText,
      });
      throw new BackgroundQueueFullError(
        messageText,
        id,
        task.snapshot.evidence_ref,
      );
    }
    task.snapshot.steering.push(message);
    if (task.snapshot.status === "running") {
      const removeQueued = (): void => {
        const index = task.snapshot.steering.indexOf(message);
        if (index !== -1) {
          task.snapshot.steering.splice(index, 1);
        }
      };
      if (task.child === null || task.child.stdin.destroyed) {
        removeQueued();
        await this.failSteering(task, "background process stdin is closed");
      }
      await this.deliverSteering(task, message);
      removeQueued();
      task.snapshot.steering_history.push(message);
    }
    await this.appendEvidence(task, {
      rule: "background.steer",
      decision: "allow",
      message: `steering bytes=${Buffer.byteLength(message)}`,
    });
    await this.persist(task);
    return cloneSnapshot(task.snapshot);
  }

  async logs(id: string, maxBytes = 64 * 1024): Promise<BackgroundTaskLogs> {
    const task = this.task(id);
    const limit = Math.max(1, maxBytes);
    const [stdout, stderr] = await Promise.all([
      readBounded(task.stdoutPath, limit),
      readBounded(task.stderrPath, limit),
    ]);
    return {
      id,
      stdout: stdout.value,
      stderr: stderr.value,
      stdout_truncated: stdout.truncated,
      stderr_truncated: stderr.truncated,
      evidence_ref: task.snapshot.evidence_ref,
    };
  }

  async wait(id: string): Promise<BackgroundTaskSnapshot> {
    const task = this.task(id);
    await task.done;
    return cloneSnapshot(task.snapshot);
  }

  async stop(id: string): Promise<BackgroundTaskSnapshot> {
    const existing = this.stopOperations.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const pending = this.stopOnce(id).finally(() => {
      if (this.stopOperations.get(id) === pending) {
        this.stopOperations.delete(id);
      }
    });
    this.stopOperations.set(id, pending);
    return pending;
  }

  private async stopOnce(id: string): Promise<BackgroundTaskSnapshot> {
    const task = this.task(id);
    if (isTerminal(task.snapshot.status)) {
      return cloneSnapshot(task.snapshot);
    }
    try {
      if (task.claim === null) {
        throw new ClaimStaleError();
      }
      await this.claimStore.assertLive(task.claim);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.appendEvidence(task, {
        rule: "background.stale_lease",
        decision: "deny",
        outcome: "denied",
        message,
      });
      throw new BackgroundTaskError(
        "background.stale_lease",
        `background task ${id} no longer owns a live lease`,
        id,
        task.snapshot.evidence_ref,
      );
    }
    if (task.snapshot.status === "queued") {
      task.stopRequested = true;
      task.snapshot.status = "stopped";
      task.snapshot.ended_at = this.now().toISOString();
      await this.appendEvidence(task, {
        rule: "background.stop",
        decision: "allow",
        outcome: "cancelled",
        message: "queued task stopped before spawn",
      });
      this.stopLeaseHeartbeat(task);
      await this.releaseClaim(task);
      await this.persist(task);
      task.resolveDone();
      await this.pump();
      return cloneSnapshot(task.snapshot);
    }
    task.stopRequested = true;
    task.snapshot.status = "stopping";
    await this.persist(task);
    await this.appendEvidence(task, {
      rule: "background.stop",
      decision: "allow",
      outcome: "cancelled",
      message: "stop requested",
    });
    const pid = task.snapshot.pid;
    if (pid === null) {
      throw new BackgroundTaskError(
        "background.stop_failed",
        `background task ${id} has no pid`,
        id,
        task.snapshot.evidence_ref,
      );
    }
    this.signalGroup(pid, "SIGTERM");
    if (!(await this.waitForDone(task, this.stopTimeoutMs))) {
      this.signalGroup(pid, "SIGKILL");
      if (!(await this.waitForDone(task, this.stopTimeoutMs))) {
        await this.failStop(task, "process group did not exit after SIGKILL");
      }
    }
    if (this.groupExists(pid)) {
      this.signalGroup(pid, "SIGKILL");
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (this.groupExists(pid)) {
        await this.failStop(task, "process group is still alive after SIGKILL");
      }
    }
    return cloneSnapshot(task.snapshot);
  }

  private task(id: string): ManagedTask {
    const task = this.tasks.get(id);
    if (task === undefined) {
      throw new BackgroundTaskNotFoundError(id);
    }
    return task;
  }

  private async rejectStart(
    spec: BackgroundTaskSpec,
    message: string,
  ): Promise<{ snapshot: BackgroundTaskSnapshot }> {
    const id = spec.id ?? createUlid(this.now());
    if (!taskIdIsSafe(id)) {
      throw new BackgroundTaskError(
        "background.invalid_id",
        "background task id must be path-safe",
      );
    }
    const taskDir = path.join(this.paths.projectDir, "background", id);
    const artifactDir = path.join(this.paths.artifactsDir, "background", id);
    await ensurePrivateDir(taskDir);
    await ensurePrivateDir(artifactDir);
    const evidencePath = path.join(taskDir, "evidence.jsonl");
    const ledger = await EvidenceLedger.open(evidencePath);
    const snapshot: BackgroundTaskSnapshot = {
      version: BACKGROUND_TASK_VERSION,
      id,
      session_id: this.sessionId,
      title: spec.title,
      command: spec.command,
      argv: [...(spec.args ?? [])],
      cwd: path.resolve(spec.cwd ?? this.paths.cwd),
      status: "rejected",
      pid: null,
      created_at: this.now().toISOString(),
      started_at: null,
      ended_at: this.now().toISOString(),
      exit_code: null,
      signal: null,
      stdout_ref: path.posix.join("background", id, "stdout.log"),
      stderr_ref: path.posix.join("background", id, "stderr.log"),
      evidence_ref: path.posix.join("background", id, "evidence.jsonl"),
      steering: [],
      steering_history: [],
      claim: null,
      error: message,
    };
    const task: ManagedTask = {
      snapshot,
      ledger,
      recordPath: path.join(taskDir, "task.json"),
      evidencePath,
      stdoutPath: path.join(artifactDir, "stdout.log"),
      stderrPath: path.join(artifactDir, "stderr.log"),
      child: null,
      stdoutSink: null,
      stderrSink: null,
      claim: null,
      env: { ...process.env, ...spec.env },
      leaseTimer: null,
      persistTail: Promise.resolve(),
      done: Promise.resolve(),
      resolveDone: () => undefined,
      finalized: true,
      stopRequested: false,
      stopFailed: false,
      logOverflow: false,
    };
    await this.appendEvidence(task, {
      rule: "background.queue_full",
      decision: "deny",
      outcome: "denied",
      message,
    });
    await this.persist(task);
    return { snapshot };
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      return;
    }
    this.pumping = true;
    try {
      while (true) {
        const running = [...this.tasks.values()].filter(
          (task) =>
            task.snapshot.status === "running" ||
            task.snapshot.status === "stopping",
        ).length;
        if (running >= this.maxConcurrent) {
          return;
        }
        const next = [...this.tasks.values()].find(
          (task) => task.snapshot.status === "queued",
        );
        if (next === undefined) {
          return;
        }
        await this.spawnTask(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async spawnTask(task: ManagedTask): Promise<void> {
    try {
      if (task.claim === null) {
        throw new ClaimStaleError();
      }
      await this.claimStore.assertLive(task.claim);
    } catch (error) {
      await this.failSpawn(
        task,
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    try {
      task.stdoutSink = await BoundedLog.create(
        task.stdoutPath,
        this.maxLogBytes,
        () => this.onLogOverflow(task),
        (error) => this.onLogFailure(task, error),
      );
      task.stderrSink = await BoundedLog.create(
        task.stderrPath,
        this.maxLogBytes,
        () => this.onLogOverflow(task),
        (error) => this.onLogFailure(task, error),
      );
    } catch (error) {
      await Promise.all([
        task.stdoutSink?.close() ?? Promise.resolve(),
        task.stderrSink?.close() ?? Promise.resolve(),
      ]);
      await this.failSpawn(
        task,
        `background log artifact is not writable: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    task.snapshot.status = "running";
    task.snapshot.started_at = this.now().toISOString();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(task.snapshot.command, task.snapshot.argv, {
        cwd: task.snapshot.cwd,
        env: sanitizeChildProcessEnv(task.env),
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      await this.finalize(task, null, null, error);
      return;
    }
    task.child = child;
    task.snapshot.pid = child.pid ?? null;
    this.startLeaseHeartbeat(task);
    child.stdout.on("data", (chunk: Buffer) => {
      task.stdoutSink?.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      task.stderrSink?.write(chunk);
    });
    child.stdin.on("error", (error) => {
      task.snapshot.error = `background stdin failed: ${error.message}`;
    });
    child.once("error", (error) => {
      void this.finalize(task, null, null, error);
    });
    child.once("close", (code, signal) => {
      void this.finalize(task, code, signal, null);
    });
    while (task.snapshot.steering.length > 0) {
      const message = task.snapshot.steering[0]!;
      try {
        await this.deliverSteering(task, message);
      } catch {
        return;
      }
      task.snapshot.steering.shift();
      task.snapshot.steering_history.push(message);
    }
    await this.persist(task);
  }

  private async deliverSteering(
    task: ManagedTask,
    message: string,
  ): Promise<void> {
    const child = task.child;
    if (child === null || child.stdin.destroyed) {
      await this.failSteering(task, "background process stdin is closed");
    }
    const error = await new Promise<Error | null>((resolve) => {
      try {
        child!.stdin.write(`${message}\n`, (writeError) => {
          resolve(writeError ?? null);
        });
      } catch (writeError) {
        resolve(
          writeError instanceof Error
            ? writeError
            : new Error(String(writeError)),
        );
      }
    });
    if (error !== null) {
      await this.failSteering(task, error.message);
    }
  }

  private async failSteering(
    task: ManagedTask,
    message: string,
  ): Promise<never> {
    const failure = `steering delivery failed: ${message}`;
    task.snapshot.error = failure;
    await this.appendEvidence(task, {
      rule: "background.steer_failed",
      decision: "deny",
      outcome: "failed",
      message: failure,
    });
    const pid = task.snapshot.pid;
    if (pid !== null) {
      this.signalGroup(pid, "SIGKILL");
    }
    await this.persist(task);
    throw new BackgroundTaskError(
      "background.steer_failed",
      failure,
      task.snapshot.id,
      task.snapshot.evidence_ref,
    );
  }

  private async failSpawn(task: ManagedTask, message: string): Promise<void> {
    this.stopLeaseHeartbeat(task);
    task.snapshot.status = "failed";
    task.snapshot.error = `background spawn refused: ${message}`;
    task.snapshot.ended_at = this.now().toISOString();
    await this.appendEvidence(task, {
      rule: "background.spawn_refused",
      decision: "deny",
      outcome: "failed",
      message: task.snapshot.error,
    });
    await this.releaseClaim(task);
    await this.persist(task);
    task.resolveDone();
  }

  private onLogOverflow(task: ManagedTask): void {
    if (task.logOverflow) {
      return;
    }
    task.logOverflow = true;
    task.snapshot.error = `background log exceeded ${this.maxLogBytes} bytes`;
    const pid = task.snapshot.pid;
    if (pid !== null) {
      this.signalGroup(pid, "SIGKILL");
    }
  }

  private onLogFailure(task: ManagedTask, error: Error): void {
    if (task.logOverflow) {
      return;
    }
    task.logOverflow = true;
    task.snapshot.error = `background log write failed: ${error.message}`;
    const pid = task.snapshot.pid;
    if (pid !== null) {
      this.signalGroup(pid, "SIGKILL");
    }
  }

  private startLeaseHeartbeat(task: ManagedTask): void {
    startTaskLeaseHeartbeat(task, this.claimStore);
  }

  private stopLeaseHeartbeat(task: ManagedTask): void {
    stopTaskLeaseHeartbeat(task);
  }

  private async finalize(
    task: ManagedTask,
    code: number | null,
    signal: NodeJS.Signals | null,
    failure: unknown,
  ): Promise<void> {
    if (task.finalized) {
      return;
    }
    task.finalized = true;
    this.stopLeaseHeartbeat(task);
    await Promise.all([
      task.stdoutSink?.close() ?? Promise.resolve(),
      task.stderrSink?.close() ?? Promise.resolve(),
    ]);
    task.snapshot.exit_code = code;
    task.snapshot.signal = signal;
    task.snapshot.ended_at = this.now().toISOString();
    const failureMessage =
      failure === undefined || failure === null
        ? null
        : failure instanceof Error
          ? failure.message
          : String(failure);
    if (failureMessage !== null) {
      task.snapshot.error = failureMessage;
    }
    task.snapshot.status = task.stopRequested
      ? task.stopFailed
        ? "failed"
        : "stopped"
      : task.logOverflow || code !== 0 || failureMessage !== null
        ? "failed"
        : "completed";
    if (task.snapshot.status === "failed" && task.snapshot.error === null) {
      task.snapshot.error =
        code === null
          ? `background process ended with signal ${signal ?? "unknown"}`
          : `background process exited with code ${code}`;
    }
    const [stdout, stderr] = await Promise.all([
      readBounded(task.stdoutPath, this.maxLogBytes),
      readBounded(task.stderrPath, this.maxLogBytes),
    ]);
    await this.appendEvidence(task, {
      rule: "background.end",
      decision: "allow",
      outcome:
        task.snapshot.status === "completed"
          ? "completed"
          : task.snapshot.status === "stopped"
            ? "cancelled"
            : "failed",
      message: task.snapshot.error ?? "",
      exitCode: code,
      outputSha256: sha256Text(`${stdout.value}\n${stderr.value}`),
    });
    await this.releaseClaim(task);
    await this.persist(task);
    task.resolveDone();
    await this.pump();
  }

  private async failStop(task: ManagedTask, message: string): Promise<never> {
    task.stopFailed = true;
    task.snapshot.status = "failed";
    task.snapshot.error = message;
    task.snapshot.ended_at = this.now().toISOString();
    await this.appendEvidence(task, {
      rule: "background.stop_failed",
      decision: "deny",
      outcome: "failed",
      message,
    });
    await this.persist(task);
    throw new BackgroundTaskError(
      "background.stop_failed",
      message,
      task.snapshot.id,
      task.snapshot.evidence_ref,
    );
  }

  private async waitForDone(
    task: ManagedTask,
    timeoutMs: number,
  ): Promise<boolean> {
    return waitForTaskDone(task, timeoutMs);
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    signalProcessGroup(pid, signal);
  }

  private groupExists(pid: number): boolean {
    return processGroupExists(pid);
  }

  private async releaseClaim(task: ManagedTask): Promise<void> {
    if (task.claim === null) {
      return;
    }
    try {
      await this.claimStore.release(task.claim);
    } catch (error) {
      task.snapshot.error =
        task.snapshot.error ??
        `background lease release failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
    }
    task.claim = null;
  }

  private async persist(task: ManagedTask): Promise<void> {
    return persistTaskSnapshot(task);
  }

  private async appendEvidence(
    task: ManagedTask,
    input: {
      rule: string;
      decision: "allow" | "deny";
      outcome?: "completed" | "failed" | "cancelled" | "denied";
      message: string;
      exitCode?: number | null;
      outputSha256?: string | null;
    },
  ): Promise<EvidenceRecord> {
    return appendBackgroundEvidence(
      task,
      this.paths.deliveryRoot,
      this.now,
      input,
    );
  }
}

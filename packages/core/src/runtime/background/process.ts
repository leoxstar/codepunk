import { promises as fs } from "node:fs";
import type { EvidenceRecord } from "codepunk-protocol";
import { redactOutputPreview } from "../../foundation/artifacts/index.ts";
import { atomicWriteFile } from "../../platform/fs.ts";
import { sha256Text } from "../../platform/hash.ts";
import { ClaimStaleError, type ClaimStore } from "../workers/claims.ts";
import { commandLine, type ManagedTask } from "./store.ts";

export function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

export function processGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function waitForTaskDone(
  task: ManagedTask,
  timeoutMs: number,
): Promise<boolean> {
  return Promise.race([
    task.done.then(() => true),
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
    }),
  ]);
}

export function stopTaskLeaseHeartbeat(task: ManagedTask): void {
  if (task.leaseTimer !== null) {
    clearInterval(task.leaseTimer);
    task.leaseTimer = null;
  }
}

export function startTaskLeaseHeartbeat(
  task: ManagedTask,
  claimStore: ClaimStore,
): void {
  stopTaskLeaseHeartbeat(task);
  const initialClaim = task.claim;
  if (initialClaim === null || task.finalized) {
    return;
  }
  const interval = Math.max(
    10,
    Math.floor(
      (Date.parse(initialClaim.expires_at) -
        Date.parse(initialClaim.renewed_at)) /
        3,
    ),
  );
  let renewing = false;
  task.leaseTimer = setInterval(() => {
    if (task.finalized || task.claim === null) {
      stopTaskLeaseHeartbeat(task);
      return;
    }
    if (renewing) {
      return;
    }
    const activeClaim = task.claim;
    renewing = true;
    void claimStore
      .renew(activeClaim)
      .then((renewed) => {
        if (task.finalized) {
          return;
        }
        task.claim = renewed;
        task.snapshot.claim = renewed;
      })
      .catch((error: unknown) => {
        if (task.finalized) {
          return;
        }
        task.snapshot.error =
          error instanceof ClaimStaleError
            ? "background lease was lost"
            : `background lease renewal failed: ${
                error instanceof Error ? error.message : String(error)
              }`;
        const pid = task.snapshot.pid;
        if (pid !== null) {
          signalProcessGroup(pid, "SIGKILL");
        }
      })
      .finally(() => {
        renewing = false;
      });
  }, interval);
  task.leaseTimer.unref();
}

export async function persistTaskSnapshot(task: ManagedTask): Promise<void> {
  const write = async (): Promise<void> => {
    await atomicWriteFile(
      task.recordPath,
      `${JSON.stringify(task.snapshot, null, 2)}\n`,
    );
  };
  const operation = task.persistTail.then(write, write);
  task.persistTail = operation.then(
    () => undefined,
    () => undefined,
  );
  return operation;
}

export async function appendBackgroundEvidence(
  task: ManagedTask,
  deliveryRoot: string,
  now: () => Date,
  input: {
    rule: string;
    decision: "allow" | "deny";
    outcome?: "completed" | "failed" | "cancelled" | "denied";
    message: string;
    exitCode?: number | null;
    outputSha256?: string | null;
  },
): Promise<EvidenceRecord> {
  const output = redactOutputPreview(input.message);
  return task.ledger.append({
    task_id: task.snapshot.id,
    run_id: `background:${task.snapshot.id}`,
    session_id: task.snapshot.session_id,
    source: "user_bash",
    tool: "background",
    tool_call_id: `background:${task.snapshot.id}`,
    decision: input.decision,
    ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
    rule: input.rule,
    rule_sha256: sha256Text(input.rule),
    policy_layers: [],
    approval: null,
    command: commandLine(task.snapshot.command, task.snapshot.argv),
    command_argv: [task.snapshot.command, ...task.snapshot.argv],
    cwd: task.snapshot.cwd,
    workspace_root: deliveryRoot,
    path_check: { performed: false, target: null },
    sandbox: {
      backend: "none",
      version: null,
      profile_sha256: null,
    },
    effects: { fs: "unknown", shell: true, network: false },
    coverage: "uncovered",
    coverage_basis: ["background task lifecycle"],
    exit_code: input.exitCode ?? task.snapshot.exit_code,
    duration_ms:
      task.snapshot.started_at === null
        ? 0
        : Math.max(0, now().getTime() - Date.parse(task.snapshot.started_at)),
    before_sha256: null,
    after_sha256: null,
    diff_sha256: null,
    output_ref:
      task.snapshot.status === "queued" ? null : task.snapshot.stdout_ref,
    output_sha256: input.outputSha256 ?? null,
    output_preview: output,
    empty_result: null,
    executor: null,
    vcs: { commit: null, tree: null, base_commit: null },
    memory: {
      ids: [],
      action: "none",
      query_sha256: null,
      cap: 0,
      truncated: false,
    },
    created_at: now().toISOString(),
  });
}

export async function readBounded(
  filePath: string,
  maxBytes: number,
): Promise<{ value: string; truncated: boolean }> {
  try {
    const stat = await fs.stat(filePath);
    const handle = await fs.open(filePath, "r");
    try {
      const length = Math.min(stat.size, maxBytes);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, 0);
      return {
        value: buffer.toString("utf8"),
        truncated: stat.size > maxBytes,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { value: "", truncated: false };
    }
    throw error;
  }
}

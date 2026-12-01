import { promises as fs } from "node:fs";
import path from "node:path";
import {
  NotificationSchema,
  validateSchema,
  type Notification,
} from "codepunk-protocol";
import {
  CLAIM_LOCK_STALE_MS,
  CLAIM_LOCK_TIMEOUT_MS,
  withClaimFileLock,
} from "../../platform/file-lock.ts";
import { appendFileSynced, atomicWriteFile } from "../../platform/fs.ts";
import { createUlid } from "../../platform/hash.ts";
import type { ProjectPaths } from "../../platform/paths.ts";

export interface NotificationAdapter {
  id: string;
  send(notification: Notification): Promise<void>;
}

export class NotificationBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "NotificationBridgeError";
    this.code = code;
  }
}

export interface NotificationInput {
  kind: Notification["kind"];
  title: string;
  body: string;
  task_id?: string | null;
}

export class MessageBridge {
  private readonly queuePath: string;
  private readonly adapter: NotificationAdapter | null;
  private readonly maxQueue: number;
  private readonly now: () => Date;

  constructor(options: {
    paths: Pick<ProjectPaths, "projectDir">;
    adapter?: NotificationAdapter | null;
    maxQueue?: number;
    now?: () => Date;
  }) {
    this.queuePath = path.join(options.paths.projectDir, "notifications.jsonl");
    this.adapter = options.adapter ?? null;
    this.maxQueue = Math.max(1, options.maxQueue ?? 1_000);
    this.now = options.now ?? (() => new Date());
  }

  private async readQueue(): Promise<Notification[]> {
    let content: string;
    try {
      content = await fs.readFile(this.queuePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw error;
    }
    const lines = content.split("\n");
    const output: Notification[] = [];
    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new NotificationBridgeError(
          "bridge.corrupt_queue",
          "notification queue is corrupt",
        );
      }
      const validation = validateSchema(NotificationSchema, parsed);
      if (!validation.ok) {
        throw new NotificationBridgeError(
          "bridge.corrupt_queue",
          "notification queue contains an invalid entry",
        );
      }
      output.push(parsed as Notification);
    }
    return output;
  }

  private async writeQueue(
    notifications: readonly Notification[],
  ): Promise<void> {
    const content = notifications
      .map((item) => JSON.stringify(item))
      .join("\n");
    await atomicWriteFile(
      this.queuePath,
      content.length > 0 ? `${content}\n` : "",
    );
  }

  private async withQueueLock<T>(operation: () => Promise<T>): Promise<T> {
    return withClaimFileLock(
      {
        lockDir: `${this.queuePath}.lock.d`,
        timeoutMs: CLAIM_LOCK_TIMEOUT_MS,
        staleMs: CLAIM_LOCK_STALE_MS,
        busyError: () =>
          new NotificationBridgeError(
            "bridge.queue_locked",
            "notification queue is locked by another process",
          ),
      },
      operation,
    );
  }

  async notify(input: NotificationInput): Promise<"sent" | "queued"> {
    const raw: Record<string, unknown> = { ...input };
    if (raw["kind"] === "approval" || "approval" in raw) {
      throw new NotificationBridgeError(
        "bridge.approval_forbidden",
        "MessageBridge is notification-only; approvals require a local human surface",
      );
    }
    const notification: Notification = {
      version: 1,
      id: createUlid(this.now()),
      kind: input.kind,
      title: input.title,
      body: input.body,
      task_id: input.task_id ?? null,
      created_at: this.now().toISOString(),
    };
    if (!validateSchema(NotificationSchema, notification).ok) {
      throw new NotificationBridgeError(
        "bridge.invalid_notification",
        "notification is invalid",
      );
    }
    if (this.adapter !== null) {
      try {
        await this.adapter.send(notification);
        return "sent";
      } catch {
        // Fall through to the durable local queue.
      }
    }
    await this.withQueueLock(async () => {
      const queue = await this.readQueue();
      if (queue.length >= this.maxQueue) {
        throw new NotificationBridgeError(
          "bridge.queue_full",
          "notification queue is full",
        );
      }
      await appendFileSynced(
        this.queuePath,
        `${JSON.stringify(notification)}\n`,
      );
    });
    return "queued";
  }

  async flush(): Promise<{ sent: number; remaining: number }> {
    if (this.adapter === null) {
      return { sent: 0, remaining: (await this.readQueue()).length };
    }
    const snapshot = await this.withQueueLock(() => this.readQueue());
    const sentIds = new Set<string>();
    for (const notification of snapshot) {
      try {
        await this.adapter.send(notification);
        sentIds.add(notification.id);
      } catch {
        break;
      }
    }
    const remainingCount = await this.withQueueLock(async () => {
      const latest = await this.readQueue();
      const remaining = latest.filter((item) => !sentIds.has(item.id));
      if (sentIds.size > 0 || remaining.length !== latest.length) {
        await this.writeQueue(remaining);
      }
      return remaining.length;
    });
    return { sent: sentIds.size, remaining: remainingCount };
  }

  async queueSize(): Promise<number> {
    return (await this.readQueue()).length;
  }
}

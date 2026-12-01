import { hostname } from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import {
  SESSION_EVENT_SCHEMA_VERSION,
  SessionEventSchema,
  SessionHeaderSchema,
  SessionMetaSchema,
  validateSchema,
  type SessionEvent,
  type SessionHeader,
  type SessionMeta,
} from "codepunk-protocol";
import {
  FormatVersionError,
  checkStoreVersion,
} from "../../foundation/compat/index.ts";
import { ensurePrivateFile, readJsonFile } from "../../platform/fs.ts";
import { normalizeAbsolute } from "../../platform/path.ts";

export const LOCK_HEARTBEAT_MS = 5_000;
export const LOCK_LEASE_MS = 30_000;

export class SessionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionError";
  }
}

export class SessionLockedError extends SessionError {
  constructor(message = "session has a live writer") {
    super(message);
    this.name = "SessionLockedError";
  }
}

export class SessionCorruptError extends SessionError {
  constructor(message: string) {
    super(message);
    this.name = "SessionCorruptError";
  }
}

export class SessionUnsupportedEventError extends SessionCorruptError {
  readonly code = "session.unsupported_event";
  readonly kind: string;

  constructor(kind: string) {
    super(
      `session.unsupported_event: event kind "${kind}" is newer than this build; upgrade codepunk before reading this session`,
    );
    this.name = "SessionUnsupportedEventError";
    this.kind = kind;
  }
}

export class SessionNotFoundError extends SessionError {
  constructor(message: string) {
    super(message);
    this.name = "SessionNotFoundError";
  }
}

export interface SessionLockRecord {
  pid: number;
  host: string;
  started_at: string;
  heartbeat_at: string;
  nonce: string;
}

export interface SessionPaths {
  projectDir: string;
  sessionDir: string;
  logPath: string;
  metaPath: string;
  statePath: string;
  lockPath: string;
  recoveryPath: string;
}

export interface SessionSnapshot {
  header: SessionHeader;
  events: SessionEvent[];
  metadata: SessionMeta;
}

export function pathsFor(
  rootDir: string,
  projectId: string,
  sessionId: string,
): SessionPaths {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) {
    throw new SessionError("session id is not safe for a session path");
  }
  const projectDir = path.join(rootDir, "projects", projectId);
  const sessionDir = path.join(projectDir, "sessions", sessionId);
  return {
    projectDir,
    sessionDir,
    logPath: path.join(sessionDir, "session.jsonl"),
    metaPath: path.join(sessionDir, "session-meta.json"),
    statePath: path.join(sessionDir, "agent-state.json"),
    lockPath: path.join(sessionDir, "session.lock"),
    recoveryPath: path.join(sessionDir, "session.lock.recovery"),
  };
}

export function timestamp(now: () => Date): string {
  return now().toISOString();
}

function knownSessionEventKinds(): Set<string> {
  const kinds = new Set<string>();
  const anyOf = (
    SessionEventSchema as unknown as {
      anyOf?: Array<{
        properties?: { kind?: { const?: unknown } };
      }>;
    }
  ).anyOf;
  for (const schema of anyOf ?? []) {
    const kind = schema.properties?.kind?.const;
    if (typeof kind === "string") {
      kinds.add(kind);
    }
  }
  return kinds;
}

const SESSION_EVENT_KINDS = knownSessionEventKinds();

function unsupportedEventKind(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record["type"] !== "codepunk/event") {
    return null;
  }
  const kind = record["kind"];
  return typeof kind === "string" && !SESSION_EVENT_KINDS.has(kind)
    ? kind
    : null;
}

export function contiguityIssue(
  events: readonly SessionEvent[],
): { actual: number; expected: number } | null {
  for (let index = 0; index < events.length; index += 1) {
    const expected = index + 1;
    if (events[index]!.seq !== expected) {
      return { actual: events[index]!.seq, expected };
    }
  }
  return null;
}

function parseSessionLog(content: string): {
  header: SessionHeader;
  events: SessionEvent[];
} {
  const lines = content.split("\n");
  if (content.length > 0 && !content.endsWith("\n")) {
    throw new SessionCorruptError("session log has a truncated final line");
  }
  const nonEmpty = lines.filter((line) => line.length > 0);
  if (nonEmpty.length === 0) {
    throw new SessionCorruptError("session log is empty");
  }
  let header: SessionHeader;
  try {
    const parsed: unknown = JSON.parse(nonEmpty[0]!);
    // Spec 0016 C3: name the version field and both numbers instead of the
    // schema's generic rejection when the header version is unacceptable.
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      try {
        checkStoreVersion(
          "session header",
          (parsed as Record<string, unknown>)["version"],
          SESSION_EVENT_SCHEMA_VERSION,
        );
      } catch (error) {
        if (error instanceof FormatVersionError) {
          throw new SessionCorruptError(error.message);
        }
        throw error;
      }
    }
    const validation = validateSchema(SessionHeaderSchema, parsed);
    if (!validation.ok) {
      throw new SessionCorruptError("session header is invalid");
    }
    header = parsed as SessionHeader;
  } catch (error) {
    if (error instanceof SessionCorruptError) {
      throw error;
    }
    throw new SessionCorruptError("session header cannot be parsed");
  }
  const events: SessionEvent[] = [];
  for (let index = 1; index < nonEmpty.length; index += 1) {
    try {
      const parsed: unknown = JSON.parse(nonEmpty[index]!);
      // Spec 0016 C3: name the version field and both numbers instead of
      // the schema's generic rejection when the event version is
      // unacceptable.
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        try {
          checkStoreVersion(
            `session event ${index}`,
            (parsed as Record<string, unknown>)["version"],
            SESSION_EVENT_SCHEMA_VERSION,
          );
        } catch (error) {
          if (error instanceof FormatVersionError) {
            throw new SessionCorruptError(error.message);
          }
          throw error;
        }
      }
      const validation = validateSchema(SessionEventSchema, parsed);
      if (!validation.ok) {
        const unknownKind = unsupportedEventKind(parsed);
        if (unknownKind !== null) {
          throw new SessionUnsupportedEventError(unknownKind);
        }
        throw new SessionCorruptError(
          `session event ${index} is invalid: ${validation.issues
            .map((issue) => issue.message)
            .join("; ")}`,
        );
      }
      events.push(parsed as SessionEvent);
    } catch (error) {
      if (error instanceof SessionCorruptError) {
        throw error;
      }
      throw new SessionCorruptError(`session event ${index} cannot be parsed`);
    }
  }
  return { header, events };
}

export async function readSessionLog(
  logPath: string,
): Promise<{ header: SessionHeader; events: SessionEvent[] }> {
  let content: string;
  try {
    content = await fs.readFile(logPath, "utf8");
  } catch (error) {
    throw new SessionCorruptError(
      `session log cannot be read: ${(error as Error).message}`,
    );
  }
  return parseSessionLog(content);
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readLock(
  lockPath: string,
): Promise<SessionLockRecord | null> {
  const lock = await readJsonFile<SessionLockRecord>(lockPath);
  if (lock === null) {
    return null;
  }
  if (
    typeof lock.pid !== "number" ||
    typeof lock.host !== "string" ||
    typeof lock.started_at !== "string" ||
    typeof lock.heartbeat_at !== "string" ||
    typeof lock.nonce !== "string"
  ) {
    throw new SessionCorruptError("session lock is malformed");
  }
  return lock;
}

export async function readSessionSnapshot(options: {
  rootDir: string;
  projectId: string;
  sessionId: string;
}): Promise<SessionSnapshot> {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(options.sessionId)) {
    throw new SessionError("session id is not safe for a snapshot path");
  }
  const rootDir = normalizeAbsolute(options.rootDir);
  const paths = pathsFor(rootDir, options.projectId, options.sessionId);
  let logStat;
  try {
    logStat = await fs.lstat(paths.logPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SessionNotFoundError(
        `session ${options.sessionId} was not found`,
      );
    }
    throw error;
  }
  if (logStat.isSymbolicLink() || !logStat.isFile()) {
    throw new SessionCorruptError("session log is not a regular file");
  }
  const loaded = await readSessionLog(paths.logPath);
  if (loaded.header.id !== options.sessionId) {
    throw new SessionCorruptError(
      "session header id does not match the session directory",
    );
  }
  if (loaded.header.project_id !== options.projectId) {
    throw new SessionCorruptError(
      "session header project_id does not match the project directory",
    );
  }
  let metaStat;
  try {
    metaStat = await fs.lstat(paths.metaPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      metaStat = null;
    } else {
      throw error;
    }
  }
  if (metaStat !== null && (metaStat.isSymbolicLink() || !metaStat.isFile())) {
    throw new SessionCorruptError("session meta is not a regular file");
  }
  const metaValue =
    metaStat === null ? null : await readJsonFile<unknown>(paths.metaPath);
  let metadata: SessionMeta;
  if (metaValue === null) {
    metadata = {
      version: 1,
      updated_at: loaded.header.created_at,
      title: null,
      pinned: false,
      decision_ref: null,
      log_seq: loaded.events.at(-1)?.seq ?? 0,
      state_covers_seq: 0,
    };
  } else {
    const validation = validateSchema(SessionMetaSchema, metaValue);
    if (!validation.ok) {
      throw new SessionCorruptError("session meta is invalid");
    }
    metadata = metaValue as SessionMeta;
  }
  return {
    header: loaded.header,
    events: loaded.events,
    metadata,
  };
}

export interface LockRecoveryRecord {
  pid: number;
  host: string;
  created_at: string;
  nonce: string;
}

export function isLockRecoveryRecord(
  value: unknown,
): value is LockRecoveryRecord {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["pid"] === "number" &&
    typeof record["host"] === "string" &&
    typeof record["created_at"] === "string" &&
    typeof record["nonce"] === "string"
  );
}

export function staleRecoveryReason(
  record: LockRecoveryRecord,
  now: Date,
  leaseMs: number,
  host = hostname(),
): string | null {
  if (record.host !== host) {
    return "recovery owner is on another host";
  }
  const created = Date.parse(record.created_at);
  if (!Number.isFinite(created)) {
    return "recovery timestamp is invalid";
  }
  if (now.getTime() - created <= leaseMs) {
    return "recovery lease is still active";
  }
  if (processIsAlive(record.pid)) {
    return "recovery owner process is still alive";
  }
  return null;
}

export async function createExclusive(
  filePath: string,
  content: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
  let committed = false;
  try {
    await ensurePrivateFile(filePath);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    committed = true;
    return true;
  } finally {
    await handle.close();
    if (!committed) {
      await fs.unlink(filePath).catch(() => undefined);
    }
  }
}

export async function removeIfNonce(
  filePath: string,
  nonce: string,
): Promise<void> {
  const current = await readJsonFile<unknown>(filePath);
  if (
    current !== null &&
    typeof current === "object" &&
    (current as Record<string, unknown>)["nonce"] === nonce
  ) {
    try {
      await fs.unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
}

export function staleLockReason(
  lock: SessionLockRecord,
  now: Date,
  leaseMs = LOCK_LEASE_MS,
  host = hostname(),
): string | null {
  if (lock.host !== host) {
    return "session lock owner is on another host";
  }
  const heartbeat = Date.parse(lock.heartbeat_at);
  if (!Number.isFinite(heartbeat)) {
    return "session lock heartbeat is invalid";
  }
  if (now.getTime() - heartbeat <= leaseMs) {
    return "session lock lease is still active";
  }
  if (processIsAlive(lock.pid)) {
    return "session lock owner process is still alive";
  }
  return null;
}

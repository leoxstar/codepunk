import { promises as fs } from "node:fs";
import path from "node:path";
import type { SessionHeader, SessionMeta } from "codepunk-protocol";
import { archivedSessionIds } from "./operations.ts";

export interface SessionIndexEntry {
  sessionId: string;
  path: string;
  header: SessionHeader;
  lastSeq: number;
}

export interface SessionListEntry {
  id: string;
  parent_session_id: string | null;
  fork_entry_id: string | null;
  created_at: string;
  updated_at: string;
  title: string | null;
  pinned: boolean;
  archived: boolean;
  last_seq: number;
  cwd: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseSessionIndexHeader(raw: unknown): SessionHeader | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    record["type"] !== "codepunk/session" ||
    record["version"] !== 1 ||
    !isNonEmptyString(record["id"]) ||
    !isNonEmptyString(record["project_id"]) ||
    !isNonEmptyString(record["cwd"]) ||
    !isNonEmptyString(record["created_at"]) ||
    typeof record["pi_version"] !== "string" ||
    (record["model"] !== null && typeof record["model"] !== "string")
  ) {
    return null;
  }
  return record as unknown as SessionHeader;
}

async function readSessionIndexEntry(
  logPath: string,
): Promise<SessionIndexEntry | null> {
  const stat = await fs.lstat(logPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return null;
  }
  const content = await fs.readFile(logPath, "utf8");
  if (content.length === 0 || !content.endsWith("\n")) {
    return null;
  }
  const lines = content.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) {
    return null;
  }
  const header = parseSessionIndexHeader(JSON.parse(lines[0]!));
  if (header === null) {
    return null;
  }
  let lastSeq = 0;
  for (let index = 1; index < lines.length; index += 1) {
    const parsed: unknown = JSON.parse(lines[index]!);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const event = parsed as Record<string, unknown>;
    if (
      event["type"] !== "codepunk/event" ||
      event["version"] !== 1 ||
      event["seq"] !== index ||
      !isNonEmptyString(event["kind"]) ||
      !isNonEmptyString(event["at"])
    ) {
      return null;
    }
    lastSeq = index;
  }
  return {
    sessionId: header.id,
    path: path.dirname(logPath),
    header,
    lastSeq,
  };
}

export async function listSessionIndex(
  rootDir: string,
  projectId?: string,
): Promise<SessionIndexEntry[]> {
  const projectsDir = path.join(rootDir, "projects");
  const entries: SessionIndexEntry[] = [];
  let projects: string[];
  try {
    projects = await fs.readdir(projectsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return entries;
    }
    throw error;
  }
  for (const project of projects) {
    if (projectId !== undefined && project !== projectId) {
      continue;
    }
    const sessionsDir = path.join(projectsDir, project, "sessions");
    let sessions: string[];
    try {
      sessions = await fs.readdir(sessionsDir);
    } catch {
      continue;
    }
    for (const session of sessions) {
      const logPath = path.join(sessionsDir, session, "session.jsonl");
      try {
        const entry = await readSessionIndexEntry(logPath);
        if (entry !== null) {
          entries.push(entry);
        }
      } catch {
        // A corrupt or partially created session is not indexed as resumable.
      }
    }
  }
  return entries;
}

export async function listProjectSessions(
  rootDir: string,
  projectId: string,
  options: { includeArchived?: boolean } = {},
): Promise<SessionListEntry[]> {
  const entries = await listSessionIndex(rootDir, projectId);
  const archived = await archivedSessionIds(rootDir);
  const output: SessionListEntry[] = [];
  for (const entry of entries) {
    if (archived.has(entry.sessionId) && options.includeArchived !== true) {
      continue;
    }
    const metaPath = path.join(entry.path, "session-meta.json");
    let meta: SessionMeta | null = null;
    try {
      meta = JSON.parse(await fs.readFile(metaPath, "utf8")) as SessionMeta;
    } catch {
      meta = null;
    }
    output.push({
      id: entry.sessionId,
      parent_session_id: entry.header.parent_session_id ?? null,
      fork_entry_id: entry.header.fork_entry_id ?? null,
      created_at: entry.header.created_at,
      updated_at: meta?.updated_at ?? entry.header.created_at,
      title: meta?.title ?? null,
      pinned: meta?.pinned ?? false,
      archived: archived.has(entry.sessionId),
      last_seq: entry.lastSeq,
      cwd: entry.header.cwd,
    });
  }
  return output.sort(
    (left, right) =>
      Number(right.pinned) - Number(left.pinned) ||
      Date.parse(right.updated_at) - Date.parse(left.updated_at),
  );
}

export function formatSessionList(
  entries: readonly SessionListEntry[],
): string {
  if (entries.length === 0) {
    return "No sessions.";
  }
  return entries
    .map(
      (entry) =>
        `${entry.pinned ? "*" : " "} ${entry.id}  ${entry.updated_at}  ${entry.last_seq} events  ${entry.archived ? "[archived] " : ""}${entry.title ?? "(untitled)"}${
          entry.parent_session_id === null
            ? ""
            : `  from ${entry.parent_session_id}`
        }`,
    )
    .join("\n");
}

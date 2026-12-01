import { createHash } from "node:crypto";
import { createWriteStream, promises as fs, type WriteStream } from "node:fs";
import path from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  autonomyRuleHash,
  executableDigest,
  isShellLauncher,
  resolveExecutable,
  verifyScopedRule,
  type ScopedRule,
} from "../../security/autonomy/index.ts";
import {
  evidenceRecordHash,
  readEvidenceFile,
} from "../../foundation/evidence/index.ts";
import { ensurePrivateDir } from "../../platform/fs.ts";
import { createUlid } from "../../platform/hash.ts";
import type { projectPaths } from "../../platform/paths.ts";
import { resolveRealPath } from "../../platform/path.ts";
import { extractContentText } from "../../shared/text.ts";
import type { WorkspaceTrustGrants } from "../../foundation/trust/index.ts";
import type {
  SubagentParentPolicy,
  SubagentPermissionCeiling,
  SubagentToolMask,
} from "./subagent.ts";

export const CHILD_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/u;
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export class ChildHostError extends Error {
  readonly code: string;
  readonly worktree: string | null;
  readonly transcript: string | null;

  constructor(
    code: string,
    message: string,
    worktree: string | null = null,
    transcript: string | null = null,
  ) {
    super(message);
    this.name = "ChildHostError";
    this.code = code;
    this.worktree = worktree;
    this.transcript = transcript;
  }
}

export interface ReadOnlySubagentOptions {
  hostArgv: readonly string[];
  cwd: string;
  /**
   * Permission and tool ceiling of the parent session. The child may narrow
   * this policy but cannot enable a mutating capability the parent forbids or
   * a tool the parent disabled.
   */
  parentPolicy: SubagentParentPolicy;
  /**
   * Extra file roots granted to the parent with `--add-dir`. They are only
   * read roots: the child still runs with `--filesystem workspace` and
   * `--autonomy read-only`.
   */
  additionalDirs?: readonly string[];
  parentSessionId: string;
  childSessionId?: string;
  prompt: string;
  model?: string;
  thinking?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Inherit the parent session's explicit trust decision. Both directions
   * matter: `no-trust` must prevent the child from re-reading a saved
   * decision, while `trust` must cover a one-run prompt. Leave this unset
   * when the parent is using a saved decision so the child resolves the same
   * store itself.
   */
  workspaceTrustOverride?: "trust" | "no-trust" | WorkspaceTrustGrants;
  bare?: boolean;
  noSkills?: boolean;
  budget?: {
    max_tool_calls?: number;
    max_wall_ms?: number;
    max_disk_bytes?: number;
  };
  /**
   * Observe bounded child progress without exposing the child's full event
   * stream. Callback failures are ignored so a UI consumer cannot abort a
   * running child.
   */
  onEvent?: (event: SubagentStreamEvent) => void;
  signal?: AbortSignal;
}

export interface SubagentHostOptions extends ReadOnlySubagentOptions {
  fallbackModels?: readonly string[];
  fallbackAllowCrossProvider?: boolean;
  /**
   * Agent profile declaration. The profile supplies a bounded tool mask, an
   * optional model pool, and system-prompt text. It does not bypass policy.
   */
  profile?: {
    name: string;
    sha256: string;
    tools: SubagentToolMask;
    permission: SubagentPermissionCeiling;
    shellAllow: readonly (readonly string[])[];
    networkAllow: readonly string[];
    networkDeny: readonly string[];
    systemPrompt: string;
    model: string | null;
    fallback: readonly string[];
    thinking: string | null;
  };
  isolation?: "shared" | "worktree";
}

export interface SubagentHostResult {
  parent_session_id: string;
  child_session_id: string;
  depth: number;
  isolation: "worktree" | "shared";
  summary: string;
  evidence_head: string | null;
  model: string | null;
  child_run_id: string | null;
  exit_code: number;
  child_evidence_path: string | null;
  profile: string | null;
  profile_sha256: string | null;
  worktree: string | null;
  base_commit: string | null;
  transcript_path: string | null;
  changed_files: number | null;
}

export type SubagentStreamEvent =
  | { type: "assistant_delta"; text: string }
  | { type: "tool_start"; tool: string }
  | {
      type: "tool_end";
      tool: string;
      is_error: boolean;
      output: string;
    };

/** @deprecated Use SubagentHostResult; the host also supports mutable profiles. */
export type ReadOnlySubagentResult = SubagentHostResult;

interface ChildAssistantMessage {
  role?: unknown;
  content?: unknown;
}

export interface ChildJsonEvent {
  type?: unknown;
  message?: ChildAssistantMessage;
  assistantMessageEvent?: {
    type?: unknown;
    delta?: unknown;
  };
  toolName?: unknown;
  isError?: unknown;
  result?: {
    content?: unknown;
  };
}

export function emitStreamEvent(
  options: ReadOnlySubagentOptions,
  event: SubagentStreamEvent,
): void {
  try {
    options.onEvent?.(event);
  } catch {
    // Progress rendering is observational. A broken UI callback must not
    // change the child's execution or its evidence.
  }
}

export function assistantText(event: ChildJsonEvent): string | null {
  if (event.type !== "message_end" || event.message?.role !== "assistant") {
    return null;
  }
  const content = event.message.content;
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content
    .map((part) =>
      part !== null &&
      typeof part === "object" &&
      "text" in part &&
      typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("");
  return text.length > 0 ? text : null;
}

export function toolResultText(event: ChildJsonEvent): string {
  const text = extractContentText(event.result?.content).trim();
  if (text.length > 0) {
    return text;
  }
  if (event.result === undefined) {
    return "";
  }
  try {
    return JSON.stringify(event.result);
  } catch {
    return "";
  }
}

export async function createChildTranscript(
  paths: ReturnType<typeof projectPaths>,
  childSessionIdValue: string,
): Promise<{ path: string; stream: WriteStream }> {
  const directory = path.join(
    paths.artifactsDir,
    "subagents",
    childSessionIdValue,
  );
  await ensurePrivateDir(directory);
  const transcriptPath = path.join(directory, "transcript.jsonl");
  const stream = createWriteStream(transcriptPath, {
    flags: "wx",
    mode: 0o600,
  });
  await new Promise<void>((resolve, reject) => {
    const onOpen = () => {
      stream.off("error", onError);
      resolve();
    };
    const onError = (error: Error) => {
      stream.off("open", onOpen);
      reject(error);
    };
    stream.once("open", onOpen);
    stream.once("error", onError);
  });
  return { path: transcriptPath, stream };
}

export function childSessionId(value: string | undefined): string {
  if (value === undefined) {
    return createUlid();
  }
  if (!CHILD_SESSION_ID_RE.test(value)) {
    throw new ChildHostError(
      "subagent.child_session_id",
      "child session id must contain only letters, digits, underscores, or hyphens",
    );
  }
  return value;
}

export function enabledTools(
  mask: SubagentToolMask,
  shellAllowed = false,
): string[] {
  const tools: string[] = [];
  if (mask.read) {
    tools.push("read");
  }
  if (mask.search) {
    tools.push("search");
  }
  if (mask.write) {
    tools.push("write");
  }
  if (mask.edit) {
    tools.push("edit");
  }
  if (mask.shell) {
    if (!shellAllowed) {
      throw new ChildHostError(
        "subagent.shell_allowlist_required",
        "subagent profiles cannot enable shell without an exact command allowlist",
      );
    }
    tools.push("exec");
  }
  if (tools.length === 0) {
    throw new ChildHostError(
      "subagent.empty_tools",
      "subagent profile enables no tools",
    );
  }
  return tools;
}

export async function writeChildPolicy(
  directory: string,
  mask: SubagentToolMask,
  shellRules: readonly ScopedRule[] = [],
): Promise<string> {
  const filePath = path.join(directory, "headless.toml");
  const tools = enabledTools(mask, shellRules.length > 0);
  const lines = [
    "version = 1",
    "[allow]",
    `tools = [${tools.map((tool) => JSON.stringify(tool)).join(", ")}]`,
  ];
  if (mask.write || mask.edit) {
    // A write tool without a write set is denied by the policy. Keep the
    // grant relative so the child can only write in its own checkout.
    lines.push('write = ["."]');
  }
  for (const rule of shellRules) {
    lines.push(
      "",
      "[[allow.commands]]",
      `argv = [${rule.argv.map((token) => JSON.stringify(token)).join(", ")}]`,
      `executable_sha256 = ${JSON.stringify(rule.executable_sha256)}`,
      `cwd = ${JSON.stringify(rule.cwd)}`,
    );
  }
  await fs.writeFile(filePath, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}

export async function buildProfileShellRules(
  worktree: string,
  shellAllow: readonly (readonly string[])[],
  environment: NodeJS.ProcessEnv,
): Promise<ScopedRule[]> {
  const cwd = resolveRealPath(worktree);
  const rules: ScopedRule[] = [];
  for (const [index, argv] of shellAllow.entries()) {
    if (argv.length === 0) {
      throw new ChildHostError(
        "subagent.shell_allow",
        `shell allow rule ${index + 1} is empty`,
      );
    }
    if (isShellLauncher(argv)) {
      throw new ChildHostError(
        "subagent.shell_allow",
        `shell allow rule ${index + 1} launches a shell or interpreter`,
      );
    }
    const executable = await resolveExecutable(argv[0]!, cwd, environment);
    if (executable === null) {
      throw new ChildHostError(
        "subagent.shell_executable",
        `shell allow rule ${index + 1} executable cannot be resolved`,
      );
    }
    const unsigned = {
      id: `profile-${index + 1}`,
      argv: [...argv],
      cwd,
      executable_sha256: await executableDigest(executable),
    };
    const rule: ScopedRule = {
      ...unsigned,
      rule_sha256: autonomyRuleHash(unsigned),
    };
    const issue = await verifyScopedRule(rule, environment);
    if (issue !== null) {
      throw new ChildHostError(
        "subagent.shell_executable",
        `shell allow rule ${index + 1}: ${issue}`,
      );
    }
    rules.push(rule);
  }
  return rules;
}

export async function writeScopedRules(
  directory: string,
  rules: readonly ScopedRule[],
): Promise<string> {
  const filePath = path.join(directory, "scoped-rules.toml");
  const lines = ["version = 1", ""];
  for (const rule of rules) {
    lines.push(
      "[[rules]]",
      `id = ${JSON.stringify(rule.id)}`,
      `argv = [${rule.argv.map((token) => JSON.stringify(token)).join(", ")}]`,
      `cwd = ${JSON.stringify(rule.cwd)}`,
      `executable_sha256 = ${JSON.stringify(rule.executable_sha256)}`,
      "",
    );
  }
  await fs.writeFile(filePath, `${lines.join("\n").trimEnd()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}

export function waitForClose(
  child: ChildProcessWithoutNullStreams,
  stderrChunks: Buffer[],
  signal: AbortSignal | undefined,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const onStderr = (chunk: Buffer): void => {
      stderrChunks.push(Buffer.from(chunk));
    };
    const finish = (error: Error | null, code: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      signal?.removeEventListener("abort", abort);
      child.stderr.off("data", onStderr);
      if (error !== null) {
        reject(error);
      } else {
        resolve(code ?? 1);
      }
    };
    const abort = () => {
      if (aborted) {
        return;
      }
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
      killTimer.unref();
    };
    child.stderr.on("data", onStderr);
    child.on("error", (error) => finish(error, null));
    child.on("close", (code) => {
      if (aborted) {
        finish(
          new ChildHostError("subagent.stopped", "subagent child was stopped"),
          null,
        );
        return;
      }
      finish(null, code);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted === true) {
      abort();
    }
  });
}

export async function readChildEvidence(
  paths: ReturnType<typeof projectPaths>,
  childSessionIdValue: string,
  sawToolExecution: boolean,
): Promise<{
  evidenceHead: string | null;
  runId: string | null;
  evidencePath: string | null;
}> {
  const sessionDir = path.join(paths.evidenceDir, childSessionIdValue);
  let files: string[];
  try {
    files = await fs.readdir(sessionDir);
  } catch (error) {
    if (
      !sawToolExecution &&
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { evidenceHead: null, runId: null, evidencePath: null };
    }
    throw new ChildHostError(
      "subagent.evidence_missing",
      `child evidence directory is missing: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const evidenceFiles = files.filter(
    (file) => file.endsWith(".jsonl") && file !== "index.jsonl",
  );
  if (evidenceFiles.length === 0) {
    if (!sawToolExecution) {
      return { evidenceHead: null, runId: null, evidencePath: null };
    }
    throw new ChildHostError(
      "subagent.evidence_missing",
      "child session produced no evidence run",
    );
  }
  const evidencePath = path.join(sessionDir, evidenceFiles.sort().at(-1)!);
  const evidence = await readEvidenceFile(evidencePath);
  if (evidence.records.length === 0) {
    if (!sawToolExecution) {
      return { evidenceHead: null, runId: null, evidencePath: null };
    }
    throw new ChildHostError(
      "subagent.evidence_missing",
      "child evidence run is empty",
    );
  }
  const last = evidence.records.at(-1)!;
  return {
    evidenceHead: evidenceRecordHash(last),
    runId: last.run_id,
    evidencePath,
  };
}

export async function assertChildSessionUnused(
  paths: ReturnType<typeof projectPaths>,
  childSessionIdValue: string,
): Promise<void> {
  const sessionLog = path.join(
    paths.sessionsDir,
    childSessionIdValue,
    "session.jsonl",
  );
  try {
    await fs.access(sessionLog);
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return;
    }
    throw error;
  }
  throw new ChildHostError(
    "subagent.child_session_exists",
    `child session ${childSessionIdValue} already exists`,
  );
}

export function hasMutatingTools(mask: SubagentToolMask): boolean {
  return mask.write || mask.edit || mask.shell;
}

export function childWorktreeId(childSessionIdValue: string): string {
  return `subagent-${createHash("sha256")
    .update(childSessionIdValue)
    .digest("hex")
    .slice(0, 24)}`;
}

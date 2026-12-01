import { randomBytes } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { finished } from "node:stream/promises";
import { createTaskSpec } from "../delivery/spec.ts";
import { gitText, statusOutsideCodepunk } from "../delivery/git.ts";
import {
  createDetachedWorktree,
  discardWorktree,
} from "../delivery/worktree.ts";
import {
  findDeliveryRoot,
  projectPaths,
  resolveCodepunkHome,
} from "../../platform/paths.ts";
import { spawnGuardedHost } from "./sandbox.ts";
import {
  Subagent,
  SubagentError,
  assertSubagentWithinParentPolicy,
  type SubagentPermissionMode,
  type SubagentToolMask,
} from "./subagent.ts";
import {
  ChildHostError,
  PROFILE_NAME_RE,
  assertChildSessionUnused,
  assistantText,
  buildProfileShellRules,
  childSessionId,
  childWorktreeId,
  createChildTranscript,
  emitStreamEvent,
  enabledTools,
  hasMutatingTools,
  readChildEvidence,
  toolResultText,
  waitForClose,
  writeChildPolicy,
  writeScopedRules,
  type ChildJsonEvent,
  type ReadOnlySubagentOptions,
  type ReadOnlySubagentResult,
  type SubagentHostOptions,
  type SubagentHostResult,
  type SubagentStreamEvent,
} from "./child-helpers.ts";

export {
  ChildHostError,
  type ReadOnlySubagentOptions,
  type ReadOnlySubagentResult,
  type SubagentHostOptions,
  type SubagentHostResult,
  type SubagentStreamEvent,
};

const READ_ONLY_MASK: SubagentToolMask = {
  read: true,
  write: false,
  edit: false,
  shell: false,
  search: true,
  memory_search: false,
};

function buildChildHostArgv(input: {
  options: SubagentHostOptions;
  childSessionIdValue: string;
  policyPath: string;
  scopedRulesPath: string | null;
  permissionMode: SubagentPermissionMode;
  toolMask: SubagentToolMask;
  shellAllowCount: number;
  effectiveNetworkAllow: readonly string[];
  effectiveNetworkDeny: readonly string[];
  model: string | undefined;
  thinking: string | undefined;
  fallback: readonly string[] | undefined;
}): string[] {
  const {
    options,
    childSessionIdValue,
    policyPath,
    scopedRulesPath,
    permissionMode,
    toolMask,
    shellAllowCount,
    effectiveNetworkAllow,
    effectiveNetworkDeny,
    model,
    thinking,
    fallback,
  } = input;
  const trustOverride = options.workspaceTrustOverride;
  const trustResourceKinds =
    trustOverride === undefined ||
    trustOverride === "trust" ||
    trustOverride === "no-trust"
      ? null
      : Object.entries(trustOverride)
          .filter(([, granted]) => granted)
          .map(([kind]) => kind);
  return [
    ...options.hostArgv,
    "--guarded-host-launch",
    "--mode",
    "json",
    "--new-session-id",
    childSessionIdValue,
    "--parent-session-id",
    options.parentSessionId,
    "--headless-policy",
    policyPath,
    "--approval",
    permissionMode === "read-only" || permissionMode === "scoped"
      ? "deny"
      : "allow",
    "--sandbox",
    "required",
    "--filesystem",
    "workspace",
    "--autonomy",
    permissionMode === "read-only"
      ? "read-only"
      : permissionMode === "scoped"
        ? "scoped"
        : "ask",
    ...(scopedRulesPath === null ? [] : ["--scoped-rules", scopedRulesPath]),
    "--tools",
    enabledTools(toolMask, shellAllowCount > 0).join(","),
    "--network-allow",
    effectiveNetworkAllow.join(","),
    "--network-deny",
    effectiveNetworkDeny.join(","),
    "--memory",
    "false",
    "--no-mcp",
    "--no-plugins",
    ...(options.additionalDirs ?? []).flatMap((directory) => [
      "--add-dir",
      directory,
    ]),
    ...(options.bare === true ? ["--bare"] : []),
    ...(options.noSkills === true ? ["--no-skills"] : []),
    ...(trustOverride === "trust" ? ["--trust"] : []),
    ...(trustOverride === "no-trust" ? ["--no-trust"] : []),
    ...(trustResourceKinds !== null && trustResourceKinds.length > 0
      ? ["--trust-resources", trustResourceKinds.join(",")]
      : []),
    ...(trustResourceKinds !== null && trustResourceKinds.length === 0
      ? ["--no-trust"]
      : []),
    ...(model !== undefined ? ["--model", model] : []),
    ...(thinking !== undefined ? ["--thinking", thinking] : []),
    ...(fallback !== undefined && fallback.length > 0
      ? ["--model-fallback", fallback.join(",")]
      : []),
    ...(options.fallbackAllowCrossProvider === true ||
    (fallback !== undefined && fallback.length > 0)
      ? ["--fallback-allow-cross-provider"]
      : []),
    ...(options.profile?.systemPrompt !== undefined
      ? ["--append-system-prompt", options.profile.systemPrompt]
      : []),
    "-p",
  ];
}

async function executeGuardedChildProcess(input: {
  options: SubagentHostOptions;
  childSessionIdValue: string;
  permissionMode: SubagentPermissionMode;
  toolMask: SubagentToolMask;
  shellAllow: readonly (readonly string[])[];
  environment: NodeJS.ProcessEnv;
  worktree: string;
  worktreePath: string | null;
  isolation: "worktree" | "shared";
  baseCommit: string;
  paths: ReturnType<typeof projectPaths>;
  effectiveNetworkAllow: readonly string[];
  effectiveNetworkDeny: readonly string[];
  model: string | undefined;
  thinking: string | undefined;
  fallback: readonly string[] | undefined;
  callerSignal: AbortSignal | undefined;
  contextSignal: AbortSignal;
  consumeToolCall: () => void;
  setTranscriptPathForError: (transcriptPath: string) => void;
}) {
  const {
    options,
    childSessionIdValue,
    permissionMode,
    toolMask,
    shellAllow,
    environment,
    worktree,
    worktreePath,
    isolation,
    baseCommit,
    paths,
    effectiveNetworkAllow,
    effectiveNetworkDeny,
    model,
    thinking,
    fallback,
    callerSignal,
    contextSignal,
    consumeToolCall,
    setTranscriptPathForError,
  } = input;
  const temporaryRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "codepunk-subagent-"),
  );
  try {
    const shellRules =
      permissionMode === "scoped"
        ? await buildProfileShellRules(worktree, shellAllow, environment)
        : [];
    const policyPath = await writeChildPolicy(
      temporaryRoot,
      toolMask,
      shellRules,
    );
    const scopedRulesPath =
      permissionMode === "scoped"
        ? await writeScopedRules(temporaryRoot, shellRules)
        : null;
    const token = randomBytes(16).toString("hex");
    const argv = buildChildHostArgv({
      options,
      childSessionIdValue,
      policyPath,
      scopedRulesPath,
      permissionMode,
      toolMask,
      shellAllowCount: shellAllow.length,
      effectiveNetworkAllow,
      effectiveNetworkDeny,
      model,
      thinking,
      fallback,
    });
    const transcript = await createChildTranscript(paths, childSessionIdValue);
    setTranscriptPathForError(transcript.path);
    let transcriptError: Error | null = null;
    transcript.stream.on("error", (error: Error) => {
      transcriptError = error;
    });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnGuardedHost({
        argv,
        cwd: worktree,
        token,
        stdin: options.prompt,
        env: {
          ...environment,
          CODEPUNK_HOME: paths.home,
          CODEPUNK_DEPTH: "1",
          NO_COLOR: "1",
        },
      });
    } catch (error) {
      transcript.stream.destroy();
      throw error;
    }
    child.stdout.pipe(transcript.stream);
    const closeTranscript = async (): Promise<void> => {
      if (!transcript.stream.destroyed && !transcript.stream.writableEnded) {
        child.stdout.unpipe(transcript.stream);
        transcript.stream.end();
      }
      await finished(transcript.stream).catch(() => undefined);
    };
    const childSignal =
      callerSignal === undefined
        ? contextSignal
        : AbortSignal.any([callerSignal, contextSignal]);
    const stderrChunks: Buffer[] = [];
    let summary: string | null = null;
    let sawToolExecution = false;
    let budgetFailure: Error | null = null;
    const lineReader = readline.createInterface({
      input: child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    lineReader.on("error", () => undefined);
    const linesDone = new Promise<void>((resolve) => {
      lineReader.once("close", resolve);
    });
    lineReader.on("line", (line) => {
      if (line.trim().length === 0) {
        return;
      }
      let event: ChildJsonEvent;
      try {
        event = JSON.parse(line) as ChildJsonEvent;
      } catch {
        stderrChunks.push(
          Buffer.from(`child emitted non-JSON output: ${line}\n`),
        );
        return;
      }
      const text = assistantText(event);
      if (text !== null) {
        summary = text;
      }
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent?.type === "text_delta" &&
        typeof event.assistantMessageEvent.delta === "string" &&
        event.assistantMessageEvent.delta.length > 0
      ) {
        emitStreamEvent(options, {
          type: "assistant_delta",
          text: event.assistantMessageEvent.delta,
        });
      }
      if (event.type === "tool_execution_start") {
        sawToolExecution = true;
        emitStreamEvent(options, {
          type: "tool_start",
          tool: typeof event.toolName === "string" ? event.toolName : "tool",
        });
        try {
          consumeToolCall();
        } catch (error) {
          budgetFailure =
            error instanceof Error ? error : new Error(String(error));
          child.kill("SIGTERM");
          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Process already exited.
              }
            }
          }, 3_000);
          killTimer.unref();
          child.once("close", () => clearTimeout(killTimer));
        }
      }
      if (event.type === "tool_execution_end") {
        emitStreamEvent(options, {
          type: "tool_end",
          tool: typeof event.toolName === "string" ? event.toolName : "tool",
          is_error: event.isError === true,
          output: toolResultText(event).slice(0, 2_000),
        });
      }
    });
    let exitCode: number;
    try {
      exitCode = await waitForClose(child, stderrChunks, childSignal);
    } catch (error) {
      lineReader.close();
      await linesDone;
      await closeTranscript();
      throw error;
    }
    lineReader.close();
    await linesDone;
    await closeTranscript();
    if (budgetFailure !== null) {
      throw budgetFailure;
    }
    if (exitCode !== 0) {
      throw new ChildHostError(
        "subagent.child_failed",
        `child host exited ${exitCode}: ${Buffer.concat(stderrChunks)
          .toString("utf8")
          .trim()}`,
      );
    }
    if (summary === null) {
      throw new ChildHostError(
        "subagent.child_output",
        "child host completed without a final assistant message",
      );
    }
    const evidence = await readChildEvidence(
      paths,
      childSessionIdValue,
      sawToolExecution,
    );
    let changedFiles: number | null = isolation === "shared" ? 0 : null;
    if (worktreePath !== null) {
      try {
        const status = await gitText(worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
        ]);
        changedFiles = statusOutsideCodepunk(status)
          .split("\n")
          .filter((line) => line.trim().length > 0).length;
      } catch {
        changedFiles = null;
      }
    }
    return {
      summary,
      evidence_head: evidence.evidenceHead ?? "",
      raw_evidence_head: evidence.evidenceHead,
      child_run_id: evidence.runId,
      exit_code: exitCode,
      child_evidence_path: evidence.evidencePath,
      worktree: worktreePath,
      base_commit: worktreePath === null ? null : baseCommit,
      transcript_path: transcriptError === null ? transcript.path : null,
      changed_files: changedFiles,
    };
  } finally {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
  }
}

async function runChild(
  options: SubagentHostOptions,
  childSessionIdValue: string,
  signal: AbortSignal | undefined,
): Promise<{
  summary: string;
  evidence_head: string | null;
  child_run_id: string | null;
  exit_code: number;
  child_evidence_path: string | null;
  worktree: string | null;
  base_commit: string | null;
  transcript_path: string | null;
  changed_files: number | null;
}> {
  if (options.hostArgv.length === 0) {
    throw new ChildHostError(
      "subagent.host",
      "subagent requires the child host argv",
    );
  }
  const environment = options.env ?? process.env;
  const codepunkHome = resolveCodepunkHome(environment);
  const parentProject = await findDeliveryRoot(options.cwd);
  if (!parentProject.isGitRepository) {
    throw new ChildHostError(
      "subagent.not_git",
      "subagents require a git repository",
    );
  }
  let baseCommit: string;
  try {
    baseCommit = (
      await gitText(options.cwd, ["rev-parse", "--verify", "HEAD^{commit}"])
    ).trim();
  } catch (error) {
    throw new ChildHostError(
      "subagent.not_git",
      `subagents require a git repository with a commit: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const toolMask = options.profile?.tools ?? READ_ONLY_MASK;
  const profilePermission =
    options.profile?.permission ??
    (hasMutatingTools(toolMask) ? "standard" : "read-only");
  const shellAllow = options.profile?.shellAllow ?? [];
  if (toolMask.shell && shellAllow.length === 0) {
    throw new ChildHostError(
      "subagent.shell_allowlist_required",
      "subagent profiles cannot enable shell without an exact command allowlist",
    );
  }
  if (!toolMask.shell && shellAllow.length > 0) {
    throw new ChildHostError(
      "subagent.shell_allowlist_without_shell",
      "subagent shell-allow requires the shell tool",
    );
  }
  if (profilePermission === "read-only" && hasMutatingTools(toolMask)) {
    throw new ChildHostError(
      "subagent.read_only_mask",
      "a read-only subagent profile cannot mutate or execute shell",
    );
  }
  const permissionMode: SubagentPermissionMode =
    profilePermission === "read-only" || !hasMutatingTools(toolMask)
      ? "read-only"
      : toolMask.shell
        ? "scoped"
        : "ask";
  const profilePolicy =
    options.profile === undefined
      ? undefined
      : {
          permission: profilePermission,
          networkAllow: options.profile.networkAllow ?? [],
          networkDeny: options.profile.networkDeny ?? [],
        };
  try {
    assertSubagentWithinParentPolicy(
      toolMask,
      permissionMode,
      options.parentPolicy,
      profilePolicy,
    );
  } catch (error) {
    if (error instanceof SubagentError) {
      throw new ChildHostError(error.code, error.message);
    }
    throw error;
  }
  const isolation =
    options.isolation ??
    (options.profile !== undefined && hasMutatingTools(toolMask)
      ? "worktree"
      : "shared");
  if (isolation === "shared" && hasMutatingTools(toolMask)) {
    throw new ChildHostError(
      "subagent.shared_mutation",
      "a mutating subagent profile requires a detached worktree",
    );
  }
  let worktree = options.cwd;
  let worktreePath: string | null = null;
  if (isolation === "worktree") {
    const created = await createDetachedWorktree({
      deliveryRoot: parentProject.deliveryRoot,
      projectId: parentProject.projectId,
      workerId: childWorktreeId(childSessionIdValue),
      baseCommit,
    });
    worktree = created.path;
    worktreePath = created.path;
  }
  const childProject = await findDeliveryRoot(worktree);
  const paths = projectPaths(
    childProject,
    codepunkHome,
    options.additionalDirs ?? [],
  );
  try {
    await assertChildSessionUnused(paths, childSessionIdValue);
  } catch (error) {
    if (worktreePath !== null) {
      await discardWorktree({
        repoRoot: parentProject.deliveryRoot,
        worktree: worktreePath,
      }).catch(() => undefined);
    }
    throw error;
  }
  const taskBudget =
    options.budget === undefined
      ? undefined
      : {
          maxWallMs: options.budget.max_wall_ms ?? 30 * 60 * 1_000,
          maxToolCalls: options.budget.max_tool_calls ?? 200,
          maxDiskBytes: options.budget.max_disk_bytes ?? 256 * 1024 * 1024,
        };
  const task = createTaskSpec({
    taskId: `subagent-${childSessionIdValue}`,
    title: options.profile?.name ?? "Subagent",
    objective: options.prompt,
    baseCommit,
    writeSet: ["."],
    acceptance: ["summary and evidence head"],
    isolation,
    ...(taskBudget !== undefined ? { budget: taskBudget } : {}),
  });
  const model = options.model ?? options.profile?.model ?? undefined;
  const fallback =
    options.fallbackModels ?? options.profile?.fallback ?? undefined;
  const thinking = options.thinking ?? options.profile?.thinking ?? undefined;
  const effectiveNetworkAllow = options.profile?.networkAllow ?? [];
  const effectiveNetworkDeny = [
    ...new Set([
      ...(options.parentPolicy.networkDeny ?? []),
      ...(options.profile?.networkDeny ?? []),
    ]),
  ];
  const captured: {
    value: {
      child_run_id: string | null;
      exit_code: number;
      child_evidence_path: string | null;
      evidence_head: string | null;
      transcript_path: string | null;
      changed_files: number | null;
    } | null;
  } = { value: null };
  let transcriptPathForError: string | null = null;
  const subagent = new Subagent({
    parent_session_id: options.parentSessionId,
    child_session_id: childSessionIdValue,
    task,
    isolation,
    tool_mask: toolMask,
    permission_mode: permissionMode,
    parent_policy: options.parentPolicy,
    ...(options.workspaceTrustOverride === undefined
      ? {}
      : {
          workspace_trusted:
            options.workspaceTrustOverride === "trust" ||
            (options.workspaceTrustOverride !== "no-trust" &&
              Object.values(options.workspaceTrustOverride).every(Boolean)),
        }),
    ...(profilePolicy === undefined ? {} : { profile_policy: profilePolicy }),
    depth: 0,
    worktree,
    parent_worktree: options.cwd,
    ...(isolation === "worktree"
      ? { parent_root: parentProject.deliveryRoot }
      : {}),
    write_set: ["."],
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    async run(context) {
      const outcome = await executeGuardedChildProcess({
        options,
        childSessionIdValue,
        permissionMode,
        toolMask,
        shellAllow,
        environment,
        worktree: context.worktree,
        worktreePath,
        isolation,
        baseCommit,
        paths,
        effectiveNetworkAllow,
        effectiveNetworkDeny,
        model,
        thinking,
        fallback,
        callerSignal: signal,
        contextSignal: context.signal,
        consumeToolCall: () => context.consumeToolCall(),
        setTranscriptPathForError: (transcriptPath) => {
          transcriptPathForError = transcriptPath;
        },
      });
      captured.value = {
        child_run_id: outcome.child_run_id,
        exit_code: outcome.exit_code,
        child_evidence_path: outcome.child_evidence_path,
        evidence_head: outcome.raw_evidence_head,
        transcript_path: outcome.transcript_path,
        changed_files: outcome.changed_files,
      };
      return {
        summary: outcome.summary,
        evidence_head: outcome.evidence_head,
        child_run_id: outcome.child_run_id,
        exit_code: outcome.exit_code,
        child_evidence_path: outcome.child_evidence_path,
        worktree: outcome.worktree,
        base_commit: outcome.base_commit,
        transcript_path: outcome.transcript_path,
        changed_files: outcome.changed_files,
      };
    },
  });
  let result;
  try {
    result = await subagent.run();
  } catch (error) {
    if (worktreePath !== null || transcriptPathForError !== null) {
      const code =
        error instanceof ChildHostError || error instanceof SubagentError
          ? error.code
          : "subagent.failed";
      const location = [
        ...(worktreePath === null ? [] : [`worktree: ${worktreePath}`]),
        ...(transcriptPathForError === null
          ? []
          : [`transcript: ${transcriptPathForError}`]),
      ].join("; ");
      throw new ChildHostError(
        code,
        `${error instanceof Error ? error.message : String(error)}; ${location}`,
        worktreePath,
        transcriptPathForError,
      );
    }
    throw error;
  }
  if (captured.value === null) {
    throw new ChildHostError(
      "subagent.child_output",
      "child host did not report execution metadata",
    );
  }
  return {
    summary: result.summary,
    evidence_head: captured.value.evidence_head,
    child_run_id: captured.value.child_run_id,
    exit_code: captured.value.exit_code,
    child_evidence_path: captured.value.child_evidence_path,
    worktree: worktreePath,
    base_commit: worktreePath === null ? null : baseCommit,
    transcript_path: captured.value.transcript_path,
    changed_files: captured.value.changed_files,
  };
}

export async function runSubagentHost(
  options: SubagentHostOptions,
): Promise<SubagentHostResult> {
  const childSessionIdValue = childSessionId(options.childSessionId);
  enabledTools(
    options.profile?.tools ?? READ_ONLY_MASK,
    (options.profile?.shellAllow?.length ?? 0) > 0,
  );
  if (
    options.profile !== undefined &&
    (!PROFILE_NAME_RE.test(options.profile.name) ||
      !/^sha256:[0-9a-f]{64}$/u.test(options.profile.sha256))
  ) {
    throw new ChildHostError(
      "subagent.profile",
      "subagent profile needs a lowercase name and sha256 digest",
    );
  }
  const isolation =
    options.isolation ??
    (options.profile !== undefined && hasMutatingTools(options.profile.tools)
      ? "worktree"
      : "shared");
  const result = await runChild(options, childSessionIdValue, options.signal);
  return {
    parent_session_id: options.parentSessionId,
    child_session_id: childSessionIdValue,
    depth: 1,
    isolation,
    summary: result.summary,
    evidence_head: result.evidence_head,
    model: options.model ?? options.profile?.model ?? null,
    child_run_id: result.child_run_id,
    exit_code: result.exit_code,
    child_evidence_path: result.child_evidence_path,
    profile: options.profile?.name ?? null,
    profile_sha256: options.profile?.sha256 ?? null,
    worktree: result.worktree,
    base_commit: result.base_commit,
    transcript_path: result.transcript_path,
    changed_files: result.changed_files,
  };
}

export async function runReadOnlySubagent(
  options: ReadOnlySubagentOptions,
): Promise<SubagentHostResult> {
  return runSubagentHost({ ...options, isolation: "shared" });
}

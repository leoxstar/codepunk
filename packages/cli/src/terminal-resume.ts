import { writeSync } from "node:fs";
import path from "node:path";
import {
  formatProgramResume,
  formatProgramResumeClear,
  takeProgramResumeToken,
  type ProgramResumeCommand,
} from "@earendil-works/pi-tui";
import type { CliOptions } from "./args/options.ts";
import { sessionHasConversation, type ResumeHintSession } from "./exit-hint.ts";

export { takeProgramResumeToken };

export interface TerminalResumeOutput {
  readonly isTTY: boolean;
  write(sequence: string): void;
}

function defaultOutput(): TerminalResumeOutput {
  return {
    isTTY: process.stdout.isTTY === true,
    write(sequence: string): void {
      writeSync(1, sequence);
    },
  };
}

/**
 * Build an OSC 7577 resume command for a Codepunk interactive session.
 *
 * Security invariant: resuming after a terminal restart must preserve all
 * session-scoping and restriction flags (`--permission-mode read-only|standard`,
 * `--approval ask|deny`, `--autonomy`, `--scoped-rules`, `--sandbox required`,
 * `--filesystem workspace`, `--tools`, `--network-allow`, `--network-deny`,
 * `--no-trust`, `--bare`, `--no-skills`, `--no-plugins`, `--no-mcp`,
 * `--memory false`, `--add-dir`) and NEVER re-emit privilege-widening flags
 * (`--dangerously-bypass-approvals-and-sandbox`, `--allow-unsandboxed-shell`,
 * `--allow-plugins`, `--trust`, `--trust-resources`, `--permission-mode
 * full-access|auto|auto-approve`, `--approval allow|auto`,
 * `--sandbox uncovered`, `--filesystem full`).
 */
export function buildTerminalResumeCommand(
  options: CliOptions,
  sessionId: string,
  cwd: string,
): ProgramResumeCommand {
  const argv: string[] = ["codepunk", "--session", sessionId];

  if (
    options.permissionMode === "read-only" ||
    options.permissionMode === "standard"
  ) {
    argv.push("--permission-mode", options.permissionMode);
  } else {
    if (options.approval === "ask" || options.approval === "deny") {
      argv.push("--approval", options.approval);
    }
    if (options.autonomy !== undefined) {
      argv.push("--autonomy", options.autonomy);
      if (
        options.autonomy === "scoped" &&
        options.scopedRules !== undefined &&
        options.scopedRules.length > 0
      ) {
        argv.push("--scoped-rules", path.resolve(options.scopedRules));
      }
    }
    if (options.sandbox === "required") {
      argv.push("--sandbox", "required");
    }
    if (options.filesystem === "workspace") {
      argv.push("--filesystem", "workspace");
    }
  }

  if (options.tools !== undefined && options.tools.length > 0) {
    argv.push("--tools", options.tools.join(","));
  }
  if (options.networkAllow !== undefined && options.networkAllow.length > 0) {
    argv.push("--network-allow", options.networkAllow.join(","));
  }
  if (options.networkDeny !== undefined && options.networkDeny.length > 0) {
    argv.push("--network-deny", options.networkDeny.join(","));
  }
  if (options.trust === "untrusted") {
    argv.push("--no-trust");
  }

  if (options.bare) {
    argv.push("--bare");
  } else {
    if (options.noSkills) {
      argv.push("--no-skills");
    }
    if (options.noPlugins) {
      argv.push("--no-plugins");
    }
    if (options.noMcp) {
      argv.push("--no-mcp");
    }
    if (options.memory === false) {
      argv.push("--memory", "false");
    }
  }

  for (const dir of options.additionalDirs) {
    if (dir.length > 0) {
      argv.push("--add-dir", path.resolve(dir));
    }
  }

  return {
    argv,
    cwd: path.resolve(cwd),
  };
}

export interface TerminalResumeReporterOptions {
  readonly output?: () => TerminalResumeOutput;
  readonly pid?: number;
  readonly nowSeconds?: () => number;
}

/**
 * Reports the current Codepunk session's privilege-preserving resume command
 * over OSC 7577 when the parent terminal supplied `OSC7577_TOKEN`.
 */
export class TerminalResumeReporter {
  private readonly token: string | undefined;
  private readonly cliOptions: CliOptions;
  private readonly output: () => TerminalResumeOutput;
  private readonly pid: number;
  private readonly nowSeconds: () => number;
  private reportedJson: string | undefined;
  private lastCommand: ProgramResumeCommand | undefined;
  private terminationSignalled = false;

  constructor(
    token: string | undefined,
    cliOptions: CliOptions,
    options?: TerminalResumeReporterOptions,
  ) {
    this.token = token !== undefined && token.length > 0 ? token : undefined;
    this.cliOptions = cliOptions;
    this.output = options?.output ?? defaultOutput;
    this.pid = options?.pid ?? process.pid;
    this.nowSeconds =
      options?.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  get active(): boolean {
    return this.token !== undefined;
  }

  markTerminationSignal(): void {
    this.terminationSignalled = true;
  }

  hasReceivedTerminationSignal(): boolean {
    return this.terminationSignalled;
  }

  installSignalHandlers(): () => void {
    if (this.token === undefined) {
      return () => {};
    }
    const onTerminate = () => this.markTerminationSignal();
    const onContinue = () => this.reportAgain();
    process.on("SIGTERM", onTerminate);
    if (process.platform !== "win32") {
      process.on("SIGHUP", onTerminate);
      process.on("SIGCONT", onContinue);
    }
    return () => {
      process.off("SIGTERM", onTerminate);
      if (process.platform !== "win32") {
        process.off("SIGHUP", onTerminate);
        process.off("SIGCONT", onContinue);
      }
    };
  }

  report(session: ResumeHintSession, cwd: string): void {
    if (this.token === undefined) {
      return;
    }
    const command = sessionHasConversation(session)
      ? buildTerminalResumeCommand(this.cliOptions, session.sessionId, cwd)
      : undefined;
    const encoded = command === undefined ? undefined : JSON.stringify(command);
    if (encoded === this.reportedJson) {
      return;
    }
    this.send(command);
  }

  reportAgain(): void {
    if (this.token === undefined) {
      return;
    }
    if (this.lastCommand !== undefined || this.reportedJson !== undefined) {
      this.send(this.lastCommand);
    }
  }

  clear(): void {
    if (this.token === undefined || this.reportedJson === undefined) {
      return;
    }
    this.send(undefined);
  }

  private send(command: ProgramResumeCommand | undefined): void {
    if (this.token === undefined) {
      return;
    }
    const out = this.output();
    if (!out.isTTY) {
      return;
    }
    const sender = {
      token: this.token,
      pid: this.pid,
      time: this.nowSeconds(),
    };
    const formatted =
      command === undefined ? undefined : formatProgramResume(command, sender);
    const sequence = formatted ?? formatProgramResumeClear(sender);
    this.lastCommand = formatted === undefined ? undefined : command;
    this.reportedJson =
      formatted === undefined ? undefined : JSON.stringify(command);
    try {
      out.write(sequence);
    } catch {
      // Terminal output may already be closed during teardown.
    }
  }
}

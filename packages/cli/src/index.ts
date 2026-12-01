#!/usr/bin/env node
import { enableCompileCache } from "node:module";

// Cache compiled bytecode across runs; session startup loads hundreds of
// dependency modules, and recompiling them on every launch dominates it.
try {
  enableCompileCache();
} catch {
  // Best effort only; startup must not fail because the cache is unusable.
}

import { ConfigError } from "codepunk-protocol";
import type { CliOptions } from "./args/options.ts";
import { parseCli } from "./args/parse.ts";
import { installCrashGuards } from "./crash-guard.ts";

const commandRunners: Record<string, (options: CliOptions) => Promise<number>> =
  {
    gc: async (options) =>
      (await import("./commands/maintenance.ts")).commandGc(options),
    migrate: async (options) =>
      (await import("./commands/maintenance.ts")).commandMigrate(options),
    backup: async (options) =>
      (await import("./commands/maintenance.ts")).commandBackup(options),
    resume: async (options) =>
      (await import("./commands/resume.ts")).commandResume(options),
    sessions: async (options) =>
      (await import("./commands/sessions.ts")).commandSessions(options),
    prune: async (options) =>
      (await import("./commands/sessions.ts")).commandSessions(options),
    export: async (options) =>
      (await import("./commands/export.ts")).commandExport(options),
    attest: async (options) =>
      (await import("./commands/attest.ts")).commandAttest(options),
    pin: async (options) =>
      (await import("./commands/pin.ts")).commandPin(options),
    sign: async (options) =>
      (await import("./commands/sign.ts")).commandSign(options),
    memory: async (options) =>
      (await import("./commands/memory.ts")).commandMemory(options),
    models: async (options) =>
      (await import("./commands/models.ts")).commandModels(options),
    setup: async (options) =>
      (await import("./commands/setup.ts")).commandSetup(options),
    doctor: async (options) =>
      (await import("./commands/doctor.ts")).commandDoctor(options),
    config: async (options) =>
      (await import("./commands/config.ts")).commandConfig(options),
    permissions: async (options) =>
      (await import("./commands/permissions.ts")).commandPermissions(options),
    permission: async (options) =>
      (await import("./commands/permissions.ts")).commandPermissions(options),
    trust: async (options) =>
      (await import("./commands/trust.ts")).commandTrust(options),
    capabilities: async (options) =>
      (await import("./commands/capabilities.ts")).commandCapabilities(options),
    mcp: async (options) =>
      (await import("./commands/mcp.ts")).commandMcp(options),
    skills: async (options) =>
      (await import("./commands/skills.ts")).commandSkills(options),
    plugins: async (options) =>
      (await import("./commands/plugins.ts")).commandPlugins(options),
    daemon: async (options) =>
      (await import("./commands/daemon.ts")).commandDaemon(options),
    view: async (options) =>
      (await import("./commands/view.ts")).commandView(options),
    acp: async () => (await import("./commands/acp.ts")).commandAcp(),
    completion: async (options) =>
      (await import("./commands/completion.ts")).commandCompletion(options),
    install: async (options) =>
      (await import("./commands/package.ts")).commandPackage(
        options,
        "install",
      ),
    upgrade: async (options) =>
      (await import("./commands/package.ts")).commandPackage(
        options,
        "upgrade",
      ),
    uninstall: async (options) =>
      (await import("./commands/package.ts")).commandPackage(
        options,
        "uninstall",
      ),
  };

async function main(argv: string[]): Promise<number> {
  const options = parseCli(argv);
  const command = options.positionals[0];
  if (options.guardedHostLaunch) {
    const { verifyGuardedHostLaunch } = await import("./guarded-launch.ts");
    verifyGuardedHostLaunch();
  }
  if (options.version) {
    const { formatBuildIdentity, inspectCliBuild } =
      await import("./build-info.ts");
    process.stdout.write(
      `${formatBuildIdentity(await inspectCliBuild(import.meta.url))}\n`,
    );
    return 0;
  }
  if (options.help) {
    const { subcommandUsage, usage } = await import("./args/usage.ts");
    const scoped = subcommandUsage(command);
    if (scoped !== undefined) {
      process.stdout.write(scoped);
      return 0;
    }
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (command !== undefined && Object.hasOwn(commandRunners, command)) {
    return commandRunners[command]!(options);
  }
  const { readPrompt } = await import("./run/project.ts");
  const prompt = await readPrompt(options.positionals);
  const usePrint = options.print || process.stdin.isTTY !== true;
  if (options.jsonSchema !== undefined && !usePrint) {
    throw new ConfigError(
      "--json-schema requires print mode (-p) or piped stdin",
    );
  }
  if (usePrint) {
    if (prompt === null) {
      throw new Error("print mode requires a prompt or piped stdin");
    }
    const { runPrint } = await import("./run/print.ts");
    return runPrint(options, prompt);
  }
  const { runTui } = await import("./run/interactive.ts");
  return runTui(options, prompt ?? undefined);
}

installCrashGuards();

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(
      `codepunk: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (process.stdin.isTTY !== true) {
      process.stdin.pause();
      (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
    }
    process.exitCode = error instanceof ConfigError ? 2 : 1;
  });

import {
  checkPackageUpdate,
  installPackage,
  resolveCodepunkHome,
  uninstallPackage,
  upgradePackage,
} from "codepunk-core";
import type { CliOptions } from "../args/options.ts";
import { readCliVersion, UNPUBLISHED_VERSION } from "../build-info.ts";

const PROGRESS_HEARTBEAT_MS = 5_000;
const REGISTRY_STALL_HINT_MS = 15_000;

export async function commandPackage(
  options: CliOptions,
  verb: "install" | "upgrade" | "uninstall",
): Promise<number> {
  const currentVersion = await readCliVersion();
  if (verb === "upgrade" && options.check) {
    const check = await checkPackageUpdate({
      currentVersion,
      environment: process.env,
      ...(options.registry === undefined
        ? {}
        : { registryUrl: options.registry }),
    });
    if (options.json) {
      process.stdout.write(`${JSON.stringify(check)}\n`);
    } else {
      process.stdout.write(`${check.message}\n`);
    }
    return check.status === "error" ? 1 : 0;
  }
  const targetVersion = options.packageVersion ?? currentVersion;
  if (verb === "install" && targetVersion === UNPUBLISHED_VERSION) {
    throw new Error(
      "0.0.0 is the unpublished placeholder version and codepunk-cli is not published at it; install from the repository checkout or pass --package-version <published-version>",
    );
  }
  const streamProgress = !options.json && !options.dryRun;
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let stallHintShown = false;
  let heartbeat: NodeJS.Timeout | null = null;
  if (streamProgress) {
    heartbeat = setInterval(() => {
      const now = Date.now();
      if (now - lastActivityAt < PROGRESS_HEARTBEAT_MS) {
        return;
      }
      const elapsedSeconds = Math.max(1, Math.round((now - startedAt) / 1000));
      let line = `codepunk: still waiting for npm (${elapsedSeconds}s elapsed)...`;
      if (
        !stallHintShown &&
        verb !== "uninstall" &&
        options.registry === undefined &&
        now - startedAt >= REGISTRY_STALL_HINT_MS
      ) {
        stallHintShown = true;
        line +=
          " (if your npm mirror is stalling, try `codepunk upgrade --registry https://registry.npmjs.org`)";
      }
      process.stderr.write(`${line}\n`);
    }, PROGRESS_HEARTBEAT_MS);
    heartbeat.unref();
  }
  const base = {
    prefix: options.prefix ?? null,
    registry: options.registry ?? null,
    cwd: process.cwd(),
    dryRun: options.dryRun,
    ...(streamProgress
      ? {
          onProgress: (message: string) => {
            lastActivityAt = Date.now();
            process.stderr.write(`codepunk: ${message}\n`);
          },
          onStderr: (chunk: string) => {
            lastActivityAt = Date.now();
            process.stderr.write(chunk);
          },
        }
      : {}),
  };
  let result;
  try {
    result =
      verb === "install"
        ? await installPackage({
            ...base,
            version: targetVersion,
          })
        : verb === "upgrade"
          ? await upgradePackage(base)
          : await uninstallPackage(base);
  } finally {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
    }
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  const command = `${result.command.command} ${result.command.args.join(" ")}`;
  if (result.dryRun) {
    process.stdout.write(`${command}\n`);
    return 0;
  }
  if (verb === "install") {
    process.stdout.write(
      `installed ${result.packageName}@${result.version ?? "latest"}${result.prefix === null ? " globally" : ` at ${result.prefix}`}\n`,
    );
  } else if (verb === "upgrade") {
    process.stdout.write(
      `upgraded ${result.packageName} from ${result.previousVersion ?? "(not installed)"} to ${result.version ?? "latest"}\n`,
    );
  } else {
    const homeDir = resolveCodepunkHome(process.env);
    process.stdout.write(
      [
        `uninstalled ${result.packageName}`,
        `local state (sessions, config, credentials, evidence) was preserved at ${homeDir}`,
        `remove that directory manually if you want to erase local data`,
      ].join("\n") + "\n",
    );
  }
  return 0;
}

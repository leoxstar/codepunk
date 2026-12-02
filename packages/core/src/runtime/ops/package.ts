import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { CLI_PACKAGE_NAME } from "codepunk-protocol";

const MAX_NPM_OUTPUT_BYTES = 16 * 1024 * 1024;
const REGISTRY_HINT_PATTERN =
  /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|cnpmjs|npmmirror|timed out/iu;

export { CLI_PACKAGE_NAME };

export interface NpmInvocation {
  command: string;
  args: string[];
}

export interface NpmResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface NpmRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export type NpmRunner = (
  invocation: NpmInvocation,
  options: NpmRunOptions,
) => Promise<NpmResult>;

export interface PackageActionOptions {
  prefix?: string | null;
  registry?: string | null;
  version?: string;
  cwd?: string;
  dryRun?: boolean;
  npmCommand?: string;
  run?: NpmRunner;
  environment?: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface PackageActionResult {
  verb: "install" | "upgrade" | "uninstall";
  packageName: string;
  version: string | null;
  previousVersion: string | null;
  prefix: string | null;
  command: NpmInvocation;
  dryRun: boolean;
  result: NpmResult | null;
  rollback: NpmResult | null;
  rollbackVersion: string | null;
}

export class PackageActionError extends Error {
  readonly code: string;
  readonly result: NpmResult | null;

  constructor(code: string, message: string, result: NpmResult | null = null) {
    super(message);
    this.name = "PackageActionError";
    this.code = code;
    this.result = result;
  }
}

function npmCliJs(env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  const execPath = env["npm_execpath"];
  if (
    execPath !== undefined &&
    path.basename(execPath).toLowerCase() === "npm-cli.js"
  ) {
    candidates.push(execPath);
  }
  candidates.push(
    path.join(
      path.dirname(process.execPath),
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
    path.join(
      path.dirname(process.execPath),
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  );
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Run npm without a command shell. Windows cannot execFile a `.cmd` shim,
 * and `shell: true` would interpolate the prefix path into a command line
 * (and trigger DEP0190). Node always ships npm as a JavaScript entry point,
 * so launch that file with the current Node binary instead.
 */
export function nativeNpmInvocation(
  invocation: NpmInvocation,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NpmInvocation {
  if (platform !== "win32" || invocation.command !== "npm") {
    return invocation;
  }
  const cli = npmCliJs(env);
  if (cli === null) {
    return invocation;
  }
  return {
    command: process.execPath,
    args: [cli, ...invocation.args],
  };
}

function appendCapped(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  limit: number,
): { bytes: number; exceeded: boolean } {
  const remaining = limit - currentBytes;
  if (remaining <= 0) {
    return { bytes: currentBytes, exceeded: true };
  }
  if (chunk.length > remaining) {
    chunks.push(chunk.subarray(0, remaining));
    return { bytes: limit, exceeded: true };
  }
  chunks.push(chunk);
  return { bytes: currentBytes + chunk.length, exceeded: false };
}

const defaultRunner: NpmRunner = async (invocation, options) => {
  const env = options.env ?? process.env;
  const native = nativeNpmInvocation(invocation, env);
  if (process.platform === "win32" && native.command === "npm") {
    return {
      code: 1,
      stdout: "",
      stderr:
        "cannot find npm-cli.js next to the running Node.js; reinstall Node.js or pass npmCommand",
    };
  }
  const timeoutMs = options.timeoutMs ?? 300_000;
  return await new Promise<NpmResult>((resolve) => {
    const child = spawn(native.command, native.args, {
      cwd: options.cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let settled = false;

    const finish = (result: NpmResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve(result);
    };

    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            const forceKill = setTimeout(() => {
              child.kill("SIGKILL");
            }, 5_000);
            forceKill.unref();
          }, timeoutMs)
        : null;
    timer?.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      const next = appendCapped(
        stdoutChunks,
        stdoutBytes,
        chunk,
        MAX_NPM_OUTPUT_BYTES,
      );
      stdoutBytes = next.bytes;
      if (next.exceeded && !overflowed) {
        overflowed = true;
        child.kill("SIGTERM");
      }
      options.onStdout?.(chunk.toString("utf8"));
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const next = appendCapped(
        stderrChunks,
        stderrBytes,
        chunk,
        MAX_NPM_OUTPUT_BYTES,
      );
      stderrBytes = next.bytes;
      if (next.exceeded && !overflowed) {
        overflowed = true;
        child.kill("SIGTERM");
      }
      options.onStderr?.(chunk.toString("utf8"));
    });

    child.on("error", (error) => {
      finish({
        code: 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr:
          Buffer.concat(stderrChunks).toString("utf8") ||
          (error instanceof Error ? error.message : String(error)),
      });
    });

    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (timedOut) {
        const note = `npm timed out after ${Math.round(timeoutMs / 1000)}s`;
        stderr = stderr.trim().length > 0 ? `${stderr.trim()}\n${note}` : note;
      } else if (overflowed) {
        const note = "npm output exceeded 16 MiB buffer limit";
        stderr = stderr.trim().length > 0 ? `${stderr.trim()}\n${note}` : note;
      }
      finish({
        code: timedOut || overflowed ? 1 : (code ?? 1),
        stdout,
        stderr,
      });
    });
  });
};

export const runNpmInvocation: NpmRunner = defaultRunner;

function normalizePrefix(prefix: string | null | undefined): string | null {
  if (prefix === null || prefix === undefined) {
    return null;
  }
  if (!path.isAbsolute(prefix)) {
    throw new PackageActionError(
      "package.prefix_relative",
      "package prefix must be an absolute path",
    );
  }
  return path.normalize(prefix);
}

function normalizeRegistry(registry: string | null | undefined): string | null {
  if (registry === null || registry === undefined) {
    return null;
  }
  const trimmed = registry.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PackageActionError(
      "package.registry_invalid",
      `invalid npm registry URL: ${trimmed}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PackageActionError(
      "package.registry_invalid",
      `npm registry URL must use http:// or https://: ${trimmed}`,
    );
  }
  return trimmed.replace(/\/+$/u, "");
}

function globalArgs(prefix: string | null): string[] {
  return prefix === null ? ["--global"] : ["--global", "--prefix", prefix];
}

function invocation(
  verb: "install" | "upgrade" | "uninstall",
  prefix: string | null,
  version: string | null,
  registry: string | null = null,
): NpmInvocation {
  if (verb === "uninstall") {
    return {
      command: "npm",
      args: ["uninstall", ...globalArgs(prefix), CLI_PACKAGE_NAME],
    };
  }
  return {
    command: "npm",
    args: [
      "install",
      ...globalArgs(prefix),
      "--no-audit",
      "--no-fund",
      ...(verb === "upgrade" ? ["--prefer-online"] : []),
      ...(registry === null ? [] : ["--registry", registry]),
      `${CLI_PACKAGE_NAME}@${version ?? "latest"}`,
    ],
  };
}

function listInvocation(prefix: string | null): NpmInvocation {
  return {
    command: "npm",
    args: [
      "list",
      ...globalArgs(prefix),
      "--json",
      "--depth=0",
      CLI_PACKAGE_NAME,
    ],
  };
}

function installedVersion(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as {
      dependencies?: Record<string, { version?: unknown }>;
    };
    const entry = parsed.dependencies?.[CLI_PACKAGE_NAME];
    return typeof entry?.version === "string" ? entry.version : null;
  } catch {
    return null;
  }
}

function withCommand(
  base: PackageActionOptions,
  command: NpmInvocation,
): NpmInvocation {
  return {
    command: base.npmCommand ?? command.command,
    args: [...command.args],
  };
}

function formatCommand(command: NpmInvocation): string {
  return `${command.command} ${command.args.join(" ")}`;
}

function formatNpmFailure(result: NpmResult, registry: string | null): string {
  const detail = result.stderr.trim() || result.stdout.trim() || "no output";
  const hint =
    registry === null && REGISTRY_HINT_PATTERN.test(detail)
      ? " (hint: retry with --registry https://registry.npmjs.org if your configured npm mirror is unavailable or stalling)"
      : "";
  return `${detail}${hint}`;
}

async function run(
  base: PackageActionOptions,
  command: NpmInvocation,
  streamStderr = false,
): Promise<NpmResult> {
  return (base.run ?? defaultRunner)(withCommand(base, command), {
    cwd: base.cwd ?? process.cwd(),
    ...(base.environment !== undefined ? { env: base.environment } : {}),
    ...(streamStderr && base.onStderr !== undefined
      ? { onStderr: base.onStderr }
      : {}),
  });
}

function ensureSuccess(
  verb: string,
  result: NpmResult,
  registry: string | null = null,
): void {
  if (result.code === 0) {
    return;
  }
  throw new PackageActionError(
    "package.command_failed",
    `npm ${verb} failed with exit code ${result.code}: ${formatNpmFailure(result, registry)}`,
    result,
  );
}

export async function installPackage(
  options: PackageActionOptions = {},
): Promise<PackageActionResult> {
  const prefix = normalizePrefix(options.prefix);
  const registry = normalizeRegistry(options.registry);
  const version = options.version ?? null;
  const command = withCommand(
    options,
    invocation("install", prefix, version, registry),
  );
  if (options.dryRun === true) {
    return {
      verb: "install",
      packageName: CLI_PACKAGE_NAME,
      version,
      previousVersion: null,
      prefix,
      command,
      dryRun: true,
      result: null,
      rollback: null,
      rollbackVersion: null,
    };
  }
  options.onProgress?.(`running ${formatCommand(command)}`);
  const result = await run(options, command, true);
  ensureSuccess("install", result, registry);
  return {
    verb: "install",
    packageName: CLI_PACKAGE_NAME,
    version,
    previousVersion: null,
    prefix,
    command,
    dryRun: false,
    result,
    rollback: null,
    rollbackVersion: null,
  };
}

export async function upgradePackage(
  options: PackageActionOptions = {},
): Promise<PackageActionResult> {
  const prefix = normalizePrefix(options.prefix);
  const registry = normalizeRegistry(options.registry);
  if (options.dryRun !== true) {
    options.onProgress?.(`checking installed ${CLI_PACKAGE_NAME}...`);
  }
  const previousResult = await run(options, listInvocation(prefix), false);
  const previousVersion =
    previousResult.code === 0 ? installedVersion(previousResult.stdout) : null;
  const command = withCommand(
    options,
    invocation("upgrade", prefix, "latest", registry),
  );
  if (options.dryRun === true) {
    return {
      verb: "upgrade",
      packageName: CLI_PACKAGE_NAME,
      version: "latest",
      previousVersion,
      prefix,
      command,
      dryRun: true,
      result: null,
      rollback: null,
      rollbackVersion: null,
    };
  }
  options.onProgress?.(`running ${formatCommand(command)}`);
  const result = await run(options, command, true);
  if (result.code === 0) {
    return {
      verb: "upgrade",
      packageName: CLI_PACKAGE_NAME,
      version: "latest",
      previousVersion,
      prefix,
      command,
      dryRun: false,
      result,
      rollback: null,
      rollbackVersion: null,
    };
  }
  const failureDetail = formatNpmFailure(result, registry);
  if (previousVersion === null) {
    ensureSuccess("upgrade", result, registry);
  }
  const rollbackCommand = withCommand(
    options,
    invocation("install", prefix, previousVersion, registry),
  );
  options.onProgress?.(
    `npm upgrade failed (exit ${result.code}); rolling back to ${previousVersion}...`,
  );
  const rollback = await run(options, rollbackCommand, true);
  if (rollback.code !== 0) {
    throw new PackageActionError(
      "package.rollback_failed",
      `npm upgrade failed (${failureDetail}) and rollback to ${previousVersion} also failed`,
      result,
    );
  }
  throw new PackageActionError(
    "package.upgrade_rolled_back",
    `npm upgrade failed with exit code ${result.code} (${failureDetail}); restored ${previousVersion}`,
    result,
  );
}

export interface PackageUpdateCheckOptions {
  currentVersion: string;
  environment?: NodeJS.ProcessEnv;
  registryUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface PackageUpdateCheckResult {
  status: "ok" | "offline" | "error";
  packageName: string;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  message: string;
}

function parseSemverCore(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.trim());
  if (match === null) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewerSemver(current: string, latest: string): boolean {
  const a = parseSemverCore(current);
  const b = parseSemverCore(latest);
  if (a === null || b === null) {
    return false;
  }
  for (let i = 0; i < 3; i += 1) {
    if (b[i]! !== a[i]!) {
      return b[i]! > a[i]!;
    }
  }
  // If core tuple is identical, treat a non-prerelease latest as newer than prerelease current.
  return current.includes("-") && !latest.includes("-");
}

export async function checkPackageUpdate(
  options: PackageUpdateCheckOptions,
): Promise<PackageUpdateCheckResult> {
  const env = options.environment ?? process.env;
  if (env["PI_OFFLINE"] === "1" || env["CODEPUNK_OFFLINE"] === "1") {
    return {
      status: "offline",
      packageName: CLI_PACKAGE_NAME,
      currentVersion: options.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      message: "offline mode is active; skipped registry update check",
    };
  }
  const baseUrl = (options.registryUrl ?? "https://registry.npmjs.org").replace(
    /\/+$/u,
    "",
  );
  const url = `${baseUrl}/${CLI_PACKAGE_NAME}/latest`;
  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) {
      return {
        status: "error",
        packageName: CLI_PACKAGE_NAME,
        currentVersion: options.currentVersion,
        latestVersion: null,
        updateAvailable: false,
        message: `registry check failed with HTTP ${response.status}`,
      };
    }
    const payload = (await response.json()) as { version?: unknown };
    const latestVersion =
      typeof payload?.version === "string" ? payload.version.trim() : "";
    if (latestVersion.length === 0) {
      return {
        status: "error",
        packageName: CLI_PACKAGE_NAME,
        currentVersion: options.currentVersion,
        latestVersion: null,
        updateAvailable: false,
        message: "registry response did not include a package version",
      };
    }
    const updateAvailable = isNewerSemver(
      options.currentVersion,
      latestVersion,
    );
    return {
      status: "ok",
      packageName: CLI_PACKAGE_NAME,
      currentVersion: options.currentVersion,
      latestVersion,
      updateAvailable,
      message: updateAvailable
        ? `update available: ${options.currentVersion} -> ${latestVersion} (run \`codepunk upgrade\`)`
        : `${CLI_PACKAGE_NAME}@${options.currentVersion} is up to date (latest ${latestVersion})`,
    };
  } catch (error) {
    return {
      status: "error",
      packageName: CLI_PACKAGE_NAME,
      currentVersion: options.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      message: `registry check failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

export async function uninstallPackage(
  options: PackageActionOptions = {},
): Promise<PackageActionResult> {
  const prefix = normalizePrefix(options.prefix);
  const command = withCommand(options, invocation("uninstall", prefix, null));
  if (options.dryRun === true) {
    return {
      verb: "uninstall",
      packageName: CLI_PACKAGE_NAME,
      version: null,
      previousVersion: null,
      prefix,
      command,
      dryRun: true,
      result: null,
      rollback: null,
      rollbackVersion: null,
    };
  }
  options.onProgress?.(`running ${formatCommand(command)}`);
  const result = await run(options, command, true);
  ensureSuccess("uninstall", result);
  return {
    verb: "uninstall",
    packageName: CLI_PACKAGE_NAME,
    version: null,
    previousVersion: null,
    prefix,
    command,
    dryRun: false,
    result,
    rollback: null,
    rollbackVersion: null,
  };
}

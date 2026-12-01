import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorCheck, DoctorReport } from "codepunk-core";
import { UNPUBLISHED_VERSION } from "codepunk-protocol";

const BUILD_PACKAGES = ["protocol", "core", "cli"] as const;
const MTIME_TOLERANCE_MS = 1_000;

export { UNPUBLISHED_VERSION };

/**
 * Reads the CLI package version without walking `dist` against `src`.
 * `install` needs the local version to name the package it would fetch, and a
 * full build inspection would be wasted work there.
 */
function resolveCliRoot(modulePath: string): {
  cliRoot: string;
  entryPath: string;
} {
  let cursor = path.dirname(modulePath);
  for (;;) {
    const base = path.basename(cursor);
    if (base === "dist" || base === "src") {
      const ext = base === "src" ? ".ts" : ".js";
      return {
        cliRoot: path.dirname(cursor),
        entryPath: path.join(cursor, `index${ext}`),
      };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      const extension = path.extname(modulePath);
      const entryPath = path.join(
        path.dirname(modulePath),
        `index${extension}`,
      );
      return { cliRoot: path.dirname(path.dirname(entryPath)), entryPath };
    }
    cursor = parent;
  }
}

export function resolveCliEntryPath(
  entryUrl: string = import.meta.url,
): string {
  return resolveCliRoot(fileURLToPath(entryUrl)).entryPath;
}

export async function readCliVersion(
  entryUrl: string = import.meta.url,
): Promise<string> {
  const { cliRoot } = resolveCliRoot(fileURLToPath(entryUrl));
  try {
    const packageJson = JSON.parse(
      await fs.readFile(path.join(cliRoot, "package.json"), "utf8"),
    ) as { version?: unknown };
    return typeof packageJson.version === "string"
      ? packageJson.version
      : UNPUBLISHED_VERSION;
  } catch {
    return UNPUBLISHED_VERSION;
  }
}

export interface CliBuildInfo {
  version: string;
  entryPath: string;
  builtAt: string | null;
  sourceNewest: string | null;
  /**
   * `true` when a dist file was rebuilt after this process started. Node keeps
   * loaded modules in memory, so a long-running TUI can otherwise keep showing
   * an older prompt after `pnpm build`.
   */
  rebuiltAfterStart: boolean;
  /**
   * `null` means this is an installed package without its TypeScript sources,
   * so Codepunk cannot compare the build against source files.
   */
  stale: boolean | null;
}

interface SourceBuildComparison {
  stale: boolean;
  sourceNewest: number | null;
  distNewest: number | null;
}

function isTypeScriptSource(file: string): boolean {
  return (
    (file.endsWith(".ts") || file.endsWith(".tsx")) && !file.endsWith(".d.ts")
  );
}

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return listSourceFiles(absolute);
      }
      return entry.isFile() && isTypeScriptSource(entry.name) ? [absolute] : [];
    }),
  );
  return nested.flat();
}

function outputPathForSource(sourcePath: string): string {
  return sourcePath.endsWith(".tsx")
    ? `${sourcePath.slice(0, -4)}.jsx`
    : `${sourcePath.slice(0, -3)}.js`;
}

async function comparePackageBuild(
  repositoryRoot: string,
): Promise<SourceBuildComparison | null> {
  const packageResults = await Promise.all(
    BUILD_PACKAGES.map(async (packageName) => {
      const packageRoot = path.join(repositoryRoot, "packages", packageName);
      const sourceRoot = path.join(packageRoot, "src");
      const distRoot = path.join(packageRoot, "dist");
      let files: string[];
      try {
        files = await listSourceFiles(sourceRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
      if (packageName === "cli") {
        // The CLI package is esbuild-bundled into dist/index.js + dist/chunks/*
        // rather than emitting per-source .js files, so compare every CLI source
        // against the bundle entry point.
        const [bundleStat, sourceStats] = await Promise.all([
          fs.stat(path.join(distRoot, "index.js")).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return null;
            }
            throw error;
          }),
          Promise.all(files.map((sourceFile) => fs.stat(sourceFile))),
        ]);
        const distMtime = bundleStat?.mtimeMs ?? null;
        return sourceStats.map((sourceStat) => ({
          sourceMtime: sourceStat.mtimeMs,
          distMtime,
        }));
      }
      const stats = await Promise.all(
        files.map(async (sourceFile) => {
          const relative = path.relative(sourceRoot, sourceFile);
          const distFile = outputPathForSource(path.join(distRoot, relative));
          const [sourceStat, distStat] = await Promise.all([
            fs.stat(sourceFile),
            fs.stat(distFile).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return null;
              }
              throw error;
            }),
          ]);
          return {
            sourceMtime: sourceStat.mtimeMs,
            distMtime: distStat?.mtimeMs ?? null,
          };
        }),
      );
      return stats;
    }),
  );

  let hasSources = false;
  let stale = false;
  let sourceNewest: number | null = null;
  let distNewest: number | null = null;
  for (const stats of packageResults) {
    if (stats === null) {
      continue;
    }
    hasSources = true;
    for (const { sourceMtime, distMtime } of stats) {
      sourceNewest = Math.max(sourceNewest ?? 0, sourceMtime);
      if (distMtime === null) {
        stale = true;
        continue;
      }
      distNewest = Math.max(distNewest ?? 0, distMtime);
      if (sourceMtime > distMtime + MTIME_TOLERANCE_MS) {
        stale = true;
      }
    }
  }
  return hasSources ? { stale, sourceNewest, distNewest } : null;
}

function isoTime(mtimeMs: number | null): string | null {
  return mtimeMs === null ? null : new Date(mtimeMs).toISOString();
}

function processStartedAtMs(): number {
  return Date.now() - process.uptime() * 1_000;
}

/**
 * Reads the CLI package identity and compares every emitted JavaScript file
 * with its TypeScript source. The check is deliberately source-aware: an
 * installed package has no `src`, while a repository checkout must not let a
 * stale `dist` silently serve an older trust or command UI.
 */
export async function inspectCliBuild(
  entryUrl: string = import.meta.url,
  options: { startedAtMs?: number } = {},
): Promise<CliBuildInfo> {
  const currentModule = fileURLToPath(entryUrl);
  const { cliRoot, entryPath } = resolveCliRoot(currentModule);
  const repositoryRoot = path.dirname(path.dirname(cliRoot));
  let version: string = UNPUBLISHED_VERSION;
  try {
    const packageJson = JSON.parse(
      await fs.readFile(path.join(cliRoot, "package.json"), "utf8"),
    ) as { version?: unknown };
    if (typeof packageJson.version === "string") {
      version = packageJson.version;
    }
  } catch {
    // The fallback is intentionally the unpublished checkout version.
  }
  let builtAtMs: number | null = null;
  try {
    builtAtMs = (await fs.stat(entryPath)).mtimeMs;
  } catch {
    // `--version` still has a useful package identity if the entry is gone.
  }
  const comparison = await comparePackageBuild(repositoryRoot);
  const newestDist = comparison?.distNewest ?? builtAtMs;
  const startedAtMs = options.startedAtMs ?? processStartedAtMs();
  return {
    version,
    entryPath,
    builtAt: isoTime(newestDist),
    sourceNewest: isoTime(comparison?.sourceNewest ?? null),
    rebuiltAfterStart:
      newestDist !== null && newestDist > startedAtMs + MTIME_TOLERANCE_MS,
    stale: comparison === null ? null : comparison.stale,
  };
}

export function formatBuildIdentity(build: CliBuildInfo): string {
  const details = [
    `codepunk ${build.version}`,
    `entry: ${build.entryPath}`,
    `built: ${build.builtAt ?? "unknown"}`,
    `source: ${
      build.stale === null
        ? "not installed (cannot compare)"
        : build.stale
          ? `STALE (newest source ${build.sourceNewest ?? "unknown"}; run pnpm build)`
          : "current"
    }`,
    ...(build.rebuiltAfterStart
      ? [
          "running: dist was rebuilt after this process started; restart to load it",
        ]
      : []),
  ];
  return details.join("\n");
}

export function formatBuildLabel(build: CliBuildInfo): string {
  return `codepunk ${build.version} · dist ${build.builtAt ?? "unknown"} · source ${
    build.stale === true
      ? "STALE"
      : build.stale === false
        ? "current"
        : "unknown"
  }${build.rebuiltAfterStart ? " · restart required" : ""}`;
}

export function appendBuildDoctorCheck(
  report: DoctorReport,
  build: CliBuildInfo,
): DoctorReport {
  const check: DoctorCheck = {
    id: "build",
    status: build.stale === true || build.rebuiltAfterStart ? "warn" : "ok",
    message: build.rebuiltAfterStart
      ? `this process started before the current dist (built ${build.builtAt ?? "unknown"}); restart codepunk to load it`
      : build.stale === true
        ? `stale dist: source ${build.sourceNewest ?? "unknown"} is newer than build ${build.builtAt ?? "unknown"}`
        : build.stale === false
          ? `dist matches package sources (built ${build.builtAt ?? "unknown"})`
          : `installed package built ${build.builtAt ?? "unknown"}; source comparison unavailable`,
    hint:
      build.stale === true
        ? `run pnpm build in ${path.dirname(path.dirname(path.dirname(path.dirname(build.entryPath))))}`
        : build.rebuiltAfterStart
          ? "restart codepunk; a running process keeps the old JavaScript modules in memory"
          : null,
  };
  const checks = [...report.checks, check];
  return {
    ...report,
    checks,
    ok: checks.every((entry) => entry.status !== "error"),
  };
}

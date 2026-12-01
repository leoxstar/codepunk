import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { SCHEMA_VERSIONS } from "codepunk-protocol";
import { ensurePrivateDir } from "../../platform/fs.ts";
import { normalizeAbsolute } from "../../platform/path.ts";

export const STATE_VERSION = SCHEMA_VERSIONS.stateHome;

const LEGACY_STATE_ENTRIES = [
  "projects",
  "trust.json",
  "workspace-trust.json",
  "backups",
  "retention",
  "run",
];

/** Thrown when state-version.json records a version newer than this build (spec 0016 C2). */
export class NewerStateVersionError extends Error {
  readonly saved: number;
  readonly supported: number;

  constructor(saved: number) {
    super(
      `codepunk home state version ${saved} is newer than supported ${STATE_VERSION}; upgrade codepunk before running maintenance commands`,
    );
    this.name = "NewerStateVersionError";
    this.saved = saved;
    this.supported = STATE_VERSION;
  }
}

export interface StateVersionInfo {
  current: number;
  supported: number;
  newer: boolean;
}

export async function stateVersion(home: string): Promise<number> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(home, "state-version.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      for (const entry of LEGACY_STATE_ENTRIES) {
        if (existsSync(path.join(home, entry))) {
          return 0;
        }
      }
      return STATE_VERSION;
    }
    throw new Error(
      `state-version.json could not be read (${
        error instanceof Error ? error.message : String(error)
      }); refusing to read or migrate this home`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `state-version.json is not valid JSON (${
        error instanceof Error ? error.message : String(error)
      }); refusing to read or migrate this home`,
    );
  }
  const version =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)["version"]
      : undefined;
  // Spec 0016 C3: a persisted version that is not a non-negative integer
  // must refuse instead of being silently treated as migratable.
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 0
  ) {
    throw new Error(
      `state-version.json version is not a non-negative integer (found ${JSON.stringify(version)}); refusing to read or migrate this home`,
    );
  }
  return version;
}

export async function readStateVersionInfo(
  homeInput: string,
): Promise<StateVersionInfo> {
  const current = await stateVersion(normalizeAbsolute(homeInput));
  return { current, supported: STATE_VERSION, newer: current > STATE_VERSION };
}

export async function assertSupportedStateVersion(
  homeInput: string,
): Promise<void> {
  const info = await readStateVersionInfo(homeInput);
  if (info.newer) {
    throw new NewerStateVersionError(info.current);
  }
}

export async function initializeStateVersion(homeInput: string): Promise<void> {
  const home = normalizeAbsolute(homeInput);
  const statePath = path.join(home, "state-version.json");
  if (existsSync(statePath)) {
    return;
  }
  for (const entry of LEGACY_STATE_ENTRIES) {
    if (existsSync(path.join(home, entry))) {
      return;
    }
  }
  await ensurePrivateDir(home);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(statePath, "wx", 0o600);
    await handle.writeFile(
      `${JSON.stringify({ version: STATE_VERSION }, null, 2)}\n`,
      "utf8",
    );
    await handle.sync();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return;
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

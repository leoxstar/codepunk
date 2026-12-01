import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  SCHEMA_VERSIONS,
  STATE_FILES,
  WORKSPACE_TRUST_RESOURCE_KINDS,
  type WorkspaceTrustResourceKindValue,
} from "codepunk-protocol";
import type { ProjectTrustStoreEntry } from "@earendil-works/pi-coding-agent";
import { normalizeAbsolute, resolveRealPath } from "../../platform/path.ts";
import {
  CLAIM_LOCK_STALE_MS,
  CLAIM_LOCK_TIMEOUT_MS,
  withClaimFileLock,
} from "../../platform/file-lock.ts";
import {
  atomicWriteFile,
  readJsonFile,
  writeJsonAtomic,
} from "../../platform/fs.ts";
import {
  findTrustRequiringProjectResources,
  formatWorkspaceTrustResourcePreview,
  previewWorkspaceTrustResources,
  workspaceTrustResourceKind,
  type WorkspaceTrustResourcePreview,
  type WorkspaceTrustResourceType,
} from "./preview.ts";

export {
  findTrustRequiringProjectResources,
  formatWorkspaceTrustResourcePreview,
  previewWorkspaceTrustResources,
  workspaceTrustResourceKind,
  type WorkspaceTrustResourcePreview,
  type WorkspaceTrustResourceType,
};

export type WorkspaceTrustSource =
  "flag" | "saved" | "prompt" | "default" | "no-resources";

export { WORKSPACE_TRUST_RESOURCE_KINDS };

export type WorkspaceTrustResourceKind = WorkspaceTrustResourceKindValue;

export type WorkspaceTrustGrants = Record<WorkspaceTrustResourceKind, boolean>;

export type WorkspaceTrustMode = "all" | "custom" | "none";

export interface WorkspaceTrust {
  /**
   * True only when every discovered resource kind is granted. Consumers that
   * load one specific resource class must read `grants` instead; a workspace
   * can load project instructions while denying project config.
   */
  trusted: boolean;
  mode: WorkspaceTrustMode;
  grants: WorkspaceTrustGrants;
  available: WorkspaceTrustResourceKind[];
  source: WorkspaceTrustSource;
  cwd: string;
  root: string;
  resources: string[];
  storePath: string;
  resourceStorePath: string;
  savedPath: string | null;
}

const RESOURCE_TRUST_STORE_VERSION = SCHEMA_VERSIONS.resourceTrust;
const RESOURCE_TRUST_STORE_FILE = STATE_FILES.WORKSPACE_TRUST;

export function workspaceTrustStorePath(home: string): string {
  return path.join(normalizeAbsolute(home), "trust.json");
}

export function workspaceResourceTrustStorePath(home: string): string {
  return path.join(normalizeAbsolute(home), RESOURCE_TRUST_STORE_FILE);
}

export function allWorkspaceTrustGrants(value: boolean): WorkspaceTrustGrants {
  return {
    config: value,
    policy: value,
    skills: value,
    instructions: value,
  };
}

export function workspaceTrustGrantsFromKinds(
  kinds: readonly WorkspaceTrustResourceKind[],
): WorkspaceTrustGrants {
  const grants = allWorkspaceTrustGrants(false);
  for (const kind of kinds) {
    grants[kind] = true;
  }
  return grants;
}

/**
 * Apply a partial grant or revoke without touching resource kinds the caller
 * did not name. A partial revoke must never widen trust, so callers should
 * start from the saved decision rather than an all-true default.
 */
export function applyWorkspaceTrustGrantChanges(
  grants: WorkspaceTrustGrants,
  kinds: readonly WorkspaceTrustResourceKind[],
  value: boolean,
): WorkspaceTrustGrants {
  const updated = { ...grants };
  for (const kind of kinds) {
    updated[kind] = value;
  }
  return updated;
}

export function workspaceTrustKindLabel(
  kind: WorkspaceTrustResourceKind,
): string {
  return {
    config: "project-config",
    policy: "project-policy",
    skills: "project-skills",
    instructions: "project-instructions",
  }[kind];
}

export function availableWorkspaceTrustKinds(
  resources: readonly string[],
): WorkspaceTrustResourceKind[] {
  const present = new Set(
    resources.map((resource) => workspaceTrustResourceKind(resource)),
  );
  return WORKSPACE_TRUST_RESOURCE_KINDS.filter((kind) => present.has(kind));
}

export function workspaceTrustMode(
  grants: WorkspaceTrustGrants,
): WorkspaceTrustMode {
  const granted = WORKSPACE_TRUST_RESOURCE_KINDS.filter(
    (kind) => grants[kind],
  ).length;
  if (granted === WORKSPACE_TRUST_RESOURCE_KINDS.length) {
    return "all";
  }
  return granted === 0 ? "none" : "custom";
}

function grantedKinds(
  grants: WorkspaceTrustGrants,
  available: readonly WorkspaceTrustResourceKind[],
): WorkspaceTrustResourceKind[] {
  return available.filter((kind) => grants[kind]);
}

export interface SavedWorkspaceTrust {
  entry: ProjectTrustStoreEntry;
  /**
   * True when the decision belongs to an ancestor directory rather than this
   * exact checkout. Codepunk displays that fact but never applies the ancestor
   * decision to a nested repository.
   */
  inherited: boolean;
}

function readLegacyTrustMap(filePath: string): Record<string, boolean | null> {
  if (!existsSync(filePath)) {
    return {};
  }
  let parsed: unknown;
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read trust store ${filePath}: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid trust store ${filePath}: expected an object`);
  }
  const data: Record<string, boolean | null> = {};
  for (const [key, value] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    if (value !== true && value !== false && value !== null) {
      throw new Error(
        `Invalid trust store ${filePath}: value for ${JSON.stringify(key)} must be true, false, or null`,
      );
    }
    data[key] = value;
  }
  return data;
}

function legacyPathKeysMatch(left: string, right: string): boolean {
  const a = normalizeAbsolute(resolveRealPath(left));
  const b = normalizeAbsolute(resolveRealPath(right));
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function findNearestLegacyTrustEntry(
  data: Record<string, boolean | null>,
  root: string,
): ProjectTrustStoreEntry | null {
  let current = normalizeAbsolute(resolveRealPath(root));
  for (;;) {
    for (const [key, value] of Object.entries(data)) {
      if (
        (value === true || value === false) &&
        legacyPathKeysMatch(key, current)
      ) {
        return { path: key, decision: value };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function inspectSavedWorkspaceTrust(
  home: string,
  root: string,
): SavedWorkspaceTrust | null {
  const data = readLegacyTrustMap(workspaceTrustStorePath(home));
  const entry = findNearestLegacyTrustEntry(data, root);
  if (entry === null) {
    return null;
  }
  const requested = normalizeAbsolute(resolveRealPath(root));
  const saved = normalizeAbsolute(resolveRealPath(entry.path));
  return {
    entry,
    inherited: requested !== saved,
  };
}

export function readSavedWorkspaceTrust(
  home: string,
  root: string,
): ProjectTrustStoreEntry | null {
  const saved = inspectSavedWorkspaceTrust(home, root);
  // Pi's store returns the closest saved ancestor. A decision for a parent
  // repository must not silently trust a nested repository that can carry its
  // own .codepunk configuration.
  return saved === null || saved.inherited ? null : saved.entry;
}

interface StoredWorkspaceTrustEntry {
  grants: WorkspaceTrustGrants;
  updated_at: string;
  source: "prompt" | "cli";
}

interface StoredWorkspaceTrustFile {
  version: typeof RESOURCE_TRUST_STORE_VERSION;
  workspaces: Record<string, StoredWorkspaceTrustEntry>;
}

/**
 * Serialize Codepunk's trust sidecar and Pi's legacy trust store. Pi still
 * owns the legacy file shape, but this claim lock coordinates all Codepunk
 * writers without changing that format.
 */
async function withWorkspaceTrustLock<T>(
  home: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lockDir = path.join(
    normalizeAbsolute(home),
    `${path.basename(workspaceTrustStorePath(home))}.lock.d`,
  );
  return withClaimFileLock(
    {
      lockDir,
      timeoutMs: CLAIM_LOCK_TIMEOUT_MS,
      staleMs: CLAIM_LOCK_STALE_MS,
      busyError: () =>
        new Error("workspace trust store is locked by another process"),
    },
    operation,
  );
}

export interface SavedWorkspaceResourceTrust {
  path: string;
  entry: StoredWorkspaceTrustEntry;
}

function parseStoredGrants(
  value: unknown,
  storePath: string,
  root: string,
): WorkspaceTrustGrants {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `${storePath} has a non-object grants value for ${root}; repair or remove the resource trust store`,
    );
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(WORKSPACE_TRUST_RESOURCE_KINDS as readonly string[]).includes(key)) {
      throw new Error(
        `${storePath} has an unknown resource kind ${key} for ${root}; repair or remove the resource trust store`,
      );
    }
  }
  const grants = allWorkspaceTrustGrants(false);
  for (const kind of WORKSPACE_TRUST_RESOURCE_KINDS) {
    const entry = record[kind];
    if (entry === undefined) {
      continue;
    }
    if (typeof entry !== "boolean") {
      throw new Error(
        `${storePath} has a non-boolean ${kind} decision for ${root}; repair or remove the resource trust store`,
      );
    }
    grants[kind] = entry;
  }
  return grants;
}

function parseResourceTrustStore(
  value: unknown,
  storePath: string,
): Record<string, StoredWorkspaceTrustEntry> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `${storePath} is not a JSON object; repair or remove the resource trust store`,
    );
  }
  const record = value as Record<string, unknown>;
  if (record["version"] !== RESOURCE_TRUST_STORE_VERSION) {
    throw new Error(
      `${storePath} uses an unsupported version ${String(
        record["version"],
      )}; repair or remove the resource trust store`,
    );
  }
  const workspaces = record["workspaces"];
  if (
    typeof workspaces !== "object" ||
    workspaces === null ||
    Array.isArray(workspaces)
  ) {
    throw new Error(
      `${storePath} has no workspaces object; repair or remove the resource trust store`,
    );
  }
  const parsed: Record<string, StoredWorkspaceTrustEntry> = {};
  for (const [rawRoot, rawEntry] of Object.entries(workspaces)) {
    const root = normalizeAbsolute(rawRoot);
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      throw new Error(
        `${storePath} has a non-object entry for ${root}; repair or remove the resource trust store`,
      );
    }
    const entry = rawEntry as Record<string, unknown>;
    if (entry["source"] !== "prompt" && entry["source"] !== "cli") {
      throw new Error(
        `${storePath} has an invalid source for ${root}; repair or remove the resource trust store`,
      );
    }
    if (typeof entry["updated_at"] !== "string") {
      throw new Error(
        `${storePath} has no updated_at for ${root}; repair or remove the resource trust store`,
      );
    }
    parsed[root] = {
      grants: parseStoredGrants(entry["grants"], storePath, root),
      updated_at: entry["updated_at"],
      source: entry["source"],
    };
  }
  return parsed;
}

async function readResourceTrustStore(
  home: string,
): Promise<Record<string, StoredWorkspaceTrustEntry>> {
  const storePath = workspaceResourceTrustStorePath(home);
  try {
    const value = await readJsonFile<unknown>(storePath);
    return value === null ? {} : parseResourceTrustStore(value, storePath);
  } catch (error) {
    throw new Error(
      `workspace resource trust store ${storePath} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }; repair or remove the store before starting Codepunk`,
      { cause: error },
    );
  }
}

export async function inspectSavedWorkspaceResourceTrust(
  home: string,
  root: string,
): Promise<SavedWorkspaceResourceTrust | null> {
  const canonical = normalizeAbsolute(resolveRealPath(root));
  const workspaces = await readResourceTrustStore(home);
  const entry = workspaces[canonical];
  return entry === undefined ? null : { path: canonical, entry };
}

/**
 * The saved per-resource decision, or the legacy whole-workspace boolean when
 * no sidecar exists. An unsaved workspace starts with every kind denied so a
 * partial revoke cannot grant anything by omission.
 */
export async function readSavedWorkspaceTrustGrants(
  home: string,
  root: string,
): Promise<WorkspaceTrustGrants> {
  const savedResources = await inspectSavedWorkspaceResourceTrust(home, root);
  if (savedResources !== null) {
    return { ...savedResources.entry.grants };
  }
  const saved = readSavedWorkspaceTrust(home, root);
  return allWorkspaceTrustGrants(saved?.decision ?? false);
}

export async function saveWorkspaceTrustGrants(
  home: string,
  cwd: string,
  grants: WorkspaceTrustGrants,
  source: "prompt" | "cli" = "cli",
): Promise<{ storePath: string; resourceStorePath: string }> {
  return withWorkspaceTrustLock(home, async () => {
    const root = normalizeAbsolute(resolveRealPath(cwd));
    const resourceStorePath = workspaceResourceTrustStorePath(home);
    const workspaces = await readResourceTrustStore(home);
    workspaces[root] = {
      grants: { ...grants },
      updated_at: new Date().toISOString(),
      source,
    };
    const store: StoredWorkspaceTrustFile = {
      version: RESOURCE_TRUST_STORE_VERSION,
      workspaces,
    };

    // Pi's store can only express a whole-workspace boolean. Keep it
    // conservative for partial decisions so removing Codepunk's sidecar cannot
    // silently widen trust when another Pi entry point reads the same store.
    const allGranted = WORKSPACE_TRUST_RESOURCE_KINDS.every(
      (kind) => grants[kind],
    );
    const storePath = await saveWorkspaceTrustUnlocked(home, root, allGranted);
    try {
      await writeJsonAtomic(resourceStorePath, store);
    } catch (error) {
      // The Pi boolean is already conservative, so a failed sidecar write can
      // only narrow trust. Report the failure instead of claiming a saved
      // per-resource decision.
      throw new Error(
        `workspace resource trust store ${resourceStorePath} could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    return { storePath, resourceStorePath };
  });
}

export async function saveWorkspaceTrust(
  home: string,
  cwd: string,
  decision: boolean,
): Promise<string> {
  return withWorkspaceTrustLock(home, async () =>
    saveWorkspaceTrustUnlocked(home, cwd, decision),
  );
}

async function saveWorkspaceTrustUnlocked(
  home: string,
  cwd: string,
  decision: boolean,
): Promise<string> {
  const filePath = workspaceTrustStorePath(home);
  const data = readLegacyTrustMap(filePath);
  const key = normalizeAbsolute(resolveRealPath(cwd));
  for (const existingKey of Object.keys(data)) {
    if (legacyPathKeysMatch(existingKey, key)) {
      delete data[existingKey];
    }
  }
  data[key] = decision;
  const sorted: Record<string, boolean | null> = {};
  for (const entryKey of Object.keys(data).sort()) {
    sorted[entryKey] = data[entryKey]!;
  }
  await atomicWriteFile(filePath, `${JSON.stringify(sorted, null, 2)}\n`);
  return filePath;
}

export async function resolveWorkspaceTrust(input: {
  cwd: string;
  root?: string;
  home: string;
  override?: boolean | WorkspaceTrustGrants | null;
  source?: WorkspaceTrustSource;
  savedPath?: string | null;
  includeSkills?: boolean;
  includeInstructions?: boolean;
}): Promise<WorkspaceTrust> {
  const cwd = normalizeAbsolute(input.cwd);
  const root = normalizeAbsolute(resolveRealPath(input.root ?? input.cwd));
  const resources = await findTrustRequiringProjectResources(root, cwd, {
    ...(input.includeSkills !== undefined
      ? { includeSkills: input.includeSkills }
      : {}),
    ...(input.includeInstructions !== undefined
      ? { includeInstructions: input.includeInstructions }
      : {}),
  });
  const storePath = workspaceTrustStorePath(input.home);
  const resourceStorePath = workspaceResourceTrustStorePath(input.home);
  const available = availableWorkspaceTrustKinds(resources);
  let saved: ProjectTrustStoreEntry | null;
  try {
    saved = readSavedWorkspaceTrust(input.home, root);
  } catch (error) {
    throw new Error(
      `workspace trust store ${storePath} could not be read: ${
        error instanceof Error ? error.message : String(error)
      }; repair or remove the store before starting Codepunk`,
      { cause: error },
    );
  }
  let savedResources: SavedWorkspaceResourceTrust | null;
  try {
    savedResources = await inspectSavedWorkspaceResourceTrust(input.home, root);
  } catch (error) {
    throw error instanceof Error
      ? error
      : new Error(
          `workspace resource trust store ${resourceStorePath} could not be read: ${String(
            error,
          )}; repair or remove the store before starting Codepunk`,
          { cause: error },
        );
  }
  let grants: WorkspaceTrustGrants;
  let source: WorkspaceTrustSource;
  let savedPath: string | null;
  if (input.override === true || input.override === false) {
    grants = allWorkspaceTrustGrants(input.override);
    source = input.source ?? "flag";
    savedPath = input.savedPath ?? null;
  } else if (input.override !== undefined && input.override !== null) {
    grants = { ...input.override };
    source = input.source ?? "flag";
    savedPath = input.savedPath ?? null;
  } else if (savedResources !== null) {
    grants = { ...savedResources.entry.grants };
    source = "saved";
    savedPath = savedResources.path;
  } else if (saved !== null) {
    grants = allWorkspaceTrustGrants(saved.decision);
    source = "saved";
    savedPath = saved.path;
  } else if (resources.length === 0) {
    grants = allWorkspaceTrustGrants(true);
    source = "no-resources";
    savedPath = null;
  } else {
    grants = allWorkspaceTrustGrants(false);
    source = "default";
    savedPath = null;
  }
  const mode = workspaceTrustMode(grants);
  return {
    // A workspace that grants nothing is never trusted, even when it
    // discovers no resources at all: an explicit `--no-trust` or a revoked
    // decision must not read as trusted because the check would be vacuous.
    trusted: mode !== "none" && available.every((kind) => grants[kind]),
    mode,
    grants,
    available,
    source,
    cwd,
    root,
    resources,
    storePath,
    resourceStorePath,
    savedPath,
  };
}

export function skippedProjectResources(trust: WorkspaceTrust): string[] {
  return trust.available
    .filter((kind) => !trust.grants[kind])
    .map(workspaceTrustKindLabel);
}

function formatTrustHeadline(trust: WorkspaceTrust): string {
  if (trust.mode === "all") {
    return `trust: trusted (${trust.source})`;
  }
  if (trust.mode === "none") {
    return `trust: untrusted (${trust.source})`;
  }
  const loaded = grantedKinds(trust.grants, trust.available).join(", ");
  return loaded.length === 0
    ? `trust: custom (${trust.source})`
    : `trust: custom (${trust.source}; allowed ${loaded})`;
}

export function formatWorkspaceTrust(
  trust: WorkspaceTrust,
  previews?: readonly WorkspaceTrustResourcePreview[],
  options: { excluded?: readonly string[] } = {},
): string {
  const skipped = skippedProjectResources(trust);
  return [
    formatTrustHeadline(trust),
    `resource decisions: ${WORKSPACE_TRUST_RESOURCE_KINDS.map(
      (kind) => `${kind}=${trust.grants[kind] ? "allowed" : "skipped"}`,
    ).join(", ")}`,
    `root: ${trust.root}`,
    `store: ${trust.storePath}`,
    `resource store: ${trust.resourceStorePath}`,
    ...(trust.savedPath === null ? [] : [`saved for: ${trust.savedPath}`]),
    ...(trust.source === "prompt" && trust.savedPath === null
      ? ["scope: this session only"]
      : trust.source === "flag"
        ? ["scope: this run only"]
        : []),
    ...(trust.resources.length === 0
      ? ["project resources: none"]
      : previews === undefined || previews.length === 0
        ? [`project resources: ${trust.resources.join(", ")}`]
        : [
            "project resources:",
            ...previews.map((preview) =>
              formatWorkspaceTrustResourcePreview(preview),
            ),
          ]),
    ...(options.excluded === undefined || options.excluded.length === 0
      ? []
      : [
          `excluded from this session's trust check: ${options.excluded.join(", ")}`,
        ]),
    ...(skipped.length === 0
      ? []
      : trust.mode === "none"
        ? [`not loaded (untrusted workspace): ${skipped.join(", ")}`]
        : [`not loaded (untrusted resource kinds): ${skipped.join(", ")}`]),
  ].join("\n");
}

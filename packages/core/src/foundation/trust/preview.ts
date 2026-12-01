import { constants as fsConstants, promises as fs } from "node:fs";
import path from "node:path";
import type { WorkspaceTrustResourceKindValue } from "codepunk-protocol";
import { isInsidePath, normalizeAbsolute } from "../../platform/path.ts";
import { discoverProjectInstructionFiles } from "../../platform/context-files.ts";
import { sha256Value } from "../../platform/hash.ts";

type WorkspaceTrustResourceKind = WorkspaceTrustResourceKindValue;

export type WorkspaceTrustResourceType =
  "file" | "directory" | "symlink" | "other" | "missing";

export interface WorkspaceTrustResourcePreview {
  path: string;
  kind: WorkspaceTrustResourceKind;
  type: WorkspaceTrustResourceType;
  bytes: number | null;
  sha256: string | null;
  truncated: boolean;
  /**
   * Why the entry could not be inspected. Absent for readable entries and for
   * entries that stopped at a symlink or a missing path.
   */
  reason?: "unreadable" | "symlink-ancestor";
}

const TRUST_REQUIRING_FILES = [
  "config.toml",
  "hooks.toml",
  "local.toml",
  "mcp.toml",
  "mcp.json",
  "policy.toml",
] as const;

const TRUST_REQUIRING_DIRECTORIES = ["skills", "agents", "commands"] as const;
const PREVIEW_MAX_ENTRIES = 512;
const PREVIEW_MAX_BYTES = 1024 * 1024;
const NOFOLLOW = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW;

async function directoryHasEntries(directory: string): Promise<boolean> {
  try {
    const handle = await fs.opendir(directory);
    for await (const _entry of handle) {
      return true;
    }
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

async function projectInstructionFiles(
  root: string,
  cwd: string,
): Promise<string[]> {
  const files = await discoverProjectInstructionFiles({ root, cwd });
  const resources: string[] = [];
  for (const file of files) {
    const candidate = normalizeAbsolute(file);
    if (!isInsidePath(root, candidate)) {
      continue;
    }
    resources.push(path.relative(root, candidate).split(path.sep).join("/"));
  }
  return resources;
}

/**
 * Project resources that can change the agent's instructions or tools without
 * the user asking. A bare `.codepunk` directory is deliberately not enough:
 * `ensureProjectConfigDir()` creates one in every project.
 */
export async function findTrustRequiringProjectResources(
  root: string,
  cwd: string = root,
  options: {
    includeSkills?: boolean;
    includeInstructions?: boolean;
  } = {},
): Promise<string[]> {
  const normalizedRoot = normalizeAbsolute(root);
  const normalizedCwd = normalizeAbsolute(cwd);
  const projectDir = path.join(normalizedRoot, ".codepunk");
  const resources: string[] = [];
  const rootMcpJson = path.join(normalizedRoot, ".mcp.json");
  try {
    const stat = await fs.lstat(rootMcpJson);
    if (stat.isSymbolicLink() || stat.isFile()) {
      resources.push(".mcp.json");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      resources.push(".mcp.json");
    }
  }
  for (const name of TRUST_REQUIRING_FILES) {
    const candidate = path.join(projectDir, name);
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink() || stat.isFile()) {
        resources.push(`.codepunk/${name}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        resources.push(`.codepunk/${name}`);
      }
    }
  }
  if (options.includeSkills !== false) {
    for (const name of TRUST_REQUIRING_DIRECTORIES) {
      const candidate = path.join(projectDir, name);
      try {
        const stat = await fs.lstat(candidate);
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          resources.push(`.codepunk/${name}`);
          continue;
        }
        if (await directoryHasEntries(candidate)) {
          resources.push(`.codepunk/${name}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          resources.push(`.codepunk/${name}`);
        }
      }
    }
  }
  if (options.includeInstructions !== false) {
    resources.push(
      ...(await projectInstructionFiles(normalizedRoot, normalizedCwd)),
    );
  }
  return resources;
}

export function workspaceTrustResourceKind(
  resource: string,
): WorkspaceTrustResourceKind {
  if (
    resource === ".mcp.json" ||
    resource.endsWith("/.mcp.json") ||
    resource.endsWith("/config.toml") ||
    resource.endsWith("/hooks.toml") ||
    resource.endsWith("/local.toml") ||
    resource.endsWith("/mcp.toml") ||
    resource.endsWith("/mcp.json")
  ) {
    return "config";
  }
  if (resource.endsWith("/agents") || resource.endsWith("/commands")) {
    return "config";
  }
  if (resource.endsWith("/policy.toml")) {
    return "policy";
  }
  if (resource.endsWith("/skills")) {
    return "skills";
  }
  return "instructions";
}

interface PreviewState {
  entries: number;
  bytes: number;
  truncated: boolean;
}

interface PreviewEntry {
  type: WorkspaceTrustResourceType;
  bytes: number | null;
  sha256: string | null;
  truncated: boolean;
  reason?: "unreadable" | "symlink-ancestor";
}

function unreadableEntry(
  type: WorkspaceTrustResourceType = "other",
): PreviewEntry {
  return {
    type,
    bytes: null,
    sha256: null,
    truncated: false,
    reason: "unreadable",
  };
}

/**
 * Returns the first path component between `root` and `resource` that is a
 * symbolic link, if any. A resource reached through a linked directory would
 * otherwise be read from outside the checkout, because lexical containment
 * checks cannot see the link.
 */
async function symlinkInPath(
  root: string,
  resource: string,
): Promise<string | null> {
  let current = root;
  for (const segment of resource.split("/")) {
    if (segment.length === 0) {
      continue;
    }
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        return current;
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function previewFile(
  absolute: string,
  size: number,
  state: PreviewState,
): Promise<PreviewEntry> {
  const remaining = Math.max(0, PREVIEW_MAX_BYTES - state.bytes);
  const readBytes = Math.min(size, remaining);
  let content = Buffer.alloc(0);
  if (readBytes > 0) {
    let handle;
    try {
      // O_NOFOLLOW closes the lstat-to-open window where the file could be
      // replaced with a symlink pointing outside the workspace.
      handle = await fs.open(absolute, fsConstants.O_RDONLY | NOFOLLOW);
    } catch {
      return unreadableEntry("other");
    }
    try {
      const buffer = Buffer.alloc(readBytes);
      const result = await handle.read(buffer, 0, readBytes, 0);
      content = buffer.subarray(0, result.bytesRead);
    } finally {
      await handle.close();
    }
  }
  state.bytes += content.length;
  const truncated = size > content.length;
  if (truncated) {
    state.truncated = true;
  }
  return {
    type: "file",
    bytes: size,
    sha256: sha256Value({
      type: "file",
      size,
      content: content.toString("base64"),
      truncated,
    }),
    truncated,
  };
}

async function previewEntry(
  absolute: string,
  state: PreviewState,
): Promise<PreviewEntry> {
  let stat;
  try {
    stat = await fs.lstat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        type: "missing",
        bytes: null,
        sha256: null,
        truncated: false,
      };
    }
    return unreadableEntry();
  }
  if (stat.isSymbolicLink()) {
    let target: string;
    try {
      target = await fs.readlink(absolute);
    } catch {
      return unreadableEntry("symlink");
    }
    return {
      type: "symlink",
      bytes: null,
      sha256: sha256Value({ type: "symlink", target }),
      truncated: false,
    };
  }
  if (stat.isFile()) {
    return previewFile(absolute, stat.size, state);
  }
  if (!stat.isDirectory()) {
    return {
      type: "other",
      bytes: null,
      sha256: null,
      truncated: false,
    };
  }
  const entries: Array<{ name: string; entry: PreviewEntry }> = [];
  const names: string[] = [];
  try {
    const directory = await fs.opendir(absolute);
    for await (const entry of directory) {
      names.push(entry.name);
      if (names.length > PREVIEW_MAX_ENTRIES) {
        state.truncated = true;
        break;
      }
    }
  } catch {
    return unreadableEntry("directory");
  }
  names.sort((left, right) => left.localeCompare(right));
  for (const name of names) {
    if (state.entries >= PREVIEW_MAX_ENTRIES) {
      state.truncated = true;
      break;
    }
    state.entries += 1;
    entries.push({
      name,
      entry: await previewEntry(path.join(absolute, name), state),
    });
  }
  if (entries.some((item) => item.entry.reason === "unreadable")) {
    // Reporting a numeric total here would read as "this directory is small"
    // even though part of it was never inspected.
    return unreadableEntry("directory");
  }
  return {
    type: "directory",
    bytes: entries.reduce((total, item) => total + (item.entry.bytes ?? 0), 0),
    sha256: sha256Value({
      type: "directory",
      entries,
      truncated: state.truncated,
    }),
    truncated: state.truncated,
  };
}

/**
 * Inspect each resource without following symlinks. The digest is a bounded
 * preview: files above 1 MiB and directories above 512 entries are marked
 * truncated, so an untrusted checkout cannot make trust startup read an
 * unbounded amount of data.
 */
export async function previewWorkspaceTrustResources(
  root: string,
  cwd: string = root,
  options: {
    includeSkills?: boolean;
    includeInstructions?: boolean;
  } = {},
): Promise<WorkspaceTrustResourcePreview[]> {
  const normalizedRoot = normalizeAbsolute(root);
  const resources = await findTrustRequiringProjectResources(
    normalizedRoot,
    cwd,
    options,
  );
  const previews: WorkspaceTrustResourcePreview[] = [];
  for (const resource of resources) {
    const absolute = path.join(normalizedRoot, resource);
    if (!isInsidePath(normalizedRoot, absolute)) {
      throw new Error(`trust resource escapes the workspace root: ${resource}`);
    }
    const linked = await symlinkInPath(normalizedRoot, resource);
    if (linked !== null) {
      let target: string | null = null;
      try {
        target = await fs.readlink(linked);
      } catch {
        target = null;
      }
      previews.push({
        path: resource,
        kind: workspaceTrustResourceKind(resource),
        type: "symlink",
        bytes: null,
        sha256:
          target === null ? null : sha256Value({ type: "symlink", target }),
        truncated: false,
        reason: "symlink-ancestor",
      });
      continue;
    }
    const state: PreviewState = {
      entries: 1,
      bytes: 0,
      truncated: false,
    };
    let entry: PreviewEntry;
    try {
      entry = await previewEntry(absolute, state);
    } catch {
      entry = unreadableEntry();
    }
    previews.push({
      path: resource,
      kind: workspaceTrustResourceKind(resource),
      ...entry,
    });
  }
  return previews;
}

export function formatWorkspaceTrustResourcePreview(
  preview: WorkspaceTrustResourcePreview,
  options: { compactDigest?: boolean } = {},
): string {
  const facts = [
    preview.type,
    preview.bytes === null ? null : `${preview.bytes} B`,
    preview.truncated ? "truncated" : null,
  ].filter((fact): fact is string => fact !== null);
  const lines = [`  [${preview.kind}] ${preview.path} (${facts.join(", ")})`];
  if (preview.sha256 !== null) {
    lines.push(
      `    ${
        options.compactDigest === true
          ? `${preview.sha256.slice(0, 19)}\u2026`
          : preview.sha256
      }`,
    );
  }
  if (preview.reason !== undefined) {
    lines.push(`    ${preview.reason}`);
  }
  return lines.join("\n");
}

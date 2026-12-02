import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WINDOWS_PRIVATE_SIDS = new Set(["S-1-5-18", "S-1-5-32-544"]);

/**
 * Resolve a Windows system tool without searching `PATH`. Git for Windows and
 * MSYS2 ship their own `whoami`, which precedes `System32` on many machines
 * and rejects the Windows `/user` argument.
 */
function windowsSystemExecutable(name: string): string {
  const systemRoot =
    process.env["SystemRoot"] ?? process.env["windir"] ?? "C:\\Windows";
  const candidate = path.win32.join(systemRoot, "System32", name);
  return existsSync(candidate) ? candidate : name;
}

interface WindowsPrivateAclOptions {
  directory: boolean;
  allowInheritedFromVerifiedParent?: boolean;
}

function windowsAce(sid: string, options: WindowsPrivateAclOptions): string {
  return options.directory ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;
}

interface WindowsIdentity {
  sid: string;
  name: string;
}

let cachedWindowsIdentityPromise: Promise<WindowsIdentity> | null = null;

async function resolveWindowsIdentityUncached(): Promise<WindowsIdentity> {
  const { stdout } = await execFileAsync(
    windowsSystemExecutable("whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { windowsHide: true },
  );
  const line = stdout.trim().split(/\r?\n/u)[0] ?? "";
  const match = /^"([^"]*)","([^"]+)"/u.exec(line);
  if (match === null) {
    throw new Error("cannot resolve the current Windows user SID");
  }
  return {
    name: match[1]!.trim(),
    sid: match[2]!.toUpperCase(),
  };
}

function currentWindowsIdentity(): Promise<WindowsIdentity> {
  if (cachedWindowsIdentityPromise === null) {
    cachedWindowsIdentityPromise = resolveWindowsIdentityUncached().catch(
      (error) => {
        cachedWindowsIdentityPromise = null;
        throw error;
      },
    );
  }
  return cachedWindowsIdentityPromise;
}

async function icacls(
  target: string,
  args: readonly string[],
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(
      windowsSystemExecutable("icacls.exe"),
      [target, ...args],
      { windowsHide: true },
    );
    return stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`icacls failed for ${target}: ${detail}`, {
      cause: error,
    });
  }
}

interface ParsedWindowsAce {
  identity: string;
  inherited: boolean;
  deny: boolean;
  oi: boolean;
  ci: boolean;
  full: boolean;
}

function parseSingleAceLine(line: string): ParsedWindowsAce | null {
  const match = /^(.*?):((?:\([^)]*\))*)\(([^)]*)\)$/u.exec(line);
  if (match === null) {
    return null;
  }
  const flags = (match[2] ?? "").toUpperCase();
  const rights = match[3]!.toUpperCase();
  return {
    identity: match[1]!.trim(),
    inherited: flags.includes("(I)"),
    deny: flags.includes("(DENY)") || rights === "N",
    oi: flags.includes("(OI)"),
    ci: flags.includes("(CI)"),
    full: rights === "F",
  };
}

function parseAclEntries(output: string, target: string): ParsedWindowsAce[] {
  const entries: ParsedWindowsAce[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (/^(?:Successfully processed|Mandatory Label)/iu.test(line)) {
      continue;
    }
    if (line.toLowerCase().startsWith(target.toLowerCase())) {
      line = line.slice(target.length).trim();
    }
    const parsed = parseSingleAceLine(line);
    if (parsed !== null) {
      entries.push(parsed);
    }
  }
  return entries;
}

function parseMultiTargetAclEntries(
  output: string,
  targets: readonly string[],
): Map<string, ParsedWindowsAce[]> {
  const result = new Map<string, ParsedWindowsAce[]>();
  const targetLookup = targets.map((target) => ({
    key: target,
    prefix: `${target.toLowerCase()} `,
  }));
  let currentKey: string | null = null;
  for (const rawLine of output.split(/\r?\n/u)) {
    if (rawLine.trim().length === 0) {
      currentKey = null;
      continue;
    }
    if (/^(?:Successfully processed|Mandatory Label)/iu.test(rawLine.trim())) {
      currentKey = null;
      continue;
    }
    if (/^\s/u.test(rawLine)) {
      if (currentKey === null) {
        continue;
      }
      const parsed = parseSingleAceLine(rawLine.trim());
      if (parsed !== null) {
        result.get(currentKey)!.push(parsed);
      }
      continue;
    }
    const lower = rawLine.toLowerCase();
    const matched = targetLookup.find((item) => lower.startsWith(item.prefix));
    if (matched === undefined) {
      currentKey = null;
      continue;
    }
    currentKey = matched.key;
    const list: ParsedWindowsAce[] = [];
    const parsed = parseSingleAceLine(rawLine.slice(matched.key.length).trim());
    if (parsed !== null) {
      list.push(parsed);
    }
    result.set(currentKey, list);
  }
  return result;
}

function isCurrentWindowsUser(
  identity: string,
  currentSid: string,
  currentName: string,
): boolean {
  const normalized = identity.replace(/^\*/u, "").toUpperCase();
  if (normalized === currentSid) {
    return true;
  }
  return (
    currentName.length > 0 &&
    identity.toLowerCase() === currentName.toLowerCase()
  );
}

function trustedWindowsPrincipal(
  identity: string,
  currentSid: string,
  currentName: string,
): boolean {
  const normalized = identity.replace(/^\*/u, "").toUpperCase();
  if (normalized === currentSid || WINDOWS_PRIVATE_SIDS.has(normalized)) {
    return true;
  }
  const lower = identity.toLowerCase();
  const current = currentName.toLowerCase();
  return (
    lower === "nt authority\\system" ||
    lower === "builtin\\administrators" ||
    (current.length > 0 && lower === current)
  );
}

function isWindowsPrivateAclCompliant(
  entries: readonly ParsedWindowsAce[],
  currentSid: string,
  currentName: string,
  options: WindowsPrivateAclOptions,
): boolean {
  if (entries.length === 0) {
    return false;
  }
  let ownerHasRequiredGrant = false;
  for (const entry of entries) {
    const trusted = trustedWindowsPrincipal(
      entry.identity,
      currentSid,
      currentName,
    );
    if (entry.deny) {
      // Explicit deny ACEs on non-trusted principals (for example the srt
      // sandbox user deny ACE on `~/.codepunk`) only restrict access further
      // and must not trigger an ACL rewrite; deny ACEs on trusted principals
      // are never compliant.
      if (trusted) {
        return false;
      }
      continue;
    }
    if (!trusted) {
      return false;
    }
    if (
      options.directory &&
      entry.inherited &&
      options.allowInheritedFromVerifiedParent !== true
    ) {
      return false;
    }
    if (isCurrentWindowsUser(entry.identity, currentSid, currentName)) {
      if (options.directory) {
        if (entry.full && entry.oi && entry.ci) {
          ownerHasRequiredGrant = true;
        }
      } else if (entry.full) {
        ownerHasRequiredGrant = true;
      }
    }
  }
  return ownerHasRequiredGrant;
}

const MAX_STAMPED_CACHE_ENTRIES = 4_096;
const verifiedWindowsAclOutputs = new Map<string, string>();

function windowsAclCacheKey(target: string): string {
  return path.win32.resolve(target).toLowerCase();
}

function rememberWindowsAclOutput(target: string, output: string): void {
  if (verifiedWindowsAclOutputs.size >= MAX_STAMPED_CACHE_ENTRIES) {
    verifiedWindowsAclOutputs.clear();
  }
  verifiedWindowsAclOutputs.set(windowsAclCacheKey(target), output);
}

/** @internal Reuse an already-inspected Windows DACL printout from this process. */
export function getCachedWindowsAclOutput(target: string): string | undefined {
  return verifiedWindowsAclOutputs.get(windowsAclCacheKey(target));
}

/** @internal Drop cached Windows DACL output after an external ACL mutation. */
export function invalidateWindowsAclCache(target: string): void {
  verifiedWindowsAclOutputs.delete(windowsAclCacheKey(target));
}

/**
 * Replace the DACL with exactly the current user, SYSTEM, and
 * Administrators (preserving non-trusted explicit deny ACEs such as the srt
 * sandbox user deny ACE). Inspect the existing DACL first in parallel with
 * user identity resolution so already-private directories and files return
 * in a single round-trip.
 */
async function ensureWindowsPrivateAcl(
  target: string,
  options: WindowsPrivateAclOptions,
  preloaded?: { identity: WindowsIdentity; initialOutput: string },
): Promise<boolean> {
  const resolved =
    preloaded !== undefined
      ? preloaded
      : await Promise.all([currentWindowsIdentity(), icacls(target, [])]).then(
          ([resolvedIdentity, output]) => ({
            identity: resolvedIdentity,
            initialOutput: output,
          }),
        );
  const { identity, initialOutput } = resolved;
  const { sid, name } = identity;
  const initialEntries = parseAclEntries(initialOutput, target);
  if (isWindowsPrivateAclCompliant(initialEntries, sid, name, options)) {
    rememberWindowsAclOutput(target, initialOutput);
    return false;
  }
  invalidateWindowsAclCache(target);
  const explicitForeignGrants = new Set(
    initialEntries
      .filter(
        (entry) =>
          !entry.inherited &&
          !entry.deny &&
          !trustedWindowsPrincipal(entry.identity, sid, name),
      )
      .map((entry) => entry.identity),
  );
  const trustedDenies = new Set(
    initialEntries
      .filter(
        (entry) =>
          !entry.inherited &&
          entry.deny &&
          trustedWindowsPrincipal(entry.identity, sid, name),
      )
      .map((entry) => entry.identity),
  );
  if (explicitForeignGrants.size > 0 || trustedDenies.size > 0) {
    await icacls(target, ["/inheritance:r"]);
    for (const foreignIdentity of explicitForeignGrants) {
      try {
        await icacls(target, ["/remove:g", foreignIdentity]);
      } catch {
        // Verification below fails if the ACE is still present.
      }
    }
    for (const deniedIdentity of trustedDenies) {
      try {
        await icacls(target, ["/remove:d", deniedIdentity]);
      } catch {
        // A missing deny ACE is not an error.
      }
    }
    await icacls(target, [
      "/grant:r",
      windowsAce(sid, options),
      "/grant:r",
      windowsAce("S-1-5-18", options),
      "/grant:r",
      windowsAce("S-1-5-32-544", options),
    ]);
  } else {
    await icacls(target, [
      "/inheritance:r",
      "/grant:r",
      windowsAce(sid, options),
      "/grant:r",
      windowsAce("S-1-5-18", options),
      "/grant:r",
      windowsAce("S-1-5-32-544", options),
    ]);
  }
  const verified = await icacls(target, []);
  const foreign = parseAclEntries(verified, target)
    .filter((entry) => !entry.deny)
    .map((entry) => entry.identity)
    .filter(
      (entryIdentity) => !trustedWindowsPrincipal(entryIdentity, sid, name),
    );
  if (foreign.length > 0) {
    throw new Error(
      `private ACL still grants ${[...new Set(foreign)].join(", ")} on ${target}`,
    );
  }
  rememberWindowsAclOutput(target, verified);
  return true;
}

/**
 * Paths already stamped private in this process. A stamp costs several
 * `icacls`/`whoami` process spawns, and state writes re-touch the same
 * paths constantly; re-stamping the exact path and mode is redundant
 * because the verified stamp ran earlier in this process.
 */
const stampedPrivateDirs = new Set<string>();
const stampedPrivateFiles = new Set<string>();

function rememberStampedPath(cache: Set<string>, key: string): void {
  if (cache.size >= MAX_STAMPED_CACHE_ENTRIES) {
    cache.clear();
  }
  cache.add(key);
}

/** @internal Exposed for leak regression checks. */
export function stampedPrivateFileCacheSize(): number {
  return stampedPrivateFiles.size;
}

async function tryCreateUnderVerifiedPrivateParent(
  directory: string,
): Promise<boolean> {
  if (
    process.platform !== "win32" ||
    !stampedPrivateDirs.has(path.dirname(directory))
  ) {
    return false;
  }
  try {
    await fs.mkdir(directory, { mode: 0o700 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    return false;
  }
}

export async function ensurePrivateDir(directory: string): Promise<void> {
  if (stampedPrivateDirs.has(directory)) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    return;
  }
  if (await tryCreateUnderVerifiedPrivateParent(directory)) {
    rememberStampedPath(stampedPrivateDirs, directory);
    return;
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await ensureWindowsPrivateAcl(directory, { directory: true });
    rememberStampedPath(stampedPrivateDirs, directory);
    return;
  }
  try {
    await fs.chmod(directory, 0o700);
  } catch {
    // The directory may live on a filesystem without POSIX mode support.
  }
  rememberStampedPath(stampedPrivateDirs, directory);
}

/**
 * Ensure a parent directory and its direct child directories are private.
 * On Windows, inspects user identity, parent DACL, and direct children via
 * `icacls <parent>\*` in a single parallel wave instead of serializing
 * subprocesses.
 */
export async function ensurePrivateDirs(
  parentDir: string,
  childDirs: readonly string[],
): Promise<void> {
  if (process.platform !== "win32") {
    await ensurePrivateDir(parentDir);
    await Promise.all(childDirs.map((dir) => ensurePrivateDir(dir)));
    return;
  }
  const directCandidates: string[] = [];
  const otherChildren: string[] = [];
  for (const dir of childDirs) {
    if (stampedPrivateDirs.has(dir)) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      continue;
    }
    if (path.dirname(dir) === parentDir) {
      directCandidates.push(dir);
    } else {
      otherChildren.push(dir);
    }
  }
  let preloadedBatchOutput: string | null = null;
  let resolvedIdentity: WindowsIdentity | null = null;
  if (stampedPrivateDirs.has(parentDir)) {
    await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  } else if (await tryCreateUnderVerifiedPrivateParent(parentDir)) {
    rememberStampedPath(stampedPrivateDirs, parentDir);
  } else {
    await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
    if (directCandidates.length > 0) {
      const [identity, parentOutput, batchOutput] = await Promise.all([
        currentWindowsIdentity(),
        icacls(parentDir, []),
        icacls(path.join(parentDir, "*"), []).catch(() => null),
      ]);
      resolvedIdentity = identity;
      const repairedParent = await ensureWindowsPrivateAcl(
        parentDir,
        { directory: true },
        { identity, initialOutput: parentOutput },
      );
      rememberStampedPath(stampedPrivateDirs, parentDir);
      // If the parent DACL was repaired, re-inspect children below since
      // inherited ACEs on existing children may have changed.
      preloadedBatchOutput = repairedParent ? null : batchOutput;
    } else {
      await ensureWindowsPrivateAcl(parentDir, { directory: true });
      rememberStampedPath(stampedPrivateDirs, parentDir);
    }
  }
  const existingDirectChildren: string[] = [];
  for (const dir of directCandidates) {
    if (await tryCreateUnderVerifiedPrivateParent(dir)) {
      rememberStampedPath(stampedPrivateDirs, dir);
      continue;
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    existingDirectChildren.push(dir);
  }
  if (existingDirectChildren.length > 0) {
    const identity = resolvedIdentity ?? (await currentWindowsIdentity());
    const { sid, name } = identity;
    let parsedMap = new Map<string, ParsedWindowsAce[]>();
    try {
      const batchOutput =
        preloadedBatchOutput ?? (await icacls(path.join(parentDir, "*"), []));
      parsedMap = parseMultiTargetAclEntries(
        batchOutput,
        existingDirectChildren,
      );
    } catch {
      // Fall back to per-directory inspection below.
    }
    const needsStamp: string[] = [];
    for (const dir of existingDirectChildren) {
      const entries = parsedMap.get(dir);
      if (
        entries !== undefined &&
        isWindowsPrivateAclCompliant(entries, sid, name, {
          directory: true,
          allowInheritedFromVerifiedParent: true,
        })
      ) {
        rememberStampedPath(stampedPrivateDirs, dir);
      } else {
        needsStamp.push(dir);
      }
    }
    if (needsStamp.length > 0) {
      await Promise.all(
        needsStamp.map(async (dir) => {
          await ensureWindowsPrivateAcl(dir, {
            directory: true,
            allowInheritedFromVerifiedParent: true,
          });
          rememberStampedPath(stampedPrivateDirs, dir);
        }),
      );
    }
  }
  if (otherChildren.length > 0) {
    await Promise.all(otherChildren.map((dir) => ensurePrivateDir(dir)));
  }
}

async function stampPrivateFile(filePath: string, mode: number): Promise<void> {
  if (process.platform !== "win32") {
    try {
      await fs.chmod(filePath, mode);
    } catch {
      // The file may live on a filesystem without POSIX mode support.
    }
    return;
  }
  await ensureWindowsPrivateAcl(filePath, { directory: false });
}

export async function ensurePrivateFile(
  filePath: string,
  mode = 0o600,
): Promise<void> {
  const key = `${filePath}\0${mode}`;
  if (stampedPrivateFiles.has(key)) {
    return;
  }
  await stampPrivateFile(filePath, mode);
  rememberStampedPath(stampedPrivateFiles, key);
}

const V9FS_SUPER_MAGIC = 0x01021997;
const FUSE_SUPER_MAGIC = 0x65735546;

/**
 * Windows and WSL's synthetic mounts report owner and mode bits that do not
 * describe the real access policy. Only enforce POSIX owner/mode checks when
 * the filesystem can supply those bits.
 */
export async function posixMetadataIsReliable(
  target: string,
): Promise<boolean> {
  if (process.platform === "win32") {
    return false;
  }
  try {
    const stats = await fs.statfs(target);
    if (stats.type === V9FS_SUPER_MAGIC) {
      return false;
    }
    if (
      stats.type === FUSE_SUPER_MAGIC &&
      process.env["WSL_DISTRO_NAME"] !== undefined
    ) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

async function removeTemp(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch {
    // The temp file may already have been renamed or never created.
  }
}

export async function atomicWriteFile(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  await atomicWriteBytes(filePath, Buffer.from(content, "utf8"), mode);
}

export interface AtomicWriteOptions {
  /**
   * Set false only when restoring a file owned by the user's workspace.
   * On Windows the private ACL is skipped because a sandbox can attach
   * capability SIDs to the checkout that this process cannot remove; the
   * restored file inherits its directory's ACL like any other file write.
   * POSIX mode handling is unchanged so private state writes keep the same
   * permissions on every platform.
   */
  privateAcl?: boolean;
}

export async function atomicWriteBytes(
  filePath: string,
  content: Uint8Array,
  mode = 0o600,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const directory = path.dirname(filePath);
  const enforcePrivateAcl =
    options.privateAcl !== false || process.platform !== "win32";
  if (enforcePrivateAcl) {
    await ensurePrivateDir(directory);
  } else {
    await fs.mkdir(directory, { recursive: true });
  }
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let lastError: unknown;
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        handle = await fs.open(tempPath, "wx", mode);
        await handle.writeFile(content);
        await handle.sync();
        await handle.close();
        handle = undefined;
        const privateFile = enforcePrivateAcl && (mode & 0o077) === 0;
        const fileKey = `${filePath}\0${mode}`;
        const inheritsVerifiedPrivateDir =
          process.platform === "win32" && stampedPrivateDirs.has(directory);
        if (privateFile && !inheritsVerifiedPrivateDir) {
          await stampPrivateFile(tempPath, mode);
        }
        await fs.rename(tempPath, filePath);
        if (privateFile) {
          if (process.platform === "win32") {
            // Same-directory rename preserves tempPath's verified private DACL.
            rememberStampedPath(stampedPrivateFiles, fileKey);
          } else {
            await ensurePrivateFile(filePath, mode);
          }
        }
        return;
      } catch (error) {
        lastError = error;
        if (handle !== undefined) {
          await handle.close();
          handle = undefined;
        }
        await removeTemp(tempPath);
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EAGAIN") {
          throw error;
        }
        if (attempt === 3) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  } finally {
    if (handle !== undefined) {
      await handle.close();
    }
  }
  throw lastError ?? new Error(`failed to atomically write ${filePath}`);
}

export async function appendFileSynced(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const dir = path.dirname(filePath);
  await ensurePrivateDir(dir);
  const fileKey = `${filePath}\0${mode}`;
  if (
    process.platform === "win32" &&
    !stampedPrivateFiles.has(fileKey) &&
    stampedPrivateDirs.has(dir)
  ) {
    try {
      const exclusive = await fs.open(filePath, "wx", mode);
      try {
        await exclusive.writeFile(content, "utf8");
        await exclusive.sync();
      } finally {
        await exclusive.close();
      }
      rememberStampedPath(stampedPrivateFiles, fileKey);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  const created = await fs.open(filePath, "a", mode);
  await created.close();
  await ensurePrivateFile(filePath, mode);
  const handle = await fs.open(filePath, "a", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value)}\n`);
}

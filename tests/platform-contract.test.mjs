import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { importCore, importSource } from "./support/core.mjs";
import { privateFileStatus, withTempDirectory } from "./support/helpers.mjs";

const core = await importCore();

test("text files are forced to LF on every checkout", async () => {
  const attributes = await fs.readFile(
    path.resolve(import.meta.dirname, "..", ".gitattributes"),
    "utf8",
  );
  assert.match(attributes, /^\* text=auto eol=lf$/mu);
});

test("sensitive path matching is case-insensitive", () => {
  const root = path.join(os.tmpdir(), "codepunk-sensitive-path");
  assert.equal(core.isSensitivePath(path.join(root, "notes.md")), false);
  assert.equal(core.isSensitivePath(path.join(root, "src", "index.ts")), false);
  assert.equal(core.isSensitivePath(path.join(root, ".ENV")), true);
  assert.equal(core.isSensitivePath(path.join(root, ".ENV.LOCAL")), true);
  assert.equal(core.isSensitivePath(path.join(root, ".SSH", "config")), true);
  assert.equal(core.isSensitivePath(path.join(root, "AUTH.JSON")), true);
  assert.equal(core.isSensitivePath(path.join(root, "ID_RSA")), true);
  assert.equal(
    core.isSensitivePath(
      path.join(root, "project", ".CODEPUNK", "config.toml"),
      undefined,
      path.join(root, "project"),
    ),
    true,
  );
  assert.equal(
    core.isSensitivePath(
      path.join(root, "PROJECT", ".CODEPUNK", "config.toml"),
      undefined,
      path.join(root, "project"),
    ),
    true,
  );
  assert.equal(
    core.isSensitivePath(
      path.join(root, "PROJECT", "notes", ".codepunk", "config.toml"),
      undefined,
      path.join(root, "project"),
    ),
    false,
  );
  assert.equal(
    core.isSensitivePath(
      path.join(root, "HOME", ".codepunk", "config.toml"),
      path.join(root, "home"),
    ),
    true,
  );
  assert.equal(core.isSensitivePath(path.join(root, ".ENV.EXAMPLE")), false);
  assert.equal(core.isSensitivePath(path.join(root, ".env.template")), true);
});

test(
  "private directories do not depend on PATH for Windows tools",
  { skip: process.platform !== "win32" ? "Windows-only ACLs" : false },
  async () => {
    const { ensurePrivateDir } = await importSource(
      "packages/core/src/platform/fs.ts",
    );
    await withTempDirectory("codepunk-private-", async (root) => {
      const emptyPath = path.join(root, "empty-path");
      const target = path.join(root, "state");
      await fs.mkdir(emptyPath);
      const originalPath = process.env.PATH;
      process.env.PATH = emptyPath;
      try {
        await ensurePrivateDir(target);
      } finally {
        process.env.PATH = originalPath;
      }
      const status = await privateFileStatus(target);
      assert.equal(status.ok, true, status.detail);
    });
  },
);

test("atomicWriteFile does not leak temporary paths into the private-file stamp cache", async () => {
  const { atomicWriteFile, stampedPrivateFileCacheSize } = await importSource(
    "packages/core/src/platform/fs.ts",
  );
  await withTempDirectory("codepunk-atomic-cache-", async (root) => {
    const target = path.join(root, "state.json");
    await atomicWriteFile(target, '{"step":0}\n', 0o600);
    const afterFirst = stampedPrivateFileCacheSize();
    for (let step = 1; step <= 25; step += 1) {
      await atomicWriteFile(target, `{"step":${step}}\n`, 0o600);
    }
    const afterMany = stampedPrivateFileCacheSize();
    assert.equal(afterMany, afterFirst);
    const status = await privateFileStatus(target);
    assert.equal(status.ok, true, status.detail);
  });
});

test(
  "Windows private ACL fast path repairs directories with foreign principals",
  { skip: process.platform !== "win32" ? "Windows-only ACLs" : false },
  async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { ensurePrivateDir } = await importSource(
      "packages/core/src/platform/fs.ts",
    );
    await withTempDirectory("codepunk-acl-repair-", async (root) => {
      const target = path.join(root, "private-dir");
      await fs.mkdir(target);
      await execFileAsync(
        path.win32.join(
          process.env["SystemRoot"] ?? "C:\\Windows",
          "System32",
          "icacls.exe",
        ),
        [target, "/grant", "*S-1-5-32-545:(OI)(CI)R"],
        { windowsHide: true },
      );
      const before = await privateFileStatus(target);
      assert.equal(before.ok, false, "negative control must have foreign ACE");
      await ensurePrivateDir(target);
      const after = await privateFileStatus(target);
      assert.equal(after.ok, true, after.detail);
    });
  },
);

test(
  "Windows private ACL fast path preserves explicit foreign deny ACEs without stripping",
  { skip: process.platform !== "win32" ? "Windows-only ACLs" : false },
  async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execFileAsync = promisify(execFile);
    const { ensurePrivateDir, getCachedWindowsAclOutput } = await importSource(
      "packages/core/src/platform/fs.ts",
    );
    const icaclsExe = path.win32.join(
      process.env["SystemRoot"] ?? "C:\\Windows",
      "System32",
      "icacls.exe",
    );
    await withTempDirectory("codepunk-acl-deny-", async (root) => {
      const target = path.join(root, "private-home");
      await ensurePrivateDir(target);
      // Add an explicit deny ACE for Guests (S-1-5-32-546), analogous to the
      // srt-sandbox deny ACE installed by protectWindowsCodepunkHome.
      await execFileAsync(
        icaclsExe,
        [target, "/deny", "*S-1-5-32-546:(OI)(CI)(F)"],
        {
          windowsHide: true,
        },
      );
      // Negative control: also test in a fresh sub-path that isn't in
      // stampedPrivateDirs yet by inspecting a sibling directory.
      const freshTarget = path.join(root, "private-home-fresh");
      await fs.mkdir(freshTarget);
      await execFileAsync(icaclsExe, [freshTarget, "/inheritance:r"], {
        windowsHide: true,
      });
      const whoami = await execFileAsync(
        path.win32.join(
          process.env["SystemRoot"] ?? "C:\\Windows",
          "System32",
          "whoami.exe",
        ),
        ["/user", "/fo", "csv", "/nh"],
        { windowsHide: true },
      );
      const userSid = /^"[^"]*","([^"]+)"/u.exec(whoami.stdout.trim())?.[1];
      assert.ok(userSid, "expected current user SID");
      await execFileAsync(
        icaclsExe,
        [
          freshTarget,
          "/grant:r",
          `*${userSid}:(OI)(CI)F`,
          "/grant:r",
          "*S-1-5-18:(OI)(CI)F",
          "/grant:r",
          "*S-1-5-32-544:(OI)(CI)F",
          "/deny",
          "*S-1-5-32-546:(OI)(CI)(F)",
        ],
        { windowsHide: true },
      );
      await ensurePrivateDir(freshTarget);
      const cached = getCachedWindowsAclOutput(freshTarget);
      assert.ok(cached !== undefined && cached.includes("(N)"), cached);
      const { stdout } = await execFileAsync(icaclsExe, [freshTarget], {
        windowsHide: true,
      });
      assert.match(stdout, /\(OI\)\(CI\)\(N\)/u);
    });
  },
);

test("findDeliveryRoot handles incomplete .git directories and linked .git worktree files", async () => {
  const { findDeliveryRoot } = await importSource(
    "packages/core/src/platform/paths.ts",
  );
  await withTempDirectory("codepunk-git-root-fast-", async (root) => {
    const emptyGitRepo = path.join(root, "incomplete");
    await fs.mkdir(path.join(emptyGitRepo, ".git"), { recursive: true });
    const incomplete = await findDeliveryRoot(emptyGitRepo);
    assert.equal(incomplete.isGitRepository, false);
    assert.equal(incomplete.deliveryRoot, await fs.realpath(emptyGitRepo));

    const realGitDir = path.join(root, "main-git-dir");
    await fs.mkdir(realGitDir, { recursive: true });
    await fs.writeFile(
      path.join(realGitDir, "HEAD"),
      "ref: refs/heads/main\n",
      "utf8",
    );
    const worktreeDir = path.join(root, "linked-worktree");
    const nested = path.join(worktreeDir, "src", "nested");
    await fs.mkdir(nested, { recursive: true });
    await fs.writeFile(
      path.join(worktreeDir, ".git"),
      `gitdir: ${realGitDir}\n`,
      "utf8",
    );
    const found = await findDeliveryRoot(nested);
    assert.equal(found.isGitRepository, true);
    assert.equal(found.deliveryRoot, await fs.realpath(worktreeDir));
  });
});

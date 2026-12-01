import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { importCore, importSource, TESTS_DIR } from "./support/core.mjs";
import {
  readFakeEnv,
  writeFakeExecutable,
} from "./support/fake-executable.mjs";
import {
  windowsSrtSkipReason,
  withSandboxTempDirectory,
} from "./support/helpers.mjs";

const core = await importCore();
const sandboxModule = await importSource(
  "packages/core/src/security/sandbox/index.ts",
);
const execFileAsync = promisify(execFile);
const POSIX_SRT_SKIP =
  process.platform === "win32"
    ? "the assertion uses POSIX shell commands and paths"
    : false;
const WINDOWS_SRT_SKIP = await windowsSrtSkipReason(core);
const REAL_SRT_SKIP = await (async () => {
  if (!sandboxModule.SandboxManager.isSupportedPlatform()) {
    return "the host platform cannot initialize the real srt manager";
  }
  const dependencies =
    await sandboxModule.SandboxManager.checkDependenciesAsync();
  return dependencies.errors.length > 0
    ? `real srt dependencies are unavailable: ${dependencies.errors.join("; ")}`
    : false;
})();
const WINDOWS_HOME_PROTECTION_NOOP = async () => {};

async function setup() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "codepunk-sandbox-")),
  );
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const writable = path.join(project, "writable");
  await fs.mkdir(path.join(project, ".codepunk"), { recursive: true });
  await fs.mkdir(writable, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(
    path.join(project, ".codepunk", "policy.toml"),
    "protected\n",
  );
  return { root, home, project, writable };
}

test("concurrent deferred sandbox closes share one close operation", async () => {
  const provider = {
    sandboxed: true,
    descriptor: { backend: "srt", version: "test", profile_sha256: null },
    closeCalls: 0,
    closeCallsDuringClose: 0,
    closeFinished: false,
    async close() {
      this.closeCalls += 1;
      this.closeCallsDuringClose = this.closeCalls;
      this.closeFinished = true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
  const deferred = new sandboxModule.DeferredSandbox(Promise.resolve(provider));
  const firstClose = deferred.close();
  await deferred.close();
  assert.equal(provider.closeCallsDuringClose, 1);
  await Promise.all([firstClose, deferred.close()]);
  assert.equal(provider.closeCalls, 1);
  assert.equal(provider.closeFinished, true);
});

test("closing a pending deferred sandbox returns before readiness", async () => {
  const provider = {
    sandboxed: true,
    descriptor: { backend: "srt", version: "test", profile_sha256: null },
    closeCalls: 0,
    async close() {
      this.closeCalls += 1;
    },
  };
  let resolveReady;
  const deferred = new sandboxModule.DeferredSandbox(
    new Promise((resolve) => {
      resolveReady = resolve;
    }),
  );
  await deferred.close();
  assert.equal(provider.closeCalls, 0);
  resolveReady(provider);
  await deferred.close();
  assert.equal(provider.closeCalls, 1);
});

test("a deferred sandbox that never resolves rejects shell execution", async () => {
  const failed = new sandboxModule.DeferredSandbox(Promise.resolve(null));
  await assert.rejects(
    failed.execCommand("printf must-not-run", process.cwd()),
    /srt sandbox is not ready; shell tools are disabled/u,
  );
  const closed = new sandboxModule.DeferredSandbox(Promise.resolve(null));
  await closed.close();
  await assert.rejects(
    closed.execCommand("printf must-not-run", process.cwd()),
    /srt provider is closed/u,
  );
});

test("missing srt dependencies disable execution", async () => {
  const input = {
    cwd: "/workspace",
    workspaceRoot: "/workspace",
    deliveryRoot: "/workspace",
    codepunkHome: "/srv/codepunk-home",
    writeSet: ["."],
  };
  await assert.rejects(
    core.SrtSandbox.create(input, {
      manager: {
        isSupportedPlatform: () => false,
        checkDependencies: () => ({ errors: [], warnings: [] }),
        initialize: async () => {},
      },
    }),
    /does not support this platform/u,
  );
  await assert.rejects(
    core.SrtSandbox.create(input, {
      manager: {
        isSupportedPlatform: () => true,
        checkDependencies: () => ({
          errors: ["srt executable is missing"],
          warnings: [],
        }),
        initialize: async () => {},
      },
      platform: "linux",
    }),
    /dependency check failed/u,
  );
});

test(
  "a canceled sandbox initialization does not cancel another process",
  { skip: REAL_SRT_SKIP },
  async () => {
    const CHILD_TIMEOUT_MS = 30_000;
    const children = ["cancel", "survive"].map((role) => {
      const child = spawn(
        process.execPath,
        [path.join(TESTS_DIR, "sandbox-reset-child.mjs"), role],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let output = "";
      let stderr = "";
      const exited = new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          child.kill("SIGKILL");
          reject(
            new Error(
              `sandbox reset child ${role} did not exit within ${CHILD_TIMEOUT_MS}ms`,
            ),
          );
        }, CHILD_TIMEOUT_MS);
        child.stdout.on("data", (chunk) => {
          output += chunk;
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (code, signal) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });
      return {
        child,
        exited,
        output: () => `${output}${stderr}`,
        role,
      };
    });
    try {
      const results = await Promise.all(
        children.map(async (child) => {
          try {
            const { code, signal } = await child.exited;
            assert.equal(
              code,
              0,
              `child failed (${signal}): ${child.output()}`,
            );
            return JSON.parse(child.output());
          } catch (error) {
            return {
              child: child.role,
              error: `${String(error)}\n${child.output()}`,
            };
          }
        }),
      );
      const canceled = results[0];
      const survivor = results[1];
      if (canceled.error !== undefined || survivor.error !== undefined) {
        throw new Error(
          `concurrent reset children failed: ${JSON.stringify(results)}`,
        );
      }
      assert.ok(canceled.skipped !== undefined || canceled.canceled === true);
      assert.ok(
        survivor.skipped !== undefined || survivor.initialized === true,
      );
    } finally {
      for (const child of children) {
        if (child.child.exitCode === null && child.child.signalCode === null) {
          child.child.kill("SIGTERM");
        }
      }
    }
  },
);

test("windows initialization passes the vendored srt-win helper", async () => {
  const calls = [];
  let captured = null;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({
      errors: ["unexpected manager probe"],
      warnings: [],
    }),
    initialize: async (config) => {
      calls.push("initialize");
      captured = config;
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      windowsDependencyCheck: async (config) => {
        calls.push("check");
        captured = config;
        return { errors: [], warnings: [] };
      },
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    assert.deepEqual(calls, ["check", "initialize"]);
    assert.match(
      captured.windows.srtWin.path,
      /srt-win[\\/](?:x64|arm64)[\\/]srt-win\.exe$/u,
    );
    assert.equal(sandbox.descriptor.backend, "srt");
  } finally {
    await sandbox.close();
  }
});

test("windows dependency failures happen before initialization", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  await assert.rejects(
    core.SrtSandbox.create(
      {
        cwd: "C:\\workspace",
        workspaceRoot: "C:\\workspace",
        deliveryRoot: "C:\\workspace",
        codepunkHome: "C:\\codepunk-home",
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        windowsSrtWinPath: "C:\\runtime\\srt-win.exe",
        windowsDependencyCheck: async () => ({
          errors: ["Windows sandbox user is not provisioned"],
          warnings: [],
        }),
      },
    ),
    /srt dependency check failed: Windows sandbox user is not provisioned/u,
  );
  assert.equal(initialized, false);
});

test("windows refuses the user profile as a persistent write root", async () => {
  let checked = false;
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  await assert.rejects(
    core.SrtSandbox.create(
      {
        cwd: "C:\\Users\\probe",
        workspaceRoot: "C:\\Users\\probe",
        deliveryRoot: "C:\\Users\\probe",
        codepunkHome: "C:\\codepunk-home",
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        userHome: "C:\\Users\\probe",
        windowsDependencyCheck: async () => {
          checked = true;
          return { errors: [], warnings: [] };
        },
      },
    ),
    /refuses to grant persistent access to the user profile or a volume root/u,
  );
  assert.equal(checked, false);
  assert.equal(initialized, false);
});

test("windows refuses a volume root as a persistent write root", async () => {
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {},
    cleanupAfterCommand: () => {},
  };
  await assert.rejects(
    core.SrtSandbox.create(
      {
        cwd: "C:\\",
        workspaceRoot: "C:\\",
        deliveryRoot: "C:\\",
        codepunkHome: "C:\\codepunk-home",
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        userHome: "C:\\Users\\probe",
        windowsDependencyCheck: async () => ({
          errors: [],
          warnings: [],
        }),
      },
    ),
    /refuses to grant persistent access to the user profile or a volume root/u,
  );
});

test("windows refuses the user profile as a read-only sandbox root", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  await assert.rejects(
    core.SrtSandbox.create(
      {
        cwd: "C:\\Users\\probe",
        workspaceRoot: "C:\\Users\\probe",
        deliveryRoot: "C:\\Users\\probe",
        codepunkHome: "C:\\codepunk-home",
        writeSet: [],
        readOnly: true,
      },
      {
        manager,
        platform: "win32",
        userHome: "C:\\Users\\probe",
        windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      },
    ),
    /read-only.*user profile/u,
  );
  assert.equal(initialized, false);
});

test("windows still accepts a project beneath the user profile", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\Users\\probe\\projects\\demo",
      workspaceRoot: "C:\\Users\\probe\\projects\\demo",
      deliveryRoot: "C:\\Users\\probe\\projects\\demo",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      userHome: "C:\\Users\\probe",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    assert.equal(initialized, true);
  } finally {
    await sandbox.close();
  }
});

test("the user-profile write-root guard does not apply on POSIX", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "/home/probe",
      workspaceRoot: "/home/probe",
      deliveryRoot: "/home/probe",
      codepunkHome: "/srv/codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "linux",
      userHome: "/home/probe",
    },
  );
  try {
    assert.equal(initialized, true);
  } finally {
    await sandbox.close();
  }
});

test("the user-profile read-only root guard does not apply on POSIX", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "/home/probe",
      workspaceRoot: "/home/probe",
      deliveryRoot: "/home/probe",
      codepunkHome: "/srv/codepunk-home",
      writeSet: ["."],
      readOnly: true,
    },
    {
      manager,
      platform: "linux",
      userHome: "/home/probe",
    },
  );
  try {
    assert.equal(initialized, true);
  } finally {
    await sandbox.close();
  }
});

test("windows still accepts a project beneath the user profile in read-only mode", async () => {
  let initialized = false;
  let captured = null;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async (config) => {
      initialized = true;
      captured = config;
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\Users\\probe\\projects\\demo",
      workspaceRoot: "C:\\Users\\probe\\projects\\demo",
      deliveryRoot: "C:\\Users\\probe\\projects\\demo",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
      readOnly: true,
    },
    {
      manager,
      platform: "win32",
      userHome: "C:\\Users\\probe",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    assert.equal(initialized, true);
    assert.deepEqual(captured.filesystem.allowWrite, []);
  } finally {
    await sandbox.close();
  }
});

test("windows protects an out-of-root codepunk home instead of walking its parent", async () => {
  await withSandboxTempDirectory("codepunk-home-deny-", async (root) => {
    const project = path.join(root, "project");
    const codepunkHome = path.join(root, "home", ".codepunk");
    await fs.mkdir(project, { recursive: true });
    const protectedHomes = [];
    let captured = null;
    const manager = {
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ errors: [], warnings: [] }),
      initialize: async (config) => {
        captured = config;
      },
      cleanupAfterCommand: () => {},
    };
    const sandbox = await core.SrtSandbox.create(
      {
        cwd: project,
        workspaceRoot: project,
        deliveryRoot: project,
        codepunkHome,
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        windowsSrtWinPath: "C:\\srt-win.exe",
        windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
        protectWindowsCodepunkHome: async (home, srtWinPath) => {
          protectedHomes.push({ home, srtWinPath });
        },
      },
    );
    try {
      assert.deepEqual(protectedHomes, [
        { home: path.resolve(codepunkHome), srtWinPath: "C:\\srt-win.exe" },
      ]);
      const denyRead = captured.filesystem.denyRead.map((entry) =>
        path.resolve(entry),
      );
      const denyWrite = captured.filesystem.denyWrite.map((entry) =>
        path.resolve(entry),
      );
      assert.equal(denyRead.includes(path.resolve(codepunkHome)), false);
      assert.equal(denyWrite.includes(path.resolve(codepunkHome)), false);
      assert.ok(
        denyWrite.includes(path.resolve(path.join(project, ".codepunk"))),
      );
      assert.equal(
        denyWrite.includes(path.resolve(path.join(project, ".git"))),
        false,
      );
      assert.ok(
        denyWrite.includes(path.resolve(path.join(project, ".git", "config"))),
      );
      assert.ok(
        denyWrite.includes(path.resolve(path.join(project, ".git", "hooks"))),
      );
    } finally {
      await sandbox.close();
    }
  });
});

test("windows keeps a codepunk home inside the write root in the srt policy", async () => {
  await withSandboxTempDirectory("codepunk-home-inside-", async (root) => {
    const project = path.join(root, "project");
    const codepunkHome = path.join(project, ".codepunk-home");
    await fs.mkdir(codepunkHome, { recursive: true });
    let protectedHome = null;
    let captured = null;
    const manager = {
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ errors: [], warnings: [] }),
      initialize: async (config) => {
        captured = config;
      },
      cleanupAfterCommand: () => {},
    };
    const sandbox = await core.SrtSandbox.create(
      {
        cwd: project,
        workspaceRoot: project,
        deliveryRoot: project,
        codepunkHome,
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
        protectWindowsCodepunkHome: async (home) => {
          protectedHome = home;
        },
      },
    );
    try {
      assert.equal(protectedHome, null);
      const denyRead = captured.filesystem.denyRead.map((entry) =>
        path.resolve(entry),
      );
      const denyWrite = captured.filesystem.denyWrite.map((entry) =>
        path.resolve(entry),
      );
      assert.ok(denyRead.includes(path.resolve(codepunkHome)));
      assert.ok(denyWrite.includes(path.resolve(codepunkHome)));
    } finally {
      await sandbox.close();
    }
  });
});

test("the codepunk-home protection does not run on POSIX", async () => {
  await withSandboxTempDirectory("codepunk-home-posix-", async (root) => {
    const project = path.join(root, "project");
    const codepunkHome = path.join(root, "home", ".codepunk");
    await fs.mkdir(project, { recursive: true });
    let protectedHome = null;
    let captured = null;
    const manager = {
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ errors: [], warnings: [] }),
      initialize: async (config) => {
        captured = config;
      },
      cleanupAfterCommand: () => {},
    };
    const sandbox = await core.SrtSandbox.create(
      {
        cwd: project,
        workspaceRoot: project,
        deliveryRoot: project,
        codepunkHome,
        writeSet: ["."],
      },
      {
        manager,
        platform: "linux",
        protectWindowsCodepunkHome: async (home) => {
          protectedHome = home;
        },
      },
    );
    try {
      assert.equal(protectedHome, null);
      assert.ok(
        captured.filesystem.denyRead
          .map((entry) => path.resolve(entry))
          .includes(path.resolve(codepunkHome)),
      );
      assert.ok(
        captured.filesystem.denyWrite
          .map((entry) => path.resolve(entry))
          .includes(path.resolve(codepunkHome)),
      );
    } finally {
      await sandbox.close();
    }
  });
});

test("windows startup fails closed when codepunk-home protection fails", async () => {
  let initialized = false;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      initialized = true;
    },
    cleanupAfterCommand: () => {},
  };
  await assert.rejects(
    core.SrtSandbox.create(
      {
        cwd: "/workspace",
        workspaceRoot: "/workspace",
        deliveryRoot: "/workspace",
        codepunkHome: "/srv/codepunk-home",
        writeSet: ["."],
      },
      {
        manager,
        platform: "win32",
        windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
        protectWindowsCodepunkHome: async () => {
          throw new Error("icacls denied");
        },
      },
    ),
    /icacls denied/u,
  );
  assert.equal(initialized, false);
});

test("windows initialization retries a transient proxy port collision", async () => {
  let attempts = 0;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error(
          "listen EADDRINUSE: address already in use 127.0.0.1:60089",
        );
        error.code = "EADDRINUSE";
        throw error;
      }
    },
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    assert.equal(attempts, 3);
  } finally {
    await sandbox.close();
  }
});

test("windows probe checks dependencies without initialization", async () => {
  let initialized = false;
  let checked = false;
  const issue = await core.probeSrtSandbox(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager: {
        isSupportedPlatform: () => true,
        checkDependencies: () => ({
          errors: ["unexpected manager probe"],
          warnings: [],
        }),
        initialize: async () => {
          initialized = true;
        },
      },
      platform: "win32",
      windowsDependencyCheck: async () => {
        checked = true;
        return {
          errors: ["Windows sandbox user is not provisioned"],
          warnings: [],
        };
      },
    },
  );
  assert.equal(checked, true);
  assert.equal(initialized, false);
  assert.match(issue, /Windows sandbox user is not provisioned/u);
});

test("windows shell commands use argv wrapping without a shell", async () => {
  let captured = null;
  const cwd = process.cwd();
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({
      errors: ["unexpected manager probe"],
      warnings: [],
    }),
    initialize: async () => {},
    wrapWithSandbox: async () => {
      throw new Error("Windows must not use the string shell wrapper");
    },
    wrapWithSandboxArgv: async (
      command,
      _shell,
      _config,
      _signal,
      cwd,
      options,
    ) => {
      captured = { command, cwd, options };
      return {
        argv: [process.execPath, "-e", "process.stdout.write('argv-shell-ok')"],
        env: { ...process.env, CODEPUNK_ARGV_PROBE: "yes" },
      };
    },
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    const result = await sandbox.execCommand("echo argv-shell-ok", cwd);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.output, "argv-shell-ok");
    assert.equal(result.executor, "srt");
    assert.equal(captured.command, "echo argv-shell-ok");
    assert.equal(captured.cwd, cwd);
    assert.match(captured.options.commandId, /^[0-9a-f-]{36}$/u);
  } finally {
    await sandbox.close();
  }
});

test("windows shell output decodes the OEM code page after strict UTF-8", () => {
  assert.equal(
    core.decodeShellOutput(Buffer.from("plain ascii")),
    "plain ascii",
  );
  assert.equal(
    core.decodeShellOutput(Buffer.from("拒绝访问。", "utf8"), "win32"),
    "拒绝访问。",
  );
  assert.equal(
    core.decodeShellOutput(
      Buffer.from([0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca, 0xa1, 0xa3]),
      "win32",
    ),
    "拒绝访问。",
  );
  assert.equal(
    core.decodeShellOutput(Buffer.from("wide", "utf16le"), "win32"),
    "wide",
  );
});

test("windows execArgv replaces the runtime shell tail with argv", async () => {
  let captured = null;
  const cwd = process.cwd();
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({
      errors: ["unexpected manager probe"],
      warnings: [],
    }),
    initialize: async () => {},
    wrapWithSandboxArgv: async (
      command,
      binShell,
      _config,
      _signal,
      _cwd,
      options,
    ) => {
      captured = { command, binShell, options };
      return {
        argv: [
          process.execPath,
          "-e",
          "console.log(JSON.stringify(process.argv.slice(1)))",
          binShell.exe,
          command,
        ],
        env: process.env,
      };
    },
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    const target = [process.execPath, "--version"];
    const result = await sandbox.execArgv(target, cwd);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(JSON.parse(result.output), target);
    assert.equal(captured.command, "__CODEPUNK_ARGV_SENTINEL__");
    assert.equal(captured.binShell.exe, "C:\\__codepunk_argv__\\runner.exe");
    assert.match(captured.options.commandText, /node(?:\.exe)?/u);
  } finally {
    await sandbox.close();
  }
});

test("windows execArgv rejects script launchers", async () => {
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({
      errors: ["unexpected manager probe"],
      warnings: [],
    }),
    initialize: async () => {},
    wrapWithSandboxArgv: async () => {
      throw new Error("script launchers must be rejected before wrapping");
    },
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
    cleanupAfterCommand: () => {},
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "C:\\workspace",
      workspaceRoot: "C:\\workspace",
      deliveryRoot: "C:\\workspace",
      codepunkHome: "C:\\codepunk-home",
      writeSet: ["."],
    },
    {
      manager,
      platform: "win32",
      windowsDependencyCheck: async () => ({ errors: [], warnings: [] }),
      protectWindowsCodepunkHome: WINDOWS_HOME_PROTECTION_NOOP,
    },
  );
  try {
    await assert.rejects(
      sandbox.execArgv(["C:\\tools\\run.cmd", "arg"], "C:\\workspace"),
      /cannot start a Windows script/u,
    );
  } finally {
    await sandbox.close();
  }
});

test(
  "windows executable resolution uses PATH and PATHEXT",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "codepunk-which-"));
    try {
      const bin = path.join(root, "bin");
      await fs.mkdir(bin);
      const executable = path.join(bin, "probe-tool.EXE");
      await fs.writeFile(executable, "");
      assert.equal(
        core.resolveWindowsExecutable("probe-tool", {
          PATH: bin,
          PATHEXT: ".EXE",
        }),
        executable,
      );
      assert.equal(
        core.resolveWindowsExecutable("probe-tool", {
          PaTh: bin,
          pAtHeXt: ".EXE",
        }),
        executable,
      );
      await assert.rejects(
        async () =>
          core.resolveWindowsExecutable("missing-probe-tool", {
            PATH: bin,
            PATHEXT: ".EXE",
          }),
        /not found on PATH/u,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

test("network allowlist reaches the srt profile and descriptor", async () => {
  let captured = null;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async (config) => {
      captured = config;
    },
    wrapWithSandbox: async () => "true",
    wrapWithSandboxArgv: async () => ({ argv: ["true"], env: {} }),
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
  };
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "/workspace",
      workspaceRoot: "/workspace",
      deliveryRoot: "/workspace",
      codepunkHome: "/srv/codepunk-home",
      writeSet: ["."],
      networkAllow: ["registry.npmjs.org", "*.npmjs.org"],
      networkDeny: ["evil.npmjs.org"],
    },
    { manager, platform: "linux" },
  );
  assert.deepEqual(captured.network.allowedDomains, [
    "*.npmjs.org",
    "registry.npmjs.org",
  ]);
  assert.deepEqual(captured.network.deniedDomains, ["evil.npmjs.org"]);
  assert.deepEqual(sandbox.descriptor.network_allowed_domains, [
    "*.npmjs.org",
    "registry.npmjs.org",
  ]);
  assert.deepEqual(sandbox.descriptor.network_denied_domains, [
    "evil.npmjs.org",
  ]);
  // Without budgets the profile keeps its previous shape: no filter hook,
  // and therefore a descriptor hash identical to the pre-budget profile.
  assert.equal(captured.network.filterRequest, undefined);
  assert.equal(sandbox.networkGuard, null);
});

test("network budgets install the srt filterRequest guard and emit events", async () => {
  let captured = null;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async (config) => {
      captured = config;
    },
    wrapWithSandbox: async () => "true",
    wrapWithSandboxArgv: async () => ({ argv: ["true"], env: {} }),
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
  };
  const events = [];
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "/workspace",
      workspaceRoot: "/workspace",
      deliveryRoot: "/workspace",
      codepunkHome: "/srv/codepunk-home",
      writeSet: ["."],
      networkAllow: ["allowed.example"],
      networkMaxRequests: 1,
      networkMaxBytes: 1024,
    },
    {
      manager,
      platform: "linux",
      runId: "run-sandbox",
      onNetworkEvent: (kind, data) => {
        events.push({ kind, data });
      },
    },
  );
  assert.equal(typeof captured.network.filterRequest, "function");
  assert.ok(sandbox.networkGuard !== null);

  // The profile's hook and the instance share one guard, so counters do not
  // diverge between what the proxy enforces and what tests observe.
  const first = await captured.network.filterRequest(
    new Request("http://allowed.example/"),
    { target: { host: "allowed.example", port: 80 }, scheme: "http" },
  );
  assert.equal(first.action, "allow");
  assert.deepEqual(sandbox.networkGuard.usageFor("allowed.example"), {
    requests: 1,
    bytes: 0,
  });
  const second = await captured.network.filterRequest(
    new Request("http://allowed.example/"),
    { target: { host: "allowed.example", port: 80 }, scheme: "http" },
  );
  assert.equal(second.action, "deny");
  assert.equal(second.status, 403);
  assert.equal(second.mark, "network_policy");
  assert.deepEqual(
    events.map((entry) => entry.kind),
    ["network/request", "network/request", "network/rejected"],
  );
  assert.equal(events[0].data.run_id, "run-sandbox");
  assert.equal(events[0].data.decision, "allow");
  assert.equal(events[1].data.decision, "deny");
  assert.equal(events[2].data.reason, "max_requests");
  assert.deepEqual(events[2].data.limit, {
    max_requests: 1,
    max_bytes: 1024,
  });
  // The guard must not mutate the descriptor's recorded domain lists.
  assert.deepEqual(sandbox.descriptor.network_allowed_domains, [
    "allowed.example",
  ]);
});

test("network events are recorded without configured budgets", async () => {
  let captured = null;
  const manager = {
    isSupportedPlatform: () => true,
    checkDependencies: () => ({ errors: [], warnings: [] }),
    initialize: async (config) => {
      captured = config;
    },
    wrapWithSandbox: async () => "true",
    wrapWithSandboxArgv: async () => ({ argv: ["true"], env: {} }),
    annotateStderrWithSandboxFailures: (_command, stderr) => stderr,
  };
  const events = [];
  const sandbox = await core.SrtSandbox.create(
    {
      cwd: "/workspace",
      workspaceRoot: "/workspace",
      deliveryRoot: "/workspace",
      codepunkHome: "/srv/codepunk-home",
      writeSet: ["."],
      networkAllow: ["allowed.example"],
      networkMaxRequests: null,
      networkMaxBytes: null,
    },
    {
      manager,
      platform: "linux",
      runId: "run-no-budget",
      onNetworkEvent: (kind, data) => {
        events.push({ kind, data });
      },
    },
  );
  assert.equal(typeof captured.network.filterRequest, "function");
  assert.ok(sandbox.networkGuard !== null);
  const decision = await captured.network.filterRequest(
    new Request("http://allowed.example/path"),
    { target: { host: "allowed.example", port: 80 }, scheme: "http" },
  );
  assert.equal(decision.action, "allow");
  assert.deepEqual(sandbox.networkGuard.usageFor("allowed.example"), {
    requests: 1,
    bytes: 0,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "network/request");
  assert.equal(events[0].data.decision, "allow");
  assert.deepEqual(events[0].data.limit, {
    max_requests: null,
    max_bytes: null,
  });
});

test(
  "srt runs allowed commands and confines reads and writes",
  {
    skip: POSIX_SRT_SKIP,
  },
  async () => {
    const paths = await setup();
    const sandbox = await core.SrtSandbox.create({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      writeSet: [paths.writable],
    });

    try {
      const allowed = await sandbox.execCommand("printf ok", paths.project);
      assert.equal(allowed.exitCode, 0);
      assert.equal(allowed.output, "ok");
      assert.equal(allowed.executor, "srt");
      assert.equal(allowed.descriptor.backend, "srt");
      assert.match(allowed.descriptor.profile_sha256, /^sha256:/u);

      const inside = await sandbox.execCommand(
        "printf inside > inside.txt",
        paths.writable,
      );
      assert.equal(inside.exitCode, 0);
      assert.equal(
        await fs.readFile(path.join(paths.writable, "inside.txt"), "utf8"),
        "inside",
      );

      const outsideTarget = path.join(paths.project, "outside.txt");
      const outside = await sandbox.execCommand(
        `printf outside > ${JSON.stringify(outsideTarget)}`,
        paths.project,
      );
      assert.notEqual(outside.exitCode, 0);
      await assert.rejects(fs.readFile(outsideTarget), { code: "ENOENT" });

      const protectedRead = await sandbox.execCommand(
        "cat .codepunk/policy.toml",
        paths.project,
      );
      assert.notEqual(protectedRead.exitCode, 0);
      assert.doesNotMatch(protectedRead.output, /^protected$/mu);

      const argv = await sandbox.execArgv(
        ["/usr/bin/printf", "%s", "argv-ok"],
        paths.project,
      );
      assert.equal(argv.exitCode, 0, argv.output);
      assert.equal(argv.output, "argv-ok", argv.output);
    } finally {
      await sandbox.close();
    }
  },
);

test(
  "srt protects git config, hooks, and home credentials while allowing normal git index/commit operations",
  {
    skip: POSIX_SRT_SKIP,
  },
  async () => {
    const paths = await setup();
    const fakeUserHome = path.join(paths.root, "user-home");
    await fs.mkdir(path.join(fakeUserHome, ".ssh"), { recursive: true });
    await fs.mkdir(path.join(fakeUserHome, ".aws"), { recursive: true });
    await fs.writeFile(
      path.join(fakeUserHome, ".ssh", "id_ed25519"),
      "PRIVATE_KEY_PROBE\n",
    );
    await fs.writeFile(
      path.join(fakeUserHome, ".aws", "credentials"),
      "AWS_SECRET_PROBE\n",
    );
    await execFileAsync("git", ["init", "-q"], { cwd: paths.project });
    await execFileAsync("git", ["config", "user.email", "probe@example.com"], {
      cwd: paths.project,
    });
    await execFileAsync("git", ["config", "user.name", "probe"], {
      cwd: paths.project,
    });
    await fs.mkdir(path.join(paths.project, ".git", "hooks"), {
      recursive: true,
    });
    await fs.mkdir(path.join(paths.project, ".git", "info"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(paths.project, ".git", "hooks", "pre-commit"),
      "#!/bin/sh\nexit 0\n",
    );
    await fs.writeFile(path.join(paths.project, ".git", "info", "exclude"), "");
    const sandbox = await core.SrtSandbox.create(
      {
        cwd: paths.project,
        workspaceRoot: paths.project,
        deliveryRoot: paths.project,
        codepunkHome: paths.home,
        userHome: fakeUserHome,
        writeSet: [paths.project],
      },
      { userHome: fakeUserHome },
    );
    try {
      const normal = await sandbox.execCommand(
        "printf normal > normal.txt && git add normal.txt && git commit -qm 'sandbox commit'",
        paths.project,
      );
      assert.equal(normal.exitCode, 0, normal.output);
      for (const target of [
        ".git/config",
        ".git/hooks/pre-commit",
        ".git/info/exclude",
      ]) {
        const denied = await sandbox.execCommand(
          `printf changed > ${target}`,
          paths.project,
        );
        assert.notEqual(denied.exitCode, 0, target);
      }
      for (const secretPath of [
        path.join(fakeUserHome, ".ssh", "id_ed25519"),
        path.join(fakeUserHome, ".aws", "credentials"),
      ]) {
        const secretRead = await sandbox.execCommand(
          `cat ${JSON.stringify(secretPath)}`,
          paths.project,
        );
        assert.notEqual(secretRead.exitCode, 0, secretPath);
        assert.doesNotMatch(secretRead.output, /PROBE/u);
      }
      assert.match(
        await fs.readFile(path.join(paths.project, ".git", "config"), "utf8"),
        /repositoryformatversion/u,
      );
      assert.match(
        await fs.readFile(
          path.join(paths.project, ".git", "hooks", "pre-commit"),
          "utf8",
        ),
        /exit 0/u,
      );
    } finally {
      await sandbox.close();
    }
  },
);

test("agent shell disables optional git locks so status cannot rewrite the index", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "codepunk-git-locks-")),
  );
  const project = path.join(root, "project");
  const bin = path.join(root, "bin");
  await fs.mkdir(project);
  await fs.mkdir(bin);
  await execFileAsync("git", ["init", "-q"], { cwd: project });
  await execFileAsync("git", ["config", "user.email", "probe@example.com"], {
    cwd: project,
  });
  await execFileAsync("git", ["config", "user.name", "probe"], {
    cwd: project,
  });
  const tracked = path.join(project, "a.txt");
  const indexPath = path.join(project, ".git", "index");
  await fs.writeFile(tracked, "a\n");
  await execFileAsync("git", ["add", "a.txt"], { cwd: project });
  await execFileAsync("git", ["commit", "-qm", "init"], { cwd: project });

  // Apple Git may leave the index untouched even when the default lock mode
  // allows a refresh, so probe the environment contract directly instead of
  // assuming one Git build's index-refresh behavior.
  await writeFakeExecutable(bin, "git", {
    stdout: " M a.txt\n",
    captureEnv: "GIT_OPTIONAL_LOCKS",
  });
  const controlEnv = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
  delete controlEnv["GIT_OPTIONAL_LOCKS"];
  await execFileAsync("git", ["status", "--short"], {
    cwd: project,
    env: controlEnv,
  });
  assert.equal(
    await readFakeEnv(bin, "git"),
    "unset",
    "positive control: the probe must see no guard by default",
  );

  await fs.writeFile(tracked, "b\n");
  const beforeAgent = await fs.readFile(indexPath);
  const shell = new core.UnsandboxedShell();
  try {
    const operations = core.createSandboxBashOperations(shell);
    const result = await operations.exec("git status --short", project, {
      timeout: 5_000,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    });
    assert.equal(result.exitCode, 0);
  } finally {
    await shell.close();
  }
  assert.equal(
    await readFakeEnv(bin, "git"),
    "0",
    "agent shell must disable optional Git locks",
  );
  const afterAgent = await fs.readFile(indexPath);
  assert.equal(
    beforeAgent.equals(afterAgent),
    true,
    "agent shell must not rewrite the index",
  );
});

test(
  "read-only autonomy removes the workspace write grant",
  {
    skip: POSIX_SRT_SKIP,
  },
  async () => {
    const paths = await setup();
    const readOnly = await core.SrtSandbox.create({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      writeSet: [paths.writable],
      readOnly: true,
    });
    try {
      const write = await readOnly.execCommand(
        `printf blocked > ${JSON.stringify(path.join(paths.writable, "ro.txt"))}`,
        paths.writable,
      );
      assert.notEqual(write.exitCode, 0, write.output);
      await assert.rejects(
        fs.readFile(path.join(paths.writable, "ro.txt")),
        { code: "ENOENT" },
        "a read-only profile must not create files in the write set",
      );

      const mkdir = await readOnly.execCommand(
        `mkdir ${JSON.stringify(path.join(paths.writable, "ro-dir"))}`,
        paths.writable,
      );
      assert.notEqual(mkdir.exitCode, 0, mkdir.output);
      await assert.rejects(fs.stat(path.join(paths.writable, "ro-dir")), {
        code: "ENOENT",
      });

      const read = await readOnly.execCommand("printf readable", paths.project);
      assert.equal(read.exitCode, 0, read.output);
      assert.equal(read.output, "readable");
    } finally {
      await readOnly.close();
    }
  },
);

test(
  "windows srt runs shell commands, confines writes, and executes argv",
  {
    skip: WINDOWS_SRT_SKIP,
  },
  async () => {
    await withSandboxTempDirectory("codepunk-sandbox-win-", async (root) => {
      const home = path.join(root, "home");
      const project = path.join(root, "project");
      const writable = path.join(project, "writable");
      await fs.mkdir(path.join(project, ".codepunk"), { recursive: true });
      await fs.mkdir(writable, { recursive: true });
      await fs.mkdir(home, { recursive: true });
      await fs.writeFile(
        path.join(project, ".codepunk", "policy.toml"),
        "protected\n",
      );

      const sandbox = await core.SrtSandbox.create({
        cwd: project,
        workspaceRoot: project,
        deliveryRoot: project,
        codepunkHome: home,
        writeSet: [writable],
      });
      try {
        const shell = await sandbox.execCommand("echo shell-ok", project);
        assert.equal(shell.exitCode, 0, shell.output);
        assert.equal(shell.output.trim(), "shell-ok");
        assert.equal(shell.executor, "srt");

        const inside = await sandbox.execCommand(
          `node -e "require('fs').writeFileSync('inside.txt','inside')"`,
          writable,
        );
        assert.equal(inside.exitCode, 0, inside.output);
        assert.equal(
          await fs.readFile(path.join(writable, "inside.txt"), "utf8"),
          "inside",
        );

        const outsideTarget = path.join(project, "outside.txt");
        const outside = await sandbox.execCommand(
          `node -e "require('fs').writeFileSync('..\\\\outside.txt','outside')"`,
          writable,
        );
        assert.notEqual(outside.exitCode, 0, outside.output);
        await assert.rejects(fs.readFile(outsideTarget), { code: "ENOENT" });

        const protectedRead = await sandbox.execCommand(
          `node -e "process.stdout.write(require('fs').readFileSync('.codepunk/policy.toml','utf8'))"`,
          project,
        );
        assert.notEqual(protectedRead.exitCode, 0, protectedRead.output);
        assert.doesNotMatch(protectedRead.output, /^protected$/mu);

        const argv = await sandbox.execArgv(
          [process.execPath, "-e", "process.stdout.write('argv-ok')"],
          project,
        );
        assert.equal(argv.exitCode, 0, argv.output);
        assert.equal(argv.output, "argv-ok");
      } finally {
        await sandbox.close();
      }
    });
  },
);

test("windows shell preflight reports tools.shell when no shell resolves", async () => {
  for (const shell of ["pwsh", "bash"]) {
    await assert.rejects(
      () => core.resolveWindowsShell(shell, { PATH: "" }, "win32"),
      (error) => {
        assert.ok(error instanceof core.ConfigError);
        assert.equal(error.key, "tools.shell");
        return true;
      },
    );
  }
  assert.deepEqual(
    await core.resolveWindowsShell("auto", { PATH: "" }, "win32"),
    { kind: "auto", executable: null, binShell: null },
  );
});

test("windows shell preflight fails closed when the srt probe fails", async () => {
  const sandbox = {
    descriptor: { backend: "srt" },
    sandboxed: true,
    execCommand: async () => {
      throw new Error("unused");
    },
    execArgv: async () => {
      throw new Error("srt-win probe failed");
    },
  };
  await assert.rejects(
    () =>
      core.probeWindowsShell(
        sandbox,
        {
          kind: "pwsh",
          executable:
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          binShell: {
            exe: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            args: ["-NoProfile", "-Command"],
          },
        },
        os.tmpdir(),
      ),
    (error) => {
      assert.ok(error instanceof core.ConfigError);
      assert.equal(error.key, "tools.shell");
      assert.match(error.message, /srt preflight failed/u);
      return true;
    },
  );
});

test(
  "windows srt blocks network egress unless the destination is allowed",
  {
    skip: WINDOWS_SRT_SKIP,
  },
  async () => {
    await withSandboxTempDirectory("codepunk-network-win-", async (root) => {
      const home = path.join(root, "home");
      const project = path.join(root, "project");
      await fs.mkdir(home, { recursive: true });
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(
        path.join(project, "probe.mjs"),
        [
          "const target = process.argv[2];",
          "fetch(target, { signal: AbortSignal.timeout(15000) })",
          '  .then((response) => { console.log("OK", response.status); process.exit(0); })',
          '  .catch((error) => { console.error("FAIL", error.name, error.message); process.exit(1); });',
          "",
        ].join("\n"),
      );

      const loopback = http.createServer((_request, response) => {
        response.end("loopback-ok");
      });
      await new Promise((resolve) => {
        loopback.listen(0, "127.0.0.1", resolve);
      });
      const address = loopback.address();
      assert.ok(address && typeof address === "object");
      const loopbackUrl = `http://127.0.0.1:${address.port}/`;

      try {
        const denied = await core.SrtSandbox.create({
          cwd: project,
          workspaceRoot: project,
          deliveryRoot: project,
          codepunkHome: home,
          writeSet: [project],
        });
        try {
          const external = await denied.execCommand(
            "node probe.mjs https://example.com/",
            project,
          );
          assert.notEqual(external.exitCode, 0, external.output);
          assert.match(external.output, /deny network-outbound example\.com/u);

          const local = await denied.execCommand(
            `node probe.mjs ${loopbackUrl}`,
            project,
          );
          assert.notEqual(local.exitCode, 0, local.output);
          assert.match(local.output, /deny network-outbound 127\.0\.0\.1/u);
        } finally {
          await denied.close();
        }

        const allowed = await core.SrtSandbox.create({
          cwd: project,
          workspaceRoot: project,
          deliveryRoot: project,
          codepunkHome: home,
          writeSet: [project],
          networkAllow: ["example.com"],
        });
        try {
          const external = await allowed.execCommand(
            "node probe.mjs https://example.com/",
            project,
          );
          assert.equal(external.exitCode, 0, external.output);
          assert.match(external.output, /OK 200/u);
        } finally {
          await allowed.close();
        }
      } finally {
        await new Promise((resolve) => loopback.close(resolve));
      }
    });
  },
);

test("W-11: srtProfile handles git worktree .git pointer files without emitting child paths under a file", async () => {
  await withSandboxTempDirectory("codepunk-w11-worktree-", async (root) => {
    const home = path.join(root, "home");
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(repo, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], {
      cwd: repo,
    });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repo });
    await fs.writeFile(path.join(repo, "README.md"), "hello\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repo });
    await execFileAsync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    await execFileAsync(
      "git",
      ["worktree", "add", "-q", "-b", "wt-w11", worktree],
      { cwd: repo },
    );

    const profile = core.srtProfile({
      cwd: worktree,
      workspaceRoot: worktree,
      deliveryRoot: worktree,
      codepunkHome: home,
      writeSet: [worktree],
    });
    const denyWrite = profile.filesystem.denyWrite;
    const worktreeGitFile = path.join(worktree, ".git");

    // Positive controls: .git file itself is denied, and resolved gitdir + commondir targets are denied.
    assert.ok(
      denyWrite.includes(worktreeGitFile),
      "worktree .git pointer file must be write-denied",
    );
    const commonGitDir = path.join(repo, ".git");
    assert.ok(
      denyWrite.includes(path.join(commonGitDir, "config")),
      "common .git/config must be write-denied",
    );
    assert.ok(
      denyWrite.includes(path.join(commonGitDir, "hooks")),
      "common .git/hooks must be write-denied",
    );
    assert.ok(
      denyWrite.includes(path.join(commonGitDir, "objects", "pack")),
      "common .git/objects/pack must be write-denied",
    );

    // Negative control: never emit child paths beneath the .git regular file (causes srt-win exit 2 partial).
    const filePrefix = `${worktreeGitFile}${path.sep}`;
    assert.deepEqual(
      denyWrite.filter((entry) => entry.startsWith(filePrefix)),
      [],
      "must not emit child denyWrite entries beneath worktree .git file",
    );

    // Standard repo control: normal directory .git still emits .git/config, hooks, etc.
    const normalProfile = core.srtProfile({
      cwd: repo,
      workspaceRoot: repo,
      deliveryRoot: repo,
      codepunkHome: home,
      writeSet: [repo],
    });
    assert.ok(
      normalProfile.filesystem.denyWrite.includes(
        path.join(commonGitDir, "config"),
      ),
    );
    assert.ok(
      normalProfile.filesystem.denyWrite.includes(
        path.join(commonGitDir, "hooks"),
      ),
    );
  });
});

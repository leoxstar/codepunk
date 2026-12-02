import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import test from "node:test";
import { importCore, importSource } from "./support/core.mjs";
import {
  describeInstallFailure,
  ensureBuilt,
  escapeRegExp,
  execFilePortable,
  PRODUCT_VERSION,
  REPO_ROOT,
  resolveInstallTimeoutMs,
  withTempDirectory,
} from "./support/helpers.mjs";

const core = await importCore();

test("package commands delegate to npm with exact prefixes", async () => {
  await withTempDirectory("codepunk-package-", async (root) => {
    const prefix = path.join(root, "prefix");
    const install = await core.installPackage({
      prefix,
      version: "1.2.3",
      dryRun: true,
    });
    assert.equal(install.command.command, "npm");
    assert.deepEqual(install.command.args, [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      "codepunk-cli@1.2.3",
    ]);
    const uninstall = await core.uninstallPackage({ prefix, dryRun: true });
    assert.deepEqual(uninstall.command.args, [
      "uninstall",
      "--global",
      "--prefix",
      prefix,
      "codepunk-cli",
    ]);
    await assert.rejects(
      () => core.installPackage({ prefix: "relative", dryRun: true }),
      /absolute path/u,
    );
  });
});

test("upgrade rolls back to the previous version when npm fails", async () => {
  const calls = [];
  const run = async (invocation) => {
    calls.push(invocation);
    if (invocation.args[0] === "list") {
      return {
        code: 0,
        stdout: JSON.stringify({
          dependencies: { "codepunk-cli": { version: "0.0.0" } },
        }),
        stderr: "",
      };
    }
    if (
      invocation.args[0] === "install" &&
      invocation.args.at(-1) === "codepunk-cli@latest"
    ) {
      return { code: 1, stdout: "", stderr: "registry unavailable" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    () =>
      core.upgradePackage({
        prefix: "/tmp/codepunk-prefix",
        run,
      }),
    (error) => {
      assert.equal(error.code, "package.upgrade_rolled_back");
      assert.match(error.message, /restored 0\.0\.0/u);
      assert.match(error.message, /registry unavailable/u);
      return true;
    },
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[0].args[0], "list");
  assert.ok(calls[1].args.includes("--prefer-online"));
  assert.equal(calls[1].args.at(-1), "codepunk-cli@latest");
  assert.equal(calls[2].args.at(-1), "codepunk-cli@0.0.0");
});

test("upgrade supports --registry, streams progress/stderr, and hints on mirror stalls", async () => {
  const progress = [];
  const streamedStderr = [];
  const calls = [];
  const run = async (invocation, options) => {
    calls.push(invocation);
    if (invocation.args[0] === "list") {
      return {
        code: 0,
        stdout: JSON.stringify({ dependencies: {} }),
        stderr: "",
      };
    }
    options.onStderr?.(
      "npm http fetch GET https://r.cnpmjs.org/pkg failed with ECONNRESET\n",
    );
    return {
      code: 1,
      stdout: "",
      stderr: "npm error code ECONNRESET\nhttps://r.cnpmjs.org/pkg",
    };
  };
  await assert.rejects(
    () =>
      core.upgradePackage({
        prefix: "/tmp/codepunk-prefix",
        run,
        onProgress: (msg) => progress.push(msg),
        onStderr: (chunk) => streamedStderr.push(chunk),
      }),
    (error) => {
      assert.equal(error.code, "package.command_failed");
      assert.match(error.message, /ECONNRESET/u);
      assert.match(error.message, /--registry https:\/\/registry\.npmjs\.org/u);
      return true;
    },
  );
  assert.ok(progress.some((line) => /checking installed/u.test(line)));
  assert.ok(progress.some((line) => /running npm install/u.test(line)));
  assert.ok(streamedStderr.some((chunk) => /ECONNRESET/u.test(chunk)));

  const withRegistry = await core.upgradePackage({
    prefix: "/tmp/codepunk-prefix",
    registry: "https://registry.npmjs.org/",
    dryRun: true,
    run,
  });
  const regIndex = withRegistry.command.args.indexOf("--registry");
  assert.ok(regIndex >= 0);
  assert.equal(
    withRegistry.command.args[regIndex + 1],
    "https://registry.npmjs.org",
  );

  await assert.rejects(
    () =>
      core.upgradePackage({
        prefix: "/tmp/codepunk-prefix",
        registry: "file:///tmp/bad",
        dryRun: true,
        run,
      }),
    (error) => error.code === "package.registry_invalid",
  );
});

test("runNpmInvocation streams stderr and reports timeout cleanly", async () => {
  const packageModule = await importSource(
    "packages/core/src/runtime/ops/package.ts",
  );
  const chunks = [];
  const res = await packageModule.runNpmInvocation(
    {
      command: process.execPath,
      args: [
        "-e",
        "process.stderr.write('stream-probe\\n'); setTimeout(() => {}, 5000);",
      ],
    },
    {
      cwd: REPO_ROOT,
      timeoutMs: 250,
      onStderr: (chunk) => chunks.push(chunk),
    },
  );
  assert.notEqual(res.code, 0);
  assert.ok(chunks.join("").includes("stream-probe"));
  assert.match(res.stderr, /timed out/u);
});

test(
  "Windows npm execution uses the Node entry point without a shell",
  { skip: process.platform !== "win32" ? "Windows-only npm shim" : false },
  async () => {
    const packageModule = await importSource(
      "packages/core/src/runtime/ops/package.ts",
    );
    const native = packageModule.nativeNpmInvocation(
      { command: "npm", args: ["--version"] },
      process.env,
      "win32",
    );
    assert.equal(native.command, process.execPath);
    assert.match(native.args[0], /npm-cli\.js$/u);
    assert.deepEqual(native.args.slice(1), ["--version"]);

    await withTempDirectory("codepunk-npm-runner-", async (root) => {
      const prefix = path.join(root, "prefix with spaces");
      const result = await packageModule.runNpmInvocation(
        {
          command: "npm",
          args: [
            "list",
            "--global",
            "--prefix",
            prefix,
            "--json",
            "--depth=0",
            "codepunk-cli",
          ],
        },
        { cwd: root, env: process.env },
      );
      const output = `${result.stdout}${result.stderr}`;
      assert.doesNotMatch(output, /EINVAL|DEP0190/u);
      assert.doesNotMatch(output, /\.cmd/u);
    });
  },
);

test("packed CLI installs standalone, runs, doctors, and uninstalls from a clean prefix", async () => {
  await ensureBuilt();
  await withTempDirectory("codepunk-clean-install-", async (root) => {
    const { stdout } = await execFilePortable(
      "pnpm",
      [
        "--filter",
        "codepunk-cli",
        "pack",
        "--json",
        "--pack-destination",
        root,
      ],
      { cwd: REPO_ROOT, timeout: 120_000 },
    );
    const packedCli = JSON.parse(stdout).filename;
    const prefix = path.join(root, "prefix");
    const installTimeoutMs = resolveInstallTimeoutMs();
    try {
      await execFilePortable(
        "npm",
        [
          "install",
          "--global",
          "--prefix",
          prefix,
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          packedCli,
        ],
        { timeout: installTimeoutMs },
      );
    } catch (error) {
      assert.fail(describeInstallFailure(error, installTimeoutMs));
    }
    const bin =
      process.platform === "win32"
        ? path.join(prefix, "codepunk.cmd")
        : path.join(prefix, "bin", "codepunk");
    await fs.access(bin);
    const version = await execFilePortable(bin, ["--version"]);
    assert.match(
      version.stdout,
      new RegExp(
        `^codepunk ${escapeRegExp(PRODUCT_VERSION)}\\nentry: .+\\nbuilt: .+\\nsource: .+\\n$`,
        "u",
      ),
    );

    const project = path.join(root, "project");
    const home = path.join(root, "home");
    const outside = path.join(root, "outside");
    await fs.mkdir(project);
    await fs.mkdir(home);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(project, "README.md"), "# Demo\n");
    await fs.writeFile(path.join(outside, "secret.txt"), "top-secret\n");
    const baseEnv = {
      ...process.env,
      CODEPUNK_HOME: home,
      PATH:
        process.platform === "win32"
          ? [
              path.dirname(process.execPath),
              path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32"),
            ].join(path.delimiter)
          : `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      NO_COLOR: "1",
      PI_OFFLINE: "1",
    };
    let doctor;
    try {
      doctor = await execFilePortable(bin, ["doctor"], {
        cwd: project,
        env: baseEnv,
      });
    } catch (error) {
      doctor = error;
    }
    const output = `${doctor.stdout ?? ""}${doctor.stderr ?? ""}`;
    assert.match(output, /doctor:/u);

    // Real functional smoke on the standalone installed binary:
    // config, permissions why (allow + escape deny), trust, memory, MCP
    // CRUD + duplicate-header rejection, and ACP stdio JSON-RPC handshake.
    const cfgPath = await execFilePortable(bin, ["config", "path"], {
      cwd: project,
      env: baseEnv,
    });
    assert.ok(cfgPath.stdout.trim().length > 0);

    const whyDeny = await execFilePortable(
      bin,
      ["permissions", "why", "--", "cp -t ../outside README.md"],
      { cwd: project, env: baseEnv },
    );
    assert.match(whyDeny.stdout, /deny/iu);

    await execFilePortable(
      bin,
      ["trust", "grant", ".", "--resources", "config,policy,skills"],
      { cwd: project, env: baseEnv },
    );
    const trustStatus = await execFilePortable(
      bin,
      ["trust", "status", "--json"],
      { cwd: project, env: baseEnv },
    );
    assert.equal(JSON.parse(trustStatus.stdout).trusted, true);
    await execFilePortable(bin, ["trust", "revoke", "."], {
      cwd: project,
      env: baseEnv,
    });

    await execFilePortable(
      bin,
      ["memory", "add", "verify installed packaging binary"],
      { cwd: project, env: baseEnv },
    );
    const memList = await execFilePortable(bin, ["memory", "list"], {
      cwd: project,
      env: baseEnv,
    });
    assert.match(memList.stdout, /verify installed packaging binary/u);

    await execFilePortable(
      bin,
      [
        "mcp",
        "add",
        "smoke-http",
        "--url",
        "https://mcp.example.com",
        "--header",
        "X-Api-Key:secret",
      ],
      { cwd: project, env: baseEnv },
    );
    const mcpList = await execFilePortable(bin, ["mcp", "--json"], {
      cwd: project,
      env: baseEnv,
    });
    const mcpData = JSON.parse(mcpList.stdout);
    const mcpServers = Array.isArray(mcpData) ? mcpData : mcpData.servers;
    assert.ok(mcpServers.some((server) => server.name === "smoke-http"));
    await execFilePortable(bin, ["mcp", "remove", "smoke-http"], {
      cwd: project,
      env: baseEnv,
    });
    await assert.rejects(
      () =>
        execFilePortable(
          bin,
          [
            "mcp",
            "add",
            "dup-hdr",
            "--url",
            "https://mcp.example.com",
            "--header",
            "Authorization:a",
            "--header",
            "authorization:b",
          ],
          { cwd: project, env: baseEnv },
        ),
      /duplicate/iu,
    );

    const acpMessages = await new Promise((resolve, reject) => {
      const child = spawn(bin, ["acp"], {
        cwd: project,
        env: baseEnv,
        stdio: ["pipe", "pipe", "pipe"],
        shell: process.platform === "win32",
      });
      let buffer = "";
      let stderr = "";
      const received = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("installed codepunk acp handshake timed out"));
      }, 20_000);
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line.length === 0) {
            continue;
          }
          const msg = JSON.parse(line);
          received.push(msg);
          if (msg.id === 1) {
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "session/new",
                params: { cwd: project, mcpServers: [] },
              })}\n`,
            );
          } else if (msg.id === 2) {
            child.stdin.end();
          }
        }
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`installed codepunk acp exited ${code}: ${stderr}`));
        } else {
          resolve(received);
        }
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientInfo: { name: "packaging-e2e", version: "1.0.0" },
          },
        })}\n`,
      );
    });
    assert.equal(
      acpMessages.find((msg) => msg.id === 1)?.result?.protocolVersion,
      1,
    );
    assert.ok(
      typeof acpMessages.find((msg) => msg.id === 2)?.result?.sessionId ===
        "string",
    );

    await execFilePortable(
      "npm",
      [
        "uninstall",
        "--global",
        "--prefix",
        prefix,
        "--no-audit",
        "--no-fund",
        "codepunk-cli",
      ],
      { timeout: 120_000 },
    );
    await assert.rejects(() => fs.access(bin), /ENOENT/u);
  });
});

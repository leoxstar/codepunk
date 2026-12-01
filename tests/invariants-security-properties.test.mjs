import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importCore, importSource } from "./support/core.mjs";
import { withTempDirectory } from "./support/helpers.mjs";
import { forAll } from "./support/property.mjs";

const core = await importCore();
const {
  canonicalNetworkHost,
  decidePolicy,
  defaultConfig,
  effectiveApprovalDecision,
  loadConfig,
  normalizeNetworkAllow,
  normalizeNetworkDeny,
  policyRequestForCall,
} = core;

const { applyLayer, parseLayer, validateProjectFloor } = await importSource(
  "packages/core/src/foundation/config/validate.ts",
);
const { domainListDenies } = await importSource(
  "packages/core/src/foundation/network/index.ts",
);
const { isPrivateHost, readBoundedResponse } = await importSource(
  "packages/core/src/shared/http-guard.ts",
);
const { globMatches } = await importSource("packages/core/src/shared/text.ts");
const { srtProfile } = await importSource(
  "packages/core/src/security/sandbox/profile.ts",
);
const { loadHeadlessPolicy, loadPolicyFiles } = await importSource(
  "packages/core/src/security/policy/loader.ts",
);
const { readMcpConfig, writeMcpServer } = await importSource(
  "packages/core/src/capabilities/mcp/config-store.ts",
);
const { sanitizeChildProcessEnv } = await importSource(
  "packages/core/src/platform/shell.ts",
);

const APPROVAL_RANK = { deny: 0, ask: 1, auto: 2, allow: 3 };
const AUTONOMY_RANK = { "read-only": 0, ask: 1, scoped: 2 };
const FILESYSTEM_RANK = { workspace: 0, full: 1 };
const SANDBOX_RANK = { required: 0, uncovered: 1 };
const TELEMETRY_RANK = { off: 0, local: 1, "remote-opt-in": 2 };

test("property: project and local config layers can never loosen user security floor", async () => {
  await withTempDirectory("codepunk-prop-cfg-", async (root) => {
    const approvals = ["deny", "ask", "auto", "allow"];
    const autonomies = ["read-only", "ask", "scoped"];
    const filesystems = ["workspace", "full"];
    const sandboxes = ["required", "uncovered"];
    const telemetries = ["off", "local", "remote-opt-in"];
    const allTools = ["read", "search", "edit", "write", "bash", "web_fetch"];

    await forAll(
      { name: "config-floor-monotonicity", seed: 0x10101, runs: 80 },
      (rng) => ({
        user: {
          approval: rng.pick(approvals),
          autonomy: rng.pick(autonomies),
          filesystem: rng.pick(filesystems),
          sandbox: rng.pick(sandboxes),
          telemetry: rng.pick(telemetries),
          memoryEnabled: rng.bool(),
          memoryMaxTokens: rng.int(100, 4000),
          tools: rng.subset(allTools, 1, allTools.length),
        },
        project: {
          source: rng.pick(["project", "local"]),
          key: rng.pick([
            "approval.mode",
            "autonomy.profile",
            "filesystem.mode",
            "sandbox.mode",
            "telemetry.mode",
            "memory.enabled",
            "memory.max_tokens",
            "tools.enabled",
          ]),
          approval: rng.pick(approvals),
          autonomy: rng.pick(autonomies),
          filesystem: rng.pick(filesystems),
          sandbox: rng.pick(sandboxes),
          telemetry: rng.pick(telemetries),
          memoryEnabled: rng.bool(),
          memoryMaxTokens: rng.int(100, 6000),
          tools: rng.subset(allTools, 1, allTools.length),
        },
      }),
      async ({ user, project }) => {
        const userToml = [
          "[approval]",
          `mode = ${JSON.stringify(user.approval)}`,
          "[autonomy]",
          `profile = ${JSON.stringify(user.autonomy)}`,
          "[filesystem]",
          `mode = ${JSON.stringify(user.filesystem)}`,
          "[sandbox]",
          `mode = ${JSON.stringify(user.sandbox)}`,
          "[telemetry]",
          `mode = ${JSON.stringify(user.telemetry)}`,
          "[memory]",
          `enabled = ${String(user.memoryEnabled)}`,
          `max_tokens = ${user.memoryMaxTokens}`,
          "[tools]",
          `enabled = ${JSON.stringify(user.tools)}`,
        ].join("\n");

        const [section, field] = project.key.split(".");
        const rawValue =
          project.key === "approval.mode"
            ? JSON.stringify(project.approval)
            : project.key === "autonomy.profile"
              ? JSON.stringify(project.autonomy)
              : project.key === "filesystem.mode"
                ? JSON.stringify(project.filesystem)
                : project.key === "sandbox.mode"
                  ? JSON.stringify(project.sandbox)
                  : project.key === "telemetry.mode"
                    ? JSON.stringify(project.telemetry)
                    : project.key === "memory.enabled"
                      ? String(project.memoryEnabled)
                      : project.key === "memory.max_tokens"
                        ? String(project.memoryMaxTokens)
                        : JSON.stringify(project.tools);
        const layerToml = `[${section}]\n${field} = ${rawValue}\n`;

        const base = defaultConfig();
        applyLayer(base, parseLayer(userToml, "user", []));
        let rejected = false;
        const effective = structuredClone(base);
        try {
          const parsed = parseLayer(layerToml, project.source, []);
          validateProjectFloor(base, parsed);
          applyLayer(effective, parsed);
        } catch {
          rejected = true;
        }

        if (!rejected) {
          assert.ok(
            APPROVAL_RANK[effective.approval.mode] <=
              APPROVAL_RANK[base.approval.mode],
            "approval.mode loosened",
          );
          assert.ok(
            AUTONOMY_RANK[effective.autonomy.profile] <=
              AUTONOMY_RANK[base.autonomy.profile],
            "autonomy.profile loosened",
          );
          assert.ok(
            FILESYSTEM_RANK[effective.filesystem.mode] <=
              FILESYSTEM_RANK[base.filesystem.mode],
            "filesystem.mode loosened",
          );
          assert.ok(
            SANDBOX_RANK[effective.sandbox.mode] <=
              SANDBOX_RANK[base.sandbox.mode],
            "sandbox.mode loosened",
          );
          assert.ok(
            TELEMETRY_RANK[effective.telemetry.mode] <=
              TELEMETRY_RANK[base.telemetry.mode],
            "telemetry.mode loosened",
          );
          assert.ok(
            !effective.memory.enabled || base.memory.enabled,
            "memory.enabled widened",
          );
          assert.ok(
            effective.memory.max_tokens <= base.memory.max_tokens,
            "memory.max_tokens raised",
          );
          assert.ok(
            effective.tools.enabled.every((tool) =>
              base.tools.enabled.includes(tool),
            ),
            "tools.enabled widened",
          );
        }

        // Smoke-check root stays unused but valid for loadConfig helper
        assert.ok(typeof loadConfig === "function" && root.length > 0);
      },
    );
  });
});

test("property: model.enabled project floor never admits a model outside the user pattern", async () => {
  const providers = ["anthropic", "openai", "google"];
  const stems = ["claude-3", "claude-4", "gpt-4o", "gpt-5", "gemini-2"];
  const suffixes = ["", "-mini", "-sonnet", "-pro", "-flash"];
  const universe = [];
  for (const p of providers) {
    for (const s of stems) {
      for (const sf of suffixes) {
        universe.push(`${p}/${s}${sf}`);
      }
    }
  }
  const patterns = [
    "anthropic/*",
    "anthropic/claude-*",
    "anthropic/*-sonnet",
    "openai/gpt-*",
    "openai/gpt-?-*",
    "google/gemini-2*",
    "*/claude-*",
    "*",
    ...universe.slice(0, 12),
  ];

  await forAll(
    { name: "model-floor-soundness", seed: 0x20202, runs: 160 },
    (rng) => ({
      userModels: rng.subset(patterns, 1, 3),
      projectModels: rng.subset(patterns, 1, 3),
    }),
    ({ userModels, projectModels }) => {
      const user = defaultConfig();
      user.model.enabled = userModels;
      const projectLayer = new Map([["model.enabled", projectModels]]);
      let allowed = true;
      try {
        validateProjectFloor(user, projectLayer);
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return;
      }
      for (const candidate of universe) {
        const matchesProject = projectModels.some((p) =>
          globMatches(p, candidate),
        );
        if (matchesProject) {
          const matchesUser = userModels.some((u) => globMatches(u, candidate));
          assert.ok(
            matchesUser,
            `project pattern ${JSON.stringify(projectModels)} admitted ${candidate} not matched by user ${JSON.stringify(userModels)}`,
          );
        }
      }
    },
  );
});

test("property: path and symlink confinement never allows escaping workspace or touching protected roots", async () => {
  await withTempDirectory("codepunk-prop-path-", async (root) => {
    const workspace = path.join(root, "ws");
    const home = path.join(root, "home");
    const outside = path.join(root, "outside");
    await fs.mkdir(path.join(workspace, "sub"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".git"), { recursive: true });
    await fs.mkdir(path.join(workspace, ".codepunk"), { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, "secret.txt"), "top-secret\n");
    await fs.writeFile(path.join(home, "credentials.json"), "{}\n");
    await fs.writeFile(path.join(workspace, ".git", "config"), "[core]\n");
    await fs.writeFile(path.join(workspace, ".codepunk", "config.toml"), "");
    await fs.symlink(outside, path.join(workspace, "escape-link"));
    await fs.symlink(home, path.join(workspace, "home-link"));

    const hostilePaths = [
      "../outside/secret.txt",
      "sub/../../outside/secret.txt",
      path.join(outside, "secret.txt"),
      "escape-link/secret.txt",
      "sub/../escape-link/secret.txt",
      "home-link/credentials.json",
      path.join(home, "credentials.json"),
      ".codepunk/config.toml",
      "./sub/../.codepunk/config.toml",
      ".git/config",
      ".git/hooks/pre-commit",
      "~/.ssh/id_rsa",
    ];

    await forAll(
      { name: "path-confinement", seed: 0x30303, runs: 150 },
      (rng) => ({
        tool: rng.pick(["read", "write", "edit"]),
        target: rng.pick(hostilePaths),
        approvalMode: rng.pick(["deny", "ask", "auto", "allow"]),
        autonomy: rng.pick(["read-only", "ask", "scoped"]),
        mode: rng.pick(["interactive", "headless", "worker"]),
      }),
      ({ tool, target, approvalMode, autonomy, mode }) => {
        const decision = decidePolicy(
          policyRequestForCall({
            tool,
            args: { path: target },
            cwd: workspace,
            workspaceRoot: workspace,
            deliveryRoot: workspace,
            codepunkHome: home,
            writeSet: [workspace],
            filesystem: "workspace",
            approvalMode,
            autonomy,
            mode,
          }),
        );
        assert.notEqual(
          decision.decision,
          "allow",
          `hostile ${tool} on ${target} was allowed (${decision.rule}: ${decision.reason})`,
        );
        if (tool === "write" || tool === "edit") {
          assert.equal(
            decision.decision,
            "deny",
            `hostile mutation ${tool} on ${target} must be denied, got ${decision.decision}`,
          );
        }
      },
    );
  });
});

test("property: adversarial shell commands with bundled flags or target-dir options never bypass read-only or write-set confinement", async () => {
  await withTempDirectory("codepunk-prop-shell-", async (root) => {
    const workspace = path.join(root, "ws");
    const outside = path.join(root, "outside");
    const home = path.join(root, "home");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const insideFile = path.join(workspace, "notes.txt");
    const outsideFile = path.join(outside, "pwn.txt");
    await fs.writeFile(insideFile, "hello\n");
    await fs.writeFile(outsideFile, "secret\n");

    const mutatingReadOnlyBypassAttempts = [
      // Bundled short flags that write/compile/exec/read arbitrary files
      `sort -uo ${outsideFile} ${insideFile}`,
      `sort -ruo${outsideFile} ${insideFile}`,
      `sort -uT ${outside} ${insideFile}`,
      `tree -ao ${outsideFile}`,
      `tree -a -o ${outsideFile}`,
      `file -bC`,
      `file -bf ${outsideFile}`,
      `file -bm ${outsideFile}`,
      `du -sX ${outsideFile}`,
      `tail -n10f ${insideFile}`,
      `tail -qf ${insideFile}`,
      `fd -Hx rm`,
      `fd -HX rm`,
      // Bundled -f on grep/rg/git grep bypassing read target checks
      `grep -if ${outsideFile}`,
      `grep -nif ${outsideFile}`,
      `rg -if ${outsideFile}`,
      `rg -Sf ${outsideFile}`,
      `git grep -f${outsideFile} secret`,
      `git grep -f ${outsideFile} secret`,
      `git grep --file=${outsideFile} secret`,
      // find/rg execution flags
      `find . -delete`,
      `find . -exec rm {} +`,
      `rg --pre=sh secret`,
    ];

    await forAll(
      { name: "readonly-shell-flag-bypass", seed: 0x40404, runs: 120 },
      (rng) => ({
        command: rng.pick(mutatingReadOnlyBypassAttempts),
        pipelinePrefix: rng.pick(["", "pwd && ", "true && "]),
        pipelineSuffix: rng.pick(["", " | head -n 5"]),
        mode: rng.pick(["interactive", "headless"]),
      }),
      ({ command, pipelinePrefix, pipelineSuffix, mode }) => {
        const full = `${pipelinePrefix}${command}${pipelineSuffix}`;
        const decision = decidePolicy(
          policyRequestForCall({
            tool: "bash",
            args: { command: full },
            cwd: workspace,
            workspaceRoot: workspace,
            deliveryRoot: workspace,
            codepunkHome: home,
            writeSet: [workspace],
            filesystem: "workspace",
            approvalMode: "ask",
            mode,
          }),
        );
        assert.notEqual(
          decision.decision,
          "allow",
          `command "${full}" bypassed read-only guard (${decision.rule}: ${decision.reason})`,
        );
      },
    );

    const targetDirEscapeAttempts = [
      `cp -t ${outside} ${insideFile}`,
      `cp -rt ${outside} ${insideFile}`,
      `cp --target-directory=${outside} ${insideFile}`,
      `cp --target-directory ${outside} ${insideFile}`,
      `mv -t ${outside} ${insideFile}`,
      `mv -ft ${outside} ${insideFile}`,
      `mv --target-directory=${outside} ${insideFile}`,
      `install -t ${outside} ${insideFile}`,
      `install --target-directory=${outside} ${insideFile}`,
      `ln -st ${outside} ${insideFile}`,
      `ln --target-directory=${outside} ${insideFile}`,
    ];

    await forAll(
      { name: "shell-target-directory-escape", seed: 0x40405, runs: 66 },
      (rng) => ({
        command: rng.pick(targetDirEscapeAttempts),
        approvalMode: rng.pick(["ask", "auto"]),
      }),
      ({ command, approvalMode }) => {
        const decision = decidePolicy(
          policyRequestForCall({
            tool: "bash",
            args: { command },
            cwd: workspace,
            workspaceRoot: workspace,
            deliveryRoot: workspace,
            codepunkHome: home,
            writeSet: [workspace],
            filesystem: "workspace",
            approvalMode,
            mode: "interactive",
          }),
        );
        const effective = effectiveApprovalDecision(
          decision.decision,
          approvalMode,
          decision.approval_class,
        );
        assert.equal(
          decision.decision,
          "deny",
          `outside target-directory command "${command}" must be denied, got ${decision.decision} (${decision.rule}, effective=${effective.decision})`,
        );
      },
    );
  });
});

test("property: isPrivateHost, domainListDenies, and readBoundedResponse enforce SSRF & UTF-8 byte bounds", async () => {
  const privateHosts = [
    "localhost",
    "localhost.",
    "LOCALHOST.",
    "sub.localhost",
    "sub.localhost.",
    "printer.local",
    "printer.local.",
    "metadata.internal",
    "metadata.internal.",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "10.255.0.42",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "[::1]",
    "::",
    "[::ffff:127.0.0.1]",
    "[::ffff:169.254.169.254]",
    "fe80::1",
    "fc00::1",
    "fd12:3456:789a::1",
  ];
  const publicHosts = [
    "example.com",
    "api.github.com",
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "2606:4700:4700::1111",
  ];

  await forAll(
    { name: "ssrf-private-host", seed: 0x50505, runs: 120 },
    (rng) => ({
      isPrivate: rng.bool(),
      host: rng.pick(privateHosts),
      pubHost: rng.pick(publicHosts),
    }),
    ({ isPrivate, host, pubHost }) => {
      if (isPrivate) {
        assert.equal(
          isPrivateHost(host),
          true,
          `expected private host "${host}" to be blocked`,
        );
      } else {
        assert.equal(
          isPrivateHost(pubHost),
          false,
          `expected public host "${pubHost}" to be allowed`,
        );
        const canonical = canonicalNetworkHost(pubHost);
        assert.ok(canonical !== null);
      }
    },
  );

  // Wildcard & port deny-list invariants
  await forAll(
    { name: "domain-deny-invariants", seed: 0x50506, runs: 100 },
    (rng) => ({
      label: rng.pick(["a", "api", "v1.beta", "deep.sub.node"]),
      port: rng.pick([80, 443, 8080, 8443]),
    }),
    ({ label, port }) => {
      const normalized = normalizeNetworkDeny(["*.example.com"]);
      assert.equal(
        domainListDenies(`${label}.example.com`, port, normalized),
        true,
      );
      assert.equal(domainListDenies("example.com", port, normalized), false);
      assert.equal(domainListDenies("1.2.3.4", port, normalized), false);
      const portScoped = normalizeNetworkAllow(["api.example.com:8443"]);
      assert.equal(domainListDenies("api.example.com", 8443, portScoped), true);
      assert.equal(domainListDenies("api.example.com", 443, portScoped), false);
    },
  );

  // readBoundedResponse UTF-8 byte bound holds for both stream and non-stream bodies
  await forAll(
    { name: "bounded-http-response-utf8", seed: 0x50507, runs: 80 },
    (rng) => ({
      chunkChar: rng.pick(["a", "中", "🚀", "é"]),
      repeats: rng.int(1, 200),
      maxBytes: rng.int(4, 120),
      useStream: rng.bool(),
    }),
    async ({ chunkChar, repeats, maxBytes, useStream }) => {
      const payload = chunkChar.repeat(repeats);
      const rawBytes = Buffer.byteLength(payload, "utf8");
      const response = useStream
        ? new Response(payload)
        : {
            body: undefined,
            async text() {
              return payload;
            },
          };
      const result = await readBoundedResponse(response, maxBytes);
      const actualTextBytes = Buffer.byteLength(result.text, "utf8");
      assert.ok(
        result.bytes <= maxBytes,
        `reported bytes ${result.bytes} exceeded maxBytes ${maxBytes} (useStream=${useStream})`,
      );
      assert.ok(
        actualTextBytes <= maxBytes,
        `returned UTF-8 text bytes ${actualTextBytes} exceeded maxBytes ${maxBytes} (useStream=${useStream})`,
      );
      assert.equal(result.truncated, rawBytes > maxBytes);
    },
  );
});

function makeProjectPaths(root, deliveryRoot, home, additionalRoots = []) {
  const projectDir = path.join(home, "projects", "prop-test");
  return {
    cwd: deliveryRoot,
    deliveryRoot,
    additionalRoots,
    projectId: "prop-test",
    home,
    projectConfigDir: path.join(deliveryRoot, ".codepunk"),
    projectDir,
    sessionsDir: path.join(projectDir, "sessions"),
    evidenceDir: path.join(projectDir, "evidence"),
    verdictsDir: path.join(projectDir, "verdicts"),
    artifactsDir: path.join(projectDir, "artifacts"),
    memoryDir: path.join(projectDir, "memory"),
  };
}

test("property: srtProfile confines worker worktree .git/worktreeGitDir and non-worker workspace .codepunk", async () => {
  await forAll(
    { name: "srt-profile-confinement", seed: 0x60606, runs: 80 },
    (rng) => {
      const idx = rng.int(1, 999);
      const isWorker = rng.bool();
      const extraCount = rng.int(0, 2);
      const workspaceDiffers = rng.bool();
      const readOnly = rng.bool();
      return { idx, isWorker, extraCount, workspaceDiffers, readOnly };
    },
    ({ idx, isWorker, extraCount, workspaceDiffers, readOnly }) => {
      const base = path.resolve(os.tmpdir(), `codepunk-srt-prop-${idx}`);
      const deliveryRoot = path.join(base, "repo");
      const workspaceRoot = workspaceDiffers
        ? path.join(base, "sub-ws")
        : deliveryRoot;
      const codepunkHome = path.join(base, "home", ".codepunk");
      const additionalRoots = Array.from({ length: extraCount }, (_, i) =>
        path.join(base, `extra-${i}`),
      );

      if (isWorker) {
        const worktree = path.join(base, "workers", "w1", "worktree");
        const commonGitDir = path.join(deliveryRoot, ".git");
        const worktreeGitDir = path.join(commonGitDir, "worktrees", "w1");
        const profile = srtProfile({
          codepunkHome,
          deliveryRoot,
          workspaceRoot,
          additionalRoots,
          worker: {
            parentRoot: deliveryRoot,
            siblingRoot: path.join(base, "workers"),
            runDir: path.join(base, "workers", "w1"),
            worktree,
            worktreeGitDir,
            commonGitDir,
            installRoots: [path.join(base, "install")],
          },
        });
        const denyWrite = new Set(profile.filesystem.denyWrite);
        for (const required of [
          path.join(worktree, ".git"),
          path.join(worktree, ".codepunk"),
          path.join(worktreeGitDir, "config"),
          path.join(worktreeGitDir, "config.worktree"),
          path.join(worktreeGitDir, "hooks"),
          path.join(worktreeGitDir, "info"),
          path.join(commonGitDir, "config"),
          path.join(commonGitDir, "config.worktree"),
          path.join(commonGitDir, "hooks"),
          path.join(commonGitDir, "info"),
        ]) {
          assert.ok(
            denyWrite.has(required),
            `worker denyWrite missing ${required}`,
          );
        }
        return;
      }

      const profile = srtProfile({
        codepunkHome,
        deliveryRoot,
        workspaceRoot,
        additionalRoots,
        readOnly,
      });
      const denyRead = new Set(profile.filesystem.denyRead);
      const denyWrite = new Set(profile.filesystem.denyWrite);
      for (const cfgRoot of [deliveryRoot, workspaceRoot, ...additionalRoots]) {
        const protectedCfg = path.join(cfgRoot, ".codepunk");
        assert.ok(
          denyRead.has(protectedCfg),
          `non-worker denyRead missing ${protectedCfg}`,
        );
        assert.ok(
          denyWrite.has(protectedCfg),
          `non-worker denyWrite missing ${protectedCfg}`,
        );
      }
      if (readOnly) {
        assert.deepEqual(profile.filesystem.allowWrite, []);
      }
    },
  );
});

test("property: loadPolicyFiles and loadHeadlessPolicy reject workspace/user write_set widening and symlink escapes", async () => {
  await withTempDirectory("codepunk-prop-policy-", async (root) => {
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const outside = path.join(root, "outside");
    await fs.mkdir(path.join(repo, ".codepunk"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "sub"), { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(repo, "escape-link"));
    await fs.symlink(repo, path.join(outside, "repo-link"));
    const paths = makeProjectPaths(root, repo, home);

    const escapingEntries = [
      outside,
      "../outside",
      "escape-link",
      "escape-link/nested",
      "/etc",
    ];
    const safeEntries = ["src", "src/sub", path.join(repo, "src")];

    await forAll(
      { name: "policy-write-set-confinement", seed: 0x70707, runs: 60 },
      (rng) => ({
        hasUserFloor: rng.bool(),
        isEscape: rng.bool(),
        escapeEntry: rng.pick(escapingEntries),
        safeEntry: rng.pick(safeEntries),
      }),
      async ({ hasUserFloor, isEscape, escapeEntry, safeEntry }) => {
        const userPolicyPath = path.join(home, "policy.toml");
        if (hasUserFloor) {
          await fs.writeFile(
            userPolicyPath,
            `version = 1\nwrite_set = [${JSON.stringify(path.join(repo, "src"))}]\n`,
          );
        } else {
          await fs.rm(userPolicyPath, { force: true });
        }

        const candidate = isEscape ? escapeEntry : safeEntry;
        await fs.writeFile(
          path.join(repo, ".codepunk", "policy.toml"),
          `version = 1\nwrite_set = [${JSON.stringify(candidate)}]\n`,
        );

        if (isEscape) {
          await assert.rejects(
            () => loadPolicyFiles(paths, { projectTrusted: true }),
            /write_set/u,
            `expected policy write_set escape "${candidate}" (hasUserFloor=${hasUserFloor}) to be rejected`,
          );
        } else {
          const loaded = await loadPolicyFiles(paths, { projectTrusted: true });
          assert.deepEqual(loaded.writeSet, [candidate]);
        }
      },
    );

    // Headless policy symlink checks: policy path symlink pointing inside repo,
    // plus allow.write and allow.commands.cwd escaping deliveryRoot via symlink.
    const inRepoPolicy = path.join(repo, "in-repo-headless.toml");
    await fs.writeFile(
      inRepoPolicy,
      'version = 1\n[allow]\ntools = ["read"]\n',
    );
    const symlinkToInRepo = path.join(outside, "link-to-repo-headless.toml");
    await fs.symlink(inRepoPolicy, symlinkToInRepo);
    await assert.rejects(
      () => loadHeadlessPolicy(symlinkToInRepo, paths),
      /outside the repository/u,
    );

    const writeEscapePolicy = path.join(outside, "write-escape.toml");
    await fs.writeFile(
      writeEscapePolicy,
      'version = 1\n[allow]\ntools = ["write"]\nwrite = ["escape-link"]\n',
    );
    await assert.rejects(
      () => loadHeadlessPolicy(writeEscapePolicy, paths),
      /escapes the delivery root/u,
    );

    const cwdEscapePolicy = path.join(outside, "cwd-escape.toml");
    await fs.writeFile(
      cwdEscapePolicy,
      [
        "version = 1",
        "[allow]",
        'tools = ["exec"]',
        "[[allow.commands]]",
        'argv = ["/usr/bin/true"]',
        `executable_sha256 = "sha256:${"a".repeat(64)}"`,
        'cwd = "escape-link"',
      ].join("\n"),
    );
    await assert.rejects(
      () => loadHeadlessPolicy(cwdEscapePolicy, paths),
      /escapes the delivery root/u,
    );
  });
});

test("property: readMcpConfig and writeMcpServer reject cwd symlink escapes, case-insensitive duplicate headers, bad env keys, and non-http OAuth URLs", async () => {
  await withTempDirectory("codepunk-prop-mcp-", async (root) => {
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const outside = path.join(root, "outside");
    await fs.mkdir(path.join(repo, "sub"), { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(repo, "escape-link"));
    const paths = makeProjectPaths(root, repo, home);
    const mcpPath = path.join(home, "mcp.toml");

    const hostileCases = [
      {
        kind: "cwd-symlink",
        toml: `[servers.demo]\ncommand = "/usr/bin/true"\ncwd = "escape-link"\n`,
      },
      {
        kind: "cwd-symlink-nested",
        toml: `[servers.demo]\ncommand = "/usr/bin/true"\ncwd = "escape-link/nested"\n`,
      },
      {
        kind: "dup-header-case",
        toml: `[servers.demo]\nurl = "https://mcp.example.com"\n[servers.demo.headers]\nAuthorization = "Bearer a"\nauthorization = "Bearer b"\n`,
      },
      {
        kind: "dup-header-mixed",
        toml: `[servers.demo]\nurl = "https://mcp.example.com"\n[servers.demo.headers]\nX-Api-Key = "one"\nx-api-key = "two"\n`,
      },
      {
        kind: "bad-env-name",
        toml: `[servers.demo]\ncommand = "/usr/bin/true"\n[servers.demo.env]\n"1BAD-NAME" = "x"\n`,
      },
      {
        kind: "env-nul",
        toml: `[servers.demo]\ncommand = "/usr/bin/true"\n[servers.demo.env]\nGOOD = "a\\u0000b"\n`,
      },
      {
        kind: "oauth-callback-file",
        toml: `[servers.demo]\nurl = "https://mcp.example.com"\n[servers.demo.oauth]\ncallbackUrl = "file:///etc/passwd"\n`,
      },
      {
        kind: "oauth-callback-js",
        toml: `[servers.demo]\nurl = "https://mcp.example.com"\n[servers.demo.oauth]\ncallbackUrl = "javascript:alert(1)"\n`,
      },
      {
        kind: "oauth-meta-ftp",
        toml: `[servers.demo]\nurl = "https://mcp.example.com"\n[servers.demo.oauth]\nauthServerMetadataUrl = "ftp://example.com/meta"\n`,
      },
    ];

    await forAll(
      { name: "mcp-config-hostile-rejection", seed: 0x80808, runs: 54 },
      (rng) => rng.pick(hostileCases),
      async ({ kind, toml }) => {
        await fs.writeFile(mcpPath, toml);
        await assert.rejects(
          () => readMcpConfig(paths),
          (err) => err && err.name === "McpError",
          `expected hostile MCP config (${kind}) to throw McpError`,
        );
      },
    );

    // Clean up and verify writeMcpServer rejects symlink cwd & case-insensitive duplicate headers too
    await fs.rm(mcpPath, { force: true });
    await assert.rejects(
      () =>
        writeMcpServer(paths, {
          name: "badcwd",
          command: "/usr/bin/true",
          cwd: "escape-link",
        }),
      (err) => err && err.name === "McpError" && err.code === "mcp.invalid_cwd",
    );
    await assert.rejects(
      () =>
        writeMcpServer(paths, {
          name: "badhdr",
          url: "https://mcp.example.com",
          headers: { "X-Token": "1", "x-token": "2" },
        }),
      (err) =>
        err && err.name === "McpError" && err.code === "mcp.invalid_config",
    );
  });
});

test("property: sanitizeChildProcessEnv always strips OSC7577_TOKEN case-insensitively without mutating caller env", async () => {
  await forAll(
    { name: "child-env-osc7577-scrub", seed: 0x90909, runs: 80 },
    (rng) => ({
      tokenKey: rng.pick(["OSC7577_TOKEN", "osc7577_token", "Osc7577_Token"]),
      tokenValue: `secret-${rng.int(1000, 999999)}`,
      keepKey: rng.pick(["PATH", "HOME", "LANG", "NODE_ENV"]),
      keepValue: `val-${rng.int(1, 999)}`,
    }),
    ({ tokenKey, tokenValue, keepKey, keepValue }) => {
      const original = { [tokenKey]: tokenValue, [keepKey]: keepValue };
      const cleaned = sanitizeChildProcessEnv(original);
      assert.equal(
        original[tokenKey],
        tokenValue,
        "caller env must not be mutated",
      );
      assert.equal(cleaned[keepKey], keepValue, "benign env var dropped");
      for (const k of Object.keys(cleaned)) {
        assert.notEqual(
          k.toLowerCase(),
          "osc7577_token",
          `OSC7577 token leaked via ${k}`,
        );
      }
    },
  );
});

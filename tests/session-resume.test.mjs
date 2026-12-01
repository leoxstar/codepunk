import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { importCore, importSource } from "./support/core.mjs";
import {
  ensureBuilt,
  withTempDirectory,
  withoutAmbientProviderEnv,
} from "./support/helpers.mjs";

const core = await importCore();

const execFileAsync = promisify(execFile);
const BASE_ENV = withoutAmbientProviderEnv();

const { ResumeHint, formatResumeHint, resumeCommand, sessionHasConversation } =
  await importSource("packages/cli/src/exit-hint.ts");
const { matchSessionChoice, resolveResumeTarget, resumeChoiceLabel } =
  await importSource("packages/cli/src/session-resume.ts");
const { parseCli } = await importSource("packages/cli/src/args/parse.ts");
const {
  TerminalResumeReporter,
  buildTerminalResumeCommand,
  takeProgramResumeToken,
} = await importSource("packages/cli/src/terminal-resume.ts");

function session(sessionId, kinds) {
  return { sessionId, allEvents: kinds.map((kind) => ({ kind })) };
}

function fakeOutput({ isTTY = true, color = false, fail = false } = {}) {
  const writes = [];
  return {
    writes,
    output: () => ({
      isTTY,
      color,
      write: (text) => {
        if (fail) {
          throw new Error("EIO");
        }
        writes.push(text);
      },
    }),
  };
}

const ENTRIES = [
  {
    id: "01KAAAAAAAAAAAAAAAAAAAAAAA",
    updated_at: "2026-11-23T10:00:00.000Z",
    title: "fix login",
    parent_session_id: null,
  },
  {
    id: "01KAAAAAAAAAAAAAAAAAAAAAAB",
    updated_at: "2026-11-22T10:00:00.000Z",
    title: null,
    parent_session_id: "01KAAAAAAAAAAAAAAAAAAAAAAA",
  },
  {
    id: "01KBBBBBBBBBBBBBBBBBBBBBBB",
    updated_at: "2026-11-21T10:00:00.000Z",
    title: "docs",
    parent_session_id: null,
  },
];

function noSearch() {
  throw new Error("search must not run for this argument");
}

test("only a session with a conversation is worth a resume hint", () => {
  assert.equal(sessionHasConversation(session("s1", ["user/input"])), true);
  assert.equal(sessionHasConversation(session("s1", ["session/forked"])), true);
  assert.equal(
    sessionHasConversation(
      session("s1", ["trust/decision", "context/loaded", "mcp/server_start"]),
    ),
    false,
  );
  assert.equal(sessionHasConversation(session("s1", [])), false);
});

test("the resume hint names the product command, not Pi", () => {
  assert.equal(resumeCommand("01KABC_d-9"), "codepunk resume 01KABC_d-9");
  assert.equal(resumeCommand("has space"), 'codepunk resume "has space"');
  assert.equal(
    formatResumeHint("01KABC", false),
    "To resume this session: codepunk resume 01KABC\n",
  );
  assert.equal(
    formatResumeHint("01KABC", true),
    "\u001b[2mTo resume this session:\u001b[0m codepunk resume 01KABC\n",
  );
  assert.doesNotMatch(formatResumeHint("01KABC", false), /\bpi\b/u);
});

test("an armed hint prints exactly once on a TTY", () => {
  const sink = fakeOutput();
  const hint = new ResumeHint(sink.output);
  hint.arm(session("01KABC", ["user/input"]));
  assert.equal(hint.armedSessionId, "01KABC");
  assert.equal(hint.print(), true);
  assert.equal(hint.print(), false);
  assert.deepEqual(sink.writes, [
    "To resume this session: codepunk resume 01KABC\n",
  ]);
});

test("the hint stays silent without a conversation, a TTY, or arming", () => {
  const empty = fakeOutput();
  const emptyHint = new ResumeHint(empty.output);
  emptyHint.arm(session("01KABC", ["context/loaded"]));
  assert.equal(emptyHint.armedSessionId, null);
  assert.equal(emptyHint.print(), false);
  assert.deepEqual(empty.writes, []);

  const piped = fakeOutput({ isTTY: false });
  const pipedHint = new ResumeHint(piped.output);
  pipedHint.arm(session("01KABC", ["user/input"]));
  assert.equal(pipedHint.print(), false);
  assert.deepEqual(piped.writes, []);

  const unarmed = fakeOutput();
  assert.equal(new ResumeHint(unarmed.output).print(), false);
  assert.deepEqual(unarmed.writes, []);

  const disarmed = fakeOutput();
  const disarmedHint = new ResumeHint(disarmed.output);
  disarmedHint.arm(session("01KABC", ["user/input"]));
  disarmedHint.disarm();
  assert.equal(disarmedHint.print(), false);
  assert.deepEqual(disarmed.writes, []);
});

test("a dead terminal does not turn exit into a crash", () => {
  const broken = fakeOutput({ fail: true });
  const hint = new ResumeHint(broken.output);
  hint.arm(session("01KABC", ["user/input"]));
  assert.equal(hint.print(), false);
});

test("the exit listener is registered once and removable", () => {
  const hint = new ResumeHint(fakeOutput().output);
  const before = process.listenerCount("exit");
  const remove = hint.installOnExit();
  assert.equal(process.listenerCount("exit"), before + 1);
  remove();
  assert.equal(process.listenerCount("exit"), before);
});

test("session ids match exactly or by unique prefix only", () => {
  assert.equal(
    matchSessionChoice(ENTRIES, "01KAAAAAAAAAAAAAAAAAAAAAAB")?.id,
    "01KAAAAAAAAAAAAAAAAAAAAAAB",
  );
  assert.equal(
    matchSessionChoice(ENTRIES, "01KB")?.id,
    "01KBBBBBBBBBBBBBBBBBBBBBBB",
  );
  assert.equal(matchSessionChoice(ENTRIES, "01KA"), null);
  assert.equal(matchSessionChoice(ENTRIES, "zzz"), null);
});

test("resume resolves latest, ids, and an empty argument", async () => {
  const latest = await resolveResumeTarget(ENTRIES, "latest", noSearch);
  assert.equal(latest.kind, "session");
  assert.equal(latest.entry.id, ENTRIES[0].id);

  const byPrefix = await resolveResumeTarget(ENTRIES, " 01KB ", noSearch);
  assert.equal(byPrefix.kind, "session");
  assert.equal(byPrefix.entry.id, ENTRIES[2].id);

  const picker = await resolveResumeTarget(ENTRIES, "", noSearch);
  assert.equal(picker.kind, "choose");
  assert.equal(picker.title, "Resume session");
  assert.deepEqual(
    picker.entries.map((entry) => entry.id),
    ENTRIES.map((entry) => entry.id),
  );

  const single = await resolveResumeTarget([ENTRIES[1]], "", noSearch);
  assert.equal(single.kind, "session");
  assert.equal(single.entry.id, ENTRIES[1].id);

  const none = await resolveResumeTarget([], "latest", noSearch);
  assert.deepEqual(none, {
    kind: "none",
    message: "No sessions in this project.",
  });
});

test("the resume picker is bounded and says how to narrow it", async () => {
  const many = Array.from({ length: 25 }, (_, index) => ({
    id: `S${String(index).padStart(3, "0")}`,
    updated_at: "2026-11-23T10:00:00.000Z",
    title: null,
    parent_session_id: null,
  }));
  const picker = await resolveResumeTarget(many, "", noSearch);
  assert.equal(picker.kind, "choose");
  assert.equal(picker.entries.length, 20);
  assert.match(picker.title, /showing 20 of 25; pass text to search/u);
});

test("resume text falls back to search in relevance order", async () => {
  const queries = [];
  const search = async (query) => {
    queries.push(query);
    return query === "login"
      ? [ENTRIES[0].id, ENTRIES[0].id, "unknown-session"]
      : query === "everything"
        ? [ENTRIES[2].id, ENTRIES[0].id]
        : [];
  };
  const one = await resolveResumeTarget(ENTRIES, "login", search);
  assert.equal(one.kind, "session");
  assert.equal(one.entry.id, ENTRIES[0].id);

  const several = await resolveResumeTarget(ENTRIES, "everything", search);
  assert.equal(several.kind, "choose");
  assert.equal(several.title, "Resume matching session");
  assert.deepEqual(
    several.entries.map((entry) => entry.id),
    [ENTRIES[2].id, ENTRIES[0].id],
  );

  const missing = await resolveResumeTarget(ENTRIES, "nothing", search);
  assert.deepEqual(missing, {
    kind: "none",
    message: "No session id, title, or event excerpt matches nothing.",
  });
  // An ambiguous id prefix is not a match, so it is searched as text.
  await resolveResumeTarget(ENTRIES, "01KA", search);
  assert.deepEqual(queries, ["login", "everything", "nothing", "01KA"]);
});

test("resume choice labels show id, time, title, and parent", () => {
  assert.equal(
    resumeChoiceLabel(ENTRIES[1]),
    "01KAAAAAAAAAAAAAAAAAAAAAAB  2026-11-22T10:00:00.000Z  (untitled)  from 01KAAAAAAAAAAAAAAAAAAAAAAA",
  );
});

async function runCli(args, cwd, home) {
  return execFileAsync(process.execPath, [await ensureBuilt(), ...args], {
    cwd,
    env: { ...BASE_ENV, CODEPUNK_HOME: home, NO_COLOR: "1" },
  });
}

test("codepunk resume is documented and refuses unsafe combinations", async () => {
  await withTempDirectory("codepunk-resume-cli-", async (root) => {
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: project });

    const help = await runCli(["--help"], project, home);
    assert.match(help.stdout, /codepunk resume \[session-id\|latest\|text\]/u);
    const scoped = await runCli(["resume", "--help"], project, home);
    assert.match(scoped.stdout, /codepunk resume latest/u);
    assert.doesNotMatch(scoped.stdout, /codepunk \[options\]/u);
    const completion = await runCli(["completion", "bash"], project, home);
    assert.match(completion.stdout, /\bresume\b/u);

    for (const [flags, named] of [
      [["--session", "abc"], "--session"],
      [["--continue"], "--continue"],
      [["--fork", "abc"], "--fork"],
      [["--new-session"], "--new-session"],
      [["-p"], "--print"],
    ]) {
      await assert.rejects(
        () => runCli(["resume", ...flags], project, home),
        (error) => {
          assert.equal(error.code, 1);
          assert.match(
            error.stderr,
            new RegExp(`resume cannot be combined with ${named}`, "u"),
          );
          return true;
        },
      );
    }

    // execFile gives the child pipes, not a terminal.
    await assert.rejects(
      () => runCli(["resume", "latest"], project, home),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /resume needs an interactive terminal/u);
        return true;
      },
    );
  });
});

test("W-02: print mode exits promptly without hanging when resuming a stale session", async () => {
  await withTempDirectory("codepunk-w02-stale-print-", async (root) => {
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: project });

    // Create a session with an agent-state snapshot followed by a non-benign uncommitted event.
    const paths = core.projectPaths(await core.findDeliveryRoot(project), home);
    await core.ensureCodepunkHome(paths.home);
    await core.ensureProjectRegistration(
      await core.findDeliveryRoot(project),
      paths,
    );
    const store = await core.SessionStore.create({
      rootDir: paths.home,
      cwd: paths.cwd,
      projectRoot: paths.deliveryRoot,
      projectId: paths.projectId,
    });
    const writer = await store.acquireWriter();
    await store.saveAgentState(
      {
        type: "session",
        id: "pi-stale-test",
        cwd: paths.cwd,
        timestamp: new Date().toISOString(),
      },
      [],
      { entries: [], leafId: null },
    );
    await store.append("user/input", {
      run_id: "run-1",
      text: "uncommitted",
    });
    await writer.release();

    // Configure a dummy model so createRuntime reaches MCP/sandbox/session resume.
    await fs.writeFile(
      path.join(home, "models.json"),
      `${JSON.stringify(
        {
          providers: {
            stub: {
              api: "openai-completions",
              baseUrl: "http://127.0.0.1:1/v1",
              apiKey: "stub-key",
              models: [
                {
                  id: "stub-model",
                  name: "stub-model",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8192,
                  maxTokens: 1024,
                },
              ],
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    await fs.writeFile(
      path.join(home, "config.toml"),
      '[model]\nprovider = "stub"\nid = "stub-model"\n',
    );

    const cli = await ensureBuilt();
    const started = Date.now();
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [cli, "-p", "hi", "--session", store.sessionId],
          {
            cwd: project,
            env: { ...BASE_ENV, CODEPUNK_HOME: home, NO_COLOR: "1" },
            timeout: 10_000,
          },
        ),
      (error) => {
        assert.equal(
          error.killed,
          false,
          "process timed out instead of exiting",
        );
        assert.equal(error.code, 1);
        const matches =
          error.stderr.match(
            /refusing to resume with a stale model transcript/gu,
          ) ?? [];
        assert.equal(matches.length, 1, error.stderr);
        return true;
      },
    );
    assert.ok(
      Date.now() - started < 10_000,
      "stale session rejection took >= 10s",
    );
  });
});

test("OSC 7577 buildTerminalResumeCommand preserves restriction flags and round-trips through parseCliArgs", () => {
  const cwd = path.resolve("/tmp/codepunk-resume-workspace");
  const extraDir = path.resolve("/tmp/codepunk-extra-dir");
  const rulesPath = path.resolve("/tmp/codepunk-rules.toml");

  const restricted = parseCli([
    "--approval",
    "deny",
    "--autonomy",
    "scoped",
    "--scoped-rules",
    rulesPath,
    "--sandbox",
    "required",
    "--filesystem",
    "workspace",
    "--tools",
    "read,grep",
    "--network-allow",
    "api.example.com",
    "--network-deny",
    "bad.example.com",
    "--no-trust",
    "--no-skills",
    "--no-plugins",
    "--no-mcp",
    "--memory",
    "false",
    "--add-dir",
    extraDir,
  ]);
  const cmd = buildTerminalResumeCommand(
    restricted,
    "01KAAAAAAAAAAAAAAAAAAAAAAA",
    cwd,
  );
  assert.equal(cmd.argv[0], "codepunk");
  assert.equal(cmd.cwd, cwd);
  const reparsed = parseCli(cmd.argv.slice(1));
  assert.equal(reparsed.session, "01KAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(reparsed.approval, "deny");
  assert.equal(reparsed.autonomy, "scoped");
  assert.equal(reparsed.scopedRules, rulesPath);
  assert.equal(reparsed.sandbox, "required");
  assert.equal(reparsed.filesystem, "workspace");
  assert.deepEqual(reparsed.tools, ["read", "grep"]);
  assert.deepEqual(reparsed.networkAllow, ["api.example.com"]);
  assert.deepEqual(reparsed.networkDeny, ["bad.example.com"]);
  assert.equal(reparsed.trust, "untrusted");
  assert.equal(reparsed.noSkills, true);
  assert.equal(reparsed.noPlugins, true);
  assert.equal(reparsed.noMcp, true);
  assert.equal(reparsed.memory, false);
  assert.deepEqual(reparsed.additionalDirs, [extraDir]);

  const readOnlyProfile = parseCli([
    "--permission-mode",
    "read-only",
    "--bare",
  ]);
  const readOnlyCmd = buildTerminalResumeCommand(
    readOnlyProfile,
    "01KBBBBBBBBBBBBBBBBBBBBBBB",
    cwd,
  );
  assert.deepEqual(readOnlyCmd.argv, [
    "codepunk",
    "--session",
    "01KBBBBBBBBBBBBBBBBBBBBBBB",
    "--permission-mode",
    "read-only",
    "--bare",
  ]);
  const reparsedReadOnly = parseCli(readOnlyCmd.argv.slice(1));
  assert.equal(reparsedReadOnly.permissionMode, "read-only");
  assert.equal(reparsedReadOnly.bare, true);
});

test("OSC 7577 buildTerminalResumeCommand never emits privilege-widening flags", () => {
  const cwd = path.resolve("/tmp/codepunk-resume-safe");
  const wideningInvocations = [
    ["--dangerously-bypass-approvals-and-sandbox"],
    [
      "--permission-mode",
      "full-access",
      "--dangerously-bypass-approvals-and-sandbox",
    ],
    ["--permission-mode", "auto"],
    ["--permission-mode", "auto-approve"],
    [
      "--approval",
      "allow",
      "--sandbox",
      "uncovered",
      "--allow-unsandboxed-shell",
    ],
    ["--approval", "auto"],
    ["--trust", "--allow-plugins"],
    ["--trust-resources", "config,policy,skills"],
    ["--filesystem", "full", "--dangerously-bypass-approvals-and-sandbox"],
  ];
  const forbiddenFlags = new Set([
    "--dangerously-bypass-approvals-and-sandbox",
    "--allow-unsandboxed-shell",
    "--allow-plugins",
    "--trust",
    "--trust-resources",
  ]);
  for (const args of wideningInvocations) {
    const parsed = parseCli(args);
    const cmd = buildTerminalResumeCommand(
      parsed,
      "01KCCCCCCCCCCCCCCCCCCCCCCC",
      cwd,
    );
    for (const token of cmd.argv) {
      assert.ok(
        !forbiddenFlags.has(token),
        `forbidden privilege-widening flag ${token} emitted for ${args.join(" ")}`,
      );
    }
    const reparsed = parseCli(cmd.argv.slice(1));
    assert.equal(reparsed.dangerouslyBypass, false);
    assert.equal(reparsed.allowUnsandboxedShell, false);
    assert.equal(reparsed.allowPlugins, false);
    assert.notEqual(reparsed.trust, "trusted");
    assert.equal(reparsed.trustResources, undefined);
    assert.notEqual(reparsed.permissionMode, "full-access");
    assert.notEqual(reparsed.permissionMode, "auto");
    assert.notEqual(reparsed.permissionMode, "auto-approve");
    assert.notEqual(reparsed.approval, "allow");
    assert.notEqual(reparsed.approval, "auto");
    assert.notEqual(reparsed.sandbox, "uncovered");
    assert.notEqual(reparsed.filesystem, "full");
  }
});

test("OSC 7577 TerminalResumeReporter authenticates reports, strips env token, deduplicates, and clears", () => {
  const env = { OSC7577_TOKEN: "secret-terminal-token" };
  const token = takeProgramResumeToken(env);
  assert.equal(token, "secret-terminal-token");
  assert.equal("OSC7577_TOKEN" in env, false);

  const out = fakeOutput({ isTTY: true });
  const options = parseCli(["--permission-mode", "read-only"]);
  const reporter = new TerminalResumeReporter(token, options, {
    output: out.output,
    pid: 4242,
    nowSeconds: () => 1_700_000_000,
  });
  const cwd = path.resolve("/tmp/codepunk-osc7577");

  // Empty sessions produce no report.
  reporter.report(
    session("01KAAAAAAAAAAAAAAAAAAAAAAA", ["trust/decision"]),
    cwd,
  );
  assert.equal(out.writes.length, 0);

  // First conversation event reports a valid MAC-authenticated OSC 7577 frame.
  reporter.report(
    session("01KAAAAAAAAAAAAAAAAAAAAAAA", ["trust/decision", "user/input"]),
    cwd,
  );
  assert.equal(out.writes.length, 1);
  const frame = out.writes[0];
  const match = frame.match(/^\u001b\]7577;(.+):mac=([0-9a-f]{64})\u001b\\$/u);
  assert.ok(match, `unexpected OSC 7577 frame: ${JSON.stringify(frame)}`);
  const [, body, mac] = match;
  const expectedMac = createHash("sha256")
    .update(`${body}:${token}`, "utf8")
    .digest("hex");
  assert.equal(mac, expectedMac);
  assert.match(body, /^pid=4242:time=1700000000:argv=[^:]+:cwd=[^:]+$/u);

  // Duplicate report is skipped; reportAgain re-emits after SIGCONT.
  reporter.report(session("01KAAAAAAAAAAAAAAAAAAAAAAA", ["user/input"]), cwd);
  assert.equal(out.writes.length, 1);
  reporter.reportAgain();
  assert.equal(out.writes.length, 2);

  // Control characters in session id clear rather than keeping a stale command.
  reporter.report(session("bad\x1bsession", ["user/input"]), cwd);
  assert.equal(out.writes.length, 3);
  assert.match(out.writes[2], /clear=1/u);

  // Re-report then clear on user quit.
  reporter.report(session("01KAAAAAAAAAAAAAAAAAAAAAAA", ["user/input"]), cwd);
  assert.equal(out.writes.length, 4);
  reporter.clear();
  assert.equal(out.writes.length, 5);
  assert.match(out.writes[4], /clear=1/u);
  reporter.clear();
  assert.equal(out.writes.length, 5);

  // Non-TTY output stays completely silent.
  const nonTty = fakeOutput({ isTTY: false });
  const silent = new TerminalResumeReporter(token, options, {
    output: nonTty.output,
    pid: 4242,
    nowSeconds: () => 1_700_000_000,
  });
  silent.report(session("01KAAAAAAAAAAAAAAAAAAAAAAA", ["user/input"]), cwd);
  assert.equal(nonTty.writes.length, 0);
});

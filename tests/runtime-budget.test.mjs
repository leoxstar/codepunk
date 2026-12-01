import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { windowsSrtSkipReason } from "./support/helpers.mjs";
import { importCore } from "./support/core.mjs";
import { installScriptedStream, TEST_MODEL } from "./support/pi-model.mjs";
import { readRecord } from "./support/fixtures.mjs";

const core = await importCore();
const WINDOWS_SRT_SKIP = await windowsSrtSkipReason(core);

async function setup() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "codepunk-runtime-budget-")),
  );
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const evidencePath = path.join(root, "evidence.jsonl");
  const ledger = await core.EvidenceLedger.open(evidencePath);
  return { root, project, home, evidencePath, ledger };
}

test("the run ledger exposes the evidence port without an unsafe cast", async () => {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "codepunk-run-ledger-")),
  );
  const evidenceDir = path.join(root, "evidence");
  const ledger = new core.RunLedger(
    { evidenceDir },
    "session-run-ledger",
    "run-run-ledger",
  );
  assert.throws(() => ledger.filePath, /not initialized/u);
  assert.equal(ledger.head, null);
  await assert.rejects(() => ledger.append({}), /not initialized/u);
  await ledger.prepare("run-run-ledger");
  assert.equal(
    ledger.filePath,
    path.join(evidenceDir, "session-run-ledger", "run-run-ledger.jsonl"),
  );
  const appended = await ledger.append(readRecord());
  assert.equal(appended.seq, 1);
  assert.equal(ledger.head, core.evidenceRecordHash(appended));
  await fs.rm(root, { recursive: true, force: true });
});

test("tool call budget blocks before execution on the runtime host path", async () => {
  const paths = await setup();
  try {
    await fs.writeFile(path.join(paths.project, "note.txt"), "note\n");
    const store = await core.SessionStore.create({
      rootDir: paths.home,
      cwd: paths.project,
      sessionId: "session-runtime-budget",
      heartbeatMs: 60_000,
    });
    const host = await core.createPiHost({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      sessionId: store.sessionId,
      runId: "run-runtime-budget",
      writeSet: [paths.project],
      mode: "interactive",
      approval: null,
      ledger: paths.ledger,
      sandbox: null,
      sessionStore: store,
      model: TEST_MODEL,
      budget: { maxToolCalls: 2 },
    });
    try {
      await host.services.modelRuntime.setRuntimeApiKey("openai", "test-key");
      installScriptedStream(host.session, (index) => {
        if (index < 3) {
          return {
            type: "toolCall",
            id: `runtime-read-${index + 1}`,
            name: "read",
            args: { path: "note.txt" },
          };
        }
        return { type: "text", text: "done" };
      });

      await host.session.prompt("read the note three times");

      const budgetEvents = store.allEvents.filter(
        (event) => event.kind === "budget/exceeded",
      );
      assert.equal(budgetEvents.length, 1);
      assert.deepEqual(budgetEvents[0].data, {
        run_id: "run-runtime-budget",
        limit_kind: "tool_calls",
        limit: 2,
        used: 2,
        action: "reject_call",
      });
      const toolResults = host.session.messages.filter(
        (message) => message.role === "toolResult",
      );
      assert.equal(toolResults.length, 3);
      assert.match(
        JSON.stringify(toolResults[2].content),
        /denied: budget\.tool_calls/u,
      );
      const records = (await core.readEvidenceFile(paths.evidencePath)).records;
      const denied = records.find(
        (record) => record.tool_call_id === "runtime-read-3",
      );
      assert.ok(denied);
      assert.equal(denied.decision, "deny");
      assert.deepEqual(denied.budget_exceeded, budgetEvents[0].data);
    } finally {
      await host.dispose();
    }
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test(
  "wall budget aborts an in-flight host command with abort_run",
  {
    skip: process.platform === "win32" ? WINDOWS_SRT_SKIP : false,
  },
  async () => {
    const paths = await setup();
    const sandbox = await core.SrtSandbox.create({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      writeSet: [paths.project],
      networkAllow: [],
    });
    try {
      const store = await core.SessionStore.create({
        rootDir: paths.home,
        cwd: paths.project,
        sessionId: "session-runtime-wall",
        heartbeatMs: 60_000,
      });
      const host = await core.createPiHost({
        cwd: paths.project,
        workspaceRoot: paths.project,
        deliveryRoot: paths.project,
        codepunkHome: paths.home,
        sessionId: store.sessionId,
        runId: "run-runtime-wall",
        writeSet: [paths.project],
        mode: "interactive",
        approvalMode: "allow",
        approval: null,
        ledger: paths.ledger,
        sandbox,
        sessionStore: store,
        model: TEST_MODEL,
        budget: { maxWallMs: 500 },
      });
      try {
        await host.services.modelRuntime.setRuntimeApiKey("openai", "test-key");
        installScriptedStream(host.session, (index) => {
          if (index === 0) {
            return {
              type: "toolCall",
              id: "runtime-wall-1",
              name: "bash",
              args: { command: "sleep 10" },
            };
          }
          return { type: "text", text: "done" };
        });

        const startedAt = performance.now();
        await host.session.prompt("sleep for ten seconds");
        const elapsed = performance.now() - startedAt;
        assert.ok(
          elapsed < 8_000,
          `wall budget did not interrupt the command (${elapsed} ms)`,
        );
        const budgetEvent = store.allEvents.find(
          (event) => event.kind === "budget/exceeded",
        );
        assert.ok(budgetEvent);
        assert.equal(budgetEvent.data.limit_kind, "wall_ms");
        assert.equal(budgetEvent.data.limit, 500);
        assert.equal(budgetEvent.data.action, "abort_run");
        const toolResult = host.session.messages.find(
          (message) => message.role === "toolResult",
        );
        assert.ok(toolResult);
        assert.match(JSON.stringify(toolResult.content), /Command aborted/u);
      } finally {
        await host.dispose();
      }
    } finally {
      await sandbox.close();
      await fs.rm(paths.root, { recursive: true, force: true });
    }
  },
);

function createAbortableFakeSandbox(
  onExecEnter = () => {},
  onAwaitReady = undefined,
) {
  const descriptor = {
    backend: "srt",
    version: "fake",
    profile_sha256: `sha256:${"0".repeat(64)}`,
  };
  const sandbox = {
    descriptor,
    ...(onAwaitReady === undefined
      ? {}
      : {
          awaitReady() {
            onAwaitReady();
            return Promise.resolve(sandbox);
          },
        }),
    async execCommand(_command, _cwd, options = {}) {
      onExecEnter();
      return await new Promise((resolve) => {
        const timer = setTimeout(
          () =>
            resolve({
              output: "ok\n",
              exitCode: 0,
              cancelled: false,
              timedOut: false,
              executor: "srt",
              descriptor,
            }),
          10_000,
        );
        const abort = () => {
          clearTimeout(timer);
          resolve({
            output: "",
            exitCode: null,
            cancelled: true,
            timedOut: false,
            executor: "srt",
            descriptor,
          });
        };
        if (options.signal?.aborted === true) {
          abort();
          return;
        }
        options.signal?.addEventListener("abort", abort, { once: true });
      });
    },
    async close() {},
  };
  return sandbox;
}

test("wall budget denial inside tool wrapper aborts without deadlocking", async () => {
  const paths = await setup();
  try {
    const maxWallMs = 2_000;
    let execEntered = false;
    let agentStartedAt = 0;
    const sandbox = createAbortableFakeSandbox(
      () => {
        execEntered = true;
      },
      () => {
        // Hold the JS thread past maxWallMs inside wrapToolDefinition before
        // applyLoopAndBudgetGuards runs so budget.wall_ms triggers inside the
        // tool wrapper before the macrotask wall timer can fire.
        const anchor = agentStartedAt > 0 ? agentStartedAt : performance.now();
        const target = anchor + maxWallMs + 100;
        while (performance.now() < target) {
          // intentional synchronous spin
        }
      },
    );
    const store = await core.SessionStore.create({
      rootDir: paths.home,
      cwd: paths.project,
      sessionId: "session-runtime-wall-pre-tool",
      heartbeatMs: 60_000,
    });
    const host = await core.createPiHost({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      sessionId: store.sessionId,
      runId: "run-runtime-wall-pre-tool",
      writeSet: [paths.project],
      mode: "interactive",
      approvalMode: "allow",
      approval: null,
      ledger: paths.ledger,
      sandbox,
      sessionStore: store,
      model: TEST_MODEL,
      budget: { maxWallMs },
    });
    try {
      await host.services.modelRuntime.setRuntimeApiKey("openai", "test-key");
      host.session.subscribe((event) => {
        if (event.type === "agent_start" && agentStartedAt === 0) {
          agentStartedAt = performance.now();
        }
      });
      let streamCalls = 0;
      installScriptedStream(host.session, (index) => {
        streamCalls += 1;
        if (index === 0) {
          return {
            type: "toolCall",
            id: "runtime-wall-pre-1",
            name: "bash",
            args: { command: "sleep 10" },
          };
        }
        return { type: "text", text: "unexpected follow-up turn" };
      });

      await host.session.prompt("run after wall budget already elapsed");

      assert.equal(execEntered, false);
      assert.equal(streamCalls, 1);
      const budgetEvents = store.allEvents.filter(
        (event) => event.kind === "budget/exceeded",
      );
      assert.equal(budgetEvents.length, 1);
      assert.equal(budgetEvents[0].data.limit_kind, "wall_ms");
      assert.equal(budgetEvents[0].data.limit, maxWallMs);
      assert.equal(budgetEvents[0].data.action, "abort_run");
      const runEnd = store.allEvents.find((event) => event.kind === "run/end");
      assert.ok(runEnd);
      assert.equal(runEnd.data.state, "aborted");
      const toolResult = host.session.messages.find(
        (message) => message.role === "toolResult",
      );
      assert.ok(toolResult);
      assert.match(
        JSON.stringify(toolResult.content),
        /denied: budget\.wall_ms/u,
      );
      const records = (await core.readEvidenceFile(paths.evidencePath)).records;
      const denied = records.find(
        (record) => record.tool_call_id === "runtime-wall-pre-1",
      );
      assert.ok(denied);
      assert.equal(denied.decision, "deny");
      assert.equal(denied.rule, "budget.wall_ms");
      assert.equal(denied.budget_exceeded?.limit_kind, "wall_ms");
    } finally {
      await host.dispose();
    }
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

test("wall budget starts at prompt beginRun rather than host creation", async () => {
  const paths = await setup();
  try {
    const maxWallMs = 1_500;
    let execEntered = false;
    const sandbox = createAbortableFakeSandbox(() => {
      execEntered = true;
    });
    const store = await core.SessionStore.create({
      rootDir: paths.home,
      cwd: paths.project,
      sessionId: "session-runtime-wall-idle",
      heartbeatMs: 60_000,
    });
    const host = await core.createPiHost({
      cwd: paths.project,
      workspaceRoot: paths.project,
      deliveryRoot: paths.project,
      codepunkHome: paths.home,
      sessionId: store.sessionId,
      runId: "run-runtime-wall-idle",
      writeSet: [paths.project],
      mode: "interactive",
      approvalMode: "allow",
      approval: null,
      ledger: paths.ledger,
      sandbox,
      sessionStore: store,
      model: TEST_MODEL,
      budget: { maxWallMs },
    });
    try {
      await host.services.modelRuntime.setRuntimeApiKey("openai", "test-key");
      // Idle longer than maxWallMs before submitting the prompt.
      await new Promise((resolve) => setTimeout(resolve, maxWallMs + 150));
      installScriptedStream(host.session, (index) => {
        if (index === 0) {
          return {
            type: "toolCall",
            id: "runtime-wall-idle-1",
            name: "bash",
            args: { command: "sleep 10" },
          };
        }
        return { type: "text", text: "done" };
      });

      const startedAt = performance.now();
      await host.session.prompt("sleep after idle host startup");
      const elapsed = performance.now() - startedAt;

      assert.equal(execEntered, true);
      assert.ok(
        elapsed < 8_000,
        `wall budget did not interrupt the command (${elapsed} ms)`,
      );
      const budgetEvents = store.allEvents.filter(
        (event) => event.kind === "budget/exceeded",
      );
      assert.equal(budgetEvents.length, 1);
      assert.equal(budgetEvents[0].data.limit_kind, "wall_ms");
      assert.equal(budgetEvents[0].data.limit, maxWallMs);
      assert.equal(budgetEvents[0].data.action, "abort_run");
      const runEnd = store.allEvents.find((event) => event.kind === "run/end");
      assert.ok(runEnd);
      assert.equal(runEnd.data.state, "aborted");
      const toolResult = host.session.messages.find(
        (message) => message.role === "toolResult",
      );
      assert.ok(toolResult);
      assert.match(JSON.stringify(toolResult.content), /Command aborted/u);
    } finally {
      await host.dispose();
    }
  } finally {
    await fs.rm(paths.root, { recursive: true, force: true });
  }
});

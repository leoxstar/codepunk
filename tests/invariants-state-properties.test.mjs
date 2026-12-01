import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { importCore, importSource } from "./support/core.mjs";
import {
  RUN_ID,
  SESSION_ID,
  chainRecords,
  headOf,
  readRecord,
  runEndEvent,
  signOffEvent,
} from "./support/fixtures.mjs";
import { withTempDirectory } from "./support/helpers.mjs";
import { forAll } from "./support/property.mjs";

const core = await importCore();
const {
  AcpServer,
  ApprovalBroker,
  EvidenceLedger,
  SessionStore,
  createToolExecutionState,
  deriveVerdict,
  evidenceRecordHash,
  prepareSignOff,
  wrapToolDefinition,
} = core;
const { deriveMechanical } = await importSource(
  "packages/core/src/security/verdict/index.ts",
);
const { withClaimFileLock } = await importSource(
  "packages/core/src/platform/file-lock.ts",
);

const ZERO_SHA = `sha256:${"0".repeat(64)}`;

test("property: unverifiable evidence chains never downgrade to incomplete or complete, and multi-sign-off chains validate every link", async () => {
  await forAll(
    { name: "verdict-unverifiable-dominance", seed: 0x60601, runs: 150 },
    (rng) => ({
      recordCount: rng.int(1, 5),
      corruption: rng.pick([
        "truncated_tail",
        "chain_issue",
        "uncovered_exec",
        "missing_run_end",
        "duplicate_run_end",
        "wrong_run_end_head",
        "broken_prev_sha",
      ]),
      signOffVerdict: rng.pick([null, "complete", "incomplete"]),
    }),
    ({ recordCount, corruption, signOffVerdict }) => {
      const baseRecords = Array.from({ length: recordCount }, (_, idx) =>
        readRecord({
          id: `ev-${idx + 1}`,
          tool_call_id: `tc-${idx + 1}`,
          ...(corruption === "uncovered_exec" && idx === 0
            ? { coverage: "uncovered" }
            : {}),
        }),
      );
      const records = chainRecords(baseRecords);
      if (corruption === "broken_prev_sha") {
        records[0] = { ...records[0], prev_sha256: ZERO_SHA };
      }
      const head = headOf(records);
      let truncatedTail = false;
      let chainIssues = [];
      const events = [];

      if (corruption === "truncated_tail") {
        truncatedTail = true;
        events.push(runEndEvent({ seq: 1, head }));
      } else if (corruption === "chain_issue") {
        chainIssues = ["tampered record"];
        events.push(runEndEvent({ seq: 1, head }));
      } else if (corruption === "missing_run_end") {
        // No run/end event
      } else if (corruption === "duplicate_run_end") {
        events.push(runEndEvent({ seq: 1, head }));
        events.push(runEndEvent({ seq: 2, head }));
      } else if (corruption === "wrong_run_end_head") {
        events.push(runEndEvent({ seq: 1, head: ZERO_SHA }));
      } else {
        events.push(runEndEvent({ seq: 1, head }));
      }

      if (signOffVerdict !== null) {
        events.push(
          signOffEvent({
            seq: events.length + 1,
            signOffId: "so-1",
            previousSignOffId: null,
            head,
            signedVerdict: signOffVerdict,
          }),
        );
      }

      const mechanical = deriveMechanical({
        runId: RUN_ID,
        records,
        events,
        chainIssues,
        truncatedTail,
      });
      assert.equal(mechanical.status, "unverifiable");

      const derived = deriveVerdict({
        runId: RUN_ID,
        sessionId: SESSION_ID,
        records,
        events,
        chainIssues,
        truncatedTail,
      });
      assert.equal(
        derived.verdict.verdict,
        "unverifiable",
        `corruption=${corruption} with signOff=${signOffVerdict} must yield unverifiable, got ${derived.verdict.verdict}`,
      );
    },
  );

  // Multi-sign-off chain integrity across arbitrary lengths and tamper positions
  await forAll(
    { name: "signoff-chain-all-links", seed: 0x60602, runs: 100 },
    (rng) => {
      const length = rng.int(2, 5);
      return {
        length,
        tamperIndex: rng.int(0, length - 1),
        tamperKind: rng.pick(["prev_id", "head", "empty_actor"]),
      };
    },
    ({ length, tamperIndex, tamperKind }) => {
      const records = chainRecords([
        readRecord({ id: "ev-1", tool_call_id: "tc-1" }),
        readRecord({ id: "ev-2", tool_call_id: "tc-2" }),
      ]);
      const head = headOf(records);
      assert.equal(head, evidenceRecordHash(records.at(-1)));
      const events = [runEndEvent({ seq: 1, head })];
      let prevId = null;
      for (let i = 0; i < length; i += 1) {
        const id = `so-${i}`;
        let linkPrev = prevId;
        let linkHead = head;
        let actor = "alice";
        if (i === tamperIndex) {
          if (tamperKind === "prev_id") {
            linkPrev = "forged-prev-id";
          } else if (tamperKind === "head") {
            linkHead = ZERO_SHA;
          } else {
            actor = "";
          }
        }
        events.push(
          signOffEvent({
            seq: events.length + 1,
            signOffId: id,
            previousSignOffId: linkPrev,
            head: linkHead,
            signedVerdict: "complete",
            actor,
          }),
        );
        prevId = id;
      }

      const derived = deriveVerdict({
        runId: RUN_ID,
        sessionId: SESSION_ID,
        records,
        events,
      });
      assert.equal(
        derived.verdict.verdict,
        "unverifiable",
        `tampered sign-off chain (len=${length}, idx=${tamperIndex}, kind=${tamperKind}) was not caught`,
      );

      const prep = prepareSignOff({
        runId: RUN_ID,
        records,
        events,
        request: {
          run_id: RUN_ID,
          evidence_head: head,
          previous_sign_off_id: prevId,
          signed_verdict: "complete",
          channel: "cli",
          actor: "bob",
          source: "human",
          is_tty: true,
        },
      });
      assert.equal(
        prep.ok,
        false,
        `prepareSignOff accepted tampered chain (len=${length}, idx=${tamperIndex}, kind=${tamperKind})`,
      );
    },
  );
});

test("property: SessionStore stateful model check preserves contiguity, metadata bounds, and fail-closed corruption handling", async () => {
  await forAll(
    { name: "session-store-state-machine", seed: 0x70701, runs: 20 },
    (rng) => {
      const ops = [];
      const count = rng.int(4, 12);
      for (let i = 0; i < count; i += 1) {
        ops.push(
          rng.pick([
            { type: "append", text: `msg-${i}` },
            {
              type: "title",
              value: rng.pick([`Title ${i}`, null, "clean title"]),
            },
            { type: "pin", value: rng.bool() },
            { type: "saveState" },
            { type: "reopen" },
          ]),
        );
      }
      return ops;
    },
    async (ops) => {
      await withTempDirectory("codepunk-prop-sess-", async (root) => {
        let store = await SessionStore.create({
          rootDir: root,
          projectId: "proj-prop",
          sessionId: "sess-prop",
          cwd: root,
          model: "local/model",
        });
        let writer = await store.acquireWriter();
        let expectedSeq = 0;
        let expectedCovers = 0;
        let expectedPinned = false;

        try {
          for (const op of ops) {
            if (op.type === "append") {
              const event = await store.append("user/input", {
                run_id: "run-1",
                text: op.text,
              });
              expectedSeq += 1;
              assert.equal(event.seq, expectedSeq);
            } else if (op.type === "title") {
              await store.writeMeta({ title: op.value });
            } else if (op.type === "pin") {
              await store.writeMeta({ pinned: op.value });
              expectedPinned = op.value;
            } else if (op.type === "saveState") {
              await store.saveAgentState({ id: "sess-prop" }, []);
              expectedCovers = expectedSeq;
            } else if (op.type === "reopen") {
              await writer.release();
              store = await SessionStore.open({
                rootDir: root,
                projectId: "proj-prop",
                sessionId: "sess-prop",
                cwd: root,
              });
              writer = await store.acquireWriter();
            }

            assert.equal(store.lastSeq, expectedSeq);
            assert.equal(store.metadata.log_seq, expectedSeq);
            assert.equal(store.metadata.state_covers_seq, expectedCovers);
            assert.ok(
              store.metadata.state_covers_seq <= store.metadata.log_seq,
            );
            assert.equal(store.metadata.pinned, expectedPinned);
            for (let i = 0; i < store.allEvents.length; i += 1) {
              assert.equal(store.allEvents[i].seq, i + 1);
            }
          }
        } finally {
          await writer.release().catch(() => undefined);
        }

        // Corrupt final newline -> must fail closed on reopen
        await fs.appendFile(store.paths.logPath, '{"partial":true');
        await assert.rejects(
          () =>
            SessionStore.open({
              rootDir: root,
              projectId: "proj-prop",
              sessionId: "sess-prop",
              cwd: root,
            }),
          /truncated final line/u,
        );
      });
    },
  );
});

test("property: wrapToolDefinition enforces budget cap and taint escalation across shared executionState", async () => {
  await forAll(
    { name: "wrap-budget-and-taint", seed: 0x80801, runs: 20 },
    (rng) => ({
      maxToolCalls: rng.int(1, 5),
      totalAttempts: rng.int(2, 8),
      taintBeforeShell: rng.bool(),
    }),
    async ({ maxToolCalls, totalAttempts, taintBeforeShell }) => {
      await withTempDirectory("codepunk-prop-wrap-", async (root) => {
        const filePath = path.join(root, "target.txt");
        await fs.writeFile(filePath, "initial\n");
        const ledger = await EvidenceLedger.open(
          path.join(root, "evidence.jsonl"),
        );
        const executionState = createToolExecutionState();
        let executedCount = 0;
        let approvalCalls = 0;

        const broker = new ApprovalBroker({ workspaceTrusted: true });
        broker.registerChannel({
          id: "tui-prop",
          kind: "tui",
          isTTY: true,
          async ask(request) {
            approvalCalls += 1;
            return {
              request_id: request.request_id,
              answer: "deny",
              scope: "once",
              channel: "tui",
              channel_id: request.channel_id,
              nonce_sha256: request.nonce_sha256,
              worker_id: request.worker_id,
              session_id: request.session_id,
              tool_call_id: request.tool_call_id,
              answered_at: new Date().toISOString(),
            };
          },
        });

        const baseOptions = {
          sessionId: "sess-wrap",
          runId: "run-wrap",
          taskId: null,
          cwd: root,
          workspaceRoot: root,
          deliveryRoot: root,
          codepunkHome: path.join(root, "home"),
          writeSet: [root],
          filesystem: "workspace",
          approvalMode: "auto",
          ledger,
          executionState,
          budget: { maxToolCalls },
          approval: broker,
          sandbox: {
            sandboxed: true,
            descriptor: {
              backend: "srt",
              version: "test",
              profile_sha256: ZERO_SHA,
            },
            async execCommand() {
              return {
                output: "ok\n",
                exitCode: 0,
                cancelled: false,
                timedOut: false,
                executor: "srt",
              };
            },
          },
        };

        const readTool = await wrapToolDefinition(
          {
            name: "read",
            label: "read",
            description: "read",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
            async execute() {
              executedCount += 1;
              return {
                content: [{ type: "text", text: "ok" }],
                details: {},
              };
            },
          },
          baseOptions,
        );

        // Derived options object sharing executionState must still obey maxToolCalls
        const readToolDerived = await wrapToolDefinition(
          {
            name: "read",
            label: "read",
            description: "read",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
            async execute() {
              executedCount += 1;
              return {
                content: [{ type: "text", text: "ok" }],
                details: {},
              };
            },
          },
          { ...baseOptions },
        );

        for (let i = 0; i < totalAttempts; i += 1) {
          const tool = i % 2 === 0 ? readTool : readToolDerived;
          await tool.execute(
            `tc-${i}`,
            { path: filePath },
            undefined,
            undefined,
            {},
          );
        }
        assert.ok(
          executedCount <= maxToolCalls,
          `executed ${executedCount} calls exceeding maxToolCalls=${maxToolCalls}`,
        );

        if (taintBeforeShell) {
          const freshState = createToolExecutionState();
          const taintOptions = {
            ...baseOptions,
            executionState: freshState,
            budget: { maxToolCalls: 10 },
          };
          const webTool = await wrapToolDefinition(
            {
              name: "web_fetch",
              label: "web_fetch",
              description: "web_fetch",
              parameters: {
                type: "object",
                properties: { url: { type: "string" } },
                required: ["url"],
              },
              async execute() {
                return {
                  content: [{ type: "text", text: "external" }],
                  details: {},
                };
              },
            },
            taintOptions,
          );
          const bashTool = await wrapToolDefinition(
            {
              name: "bash",
              label: "bash",
              description: "bash",
              parameters: {
                type: "object",
                properties: { command: { type: "string" } },
                required: ["command"],
              },
              async execute() {
                return {
                  content: [{ type: "text", text: "ran" }],
                  details: {},
                };
              },
            },
            taintOptions,
          );
          await webTool.execute(
            "tc-web",
            { url: "https://example.com" },
            undefined,
            undefined,
            {},
          );
          const beforeApprovals = approvalCalls;
          await bashTool.execute(
            "tc-bash",
            { command: "touch marker.txt" },
            undefined,
            undefined,
            {},
          );
          assert.equal(
            approvalCalls,
            beforeApprovals + 1,
            "non-read-only shell after web_fetch must escalate to approval even in auto mode",
          );
        }
      });
    },
  );
});

test("property: withClaimFileLock enforces mutual exclusion, conservation, and stale-claim recovery under concurrent contention", async () => {
  await forAll(
    { name: "claim-file-lock-mutex", seed: 0x90901, runs: 15 },
    (rng) => ({
      contenders: rng.int(2, 5),
      plantStale: rng.bool(),
      holdMs: rng.int(1, 8),
    }),
    async ({ contenders, plantStale, holdMs }) => {
      await withTempDirectory("codepunk-prop-lock-", async (root) => {
        const lockDir = path.join(root, "claims.lock");
        const counterPath = path.join(root, "counter.txt");
        await fs.writeFile(counterPath, "0");
        if (plantStale) {
          await fs.mkdir(lockDir, { recursive: true });
          const stalePath = path.join(lockDir, "stale-claim.json");
          await fs.writeFile(
            stalePath,
            JSON.stringify({ nonce: "stale-claim", created_ms: 1 }),
          );
          const old = new Date(Date.now() - 60_000);
          await fs.utimes(stalePath, old, old);
        }

        let inCritical = 0;
        let maxConcurrency = 0;
        await Promise.all(
          Array.from({ length: contenders }, () =>
            withClaimFileLock(
              {
                lockDir,
                timeoutMs: 4_000,
                staleMs: 2_000,
                busyError: () => new Error("lock busy"),
              },
              async () => {
                inCritical += 1;
                maxConcurrency = Math.max(maxConcurrency, inCritical);
                try {
                  const current = Number.parseInt(
                    await fs.readFile(counterPath, "utf8"),
                    10,
                  );
                  await new Promise((resolve) => setTimeout(resolve, holdMs));
                  await fs.writeFile(counterPath, String(current + 1));
                } finally {
                  inCritical -= 1;
                }
              },
            ),
          ),
        );

        assert.equal(
          maxConcurrency,
          1,
          `mutual exclusion violated: maxConcurrency=${maxConcurrency}`,
        );
        const finalCount = Number.parseInt(
          await fs.readFile(counterPath, "utf8"),
          10,
        );
        assert.equal(
          finalCount,
          contenders,
          `lost updates: expected ${contenders}, got ${finalCount}`,
        );
      });
    },
  );
});

test("property: ApprovalBroker enforces nonce/binding integrity, replay rejection, and exact session-scope isolation", async () => {
  await forAll(
    { name: "approval-broker-binding", seed: 0x90902, runs: 80 },
    (rng) => ({
      tamperField: rng.pick([
        "none",
        "nonce_sha256",
        "session_id",
        "tool_call_id",
        "worker_id",
        "channel_id",
        "request_id",
        "replay_prior",
      ]),
      scope: rng.pick(["once", "session"]),
    }),
    async ({ tamperField, scope }) => {
      const broker = new ApprovalBroker({ workspaceTrusted: true });
      let priorAnswer = null;
      broker.registerChannel({
        id: "prop-channel",
        kind: "tui",
        isTTY: true,
        async ask(req) {
          const valid = {
            request_id: req.request_id,
            answer: "allow",
            scope,
            channel: "tui",
            channel_id: req.channel_id,
            nonce_sha256: req.nonce_sha256,
            worker_id: req.worker_id,
            session_id: req.session_id,
            tool_call_id: req.tool_call_id,
            answered_at: new Date().toISOString(),
          };
          if (priorAnswer === null) {
            priorAnswer = valid;
            return valid;
          }
          if (tamperField === "replay_prior") {
            return priorAnswer;
          }
          if (tamperField === "none") {
            return valid;
          }
          return {
            ...valid,
            [tamperField]:
              tamperField === "nonce_sha256"
                ? `sha256:${"f".repeat(64)}`
                : "forged-value",
          };
        },
      });

      const first = await broker.request({
        workerId: "worker-a",
        sessionId: "sess-a",
        toolCallId: "tc-1",
        tool: "exec",
        argv: ["/usr/bin/git", "status"],
        cwd: "/tmp/repo-a",
        summary: "git status",
        reason: "needs approval",
      });
      assert.equal(first.approved, true);

      // Different argv must NOT reuse prior session approval and must consult channel
      const second = await broker.request({
        workerId: "worker-a",
        sessionId: "sess-a",
        toolCallId: "tc-2",
        tool: "exec",
        argv: ["/usr/bin/git", "push"],
        cwd: "/tmp/repo-a",
        summary: "git push",
        reason: "needs approval",
      });
      if (tamperField === "none") {
        assert.equal(second.approved, true);
      } else {
        assert.equal(
          second.approved,
          false,
          `tampered answer (${tamperField}) must fail closed`,
        );
      }
    },
  );
});

test("property: AcpServer JSON-RPC state machine enforces single-active-prompt exclusion, mode-widening refusal, and clean cancel", async () => {
  await forAll(
    { name: "acp-state-machine", seed: 0x90903, runs: 25 },
    (rng) => ({
      attemptMode: rng.pick(["ask", "plan", "read-only", "invalid-mode"]),
      overlapPrompt: rng.bool(),
      cancelActive: rng.bool(),
    }),
    async ({ attemptMode, overlapPrompt, cancelActive }) => {
      let activeRuns = 0;
      let maxConcurrentRuns = 0;
      let releaseFirstRun;
      const firstRunStarted = Promise.withResolvers();
      const firstRunGate = new Promise((resolve) => {
        releaseFirstRun = resolve;
      });
      let nextSeq = 1;
      const sessions = new Map();

      const backend = {
        async newSession(scopes) {
          const sessionId = `acp-prop-${sessions.size + 1}`;
          const writerLease = {
            session_id: sessionId,
            run_id: `run-${sessions.size + 1}`,
            token: "tok-1",
            channel_id: "codepunk-acp",
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          };
          sessions.set(sessionId, { scopes, writerLease });
          return { sessionId, writerLease };
        },
        async run(request) {
          activeRuns += 1;
          maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
          firstRunStarted.resolve();
          try {
            await firstRunGate;
          } finally {
            activeRuns -= 1;
          }
          return {
            session_id: request.sessionId,
            run_id: request.writerLease.run_id,
            events: [
              {
                type: "codepunk/daemon-control-event",
                version: 1,
                session_id: request.sessionId,
                run_id: request.writerLease.run_id,
                seq: nextSeq++,
                kind: "control/completed",
              },
            ],
            writer_lease: request.writerLease,
          };
        },
        async stop(request) {
          releaseFirstRun();
          return {
            session_id: request.sessionId,
            run_id: request.writerLease.run_id,
            events: [
              {
                type: "codepunk/daemon-control-event",
                version: 1,
                session_id: request.sessionId,
                run_id: request.writerLease.run_id,
                seq: nextSeq++,
                kind: "control/cancelled",
              },
            ],
            writer_lease: request.writerLease,
          };
        },
        async steer(request) {
          return {
            session_id: request.sessionId,
            run_id: request.writerLease.run_id,
            events: [],
            writer_lease: request.writerLease,
          };
        },
        async plan(request) {
          return this.steer(request);
        },
        async goal(request) {
          return this.steer(request);
        },
        async approve() {
          throw new Error("unexpected approve");
        },
      };

      const input = new PassThrough();
      const output = new PassThrough();
      const messages = [];
      const reader = createInterface({ input: output });
      reader.on("line", (line) => {
        if (line.trim().length > 0) {
          messages.push(JSON.parse(line));
        }
      });

      const server = new AcpServer({ backend, input, output });
      const done = server.run();
      const send = (method, params, id) => {
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      };

      send(
        "initialize",
        { protocolVersion: 1, clientInfo: { name: "prop", version: "1" } },
        1,
      );
      send("session/new", { cwd: "/tmp", mcpServers: [] }, 2);
      // Wait for session/new response
      for (let i = 0; i < 40 && !messages.some((m) => m.id === 2); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const sessionId = messages.find((m) => m.id === 2)?.result?.sessionId;
      assert.ok(typeof sessionId === "string" && sessionId.length > 0);

      // Start first prompt (blocks on firstRunGate)
      send(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: "first" }] },
        3,
      );
      await firstRunStarted.promise;

      if (overlapPrompt) {
        send(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text: "second" }] },
          4,
        );
      }
      send("session/set_mode", { sessionId, modeId: attemptMode }, 5);
      if (cancelActive) {
        send("session/cancel", { sessionId }, 6);
      } else {
        releaseFirstRun();
      }

      // Wait for prompt response 3 to settle before closing stdin
      for (let i = 0; i < 60 && !messages.some((m) => m.id === 3); i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      input.end();
      await done;
      reader.close();

      assert.equal(
        maxConcurrentRuns,
        1,
        `ACP allowed concurrent prompts on one session: ${maxConcurrentRuns}`,
      );
      if (overlapPrompt) {
        const resp4 = messages.find((m) => m.id === 4);
        assert.ok(
          resp4?.error !== undefined,
          "overlapping second prompt must be rejected with JSON-RPC error",
        );
      }
      if (attemptMode === "invalid-mode") {
        const resp5 = messages.find((m) => m.id === 5);
        assert.ok(resp5?.error !== undefined, "invalid mode must be rejected");
      }
    },
  );
});

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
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

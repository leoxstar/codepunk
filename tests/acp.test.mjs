import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { importCore, importProtocol } from "./support/core.mjs";
import { withTempDirectory } from "./support/helpers.mjs";

const core = await importCore();
const protocol = await importProtocol();
const CLI_SOURCE = path.resolve("packages/cli/src/index.ts");

function lease(sessionId, runId, token = "lease-token") {
  return {
    session_id: sessionId,
    run_id: runId,
    token,
    channel_id: "codepunk-acp",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
}

function controlEvent(sessionId, runId, seq, kind, reason) {
  return {
    type: "codepunk/daemon-control-event",
    version: 1,
    session_id: sessionId,
    run_id: runId,
    seq,
    kind,
    ...(reason === undefined ? {} : { reason }),
  };
}

class FakeControlBackend {
  constructor() {
    this.nextSession = 1;
    this.sessions = new Map();
    this.nextEvent = 1;
    this.modelCalls = [];
  }

  async newSession(scopes) {
    const sessionId = `acp-session-${this.nextSession++}`;
    const writerLease = lease(sessionId, `run-${this.nextSession}`);
    this.sessions.set(sessionId, { scopes, writerLease });
    return { sessionId, writerLease };
  }

  async setModel(sessionId, modelRef) {
    this.modelCalls.push({ sessionId, modelRef });
  }

  assertLease(request) {
    const session = this.sessions.get(request.sessionId);
    assert.ok(session);
    assert.equal(request.writerLease.token, session.writerLease.token);
    return session;
  }

  async run(request) {
    this.assertLease(request);
    return {
      session_id: request.sessionId,
      run_id: request.writerLease.run_id,
      events: [
        controlEvent(
          request.sessionId,
          request.writerLease.run_id,
          this.nextEvent++,
          "control/accepted",
          request.reason,
        ),
        controlEvent(
          request.sessionId,
          request.writerLease.run_id,
          this.nextEvent++,
          "control/completed",
        ),
      ],
      writer_lease: request.writerLease,
    };
  }

  async stop(request) {
    this.assertLease(request);
    return {
      session_id: request.sessionId,
      run_id: request.writerLease.run_id,
      events: [
        controlEvent(
          request.sessionId,
          request.writerLease.run_id,
          this.nextEvent++,
          "control/stopped",
          request.reason,
        ),
      ],
      writer_lease: request.writerLease,
    };
  }

  async steer(request) {
    this.assertLease(request);
    return {
      session_id: request.sessionId,
      run_id: request.writerLease.run_id,
      events: [],
      writer_lease: request.writerLease,
    };
  }

  async plan(request) {
    return this.steer(request);
  }

  async goal(request) {
    return this.steer(request);
  }

  async approve(request) {
    this.assertLease(request);
    throw new core.ControlApprovalError("approval nonce mismatch");
  }
}

class ConflictBackend extends FakeControlBackend {
  async run() {
    throw new core.ControlWriteConflictError();
  }
}

class FailingBackend extends FakeControlBackend {
  async run(request) {
    this.assertLease(request);
    throw new core.ControlRunError("model failed", [
      controlEvent(
        request.sessionId,
        request.writerLease.run_id,
        this.nextEvent++,
        "control/accepted",
        request.reason,
      ),
      controlEvent(
        request.sessionId,
        request.writerLease.run_id,
        this.nextEvent++,
        "control/error",
        "model failed",
      ),
    ]);
  }
}

class BlockingBackend extends FakeControlBackend {
  constructor() {
    super();
    this.runStarted = Promise.withResolvers();
    this.pendingRun = null;
  }

  async run(request) {
    const session = this.assertLease(request);
    const pending = Promise.withResolvers();
    this.pendingRun = pending;
    this.runStarted.resolve(request);
    try {
      return await pending.promise;
    } finally {
      this.pendingRun = null;
      session.pending = null;
    }
  }

  async stop(request) {
    const session = this.assertLease(request);
    if (this.pendingRun === null) {
      throw new Error("cancel arrived before the run started");
    }
    this.pendingRun.reject(new Error("run aborted"));
    session.pending = null;
    return {
      session_id: request.sessionId,
      run_id: request.writerLease.run_id,
      events: [
        controlEvent(
          request.sessionId,
          request.writerLease.run_id,
          this.nextEvent++,
          "control/stopped",
          request.reason,
        ),
      ],
      writer_lease: request.writerLease,
    };
  }
}

async function runAcp(lines, backend = new FakeControlBackend(), options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  const reader = createInterface({ input: output });
  reader.on("line", (line) => messages.push(JSON.parse(line)));
  const server = new core.AcpServer({
    backend,
    input,
    output,
    ...options,
  });
  const completion = server.run();
  for (const line of lines) {
    input.write(`${JSON.stringify(line)}\n`);
  }
  input.end();
  await completion;
  await delay(0);
  reader.close();
  return messages;
}

function rpc(method, params, id) {
  return { jsonrpc: "2.0", id, method, params };
}

test("ACP server handles initialize, new, prompt, and cancel", async () => {
  const messages = await runAcp([
    rpc(
      "initialize",
      {
        protocolVersion: 1,
        scopes: ["daemon:read", "sessions:read", "runs:write"],
      },
      1,
    ),
    rpc("session/new", { scopes: ["runs:write"] }, 2),
    rpc(
      "session/prompt",
      {
        sessionId: "acp-session-1",
        prompt: "run this",
        reason: "acp test",
      },
      3,
    ),
    rpc(
      "session/cancel",
      { sessionId: "acp-session-1", reason: "stop the test run" },
      4,
    ),
  ]);
  const responses = messages.filter((message) => message.id !== undefined);
  const notifications = messages.filter(
    (message) => message.method === "session/event",
  );
  assert.deepEqual(
    new Set(responses.map((message) => message.id)),
    new Set([1, 2, 3, 4]),
  );
  assert.equal(responses[1].result.sessionId, "acp-session-1");
  assert.equal(responses.find((message) => message.id === 3).error.code, 49007);
  assert.equal(
    responses.find((message) => message.id === 4).result.runId,
    "run-2",
  );
  assert.deepEqual(
    notifications.map((message) => message.params.event.kind),
    ["control/accepted", "control/completed", "control/stopped"],
  );
});

test("ACP accepts T3-style v2 initialize with tracing fields", async () => {
  const initializeRequest = {
    ...rpc(
      "initialize",
      {
        protocolVersion: 2,
        info: { name: "t3-code-provider-test", version: "0.0.0" },
        capabilities: {
          auth: { terminal: true },
          elicitation: { url: {} },
        },
        clientCapabilities: {
          auth: { terminal: true },
          elicitation: { url: {} },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
      },
      1,
    ),
    traceId: "b6fa54b9982db9364450b09a08bec188",
    spanId: "0a4c76ce9c6c5fe3",
    sampled: true,
  };
  const messages = await runAcp([
    initializeRequest,
    rpc("session/new", { cwd: process.cwd(), mcpServers: [] }, 2),
  ]);
  const initialize = messages.find((message) => message.id === 1);
  const created = messages.find((message) => message.id === 2);
  assert.equal(initialize.result.protocolVersion, 1);
  assert.equal(initialize.result.agentInfo.name, "codepunk");
  assert.equal(typeof initialize.result.agentInfo.version, "string");
  assert.ok(initialize.result.agentInfo.version.length > 0);
  assert.equal(created.result.sessionId, "acp-session-1");
});

test("ACP session/new advertises the model catalog and current model", async () => {
  const modelState = {
    availableModels: [
      {
        modelId: "magpie/auto/gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        description: "magpie · 922K ctx",
      },
      {
        modelId: "magpie/itok/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
        description: "magpie · 1049K ctx",
      },
    ],
    currentModelId: "magpie/itok/deepseek-v4.1-flash",
  };
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 2,
          info: { name: "t3-code-provider-test", version: "0.0.0" },
          capabilities: {},
          clientCapabilities: {},
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
        },
        1,
      ),
      rpc("session/new", { cwd: process.cwd(), mcpServers: [] }, 2),
    ],
    new FakeControlBackend(),
    { loadModelState: async () => modelState },
  );
  const created = messages.find((message) => message.id === 2);
  assert.equal(created.result.sessionId, "acp-session-1");
  assert.deepEqual(created.result.models, modelState);
});

test("ACP session/set_model updates the session model", async () => {
  const modelState = {
    availableModels: [
      { modelId: "magpie/auto/gpt-6.1-sol", name: "GPT-6.1 Sol" },
      {
        modelId: "magpie/itok/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
      },
    ],
    currentModelId: "magpie/itok/deepseek-v4.1-flash",
  };
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 2,
          info: { name: "t3-code-provider-test", version: "0.0.0" },
          capabilities: {},
          clientCapabilities: {},
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
        },
        1,
      ),
      rpc("session/new", { cwd: process.cwd(), mcpServers: [] }, 2),
      rpc(
        "session/set_model",
        { sessionId: "acp-session-1", modelId: "magpie/auto/gpt-6.1-sol" },
        3,
      ),
    ],
    new FakeControlBackend(),
    { loadModelState: async () => modelState },
  );
  const setModel = messages.find((message) => message.id === 3);
  assert.deepEqual(setModel.result, {
    sessionId: "acp-session-1",
    modelId: "magpie/auto/gpt-6.1-sol",
  });
});

test("ACP session/set_model forwards the model reference to the backend", async () => {
  const backend = new FakeControlBackend();
  const modelState = {
    availableModels: [
      { modelId: "magpie/auto/gpt-6.1-sol", name: "GPT-6.1 Sol" },
      {
        modelId: "magpie/itok/deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
      },
    ],
    currentModelId: "magpie/itok/deepseek-v4.1-flash",
  };
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 2,
          info: { name: "t3-code-provider-test", version: "0.0.0" },
          capabilities: {},
          clientCapabilities: {},
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
        },
        1,
      ),
      rpc("session/new", { cwd: process.cwd(), mcpServers: [] }, 2),
      rpc(
        "session/set_model",
        { sessionId: "acp-session-1", modelId: "magpie/auto/gpt-6.1-sol" },
        3,
      ),
    ],
    backend,
    { loadModelState: async () => modelState },
  );
  const setModel = messages.find((message) => message.id === 3);
  assert.equal(setModel.error, undefined);
  assert.deepEqual(backend.modelCalls, [
    { sessionId: "acp-session-1", modelRef: "magpie/auto/gpt-6.1-sol" },
  ]);
});

test("ACP cancel interrupts a blocked prompt and reports cancellation", async () => {
  const backend = new BlockingBackend();
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 1,
          scopes: ["daemon:read", "sessions:read", "runs:write"],
        },
        1,
      ),
      rpc("session/new", { scopes: ["runs:write"] }, 2),
      rpc(
        "session/prompt",
        {
          sessionId: "acp-session-1",
          prompt: "stay running",
          reason: "cancel test",
        },
        3,
      ),
      rpc(
        "session/cancel",
        { sessionId: "acp-session-1", reason: "stop now" },
        4,
      ),
    ],
    backend,
  );
  const prompt = messages.find((message) => message.id === 3);
  const cancel = messages.find((message) => message.id === 4);
  assert.equal(prompt.error.code, 49007);
  assert.equal(cancel.result.runId, "run-2");
  assert.ok(
    messages.indexOf(cancel) < messages.indexOf(prompt),
    JSON.stringify(messages),
  );
  assert.equal(backend.pendingRun, null);
});

test("ACP rejects a second prompt without losing the first run", async () => {
  const backend = new BlockingBackend();
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 1,
          scopes: ["daemon:read", "sessions:read", "runs:write"],
        },
        1,
      ),
      rpc("session/new", { scopes: ["runs:write"] }, 2),
      rpc(
        "session/prompt",
        {
          sessionId: "acp-session-1",
          prompt: "first",
          reason: "concurrent prompt test",
        },
        3,
      ),
      rpc(
        "session/prompt",
        {
          sessionId: "acp-session-1",
          prompt: "second",
          reason: "concurrent prompt test",
        },
        4,
      ),
      rpc(
        "session/cancel",
        { sessionId: "acp-session-1", reason: "cancel first" },
        5,
      ),
    ],
    backend,
  );
  assert.equal(messages.find((message) => message.id === 4).error.code, 49002);
  assert.equal(
    messages.find((message) => message.id === 5).result !== undefined,
    true,
  );
  assert.equal(messages.find((message) => message.id === 3).error.code, 49007);
  assert.equal(backend.pendingRun, null);
});

test("ACP does not report a failed run as success", async () => {
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 1,
          scopes: ["daemon:read", "sessions:read", "runs:write"],
        },
        1,
      ),
      rpc("session/new", { scopes: ["runs:write"] }, 2),
      rpc(
        "session/prompt",
        {
          sessionId: "acp-session-1",
          prompt: "fail",
          reason: "failure test",
        },
        3,
      ),
    ],
    new FailingBackend(),
  );
  assert.equal(messages.find((message) => message.id === 3).error.code, 49006);
  assert.deepEqual(
    messages
      .filter((message) => message.method === "session/event")
      .map((message) => message.params.event.kind),
    ["control/accepted", "control/error"],
  );
});

test("ACP server rejects missing and over-broad scopes", async () => {
  const readOnly = await runAcp([
    rpc(
      "initialize",
      { protocolVersion: 1, scopes: ["daemon:read", "sessions:read"] },
      1,
    ),
    rpc("session/new", { scopes: [] }, 2),
  ]);
  assert.equal(readOnly.find((message) => message.id === 2).error.code, 49001);

  const overBroad = await runAcp([
    rpc(
      "initialize",
      { protocolVersion: 1, scopes: ["daemon:read", "runs:write"] },
      1,
    ),
    rpc("session/new", { scopes: ["goal:write"] }, 2),
  ]);
  assert.equal(overBroad.find((message) => message.id === 2).error.code, 49001);

  const emptySession = await runAcp([
    rpc(
      "initialize",
      {
        protocolVersion: 1,
        scopes: ["daemon:read", "sessions:read", "runs:write"],
      },
      1,
    ),
    rpc("session/new", { scopes: [] }, 2),
    rpc(
      "session/prompt",
      {
        sessionId: "acp-session-1",
        prompt: "must not run",
        reason: "session scope test",
      },
      3,
    ),
  ]);
  assert.equal(
    emptySession.find((message) => message.id === 2).result.sessionId,
    "acp-session-1",
  );
  assert.equal(
    emptySession.find((message) => message.id === 3).error.code,
    49001,
  );
});

test("ACP enforces request limits and unknown methods", async () => {
  const messages = await runAcp(
    [
      rpc("not/a/method", {}, 1),
      rpc(
        "initialize",
        {
          protocolVersion: 1,
          scopes: ["daemon:read", "sessions:read", "runs:write"],
        },
        2,
      ),
    ],
    new FakeControlBackend(),
    { maxRequestBytes: 80 },
  );
  assert.equal(messages.find((message) => message.id === 1).error.code, -32601);
  assert.equal(
    messages.find((message) => message.error?.code === -32603).error.code,
    -32603,
  );
});

test("ACP maps writer conflicts before returning a result", async () => {
  const messages = await runAcp(
    [
      rpc(
        "initialize",
        {
          protocolVersion: 1,
          scopes: ["daemon:read", "sessions:read", "runs:write"],
        },
        1,
      ),
      rpc("session/new", { scopes: ["runs:write"] }, 2),
      rpc(
        "session/prompt",
        {
          sessionId: "acp-session-1",
          prompt: "run this",
          reason: "acp test",
        },
        3,
      ),
    ],
    new ConflictBackend(),
  );
  assert.equal(messages.find((message) => message.id === 3).error.code, 49002);
});

test("runtime control backend rejects a mismatched writer token", async () => {
  const runtime = {
    session: { sessionId: "session-token" },
    runId: "run-token",
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => runtime,
  });
  const opened = await backend.newSession([]);
  await assert.rejects(
    backend.run({
      sessionId: opened.sessionId,
      prompt: "must not run",
      reason: "token test",
      writerLease: { ...opened.writerLease, token: "wrong-token" },
    }),
    core.ControlWriteConflictError,
  );
});

test("runtime control backend expires idle leases and refuses a second run", async () => {
  let now = Date.parse("2026-11-20T08:00:00.000Z");
  const runGate = Promise.withResolvers();
  let promptCalls = 0;
  const events = [];
  const runtime = {
    session: { sessionId: "session-1", allEvents: events },
    runId: "run-1",
    host: {
      session: {
        async prompt() {
          promptCalls += 1;
          await runGate.promise;
        },
        async steer() {},
        async abort() {
          runGate.reject(new Error("aborted"));
        },
      },
    },
    planMode: { async enter() {} },
    approval: { answer() {} },
    async dispose() {},
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    now: () => new Date(now),
    createRuntime: async () => runtime,
  });
  const opened = await backend.newSession([]);
  const active = backend.run({
    sessionId: opened.sessionId,
    prompt: "first",
    reason: "lease test",
    writerLease: opened.writerLease,
  });
  while (promptCalls === 0) {
    await delay(0);
  }
  await assert.rejects(
    backend.run({
      sessionId: opened.sessionId,
      prompt: "second",
      reason: "concurrent run test",
      writerLease: opened.writerLease,
    }),
    core.ControlWriteConflictError,
  );
  await backend.stop({
    sessionId: opened.sessionId,
    message: "",
    reason: "stop",
    writerLease: opened.writerLease,
  });
  await assert.rejects(active, core.ControlRunError);

  now += protocol.DAEMON_WRITE_LEASE_TTL_MS + 1;
  await assert.rejects(
    backend.run({
      sessionId: opened.sessionId,
      prompt: "expired",
      reason: "expired lease test",
      writerLease: opened.writerLease,
    }),
    core.ControlWriteConflictError,
  );
});

test("runtime control backend rejects a resolved prompt with failed run/end", async () => {
  const events = [];
  const runtime = {
    session: {
      sessionId: "session-failed",
      allEvents: events,
    },
    runId: "run-failed",
    host: {
      session: {
        async prompt() {
          events.push({
            kind: "run/end",
            data: {
              run_id: "run-failed",
              state: "failed",
              termination: "provider rejected the request",
              evidence_head: null,
              actor: "local-user",
            },
          });
        },
        async steer() {},
        async abort() {},
      },
    },
    planMode: { async enter() {} },
    approval: { answer() {} },
    async dispose() {},
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => runtime,
  });
  const opened = await backend.newSession([]);
  await assert.rejects(
    backend.run({
      sessionId: opened.sessionId,
      prompt: "fail",
      reason: "terminal state test",
      writerLease: opened.writerLease,
    }),
    (error) =>
      error instanceof core.ControlRunError &&
      /provider rejected/u.test(error.message) &&
      error.events.at(-1).kind === "control/error",
  );
});

test("runtime control backend accepts a validated denial as an answer", async () => {
  const runtime = {
    session: { sessionId: "session-approval", allEvents: [] },
    runId: "run-approval",
    approval: {
      answer() {
        return {
          approved: false,
          answer: null,
          evidence: null,
          reason: "approval denied",
          failure: null,
        };
      },
    },
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => runtime,
  });
  const opened = await backend.newSession([]);
  const result = await backend.approve({
    sessionId: opened.sessionId,
    approvalId: "approval-1",
    nonceSha256: `sha256:${"a".repeat(64)}`,
    approved: false,
    reason: "denial test",
    writerLease: opened.writerLease,
  });
  assert.equal(result.events.at(-1).kind, "control/accepted");
});

function spawnCli() {
  return spawn(process.execPath, [CLI_SOURCE, "acp"], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "inherit"],
  });
}

async function exchangeCli(messages) {
  const child = spawnCli();
  const reader = createInterface({ input: child.stdout });
  const received = [];
  reader.on("line", (line) => received.push(JSON.parse(line)));
  try {
    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
    const deadline = Date.now() + 20_000;
    while (
      Date.now() < deadline &&
      !messages.every((message) =>
        received.some((candidate) => candidate.id === message.id),
      )
    ) {
      await delay(20);
    }
    return received;
  } finally {
    child.kill("SIGKILL");
    await once(child, "exit").catch(() => undefined);
    reader.close();
  }
}

test(
  "codepunk acp is a real stdio endpoint and rejects missing write scope",
  { skip: process.platform === "win32" },
  async () => {
    const messages = await exchangeCli([
      rpc(
        "initialize",
        { protocolVersion: 1, scopes: ["daemon:read", "sessions:read"] },
        1,
      ),
      rpc("session/new", { scopes: [] }, 2),
    ]);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].result.protocolVersion, 1);
    assert.equal(
      messages.find((message) => message.id === 2).error.code,
      49001,
      JSON.stringify(messages),
    );
  },
);

test("ACP accepts _meta on params, tracing fields on session/cancel, and normalizes null currentModelId", async () => {
  const seenCwds = [];
  const messages = await runAcp(
    [
      {
        ...rpc(
          "initialize",
          {
            protocolVersion: 2,
            clientCapabilities: { fs: { readTextFile: false } },
            clientInfo: { name: "Paseo", version: "0.18.0" },
            _meta: { source: "paseo" },
          },
          1,
        ),
        traceId: "trace-1",
        spanId: "span-1",
        sampled: true,
      },
      {
        ...rpc(
          "session/new",
          {
            cwd: "/tmp/example-project",
            mcpServers: [],
            _meta: { client: "t3" },
          },
          2,
        ),
        traceId: "trace-2",
      },
      {
        ...rpc(
          "session/set_model",
          {
            sessionId: "acp-session-1",
            modelId: "provider/model-a",
            _meta: { origin: "picker" },
          },
          3,
        ),
        traceId: "trace-3",
      },
      {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "acp-session-1", _meta: { reason: "ui" } },
        traceId: "trace-4",
        spanId: "span-4",
        sampled: false,
      },
    ],
    new FakeControlBackend(),
    {
      loadModelState: async (cwd) => {
        seenCwds.push(cwd);
        return {
          availableModels: [
            { modelId: "provider/model-a", name: "Model A" },
            { modelId: "provider/model-b", name: "Model B" },
          ],
          currentModelId: null,
        };
      },
    },
  );
  assert.deepEqual(seenCwds, ["/tmp/example-project"]);
  const created = messages.find((message) => message.id === 2);
  assert.equal(created.result.models.currentModelId, "provider/model-a");
  const setModel = messages.find((message) => message.id === 3);
  assert.equal(setModel.error, undefined);
  assert.equal(
    messages.some((message) => message.error !== undefined),
    false,
    JSON.stringify(messages),
  );
});

test("ACP standard mode streams thinking, tool_call, and text without non-standard status updates", async () => {
  const listeners = new Set();
  const events = [];
  const runtime = {
    session: { sessionId: "session-stream", allEvents: events },
    runId: "run-stream",
    autonomy: { profile: "ask", setProfile() {} },
    planMode: {
      state: () => ({ mode: "off", plan_sha256: null }),
      async enter() {},
      async exit() {},
    },
    host: {
      session: {
        messages: [
          { role: "user", content: "Inspect README" },
          {
            role: "assistant",
            content: [{ type: "text", text: "Hello world" }],
          },
        ],
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt() {
          for (const listener of listeners) {
            listener({
              type: "message_start",
              message: { role: "assistant" },
            });
            listener({
              type: "message_update",
              assistantMessageEvent: {
                type: "thinking_delta",
                delta: "Checking files...",
              },
            });
            listener({
              type: "tool_execution_start",
              toolCallId: "tc-1",
              toolName: "read",
              args: { path: "README.md", offset: 1 },
            });
            listener({
              type: "tool_execution_end",
              toolCallId: "tc-1",
              toolName: "read",
              result: { content: [{ type: "text", text: "# Codepunk" }] },
              isError: false,
            });
            listener({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "Hello " },
            });
            listener({
              type: "message_update",
              assistantMessageEvent: { type: "text_delta", delta: "world" },
            });
          }
          events.push({
            kind: "run/end",
            data: {
              run_id: "run-stream",
              state: "settled",
              termination: null,
              evidence_head: null,
              actor: "local-user",
            },
          });
        },
        async steer() {},
        async abort() {},
      },
    },
    approval: { answer() {} },
    async dispose() {},
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => runtime,
  });
  const messages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd(), mcpServers: [] }, 2),
      rpc(
        "session/prompt",
        {
          sessionId: "session-stream",
          messageId: "paseo-msg-1",
          prompt: [
            { type: "text", text: "Inspect README" },
            { type: "image", mimeType: "image/png", uri: "file:///tmp/a.png" },
          ],
          _meta: { client: "paseo" },
        },
        3,
      ),
      rpc(
        "session/load",
        { sessionId: "session-stream", cwd: process.cwd() },
        4,
      ),
    ],
    backend,
  );
  const updates = messages
    .filter((message) => message.method === "session/update")
    .map((message) => message.params.update);
  // Negative control: standard ACP must never emit non-standard "status" updates.
  assert.equal(
    updates.some((update) => update.sessionUpdate === "status"),
    false,
    JSON.stringify(updates),
  );
  const promptUpdates = updates.slice(0, 5);
  assert.deepEqual(
    promptUpdates.map((update) => update.sessionUpdate),
    [
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "agent_message_chunk",
      "agent_message_chunk",
    ],
  );
  assert.equal(promptUpdates[1].kind, "read");
  assert.equal(promptUpdates[1].locations[0].path, "README.md");
  assert.equal(promptUpdates[2].status, "completed");
  // No duplicate fallback chunk after live streaming.
  const promptChunks = promptUpdates
    .filter((update) => update.sessionUpdate === "agent_message_chunk")
    .map((update) => update.content.text)
    .join("");
  assert.equal(promptChunks, "Hello world");
  // session/load replayed history updates and returned modes.
  const replayUpdates = updates.slice(5);
  assert.deepEqual(
    replayUpdates.map((update) => update.sessionUpdate),
    ["user_message_chunk", "agent_message_chunk"],
  );
  const loaded = messages.find((message) => message.id === 4);
  assert.equal(loaded.result.modes.currentModeId, "ask");
});

test("ACP bridges ApprovalBroker via bidirectional session/request_permission (allow, session reuse, deny, cancel)", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  const broker = new core.ApprovalBroker({ workspaceTrusted: false });
  const events = [];
  const approvalResults = [];
  let runCount = 0;

  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => ({
      session: { sessionId: "session-perm", allEvents: events },
      runId: "run-perm",
      autonomy: { profile: "ask", setProfile() {} },
      planMode: {
        state: () => ({ mode: "off", plan_sha256: null }),
        async enter() {},
        async exit() {},
      },
      host: {
        session: {
          messages: [],
          async prompt(text) {
            runCount += 1;
            const res = await broker.request({
              sessionId: "session-perm",
              workerId: "local",
              toolCallId: `tc-${runCount}`,
              tool: "bash",
              command: text,
              argv: ["echo", text],
              cwd: process.cwd(),
              reason: "execute command",
            });
            approvalResults.push(res);
            events.push({
              kind: "run/end",
              data: {
                run_id: "run-perm",
                state: "settled",
                termination: null,
                evidence_head: null,
                actor: "local-user",
              },
            });
          },
          async steer() {},
          async abort() {},
        },
      },
      approval: broker,
      async dispose() {},
    }),
  });

  const server = new core.AcpServer({ backend, input, output });
  broker.registerChannel(
    new core.AcpApprovalChannel((params, opts) =>
      server.requestPermission(params, opts),
    ),
  );

  const decisions = [
    {
      kind: "result",
      outcome: { outcome: "selected", optionId: "allow_session" },
    },
    {
      kind: "result",
      outcome: { outcome: "selected", optionId: "reject_once" },
    },
    { kind: "malformed" },
    { kind: "error" },
  ];
  let permissionPromptCount = 0;

  const reader = createInterface({ input: output });
  reader.on("line", (line) => {
    const msg = JSON.parse(line);
    received.push(msg);
    if (msg.method === "session/request_permission") {
      permissionPromptCount += 1;
      const step = decisions.shift();
      if (step?.kind === "result") {
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: step.outcome } })}\n`,
        );
      } else if (step?.kind === "malformed") {
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { bad: true } })}\n`,
        );
      } else if (step?.kind === "error") {
        input.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unsupported" } })}\n`,
        );
      }
    }
  });

  const completion = server.run();
  const waitForId = async (id) => {
    const deadline = Date.now() + 5_000;
    while (
      Date.now() < deadline &&
      !received.some((m) => m.id === id && !("method" in m))
    ) {
      await delay(10);
    }
    return received.find((m) => m.id === id && !("method" in m));
  };

  input.write(
    `${JSON.stringify(rpc("initialize", { protocolVersion: 1 }, 1))}\n`,
  );
  await waitForId(1);
  input.write(
    `${JSON.stringify(rpc("session/new", { cwd: process.cwd() }, 2))}\n`,
  );
  await waitForId(2);

  // 1) First call asks client -> allow_session (in-process session grant, allowed even when untrusted)
  input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-perm", prompt: "same-cmd" }, 3))}\n`,
  );
  await waitForId(3);

  // 2) Identical command reuses session grant without prompting client again
  input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-perm", prompt: "same-cmd" }, 4))}\n`,
  );
  await waitForId(4);

  // 3) Different command asks client -> reject_once -> denied fail-closed
  input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-perm", prompt: "other-cmd" }, 5))}\n`,
  );
  await waitForId(5);

  // 4) Malformed client permission reply -> fail-closed (not_answered)
  input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-perm", prompt: "malformed-cmd" }, 6))}\n`,
  );
  await waitForId(6);

  // 5) JSON-RPC error permission reply -> fail-closed (not_answered)
  input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-perm", prompt: "error-cmd" }, 7))}\n`,
  );
  await waitForId(7);

  input.end();
  await completion;
  reader.close();

  assert.equal(permissionPromptCount, 4);
  assert.equal(approvalResults[0].approved, true);
  assert.equal(approvalResults[0].answer.scope, "session");
  assert.equal(approvalResults[1].approved, true);
  assert.equal(
    approvalResults[1].evidence.reused_from_request_id,
    approvalResults[0].answer.request_id,
  );
  assert.equal(approvalResults[2].approved, false);
  assert.equal(approvalResults[2].answer.answer, "deny");
  assert.equal(approvalResults[3].approved, false);
  assert.equal(approvalResults[3].failure, "not_answered");
  assert.equal(approvalResults[4].approved, false);
  assert.equal(approvalResults[4].failure, "not_answered");
});

test("ACP permission fails closed on TTL timeout, session/cancel, and stdin close without deadlocking", async () => {
  const makeHarness = (ttlMs = 10_000) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const received = [];
    const broker = new core.ApprovalBroker({ ttlMs, workspaceTrusted: false });
    const events = [];
    const results = [];
    let permSeen = Promise.withResolvers();
    let aborted = false;

    const backend = new core.RuntimeControlBackend({
      cwd: process.cwd(),
      createRuntime: async () => ({
        session: { sessionId: "session-pending", allEvents: events },
        runId: "run-pending",
        autonomy: { profile: "ask" },
        planMode: {
          state: () => ({ mode: "off", plan_sha256: null }),
          async enter() {},
          async exit() {},
        },
        host: {
          session: {
            messages: [],
            async prompt(text) {
              const res = await broker.request({
                sessionId: "session-pending",
                workerId: "local",
                toolCallId: `tc-${text}`,
                tool: "bash",
                command: text,
                argv: ["echo", text],
                cwd: process.cwd(),
                reason: "pending permission test",
              });
              results.push(res);
              events.push({
                kind: "run/end",
                data: {
                  run_id: "run-pending",
                  state: aborted ? "cancelled" : "settled",
                  termination: aborted ? "cancelled" : null,
                  evidence_head: null,
                  actor: "local-user",
                },
              });
            },
            async steer() {},
            async abort() {
              aborted = true;
            },
          },
        },
        approval: broker,
        async dispose() {},
      }),
    });

    const server = new core.AcpServer({ backend, input, output });
    broker.registerChannel(
      new core.AcpApprovalChannel((params, opts) =>
        server.requestPermission(params, opts),
      ),
    );
    const reader = createInterface({ input: output });
    reader.on("line", (line) => {
      const msg = JSON.parse(line);
      received.push(msg);
      if (msg.method === "session/request_permission") {
        permSeen.resolve(msg);
      }
    });
    const waitForId = async (id) => {
      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        !received.some((m) => m.id === id && !("method" in m))
      ) {
        await delay(10);
      }
      return received.find((m) => m.id === id && !("method" in m));
    };
    return {
      input,
      received,
      results,
      server,
      reader,
      waitForId,
      nextPerm: () => permSeen.promise,
      resetPerm: () => {
        permSeen = Promise.withResolvers();
      },
    };
  };

  // (a) TTL timeout unblocks prompt and allows subsequent prompt (no 49002 deadlock)
  const t = makeHarness(50);
  const tRun = t.server.run();
  t.input.write(
    `${JSON.stringify(rpc("initialize", { protocolVersion: 1 }, 1))}\n`,
  );
  await t.waitForId(1);
  t.input.write(
    `${JSON.stringify(rpc("session/new", { cwd: process.cwd() }, 2))}\n`,
  );
  await t.waitForId(2);
  t.input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-pending", prompt: "hang-1" }, 3))}\n`,
  );
  await t.nextPerm();
  const r3 = await t.waitForId(3);
  assert.equal(r3.result.stopReason, "end_turn");
  assert.equal(t.results[0].approved, false);
  assert.equal(t.results[0].failure, "not_answered");

  // Follow-up prompt on same session works (no stale active run -> no 49002)
  t.resetPerm();
  t.input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-pending", prompt: "hang-2" }, 4))}\n`,
  );
  await t.nextPerm();
  const r4 = await t.waitForId(4);
  assert.equal(r4.error, undefined);
  assert.equal(r4.result.stopReason, "end_turn");
  t.input.end();
  await tRun;
  t.reader.close();

  // (b) session/cancel while permission is pending unblocks immediately
  const c = makeHarness(30_000);
  const cRun = c.server.run();
  c.input.write(
    `${JSON.stringify(rpc("initialize", { protocolVersion: 1 }, 1))}\n`,
  );
  await c.waitForId(1);
  c.input.write(
    `${JSON.stringify(rpc("session/new", { cwd: process.cwd() }, 2))}\n`,
  );
  await c.waitForId(2);
  c.input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-pending", prompt: "cancel-me" }, 3))}\n`,
  );
  await c.nextPerm();
  c.input.write(
    `${JSON.stringify(rpc("session/cancel", { sessionId: "session-pending" }, 4))}\n`,
  );
  const c3 = await c.waitForId(3);
  assert.equal(c3.result.stopReason, "cancelled");
  assert.equal(c.results[0].approved, false);
  c.input.end();
  await cRun;
  c.reader.close();

  // (c) stdin close while permission is pending unblocks and server exits cleanly
  const s = makeHarness(30_000);
  const sRun = s.server.run();
  s.input.write(
    `${JSON.stringify(rpc("initialize", { protocolVersion: 1 }, 1))}\n`,
  );
  await s.waitForId(1);
  s.input.write(
    `${JSON.stringify(rpc("session/new", { cwd: process.cwd() }, 2))}\n`,
  );
  await s.waitForId(2);
  s.input.write(
    `${JSON.stringify(rpc("session/prompt", { sessionId: "session-pending", prompt: "eof-me" }, 3))}\n`,
  );
  await s.nextPerm();
  s.input.end();
  await sRun;
  s.reader.close();
  assert.equal(s.results[0].approved, false);
});

test("ACP rejects invalid scopes without union fallthrough and rejects unknown param fields", async () => {
  const messages = await runAcp([
    rpc("initialize", { protocolVersion: 1, scopes: ["bogus:scope"] }, 1),
    rpc("initialize", { protocolVersion: 1, unexpectedField: true }, 2),
    rpc("initialize", { protocolVersion: 1 }, 3),
    rpc("session/new", { scopes: ["bogus:scope"] }, 4),
    rpc("session/new", { cwd: process.cwd(), extraParam: 123 }, 5),
    rpc("session/new", { cwd: process.cwd() }, 6),
    rpc(
      "session/prompt",
      { sessionId: "acp-session-1", prompt: "hi", unknownKey: "x" },
      7,
    ),
  ]);
  assert.equal(messages.find((m) => m.id === 1).error.code, -32600);
  assert.equal(messages.find((m) => m.id === 2).error.code, -32600);
  assert.equal(messages.find((m) => m.id === 3).result.protocolVersion, 1);
  assert.equal(messages.find((m) => m.id === 4).error.code, -32600);
  assert.equal(messages.find((m) => m.id === 5).error.code, -32600);
  assert.equal(
    messages.find((m) => m.id === 6).result.sessionId,
    "acp-session-1",
  );
  assert.equal(messages.find((m) => m.id === 7).error.code, -32600);
});

test("ACP session/set_mode toggles ask/plan, refuses live read-only switch, and refuses widening read-only sessions", async () => {
  let planMode = "off";
  const makeBackend = (profile) =>
    new core.RuntimeControlBackend({
      cwd: process.cwd(),
      createRuntime: async () => ({
        session: { sessionId: `session-${profile}`, allEvents: [] },
        runId: `run-${profile}`,
        autonomy: { profile },
        planMode: {
          state: () => ({ mode: planMode, plan_sha256: null }),
          async enter() {
            planMode = "planning";
          },
          async exit() {
            planMode = "off";
          },
        },
        host: {
          session: {
            messages: [],
            async prompt() {},
            async steer() {},
            async abort() {},
          },
        },
        approval: { answer() {} },
        async dispose() {},
      }),
    });

  const askMessages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd() }, 2),
      rpc("session/set_mode", { sessionId: "session-ask", modeId: "plan" }, 3),
      rpc("session/set_mode", { sessionId: "session-ask", modeId: "ask" }, 4),
      rpc(
        "session/set_mode",
        { sessionId: "session-ask", modeId: "read-only" },
        5,
      ),
    ],
    makeBackend("ask"),
  );
  assert.deepEqual(
    askMessages
      .find((m) => m.id === 2)
      .result.modes.availableModes.map((m) => m.id),
    ["ask", "plan"],
  );
  assert.equal(askMessages.find((m) => m.id === 3).result.modeId, "plan");
  assert.equal(askMessages.find((m) => m.id === 4).result.modeId, "ask");
  assert.equal(planMode, "off");
  // Negative control: live switch to read-only must fail closed with 49001.
  const liveRo = askMessages.find((m) => m.id === 5);
  assert.equal(liveRo.error.code, 49001);
  assert.match(liveRo.error.data.details, /read-only/u);

  const roMessages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd() }, 2),
      rpc(
        "session/set_mode",
        { sessionId: "session-read-only", modeId: "ask" },
        3,
      ),
      rpc(
        "session/set_mode",
        { sessionId: "session-read-only", modeId: "plan" },
        4,
      ),
    ],
    makeBackend("read-only"),
  );
  assert.equal(roMessages.find((m) => m.id === 3).error.code, 49001);
  assert.equal(roMessages.find((m) => m.id === 4).error.code, 49001);
});

test("ACP redacts secrets in error.data.details and streamed tool updates", async () => {
  const secretToken = ["sk", "ant", "api03", "TESTVALUE1234567890abcdef"].join(
    "-",
  );
  class SecretFailingBackend extends FakeControlBackend {
    async run(request) {
      this.assertLease(request);
      request.onUpdate?.({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-secret",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "ok" },
          },
        ],
      });
      throw new core.ControlRunError(
        `upstream failed with Bearer ${secretToken}`,
        [
          controlEvent(
            request.sessionId,
            request.writerLease.run_id,
            this.nextEvent++,
            "control/error",
            `Bearer ${secretToken}`,
          ),
        ],
      );
    }
  }
  const messages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd() }, 2),
      rpc("session/prompt", { sessionId: "acp-session-1", prompt: "boom" }, 3),
    ],
    new SecretFailingBackend(),
  );
  const failed = messages.find((m) => m.id === 3);
  assert.equal(failed.error.code, 49006);
  assert.equal(failed.error.message.includes(secretToken), false);
  assert.equal(failed.error.data.details.includes(secretToken), false);
});

test("ACP runtime with allowUnsandboxedShell: false never falls back to UnsandboxedShell when srt is unavailable", async () => {
  await withTempDirectory("codepunk-acp-no-fallback-", async (dir) => {
    const home = path.join(dir, "home");
    const project = path.join(dir, "project");
    const fsPromises = await import("node:fs/promises");
    await fsPromises.mkdir(project, { recursive: true });
    const acpChannel = new core.AcpApprovalChannel(async () => null);
    const runtime = await core.createRuntime({
      cwd: project,
      environment: { CODEPUNK_HOME: home },
      headless: false,
      bindMode: "print",
      allowMissingModel: true,
      allowUnsandboxedShell: false,
      approvalChannel: acpChannel,
      createSandbox: async () => {
        throw new Error("srt unavailable in test");
      },
    });
    try {
      const settled = await runtime.sandboxReady;
      assert.equal(settled, null);
      assert.equal(runtime.sandbox, null);
    } finally {
      await runtime.dispose();
    }
  });
});

test("ACP propagates backend failure details in error.message and error.data.details", async () => {
  const messages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd() }, 2),
      rpc("session/prompt", { sessionId: "acp-session-1", prompt: "boom" }, 3),
    ],
    new FailingBackend(),
  );
  const failed = messages.find((m) => m.id === 3);
  assert.equal(failed.error.code, 49006);
  assert.equal(failed.error.message, "ACP backend failed: model failed");
  assert.equal(failed.error.data.details, "model failed");
});

test("RuntimeControlBackend surfaces assistant errorMessage when run/end termination is null", async () => {
  const events = [];
  const runtime = {
    session: {
      sessionId: "session-api-400",
      allEvents: events,
    },
    runId: "run-api-400",
    host: {
      session: {
        messages: [],
        async prompt() {
          this.messages.push({
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage:
              "magpie API error (400): itok: Invalid request. Check the request body and try again.",
          });
          events.push({
            type: "codepunk/event",
            version: 1,
            seq: 1,
            at: "2026-12-01T16:10:30.796Z",
            kind: "run/end",
            data: {
              run_id: "run-api-400",
              state: "failed",
              termination: null,
              evidence_head: null,
              actor: "local-user",
            },
          });
        },
        async steer() {},
        async abort() {},
      },
    },
    planMode: { async enter() {} },
    approval: { answer() {} },
    async dispose() {},
  };
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async () => runtime,
  });
  const messages = await runAcp(
    [
      rpc("initialize", { protocolVersion: 1 }, 1),
      rpc("session/new", { cwd: process.cwd() }, 2),
      rpc(
        "session/prompt",
        { sessionId: "session-api-400", prompt: "trigger 400" },
        3,
      ),
    ],
    backend,
  );
  const failed = messages.find((m) => m.id === 3);
  assert.equal(failed.error.code, 49006);
  assert.match(
    failed.error.message,
    /ACP backend failed: magpie API error \(400\)/u,
  );
  assert.match(failed.error.data.details, /magpie API error \(400\)/u);
});

test("RuntimeControlBackend lazy prepareSession returns session/new immediately and warms runtime for prompt or cancels on close", async () => {
  let startedCount = 0;
  let disposedCount = 0;
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  const backend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    prepareSession: async () => ({
      sessionId: "lazy-session-1",
      runId: "lazy-run-1",
      autonomyProfile: "ask",
      startRuntime: async (signal) => {
        startedCount += 1;
        await startGate;
        if (signal.aborted) {
          return null;
        }
        const events = [];
        return {
          session: { sessionId: "lazy-session-1", allEvents: events },
          runId: "lazy-run-1",
          autonomy: { profile: "ask" },
          planMode: {
            state: () => ({ mode: "idle" }),
            async enter() {},
            async exit() {},
          },
          host: {
            session: {
              messages: [],
              async prompt() {
                this.messages.push({
                  role: "assistant",
                  content: [{ type: "text", text: "lazy ready" }],
                });
                events.push({
                  type: "codepunk/event",
                  version: 1,
                  seq: 1,
                  at: "2026-12-01T16:10:30.796Z",
                  kind: "run/end",
                  data: {
                    run_id: "lazy-run-1",
                    state: "settled",
                    termination: null,
                    evidence_head: null,
                    actor: "local-user",
                  },
                });
              },
              async steer() {},
              async abort() {},
            },
          },
          approval: { answer() {} },
          async dispose() {
            disposedCount += 1;
          },
        };
      },
    }),
    createRuntime: async () => {
      throw new Error("should not call eager createRuntime");
    },
  });

  const opened = await backend.newSession(["runs:write"]);
  assert.equal(opened.sessionId, "lazy-session-1");
  assert.equal(startedCount, 0);
  assert.equal(backend.getModeState("lazy-session-1")?.currentModeId, "ask");

  const runPromise = backend.run({
    sessionId: "lazy-session-1",
    prompt: "hello",
    reason: "lazy test",
    writerLease: opened.writerLease,
  });
  releaseStart();
  const res = await runPromise;
  assert.equal(startedCount, 1);
  assert.equal(res.assistantText, "lazy ready");
  await backend.close();
  assert.equal(disposedCount, 1);

  // Verify close() before warmup cancels cleanly without ever starting runtime.
  let cancelledStartCount = 0;
  const cancelBackend = new core.RuntimeControlBackend({
    cwd: process.cwd(),
    prepareSession: async () => ({
      sessionId: "lazy-cancel-1",
      runId: "lazy-run-2",
      autonomyProfile: "read-only",
      startRuntime: async () => {
        cancelledStartCount += 1;
        return null;
      },
    }),
    createRuntime: async () => {
      throw new Error("should not call eager createRuntime");
    },
  });
  await cancelBackend.newSession(["runs:write"]);
  assert.equal(
    cancelBackend.getModeState("lazy-cancel-1")?.currentModeId,
    "read-only",
  );
  cancelBackend.warmSession("lazy-cancel-1");
  await cancelBackend.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cancelledStartCount, 0);
});

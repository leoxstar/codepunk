import { randomBytes } from "node:crypto";
import { readSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_MAX_FRAME_BYTES,
  PLUGIN_PROTOCOL_VERSION,
} from "codepunk-protocol";

const PROTOCOL_VERSION = PLUGIN_PROTOCOL_VERSION;
const MAX_FRAME_BYTES = PLUGIN_MAX_FRAME_BYTES;

interface ToolDefinition {
  name: string;
  label?: string;
  description?: string;
  parameters?: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    context: unknown,
  ) => Promise<unknown> | unknown;
}

interface PendingHostCall {
  resolve: (result: unknown) => void;
  reject: (error: Error & { code?: string; details?: unknown }) => void;
  timer: NodeJS.Timeout;
}

function fail(message: string): never {
  process.stderr.write(`codepunk plugin host: ${message}\n`);
  process.exit(2);
}

function readToken(fd: number): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(64);
  let total = 0;
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) {
        break;
      }
      total += count;
      if (total > 128) {
        fail("launch credential is too long");
      }
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
  } catch {
    fail("launch credential is missing");
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function verifyLaunch(): void {
  const token = readToken(3);
  const expected = readToken(4);
  if (token.length === 0 || token !== expected) {
    fail("launch credential does not match");
  }
}

function errorFrame(
  callId: string,
  pluginId: string,
  code: string,
  message: string,
  retryable = false,
): Record<string, unknown> {
  return {
    type: "codepunk/plugin-response",
    version: PROTOCOL_VERSION,
    call_id: callId,
    plugin_id: pluginId,
    ok: false,
    error: { code, message, retryable },
  };
}

function send(frame: Record<string, unknown>): void {
  const encoded = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(encoded, "utf8") > MAX_FRAME_BYTES) {
    const callId =
      typeof frame["call_id"] === "string" ? frame["call_id"] : "unknown";
    const pluginId =
      typeof frame["plugin_id"] === "string" ? frame["plugin_id"] : "plugin";
    process.stdout.write(
      `${JSON.stringify(
        errorFrame(
          callId,
          pluginId,
          "plugin.frame_too_large",
          `plugin response exceeds ${MAX_FRAME_BYTES} bytes`,
        ),
      )}\n`,
    );
    return;
  }
  process.stdout.write(encoded);
}

interface ChildHostContext {
  pluginId: string;
  resolvedDir: string;
  tools: Map<string, ToolDefinition>;
  commands: string[];
  controllers: Map<string, AbortController>;
  pendingHostCalls: Map<string, PendingHostCall>;
  callHostTool: (
    name: string,
    args?: Record<string, unknown>,
    options?: { timeoutMs?: number; callId?: string },
  ) => Promise<unknown>;
  listHostTools: () => Promise<unknown>;
}

function createHostBridge(
  pluginId: string,
  pendingHostCalls: Map<string, PendingHostCall>,
) {
  const requestHost = async (
    method: "tools/call" | "tools/list",
    params: unknown,
    options: { timeoutMs?: number; callId?: string } = {},
  ): Promise<unknown> => {
    const callId = options.callId ?? `host-${randomBytes(10).toString("hex")}`;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const frame = {
      type: "codepunk/plugin-request",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: pluginId,
      method,
      params,
      timeout_ms: timeoutMs,
    };
    const encoded = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(encoded, "utf8") > MAX_FRAME_BYTES) {
      const error = new Error(
        `plugin frame exceeds ${MAX_FRAME_BYTES} bytes`,
      ) as Error & { code?: string };
      error.code = "plugin.frame_too_large";
      throw error;
    }
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingHostCalls.delete(callId);
        const error = new Error(`host method ${method} timed out`) as Error & {
          code?: string;
        };
        error.code = "plugin.timeout";
        reject(error);
      }, timeoutMs);
      timer.unref();
      pendingHostCalls.set(callId, { resolve, reject, timer });
      process.stdout.write(encoded);
    });
  };

  return {
    callHostTool: (
      name: string,
      args: Record<string, unknown> = {},
      options: { timeoutMs?: number; callId?: string } = {},
    ) => requestHost("tools/call", { name, arguments: args }, options),
    listHostTools: () => requestHost("tools/list", {}),
  };
}

function createPluginApi(ctx: ChildHostContext) {
  return {
    cwd: ctx.resolvedDir,
    callTool: ctx.callHostTool,
    listTools: ctx.listHostTools,
    registerTool(definition: ToolDefinition) {
      if (
        typeof definition?.name !== "string" ||
        definition.name.length === 0 ||
        typeof definition.execute !== "function"
      ) {
        throw new Error("registerTool requires name and execute");
      }
      ctx.tools.set(definition.name, definition);
    },
    registerCommand(
      command: string | { name?: unknown; description?: unknown },
      options?: { description?: unknown },
    ) {
      const name =
        typeof command === "string"
          ? command
          : typeof command?.name === "string"
            ? command.name
            : undefined;
      if (name === undefined || name.length === 0) {
        throw new Error("registerCommand requires a name");
      }
      void options;
      ctx.commands.push(name);
    },
    registerFlag() {
      // Plugin flags are not part of the isolated surface yet.
    },
    on() {
      // Host events are not forwarded into the plugin process.
    },
    async exec() {
      throw new Error("plugin.exec is unavailable; call a product tool");
    },
  };
}

function settleHostResponse(
  pendingHostCalls: Map<string, PendingHostCall>,
  callId: string,
  frame: Record<string, unknown>,
): void {
  const pending = pendingHostCalls.get(callId);
  if (pending === undefined) {
    return;
  }
  clearTimeout(pending.timer);
  pendingHostCalls.delete(callId);
  if (frame["ok"] === true) {
    pending.resolve(frame["result"]);
    return;
  }
  const rawError =
    typeof frame["error"] === "object" && frame["error"] !== null
      ? (frame["error"] as Record<string, unknown>)
      : {};
  const err = new Error(
    typeof rawError["message"] === "string"
      ? rawError["message"]
      : "host request failed",
  ) as Error & { code?: string; details?: unknown };
  if (typeof rawError["code"] === "string") {
    err.code = rawError["code"];
  }
  if ("details" in rawError) {
    err.details = rawError["details"];
  }
  pending.reject(err);
}

async function handleToolCallMethod(
  ctx: ChildHostContext,
  callId: string,
  params: unknown,
): Promise<void> {
  if (typeof params !== "object" || params === null) {
    send(
      errorFrame(
        callId,
        ctx.pluginId,
        "plugin.invalid_request",
        "tools/call requires name and arguments",
      ),
    );
    return;
  }
  const { name, arguments: args } = params as {
    name?: unknown;
    arguments?: unknown;
  };
  if (typeof name !== "string") {
    send(
      errorFrame(
        callId,
        ctx.pluginId,
        "plugin.invalid_request",
        "tools/call requires a tool name",
      ),
    );
    return;
  }
  const definition = ctx.tools.get(name);
  if (definition === undefined) {
    send(
      errorFrame(
        callId,
        ctx.pluginId,
        "plugin.capability_denied",
        `tool ${name} is not declared by this plugin`,
      ),
    );
    return;
  }
  const controller = new AbortController();
  ctx.controllers.set(callId, controller);
  try {
    const result = await definition.execute(
      callId,
      args ?? {},
      controller.signal,
      undefined,
      {
        cwd: ctx.resolvedDir,
        callTool: ctx.callHostTool,
        listTools: ctx.listHostTools,
      },
    );
    send({
      type: "codepunk/plugin-response",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: ctx.pluginId,
      ok: true,
      result: result ?? null,
    });
  } catch (error) {
    send(
      errorFrame(
        callId,
        ctx.pluginId,
        controller.signal.aborted ? "plugin.cancelled" : "plugin.internal",
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    ctx.controllers.delete(callId);
  }
}

async function handleIncomingLine(
  ctx: ChildHostContext,
  line: string,
): Promise<void> {
  if (line.trim().length === 0) {
    return;
  }
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
    send(
      errorFrame(
        "unknown",
        ctx.pluginId,
        "plugin.frame_too_large",
        `plugin frame exceeds ${MAX_FRAME_BYTES} bytes`,
      ),
    );
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    send(
      errorFrame(
        "unknown",
        ctx.pluginId,
        "plugin.invalid_request",
        "request is not JSON",
      ),
    );
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    send(
      errorFrame(
        "unknown",
        ctx.pluginId,
        "plugin.invalid_request",
        "request frame must be a JSON object",
      ),
    );
    return;
  }
  const frame = parsed as Record<string, unknown>;
  const callId =
    typeof frame["call_id"] === "string" ? frame["call_id"] : "unknown";
  if (
    frame["type"] === "codepunk/plugin-response" &&
    frame["version"] === PROTOCOL_VERSION &&
    callId !== "unknown"
  ) {
    settleHostResponse(ctx.pendingHostCalls, callId, frame);
    return;
  }
  if (
    frame["type"] !== "codepunk/plugin-request" ||
    frame["version"] !== PROTOCOL_VERSION ||
    typeof frame["method"] !== "string" ||
    callId === "unknown"
  ) {
    send(
      errorFrame(
        callId,
        ctx.pluginId,
        "plugin.invalid_request",
        "request frame is invalid",
      ),
    );
    return;
  }
  const method = frame["method"];
  if (method === "health") {
    send({
      type: "codepunk/plugin-response",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: ctx.pluginId,
      ok: true,
      result: {
        pid: process.pid,
        launch_verified: true,
        protocol: PROTOCOL_VERSION,
        tools: [...ctx.tools.keys()].sort(),
        tool_definitions: [...ctx.tools.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((definition) => ({
            name: definition.name,
            ...(typeof definition.label === "string"
              ? { label: definition.label }
              : {}),
            ...(typeof definition.description === "string"
              ? { description: definition.description }
              : {}),
            ...(definition.parameters !== undefined
              ? { parameters: definition.parameters }
              : {}),
          })),
        commands: [...ctx.commands].sort(),
      },
    });
    return;
  }
  if (method === "tools/list") {
    send({
      type: "codepunk/plugin-response",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: ctx.pluginId,
      ok: true,
      result: [...ctx.tools.keys()].sort(),
    });
    return;
  }
  if (method === "shutdown") {
    send({
      type: "codepunk/plugin-response",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: ctx.pluginId,
      ok: true,
      result: { stopped: true },
    });
    setImmediate(() => process.exit(0));
    return;
  }
  if (method === "tools/cancel") {
    const params = frame["params"];
    const target =
      typeof params === "object" && params !== null
        ? (params as { call_id?: unknown }).call_id
        : undefined;
    if (typeof target === "string") {
      ctx.controllers.get(target)?.abort();
    }
    send({
      type: "codepunk/plugin-response",
      version: PROTOCOL_VERSION,
      call_id: callId,
      plugin_id: ctx.pluginId,
      ok: true,
      result: { cancelled: typeof target === "string" },
    });
    return;
  }
  if (method === "tools/call") {
    await handleToolCallMethod(ctx, callId, frame["params"]);
    return;
  }
  send(
    errorFrame(
      callId,
      ctx.pluginId,
      "plugin.unknown_method",
      `unknown plugin method ${method}`,
    ),
  );
}

async function main(): Promise<void> {
  verifyLaunch();
  const pluginDir = process.argv[2];
  const entry = process.argv[3];
  const pluginId = process.argv[4] ?? "plugin";
  if (pluginDir === undefined || entry === undefined) {
    fail("plugin directory, entry, and id are required");
  }
  const resolvedDir = path.resolve(pluginDir);
  const relative = path.relative(resolvedDir, path.resolve(entry));
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.length === 0
  ) {
    fail("entry escapes the plugin directory");
  }
  process.chdir(resolvedDir);

  delete process.env["CODEPUNK_HOME"];
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CODEPUNK_") || key.toLowerCase() === "osc7577_token") {
      delete process.env[key];
    }
  }

  const pendingHostCalls = new Map<string, PendingHostCall>();
  const { callHostTool, listHostTools } = createHostBridge(
    pluginId,
    pendingHostCalls,
  );
  const ctx: ChildHostContext = {
    pluginId,
    resolvedDir,
    tools: new Map<string, ToolDefinition>(),
    commands: [],
    controllers: new Map<string, AbortController>(),
    pendingHostCalls,
    callHostTool,
    listHostTools,
  };
  const api = createPluginApi(ctx);

  try {
    const entryPath = path.resolve(entry);
    const entryUrl = pathToFileURL(entryPath).href;
    const module = (await import(entryUrl)) as {
      default?: unknown;
    };
    if (typeof module.default !== "function") {
      fail("plugin entry must default-export a function");
    }
    await module.default(api);
  } catch (error) {
    fail(
      `plugin entry failed to load: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const input = readline.createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });
  input.on("line", (line) => {
    void handleIncomingLine(ctx, line);
  });
}

void main();

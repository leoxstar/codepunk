import type {
  AgentSession,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { MCP_RESOURCE_TOOL_NAMES } from "../../../shared/mcp-names.ts";
import {
  TOOL_SEARCH_TOOL_NAME,
  createToolSearchTool,
  shouldDeferMcpTools,
} from "../../../capabilities/tools/index.ts";
import { wrapToolDefinition, type ToolWrapOptions } from "../../wrap/index.ts";
import {
  HostIsolationError,
  type CreatePiHostOptions,
  type PiHost,
} from "./types.ts";

export function buildExtraToolDefinitions(
  rawExtra: readonly ToolDefinition<any, any, any>[],
  lazyMcp: CreatePiHostOptions["lazyMcp"],
  getSession: () => AgentSession | null,
): ToolDefinition<any, any, any>[] {
  if (!shouldDeferMcpTools(rawExtra, lazyMcp)) {
    return [...rawExtra];
  }
  const deferredExtra = rawExtra.map((definition) =>
    definition.name.startsWith("mcp__")
      ? { ...definition, exposure: "deferred" as const }
      : definition,
  );
  return [createToolSearchTool(getSession), ...deferredExtra];
}

export function activeToolNamesForWrapped(
  wrapped: readonly ToolDefinition<any, any, any>[],
): string[] {
  const mcpToolPatterns = [
    "mcp__*",
    "plugin__*",
    TOOL_SEARCH_TOOL_NAME,
    ...[...MCP_RESOURCE_TOOL_NAMES].filter(
      (name) => !wrapped.some((definition) => definition.name === name),
    ),
  ];
  return [
    ...new Set([
      ...wrapped
        .filter((definition) => definition.exposure !== "deferred")
        .map((definition) => definition.name),
      ...mcpToolPatterns,
    ]),
  ];
}

export async function executePluginProductTool(input: {
  session: AgentSession | null;
  baseDefinitions: readonly ToolDefinition<any, any, any>[];
  wrapOptions: ToolWrapOptions;
  currentRunId: string;
  cwd: string;
  call: Parameters<PiHost["executeProductToolAsPlugin"]>[0];
}): ReturnType<PiHost["executeProductToolAsPlugin"]> {
  if (input.session === null) {
    throw new HostIsolationError("Pi session is not ready");
  }
  const baseDefinition = input.baseDefinitions.find(
    (definition) => definition.name === input.call.toolName,
  );
  if (baseDefinition === undefined) {
    return {
      result: {
        content: [
          {
            type: "text",
            text: `denied: plugin.capability_denied (tool ${input.call.toolName} is not available)`,
          },
        ],
        details: {},
        isError: true,
      },
      decision: "deny",
      rule: "plugin.capability_denied",
      reason: `tool ${input.call.toolName} is not available`,
    };
  }
  let observedOutcome: {
    decision: "allow" | "deny";
    rule: string;
    reason: string | null;
  } = {
    decision: "deny",
    rule: "policy.default",
    reason: "tool did not complete",
  };
  const additionalRoots = [
    ...new Set([
      ...(input.wrapOptions.additionalRoots ?? []),
      ...input.call.manifest.readRoots,
      ...input.call.manifest.writeRoots,
    ]),
  ];
  const writeSet = [
    ...new Set([
      ...(input.wrapOptions.writeSet ?? []),
      ...input.call.manifest.writeRoots,
    ]),
  ];
  const pluginWrapped = await wrapToolDefinition(baseDefinition, {
    ...input.wrapOptions,
    runId: input.currentRunId,
    additionalRoots,
    writeSet,
    pluginMeta: {
      pluginId: input.call.manifest.id,
      pluginManifestSha256: input.call.manifest.manifestSha256,
    },
    onToolOutcome: (outcome) => {
      observedOutcome = outcome;
    },
  });
  const result = await pluginWrapped.execute(
    input.call.toolCallId,
    input.call.params,
    input.call.signal,
    undefined,
    { cwd: input.cwd } as ExtensionToolContext,
  );
  return {
    result,
    decision: observedOutcome.decision,
    rule: observedOutcome.rule,
    reason: observedOutcome.reason,
  };
}

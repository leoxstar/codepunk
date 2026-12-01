import type { CodepunkConfig } from "../../foundation/config/index.ts";
import {
  skippedProjectResources,
  type WorkspaceTrust,
} from "../../foundation/trust/index.ts";
import { sha256Text } from "../../platform/hash.ts";
import type { ProjectPaths } from "../../platform/paths.ts";
import type {
  ApprovalBroker,
  ApprovalChannel,
} from "../../security/approval/index.ts";
import type {
  AutonomyController,
  ScopedRule,
} from "../../security/autonomy/index.ts";
import { loadScopedRules } from "../../security/autonomy/scoped-rules.ts";
import {
  readOnlyLiveSwitchIssue,
  readOnlyLiveWidenIssue,
} from "../../security/permissions/index.ts";
import type { ShellProvider } from "../../security/sandbox/index.ts";
import type { SessionStore } from "../../state/session/index.ts";
import {
  loadMcpTools,
  type McpBundle,
  type McpServerStart,
} from "../../capabilities/mcp/index.ts";
import type { SkillBundle } from "../../capabilities/skills/index.ts";
import {
  isPlanModeReadOnlyTool,
  planContentHash,
  readPlanModeState,
  readWorkState,
  type PlanModeState,
} from "../../capabilities/work/index.ts";
import type { PiHost } from "../adapters/pi/index.ts";
import type { IsolatedPluginBundle } from "../plugin/runtime-bridge.ts";
import type { CodepunkRuntime, RuntimeOptions } from "./types.ts";

export async function recordPreHookStartupEvents(input: {
  host: PiHost;
  autonomy: AutonomyController;
  workspaceTrust: WorkspaceTrust;
}): Promise<void> {
  const { host, autonomy, workspaceTrust } = input;
  await host.recordEvent("autonomy/profile", {
    profile: autonomy.profile,
    source: autonomy.source,
    rules_sha256: autonomy.rulesSha256,
    rules: autonomy.rules.map((rule) => ({
      id: rule.id,
      argv: [...rule.argv],
      cwd: rule.cwd,
      executable_sha256: rule.executable_sha256,
      rule_sha256: rule.rule_sha256,
    })),
  });
  await host.recordEvent("trust/decision", {
    cwd: workspaceTrust.cwd,
    root: workspaceTrust.root,
    decision: workspaceTrust.trusted ? "trusted" : "untrusted",
    mode: workspaceTrust.mode,
    source: workspaceTrust.source,
    resources: [...workspaceTrust.resources],
    skipped: skippedProjectResources(workspaceTrust),
    grants: { ...workspaceTrust.grants },
    available: [...workspaceTrust.available],
  });
}

export async function recordPostHookStartupEvents(input: {
  host: PiHost;
  skills: SkillBundle;
  mcpStarts: readonly McpServerStart[];
}): Promise<void> {
  const { host, skills, mcpStarts } = input;
  if (skills.skills.length > 0) {
    await host.recordEvent("skill/loaded", {
      skills: skills.skills.map((skill) => ({
        name: skill.name,
        scope: skill.scope,
        sha256: skill.sha256,
        bytes: skill.bytes,
      })),
      block_sha256: sha256Text(skills.block),
    });
  }
  for (const start of mcpStarts) {
    await host.recordEvent("mcp/server_start", start);
  }
}

export function startDeferredMcpLoad(input: {
  paths: ProjectPaths;
  projectMcpTrusted: boolean;
  host: PiHost;
  pluginState: { current: IsolatedPluginBundle };
  runDeferredMcpReload: RuntimeOptions["runDeferredMcpReload"];
  isDisposed: () => boolean;
  getMcp: () => McpBundle;
  setMcp: (next: McpBundle) => void;
  setMcpStatus: (status: CodepunkRuntime["mcpStatus"]) => void;
  mcpStartupWarnings: string[];
}): Promise<void> {
  return (async () => {
    const deferredStarts: McpServerStart[] = [];
    try {
      const next = await loadMcpTools({
        paths: input.paths,
        projectTrusted: input.projectMcpTrusted,
        strict: false,
        onServerStart: (start) => {
          deferredStarts.push(start);
        },
      });
      if (input.isDisposed()) {
        await next.close().catch(() => undefined);
        return;
      }
      const hasNewTools =
        next.tools.length > 0 || next.resourceTools.length > 0;
      if (hasNewTools) {
        const executeReload = async (): Promise<void> => {
          if (input.isDisposed()) {
            return;
          }
          if (
            input.host.session.isStreaming ||
            input.host.session.isCompacting
          ) {
            await input.host.session.waitForIdle().catch(() => undefined);
          }
          if (input.isDisposed()) {
            return;
          }
          await input.host.replaceExtraTools([
            ...next.tools,
            ...next.resourceTools,
            ...input.pluginState.current.tools,
          ]);
          await input.host.session.reload();
        };
        if (input.runDeferredMcpReload !== undefined) {
          await input.runDeferredMcpReload(executeReload);
        } else {
          await executeReload();
        }
      }
      if (input.isDisposed()) {
        await next.close().catch(() => undefined);
        return;
      }
      const previous = input.getMcp();
      input.setMcp(next);
      await previous.close().catch(() => undefined);
      for (const start of deferredStarts) {
        await input.host
          .recordEvent("mcp/server_start", start)
          .catch(() => undefined);
      }
      for (const failure of next.failures) {
        input.mcpStartupWarnings.push(
          `MCP server ${failure.server} skipped: ${failure.message}`,
        );
      }
      input.setMcpStatus(
        next.failures.length > 0 && next.servers.length === 0
          ? "failed"
          : "ready",
      );
    } catch (error) {
      input.setMcpStatus("failed");
      input.mcpStartupWarnings.push(
        `MCP startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
}

export function createRuntimeControls(input: {
  config: CodepunkConfig;
  paths: ProjectPaths;
  host: PiHost;
  session: SessionStore;
  approval: ApprovalBroker;
  interactiveApprovalChannel: ApprovalChannel | null;
  autonomy: AutonomyController;
  pluginState: { current: IsolatedPluginBundle };
  getMcp: () => McpBundle;
  getSandbox: () => ShellProvider | null;
  readOnly: boolean;
  now: (() => Date) | undefined;
}): {
  applyApprovalMode: (mode: CodepunkConfig["approval"]["mode"]) => void;
  applyAutonomy: (next: CodepunkConfig["autonomy"]) => Promise<void>;
  planMode: CodepunkRuntime["planMode"];
} {
  const applyApprovalMode = (
    mode: CodepunkConfig["approval"]["mode"],
  ): void => {
    input.config.approval.mode = mode;
    if (mode === "allow" || mode === "deny") {
      input.approval.clearSessionGrants();
    }
    input.approval.replaceChannel(
      mode === "deny" ? null : input.interactiveApprovalChannel,
    );
  };

  const applyAutonomy = async (
    next: CodepunkConfig["autonomy"],
  ): Promise<void> => {
    const activeSandbox = input.getSandbox();
    if (next.profile === "read-only") {
      const issue = readOnlyLiveSwitchIssue({
        pluginsEnabled: input.pluginState.current.summary.enabled,
        mcpServers: input.getMcp().servers,
        sandboxStartedWritable:
          activeSandbox?.sandboxed === true && !input.readOnly,
      });
      if (issue !== null) {
        throw new Error(issue);
      }
    } else if (input.autonomy.profile === "read-only") {
      const issue = readOnlyLiveWidenIssue({
        target: next.profile,
        sandboxStartedReadOnly:
          activeSandbox?.sandboxed === true && input.readOnly,
      });
      if (issue !== null) {
        throw new Error(issue);
      }
    }

    let rules: readonly ScopedRule[] = input.autonomy.rules;
    let rulesSha256 = input.autonomy.rulesSha256;
    if (next.profile === "scoped") {
      const loaded = await loadScopedRules(next.scoped_rules!, input.paths);
      rules = loaded.rules;
      rulesSha256 = loaded.rulesSha256;
    }

    const previousProfile = input.autonomy.profile;
    const previousRules = input.autonomy.rules;
    const previousRulesSha256 = input.autonomy.rulesSha256;
    try {
      if (next.profile === "scoped") {
        input.autonomy.replaceRules(rules, rulesSha256);
      }
      input.autonomy.setProfile(next.profile);
    } catch (error) {
      input.autonomy.replaceRules(previousRules, previousRulesSha256);
      input.autonomy.setProfile(previousProfile);
      throw error;
    }
    input.config.autonomy = structuredClone(next);
  };

  let toolNamesBeforePlanMode: string[] | null = null;
  const applyPlanModeToolSurface = (mode: PlanModeState["mode"]): void => {
    if (mode === "planning") {
      if (toolNamesBeforePlanMode === null) {
        toolNamesBeforePlanMode = input.host.session.getActiveToolNames();
      }
      const readOnlyTools = input.host.session
        .getAllTools()
        .map((tool) => tool.name)
        .filter(isPlanModeReadOnlyTool);
      input.host.session.setActiveToolsByName(readOnlyTools);
      return;
    }
    if (toolNamesBeforePlanMode !== null) {
      input.host.session.setActiveToolsByName(toolNamesBeforePlanMode);
      toolNamesBeforePlanMode = null;
    }
  };
  const appendPlanMode = async (
    mode: PlanModeState["mode"],
    planSha256: string | null,
  ): Promise<PlanModeState> => {
    const planState = {
      mode,
      plan_sha256: planSha256,
      updated_at: (input.now?.() ?? new Date()).toISOString(),
    };
    await input.session.append("plan_mode/update", planState);
    applyPlanModeToolSurface(mode);
    return planState;
  };
  const currentPlanMode = readPlanModeState(input.session.allEvents);
  if (currentPlanMode?.mode === "planning") {
    applyPlanModeToolSurface("planning");
  }

  return {
    applyApprovalMode,
    applyAutonomy,
    planMode: {
      state() {
        return readPlanModeState(input.session.allEvents);
      },
      async enter() {
        const current = readPlanModeState(input.session.allEvents);
        if (current?.mode === "planning") {
          return current;
        }
        return appendPlanMode("planning", null);
      },
      async approve() {
        const plan = readWorkState(input.session.allEvents).plan;
        const hash = planContentHash(plan);
        if (hash === null) {
          throw new Error(
            "No plan to approve. Record a plan with the plan tool first.",
          );
        }
        const current = readPlanModeState(input.session.allEvents);
        if (current?.mode === "executing" && current.plan_sha256 === hash) {
          return current;
        }
        return appendPlanMode("executing", hash);
      },
      async exit() {
        const current = readPlanModeState(input.session.allEvents);
        if (current?.mode === "off") {
          return current;
        }
        return appendPlanMode("off", null);
      },
    },
  };
}

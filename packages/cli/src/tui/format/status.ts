import type { CodepunkRuntime } from "codepunk-core";
import { permissionBehaviorSummary, permissionProfileFor } from "codepunk-core";
import { currentShellStatus } from "../chrome/status.ts";
import { permissionUsage } from "./permissions.ts";
import { trustDisplay } from "./trust.ts";

export function permissionSummary(runtime: CodepunkRuntime): string {
  const shell = currentShellStatus(runtime);
  const approval = {
    ask: "ask before actions outside safe read-only classes",
    deny: "deny actions that would otherwise ask",
    auto: "auto-approve routine and ordinary shell actions; destructive, explicit-policy, protected, sensitive, and MCP actions still ask",
    allow: "auto-approve sandbox-covered asks; MCP calls still require a human",
  }[runtime.config.approval.mode];
  const profile = permissionProfileFor(runtime.config);
  return [
    "Permissions",
    `profile: ${profile}`,
    `workspace trust: ${trustDisplay(runtime.workspaceTrust)} (${runtime.workspaceTrust.source})`,
    `trust root: ${runtime.workspaceTrust.root}`,
    `approvals: ${runtime.config.approval.mode} (${approval})`,
    ...(runtime.workspaceTrust.trusted
      ? []
      : [
          "approvals beyond this call: unavailable in an untrusted workspace; run /trust grant and restart",
        ]),
    ...(runtime.config.approval.reviewer === "off"
      ? []
      : [
          `approval reviewer: ${runtime.config.approval.reviewer} (${runtime.config.approval.reviewer_model ?? "session model"}, ${runtime.config.approval.reviewer_timeout_ms} ms)`,
        ]),
    `autonomy: ${runtime.autonomy.profile}`,
    `behavior: ${permissionBehaviorSummary(runtime.config)}`,
    `current shell: ${shell}`,
    `next session sandbox: ${runtime.config.sandbox.mode}`,
    `next session network: ${
      runtime.config.sandbox.network_allow.length === 0
        ? "deny by default"
        : runtime.config.sandbox.network_allow.join(", ")
    }`,
    ...(runtime.config.sandbox.network_deny.length === 0
      ? []
      : [
          `next session network deny: ${runtime.config.sandbox.network_deny.join(", ")}`,
        ]),
    `next session filesystem: ${runtime.config.filesystem.mode}`,
    ...(runtime.paths.additionalRoots.length === 0
      ? []
      : [`extra file roots: ${runtime.paths.additionalRoots.join(", ")}`]),
    "safe reads: date, identity, and workspace inspection run without approval",
    `config: ${runtime.paths.home}/config.toml`,
    "",
    "Profiles: read-only · standard · auto · auto-approve · full-access · custom",
    "",
    permissionUsage(),
  ].join("\n");
}

export { formatMcpReload } from "./mcp.ts";
export { formatSkillReload, formatPluginReload } from "./reload.ts";
export {
  budgetSnapshot,
  formatBudgetCost,
  formatBudgetStatus,
  formatBudgetSummary,
  formatBudgetUsage,
  type BudgetSnapshot,
} from "./budget.ts";
export { formatStatusSummary, sessionSummary } from "./status-summary.ts";
export { trustDisplay } from "./trust.ts";

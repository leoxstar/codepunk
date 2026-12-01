import {
  collectCapabilities,
  formatMcpServers,
  resolveWorkspaceTrust,
} from "codepunk-core";
import type { CliOptions } from "../args/options.ts";
import { resolveDaemonProject } from "../run/project.ts";
import { workspaceTrustOverride } from "../run/trust-prompt.ts";

export async function commandMcp(options: CliOptions): Promise<number> {
  const paths = await resolveDaemonProject();
  const workspaceTrust = await resolveWorkspaceTrust({
    cwd: paths.cwd,
    root: paths.deliveryRoot,
    home: paths.home,
    ...workspaceTrustOverride(options),
  });
  const projectTrusted = workspaceTrust.grants.skills;
  const action = options.positionals[1] ?? "list";
  if (action === "list") {
    const snapshot = await collectCapabilities(paths, {
      skills: [],
      pluginFiles: [],
      projectTrusted,
    });
    process.stdout.write(
      options.json
        ? `${JSON.stringify(snapshot.mcp, null, 2)}\n`
        : `${formatMcpServers(snapshot.mcp).join("\n").trimStart()}\n`,
    );
    return snapshot.mcp.error === null ? 0 : 1;
  }
  const actions = await import("./mcp-actions.ts");
  if (action === "login") {
    return actions.mcpLogin(options, paths);
  }
  if (action === "logout") {
    return actions.mcpLogout(options, paths);
  }
  if (action === "status") {
    return actions.mcpStatus(options, paths);
  }
  if (action === "add") {
    return actions.mcpAdd(options, paths);
  }
  if (action === "remove") {
    return actions.mcpRemove(options, paths);
  }
  if (action === "test") {
    return actions.mcpTest(options, paths);
  }
  throw new Error(`unknown mcp command: ${action}`);
}

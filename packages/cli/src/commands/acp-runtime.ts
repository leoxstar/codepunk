import {
  createRuntime,
  findDeliveryRoot,
  listModelCatalog,
  loadConfig,
  projectPaths,
  resolveCodepunkHome,
  type AcpApprovalChannel,
  type CodepunkRuntime,
} from "codepunk-core";
import type { AcpSessionModelState } from "codepunk-protocol";

export async function loadAcpModelState(
  requestedCwd?: string,
): Promise<AcpSessionModelState | null> {
  try {
    const targetCwd =
      requestedCwd !== undefined && requestedCwd.trim().length > 0
        ? requestedCwd
        : process.cwd();
    const project = await findDeliveryRoot(targetCwd);
    const home = resolveCodepunkHome(process.env);
    const paths = projectPaths(project, home);
    const { config } = await loadConfig(paths, process.env);
    const catalog = await listModelCatalog(paths, config);
    const availableModels = catalog.entries
      .filter((entry) => entry.authenticated)
      .map((entry) => ({
        modelId: `${entry.provider}/${entry.id}`,
        name: entry.name,
        description: `${entry.provider} · ${entry.contextWindow >= 1000 ? `${Math.round(entry.contextWindow / 1000)}K` : entry.contextWindow} ctx`,
      }));
    if (availableModels.length === 0) {
      return null;
    }
    const selectedValid =
      catalog.selected !== null &&
      availableModels.some((model) => model.modelId === catalog.selected);
    return {
      availableModels,
      currentModelId: selectedValid
        ? catalog.selected
        : availableModels[0]!.modelId,
    };
  } catch {
    return null;
  }
}

export async function createAcpRuntime(
  approvalChannel: AcpApprovalChannel,
  input?: { sessionId?: string; newSessionId?: string; cwd?: string },
): Promise<CodepunkRuntime> {
  const runtime = await createRuntime({
    cwd: input?.cwd ?? process.cwd(),
    environment: process.env,
    headless: false,
    approvalChannel,
    newSession: input?.sessionId === undefined,
    ...(input?.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input?.newSessionId === undefined
      ? {}
      : { newSessionId: input.newSessionId }),
    bindMode: "print",
    allowMissingModel: true,
    allowUnsandboxedShell: false,
  });
  for (const warning of runtime.loadedConfig.warnings) {
    process.stderr.write(`codepunk: warning: ${warning}\n`);
  }
  return runtime;
}

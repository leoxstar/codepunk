import {
  AcpApprovalChannel,
  AcpServer,
  RuntimeControlBackend,
  createRuntime,
  findDeliveryRoot,
  listModelCatalog,
  loadConfig,
  pathsHome,
  projectPaths,
} from "codepunk-core";
import { readCliVersion } from "../build-info.ts";

export async function commandAcp(): Promise<number> {
  const agentVersion = await readCliVersion();
  const loadModelState = async (requestedCwd?: string) => {
    try {
      const targetCwd =
        requestedCwd !== undefined && requestedCwd.trim().length > 0
          ? requestedCwd
          : process.cwd();
      const project = await findDeliveryRoot(targetCwd);
      const home = pathsHome(process.env);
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
  };
  let server: AcpServer | null = null;
  const approvalChannel = new AcpApprovalChannel((params, options) =>
    server === null
      ? Promise.resolve(null)
      : server.requestPermission(params, options),
  );
  const backend = new RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: async (input) => {
      const runtime = await createRuntime({
        cwd: input?.cwd ?? process.cwd(),
        environment: process.env,
        headless: false,
        approvalChannel,
        newSession: input?.sessionId === undefined,
        ...(input?.sessionId === undefined
          ? {}
          : { sessionId: input.sessionId }),
        bindMode: "print",
        allowMissingModel: true,
        allowUnsandboxedShell: false,
      });
      for (const warning of runtime.loadedConfig.warnings) {
        process.stderr.write(`codepunk: warning: ${warning}\n`);
      }
      return runtime;
    },
  });
  server = new AcpServer({
    backend,
    input: process.stdin,
    output: process.stdout,
    agentVersion,
    loadModelState,
  });
  await server.run();
  return 0;
}

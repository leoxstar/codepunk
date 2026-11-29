import { AcpServer, RuntimeControlBackend, createRuntime } from "codepunk-core";
import {
  findDeliveryRoot,
  listModelCatalog,
  loadConfig,
  pathsHome,
  projectPaths,
} from "codepunk-core";
import { readCliVersion } from "../build-info.ts";

export async function commandAcp(): Promise<number> {
  const agentVersion = await readCliVersion();
  const loadModelState = async () => {
    try {
      const project = await findDeliveryRoot(process.cwd());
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
      return {
        availableModels,
        currentModelId: catalog.selected,
      };
    } catch {
      return null;
    }
  };
  const backend = new RuntimeControlBackend({
    cwd: process.cwd(),
    createRuntime: (input) =>
      createRuntime({
        cwd: input?.cwd ?? process.cwd(),
        environment: process.env,
        headless: true,
        newSession: input?.sessionId === undefined,
        ...(input?.sessionId === undefined
          ? {}
          : { sessionId: input.sessionId }),
        bindMode: "print",
        allowMissingModel: true,
        allowUnsandboxedShell: false,
      }),
  });
  const server = new AcpServer({
    backend,
    input: process.stdin,
    output: process.stdout,
    agentVersion,
    loadModelState,
  });
  await server.run();
  return 0;
}

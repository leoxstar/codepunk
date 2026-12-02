import { promises as fs } from "node:fs";
import path from "node:path";
import {
  AcpApprovalChannel,
  AcpServer,
  RuntimeControlBackend,
  createUlid,
  findDeliveryRoot,
  loadConfig,
  projectPaths,
  resolveCodepunkHome,
  type CodepunkConfig,
} from "codepunk-core";
import type { AcpSessionModelState } from "codepunk-protocol";
import { readCliVersion } from "../build-info.ts";
import type * as AcpRuntimeModule from "./acp-runtime.ts";

declare const __CODEPUNK_VERSION__: string | undefined;

const BUILTIN_CREDENTIAL_ENV_RE =
  /(?:_API_KEY$|_TOKEN$|_TOKEN_FILE$|_CREDENTIALS$|^AWS_PROFILE$|^AWS_ACCESS_KEY_ID$|^AWS_CONTAINER_CREDENTIALS_|^GOOGLE_CLOUD_PROJECT$|^GCLOUD_PROJECT$)/u;

interface FastModelsProviderEntry {
  apiKey?: unknown;
  models?: Array<{
    id?: unknown;
    name?: unknown;
    contextWindow?: unknown;
  }>;
}

function hasEnvProviderCredentials(env: NodeJS.ProcessEnv): boolean {
  for (const [key, value] of Object.entries(env)) {
    if (
      value !== undefined &&
      value.trim().length > 0 &&
      BUILTIN_CREDENTIAL_ENV_RE.test(key)
    ) {
      return true;
    }
  }
  return false;
}

async function readJsonOrNull(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function tryFastAcpModelState(
  home: string,
  config: CodepunkConfig,
): Promise<AcpSessionModelState | null | "fallback"> {
  if (hasEnvProviderCredentials(process.env)) {
    return "fallback";
  }
  const [authDoc, modelsDoc] = await Promise.all([
    readJsonOrNull(path.join(home, "auth.json")),
    readJsonOrNull(path.join(home, "models.json")),
  ]);
  if (
    authDoc !== null &&
    typeof authDoc === "object" &&
    !Array.isArray(authDoc) &&
    Object.keys(authDoc as Record<string, unknown>).length > 0
  ) {
    return "fallback";
  }
  if (
    modelsDoc === null ||
    typeof modelsDoc !== "object" ||
    Array.isArray(modelsDoc)
  ) {
    return null;
  }
  const providers = (modelsDoc as { providers?: unknown }).providers;
  if (
    providers === undefined ||
    providers === null ||
    typeof providers !== "object" ||
    Array.isArray(providers)
  ) {
    return null;
  }
  const availableModels: AcpSessionModelState["availableModels"] = [];
  for (const [providerId, rawProvider] of Object.entries(
    providers as Record<string, FastModelsProviderEntry>,
  )) {
    if (
      rawProvider === null ||
      typeof rawProvider !== "object" ||
      typeof rawProvider.apiKey !== "string" ||
      rawProvider.apiKey.trim().length === 0 ||
      rawProvider.apiKey.startsWith("!")
    ) {
      return "fallback";
    }
    if (!Array.isArray(rawProvider.models)) {
      continue;
    }
    for (const entry of rawProvider.models) {
      if (typeof entry?.id !== "string" || entry.id.trim().length === 0) {
        continue;
      }
      const contextWindow =
        typeof entry.contextWindow === "number" &&
        Number.isFinite(entry.contextWindow)
          ? entry.contextWindow
          : 128_000;
      const name =
        typeof entry.name === "string" && entry.name.trim().length > 0
          ? entry.name
          : entry.id;
      availableModels.push({
        modelId: `${providerId}/${entry.id}`,
        name,
        description: `${providerId} · ${contextWindow >= 1000 ? `${Math.round(contextWindow / 1000)}K` : contextWindow} ctx`,
      });
    }
  }
  if (availableModels.length === 0) {
    return null;
  }
  availableModels.sort((left, right) =>
    left.modelId.localeCompare(right.modelId),
  );
  const selected =
    config.model.provider === null || config.model.id === null
      ? null
      : `${config.model.provider}/${config.model.id}`;
  const selectedValid =
    selected !== null &&
    availableModels.some((model) => model.modelId === selected);
  return {
    availableModels,
    currentModelId: selectedValid ? selected : availableModels[0]!.modelId,
  };
}

export async function commandAcp(): Promise<number> {
  const agentVersion =
    typeof __CODEPUNK_VERSION__ === "string"
      ? __CODEPUNK_VERSION__
      : await readCliVersion();
  let runtimeModulePromise: Promise<typeof AcpRuntimeModule> | null = null;
  const loadRuntimeModule = () => {
    runtimeModulePromise ??= import("./acp-runtime.ts");
    return runtimeModulePromise;
  };
  const resolvedContextCache = new Map<
    string,
    Promise<{ home: string; config: CodepunkConfig }>
  >();
  const resolveLightContext = (requestedCwd?: string) => {
    const targetCwd =
      requestedCwd !== undefined && requestedCwd.trim().length > 0
        ? requestedCwd
        : process.cwd();
    const cached = resolvedContextCache.get(targetCwd);
    if (cached !== undefined) {
      return cached;
    }
    const pending = (async () => {
      const project = await findDeliveryRoot(targetCwd);
      const home = resolveCodepunkHome(process.env);
      const paths = projectPaths(project, home);
      const { config } = await loadConfig(paths, process.env);
      return { home, config };
    })();
    resolvedContextCache.set(targetCwd, pending);
    void pending.catch(() => {
      resolvedContextCache.delete(targetCwd);
    });
    return pending;
  };

  let server: AcpServer | null = null;
  const approvalChannel = new AcpApprovalChannel((params, options) =>
    server === null
      ? Promise.resolve(null)
      : server.requestPermission(params, options),
  );
  const backend = new RuntimeControlBackend({
    cwd: process.cwd(),
    prepareSession: async (input) => {
      const targetCwd =
        input?.cwd !== undefined && input.cwd.trim().length > 0
          ? input.cwd
          : process.cwd();
      const { config } = await resolveLightContext(targetCwd);
      const sessionId = createUlid();
      const runId = createUlid();
      return {
        sessionId,
        runId,
        autonomyProfile: config.autonomy.profile,
        startRuntime: async (signal) => {
          if (signal.aborted) {
            return null;
          }
          const { createAcpRuntime } = await loadRuntimeModule();
          if (signal.aborted) {
            return null;
          }
          const runtime = await createAcpRuntime(approvalChannel, {
            cwd: targetCwd,
            newSessionId: sessionId,
          });
          if (signal.aborted) {
            await runtime.dispose().catch(() => undefined);
            return null;
          }
          return runtime;
        },
      };
    },
    createRuntime: async (input) => {
      const { createAcpRuntime } = await loadRuntimeModule();
      return createAcpRuntime(approvalChannel, input);
    },
  });
  server = new AcpServer({
    backend,
    input: process.stdin,
    output: process.stdout,
    agentVersion,
    loadModelState: async (requestedCwd) => {
      try {
        const { home, config } = await resolveLightContext(requestedCwd);
        const fast = await tryFastAcpModelState(home, config);
        if (fast !== "fallback") {
          return fast;
        }
      } catch {
        // Fall back to the full model catalog loader.
      }
      const { loadAcpModelState } = await loadRuntimeModule();
      return loadAcpModelState(requestedCwd);
    },
  });
  await server.run();
  return 0;
}

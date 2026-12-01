import {
  isThinkingLevel,
  openModelRuntime,
  resolveModelSelection,
  setConfiguredModel,
} from "codepunk-core";
import type { CliOptions } from "../args/options.ts";
import type { resolveProject } from "../run/project.ts";

type ProjectContext = Awaited<ReturnType<typeof resolveProject>>;

export async function modelsSet(
  options: CliOptions,
  { paths, config }: ProjectContext,
): Promise<number> {
  const reference = options.positionals[2] ?? options.model;
  if (reference === undefined) {
    throw new Error("models set requires <provider/id>");
  }
  const runtime = await openModelRuntime(paths);
  const resolution = resolveModelSelection(runtime, reference);
  if (resolution.status !== "resolved" || !resolution.exact) {
    throw new Error(
      resolution.status === "resolved"
        ? `models set requires an exact <provider/id>; run codepunk models list`
        : resolution.error,
    );
  }
  const provider = resolution.model.provider;
  const id = resolution.model.id;
  let thinking;
  if (options.thinking !== undefined) {
    if (!isThinkingLevel(options.thinking)) {
      throw new Error(
        "--thinking must be off, minimal, low, medium, high, xhigh, or max",
      );
    }
    thinking = options.thinking;
  }
  await setConfiguredModel(paths, config, provider, id, thinking);
  process.stdout.write(
    `model set to ${provider}/${id}\nconfig: ${paths.home}/config.toml\n`,
  );
  return 0;
}

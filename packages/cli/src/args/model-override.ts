import {
  openModelRuntime,
  resolveModelSelection,
  type projectPaths,
} from "codepunk-core";

export async function resolveExactModelOverride(
  paths: ReturnType<typeof projectPaths>,
  model: string,
): Promise<{
  provider: string;
  model: string;
  thinking?: string;
}> {
  const runtime = await openModelRuntime(paths);
  const resolution = resolveModelSelection(runtime, model);
  if (resolution.status !== "resolved" || !resolution.exact) {
    throw new Error(
      resolution.status === "resolved"
        ? `--model ${model} is not an exact catalog entry`
        : resolution.error,
    );
  }
  return {
    provider: resolution.model.provider,
    model: resolution.model.id,
    ...(resolution.thinkingLevel !== undefined
      ? { thinking: resolution.thinkingLevel }
      : {}),
  };
}

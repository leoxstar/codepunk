import {
  type ModelRuntime,
  resolveCliModel,
} from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "codepunk-protocol";
import type { ThinkingLevel } from "../../foundation/config/index.ts";
import { isFallbackModel } from "./fallback-id.ts";

export type ConfiguredModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export type ModelSelectionResolution =
  | {
      status: "resolved";
      model: ConfiguredModel;
      thinkingLevel?: ThinkingLevel;
      warning?: string;
      exact: boolean;
    }
  | {
      status: "ambiguous";
      error: string;
    }
  | {
      status: "not_found";
      error: string;
    };

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

function thinkingSuffix(
  reference: string,
): { base: string; thinkingLevel: ThinkingLevel } | null {
  const separator = reference.lastIndexOf(":");
  if (separator <= 0) {
    return null;
  }
  const suffix = reference.slice(separator + 1);
  if (!isThinkingLevel(suffix)) {
    return null;
  }
  return {
    base: reference.slice(0, separator),
    thinkingLevel: suffix,
  };
}

/**
 * Resolve an exact model reference with Pi's resolver.
 *
 * Pi also owns fuzzy matching and synthesized custom model IDs. This wrapper
 * accepts only a real catalog entry named by provider/model or a unique bare
 * model ID, so a typo cannot silently become a new model.
 */
export function resolveModelSelection(
  runtime: ModelRuntime,
  reference: string,
): ModelSelectionResolution {
  const requested = reference.trim();
  if (requested.length === 0) {
    return {
      status: "not_found",
      error: "model reference is empty",
    };
  }
  const parsedSuffix = thinkingSuffix(requested);
  const base = parsedSuffix?.base ?? requested;
  const allModels = runtime.getModels();
  const virtual = allModels.find(
    (candidate) =>
      isFallbackModel(candidate) &&
      (`${candidate.provider}/${candidate.id}` === base ||
        (!base.includes("/") && candidate.id === base)),
  );
  if (virtual !== undefined) {
    return {
      status: "not_found",
      error:
        "codepunk/auto is a runtime fallback route, not a selectable default; choose a provider/model",
    };
  }
  const fullMatches = allModels.filter(
    (candidate) => `${candidate.provider}/${candidate.id}` === base,
  );
  const exactMatches =
    fullMatches.length > 0
      ? fullMatches
      : base.includes("/")
        ? []
        : allModels.filter((candidate) => candidate.id === base);
  if (exactMatches.length > 1) {
    return {
      status: "ambiguous",
      error: `model "${base}" is ambiguous across providers: ${exactMatches
        .map((candidate) => `${candidate.provider}/${candidate.id}`)
        .sort()
        .join(", ")}. Use provider/model.`,
    };
  }
  const resolved = resolveCliModel({
    cliModel: requested,
    modelRuntime: runtime,
  });
  if (resolved.error !== undefined) {
    const exact = exactMatches[0];
    if (exact !== undefined) {
      return {
        status: "resolved",
        model: exact,
        exact: true,
        ...(parsedSuffix === null
          ? {}
          : { thinkingLevel: parsedSuffix.thinkingLevel }),
      };
    }
    return {
      status: "not_found",
      error: `model ${requested} is not an exact catalog entry; run /model to search`,
    };
  }
  const model = resolved.model;
  if (model === undefined) {
    return {
      status: "not_found",
      error: `model ${requested} is not available; run codepunk models list`,
    };
  }
  const key = `${model.provider}/${model.id}`;
  const exactFull = key === base;
  const exactBare = !base.includes("/") && model.id === base;
  if (!exactFull && !exactBare) {
    const exact = exactMatches[0];
    if (exact !== undefined) {
      return {
        status: "resolved",
        model: exact,
        exact: true,
        ...(parsedSuffix === null
          ? {}
          : { thinkingLevel: parsedSuffix.thinkingLevel }),
      };
    }
    return {
      status: "not_found",
      error: `model ${requested} is not an exact catalog entry; run /model to search`,
    };
  }
  const thinkingLevel =
    parsedSuffix?.thinkingLevel ??
    (resolved.thinkingLevel as ThinkingLevel | undefined);
  const exact = exactMatches.some(
    (candidate) =>
      candidate.provider === model.provider && candidate.id === model.id,
  );
  return {
    status: "resolved",
    model,
    exact,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(resolved.warning === undefined ? {} : { warning: resolved.warning }),
  };
}

export const FALLBACK_PROVIDER = "codepunk";
export const FALLBACK_MODEL_ID = "auto";

export function isFallbackModel(model: {
  provider: string;
  id: string;
}): boolean {
  return model.provider === FALLBACK_PROVIDER && model.id === FALLBACK_MODEL_ID;
}

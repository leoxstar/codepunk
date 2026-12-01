export const MODEL_REFERENCE = /^[A-Za-z0-9._@-]+\/[^\s\u0000-\u001f\u007f]+$/u;
export const MODEL_REFERENCE_MAX = 300;

export function isModelReference(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MODEL_REFERENCE_MAX &&
    value === value.trim() &&
    MODEL_REFERENCE.test(value)
  );
}

export function normalizeModelReference(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MODEL_REFERENCE_MAX) {
    return null;
  }
  const trimmed = value.trim();
  return MODEL_REFERENCE.test(trimmed) ? trimmed : null;
}

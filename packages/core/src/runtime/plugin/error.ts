export class PluginError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, code = "plugin.error", details?: unknown) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

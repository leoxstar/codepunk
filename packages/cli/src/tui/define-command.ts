import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export interface TuiCommand {
  name: string;
  description: string;
  handler: (args: string, context: ExtensionCommandContext) => Promise<void>;
}

export function defineCommand(command: TuiCommand): TuiCommand {
  return command;
}

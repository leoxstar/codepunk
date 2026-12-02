import { commandAcp } from "./commands/acp.ts";
import { installCrashGuards } from "./crash-guard.ts";

export async function runAcpEntry(): Promise<void> {
  installCrashGuards();
  try {
    process.exitCode = await commandAcp();
  } catch (error: unknown) {
    process.stderr.write(
      `codepunk: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (process.stdin.isTTY !== true) {
      process.stdin.pause();
      (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
    }
    process.exitCode = 1;
  }
}

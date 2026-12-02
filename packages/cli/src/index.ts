#!/usr/bin/env node
import { enableCompileCache } from "node:module";

// Cache compiled bytecode across runs; session startup loads hundreds of
// dependency modules, and recompiling them on every launch dominates it.
try {
  enableCompileCache();
} catch {
  // Best effort only; startup must not fail because the cache is unusable.
}

const argv = process.argv.slice(2);
const run =
  argv.length === 1 && argv[0] === "acp"
    ? import("./acp-entry.ts").then((module) => module.runAcpEntry())
    : import("./cli-main.ts").then((module) => module.runCli(argv));

void run.catch((error: unknown) => {
  process.stderr.write(
    `codepunk: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  if (process.stdin.isTTY !== true) {
    process.stdin.pause();
    (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
  }
  process.exitCode = 1;
});

import { readSync } from "node:fs";

const DEPTH_TOKEN_RE = /^[0-9a-f]{32}$/u;

export class WorkerSandboxError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WorkerSandboxError";
    this.code = code;
  }
}

export function assertDepthTokenFormat(token: string): void {
  if (!DEPTH_TOKEN_RE.test(token)) {
    throw new WorkerSandboxError(
      "worker.depth_token",
      "worker depth token must be 128 bits of lowercase hex",
    );
  }
}

export function readHostLaunchToken(fd = 3): string {
  const chunks: Buffer[] = [];
  const buffer = Buffer.allocUnsafe(64);
  let total = 0;
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) {
        break;
      }
      total += count;
      if (total > 128) {
        throw new WorkerSandboxError(
          "worker.depth_token_mismatch",
          "host launch depth token is too long",
        );
      }
      chunks.push(Buffer.from(buffer.subarray(0, count)));
    }
  } catch (error) {
    if (error instanceof WorkerSandboxError) {
      throw error;
    }
    throw new WorkerSandboxError(
      "worker.depth_token_missing",
      `host launch depth token is missing from fd ${fd}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const token = Buffer.concat(chunks).toString("utf8").trim();
  if (token.length === 0) {
    throw new WorkerSandboxError(
      "worker.depth_token_missing",
      `host launch depth token is missing from fd ${fd}`,
    );
  }
  assertDepthTokenFormat(token);
  return token;
}

/**
 * Verify that this process was started by `spawnGuardedHost` through the
 * private `--guarded-host-launch` entry. This is a launch handshake, not a
 * recursion limit: a depth-1 child is the normal case. Recursion is bounded by
 * `Subagent`'s one-level rule, not by this token.
 */
export function verifyGuardedHostLaunch(tokenFd = 3, expectedFd = 4): void {
  const token = readHostLaunchToken(tokenFd);
  const expected = readHostLaunchToken(expectedFd);
  if (token !== expected) {
    throw new WorkerSandboxError(
      "worker.depth_token_mismatch",
      "host launch depth token does not match the expected token",
    );
  }
}

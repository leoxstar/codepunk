import { constants as fsConstants, promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeAbsolute } from "../../platform/path.ts";

export interface SearchBinary {
  name: "rg" | "fd";
  path: string;
  sha256: string;
}

function environmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  const direct = environment[name];
  if (direct !== undefined || process.platform !== "win32") {
    return direct;
  }
  const folded = name.toUpperCase();
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === folded) {
      return value;
    }
  }
  return undefined;
}

async function executable(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate, fsConstants.X_OK);
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function hashFile(candidate: string): Promise<string | null> {
  try {
    const bytes = await fs.readFile(candidate);
    return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  } catch {
    return null;
  }
}

export async function resolveSearchBinary(
  name: "rg" | "fd",
  environment: NodeJS.ProcessEnv = process.env,
): Promise<SearchBinary | null> {
  const pathValue = environmentValue(environment, "PATH") ?? "";
  const extensions =
    process.platform === "win32"
      ? (environmentValue(environment, "PATHEXT") ?? ".EXE;.CMD;.BAT")
          .split(";")
          .filter(Boolean)
      : [""];
  for (const directory of pathValue.split(path.delimiter)) {
    // A relative PATH entry would resolve against the agent cwd, letting a
    // repository provide the binary that searches it. Only absolute
    // directories are trusted.
    if (directory.length === 0 || !path.isAbsolute(directory)) {
      continue;
    }
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`);
      if (await executable(candidate)) {
        const resolved = normalizeAbsolute(candidate);
        const sha256 = await hashFile(resolved);
        if (sha256 === null) {
          continue;
        }
        return { name, path: resolved, sha256 };
      }
    }
  }
  return null;
}

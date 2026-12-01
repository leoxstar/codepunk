import path from "node:path";

const SHELL_LAUNCHERS = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "pdksh",
  "zsh",
  "fish",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "env",
  "busybox",
  "xargs",
  "python",
  "perl",
  "ruby",
  "php",
  "node",
  "nodejs",
  "deno",
  "bun",
  "osascript",
]);

/**
 * Whether the argv starts a process that can interpret another command or
 * program supplied at runtime. This is shared by policy classification,
 * scoped-rule validation, and headless exec verification so those boundaries
 * cannot drift apart.
 */
export function isShellLauncher(argv: readonly string[]): boolean {
  const base = path
    .basename(argv[0] ?? "")
    .replace(/\.exe$/iu, "")
    .toLowerCase();
  return (
    SHELL_LAUNCHERS.has(base) ||
    /^(?:python|perl|ruby|node|php)(?:\d+(?:\.\d+)*)?$/u.test(base)
  );
}

const STRIPPED_CHILD_ENV_KEYS = new Set(["osc7577_token"]);

/**
 * Strip terminal-host session control tokens (such as OSC 7577 program-resume
 * tokens) before spawning child processes so untrusted commands, plugins, and
 * workers cannot emit forged terminal resume sequences.
 */
export function sanitizeChildProcessEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  let needsCopy = false;
  for (const key of Object.keys(env)) {
    if (STRIPPED_CHILD_ENV_KEYS.has(key.toLowerCase())) {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) {
    return env;
  }
  const sanitized: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!STRIPPED_CHILD_ENV_KEYS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

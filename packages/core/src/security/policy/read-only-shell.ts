import type { PolicyRequest } from "./match.ts";
import { decisionForPath, type PathDecision } from "./path-rules.ts";
import { shellScan, type ShellScan } from "../../shared/shell-scan.ts";

const READ_ONLY_SHELL_WORDS = new Set([
  "printf",
  "echo",
  "pwd",
  "ls",
  "cat",
  "grep",
  "head",
  "tail",
  "wc",
  "rg",
  "fd",
  "find",
  "sort",
  "uniq",
  "cut",
  "tr",
  "nl",
  "basename",
  "dirname",
  "date",
  "uname",
  "whoami",
  "hostname",
  "id",
  "sw_vers",
  "stat",
  "file",
  "tree",
  "du",
  "df",
  "which",
  "git",
  "true",
  "false",
]);

const GIT_GLOBAL_REJECTIONS = [
  "-C",
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  "--receive-pack",
];

const GIT_FLAG_REJECTIONS = [
  "--ext-diff",
  "--textconv",
  "--open-files-in-pager",
  "--output",
  "--paginate",
];

function hasBundledShortFlag(
  args: readonly string[],
  letters: readonly string[],
): boolean {
  for (const word of args) {
    if (word === "--") {
      return false;
    }
    if (!/^-[^-]/u.test(word)) {
      continue;
    }
    if ([...word.slice(1)].some((letter) => letters.includes(letter))) {
      return true;
    }
  }
  return false;
}

function extractShortOptionValue(
  word: string,
  letter: string,
): { matched: boolean; attached: string | null } {
  if (!/^-[^-]/u.test(word)) {
    return { matched: false, attached: null };
  }
  const index = word.indexOf(letter, 1);
  if (index < 0) {
    return { matched: false, attached: null };
  }
  const attached = word.slice(index + 1);
  return { matched: true, attached: attached.length > 0 ? attached : null };
}

function gitFlagIsRejected(word: string): boolean {
  return [...GIT_GLOBAL_REJECTIONS, ...GIT_FLAG_REJECTIONS].some(
    (flag) => word === flag || word.startsWith(`${flag}=`),
  );
}

function isReadOnlyGitCommand(words: readonly string[]): boolean {
  const subcommand = words[1];
  if (subcommand === undefined || subcommand.startsWith("-")) {
    return false;
  }
  if (words.some(gitFlagIsRejected)) {
    return false;
  }
  const args = words.slice(2);
  const onlyFlags = (allowed: (word: string) => boolean): boolean =>
    args.every((word, index) =>
      word === "--" && index === args.length - 1
        ? true
        : word.startsWith("-") && word !== "--" && allowed(word),
    );
  if (subcommand === "status") {
    return onlyFlags(
      (word) =>
        [
          "-s",
          "-sb",
          "-bs",
          "--short",
          "-b",
          "--branch",
          "--long",
          "--show-stash",
          "--ahead-behind",
          "--no-ahead-behind",
          "--no-renames",
          "--renames",
          "--ignored",
          "-uno",
          "-unormal",
          "-uall",
        ].includes(word) ||
        /^--(?:porcelain|untracked-files)(?:=|$)/u.test(word),
    );
  }
  if (subcommand === "diff") {
    const hasDisplayMode = args.some((word) =>
      [
        "--stat",
        "--shortstat",
        "--numstat",
        "--name-only",
        "--name-status",
        "--dirstat",
        "--summary",
      ].some((flag) => word === flag || word.startsWith(`${flag}=`)),
    );
    return (
      hasDisplayMode &&
      onlyFlags(
        (word) =>
          word.startsWith("--stat") ||
          word.startsWith("--dirstat") ||
          [
            "--shortstat",
            "--numstat",
            "--name-only",
            "--name-status",
            "--summary",
            "--cached",
            "--staged",
            "--no-color",
            "--no-renames",
            "--find-renames",
            "--find-copies",
          ].includes(word),
      )
    );
  }
  if (subcommand === "log") {
    const hasDisplayMode = args.some(
      (word) =>
        word === "--oneline" ||
        word === "--stat" ||
        word === "--name-only" ||
        word === "--name-status" ||
        word === "--no-patch",
    );
    return (
      hasDisplayMode &&
      onlyFlags(
        (word) =>
          [
            "--oneline",
            "--stat",
            "--name-only",
            "--name-status",
            "--no-patch",
            "--decorate",
            "--graph",
            "--all",
            "--branches",
            "--tags",
            "--no-color",
            "--no-merges",
            "--first-parent",
          ].includes(word) ||
          /^--(?:max-count|format|pretty)(?:=|$)/u.test(word) ||
          /^-\d+$/u.test(word),
      )
    );
  }
  if (subcommand === "branch") {
    return onlyFlags((word) =>
      [
        "--show-current",
        "--list",
        "-a",
        "-r",
        "-v",
        "-vv",
        "--no-color",
      ].includes(word),
    );
  }
  if (subcommand === "rev-parse") {
    return true;
  }
  if (subcommand === "ls-files") {
    return onlyFlags((word) =>
      [
        "--cached",
        "--deleted",
        "--modified",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--stage",
        "-s",
      ].includes(word),
    );
  }
  if (subcommand === "grep") {
    return (
      !hasBundledShortFlag(args, ["O", "f"]) &&
      !args.some((word) => word === "--file" || word.startsWith("--file=")) &&
      args.filter((word) => !word.startsWith("-")).length === 1 &&
      !args.includes("--")
    );
  }
  return false;
}

export function isReadOnlyShellCommand(scan: ShellScan): boolean {
  const firstWord = scan.firstWord;
  if (firstWord === null || !READ_ONLY_SHELL_WORDS.has(firstWord)) {
    return false;
  }
  if (scan.environment.length > 0) {
    // Timezone and locale are generic read-only context for `date`, not a
    // weekday lookup. Only `date` may consume these prefixes; every other
    // command, and every loader-style variable such as LD_PRELOAD or PATH,
    // still falls through to approval.
    const safeDateEnvironment = new Set(["TZ", "LC_TIME", "LC_ALL", "LANG"]);
    if (
      firstWord !== "date" ||
      !scan.environment.every((assignment) =>
        safeDateEnvironment.has(
          assignment.slice(0, assignment.indexOf("=")).toUpperCase(),
        ),
      )
    ) {
      return false;
    }
  }
  const args = scan.commandWords.slice(1);
  if (firstWord === "date") {
    return isReadOnlyDateCommand(args);
  }
  if (firstWord === "hostname") {
    return args.every((word) =>
      ["-s", "-f", "-d", "-i", "-I", "-a", "-A"].includes(word),
    );
  }
  if (firstWord === "tail") {
    return (
      !hasBundledShortFlag(args, ["f", "F"]) &&
      !args.some((word) => word.startsWith("--follow"))
    );
  }
  if (firstWord === "tree") {
    return (
      !hasBundledShortFlag(args, ["o"]) &&
      !args.some(
        (word) => word.startsWith("--output") || word.startsWith("--fromfile"),
      )
    );
  }
  if (firstWord === "file") {
    return (
      !hasBundledShortFlag(args, ["f", "C", "m"]) &&
      !args.some(
        (word) =>
          word.startsWith("--files-from") ||
          word.startsWith("--compile") ||
          word.startsWith("--magic-file"),
      )
    );
  }
  if (firstWord === "du") {
    return (
      !hasBundledShortFlag(args, ["X"]) &&
      !args.some(
        (word) =>
          word.startsWith("--files0-from") || word.startsWith("--exclude-from"),
      )
    );
  }
  if (firstWord === "sort") {
    return (
      !hasBundledShortFlag(args, ["o", "T"]) &&
      !args.some(
        (word) =>
          word.startsWith("--output") ||
          word.startsWith("--files0-from") ||
          word.startsWith("--compress-program") ||
          word.startsWith("--temporary-directory"),
      )
    );
  }
  if (firstWord === "uniq") {
    // `uniq input output` writes to the second positional operand; allow at most
    // one non-flag operand (input file or stdin).
    const positionals = args.filter((word) => !word.startsWith("-"));
    return positionals.length <= 1;
  }
  if (firstWord === "fd") {
    return (
      !hasBundledShortFlag(args, ["x", "X"]) &&
      !args.some(
        (word) =>
          word === "--exec" ||
          word.startsWith("--exec=") ||
          word === "--exec-batch" ||
          word.startsWith("--exec-batch="),
      )
    );
  }
  if (firstWord === "find") {
    return !args.some((word) =>
      /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/u.test(word),
    );
  }
  if (firstWord === "rg") {
    return !args.some((word) => /^--pre(?:=|$)/u.test(word));
  }
  if (firstWord === "git") {
    return isReadOnlyGitCommand(scan.commandWords);
  }
  return true;
}

function isReadOnlyDateCommand(arguments_: readonly string[]): boolean {
  let index = 0;
  let endOfOptions = false;
  let noSync = false;

  const consumeValue = (attached: string | undefined): boolean => {
    if (attached !== undefined) {
      return true;
    }
    index += 1;
    return index < arguments_.length;
  };

  while (index < arguments_.length) {
    const word = arguments_[index]!;
    if (word.startsWith("+")) {
      index += 1;
      continue;
    }
    if (endOfOptions || !word.startsWith("-") || word === "-") {
      if (!noSync) {
        return false;
      }
      index += 1;
      continue;
    }
    if (word === "--") {
      endOfOptions = true;
      index += 1;
      continue;
    }
    if (word.startsWith("--")) {
      const [name, attached] = word.split("=", 2) as [
        string,
        string | undefined,
      ];
      if (name === "--date") {
        if (!consumeValue(attached)) {
          return false;
        }
      } else if (name === "--file") {
        if (!noSync || !consumeValue(attached)) {
          return false;
        }
      } else if (
        [
          "--debug",
          "--iso-8601",
          "--rfc-2822",
          "--rfc-email",
          "--universal",
          "--utc",
        ].includes(name)
      ) {
        // Known read-only date formatting flags take no value.
      } else {
        return false;
      }
      index += 1;
      continue;
    }

    for (let offset = 1; offset < word.length; offset += 1) {
      const option = word[offset]!;
      const attached = word.slice(offset + 1);
      if (option === "u" || option === "R") {
        continue;
      }
      if (option === "j") {
        noSync = true;
        continue;
      }
      if (option === "I") {
        break;
      }
      if (option === "d") {
        if (!consumeValue(attached.length > 0 ? attached : undefined)) {
          return false;
        }
        break;
      }
      if (option === "f") {
        if (
          !noSync ||
          !consumeValue(attached.length > 0 ? attached : undefined)
        ) {
          return false;
        }
        break;
      }
      if (option === "v") {
        // BSD date's relative adjustment is a display operation. GNU date
        // rejects -v, so accepting it does not create a mutation path.
        break;
      }
      return false;
    }
    index += 1;
  }
  return true;
}

function addPatternSearchReadTargets(
  args: readonly string[],
  read: (word: string) => void,
  options: { rgStyle: boolean },
): void {
  let patternSeen = options.rgStyle && args.includes("--files");
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "--") {
      continue;
    }
    if (
      word === "-f" ||
      word === "--file" ||
      (options.rgStyle && word === "--ignore-file")
    ) {
      if (word !== "--ignore-file") {
        patternSeen = true;
      }
      const value = args[index + 1];
      if (value !== undefined) {
        read(value);
        index += 1;
      }
      continue;
    }
    if (word.startsWith("--file=")) {
      patternSeen = true;
      read(word.slice("--file=".length));
      continue;
    }
    if (options.rgStyle && word.startsWith("--ignore-file=")) {
      read(word.slice("--ignore-file=".length));
      continue;
    }
    const bundledFile = extractShortOptionValue(word, "f");
    if (bundledFile.matched) {
      patternSeen = true;
      if (bundledFile.attached !== null) {
        read(bundledFile.attached);
      } else {
        const value = args[index + 1];
        if (value !== undefined) {
          read(value);
          index += 1;
        }
      }
      continue;
    }
    if (word === "-e" || word === "--regexp") {
      patternSeen = true;
      index += 1;
      continue;
    }
    if (
      (word.startsWith("-e") && word.length > 2) ||
      word.startsWith("--regexp=")
    ) {
      patternSeen = true;
      continue;
    }
    if (
      options.rgStyle &&
      (word === "-g" ||
        word === "--glob" ||
        word === "-t" ||
        word === "--type" ||
        word === "--type-not")
    ) {
      index += 1;
      continue;
    }
    if (
      options.rgStyle &&
      (word.startsWith("--glob=") ||
        word.startsWith("--type=") ||
        word.startsWith("--type-not="))
    ) {
      continue;
    }
    if (word.startsWith("-")) {
      continue;
    }
    if (!patternSeen) {
      patternSeen = true;
      continue;
    }
    read(word);
  }
}

export function addReadTargets(scan: ShellScan): void {
  const firstWord = scan.firstWord;
  if (firstWord === null || !isReadOnlyShellCommand(scan)) {
    return;
  }
  const args = scan.commandWords.slice(1);
  const read = (word: string): void => {
    if (word.length > 0 && !word.startsWith("-")) {
      scan.readTargets.push(word);
    }
  };
  if (firstWord === "find") {
    for (const word of args) {
      if (
        word === "!" ||
        word === "(" ||
        word === ")" ||
        word.startsWith("-")
      ) {
        break;
      }
      if (word !== "--") {
        read(word);
      }
    }
    return;
  }
  if (firstWord === "rg" || firstWord === "grep") {
    addPatternSearchReadTargets(args, read, { rgStyle: firstWord === "rg" });
    return;
  }
  if (firstWord === "cut") {
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === "--") {
        continue;
      }
      if (word === "-d" || word === "-f" || word === "-b" || word === "-c") {
        index += 1;
        continue;
      }
      if (word.startsWith("-")) {
        continue;
      }
      read(word);
    }
    return;
  }
  if (firstWord === "fd") {
    let patternSeen = false;
    for (let index = 0; index < args.length; index += 1) {
      const word = args[index]!;
      if (word === "--") {
        continue;
      }
      if (
        word === "-e" ||
        word === "--extension" ||
        word === "-t" ||
        word === "--type" ||
        word === "-E" ||
        word === "--exclude" ||
        word === "-d" ||
        word === "--max-depth"
      ) {
        index += 1;
        continue;
      }
      if (word.startsWith("-")) {
        continue;
      }
      if (!patternSeen) {
        patternSeen = true;
        continue;
      }
      read(word);
    }
    return;
  }
  if (
    firstWord === "printf" ||
    firstWord === "echo" ||
    firstWord === "pwd" ||
    firstWord === "tr" ||
    firstWord === "basename" ||
    firstWord === "dirname" ||
    firstWord === "date" ||
    firstWord === "uname" ||
    firstWord === "whoami" ||
    firstWord === "hostname" ||
    firstWord === "id" ||
    firstWord === "sw_vers" ||
    firstWord === "true" ||
    firstWord === "false"
  ) {
    return;
  }
  for (const word of args) {
    if (/^\d+$/u.test(word) || /^\+\d+$/u.test(word)) {
      continue;
    }
    read(word);
  }
}

const MUTATING_SHELL_WORDS = new Set([
  "chmod",
  "chown",
  "cp",
  "dd",
  "install",
  "ln",
  "mkdir",
  "mv",
  "rm",
  "tee",
  "touch",
  "truncate",
]);

export function addMutationTargets(scan: ShellScan): void {
  const firstWord = scan.firstWord;
  if (firstWord === null || !MUTATING_SHELL_WORDS.has(firstWord)) {
    return;
  }
  if (firstWord === "dd") {
    for (const word of scan.commandWords) {
      if (word.startsWith("of=") && word.length > 3) {
        scan.writeTargets.push(word.slice(3));
      }
    }
    return;
  }
  const words = scan.commandWords
    .slice(1)
    .filter((word) => !word.startsWith("-"));
  if (
    firstWord === "cp" ||
    firstWord === "ln" ||
    firstWord === "install" ||
    firstWord === "mv"
  ) {
    const rawArgs = scan.commandWords.slice(1);
    let targetDirectory: string | null = null;
    const positionals: string[] = [];
    let endOfOptions = false;
    for (let index = 0; index < rawArgs.length; index += 1) {
      const word = rawArgs[index]!;
      if (!endOfOptions && word === "--") {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && word.startsWith("--target-directory=")) {
        const value = word.slice("--target-directory=".length);
        if (value.length > 0) {
          targetDirectory = value;
          scan.writeTargets.push(value);
        }
        continue;
      }
      if (!endOfOptions && word === "--target-directory") {
        const value = rawArgs[index + 1];
        if (value !== undefined && value.length > 0) {
          targetDirectory = value;
          scan.writeTargets.push(value);
          index += 1;
        }
        continue;
      }
      if (!endOfOptions) {
        const shortTarget = extractShortOptionValue(word, "t");
        if (shortTarget.matched) {
          const value = shortTarget.attached ?? rawArgs[index + 1];
          if (value !== undefined && value.length > 0) {
            targetDirectory = value;
            scan.writeTargets.push(value);
            if (shortTarget.attached === null) {
              index += 1;
            }
          }
          continue;
        }
        if (word.startsWith("-")) {
          continue;
        }
      }
      if (word.length > 0) {
        positionals.push(word);
      }
    }
    if (targetDirectory === null) {
      const destination = positionals.at(-1);
      if (destination !== undefined && destination.length > 0) {
        scan.writeTargets.push(destination);
      }
    }
    if (firstWord === "mv") {
      const sources =
        targetDirectory === null ? positionals.slice(0, -1) : positionals;
      for (const word of sources) {
        if (word.length > 0) {
          scan.writeTargets.push(word);
        }
      }
    }
    return;
  }
  if (firstWord === "chmod" || firstWord === "chown") {
    for (const word of words.slice(1).filter((word) => !word.startsWith("-"))) {
      scan.writeTargets.push(word);
    }
    return;
  }
  for (const word of words) {
    if (word.length > 0) {
      scan.writeTargets.push(word);
    }
  }
}

function splitReadOnlyShellPipeline(command: string): string[] | null {
  const segments: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const push = (end: number): boolean => {
    const segment = command.slice(start, end).trim();
    if (segment.length === 0) {
      return false;
    }
    segments.push(segment);
    return true;
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "$" || character === "`") {
      return null;
    }
    if (
      character === ";" ||
      character === "<" ||
      character === ">" ||
      character === "\n" ||
      character === "\r" ||
      character === "(" ||
      character === ")"
    ) {
      return null;
    }
    if (character === "&") {
      if (command[index + 1] !== "&") {
        return null;
      }
      if (!push(index)) {
        return null;
      }
      index += 1;
      start = index + 1;
      continue;
    }
    if (character === "|") {
      if (command[index + 1] === "|") {
        return null;
      }
      if (!push(index)) {
        return null;
      }
      start = index + 1;
    }
  }
  if (quote !== null || escaped) {
    return null;
  }
  if (!push(command.length)) {
    return null;
  }
  return segments;
}

/**
 * Read-only pipelines are allowed only when every segment is independently
 * classifiable as a read. The parser deliberately accepts only `&&` and `|`;
 * redirection, command substitution, boolean `||`, and background separators
 * remain at the normal approval gate.
 */
export function readOnlyPipelineDecision(
  request: PolicyRequest,
  command: string,
): PathDecision | null {
  const segments = splitReadOnlyShellPipeline(command);
  if (segments === null) {
    return null;
  }
  let currentCwd = request.cwd;
  let pathTarget: string | null = null;
  for (const [index, segment] of segments.entries()) {
    const scan = shellScan(segment);
    if (scan.dangerous) {
      return {
        decision: "deny",
        reason: "dangerous shell pipeline segment is denied",
        target: null,
        approvalClass: "destructive",
      };
    }
    if (scan.complex) {
      return null;
    }
    if (scan.firstWord === "cd") {
      if (index !== 0 || segments.length < 2 || scan.environment.length > 0) {
        return null;
      }
      const args = scan.commandWords.slice(1);
      if (
        args.length !== 1 ||
        args[0]!.length === 0 ||
        args[0]!.startsWith("-") ||
        /[$`{}*?[\]()]/u.test(args[0]!)
      ) {
        return null;
      }
      const check = decisionForPath(
        { ...request, cwd: currentCwd },
        args[0],
        false,
      );
      if (check.decision !== "allow") {
        return check;
      }
      if (check.target !== null) {
        currentCwd = check.target;
      }
      pathTarget = check.target;
      continue;
    }
    if (
      scan.environment.length > 0 ||
      scan.writeTargets.length > 0 ||
      scan.sedTargets.length > 0 ||
      !isReadOnlyShellCommand(scan)
    ) {
      return null;
    }
    addReadTargets(scan);
    for (const target of scan.readTargets) {
      if (/\$|[{}*?[\]]/u.test(target)) {
        return {
          decision: "ask",
          reason: "dynamic read path requires approval",
          target: null,
          approvalClass: "sensitive",
        };
      }
      const check = decisionForPath(
        { ...request, cwd: currentCwd },
        target,
        false,
      );
      pathTarget = check.target ?? pathTarget;
      if (check.decision !== "allow") {
        return check;
      }
    }
  }
  return {
    decision: "allow",
    reason: "read-only shell pipeline is allowed",
    target: pathTarget,
    approvalClass: "routine",
  };
}

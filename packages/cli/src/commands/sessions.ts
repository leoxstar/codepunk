import { formatSessionList, listProjectSessions } from "codepunk-core";
import type { CliOptions } from "../args/options.ts";
import { resolveProject } from "../run/project.ts";

export async function commandSessions(options: CliOptions): Promise<number> {
  const { paths, config } = await resolveProject(options);
  if (options.positionals.includes("prune")) {
    const { sessionsPrune } = await import("./sessions-subcommands.ts");
    return sessionsPrune(options, paths, config);
  }
  const subcommand = options.positionals[1];
  if (options.allProjects && subcommand !== "search") {
    throw new Error("--all-projects only applies to sessions search");
  }
  if (
    subcommand === "rename" ||
    subcommand === "archive" ||
    subcommand === "unarchive" ||
    subcommand === "delete" ||
    subcommand === "export" ||
    subcommand === "import"
  ) {
    const { sessionsMutate } = await import("./sessions-subcommands.ts");
    return sessionsMutate(options, paths, subcommand);
  }
  if (subcommand === "search") {
    const { sessionsSearch } = await import("./sessions-subcommands.ts");
    return sessionsSearch(options, paths);
  }
  if (subcommand === "tree") {
    const { sessionsTree } = await import("./sessions-subcommands.ts");
    return sessionsTree(options, paths);
  }
  if (subcommand === "graph") {
    const { sessionsGraph } = await import("./sessions-subcommands.ts");
    return sessionsGraph(options, paths);
  }
  const sessions = await listProjectSessions(paths.home, paths.projectId, {
    includeArchived: options.includeArchived,
  });
  process.stdout.write(
    options.json
      ? `${JSON.stringify(sessions)}\n`
      : `${formatSessionList(sessions)}\n`,
  );
  return 0;
}

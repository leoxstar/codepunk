import {
  AutonomyController,
  SrtSandbox,
  decidePolicy,
  explainPermission,
  filesystemFullStartupIssue,
  formatPermissionExplanation,
  loadPolicyFiles,
  loadScopedRules,
  probeSrtSandbox,
  shellUnavailableReason,
  type CodepunkConfig,
  type PermissionExecution,
  type ScopedRule,
} from "codepunk-core";
import type { CliOptions } from "../args/options.ts";
import { resolveProject } from "../run/project.ts";

type ProjectPaths = Awaited<ReturnType<typeof resolveProject>>["paths"];

async function permissionExecutionForWhy(
  options: CliOptions,
  paths: ProjectPaths,
  config: CodepunkConfig,
  writeSet: readonly string[],
  additionalRoots: readonly string[],
): Promise<PermissionExecution> {
  const filesystemIssue = filesystemFullStartupIssue(
    config.filesystem.mode,
    false,
  );
  if (filesystemIssue !== null) {
    return {
      status: "blocked",
      reason: filesystemIssue,
    };
  }
  if (config.sandbox.mode === "uncovered") {
    return options.allowUnsandboxedShell
      ? { status: "available", reason: null }
      : {
          status: "blocked",
          reason: shellUnavailableReason("uncovered"),
        };
  }
  if (process.platform === "win32") {
    const issue = await probeSrtSandbox({
      cwd: paths.cwd,
      workspaceRoot: paths.deliveryRoot,
      deliveryRoot: paths.deliveryRoot,
      additionalRoots,
      codepunkHome: paths.home,
      writeSet,
    });
    return issue === null
      ? { status: "available", reason: null }
      : {
          status: "blocked",
          reason: `${shellUnavailableReason("required")} (${issue})`,
        };
  }
  try {
    const sandbox = await SrtSandbox.create({
      cwd: paths.cwd,
      workspaceRoot: paths.deliveryRoot,
      deliveryRoot: paths.deliveryRoot,
      additionalRoots,
      codepunkHome: paths.home,
      writeSet,
    });
    await sandbox.close();
    return { status: "available", reason: null };
  } catch (error) {
    return {
      status: "blocked",
      reason: `${shellUnavailableReason("required")} (${
        error instanceof Error ? error.message : String(error)
      })`,
    };
  }
}

export async function permissionsWhy(options: CliOptions): Promise<number> {
  const command = options.positionals.slice(2).join(" ").trim();
  if (command.length === 0) {
    throw new Error("permissions why requires a shell command");
  }
  const { paths, config, workspaceTrust } = await resolveProject(options);
  const policy = await loadPolicyFiles(paths, {
    projectTrusted: workspaceTrust.grants.policy,
  });
  const writeSet = [
    ...new Set([
      ...(policy.writeSet.length > 0 ? policy.writeSet : [paths.cwd]),
      ...paths.additionalRoots,
    ]),
  ];
  const decision = decidePolicy({
    tool: "bash",
    command,
    cwd: paths.cwd,
    workspaceRoot: paths.deliveryRoot,
    additionalRoots: paths.additionalRoots,
    deliveryRoot: paths.deliveryRoot,
    codepunkHome: paths.home,
    autonomy: config.autonomy.profile,
    filesystem: config.filesystem.mode,
    writeSet,
    userRules: policy.userRules,
    projectRules: policy.projectRules,
    layers: policy.layers,
  });
  let scopedRules: ScopedRule[] = [];
  let scopedRulesSha256: string | null = null;
  if (config.autonomy.profile === "scoped") {
    const loaded = await loadScopedRules(config.autonomy.scoped_rules!, paths);
    scopedRules = loaded.rules;
    scopedRulesSha256 = loaded.rulesSha256;
  }
  const autonomy = new AutonomyController({
    profile: config.autonomy.profile,
    source: "user-config",
    rules: scopedRules,
    rulesSha256: scopedRulesSha256,
  });
  const explanation = await explainPermission({
    policy: decision,
    autonomy,
    approvalMode: config.approval.mode,
    tool: "bash",
    command,
    cwd: paths.cwd,
    networkAllow: config.sandbox.network_allow,
    networkDeny: config.sandbox.network_deny,
    execution: await permissionExecutionForWhy(
      options,
      paths,
      config,
      writeSet,
      paths.additionalRoots,
    ),
  });
  if (options.json) {
    process.stdout.write(`${JSON.stringify(explanation)}\n`);
    return 0;
  }
  process.stdout.write(`${formatPermissionExplanation(explanation)}\n`);
  return 0;
}

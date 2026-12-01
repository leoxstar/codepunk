import {
  findDeliveryRoot,
  projectPaths,
  resolveCodepunkHome,
} from "../../platform/paths.ts";
import { signRun, type SignRunResult } from "../../security/verdict/store.ts";

export async function signStandalone(options: {
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  runId: string;
  verdict: "complete" | "incomplete";
  actor?: string;
  tty?: boolean;
  now?: () => Date;
}): Promise<SignRunResult> {
  const project = await findDeliveryRoot(options.cwd);
  const paths = projectPaths(
    project,
    resolveCodepunkHome(options.environment ?? process.env),
  );
  return signRun({
    paths,
    cwd: paths.cwd,
    projectRoot: paths.deliveryRoot,
    runId: options.runId,
    request: {
      version: 1,
      evidence_head: "",
      signed_verdict: options.verdict,
      channel: "cli",
      actor: options.actor ?? "local-user",
      is_tty: options.tty !== false,
      source: "human",
      previous_sign_off_id: null,
    },
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}

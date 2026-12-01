import {
  boundedToolOutput,
  estimateTextTokens,
  foldTestRunnerOutput,
  writeToolOutputArtifact,
  type ToolOutputArtifact,
} from "../../foundation/artifacts/index.ts";
import {
  diagnoseFileContent,
  formatDiagnosticsSummary,
  formatEditAnchorHints,
} from "../../capabilities/diagnostics/index.ts";
import { extractEditReplacements } from "../../capabilities/tools/index.ts";
import {
  isShellTool,
  resultText,
  resultWithBoundedOutput,
  structuredString,
} from "./helpers.ts";
import type { AnyToolResult, FileSnapshot, ToolWrapOptions } from "./types.ts";

export async function prepareToolOutput(input: {
  toolName: string;
  result: AnyToolResult;
  command: string | null;
  commandArgv: string[] | null;
  options: ToolWrapOptions;
}): Promise<{
  effectiveOutput: string;
  artifact: ToolOutputArtifact | null;
  boundedResult: AnyToolResult;
}> {
  const { toolName, result, command, commandArgv, options } = input;
  const output = resultText(result);
  const shellOutput = structuredString(result, "output");
  const effectiveOutput = shellOutput ?? output;
  let artifact: ToolOutputArtifact | null = null;
  const artifactThreshold = Math.max(
    1,
    options.artifactThresholdTokens ?? 2_000,
  );
  if (
    options.artifactsDir !== undefined &&
    estimateTextTokens(effectiveOutput) > artifactThreshold
  ) {
    artifact = await writeToolOutputArtifact({
      artifactsDir: options.artifactsDir,
      sessionId: options.sessionId,
      output: effectiveOutput,
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  }
  const folded = isShellTool(toolName)
    ? foldTestRunnerOutput(effectiveOutput, {
        command,
        argv: commandArgv,
        artifact,
      })
    : { text: effectiveOutput, foldedPassingLines: 0 };
  const visibleOutput = boundedToolOutput(folded.text, {
    maxTokens: Math.max(1, options.maxToolOutputTokens ?? 8_000),
    artifact,
    home: options.codepunkHome,
  });
  const boundedResult =
    artifact === null && folded.foldedPassingLines === 0
      ? result
      : resultWithBoundedOutput(result, visibleOutput);
  return { effectiveOutput, artifact, boundedResult };
}

export function annotateMutationResult(input: {
  toolName: string;
  isMutation: boolean;
  target: string | null;
  label: string;
  outcome: "completed" | "failed" | "cancelled" | "denied";
  before: FileSnapshot | null;
  after: FileSnapshot | null;
  params: Record<string, unknown>;
  result: AnyToolResult;
}): AnyToolResult {
  const {
    toolName,
    isMutation,
    target,
    label,
    outcome,
    before,
    after,
    params,
  } = input;
  let finalResult = input.result;
  if (
    isMutation &&
    target !== null &&
    outcome === "completed" &&
    after !== null &&
    after.exists
  ) {
    const diagnostics = diagnoseFileContent(
      target,
      after.bytes.toString("utf8"),
    );
    if (diagnostics.length > 0) {
      const summary = formatDiagnosticsSummary(label, diagnostics);
      finalResult = {
        ...finalResult,
        content: [
          ...(finalResult.content ?? []),
          { type: "text", text: `\n${summary}` },
        ],
      };
    }
  } else if (
    toolName === "edit" &&
    outcome !== "completed" &&
    before !== null &&
    before.exists
  ) {
    const beforeText = before.bytes.toString("utf8");
    let searchText =
      typeof params["oldText"] === "string"
        ? params["oldText"]
        : typeof params["old_string"] === "string"
          ? params["old_string"]
          : "";
    if (searchText.length === 0) {
      const edits = extractEditReplacements(params);
      if (edits !== null && edits.length > 0) {
        const resultTextValue =
          finalResult.content
            ?.map((block) => (block.type === "text" ? block.text : ""))
            .join("\n") ?? "";
        const indexMatch = /edits\[(\d+)\]/u.exec(resultTextValue);
        const indexed =
          indexMatch !== null ? edits[Number(indexMatch[1])] : undefined;
        const missing =
          indexed ??
          edits.find((item) => !beforeText.includes(item.oldText)) ??
          edits[0];
        searchText = missing?.oldText ?? "";
      }
    }
    const hints =
      searchText.length > 0
        ? formatEditAnchorHints(beforeText, searchText)
        : null;
    if (hints !== null) {
      finalResult = {
        ...finalResult,
        content: [
          ...(finalResult.content ?? []),
          { type: "text", text: `\n${hints}` },
        ],
      };
    }
  }
  return finalResult;
}

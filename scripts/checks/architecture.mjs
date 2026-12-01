import { readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import {
  CLI_FUNCTION_LIMIT,
  CLI_SIZE_EXEMPTIONS,
  CLI_SOURCE_FILE_LIMIT,
  CORE_FUNCTION_LIMIT,
  CORE_SOURCE_FILE_LIMIT,
  PACKAGE_BY_NAME,
  PACKAGE_SPECS,
  REVIEWED_COMPUTED_IMPORTS,
  isInside,
} from "./shared.mjs";

const { createScanner, LanguageVariant, ScriptTarget, SyntaxKind } = ts;

const MAX_ANALYSIS_CACHE_ENTRIES = 2_000;
const ANALYSIS_CACHE = new Map();

async function readSourceText(root, relativePath, textCache) {
  if (
    textCache !== null &&
    textCache !== undefined &&
    textCache.has(relativePath)
  ) {
    return textCache.get(relativePath);
  }
  const content = await readFile(path.join(root, relativePath), "utf8");
  textCache?.set(relativePath, content);
  return content;
}

function getFileAnalysis(relativePath, content) {
  const cached = ANALYSIS_CACHE.get(relativePath);
  if (cached !== undefined && cached.content === content) {
    return cached;
  }
  if (ANALYSIS_CACHE.size >= MAX_ANALYSIS_CACHE_ENTRIES) {
    ANALYSIS_CACHE.clear();
  }
  const entry = {
    content,
    ranges: null,
    specifiers: null,
    astAnalyzed: false,
    functionSpans: null,
    duplicateFunctions: null,
  };
  ANALYSIS_CACHE.set(relativePath, entry);
  return entry;
}

function getCachedNonCodeRanges(relativePath, content) {
  const entry = getFileAnalysis(relativePath, content);
  if (entry.ranges === null) {
    entry.ranges = nonCodeRanges(content);
  }
  return entry.ranges;
}

function getCachedImportSpecifiers(relativePath, content) {
  const entry = getFileAnalysis(relativePath, content);
  if (entry.specifiers === null) {
    const ranges = getCachedNonCodeRanges(relativePath, content);
    entry.specifiers = [...extractImportSpecifiers(content, ranges)];
  }
  return entry.specifiers;
}

function ensureAstAnalysis(relativePath, content) {
  const entry = getFileAnalysis(relativePath, content);
  if (entry.astAnalyzed) {
    return entry;
  }
  const sourceFile = ts.createSourceFile(
    relativePath,
    content,
    ScriptTarget.Latest,
    true,
  );
  const functionSpans = [];
  const visit = (node) => {
    if (isFunctionLikeNode(node) && node.body !== undefined) {
      const startLine =
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1;
      const endLine =
        sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      functionSpans.push({ startLine, lines: endLine - startLine + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  const duplicateFunctions = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.body === undefined) {
      continue;
    }
    const startLine =
      sourceFile.getLineAndCharacterOfPosition(statement.getStart(sourceFile))
        .line + 1;
    const endLine =
      sourceFile.getLineAndCharacterOfPosition(statement.getEnd()).line + 1;
    if (endLine - startLine + 1 < DUPLICATE_FUNCTION_MIN_LINES) {
      continue;
    }
    const normalized = statement.body
      .getText(sourceFile)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("//"))
      .join("\n");
    duplicateFunctions.push({
      name: statement.name?.text ?? "<anonymous>",
      startLine,
      normalized,
    });
  }

  entry.functionSpans = functionSpans;
  entry.duplicateFunctions = duplicateFunctions;
  entry.astAnalyzed = true;
  return entry;
}

function packageNameForSpecifier(specifier) {
  if (specifier.startsWith("@")) {
    return specifier.split("/").slice(0, 2).join("/");
  }
  return specifier.split("/")[0];
}

function sourceFilesForPackage(files, packageDirectory) {
  return files.filter(
    (relativePath) =>
      relativePath.startsWith(`${packageDirectory}/`) &&
      relativePath !== `${packageDirectory}/build.mjs` &&
      [".cjs", ".cts", ".js", ".mjs", ".mts", ".ts"].includes(
        path.extname(relativePath),
      ),
  );
}

const NON_CODE_TOKEN_KINDS = new Set([
  SyntaxKind.SingleLineCommentTrivia,
  SyntaxKind.MultiLineCommentTrivia,
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
]);

const EXPRESSION_END_TOKEN_KINDS = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.CloseBraceToken,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
]);

function nonCodeRanges(content) {
  const ranges = [];
  const scanner = createScanner(
    ScriptTarget.Latest,
    false,
    LanguageVariant.Standard,
    content,
  );
  let previousToken;
  const templateBraceDepths = [];
  for (let token = scanner.scan(); token !== SyntaxKind.EndOfFileToken;) {
    if (token === SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0);
    } else if (templateBraceDepths.length > 0) {
      const frame = templateBraceDepths.length - 1;
      if (token === SyntaxKind.OpenBraceToken) {
        templateBraceDepths[frame] += 1;
      } else if (token === SyntaxKind.CloseBraceToken) {
        if (templateBraceDepths[frame] === 0) {
          token = scanner.reScanTemplateToken(false);
          if (token === SyntaxKind.TemplateTail) {
            templateBraceDepths.pop();
          }
        } else {
          templateBraceDepths[frame] -= 1;
        }
      }
    }
    if (
      token === SyntaxKind.SlashToken &&
      (previousToken === undefined ||
        !EXPRESSION_END_TOKEN_KINDS.has(previousToken))
    ) {
      token = scanner.reScanSlashToken();
    }
    if (NON_CODE_TOKEN_KINDS.has(token)) {
      ranges.push([scanner.getTokenStart(), scanner.getTokenEnd()]);
    }
    if (
      token !== SyntaxKind.EndOfFileToken &&
      scanner.getTokenEnd() <= scanner.getTokenStart()
    ) {
      throw new Error(
        `TypeScript scanner made no progress at offset ${scanner.getTokenStart()}`,
      );
    }
    previousToken = token;
    token = scanner.scan();
  }
  return ranges;
}

function startsInNonCodeRange(match, ranges) {
  if (typeof match.index !== "number") {
    return false;
  }
  return ranges.some(
    ([start, end]) => match.index >= start && match.index < end,
  );
}

function extractImportSpecifiers(content, ranges) {
  const specifiers = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\bimport\s*\(\s*`([^`$]*)`\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1] && !startsInNonCodeRange(match, ranges)) {
        specifiers.add(match[1]);
      }
    }
  }
  return specifiers;
}

function hasComputedModuleCall(content, ranges, reviewed = null) {
  const argumentsList = [];
  for (const pattern of [
    /\bimport\s*\(\s*([\s\S]*?)\s*\)/gu,
    /\brequire\s*\(\s*([\s\S]*?)\s*\)/gu,
  ]) {
    for (const match of content.matchAll(pattern)) {
      if (startsInNonCodeRange(match, ranges)) {
        continue;
      }
      const argument = match[1].trim();
      const literal =
        /^(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\$])*`)$/u.test(
          argument,
        );
      if (literal) {
        continue;
      }
      argumentsList.push(argument.replace(/,\s*$/u, ""));
    }
  }
  const createRequire = [...content.matchAll(/\bcreateRequire\s*\(/gu)].some(
    (match) => !startsInNonCodeRange(match, ranges),
  );
  if (createRequire) {
    return true;
  }
  if (argumentsList.length === 0) {
    return false;
  }
  if (reviewed === null) {
    return true;
  }
  return (
    !reviewed.anchors.every((anchor) => anchor.test(content)) ||
    argumentsList.some((argument) => !reviewed.argument.test(argument))
  );
}

function physicalLineCount(content) {
  if (content.length === 0) {
    return 0;
  }
  const withoutTrailingNewline = content.endsWith("\n")
    ? content.slice(0, -1)
    : content;
  return withoutTrailingNewline.split("\n").length;
}

function isFunctionLikeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function inspectFunctionSizes(
  relativePath,
  content,
  add,
  rule = "cli.size",
  limit = CLI_FUNCTION_LIMIT,
) {
  const { functionSpans } = ensureAstAnalysis(relativePath, content);
  for (const { startLine, lines } of functionSpans) {
    if (lines > limit) {
      add(
        rule,
        relativePath,
        `function starting at line ${startLine} has ${lines} lines; limit is ${limit}`,
      );
    }
  }
}

export async function checkCliSize(root, files, add, textCache = null) {
  const cliRoot = "packages/cli";
  const cliFiles = sourceFilesForPackage(files, cliRoot);
  for (const relativePath of cliFiles) {
    if (CLI_SIZE_EXEMPTIONS.has(relativePath)) {
      continue;
    }
    const content = await readSourceText(root, relativePath, textCache);
    const lines = physicalLineCount(content);
    if (lines > CLI_SOURCE_FILE_LIMIT) {
      add(
        "cli.size",
        relativePath,
        `file has ${lines} lines; limit is ${CLI_SOURCE_FILE_LIMIT}`,
      );
    }
    inspectFunctionSizes(relativePath, content, add);
  }

  const eagerDirectories = [
    "packages/cli/src/args/",
    "packages/cli/src/commands/",
  ];
  for (const relativePath of cliFiles) {
    if (
      !eagerDirectories.some((directory) => relativePath.startsWith(directory))
    ) {
      continue;
    }
    const content = await readSourceText(root, relativePath, textCache);
    if (
      /^(?![ \t]*\/\/)[ \t]*import\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']@earendil-works\/pi-tui(?:\/[^"']*)?["']/mu.test(
        content,
      ) ||
      /^(?![ \t]*\/\/)[ \t]*import\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["'](?:\.\.?\/)+tui(?:\.ts)?(?:\/[^"']*)?["']/mu.test(
        content,
      )
    ) {
      add(
        "cli.import",
        relativePath,
        "eager CLI argument and command modules must not statically import the TUI",
      );
    }
  }
}

export async function checkCoreSize(root, files, add, textCache = null) {
  const coreRoot = "packages/core/src";
  for (const relativePath of sourceFilesForPackage(files, coreRoot)) {
    const content = await readSourceText(root, relativePath, textCache);
    const lines = physicalLineCount(content);
    if (lines > CORE_SOURCE_FILE_LIMIT) {
      add(
        "core.size",
        relativePath,
        `file has ${lines} lines; limit is ${CORE_SOURCE_FILE_LIMIT}`,
      );
    }
    inspectFunctionSizes(
      relativePath,
      content,
      add,
      "core.size",
      CORE_FUNCTION_LIMIT,
    );
  }
}

export const CORE_LAYER_RANKS = new Map([
  ["platform", 0],
  ["shared", 1],
  ["foundation", 2],
  ["security", 3],
  ["state", 3],
  ["capabilities", 3],
  ["runtime", 4],
]);

function coreModuleKey(coreRelativePath) {
  const parts = coreRelativePath.split("/");
  if (parts.length <= 1) {
    return null;
  }
  const top = parts[0];
  if (top === "platform" || top === "shared") {
    return { layer: top, moduleKey: top };
  }
  if (parts.length >= 3) {
    return { layer: top, moduleKey: `${top}/${parts[1]}` };
  }
  return { layer: top, moduleKey: top };
}

function findTarjanSccs(edges) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const visit = (node) => {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);

    for (const next of [...(edges.get(node) ?? [])].sort()) {
      if (!indices.has(next)) {
        visit(next);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(next)));
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(next)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      for (;;) {
        const member = stack.pop();
        onStack.delete(member);
        component.push(member);
        if (member === node) {
          break;
        }
      }
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  };

  for (const node of [...edges.keys()].sort()) {
    if (!indices.has(node)) {
      visit(node);
    }
  }
  return sccs;
}

export async function checkCoreLayerDag(root, files, add, textCache = null) {
  const coreRootRel = "packages/core/src";
  const coreRootAbs = path.join(root, coreRootRel);
  const coreFiles = sourceFilesForPackage(files, coreRootRel);
  const edges = new Map();

  for (const relativePath of coreFiles) {
    const coreRel = relativePath.slice(`${coreRootRel}/`.length);
    const srcInfo = coreModuleKey(coreRel);
    if (srcInfo === null) {
      continue;
    }
    const srcRank = CORE_LAYER_RANKS.get(srcInfo.layer);
    if (srcRank === undefined) {
      add(
        "core.layer",
        relativePath,
        `unknown core layer directory "${srcInfo.layer}"; expected one of ${[...CORE_LAYER_RANKS.keys()].join(", ")}`,
      );
      continue;
    }
    if (!edges.has(srcInfo.moduleKey)) {
      edges.set(srcInfo.moduleKey, new Set());
    }

    const content = await readSourceText(root, relativePath, textCache);
    for (const specifier of getCachedImportSpecifiers(relativePath, content)) {
      if (!specifier.startsWith(".")) {
        continue;
      }
      const resolved = path.resolve(
        path.dirname(path.join(root, relativePath)),
        specifier,
      );
      if (!isInside(coreRootAbs, resolved)) {
        continue;
      }
      const targetCoreRel = path
        .relative(coreRootAbs, resolved)
        .split(path.sep)
        .join("/");
      const dstInfo = coreModuleKey(targetCoreRel);
      if (dstInfo === null) {
        continue;
      }
      const dstRank = CORE_LAYER_RANKS.get(dstInfo.layer);
      if (dstRank !== undefined && dstRank > srcRank) {
        add(
          "core.layer",
          relativePath,
          `layer violation: ${srcInfo.layer} (L${srcRank}) cannot import ${dstInfo.layer} (L${dstRank}) via ${specifier}`,
        );
      }
      if (dstInfo.moduleKey !== srcInfo.moduleKey) {
        edges.get(srcInfo.moduleKey).add(dstInfo.moduleKey);
        if (!edges.has(dstInfo.moduleKey)) {
          edges.set(dstInfo.moduleKey, new Set());
        }
      }
    }
  }

  for (const scc of findTarjanSccs(edges)) {
    add(
      "core.cycle",
      coreRootRel,
      `internal dependency cycle detected among core modules: ${scc.join(" <-> ")}`,
    );
  }
}

export const TUI_LAYER_RANKS = new Map([
  ["renderers", 0],
  ["components", 0],
  ["approval", 1],
  ["format", 2],
  ["chrome", 3],
  ["commands", 4],
]);

function tuiLayerName(tuiRelativePath) {
  const parts = tuiRelativePath.split("/");
  if (parts.length <= 1) {
    return null;
  }
  return parts[0];
}

export async function checkCliLayerDag(root, files, add, textCache = null) {
  const tuiRootRel = "packages/cli/src/tui";
  const tuiRootAbs = path.join(root, tuiRootRel);
  const tuiFiles = sourceFilesForPackage(files, tuiRootRel);
  const edges = new Map();

  for (const relativePath of tuiFiles) {
    const tuiRel = relativePath.slice(`${tuiRootRel}/`.length);
    const srcLayer = tuiLayerName(tuiRel);
    if (srcLayer === null) {
      continue;
    }
    const srcRank = TUI_LAYER_RANKS.get(srcLayer);
    if (srcRank === undefined) {
      add(
        "cli.layer",
        relativePath,
        `unknown TUI layer directory "${srcLayer}"; expected one of ${[...TUI_LAYER_RANKS.keys()].join(", ")}`,
      );
      continue;
    }
    if (!edges.has(srcLayer)) {
      edges.set(srcLayer, new Set());
    }

    const content = await readSourceText(root, relativePath, textCache);
    for (const specifier of getCachedImportSpecifiers(relativePath, content)) {
      if (!specifier.startsWith(".")) {
        continue;
      }
      const resolved = path.resolve(
        path.dirname(path.join(root, relativePath)),
        specifier,
      );
      if (!isInside(tuiRootAbs, resolved)) {
        continue;
      }
      const targetTuiRel = path
        .relative(tuiRootAbs, resolved)
        .split(path.sep)
        .join("/");
      const dstLayer = tuiLayerName(targetTuiRel);
      if (dstLayer === null) {
        continue;
      }
      const dstRank = TUI_LAYER_RANKS.get(dstLayer);
      if (dstRank !== undefined && dstRank > srcRank) {
        add(
          "cli.layer",
          relativePath,
          `layer violation: tui/${srcLayer} (T${srcRank}) cannot import tui/${dstLayer} (T${dstRank}) via ${specifier}`,
        );
      }
      if (dstLayer !== srcLayer) {
        edges.get(srcLayer).add(dstLayer);
        if (!edges.has(dstLayer)) {
          edges.set(dstLayer, new Set());
        }
      }
    }
  }

  for (const scc of findTarjanSccs(edges)) {
    add(
      "cli.cycle",
      tuiRootRel,
      `internal dependency cycle detected among TUI layers: ${scc.join(" <-> ")}`,
    );
  }
}

const DUPLICATE_FUNCTION_MIN_LINES = 15;

export async function checkDuplicateFunctions(
  root,
  files,
  add,
  textCache = null,
) {
  const seen = new Map();
  const targets = [
    ...sourceFilesForPackage(files, "packages/core/src"),
    ...sourceFilesForPackage(files, "packages/cli/src"),
  ].sort();

  for (const relativePath of targets) {
    const content = await readSourceText(root, relativePath, textCache);
    const { duplicateFunctions } = ensureAstAnalysis(relativePath, content);
    for (const { name, startLine, normalized } of duplicateFunctions) {
      const existing = seen.get(normalized);
      if (existing !== undefined && existing.path !== relativePath) {
        add(
          "code.duplicate",
          relativePath,
          `function ${name} (line ${startLine}) duplicates ${existing.name} in ${existing.path}:${existing.line}`,
        );
      } else if (existing === undefined) {
        seen.set(normalized, { path: relativePath, line: startLine, name });
      }
    }
  }
}

export async function checkSourceImports(root, files, add, textCache = null) {
  for (const spec of PACKAGE_SPECS) {
    const packageRoot = path.join(root, spec.dir);
    const allowedInternal = new Set(spec.internal);
    const declaredDependencies = new Set([...spec.external, ...spec.internal]);

    for (const relativePath of sourceFilesForPackage(files, spec.dir)) {
      const content = await readSourceText(root, relativePath, textCache);
      const ranges = getCachedNonCodeRanges(relativePath, content);
      if (
        hasComputedModuleCall(
          content,
          ranges,
          REVIEWED_COMPUTED_IMPORTS.get(relativePath) ?? null,
        )
      ) {
        add(
          "source.import",
          relativePath,
          "computed import/require specifiers cannot be boundary-verified",
        );
      }
      for (const specifier of getCachedImportSpecifiers(
        relativePath,
        content,
      )) {
        if (specifier.startsWith("node:")) {
          continue;
        }
        if (specifier.includes("verify/")) {
          add(
            "security.research-import",
            relativePath,
            `imports research material: ${specifier}`,
          );
          continue;
        }
        if (specifier.startsWith(".")) {
          const resolved = path.resolve(
            path.dirname(path.join(root, relativePath)),
            specifier,
          );
          if (!isInside(packageRoot, resolved)) {
            add(
              "source.import",
              relativePath,
              `relative import escapes ${spec.name}: ${specifier}`,
            );
          }
          continue;
        }

        const packageName = packageNameForSpecifier(specifier);
        if (packageName?.startsWith("codepunk-")) {
          const allowedSegments = packageName.startsWith("@") ? 2 : 1;
          const packageSegments = specifier.split("/").length;
          if (packageSegments > allowedSegments) {
            add(
              "source.import",
              relativePath,
              `deep internal import is forbidden: ${specifier}`,
            );
          }
          if (!PACKAGE_BY_NAME.has(packageName)) {
            add(
              "source.import",
              relativePath,
              `unknown internal package: ${packageName}`,
            );
          } else if (!allowedInternal.has(packageName)) {
            add(
              "deps.direction",
              relativePath,
              `${spec.name} cannot import ${packageName}`,
            );
          }
          continue;
        }

        if (packageName && !declaredDependencies.has(packageName)) {
          add(
            "deps.review",
            relativePath,
            `source imports undeclared dependency ${packageName}`,
          );
        }
      }
    }
  }
}

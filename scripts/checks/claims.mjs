import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { EXPECTED_ROOT_SCRIPTS, ROOT_ENTRIES } from "./shared.mjs";

/**
 * Agent-facing documentation makes three classes of claim that a machine can
 * settle without judgment: which checker rules exist, which root scripts a
 * documented command can reach, and which platform the product claims.
 *
 * Prose that restated any of these used to live in AGENTS.md and
 * docs/DEVELOPMENT.md, where it silently drifted from the code. These checks
 * own the claim instead: the prose keeps only the pointer.
 */

const RULE_TABLE_PATH = "docs/DEVELOPMENT.md";
const RULE_TABLE_MARKER = "<!-- rule-ids:start -->";

/**
 * A rule identifier as the checker emits it: the literal first argument of an
 * `add(...)` call. Anchoring to `add(` keeps message prose, file names, and
 * doc pointers from being mistaken for rules.
 */
const EMITTED_RULE =
  /\badd\(\s*(?:"(?<double>[a-z][a-z-]*\.[a-z][a-zA-Z.-]*)"|`(?<template>[a-z][a-z-]*\.[a-z][a-zA-Z.-]*)`)/gu;

/**
 * Rules returned as `[rule, message]` tuples by a helper and forwarded to
 * `add` as index 0 (`classifyForbiddenFile`). The tuple shape is the contract,
 * so this reads the tuples directly rather than listing rule names, which
 * would go stale the moment a classification is added.
 */
const TUPLE_RULE = /return \["(?<rule>[a-z][a-z-]*\.[a-z][a-zA-Z.-]*)",/gu;

/**
 * `release-smoke` is a rule identifier without a dot: the release-smoke
 * workflow check names its domain in a single token. It is emitted from the
 * same literal-first-argument shape, so the extractor matches both forms.
 */
const EMITTED_DOTLESS_RULE = /\badd\(\s*"(?<rule>release-smoke)"/gu;

export function extractEmittedRules(sources) {
  const rules = new Set();
  for (const source of sources) {
    for (const pattern of [EMITTED_RULE, TUPLE_RULE, EMITTED_DOTLESS_RULE]) {
      for (const match of source.matchAll(pattern)) {
        const groups = match.groups;
        rules.add(groups.double ?? groups.template ?? groups.rule);
      }
    }
  }
  return rules;
}

function ruleTableSection(content) {
  const start = content.indexOf(RULE_TABLE_MARKER);
  if (start === -1) {
    return undefined;
  }
  const end = content.indexOf("-->", start + RULE_TABLE_MARKER.length);
  return end === -1
    ? undefined
    : content.slice(start + RULE_TABLE_MARKER.length, end);
}

export function extractDocumentedRules(content) {
  const section = ruleTableSection(content);
  if (section === undefined) {
    return undefined;
  }
  const rules = new Set();
  for (const match of section.matchAll(/^\|\s*`(?<rule>[^`]+)`\s*\|/gmu)) {
    rules.add(match.groups.rule);
  }
  return rules;
}

export async function checkRuleIdDocumentation(root, sources, add) {
  const absolute = path.join(root, RULE_TABLE_PATH);
  if (!existsSync(absolute)) {
    return;
  }
  const content = await readFile(absolute, "utf8");
  const documented = extractDocumentedRules(content);
  if (documented === undefined) {
    add(
      "docs.rules",
      RULE_TABLE_PATH,
      `missing ${RULE_TABLE_MARKER} ... --> rule table`,
    );
    return;
  }
  const emitted = extractEmittedRules(sources);
  for (const rule of emitted) {
    if (!documented.has(rule)) {
      add(
        "docs.rules",
        RULE_TABLE_PATH,
        `checker can emit ${rule} but the rule table does not document it`,
      );
    }
  }
  for (const rule of documented) {
    if (!emitted.has(rule)) {
      add(
        "docs.rules",
        RULE_TABLE_PATH,
        `rule table documents ${rule} but no checker emits it`,
      );
    }
  }
}

/**
 * Requirements are the forms that name a root script unambiguously:
 * `pnpm run <script>`, a parenthesized nested script `pnpm (script)`, and the
 * shorthand for the reviewed gate names listed below. A generic
 * `pnpm <word>` shorthand is not checked: it is indistinguishable from a pnpm
 * subcommand or a file reference, so guessing would create false failures.
 */
const PNPM_COMMAND =
  /\bpnpm\s+(?:(?:--filter|--dir|-C)\s+\S+\s+)*(?:run\s+(?<runScript>[a-z][a-z0-9:-]*)\b|\((?<parenthesized>[a-z][a-z0-9:-]*)\)|(?<bare>test(?::[a-z0-9:-]+)?|typecheck|lint|build|format(?::[a-z]+)?|check|verify|eval)\b)/gu;

function stripFencedBlocks(content) {
  return content.replace(
    /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gmu,
    "",
  );
}

/**
 * Every span of Markdown that can hold a literal command: fenced blocks and
 * inline code. Prose outside code is discussion, for example "a pnpm
 * workspace" or "pnpm rewrites the catalog", and never names a script.
 */
function extractCodeSpans(content) {
  const spans = [];
  const fenced =
    /^ {0,3}(?:`{3,}|~{3,})[^\n]*\n(?<body>[\s\S]*?)^ {0,3}(?:`{3,}|~{3,})[ \t]*$/gmu;
  for (const match of content.matchAll(fenced)) {
    spans.push(match.groups.body);
  }
  const prose = stripFencedBlocks(content);
  for (const match of prose.matchAll(/`(?<inline>[^`\n]+)`/gu)) {
    spans.push(match.groups.inline);
  }
  return spans;
}

/**
 * A documented command must name a root script. Matching runs only inside
 * code spans, so prose that mentions pnpm in passing is not a requirement.
 */
export function findUnknownDocumentedScripts(content, knownScripts) {
  const unknown = [];
  for (const span of extractCodeSpans(content)) {
    for (const match of span.matchAll(PNPM_COMMAND)) {
      const script =
        match.groups.runScript ??
        match.groups.parenthesized ??
        match.groups.bare ??
        "";
      if (script.length === 0 || knownScripts.has(script)) {
        continue;
      }
      unknown.push(script);
    }
  }
  return unknown;
}

export async function checkDocumentedCommands(
  root,
  documents,
  add,
  knownScripts = new Set(Object.keys(EXPECTED_ROOT_SCRIPTS)),
) {
  for (const relativePath of documents) {
    const absolute = path.join(root, relativePath);
    if (!existsSync(absolute)) {
      continue;
    }
    const content = await readFile(absolute, "utf8");
    const unknown = findUnknownDocumentedScripts(content, knownScripts);
    for (const script of unknown) {
      add(
        "docs.commands",
        relativePath,
        `documented "pnpm run ${script}" is not a root package.json script`,
      );
    }
  }
}

/**
 * Root entries are an allowlist in code (`ROOT_ENTRIES`). Documentation may
 * not introduce a root file the allowlist rejects, so the allowlist is the
 * only source for this claim.
 */
export function findUndocumentedRootEntries(entries, allowlist = ROOT_ENTRIES) {
  return [...entries].filter((entry) => !allowlist.has(entry));
}

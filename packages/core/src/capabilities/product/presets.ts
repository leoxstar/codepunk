import { promises as fs } from "node:fs";
import path from "node:path";
import {
  CORE_TOOL_NAMES,
  THINKING_LEVELS,
  type SessionEvent,
} from "codepunk-protocol";
import type {
  CodepunkConfig,
  ThinkingLevel,
} from "../../foundation/config/index.ts";
import {
  parseToml,
  TomlError,
  type TomlTable,
  type TomlValue,
} from "../../shared/toml.ts";
import { canonicalJson, sha256Value } from "../../platform/hash.ts";
import type { ProjectPaths } from "../../platform/paths.ts";
import {
  modelMatchesEnabledScope,
  parseModelReference,
} from "../../state/model/index.ts";
import {
  MODEL_REFERENCE,
  MODEL_REFERENCE_MAX,
} from "../../shared/model-ref.ts";
import {
  ProductPresetError,
  SideTaskQueue,
  type SideTaskKind,
  type SideTaskRecord,
  type SideTaskStatus,
} from "./side-queue.ts";

export {
  ProductPresetError,
  SideTaskQueue,
  type SideTaskKind,
  type SideTaskRecord,
  type SideTaskStatus,
};

const MAX_PRESET_BYTES = 64 * 1024;
const PRESET_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MUTATING_TOOLS = new Set(["write", "edit", "shell", "exec"]);
const PRESET_TOOL_NAMES = new Set<string>([...CORE_TOOL_NAMES, "tool_search"]);

export interface ProductPreset {
  name: string;
  description: string;
  model: string | null;
  thinking: ThinkingLevel | null;
  permission: "read-only" | "standard" | null;
  tools: string[];
}

export interface PresetBundle {
  presets: ProductPreset[];
  warnings: string[];
}

export interface SelectedPreset {
  name: string;
  model: string | null;
  thinking: ThinkingLevel;
  tools: string[];
  permission: "read-only" | "standard";
}

function table(value: TomlValue | undefined, where: string): TomlTable {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProductPresetError("preset.schema", `${where} must be a table`);
  }
  return value;
}

function optionalString(
  value: TomlValue | undefined,
  where: string,
): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ProductPresetError(
      "preset.schema",
      `${where} must be a non-empty string`,
    );
  }
  return value.trim();
}

function stringArray(value: TomlValue | undefined, where: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new ProductPresetError(
      "preset.schema",
      `${where} must be an array of strings`,
    );
  }
  return value.map((entry) => (entry as string).trim());
}

function parsePreset(value: TomlValue, index: number): ProductPreset {
  const where = `preset[${index + 1}]`;
  const preset = table(value, where);
  const allowed = new Set([
    "name",
    "description",
    "model",
    "thinking",
    "permission",
    "tools",
  ]);
  for (const key of Object.keys(preset)) {
    if (!allowed.has(key)) {
      throw new ProductPresetError(
        "preset.unknown_key",
        `${where}.${key} is not a supported preset key`,
      );
    }
  }
  const name = optionalString(preset["name"], `${where}.name`);
  if (name === null || !PRESET_NAME.test(name)) {
    throw new ProductPresetError(
      "preset.name",
      `${where}.name must be a lowercase preset name`,
    );
  }
  const model = optionalString(preset["model"], `${where}.model`);
  if (
    model !== null &&
    (model.length > MODEL_REFERENCE_MAX || !MODEL_REFERENCE.test(model))
  ) {
    throw new ProductPresetError(
      "preset.model",
      `${where}.model must be provider/model`,
    );
  }
  const thinking = optionalString(preset["thinking"], `${where}.thinking`);
  if (
    thinking !== null &&
    !(THINKING_LEVELS as readonly string[]).includes(thinking)
  ) {
    throw new ProductPresetError(
      "preset.thinking",
      `${where}.thinking is not a supported level`,
    );
  }
  const permission = optionalString(
    preset["permission"],
    `${where}.permission`,
  );
  if (
    permission !== null &&
    permission !== "read-only" &&
    permission !== "standard"
  ) {
    throw new ProductPresetError(
      "preset.permission",
      `${where}.permission must be read-only or standard`,
    );
  }
  const tools = stringArray(preset["tools"], `${where}.tools`);
  if (new Set(tools).size !== tools.length) {
    throw new ProductPresetError(
      "preset.duplicate_tool",
      `${where}.tools contains a duplicate`,
    );
  }
  for (const tool of tools) {
    if (!PRESET_TOOL_NAMES.has(tool)) {
      throw new ProductPresetError(
        "preset.unknown_tool",
        `${where}.tools has unknown tool ${tool}`,
      );
    }
  }
  if (
    permission === "read-only" &&
    tools.some((tool) => MUTATING_TOOLS.has(tool))
  ) {
    throw new ProductPresetError(
      "preset.permission_mutation",
      `${where} is read-only but enables a mutating tool`,
    );
  }
  return {
    name,
    description:
      optionalString(preset["description"], `${where}.description`) ?? "",
    model,
    thinking: thinking as ThinkingLevel | null,
    permission: permission as "read-only" | "standard" | null,
    tools,
  };
}

export async function loadProductPresets(
  paths: ProjectPaths,
): Promise<PresetBundle> {
  const warnings: string[] = [];
  const projectPath = path.join(paths.projectConfigDir, "presets.toml");
  try {
    await fs.access(projectPath);
    warnings.push(
      `project presets at ${projectPath} are inert; product presets load only from the user home`,
    );
  } catch {
    // No project presets is the normal case.
  }
  const filePath = path.join(paths.home, "presets.toml");
  let raw: string;
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ProductPresetError(
        "preset.file",
        "presets.toml must be a regular file",
      );
    }
    if (stat.size > MAX_PRESET_BYTES) {
      throw new ProductPresetError(
        "preset.too_large",
        `presets.toml exceeds ${MAX_PRESET_BYTES} bytes`,
      );
    }
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { presets: [], warnings };
    }
    throw error;
  }
  let parsed: TomlTable;
  try {
    parsed = parseToml(raw);
  } catch (error) {
    throw new ProductPresetError(
      "preset.toml",
      error instanceof TomlError ? error.message : String(error),
    );
  }
  for (const key of Object.keys(parsed)) {
    if (key !== "version" && key !== "preset") {
      throw new ProductPresetError(
        "preset.unknown_key",
        `presets.toml has unsupported key ${key}`,
      );
    }
  }
  if (parsed["version"] !== 1) {
    throw new ProductPresetError(
      "preset.version",
      "presets.toml version must be 1",
    );
  }
  const rows = parsed["preset"];
  if (!Array.isArray(rows)) {
    throw new ProductPresetError(
      "preset.schema",
      "presets.toml must contain [[preset]] tables",
    );
  }
  const presets = rows.map((row, index) => parsePreset(row, index));
  if (new Set(presets.map((preset) => preset.name)).size !== presets.length) {
    throw new ProductPresetError(
      "preset.duplicate",
      "presets.toml contains duplicate preset names",
    );
  }
  return { presets, warnings };
}

export function selectProductPreset(
  bundle: PresetBundle,
  config: CodepunkConfig,
  name: string,
): SelectedPreset {
  const preset = bundle.presets.find((candidate) => candidate.name === name);
  if (preset === undefined) {
    throw new ProductPresetError(
      "preset.not_found",
      `preset ${name} is not configured in the user home`,
    );
  }
  const enabled = new Set(config.tools.enabled);
  for (const tool of preset.tools) {
    if (!enabled.has(tool)) {
      throw new ProductPresetError(
        "preset.widen_tools",
        `preset ${name} requests tool ${tool}, outside config.tools.enabled`,
      );
    }
  }
  const permission =
    preset.permission ??
    (config.autonomy.profile === "read-only" ? "read-only" : "standard");
  if (config.autonomy.profile === "read-only" && permission !== "read-only") {
    throw new ProductPresetError(
      "preset.widen_permission",
      `preset ${name} cannot widen read-only autonomy`,
    );
  }
  if (
    permission === "read-only" &&
    preset.tools.some((tool) => MUTATING_TOOLS.has(tool))
  ) {
    throw new ProductPresetError(
      "preset.permission_mutation",
      `preset ${name} resolves to read-only but enables a mutating tool`,
    );
  }
  const scopeModel =
    preset.model === null ? null : parseModelReference(preset.model);
  if (
    preset.model !== null &&
    (scopeModel === null ||
      !modelMatchesEnabledScope(scopeModel, config.model.enabled))
  ) {
    throw new ProductPresetError(
      "preset.widen_model",
      `preset ${name} selects ${preset.model}, outside model.enabled`,
    );
  }
  return {
    name,
    model: preset.model,
    thinking: preset.thinking ?? config.model.thinking,
    tools: preset.tools,
    permission,
  };
}

export interface SessionRecap {
  version: 1;
  from_seq: number;
  to_seq: number;
  event_count: number;
  kinds: Record<string, number>;
  body_sha256: string;
}

export function createSessionRecap(
  events: readonly SessionEvent[],
  fromSeq: number,
  toSeq: number,
): SessionRecap {
  if (
    !Number.isSafeInteger(fromSeq) ||
    !Number.isSafeInteger(toSeq) ||
    fromSeq < 1 ||
    toSeq < fromSeq
  ) {
    throw new ProductPresetError(
      "recap.range",
      "recap range must be a positive inclusive seq range",
    );
  }
  const selected = events.filter(
    (event) => event.seq >= fromSeq && event.seq <= toSeq,
  );
  if (
    selected.length !== toSeq - fromSeq + 1 ||
    selected.some((event, index) => event.seq !== fromSeq + index)
  ) {
    throw new ProductPresetError(
      "recap.broken_range",
      "recap range is not contiguous in the session log",
    );
  }
  const kinds: Record<string, number> = {};
  for (const event of selected) {
    kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
  }
  return {
    version: 1,
    from_seq: fromSeq,
    to_seq: toSeq,
    event_count: selected.length,
    kinds,
    body_sha256: sha256Value(canonicalJson(selected)),
  };
}

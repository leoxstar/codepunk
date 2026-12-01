import {
  APPROVAL_MODES,
  CORE_TOOL_NAMES,
  CodepunkConfigSchema,
  ConfigError,
  PERMISSION_PROFILE_NAMES,
  type ApprovalModeValue,
  type AutonomyProfile,
  type FilesystemModeValue,
  type PermissionProfileValue,
  type PolicyDecision,
  type SandboxModeValue,
  type ThinkingLevelValue,
} from "codepunk-protocol";

export { ConfigError, PERMISSION_PROFILE_NAMES };

export type ApprovalMode = ApprovalModeValue;
export type ReviewerMode = "off" | "model";
export type FilesystemMode = FilesystemModeValue;
export type SandboxMode = SandboxModeValue;
export type TelemetryMode = "off" | "local" | "remote-opt-in";
export type ThinkingLevel = ThinkingLevelValue;
export type CredentialStoreMode = "file" | "keychain" | "auto";
export type CompactionMode = "auto" | "manual";

export const STATUSLINE_SEGMENTS = [
  "model",
  "session",
  "sandbox",
  "filesystem",
  "policy",
  "budget",
] as const;
export type StatuslineSegment = (typeof STATUSLINE_SEGMENTS)[number];

export const DEFAULT_STATUSLINE_SEGMENTS: readonly StatuslineSegment[] = [
  "policy",
  "budget",
];

export const KEYMAP_ACTIONS = ["model_cycle", "background"] as const;
export type KeymapAction = (typeof KEYMAP_ACTIONS)[number];
export type KeymapBinding = Record<KeymapAction, string>;

export const KEY_BINDING =
  /^(?:off|f(?:[1-9]|1[0-2])|(?:ctrl|alt)\+[a-z0-9])$/u;
export const THEME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export const CONFIG_FILE_NAME = "config.toml";

export type DeprecatedConfigKeyAction = "renamed" | "removed";

/**
 * A config key that still loads but is scheduled for removal. `renamed` keys
 * map onto `replacement`; `removed` keys are read, warned about, and ignored.
 * Keeping an entry past `removableIn` is a bug: the key may only disappear
 * together with the entry.
 */
export interface DeprecatedConfigKey {
  key: string;
  action: DeprecatedConfigKeyAction;
  replacement: string | null;
  deprecatedSince: string;
  removableIn: string;
}

/**
 * Empty until the first key is renamed or dropped. Every entry must name both
 * the release that started warning and the earliest release that may delete
 * it, so an old config keeps starting instead of failing on an unknown key.
 */
export const DEPRECATED_CONFIG_KEYS: DeprecatedConfigKey[] = [];

export interface CodepunkConfig {
  tui: {
    mode: "fullscreen" | "regular";
    theme: string;
    statusline: StatuslineSegment[];
    keymap: KeymapBinding;
    header: boolean;
    footer: boolean;
    status: boolean;
    widgets: boolean;
    output_pad: 0 | 1;
    quiet_startup: boolean | "header";
    hide_thinking: boolean;
    cache_notices: boolean;
    images: boolean;
    truecolor: boolean;
    hyperlinks: boolean;
    mermaid: "off" | "final" | "streaming";
  };
  context: {
    append: string;
    append_files: string[];
    replace_system_prompt: boolean;
    system_prompt_file: string | null;
    max_tool_output_tokens: number;
    artifact_threshold_tokens: number;
    truncation: "turn-boundary";
    compaction: CompactionMode;
    compaction_threshold: number;
    truncation_threshold: number;
    keep_recent_tokens: number;
  };
  model: {
    provider: string | null;
    id: string | null;
    thinking: ThinkingLevel;
    enabled: string[];
    fallback: string[];
    fallback_allow_cross_provider: boolean;
    credential_store: CredentialStoreMode;
  };
  plugins: {
    enabled: boolean;
  };
  tools: {
    enabled: string[];
    shell: "auto" | "bash" | "pwsh";
    search: "auto";
  };
  approval: {
    mode: ApprovalMode;
    reviewer: ReviewerMode;
    reviewer_model: string | null;
    reviewer_timeout_ms: number;
  };
  autonomy: {
    profile: AutonomyProfile;
    scoped_rules: string | null;
  };
  sandbox: {
    mode: SandboxMode;
    user_bash: "sandboxed" | "uncovered";
    network_allow: string[];
    network_deny: string[];
    network_max_requests: number | null;
    network_max_bytes: number | null;
  };
  filesystem: {
    mode: FilesystemMode;
  };
  session: {
    retention_days: number;
    retention_count: number;
    heartbeat_seconds: number;
    lease_seconds: number;
  };
  evidence: {
    retention_days: number;
    retention_count: number;
  };
  budget: {
    max_tokens: number | null;
    max_cost_usd: number | null;
    max_tool_calls: number;
    max_wall_ms: number;
  };
  memory: {
    enabled: boolean;
    max_tokens: number;
    default_scope: "user" | "project";
    auto_summary: boolean;
  };
  telemetry: {
    mode: TelemetryMode;
  };
}

export interface ConfigOverrides {
  config?: string | null;
  model?: string | null;
  provider?: string | null;
  thinking?: ThinkingLevel | null;
  /** Exact tool allowlist for this process, used by guarded child hosts. */
  tools?: readonly string[] | null;
  /** Per-process fallback chain, used by guarded child hosts. */
  fallbackModels?: readonly string[] | null;
  fallbackAllowCrossProvider?: boolean | null;
  /** Additional system-prompt text appended after the configured layer. */
  appendSystemPrompt?: string | null;
  approval?: ApprovalMode | null;
  reviewer?: ReviewerMode | null;
  reviewerModel?: string | null;
  reviewerTimeoutMs?: number | null;
  autonomy?: AutonomyProfile | null;
  scopedRules?: string | null;
  sandbox?: SandboxMode | null;
  filesystem?: FilesystemMode | null;
  /** Per-process egress allowlist, used by guarded child hosts. */
  networkAllow?: readonly string[] | null;
  /** Per-process egress deny list, used by guarded child hosts. */
  networkDeny?: readonly string[] | null;
  memory?: boolean | null;
}

export interface LoadedConfig {
  config: CodepunkConfig;
  userPath: string;
  projectPath: string;
  localPath: string;
  warnings: string[];
}

export interface TuiPreferencesUpdate {
  theme?: string;
  hideThinking?: boolean;
  header?: boolean;
  status?: boolean;
  widgets?: boolean;
  compaction?: CompactionMode;
}

export interface PermissionConfigUpdate {
  approval?: ApprovalMode;
  reviewer?: ReviewerMode;
  reviewerModel?: string | null;
  reviewerTimeoutMs?: number;
  autonomy?: AutonomyProfile;
  scopedRules?: string;
  sandbox?: SandboxMode;
  filesystem?: FilesystemMode;
  /**
   * Egress hosts the sandbox may reach. An empty array clears the allowlist
   * and restores the deny-by-default network policy.
   */
  networkAllow?: string[];
  /**
   * Egress hosts the sandbox must never reach, even when a wildcard allow
   * entry would match. An empty array clears the deny list.
   */
  networkDeny?: string[];
}

export type PermissionProfile = PermissionProfileValue;

export interface PermissionProfileSettings {
  approval: ApprovalMode;
  autonomy: AutonomyProfile;
  sandbox: SandboxMode;
  filesystem: FilesystemMode;
}

export type ApprovalClass = NonNullable<PolicyDecision["approval_class"]>;

export const APPROVAL_MODE_NAMES = APPROVAL_MODES;

export const PERMISSION_PROFILES: Readonly<
  Record<PermissionProfile, PermissionProfileSettings>
> = {
  "read-only": {
    approval: "ask",
    autonomy: "read-only",
    sandbox: "required",
    filesystem: "workspace",
  },
  standard: {
    approval: "ask",
    autonomy: "ask",
    sandbox: "required",
    filesystem: "workspace",
  },
  auto: {
    approval: "auto",
    autonomy: "ask",
    sandbox: "required",
    filesystem: "workspace",
  },
  // Explicit blanket approval for sandbox-covered asks, with no reviewer.
  // Kept separate from `auto`; MCP still needs a human decision.
  "auto-approve": {
    approval: "allow",
    autonomy: "ask",
    sandbox: "required",
    filesystem: "workspace",
  },
  "full-access": {
    approval: "allow",
    autonomy: "ask",
    sandbox: "uncovered",
    filesystem: "full",
  },
};

export type KeyType =
  | "string"
  | "string-null"
  | "boolean"
  | "number"
  | "integer"
  | "integer-or-null"
  | "boolean-or-header"
  | "string-array";

export interface KeySpec {
  type: KeyType;
  allowed?: readonly string[];
  scope?: "user" | "any";
  minimum?: number;
}

export const TOOL_NAMES = CORE_TOOL_NAMES;

interface KeyMetaOverride {
  readonly scope?: "user" | "any";
  readonly minimum?: number;
  readonly integer?: boolean;
}

const USER_SCOPED_SECTIONS = new Set([
  "plugins",
  "approval",
  "autonomy",
  "sandbox",
  "filesystem",
  "budget",
]);

const KEY_OVERRIDES: Readonly<Record<string, KeyMetaOverride>> = {
  "tui.output_pad": { integer: true },
  "context.append": { scope: "user" },
  "context.append_files": { scope: "user" },
  "context.replace_system_prompt": { scope: "user" },
  "context.system_prompt_file": { scope: "user" },
  "context.max_tool_output_tokens": { integer: true, minimum: 1 },
  "context.artifact_threshold_tokens": { integer: true, minimum: 1 },
  "context.compaction_threshold": { minimum: 0 },
  "context.truncation_threshold": { minimum: 0 },
  "context.keep_recent_tokens": { integer: true, minimum: 0 },
  "model.provider": { scope: "user" },
  "model.id": { scope: "user" },
  "model.fallback": { scope: "user" },
  "model.fallback_allow_cross_provider": { scope: "user" },
  "model.credential_store": { scope: "user" },
  "approval.reviewer_timeout_ms": { integer: true, minimum: 1_000 },
  "sandbox.network_max_requests": { integer: true, minimum: 0 },
  "sandbox.network_max_bytes": { integer: true, minimum: 0 },
  "session.retention_days": { integer: true, minimum: 0 },
  "session.retention_count": { integer: true, minimum: 0 },
  "session.heartbeat_seconds": { integer: true, minimum: 1, scope: "user" },
  "session.lease_seconds": { integer: true, minimum: 1, scope: "user" },
  "evidence.retention_days": { integer: true, minimum: 0 },
  "evidence.retention_count": { integer: true, minimum: 0 },
  "budget.max_tokens": { integer: true, minimum: 1 },
  "budget.max_cost_usd": { minimum: 0 },
  "budget.max_tool_calls": { integer: true, minimum: 1 },
  "budget.max_wall_ms": { integer: true, minimum: 1 },
  "memory.max_tokens": { integer: true, minimum: 1 },
};

type SchemaNode = {
  type?: string;
  const?: string | number | boolean;
  anyOf?: readonly SchemaNode[];
  properties?: Record<string, SchemaNode>;
};

function specFromSchemaNode(
  section: string,
  key: string,
  node: SchemaNode,
): KeySpec {
  const override = KEY_OVERRIDES[key];
  const scope: "user" | "any" =
    override?.scope ?? (USER_SCOPED_SECTIONS.has(section) ? "user" : "any");
  const minimum = override?.minimum;
  const withMeta = (base: Omit<KeySpec, "scope" | "minimum">): KeySpec => ({
    ...base,
    scope,
    ...(minimum === undefined ? {} : { minimum }),
  });

  if (node.const !== undefined) {
    return withMeta({
      type: typeof node.const === "number" ? "integer" : "string",
      allowed: [String(node.const)],
    });
  }
  if (Array.isArray(node.anyOf)) {
    const members = node.anyOf;
    if (members.every((m) => m.const !== undefined)) {
      const firstConst = members[0]?.const;
      return withMeta({
        type: typeof firstConst === "number" ? "integer" : "string",
        allowed: members.map((m) => String(m.const)),
      });
    }
    const types = new Set(members.map((m) => m.type).filter(Boolean));
    if (types.has("boolean") && members.some((m) => m.const === "header")) {
      return withMeta({ type: "boolean-or-header" });
    }
    if (types.has("string") && types.has("null")) {
      return withMeta({ type: "string-null" });
    }
    if (types.has("number") && types.has("null")) {
      // `budget.max_tokens` uses integer in TOML (nullable only via default);
      // `sandbox.network_max_*` accept explicit null or empty string.
      if (key === "budget.max_tokens") {
        return withMeta({ type: "integer" });
      }
      if (key === "budget.max_cost_usd") {
        return withMeta({ type: "number" });
      }
      return withMeta({ type: "integer-or-null" });
    }
  }
  if (node.type === "array") {
    return withMeta({ type: "string-array" });
  }
  if (node.type === "boolean") {
    return withMeta({ type: "boolean" });
  }
  if (node.type === "number") {
    return withMeta({ type: override?.integer ? "integer" : "number" });
  }
  return withMeta({ type: "string" });
}

function buildKeySpecs(): Map<string, KeySpec> {
  const specs = new Map<string, KeySpec>();
  const root = CodepunkConfigSchema as unknown as SchemaNode;
  for (const [section, sectionNode] of Object.entries(root.properties ?? {})) {
    for (const [field, fieldNode] of Object.entries(
      sectionNode.properties ?? {},
    )) {
      const key = `${section}.${field}`;
      if (key === "tui.keymap") {
        continue;
      }
      specs.set(key, specFromSchemaNode(section, key, fieldNode));
    }
  }
  return specs;
}

export const KEY_SPECS: Map<string, KeySpec> = buildKeySpecs();

export function defaultConfig(): CodepunkConfig {
  return {
    tui: {
      mode: "fullscreen",
      theme: "codepunk",
      statusline: [...DEFAULT_STATUSLINE_SEGMENTS],
      keymap: { model_cycle: "f2", background: "off" },
      header: true,
      footer: true,
      status: true,
      widgets: true,
      output_pad: 0,
      quiet_startup: true,
      hide_thinking: false,
      cache_notices: true,
      images: true,
      truecolor: true,
      hyperlinks: true,
      mermaid: "final",
    },
    context: {
      append: "",
      append_files: [],
      replace_system_prompt: false,
      system_prompt_file: null,
      max_tool_output_tokens: 8_000,
      artifact_threshold_tokens: 2_000,
      truncation: "turn-boundary",
      compaction: "auto",
      compaction_threshold: 0.8,
      truncation_threshold: 0.95,
      keep_recent_tokens: 8_000,
    },
    model: {
      provider: null,
      id: null,
      thinking: "medium",
      enabled: [],
      fallback: [],
      fallback_allow_cross_provider: false,
      credential_store: "file",
    },
    plugins: {
      enabled: false,
    },
    tools: {
      enabled: [
        "read",
        "write",
        "edit",
        "shell",
        "search",
        "lsp_query",
        "memory_search",
        "web_fetch",
        "web_search",
        "ask_user",
        "subagent",
        "plan",
        "todo",
      ],
      shell: "auto",
      search: "auto",
    },
    approval: {
      mode: "ask",
      reviewer: "off",
      reviewer_model: null,
      reviewer_timeout_ms: 20_000,
    },
    autonomy: {
      profile: "ask",
      scoped_rules: null,
    },
    sandbox: {
      mode: "required",
      user_bash: "sandboxed",
      network_allow: [],
      network_deny: [],
      network_max_requests: null,
      network_max_bytes: null,
    },
    filesystem: {
      mode: "workspace",
    },
    session: {
      retention_days: 90,
      retention_count: 100,
      heartbeat_seconds: 5,
      lease_seconds: 30,
    },
    evidence: {
      retention_days: 180,
      retention_count: 500,
    },
    budget: {
      max_tokens: null,
      max_cost_usd: null,
      max_tool_calls: 200,
      max_wall_ms: 30 * 60 * 1_000,
    },
    memory: {
      enabled: true,
      max_tokens: 800,
      default_scope: "project",
      auto_summary: true,
    },
    telemetry: {
      mode: "off",
    },
  };
}

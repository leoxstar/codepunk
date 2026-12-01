import { Type, type Static } from "typebox";
import { AutonomyProfileSchema } from "./common.ts";

const ApprovalModeSchema = Type.Union([
  Type.Literal("ask"),
  Type.Literal("deny"),
  Type.Literal("auto"),
  Type.Literal("allow"),
]);

const SandboxModeSchema = Type.Union([
  Type.Literal("required"),
  Type.Literal("uncovered"),
]);

const FilesystemModeSchema = Type.Union([
  Type.Literal("workspace"),
  Type.Literal("full"),
]);

const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

export const StatuslineSegmentSchema = Type.Union([
  Type.Literal("model"),
  Type.Literal("session"),
  Type.Literal("sandbox"),
  Type.Literal("filesystem"),
  Type.Literal("policy"),
  Type.Literal("budget"),
]);

export const CodepunkConfigSchema = Type.Object(
  {
    tui: Type.Object(
      {
        mode: Type.Union([Type.Literal("fullscreen"), Type.Literal("regular")]),
        theme: Type.String(),
        statusline: Type.Array(StatuslineSegmentSchema),
        keymap: Type.Object(
          {
            model_cycle: Type.String(),
            background: Type.String(),
          },
          { additionalProperties: false },
        ),
        header: Type.Boolean(),
        footer: Type.Boolean(),
        status: Type.Boolean(),
        widgets: Type.Boolean(),
        output_pad: Type.Union([Type.Literal(0), Type.Literal(1)]),
        quiet_startup: Type.Union([Type.Boolean(), Type.Literal("header")]),
        hide_thinking: Type.Boolean(),
        cache_notices: Type.Boolean(),
        notice_cache_misses: Type.Union([Type.Boolean(), Type.Null()]),
        notice_cache_warming: Type.Union([Type.Boolean(), Type.Null()]),
        notice_compaction_costs: Type.Union([Type.Boolean(), Type.Null()]),
        notice_reasoning_drops: Type.Union([Type.Boolean(), Type.Null()]),
        images: Type.Boolean(),
        truecolor: Type.Boolean(),
        hyperlinks: Type.Boolean(),
        mermaid: Type.Union([
          Type.Literal("off"),
          Type.Literal("final"),
          Type.Literal("streaming"),
        ]),
      },
      { additionalProperties: false },
    ),
    context: Type.Object(
      {
        append: Type.String(),
        append_files: Type.Array(Type.String()),
        replace_system_prompt: Type.Boolean(),
        system_prompt_file: Type.Union([Type.String(), Type.Null()]),
        max_tool_output_tokens: Type.Number(),
        artifact_threshold_tokens: Type.Number(),
        truncation: Type.Literal("turn-boundary"),
        compaction: Type.Union([Type.Literal("auto"), Type.Literal("manual")]),
        compaction_threshold: Type.Number(),
        truncation_threshold: Type.Number(),
        keep_recent_tokens: Type.Number(),
      },
      { additionalProperties: false },
    ),
    model: Type.Object(
      {
        provider: Type.Union([Type.String(), Type.Null()]),
        id: Type.Union([Type.String(), Type.Null()]),
        thinking: ThinkingLevelSchema,
        enabled: Type.Array(Type.String()),
        fallback: Type.Array(Type.String()),
        fallback_allow_cross_provider: Type.Boolean(),
        credential_store: Type.Union([
          Type.Literal("file"),
          Type.Literal("keychain"),
          Type.Literal("auto"),
        ]),
      },
      { additionalProperties: false },
    ),
    plugins: Type.Object(
      {
        enabled: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    tools: Type.Object(
      {
        enabled: Type.Array(Type.String()),
        shell: Type.Union([
          Type.Literal("auto"),
          Type.Literal("bash"),
          Type.Literal("pwsh"),
        ]),
        search: Type.Literal("auto"),
      },
      { additionalProperties: false },
    ),
    approval: Type.Object(
      {
        mode: ApprovalModeSchema,
        reviewer: Type.Union([Type.Literal("off"), Type.Literal("model")]),
        reviewer_model: Type.Union([Type.String(), Type.Null()]),
        reviewer_timeout_ms: Type.Number(),
      },
      { additionalProperties: false },
    ),
    autonomy: Type.Object(
      {
        profile: AutonomyProfileSchema,
        scoped_rules: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    sandbox: Type.Object(
      {
        mode: SandboxModeSchema,
        user_bash: Type.Union([
          Type.Literal("sandboxed"),
          Type.Literal("uncovered"),
        ]),
        network_allow: Type.Array(Type.String()),
        network_deny: Type.Array(Type.String()),
        network_max_requests: Type.Union([Type.Number(), Type.Null()]),
        network_max_bytes: Type.Union([Type.Number(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    filesystem: Type.Object(
      {
        mode: FilesystemModeSchema,
      },
      { additionalProperties: false },
    ),
    session: Type.Object(
      {
        retention_days: Type.Number(),
        retention_count: Type.Number(),
        heartbeat_seconds: Type.Number(),
        lease_seconds: Type.Number(),
      },
      { additionalProperties: false },
    ),
    evidence: Type.Object(
      {
        retention_days: Type.Number(),
        retention_count: Type.Number(),
      },
      { additionalProperties: false },
    ),
    budget: Type.Object(
      {
        max_tokens: Type.Union([Type.Number(), Type.Null()]),
        max_cost_usd: Type.Union([Type.Number(), Type.Null()]),
        max_tool_calls: Type.Number(),
        max_wall_ms: Type.Number(),
      },
      { additionalProperties: false },
    ),
    memory: Type.Object(
      {
        enabled: Type.Boolean(),
        max_tokens: Type.Number(),
        default_scope: Type.Union([
          Type.Literal("user"),
          Type.Literal("project"),
        ]),
        auto_summary: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    telemetry: Type.Object(
      {
        mode: Type.Union([
          Type.Literal("off"),
          Type.Literal("local"),
          Type.Literal("remote-opt-in"),
        ]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type CodepunkConfigDocument = Static<typeof CodepunkConfigSchema>;

import { Type, type Static } from "typebox";
import { ApprovalEvidenceSchema } from "./approval.ts";
import {
  AutonomyProfileSchema,
  AutonomyRuleSchema,
  DecisionSchema,
  NonEmptyStringSchema,
  Sha256Schema,
  TimestampSchema,
} from "./common.ts";
import { GoalErrorDataSchema, GoalEventDataSchema } from "./goal.ts";
import { HookEvidenceSchema } from "./hooks.ts";
import { ReviewErrorDataSchema, ReviewEventDataSchema } from "./review.ts";
import { sessionEventSchema } from "./session-base.ts";

const WorkStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
]);

export const PlanStepSchema = Type.Object(
  {
    step: NonEmptyStringSchema,
    status: WorkStatusSchema,
  },
  { additionalProperties: false },
);

export type PlanStep = Static<typeof PlanStepSchema>;

export const PlanUpdateEventSchema = sessionEventSchema(
  "plan/update",
  Type.Object(
    {
      run_id: NonEmptyStringSchema,
      steps: Type.Array(PlanStepSchema, { maxItems: 50 }),
      explanation: Type.Union([Type.String(), Type.Null()]),
      updated_at: TimestampSchema,
      sha256: Sha256Schema,
    },
    { additionalProperties: false },
  ),
);

export type PlanUpdateEvent = Static<typeof PlanUpdateEventSchema>;

export const PlanModeSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("planning"),
  Type.Literal("executing"),
]);

export type PlanMode = Static<typeof PlanModeSchema>;

export const PlanModeUpdateEventSchema = sessionEventSchema(
  "plan_mode/update",
  Type.Object(
    {
      mode: PlanModeSchema,
      plan_sha256: Type.Union([Sha256Schema, Type.Null()]),
      updated_at: TimestampSchema,
    },
    { additionalProperties: false },
  ),
);

export type PlanModeUpdateEvent = Static<typeof PlanModeUpdateEventSchema>;

export const GoalUpdateEventSchema = sessionEventSchema(
  "goal/update",
  GoalEventDataSchema,
);

export type GoalUpdateEvent = Static<typeof GoalUpdateEventSchema>;

export const GoalErrorEventSchema = sessionEventSchema(
  "goal/error",
  GoalErrorDataSchema,
);

export type GoalErrorEvent = Static<typeof GoalErrorEventSchema>;

export const ReviewResultEventSchema = sessionEventSchema(
  "review/result",
  ReviewEventDataSchema,
);

export type ReviewResultEvent = Static<typeof ReviewResultEventSchema>;

export const ReviewErrorEventSchema = sessionEventSchema(
  "review/error",
  ReviewErrorDataSchema,
);

export type ReviewErrorEvent = Static<typeof ReviewErrorEventSchema>;

export const HookResultEventSchema = sessionEventSchema(
  "hook/result",
  HookEvidenceSchema,
);

export type HookResultEvent = Static<typeof HookResultEventSchema>;

export const TodoItemSchema = Type.Object(
  {
    content: NonEmptyStringSchema,
    status: WorkStatusSchema,
  },
  { additionalProperties: false },
);

export type TodoItem = Static<typeof TodoItemSchema>;

export const TodoUpdateEventSchema = sessionEventSchema(
  "todo/update",
  Type.Object(
    {
      run_id: NonEmptyStringSchema,
      items: Type.Array(TodoItemSchema, { maxItems: 50 }),
      updated_at: TimestampSchema,
      sha256: Sha256Schema,
    },
    { additionalProperties: false },
  ),
);

export type TodoUpdateEvent = Static<typeof TodoUpdateEventSchema>;

export const AutonomyProfileEventSchema = sessionEventSchema(
  "autonomy/profile",
  Type.Object(
    {
      profile: AutonomyProfileSchema,
      source: Type.Union([
        Type.Literal("cli"),
        Type.Literal("user-config"),
        Type.Literal("default"),
      ]),
      rules_sha256: Type.Union([Sha256Schema, Type.Null()]),
      rules: Type.Array(AutonomyRuleSchema),
    },
    { additionalProperties: false },
  ),
);

export const AutonomyRevokedEventSchema = sessionEventSchema(
  "autonomy/revoked",
  Type.Object(
    {
      profile: AutonomyProfileSchema,
      reason: Type.Literal("session_end"),
    },
    { additionalProperties: false },
  ),
);

export const SubagentResultEventSchema = sessionEventSchema(
  "subagent/result",
  Type.Object(
    {
      run_id: NonEmptyStringSchema,
      parent_session_id: NonEmptyStringSchema,
      child_session_id: NonEmptyStringSchema,
      depth: Type.Integer({ minimum: 1 }),
      isolation: Type.Union([Type.Literal("worktree"), Type.Literal("shared")]),
      model: Type.Union([NonEmptyStringSchema, Type.Null()]),
      status: Type.Union([
        Type.Literal("completed"),
        Type.Literal("failed"),
        Type.Literal("stopped"),
      ]),
      summary: Type.String(),
      evidence_head: Type.Union([Sha256Schema, Type.Null()]),
      child_run_id: Type.Union([NonEmptyStringSchema, Type.Null()]),
      exit_code: Type.Union([Type.Integer(), Type.Null()]),
      error: Type.Union([Type.String(), Type.Null()]),
      profile: Type.Optional(Type.Union([NonEmptyStringSchema, Type.Null()])),
      profile_sha256: Type.Optional(Type.Union([Sha256Schema, Type.Null()])),
      worktree: Type.Optional(Type.Union([NonEmptyStringSchema, Type.Null()])),
      base_commit: Type.Optional(
        Type.Union([NonEmptyStringSchema, Type.Null()]),
      ),
      transcript_path: Type.Optional(
        Type.Union([NonEmptyStringSchema, Type.Null()]),
      ),
      changed_files: Type.Optional(
        Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
      ),
    },
    { additionalProperties: false },
  ),
);

export const PluginStartedEventSchema = sessionEventSchema(
  "plugin/started",
  Type.Object(
    {
      plugin_id: NonEmptyStringSchema,
      version: NonEmptyStringSchema,
      manifest_sha256: Sha256Schema,
      pid: Type.Integer({ minimum: 1 }),
      credential_verified: Type.Boolean(),
      started_at: TimestampSchema,
    },
    { additionalProperties: false },
  ),
);

export const PluginToolCallEventSchema = sessionEventSchema(
  "plugin/tool_call",
  Type.Object(
    {
      run_id: NonEmptyStringSchema,
      tool_call_id: NonEmptyStringSchema,
      plugin_id: NonEmptyStringSchema,
      plugin_manifest_sha256: Sha256Schema,
      executor: Type.Literal("child-host"),
      decision: DecisionSchema,
      approval: Type.Union([ApprovalEvidenceSchema, Type.Null()]),
      outcome: Type.Union([
        Type.Literal("completed"),
        Type.Literal("failed"),
        Type.Literal("denied"),
        Type.Literal("cancelled"),
      ]),
      reason: Type.Union([NonEmptyStringSchema, Type.Null()]),
    },
    { additionalProperties: false },
  ),
);

export const PluginStoppedEventSchema = sessionEventSchema(
  "plugin/stopped",
  Type.Object(
    {
      plugin_id: NonEmptyStringSchema,
      pid: Type.Integer({ minimum: 1 }),
      credential_verified: Type.Boolean(),
      reason: Type.Union([
        Type.Literal("exit"),
        Type.Literal("crash"),
        Type.Literal("timeout"),
        Type.Literal("cancel"),
        Type.Literal("shutdown"),
        Type.Literal("error"),
      ]),
      exit_code: Type.Union([Type.Integer(), Type.Null()]),
      stopped_at: TimestampSchema,
    },
    { additionalProperties: false },
  ),
);

export type AutonomyProfileEvent = Static<typeof AutonomyProfileEventSchema>;
export type AutonomyRevokedEvent = Static<typeof AutonomyRevokedEventSchema>;
export type SubagentResultEvent = Static<typeof SubagentResultEventSchema>;
export type PluginStartedEvent = Static<typeof PluginStartedEventSchema>;
export type PluginToolCallEvent = Static<typeof PluginToolCallEventSchema>;
export type PluginStoppedEvent = Static<typeof PluginStoppedEventSchema>;

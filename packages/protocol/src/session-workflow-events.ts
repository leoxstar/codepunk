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
import { EventBase } from "./session-base.ts";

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

export const PlanUpdateEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("plan/update"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        steps: Type.Array(PlanStepSchema, { maxItems: 50 }),
        explanation: Type.Union([Type.String(), Type.Null()]),
        updated_at: TimestampSchema,
        sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type PlanUpdateEvent = Static<typeof PlanUpdateEventSchema>;

export const PlanModeSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("planning"),
  Type.Literal("executing"),
]);

export type PlanMode = Static<typeof PlanModeSchema>;

export const PlanModeUpdateEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("plan_mode/update"),
    data: Type.Object(
      {
        mode: PlanModeSchema,
        plan_sha256: Type.Union([Sha256Schema, Type.Null()]),
        updated_at: TimestampSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type PlanModeUpdateEvent = Static<typeof PlanModeUpdateEventSchema>;

export const GoalUpdateEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("goal/update"),
    data: GoalEventDataSchema,
  },
  { additionalProperties: false },
);

export type GoalUpdateEvent = Static<typeof GoalUpdateEventSchema>;

export const GoalErrorEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("goal/error"),
    data: GoalErrorDataSchema,
  },
  { additionalProperties: false },
);

export type GoalErrorEvent = Static<typeof GoalErrorEventSchema>;

export const ReviewResultEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("review/result"),
    data: ReviewEventDataSchema,
  },
  { additionalProperties: false },
);

export type ReviewResultEvent = Static<typeof ReviewResultEventSchema>;

export const ReviewErrorEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("review/error"),
    data: ReviewErrorDataSchema,
  },
  { additionalProperties: false },
);

export type ReviewErrorEvent = Static<typeof ReviewErrorEventSchema>;

export const HookResultEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("hook/result"),
    data: HookEvidenceSchema,
  },
  { additionalProperties: false },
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

export const TodoUpdateEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("todo/update"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        items: Type.Array(TodoItemSchema, { maxItems: 50 }),
        updated_at: TimestampSchema,
        sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type TodoUpdateEvent = Static<typeof TodoUpdateEventSchema>;

export const AutonomyProfileEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("autonomy/profile"),
    data: Type.Object(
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
  },
  { additionalProperties: false },
);

export const AutonomyRevokedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("autonomy/revoked"),
    data: Type.Object(
      {
        profile: AutonomyProfileSchema,
        reason: Type.Literal("session_end"),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SubagentResultEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("subagent/result"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        parent_session_id: NonEmptyStringSchema,
        child_session_id: NonEmptyStringSchema,
        depth: Type.Integer({ minimum: 1 }),
        isolation: Type.Union([
          Type.Literal("worktree"),
          Type.Literal("shared"),
        ]),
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
        worktree: Type.Optional(
          Type.Union([NonEmptyStringSchema, Type.Null()]),
        ),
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
  },
  { additionalProperties: false },
);

export const PluginStartedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("plugin/started"),
    data: Type.Object(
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
  },
  { additionalProperties: false },
);

export const PluginToolCallEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("plugin/tool_call"),
    data: Type.Object(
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
  },
  { additionalProperties: false },
);

export const PluginStoppedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("plugin/stopped"),
    data: Type.Object(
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
  },
  { additionalProperties: false },
);

export type AutonomyProfileEvent = Static<typeof AutonomyProfileEventSchema>;
export type AutonomyRevokedEvent = Static<typeof AutonomyRevokedEventSchema>;
export type SubagentResultEvent = Static<typeof SubagentResultEventSchema>;
export type PluginStartedEvent = Static<typeof PluginStartedEventSchema>;
export type PluginToolCallEvent = Static<typeof PluginToolCallEventSchema>;
export type PluginStoppedEvent = Static<typeof PluginStoppedEventSchema>;

import { Type, type Static } from "typebox";
import { ApprovalAnswerSchema } from "./approval.ts";
import {
  NonEmptyStringSchema,
  Sha256Schema,
  TimestampSchema,
} from "./common.ts";
import { EventBase } from "./session-base.ts";

export const RunStartEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("run/start"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        session_id: NonEmptyStringSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const UserInputEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("user/input"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        text: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SessionForkedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("session/forked"),
    data: Type.Object(
      {
        parent_session_id: NonEmptyStringSchema,
        parent_last_seq: Type.Integer({ minimum: 0 }),
        parent_state_covers_seq: Type.Integer({ minimum: 0 }),
        parent_state_sha256: Sha256Schema,
        fork_entry_id: Type.Union([NonEmptyStringSchema, Type.Null()]),
        mode: Type.Union([Type.Literal("clone"), Type.Literal("live")]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SessionTreeEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("session/tree"),
    data: Type.Object(
      {
        action: Type.Literal("navigate"),
        from_entry_id: Type.Union([NonEmptyStringSchema, Type.Null()]),
        to_entry_id: Type.Union([NonEmptyStringSchema, Type.Null()]),
        target_entry_id: Type.Optional(NonEmptyStringSchema),
        branch_entries: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ApprovalAnswerEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("approval/answer"),
    data: ApprovalAnswerSchema,
  },
  { additionalProperties: false },
);

export const BashResultEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("bash/result"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        command: Type.String(),
        exit_code: Type.Union([Type.Integer(), Type.Null()]),
        output_sha256: Type.Union([Sha256Schema, Type.Null()]),
        cancelled: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const CommitCreatedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("commit/created"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        commit: NonEmptyStringSchema,
        previous_commit: Type.Union([NonEmptyStringSchema, Type.Null()]),
        tree: NonEmptyStringSchema,
        message_sha256: Sha256Schema,
        message_bytes: Type.Integer({ minimum: 1 }),
        files: Type.Array(Type.String()),
        stage: Type.Union([
          Type.Literal("staged"),
          Type.Literal("tracked"),
          Type.Literal("all"),
        ]),
        root: NonEmptyStringSchema,
        evidence_head: Type.Union([Sha256Schema, Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const CheckpointRestoreEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("checkpoint/restore"),
    data: Type.Object(
      {
        action: Type.Union([Type.Literal("undo"), Type.Literal("redo")]),
        checkpoint_id: NonEmptyStringSchema,
        tool_call_id: NonEmptyStringSchema,
        target: NonEmptyStringSchema,
        from_sha256: Sha256Schema,
        to_sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ContextSourceSchema = Type.Object(
  {
    rank: Type.Integer({ minimum: 1 }),
    kind: Type.Union([
      Type.Literal("user-instructions"),
      Type.Literal("project-instructions"),
      Type.Literal("append"),
    ]),
    source: NonEmptyStringSchema,
    sha256: Sha256Schema,
    bytes: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type ContextSource = Static<typeof ContextSourceSchema>;

export const ContextLoadedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("context/loaded"),
    data: Type.Object(
      {
        sources: Type.Array(ContextSourceSchema),
        warnings: Type.Array(Type.String()),
        total_bytes: Type.Integer({ minimum: 0 }),
        truncated: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const TrustDecisionEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("trust/decision"),
    data: Type.Object(
      {
        cwd: NonEmptyStringSchema,
        root: NonEmptyStringSchema,
        decision: Type.Union([
          Type.Literal("trusted"),
          Type.Literal("untrusted"),
        ]),
        mode: Type.Optional(
          Type.Union([
            Type.Literal("all"),
            Type.Literal("custom"),
            Type.Literal("none"),
          ]),
        ),
        source: Type.Union([
          Type.Literal("flag"),
          Type.Literal("saved"),
          Type.Literal("prompt"),
          Type.Literal("default"),
          Type.Literal("no-resources"),
        ]),
        resources: Type.Array(Type.String()),
        skipped: Type.Array(Type.String()),
        grants: Type.Optional(
          Type.Object(
            {
              config: Type.Boolean(),
              policy: Type.Boolean(),
              skills: Type.Boolean(),
              instructions: Type.Boolean(),
            },
            { additionalProperties: false },
          ),
        ),
        available: Type.Optional(
          Type.Array(
            Type.Union([
              Type.Literal("config"),
              Type.Literal("policy"),
              Type.Literal("skills"),
              Type.Literal("instructions"),
            ]),
          ),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type TrustDecisionEvent = Static<typeof TrustDecisionEventSchema>;

export const CompactionDecisionEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("compaction/decision"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        reason: Type.Union([
          Type.Literal("manual"),
          Type.Literal("threshold"),
          Type.Literal("overflow"),
        ]),
        cancelled: Type.Boolean(),
        entries: Type.Integer({ minimum: 0 }),
        keep_recent_tokens: Type.Integer({ minimum: 0 }),
        evidence_head: Type.Union([Sha256Schema, Type.Null()]),
        failure: Type.Optional(Type.String()),
        checkpoint: Type.Optional(
          Type.Object(
            {
              compaction_entry_id: NonEmptyStringSchema,
              first_kept_entry_id: NonEmptyStringSchema,
              summary_sha256: Sha256Schema,
              summary_bytes: Type.Integer({ minimum: 0 }),
              tokens_before: Type.Integer({ minimum: 0 }),
              messages_before: Type.Integer({ minimum: 0 }),
              messages_after: Type.Integer({ minimum: 0 }),
              model: Type.Union([NonEmptyStringSchema, Type.Null()]),
              loadout_sha256: Type.Union([Sha256Schema, Type.Null()]),
              tool_names: Type.Array(NonEmptyStringSchema),
              usage: Type.Optional(
                Type.Object(
                  {
                    input_tokens: Type.Integer({ minimum: 0 }),
                    output_tokens: Type.Integer({ minimum: 0 }),
                    cache_read_tokens: Type.Integer({ minimum: 0 }),
                    cache_write_tokens: Type.Integer({ minimum: 0 }),
                    total_tokens: Type.Integer({ minimum: 0 }),
                    cost_total: Type.Number({ minimum: 0 }),
                  },
                  { additionalProperties: false },
                ),
              ),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RunEndEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("run/end"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        state: Type.Union([
          Type.Literal("settled"),
          Type.Literal("failed"),
          Type.Literal("aborted"),
          Type.Literal("cancelled"),
        ]),
        termination: Type.Union([Type.String(), Type.Null()]),
        evidence_head: Type.Union([Sha256Schema, Type.Null()]),
        actor: Type.String(),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SignOffEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("verdict/sign_off"),
    data: Type.Object(
      {
        sign_off_id: NonEmptyStringSchema,
        previous_sign_off_id: Type.Union([Type.String(), Type.Null()]),
        run_id: NonEmptyStringSchema,
        evidence_head: Sha256Schema,
        signed_verdict: Type.Union([
          Type.Literal("complete"),
          Type.Literal("incomplete"),
        ]),
        channel: Type.Union([Type.Literal("tui"), Type.Literal("cli")]),
        actor: Type.String(),
        signed_at: TimestampSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const MemoryWriteEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("memory/write"),
    data: Type.Object(
      {
        scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
        action: Type.Union([
          Type.Literal("add"),
          Type.Literal("edit"),
          Type.Literal("delete"),
          Type.Literal("archive"),
          Type.Literal("reject"),
        ]),
        memory_id: Type.Union([Type.String(), Type.Null()]),
        content_sha256: Type.Union([Sha256Schema, Type.Null()]),
        source_refs: Type.Array(Type.String()),
        reason: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const MemoryRetrieveEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("memory/retrieve"),
    data: Type.Object(
      {
        ids: Type.Array(Type.String()),
        hashes: Type.Array(Sha256Schema),
        cap: Type.Integer({ minimum: 0 }),
        truncated: Type.Boolean(),
        digest_sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type RunStartEvent = Static<typeof RunStartEventSchema>;
export type UserInputEvent = Static<typeof UserInputEventSchema>;
export type SessionForkedEvent = Static<typeof SessionForkedEventSchema>;
export type SessionTreeEvent = Static<typeof SessionTreeEventSchema>;
export type ApprovalAnswerEvent = Static<typeof ApprovalAnswerEventSchema>;
export type BashResultEvent = Static<typeof BashResultEventSchema>;
export type CommitCreatedEvent = Static<typeof CommitCreatedEventSchema>;
export type CheckpointRestoreEvent = Static<
  typeof CheckpointRestoreEventSchema
>;
export type ContextLoadedEvent = Static<typeof ContextLoadedEventSchema>;
export type CompactionDecisionEvent = Static<
  typeof CompactionDecisionEventSchema
>;
export type RunEndEvent = Static<typeof RunEndEventSchema>;
export type SignOffEvent = Static<typeof SignOffEventSchema>;
export type MemoryWriteEvent = Static<typeof MemoryWriteEventSchema>;
export type MemoryRetrieveEvent = Static<typeof MemoryRetrieveEventSchema>;

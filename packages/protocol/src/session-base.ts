import { Type, type Static, type TSchema } from "typebox";
import { NonEmptyStringSchema, TimestampSchema } from "./common.ts";

export const SessionHeaderSchema = Type.Object(
  {
    type: Type.Literal("codepunk/session"),
    version: Type.Literal(1),
    id: NonEmptyStringSchema,
    project_id: NonEmptyStringSchema,
    cwd: NonEmptyStringSchema,
    created_at: TimestampSchema,
    pi_version: Type.String(),
    model: Type.Union([Type.String(), Type.Null()]),
    parent_session_id: Type.Optional(NonEmptyStringSchema),
    fork_entry_id: Type.Optional(NonEmptyStringSchema),
  },
  { additionalProperties: false },
);

export type SessionHeader = Static<typeof SessionHeaderSchema>;

const EventBase = {
  type: Type.Literal("codepunk/event"),
  version: Type.Literal(1),
  seq: Type.Integer({ minimum: 1 }),
  at: TimestampSchema,
};

export function sessionEventSchema<const K extends string, T extends TSchema>(
  kind: K,
  data: T,
) {
  return Type.Object(
    {
      ...EventBase,
      kind: Type.Literal(kind),
      data,
    },
    { additionalProperties: false },
  );
}

export const SessionMetaSchema = Type.Object(
  {
    version: Type.Literal(1),
    updated_at: TimestampSchema,
    title: Type.Union([Type.String(), Type.Null()]),
    pinned: Type.Boolean(),
    decision_ref: Type.Union([Type.String(), Type.Null()]),
    log_seq: Type.Integer({ minimum: 0 }),
    state_covers_seq: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type SessionMeta = Static<typeof SessionMetaSchema>;

export const AgentStateSchema = Type.Object(
  {
    version: Type.Literal(1),
    session_version: Type.Integer({ minimum: 0 }),
    pi_version: Type.String(),
    session_id: NonEmptyStringSchema,
    saved_at: TimestampSchema,
    header: Type.Unknown(),
    branch: Type.Array(Type.Unknown()),
    entries: Type.Optional(Type.Array(Type.Unknown())),
    leaf_id: Type.Optional(Type.Union([NonEmptyStringSchema, Type.Null()])),
  },
  { additionalProperties: false },
);

export type AgentState = Static<typeof AgentStateSchema>;

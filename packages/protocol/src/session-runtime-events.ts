import { Type, type Static } from "typebox";
import {
  BudgetExceededSchema,
  DecisionSchema,
  NonEmptyStringSchema,
  Sha256Schema,
} from "./common.ts";
import { EventBase } from "./session-base.ts";

export const ModelChangeEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("model/change"),
    data: Type.Object(
      {
        previous: Type.Union([Type.String(), Type.Null()]),
        model: NonEmptyStringSchema,
        thinking: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ModelUsageEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("model/usage"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        provider: NonEmptyStringSchema,
        model: NonEmptyStringSchema,
        input_tokens: Type.Integer({ minimum: 0 }),
        output_tokens: Type.Integer({ minimum: 0 }),
        cache_read_tokens: Type.Integer({ minimum: 0 }),
        cache_write_tokens: Type.Integer({ minimum: 0 }),
        total_tokens: Type.Integer({ minimum: 0 }),
        cost_total: Type.Number({ minimum: 0 }),
        stop_reason: Type.String(),
        source: Type.Optional(
          Type.Union([Type.Literal("assistant"), Type.Literal("summary")]),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ModelFallbackEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("model/fallback"),
    data: Type.Object(
      {
        from: NonEmptyStringSchema,
        to: Type.Union([NonEmptyStringSchema, Type.Null()]),
        reason: Type.Literal("error"),
        stop_reason: Type.Union([Type.String(), Type.Null()]),
        attempted: Type.Array(NonEmptyStringSchema),
        exhausted: Type.Boolean(),
        chain_sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ModelRetryStartEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("model/retry_start"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        model: Type.Union([NonEmptyStringSchema, Type.Null()]),
        attempt: Type.Integer({ minimum: 1 }),
        max_attempts: Type.Integer({ minimum: 1 }),
        delay_ms: Type.Integer({ minimum: 0 }),
        error_sha256: Sha256Schema,
        error_preview: Type.String({ maxLength: 512 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ModelRetryEndEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("model/retry_end"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        model: Type.Union([NonEmptyStringSchema, Type.Null()]),
        attempt: Type.Integer({ minimum: 1 }),
        success: Type.Boolean(),
        final_error_sha256: Type.Union([Sha256Schema, Type.Null()]),
        final_error_preview: Type.Union([
          Type.String({ maxLength: 512 }),
          Type.Null(),
        ]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const BudgetExceededEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("budget/exceeded"),
    data: BudgetExceededSchema,
  },
  { additionalProperties: false },
);

export const LoopGuardEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("loop_guard"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        tool: NonEmptyStringSchema,
        canonical_argv: Type.Array(NonEmptyStringSchema, { minItems: 1 }),
        cwd: NonEmptyStringSchema,
        repeat_count: Type.Integer({ minimum: 1 }),
        threshold: Type.Integer({ minimum: 1 }),
        decision: DecisionSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const NetworkLimitSchema = Type.Object(
  {
    max_requests: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    max_bytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  },
  { additionalProperties: false },
);

export type NetworkLimit = Static<typeof NetworkLimitSchema>;

export const NetworkRequestEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("network/request"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        domain: NonEmptyStringSchema,
        requests: Type.Integer({ minimum: 0 }),
        bytes: Type.Integer({ minimum: 0 }),
        limit: NetworkLimitSchema,
        decision: DecisionSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const NetworkRedirectEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("network/redirect"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        from: NonEmptyStringSchema,
        to: NonEmptyStringSchema,
        status: Type.Integer({ minimum: 300, maximum: 399 }),
        decision: DecisionSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const NetworkRejectedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("network/rejected"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        domain: NonEmptyStringSchema,
        reason: NonEmptyStringSchema,
        limit: NetworkLimitSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ContextRequestEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("context/request"),
    data: Type.Object(
      {
        run_id: NonEmptyStringSchema,
        request_id: NonEmptyStringSchema,
        message_ids: Type.Array(NonEmptyStringSchema),
        omitted: Type.Object(
          {
            ids: Type.Array(NonEmptyStringSchema),
            ranges: Type.Array(
              Type.Object(
                {
                  start: Type.Integer({ minimum: 0 }),
                  end: Type.Integer({ minimum: 0 }),
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        truncation_sha256: Sha256Schema,
        provider: NonEmptyStringSchema,
        model: NonEmptyStringSchema,
        token_estimate: Type.Integer({ minimum: 0 }),
        compaction_id: Type.Union([NonEmptyStringSchema, Type.Null()]),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const McpServerStartEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("mcp/server_start"),
    data: Type.Object(
      {
        server: NonEmptyStringSchema,
        command_sha256: Sha256Schema,
        pid: Type.Integer({ minimum: 0 }),
        transport: Type.Union([Type.Literal("stdio"), Type.Literal("http")]),
        coverage: Type.Literal("uncovered"),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SkillLoadedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("skill/loaded"),
    data: Type.Object(
      {
        skills: Type.Array(
          Type.Object(
            {
              name: NonEmptyStringSchema,
              scope: Type.Union([
                Type.Literal("user"),
                Type.Literal("project"),
              ]),
              sha256: Sha256Schema,
              bytes: Type.Integer({ minimum: 0 }),
            },
            { additionalProperties: false },
          ),
        ),
        block_sha256: Sha256Schema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const SkillInvokedEventSchema = Type.Object(
  {
    ...EventBase,
    kind: Type.Literal("skill/invoked"),
    data: Type.Object(
      {
        name: NonEmptyStringSchema,
        scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
        sha256: Sha256Schema,
        bytes: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type ModelChangeEvent = Static<typeof ModelChangeEventSchema>;
export type ModelUsageEvent = Static<typeof ModelUsageEventSchema>;
export type ModelFallbackEvent = Static<typeof ModelFallbackEventSchema>;
export type ModelRetryStartEvent = Static<typeof ModelRetryStartEventSchema>;
export type ModelRetryEndEvent = Static<typeof ModelRetryEndEventSchema>;
export type BudgetExceededEvent = Static<typeof BudgetExceededEventSchema>;
export type LoopGuardEvent = Static<typeof LoopGuardEventSchema>;
export type NetworkRequestEvent = Static<typeof NetworkRequestEventSchema>;
export type NetworkRedirectEvent = Static<typeof NetworkRedirectEventSchema>;
export type NetworkRejectedEvent = Static<typeof NetworkRejectedEventSchema>;
export type ContextRequestEvent = Static<typeof ContextRequestEventSchema>;
export type McpServerStartEvent = Static<typeof McpServerStartEventSchema>;
export type SkillLoadedEvent = Static<typeof SkillLoadedEventSchema>;
export type SkillInvokedEvent = Static<typeof SkillInvokedEventSchema>;

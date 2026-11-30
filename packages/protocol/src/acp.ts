import { Type, type Static } from "typebox";
import { SCHEMA_VERSIONS } from "./constants.ts";
import {
  DAEMON_METHODS,
  DAEMON_SCOPES,
  DAEMON_WRITE_LEASE_TTL_MS,
  DaemonControlEventSchema,
  DaemonSessionIdSchema,
  DaemonWriterLeaseSchema,
} from "./daemon.ts";

export const ACP_PROTOCOL_VERSION = SCHEMA_VERSIONS.acp;
export const ACP_REQUEST_MAX_BYTES = 64 * 1024;
export const ACP_RESPONSE_MAX_BYTES = 1024 * 1024;
export const ACP_METHODS = [
  "initialize",
  "session/new",
  "session/load",
  "session/set_model",
  "session/set_mode",
  "session/prompt",
  "session/cancel",
] as const;

export const ACP_MODE_IDS = ["ask", "plan", "read-only"] as const;

export const AcpModeIdSchema = Type.Union([
  Type.Literal("ask"),
  Type.Literal("plan"),
  Type.Literal("read-only"),
]);

export type AcpModeId = Static<typeof AcpModeIdSchema>;

export const ACP_PERMISSION_OPTION_IDS = [
  "allow_once",
  "allow_session",
  "reject_once",
] as const;

export const AcpPermissionOptionIdSchema = Type.Union([
  Type.Literal("allow_once"),
  Type.Literal("allow_session"),
  Type.Literal("reject_once"),
]);

export type AcpPermissionOptionId = Static<typeof AcpPermissionOptionIdSchema>;

const AcpMetaSchema = Type.Optional(
  Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
);

const IdSchema = Type.Union([
  Type.String({ minLength: 1, maxLength: 128 }),
  Type.Integer(),
]);
const IdOrNullSchema = Type.Union([IdSchema, Type.Null()]);
const AcpMethodSchema = Type.Union(
  ACP_METHODS.map((method) => Type.Literal(method)),
);

export const AcpErrorCodeSchema = Type.Union([
  Type.Literal(-32700),
  Type.Literal(-32600),
  Type.Literal(-32601),
  Type.Literal(-32602),
  Type.Literal(-32603),
  Type.Literal(49001),
  Type.Literal(49002),
  Type.Literal(49003),
  Type.Literal(49004),
  Type.Literal(49005),
  Type.Literal(49006),
  Type.Literal(49007),
]);

export type AcpErrorCode = Static<typeof AcpErrorCodeSchema>;

export const ACP_ERROR_MESSAGES = {
  "-32700": "ACP request is not valid JSON",
  "-32600": "ACP request is not a valid JSON-RPC 2.0 request",
  "-32601": "ACP method is not supported",
  "-32602": "ACP params are invalid",
  "-32603": "ACP request exceeded the size limit",
  49001: "ACP scope is denied",
  49002: "ACP writer lease conflict",
  49003: "ACP approval nonce does not match",
  49004: "ACP response exceeded the size limit",
  49005: "ACP session was not found",
  49006: "ACP backend failed",
  49007: "ACP run was cancelled",
} as const;

const ReasonSchema = Type.String({ minLength: 1, maxLength: 2_000 });

export const AcpPromptTextBlockSchema = Type.Object(
  {
    type: Type.Literal("text"),
    text: Type.String({ minLength: 1, maxLength: 32_000 }),
  },
  { additionalProperties: true },
);

export const AcpPromptResourceLinkBlockSchema = Type.Object(
  {
    type: Type.Literal("resource_link"),
    uri: Type.String({ minLength: 1, maxLength: 2_048 }),
    name: Type.Optional(Type.String({ maxLength: 512 })),
    description: Type.Optional(Type.String({ maxLength: 2_000 })),
  },
  { additionalProperties: true },
);

export const AcpPromptEmbeddedResourceBlockSchema = Type.Object(
  {
    type: Type.Literal("resource"),
    resource: Type.Object(
      {
        uri: Type.String({ minLength: 1, maxLength: 2_048 }),
        text: Type.Optional(Type.String({ maxLength: 32_000 })),
        mimeType: Type.Optional(Type.String({ maxLength: 256 })),
      },
      { additionalProperties: true },
    ),
  },
  { additionalProperties: true },
);

export const AcpPromptImageBlockSchema = Type.Object(
  {
    type: Type.Literal("image"),
    data: Type.Optional(Type.String({ maxLength: 64_000 })),
    mimeType: Type.Optional(Type.String({ maxLength: 256 })),
    uri: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  },
  { additionalProperties: true },
);

export const AcpPromptBlockSchema = Type.Union([
  AcpPromptTextBlockSchema,
  AcpPromptResourceLinkBlockSchema,
  AcpPromptEmbeddedResourceBlockSchema,
  AcpPromptImageBlockSchema,
]);

export type AcpPromptBlock = Static<typeof AcpPromptBlockSchema>;

export const AcpInitializeParamsSchema = Type.Union([
  Type.Object(
    {
      protocolVersion: Type.Literal(ACP_PROTOCOL_VERSION),
      scopes: Type.Array(
        Type.Union(DAEMON_SCOPES.map((scope) => Type.Literal(scope))),
        { uniqueItems: true },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      protocolVersion: Type.Optional(
        Type.Union([Type.Literal(ACP_PROTOCOL_VERSION), Type.Literal(2)]),
      ),
      info: Type.Optional(
        Type.Object(
          {
            name: Type.String({ minLength: 1, maxLength: 128 }),
            title: Type.Optional(Type.String({ maxLength: 256 })),
            version: Type.Optional(Type.String({ maxLength: 128 })),
          },
          { additionalProperties: true },
        ),
      ),
      capabilities: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      session: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      clientCapabilities: Type.Optional(
        Type.Record(Type.String(), Type.Unknown()),
      ),
      clientInfo: Type.Optional(
        Type.Object(
          {
            name: Type.String({ minLength: 1, maxLength: 128 }),
            title: Type.Optional(Type.String({ maxLength: 256 })),
            version: Type.Optional(Type.String({ maxLength: 128 })),
          },
          { additionalProperties: true },
        ),
      ),
      _meta: AcpMetaSchema,
    },
    { additionalProperties: false },
  ),
]);

export const AcpSessionNewParamsSchema = Type.Union([
  Type.Object(
    {
      scopes: Type.Array(
        Type.Union(DAEMON_SCOPES.map((scope) => Type.Literal(scope))),
        { uniqueItems: true },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096 })),
      mcpServers: Type.Optional(Type.Array(Type.Unknown())),
      _meta: AcpMetaSchema,
    },
    { additionalProperties: false },
  ),
]);

export const AcpSessionLoadParamsSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4_096 })),
    mcpServers: Type.Optional(Type.Array(Type.Unknown())),
    _meta: AcpMetaSchema,
  },
  { additionalProperties: false },
);

export const AcpSessionPromptParamsSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    prompt: Type.Union([
      Type.String({ minLength: 1, maxLength: 32_000 }),
      Type.Array(AcpPromptBlockSchema, { minItems: 1, maxItems: 64 }),
    ]),
    reason: Type.Optional(ReasonSchema),
    _meta: AcpMetaSchema,
  },
  { additionalProperties: false },
);

export const AcpSessionCancelParamsSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    reason: Type.Optional(ReasonSchema),
    _meta: AcpMetaSchema,
  },
  { additionalProperties: false },
);

export const AcpSetModelParamsSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    modelId: Type.String({ minLength: 1, maxLength: 256 }),
    _meta: AcpMetaSchema,
  },
  { additionalProperties: false },
);

export const AcpSetModeParamsSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    modeId: AcpModeIdSchema,
    _meta: AcpMetaSchema,
  },
  { additionalProperties: false },
);

const AcpRequestBase = {
  jsonrpc: Type.Literal("2.0"),
  id: IdSchema,
  // T3 Code injects distributed-tracing fields into every request.
  traceId: Type.Optional(Type.String()),
  spanId: Type.Optional(Type.String()),
  sampled: Type.Optional(Type.Boolean()),
};

export const AcpInitializeRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("initialize"),
    params: Type.Optional(AcpInitializeParamsSchema),
  },
  { additionalProperties: false },
);

export const AcpSessionNewRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("session/new"),
    params: Type.Optional(AcpSessionNewParamsSchema),
  },
  { additionalProperties: false },
);

export const AcpSessionLoadRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("session/load"),
    params: AcpSessionLoadParamsSchema,
  },
  { additionalProperties: false },
);

export const AcpSetModelRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("session/set_model"),
    params: AcpSetModelParamsSchema,
  },
  { additionalProperties: false },
);

export const AcpSetModeRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("session/set_mode"),
    params: AcpSetModeParamsSchema,
  },
  { additionalProperties: false },
);

export const AcpSessionPromptRequestSchema = Type.Object(
  {
    ...AcpRequestBase,
    method: Type.Literal("session/prompt"),
    params: AcpSessionPromptParamsSchema,
  },
  { additionalProperties: false },
);

export const AcpSessionCancelRequestSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: Type.Optional(IdSchema),
    traceId: Type.Optional(Type.String()),
    spanId: Type.Optional(Type.String()),
    sampled: Type.Optional(Type.Boolean()),
    method: Type.Literal("session/cancel"),
    params: AcpSessionCancelParamsSchema,
  },
  { additionalProperties: false },
);

export const AcpRequestSchema = Type.Union([
  AcpInitializeRequestSchema,
  AcpSessionNewRequestSchema,
  AcpSessionLoadRequestSchema,
  AcpSetModelRequestSchema,
  AcpSetModeRequestSchema,
  AcpSessionPromptRequestSchema,
  AcpSessionCancelRequestSchema,
]);

export type AcpRequest = Static<typeof AcpRequestSchema>;

export const AcpInitializeResultSchema = Type.Object(
  {
    protocolVersion: Type.Literal(ACP_PROTOCOL_VERSION),
    methods: Type.Array(AcpMethodSchema),
    scopes: Type.Array(
      Type.Union(DAEMON_SCOPES.map((scope) => Type.Literal(scope))),
    ),
    methodScopes: Type.Record(
      Type.Union(DAEMON_METHODS.map((method) => Type.Literal(method))),
      Type.Union(DAEMON_SCOPES.map((scope) => Type.Literal(scope))),
    ),
    writerLeaseTtlMs: Type.Literal(DAEMON_WRITE_LEASE_TTL_MS),
    compatibility: Type.Literal(
      "ACP v1 wraps additive daemon v1 control; JSON-RPC errors are ACP-only",
    ),
  },
  { additionalProperties: false },
);

export const AcpStandardInitializeResultSchema = Type.Object(
  {
    protocolVersion: Type.Literal(ACP_PROTOCOL_VERSION),
    agentCapabilities: Type.Object(
      {
        loadSession: Type.Boolean(),
        promptCapabilities: Type.Object(
          {
            embeddedContext: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    agentInfo: Type.Object(
      {
        name: Type.String({ minLength: 1, maxLength: 64 }),
        title: Type.String({ minLength: 1, maxLength: 128 }),
        version: Type.String({ minLength: 1, maxLength: 64 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const AcpSessionNewResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    scopes: Type.Array(
      Type.Union(DAEMON_SCOPES.map((scope) => Type.Literal(scope))),
      { uniqueItems: true },
    ),
    writerLease: DaemonWriterLeaseSchema,
  },
  { additionalProperties: false },
);

export const AcpSessionModeInfoSchema = Type.Object(
  {
    id: AcpModeIdSchema,
    name: Type.String({ minLength: 1, maxLength: 128 }),
    description: Type.Optional(Type.String({ maxLength: 1024 })),
  },
  { additionalProperties: false },
);

export const AcpSessionModeStateSchema = Type.Object(
  {
    availableModes: Type.Array(AcpSessionModeInfoSchema, { maxItems: 32 }),
    currentModeId: AcpModeIdSchema,
  },
  { additionalProperties: false },
);

export const AcpModelInfoSchema = Type.Object(
  {
    modelId: Type.String({ minLength: 1, maxLength: 256 }),
    name: Type.String({ minLength: 1, maxLength: 256 }),
    description: Type.Optional(Type.String({ maxLength: 1024 })),
  },
  { additionalProperties: false },
);

export const AcpSessionModelStateSchema = Type.Object(
  {
    availableModels: Type.Array(AcpModelInfoSchema, { maxItems: 256 }),
    currentModelId: Type.Union([
      Type.String({ minLength: 1, maxLength: 256 }),
      Type.Null(),
    ]),
  },
  { additionalProperties: false },
);

export const AcpStandardSessionResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    models: Type.Optional(AcpSessionModelStateSchema),
    modes: Type.Optional(AcpSessionModeStateSchema),
  },
  { additionalProperties: false },
);

export const AcpStandardSessionWithModelsResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    models: AcpSessionModelStateSchema,
    modes: Type.Optional(AcpSessionModeStateSchema),
  },
  { additionalProperties: false },
);

export const AcpSetModelResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    modelId: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const AcpSetModeResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    modeId: AcpModeIdSchema,
  },
  { additionalProperties: false },
);

export const AcpControlResultSchema = Type.Object(
  {
    sessionId: DaemonSessionIdSchema,
    runId: Type.String({ minLength: 1, maxLength: 128 }),
    events: Type.Array(DaemonControlEventSchema),
    writerLease: DaemonWriterLeaseSchema,
  },
  { additionalProperties: false },
);

export const AcpStandardPromptResultSchema = Type.Object(
  {
    stopReason: Type.Union([
      Type.Literal("end_turn"),
      Type.Literal("cancelled"),
    ]),
    sessionId: DaemonSessionIdSchema,
    runId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  },
  { additionalProperties: false },
);

export const AcpResultSchema = Type.Union([
  AcpInitializeResultSchema,
  AcpStandardInitializeResultSchema,
  AcpSessionNewResultSchema,
  AcpStandardSessionResultSchema,
  AcpStandardSessionWithModelsResultSchema,
  AcpSetModelResultSchema,
  AcpSetModeResultSchema,
  AcpControlResultSchema,
  AcpStandardPromptResultSchema,
]);

export type AcpInitializeResult = Static<typeof AcpInitializeResultSchema>;
export type AcpStandardInitializeResult = Static<
  typeof AcpStandardInitializeResultSchema
>;
export type AcpSessionNewResult = Static<typeof AcpSessionNewResultSchema>;
export type AcpSessionModeInfo = Static<typeof AcpSessionModeInfoSchema>;
export type AcpSessionModeState = Static<typeof AcpSessionModeStateSchema>;
export type AcpStandardSessionResult = Static<
  typeof AcpStandardSessionResultSchema
>;
export type AcpModelInfo = Static<typeof AcpModelInfoSchema>;
export type AcpSessionModelState = Static<typeof AcpSessionModelStateSchema>;
export type AcpStandardSessionWithModelsResult = Static<
  typeof AcpStandardSessionWithModelsResultSchema
>;
export type AcpSetModeResult = Static<typeof AcpSetModeResultSchema>;
export type AcpControlResult = Static<typeof AcpControlResultSchema>;
export type AcpStandardPromptResult = Static<
  typeof AcpStandardPromptResultSchema
>;

export const AcpSuccessResponseSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: IdSchema,
    result: AcpResultSchema,
  },
  { additionalProperties: false },
);

export const AcpErrorResponseSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: IdOrNullSchema,
    error: Type.Object(
      {
        code: AcpErrorCodeSchema,
        message: Type.String({ minLength: 1, maxLength: 512 }),
        data: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const AcpResponseSchema = Type.Union([
  AcpSuccessResponseSchema,
  AcpErrorResponseSchema,
]);

export type AcpResponse = Static<typeof AcpResponseSchema>;

export const AcpPermissionOptionKindSchema = Type.Union([
  Type.Literal("allow_once"),
  Type.Literal("allow_always"),
  Type.Literal("reject_once"),
  Type.Literal("reject_always"),
]);

export type AcpPermissionOptionKind = Static<
  typeof AcpPermissionOptionKindSchema
>;

export const AcpPermissionOptionSchema = Type.Object(
  {
    optionId: AcpPermissionOptionIdSchema,
    name: Type.String({ minLength: 1, maxLength: 256 }),
    kind: AcpPermissionOptionKindSchema,
  },
  { additionalProperties: false },
);

export type AcpPermissionOption = Static<typeof AcpPermissionOptionSchema>;

export const AcpToolCallLocationSchema = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: 4_096 }),
    line: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

export const AcpToolCallContentSchema = Type.Object(
  {
    type: Type.Literal("content"),
    content: Type.Object(
      {
        type: Type.Literal("text"),
        text: Type.String({ maxLength: 64_000 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const AcpToolCallKindSchema = Type.Union([
  Type.Literal("read"),
  Type.Literal("edit"),
  Type.Literal("delete"),
  Type.Literal("move"),
  Type.Literal("search"),
  Type.Literal("execute"),
  Type.Literal("think"),
  Type.Literal("fetch"),
  Type.Literal("other"),
]);

export type AcpToolCallKind = Static<typeof AcpToolCallKindSchema>;

export const AcpToolCallStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("failed"),
]);

export type AcpToolCallStatus = Static<typeof AcpToolCallStatusSchema>;

export const AcpRequestPermissionRequestSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    id: IdSchema,
    method: Type.Literal("session/request_permission"),
    params: Type.Object(
      {
        sessionId: DaemonSessionIdSchema,
        toolCall: Type.Object(
          {
            toolCallId: Type.String({ minLength: 1, maxLength: 256 }),
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
            kind: Type.Optional(AcpToolCallKindSchema),
            status: Type.Optional(AcpToolCallStatusSchema),
            rawInput: Type.Optional(Type.Unknown()),
            locations: Type.Optional(Type.Array(AcpToolCallLocationSchema)),
            content: Type.Optional(Type.Array(AcpToolCallContentSchema)),
          },
          { additionalProperties: false },
        ),
        options: Type.Array(AcpPermissionOptionSchema, {
          minItems: 1,
          maxItems: 16,
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type AcpRequestPermissionRequest = Static<
  typeof AcpRequestPermissionRequestSchema
>;

export const AcpPermissionOutcomeSchema = Type.Union([
  Type.Object(
    {
      outcome: Type.Literal("selected"),
      optionId: Type.String({ minLength: 1, maxLength: 128 }),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      outcome: Type.Literal("cancelled"),
    },
    { additionalProperties: true },
  ),
]);

export type AcpPermissionOutcome = Static<typeof AcpPermissionOutcomeSchema>;

export const AcpEventNotificationSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    method: Type.Literal("session/event"),
    params: Type.Object(
      {
        sessionId: DaemonSessionIdSchema,
        event: DaemonControlEventSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

const AcpTextContentBlockSchema = Type.Object(
  {
    type: Type.Literal("text"),
    text: Type.String({ maxLength: 64_000 }),
  },
  { additionalProperties: false },
);

export const AcpSessionUpdateSchema = Type.Union([
  Type.Object(
    {
      sessionUpdate: Type.Literal("agent_message_chunk"),
      messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      content: AcpTextContentBlockSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessionUpdate: Type.Literal("user_message_chunk"),
      messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      content: AcpTextContentBlockSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessionUpdate: Type.Literal("agent_thought_chunk"),
      messageId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      content: AcpTextContentBlockSchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessionUpdate: Type.Literal("tool_call"),
      toolCallId: Type.String({ minLength: 1, maxLength: 256 }),
      title: Type.String({ minLength: 1, maxLength: 512 }),
      kind: Type.Optional(AcpToolCallKindSchema),
      status: Type.Optional(AcpToolCallStatusSchema),
      rawInput: Type.Optional(Type.Unknown()),
      locations: Type.Optional(Type.Array(AcpToolCallLocationSchema)),
      content: Type.Optional(Type.Array(AcpToolCallContentSchema)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessionUpdate: Type.Literal("tool_call_update"),
      toolCallId: Type.String({ minLength: 1, maxLength: 256 }),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      kind: Type.Optional(AcpToolCallKindSchema),
      status: Type.Optional(AcpToolCallStatusSchema),
      rawInput: Type.Optional(Type.Unknown()),
      rawOutput: Type.Optional(Type.Unknown()),
      locations: Type.Optional(Type.Array(AcpToolCallLocationSchema)),
      content: Type.Optional(Type.Array(AcpToolCallContentSchema)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sessionUpdate: Type.Literal("current_mode_update"),
      currentModeId: AcpModeIdSchema,
    },
    { additionalProperties: false },
  ),
]);

export type AcpSessionUpdate = Static<typeof AcpSessionUpdateSchema>;

export const AcpSessionUpdateNotificationSchema = Type.Object(
  {
    jsonrpc: Type.Literal("2.0"),
    method: Type.Literal("session/update"),
    params: Type.Object(
      {
        sessionId: DaemonSessionIdSchema,
        update: AcpSessionUpdateSchema,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const AcpNotificationSchema = Type.Union([
  AcpEventNotificationSchema,
  AcpSessionUpdateNotificationSchema,
]);

export type AcpNotification = Static<typeof AcpNotificationSchema>;

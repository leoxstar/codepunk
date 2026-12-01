import type { Static, TSchema } from "typebox";
import { Check, Errors } from "typebox/value";

export { CodepunkConfigSchema } from "./config.ts";

export {
  APPROVAL_MODES,
  AUTONOMY_PROFILES,
  CORE_TOOL_NAMES,
  ConfigError,
  FILESYSTEM_MODES,
  PERMISSION_PROFILE_NAMES,
  SANDBOX_MODES,
  THINKING_LEVELS,
  WORKSPACE_TRUST_RESOURCE_KINDS,
  isPermissionProfile,
  isThinkingLevel,
  type ApprovalModeValue,
  type FilesystemModeValue,
  type PermissionProfileValue,
  type SandboxModeValue,
  type ThinkingLevelValue,
  type WorkspaceTrustResourceKindValue,
} from "./enums.ts";

export {
  APP_NAME,
  CLI_PACKAGE_NAME,
  SCHEMA_VERSIONS,
  STATE_FILES,
  UNPUBLISHED_VERSION,
} from "./constants.ts";

export {
  AGENT_STATE_SCHEMA_VERSION,
  EVIDENCE_SCHEMA_VERSION,
  SESSION_EVENT_SCHEMA_VERSION,
  ProtocolError,
  assertSupportedVersion,
} from "./version.ts";

export {
  type Coverage,
  type Decision,
  type Effects,
  type AutonomyEvidence,
  type AutonomyProfile,
  type AutonomyRule,
  type PolicyLayer,
  type SandboxDescriptor,
} from "./common.ts";

export { type PolicyDecision } from "./policy.ts";

export {
  type ApprovalAnswer,
  type ApprovalEvidence,
  type ApprovalRequest,
  type ApprovalScope,
  type ReviewerEvidence,
} from "./approval.ts";

export { EvidenceRecordSchema, type EvidenceRecord } from "./evidence.ts";

export {
  MemoryRecordSchema,
  type MemoryDurability,
  type MemoryKind,
  type MemoryRecord,
  type MemoryScope,
  type MemorySource,
} from "./memory.ts";

export {
  GoalEventDataSchema,
  type GoalAction,
  type GoalEventData,
  type GoalState,
} from "./goal.ts";

export {
  ReviewFindingSchema,
  StructuredReviewSchema,
  type ReviewFinding,
  type StructuredReview,
} from "./review.ts";

export {
  HookEvidenceSchema,
  HookLifecycleEventSchema,
  HooksConfigSchema,
  type HookDefinition,
  type HookEvidence,
  type HookLifecycleEvent,
  type HookScope,
  type HooksConfig,
} from "./hooks.ts";

export {
  AgentStateSchema,
  PlanModeSchema,
  PlanModeUpdateEventSchema,
  PlanStepSchema,
  SessionEventSchema,
  SessionHeaderSchema,
  SessionMetaSchema,
  TodoItemSchema,
  type AgentState,
  type BudgetExceededEvent,
  type ContextSource,
  type PluginToolCallEvent,
  type PlanMode,
  type PlanStep,
  type RunEndEvent,
  type SessionEvent,
  type SessionHeader,
  type SessionMeta,
  type SignOffEvent,
  type TodoItem,
} from "./session.ts";

export {
  PLUGIN_MAX_FRAME_BYTES,
  PLUGIN_PROTOCOL_VERSION,
  PluginErrorCodeSchema,
  PluginFrameSchema,
  PluginRequestSchema,
  PluginResponseSchema,
  type PluginError,
  type PluginErrorCode,
  type PluginFrame,
  type PluginMethod,
  type PluginRequest,
  type PluginResponse,
} from "./plugin.ts";

export {
  RetentionOperationSchema,
  type RetentionOperation,
} from "./retention.ts";

export {
  type SignOffRequest,
  type Verdict,
  type VerdictValue,
} from "./verdict.ts";

export {
  MergeRecordSchema,
  type MergeRecord,
  type TaskHandoff,
  type TaskSpec,
} from "./delivery.ts";

export { NotificationSchema, type Notification } from "./swarm.ts";

export {
  DAEMON_DEFAULT_PAGE_SIZE,
  DAEMON_MAX_CONNECTIONS,
  DAEMON_MAX_PAGE_SIZE,
  DAEMON_METHODS,
  DAEMON_PROTOCOL_VERSION,
  DAEMON_REQUEST_MAX_BYTES,
  DAEMON_REQUEST_TIMEOUT_MS,
  DAEMON_RESPONSE_MAX_BYTES,
  DaemonHelloResponseSchema,
  DaemonHelloResultSchema,
  DaemonRequestSchema,
  DaemonResponseSchema,
  DaemonSessionListResponseSchema,
  DaemonSessionListResultSchema,
  DaemonSessionNewResponseSchema,
  DaemonSessionPinResponseSchema,
  DaemonSessionReadResponseSchema,
  DaemonSessionReadResultSchema,
  DAEMON_SCOPES,
  DAEMON_METHOD_SCOPES,
  DAEMON_READ_METHODS,
  DAEMON_WRITE_LEASE_TTL_MS,
  type DaemonErrorCode,
  type DaemonHelloResult,
  type DaemonRequest,
  type DaemonResponse,
  type DaemonSessionListResult,
  type DaemonSessionNewResult,
  type DaemonSessionPinResult,
  type DaemonSessionReadResult,
  type DaemonControlEvent,
  type DaemonControlResult,
  type DaemonScope,
  type DaemonWriterLease,
} from "./daemon.ts";

export {
  ACP_ERROR_MESSAGES,
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  ACP_REQUEST_MAX_BYTES,
  ACP_RESPONSE_MAX_BYTES,
  AcpNotificationSchema,
  AcpPermissionOutcomeSchema,
  AcpRequestPermissionRequestSchema,
  AcpRequestSchema,
  AcpResponseSchema,
  type AcpErrorCode,
  type AcpInitializeResult,
  type AcpModeId,
  type AcpPermissionOption,
  type AcpPermissionOptionId,
  type AcpPermissionOutcome,
  type AcpPromptBlock,
  type AcpRequest,
  type AcpRequestPermissionRequest,
  type AcpResponse,
  type AcpSessionModeState,
  type AcpSessionModelState,
  type AcpSessionNewResult,
  type AcpSessionUpdate,
  type AcpStandardInitializeResult,
  type AcpStandardPromptResult,
  type AcpStandardSessionResult,
  type AcpToolCallKind,
} from "./acp.ts";

export type SchemaIssue = {
  path: string;
  message: string;
};

export function validateSchema<T extends TSchema>(
  schema: T,
  value: unknown,
): { ok: true; value: Static<T> } | { ok: false; issues: SchemaIssue[] } {
  if (Check(schema, value)) {
    return { ok: true, value: value as Static<T> };
  }
  const issues = Errors(schema, value).map((error) => ({
    path: error.instancePath || "/",
    message: error.message,
  }));
  return { ok: false, issues };
}

// Internal testing surface exposed only via `codepunk-core/testing` for tests/ and eval/.
export {
  autonomyRuleHash,
  childAutonomy,
  executableDigest,
  isShellLauncher,
} from "./security/autonomy/index.ts";
export {
  HostIsolationError,
  createPiHost,
  renderRuntimeEnvironment,
} from "./runtime/adapters/pi/index.ts";
export { ApprovalBroker } from "./security/approval/index.ts";
export {
  DeferredActionReviewer,
  ModelActionReviewer,
  resolveActionReviewer,
} from "./runtime/reviewer/index.ts";
export { OUTPUT_PREVIEW_CHARS } from "./foundation/artifacts/index.ts";
export { CheckpointStore, ShadowGitStore } from "./state/checkpoints/index.ts";
export {
  FormatVersionError,
  checkStoreVersion,
} from "./foundation/compat/index.ts";
export {
  MAX_HOOK_CONFIG_BYTES,
  HookBlockedError,
  HookRunner,
} from "./capabilities/hooks/hooks.ts";
export {
  expandPromptFileSlices,
  loadContext,
  truncateContextAtTurnBoundary,
} from "./state/context/index.ts";
export {
  EvidenceLedger,
  evidenceRecordHash,
  fileContentHash,
  readEvidenceFile,
  validateEvidenceChain,
  validateEvidenceForClass,
} from "./foundation/evidence/index.ts";
export { canonicalJson, sha256Bytes, sha256Value } from "./platform/hash.ts";
export { isSensitivePath } from "./platform/path.ts";
export {
  coverageFor,
  policyRequestForCall,
  policyRuleHash,
} from "./security/policy/index.ts";
export {
  canReviewerResolveApproval,
  resolvePermissionGate,
} from "./security/permissions/index.ts";
export {
  SandboxUnavailableError,
  UnsandboxedShell,
  decodeShellOutput,
  probeWindowsShell,
  resolveWindowsShell,
  resolveWindowsExecutable,
  srtProfile,
} from "./security/sandbox/index.ts";
export {
  NetworkGuard,
  canonicalNetworkHost,
} from "./foundation/network/index.ts";
export {
  CODEPUNK_TOOL_NAMES,
  createCodepunkToolDefinitions,
  createEnhancedEditToolDefinition,
  createEnhancedReadToolDefinition,
  createSandboxBashOperations,
  createToolSearchTool,
  parseTscDiagnosticsOutput,
  toolExecutionPolicy,
} from "./capabilities/tools/index.ts";
export { createAskUserTool } from "./capabilities/tools/ask-user.ts";
export { createSubagentTool } from "./capabilities/tools/subagent.ts";
export {
  createWebSearchTool,
  parseDuckDuckGoHtml,
} from "./capabilities/websearch/index.ts";
export {
  diagnoseFileContent,
  formatDiagnosticsSummary,
  formatEditAnchorHints,
} from "./capabilities/diagnostics/index.ts";
export {
  evaluatePlanModeGate,
  readPlanModeState,
  updatePlan,
  updateTodos,
} from "./capabilities/work/index.ts";
export {
  LOCK_HEARTBEAT_MS,
  PI_SESSION_VERSION_CURRENT,
  SessionLockedError,
  readSessionSnapshot,
} from "./state/session/index.ts";
export {
  GoalTransitionError,
  appendGoalEvent,
  goalModelContext,
  readGoalState,
} from "./state/session/goal.ts";
export {
  createToolExecutionState,
  wrapToolDefinition,
  wrapToolDefinitions,
  wrapUserBashCommand,
} from "./runtime/wrap/index.ts";
export { deriveVerdict, prepareSignOff } from "./security/verdict/index.ts";
export {
  DEPRECATED_CONFIG_KEYS,
  defaultConfig,
  effectiveApprovalDecision,
  piSettings,
} from "./foundation/config/index.ts";
export {
  availableWorkspaceTrustKinds,
  findTrustRequiringProjectResources,
  saveWorkspaceTrust,
  skippedProjectResources,
} from "./foundation/trust/index.ts";
export { ensureCodepunkHome, projectIdFor } from "./platform/paths.ts";
export {
  createSearchTool,
  resolveSearchBinary,
} from "./capabilities/search/index.ts";
export { createWebFetchTool } from "./capabilities/webfetch/index.ts";
export { latestSession, normalizeSessionTitle } from "./state/session/ops.ts";
export { evidenceRunPath, findRunOwner } from "./security/verdict/store.ts";
export {
  appendSessionOperation,
  archivedSessionIds,
  readSessionOperations,
} from "./state/session/operations.ts";
export {
  STATE_VERSION,
  NewerStateVersionError,
  assertSupportedStateVersion,
  hasLiveWriter,
  loadBackup,
  readRetentionOperations,
} from "./state/retention/lifecycle.ts";
export { workspaceDiffSnapshotSha256 } from "./runtime/ops/diff.ts";
export {
  appendStructuredReview,
  validateStructuredReview,
} from "./runtime/reviewer/structured.ts";
export { GitCommitError } from "./runtime/ops/commit.ts";
export { isNewerSemver } from "./runtime/ops/package.ts";
export {
  InMemoryKeychainDriver,
  LockedAuthStore,
  ModelError,
  readModelsConfig,
  resolveFallbackContextWindow,
  summarizeModelUsage,
  summarizeSessionModelUsage,
  validateKeychainAccount,
  writeModelsProvider,
} from "./state/model/index.ts";
export {
  FALLBACK_MODEL_ID,
  FALLBACK_PROVIDER,
  createFallbackRoute,
  fallbackConfigurationErrors,
  fallbackModelDefinition,
  modelReference,
  restoredFallbackChain,
  resolveFallbackChain,
} from "./state/model/fallback.ts";
export {
  assertSubagentToolCeiling,
  selectSubagentModels,
} from "./state/model/roles.ts";
export {
  RECENT_MODEL_LIMIT,
  isModelReference,
  modelHistoryPath,
} from "./state/model/history.ts";
export { MAX_PLUGIN_BYTES, loadUserPlugins } from "./runtime/plugin/index.ts";
export {
  loadPluginManifest,
  loadPluginManifests,
} from "./runtime/plugin/manifest.ts";
export { PluginHost } from "./runtime/plugin/host.ts";
export { loadIsolatedPluginBundle } from "./runtime/plugin/runtime-bridge.ts";
export { RunLedger } from "./runtime/engine/index.ts";
export { MCP_REQUEST_TIMEOUT_MS, McpError } from "./capabilities/mcp/index.ts";
export { MCP_REFRESH_LOCK_POLICY } from "./capabilities/mcp/auth.ts";
export {
  TaskGraph,
  createDetachedWorktree,
  pathCoveredBySet,
  verifyPostMerge,
} from "./runtime/delivery/index.ts";
export {
  Board,
  ClaimStore,
  MessageBridge,
  Subagent,
  SubagentDispatcher,
  WorkerPool,
  WorkerSandbox,
  assertSubagentAction,
  assertSubagentWriteTarget,
  assertWorkerArgv,
  assertWorkerCommand,
  defaultWorkerInstallRoots,
  decideSwarm,
  readHostLaunchToken,
  spawnGuardedHost,
} from "./runtime/workers/index.ts";
export { BackgroundQueueFullError } from "./runtime/background/index.ts";
export {
  ControlApprovalError,
  ControlNotFoundError,
  ControlRunError,
  ControlWriteConflictError,
} from "./runtime/daemon/index.ts";

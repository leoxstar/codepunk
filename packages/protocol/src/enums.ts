import { Type } from "typebox";

export const AUTONOMY_PROFILES = ["read-only", "ask", "scoped"] as const;
export type AutonomyProfileValue = (typeof AUTONOMY_PROFILES)[number];

export const APPROVAL_MODES = ["ask", "deny", "auto", "allow"] as const;
export type ApprovalModeValue = (typeof APPROVAL_MODES)[number];

export const SANDBOX_MODES = ["required", "uncovered"] as const;
export type SandboxModeValue = (typeof SANDBOX_MODES)[number];

export const FILESYSTEM_MODES = ["workspace", "full"] as const;
export type FilesystemModeValue = (typeof FILESYSTEM_MODES)[number];

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevelValue = (typeof THINKING_LEVELS)[number];

export const CORE_TOOL_NAMES = [
  "read",
  "write",
  "edit",
  "shell",
  "search",
  "lsp_query",
  "memory_search",
  "exec",
  "web_fetch",
  "web_search",
  "ask_user",
  "subagent",
  "plan",
  "todo",
] as const;
export type CoreToolName = (typeof CORE_TOOL_NAMES)[number];

export const ApprovalModeSchema = Type.Union([
  Type.Literal("ask"),
  Type.Literal("deny"),
  Type.Literal("auto"),
  Type.Literal("allow"),
]);

export const SandboxModeSchema = Type.Union([
  Type.Literal("required"),
  Type.Literal("uncovered"),
]);

export const FilesystemModeSchema = Type.Union([
  Type.Literal("workspace"),
  Type.Literal("full"),
]);

export const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);

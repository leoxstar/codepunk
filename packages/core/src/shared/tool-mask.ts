export type SubagentTool =
  "read" | "write" | "edit" | "shell" | "search" | "memory_search";

export interface SubagentToolMask {
  read: boolean;
  write: boolean;
  edit: boolean;
  shell: boolean;
  search: boolean;
  memory_search: boolean;
}

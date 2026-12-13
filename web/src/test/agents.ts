import type { components } from "../api/gen/schema";

type Tool = components["schemas"]["AgentTool"];
export type AgentSettings = components["schemas"]["AgentSettings"];
export type AgentToken = components["schemas"]["AgentToken"];

const tool = (group: Tool["group"], changes: boolean, ...names: string[]): Tool[] =>
  names.map((name) => ({ name, group, changes }));

/** The tool catalogue as the server lists it (`backend/internal/toolcatalog/catalog_gen.go`): by group, in the contract's order. */
export const catalogue: Tool[] = [
  ...tool(
    "reading",
    false,
    "get_me",
    "get_now",
    "get_task",
    "get_upcoming",
    "list_members",
    "list_rooms",
    "list_tasks",
    "preview_schedule",
  ),
  ...tool(
    "tasks",
    true,
    "complete_occurrence",
    "create_task",
    "delete_task",
    "discard_occurrence",
    "pause_task",
    "resume_task",
    "undo_occurrence",
    "update_task",
  ),
  ...tool("rooms", true, "create_room", "delete_room", "rename_room", "reorder_rooms"),
  ...tool("you", true, "update_me"),
];

export const openSettings: AgentSettings = { enabled: true, version: 1, disabled_tools: [], tools: catalogue };

export const kitchen: AgentToken = {
  id: "0198e000-0000-7000-8000-000000000001",
  name: "Kitchen assistant",
  access: "read_write",
  tools: catalogue.map((entry) => entry.name),
  state: "active",
  created_at: "2026-12-01T08:00:00Z",
  expires_at: "2027-03-01T08:00:00Z",
  last_used_at: "2026-12-05T10:00:00Z",
};

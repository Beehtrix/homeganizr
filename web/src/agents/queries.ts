import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { invalidateEntries, memberKey } from "../lib/queryKeys";
import { sessionEpoch } from "../session/queries";

export type AgentSettings = components["schemas"]["AgentSettings"];
export type AgentTool = components["schemas"]["AgentTool"];
export type AgentToolGroup = components["schemas"]["AgentToolGroup"];
export type AgentToken = components["schemas"]["AgentToken"];
export type AgentAccess = components["schemas"]["AgentAccess"];
export type NewAgentToken = components["schemas"]["CreateAgentTokenRequest"];

/** The groups in the order the screen shows them (the contract's order). */
export const agentToolGroups: readonly AgentToolGroup[] = ["reading", "tasks", "rooms", "you"];

export const agentKeys = {
  /** The household's limits and the tool catalogue. Holds no server-made text ("any"). */
  settings: memberKey("any", "agent-settings"),
  /** The signed-in member's own tokens. Names are what the member typed: no language ("any"). */
  tokens: memberKey("any", "agent-tokens"),
};

/**
 * The household's limits carry a `version` that only grows. A snapshot older than the one held never replaces it, whether
 * it comes from a read or from the answer to a save: the newer one is kept.
 */
function newest(held: AgentSettings | undefined, incoming: AgentSettings): AgentSettings {
  return held && held.version > incoming.version ? held : incoming;
}

export const agentSettingsQuery = () =>
  queryOptions({
    queryKey: agentKeys.settings,
    queryFn: async ({ client, signal }): Promise<AgentSettings> =>
      newest(
        client.getQueryData<AgentSettings>(agentKeys.settings),
        ensureOk(await api.GET("/api/v1/agent-settings", { signal })),
      ),
    // `agent_settings.changed` keeps it current, and a reconnect refetches it.
    staleTime: 60_000,
  });

export const useAgentSettings = () => useQuery(agentSettingsQuery());

export const agentTokensQuery = () =>
  queryOptions({
    queryKey: agentKeys.tokens,
    queryFn: async ({ signal }): Promise<AgentToken[]> => ensureOk(await api.GET("/api/v1/agent-tokens", { signal })),
    // `agent_tokens.changed` keeps it current, and a reconnect refetches it. A token reaches its "Good until" with no
    // message at all, so the list is never fresh: it is read again whenever the window comes back to the front.
    staleTime: 0,
  });

export const useAgentTokens = () => useQuery(agentTokensQuery());

/** `agent_settings.changed` carries nothing: it says the household's limits are out of date. */
export function applyAgentSettingsChanged(queryClient: QueryClient) {
  void invalidateEntries(queryClient, { queryKey: agentKeys.settings, exact: true });
}

/** `agent_tokens.changed` carries nothing: it says the member's tokens are out of date. */
export function applyAgentTokensChanged(queryClient: QueryClient) {
  void invalidateEntries(queryClient, { queryKey: agentKeys.tokens, exact: true });
}

/** Why a request about agent access was refused. "failed" is anything else; "unavailable" carries the server's own words. */
export type AgentRefusal =
  | "not_household_owner"
  | "unknown_tool"
  | "conflicting_switches"
  | "too_many_new_tokens"
  | "invalid_name"
  | "too_many_tokens"
  | "tool_needs_read_write"
  | "tool_switched_off"
  | "agent_token_not_found"
  | "too_many_requests"
  | "failed";

const refusals: readonly string[] = [
  "not_household_owner",
  "unknown_tool",
  "conflicting_switches",
  "too_many_new_tokens",
  "invalid_name",
  "too_many_tokens",
  "tool_needs_read_write",
  "tool_switched_off",
  "agent_token_not_found",
  "too_many_requests",
];

/** What a refusal was, and the server's own words for it, which are shown as they are (they are in the member's language). */
export function agentRefusalOf(error: unknown): { reason: AgentRefusal; message: string } {
  if (error instanceof ServerMessage && error.code && refusals.includes(error.code)) {
    return { reason: error.code as AgentRefusal, message: error.message };
  }
  if (error instanceof ServerMessage && error.status === 429)
    return { reason: "too_many_requests", message: error.message };
  return { reason: "failed", message: error instanceof ServerMessage ? error.message : "" };
}

/**
 * What a request about agent access does to the cache, only while the session it was sent in is the current one: an
 * answer that lands after a sign-out and a sign-in (another household, another member) writes and invalidates nothing.
 */
function inSession(queryClient: QueryClient) {
  const sentIn = sessionEpoch(queryClient);
  return (work: () => void) => {
    if (sessionEpoch(queryClient) === sentIn) work();
  };
}

/**
 * Saves a change to the household's limits: `enabled`, or one tool switched off or on (`switch_off` / `switch_on`, the
 * server applies each as a delta, so two windows changing different tools never undo each other). The answer carries the
 * whole resource and its version, and is laid in the entry unless a newer one is already there.
 */
export function useSaveAgentSettings() {
  const queryClient = useQueryClient();
  return async (body: components["schemas"]["UpdateAgentSettingsRequest"]): Promise<void> => {
    const here = inSession(queryClient);
    try {
      const settings = ensureOk(await api.PATCH("/api/v1/agent-settings", { body }));
      here(() => queryClient.setQueryData<AgentSettings>(agentKeys.settings, (held) => newest(held, settings)));
    } finally {
      here(() => void invalidateEntries(queryClient, { queryKey: agentKeys.settings, exact: true }));
    }
  };
}

/**
 * Creates a token. Not a `useMutation`: the library keeps a mutation's answer in its cache for a while, and the answer
 * holds the secret, which must live nowhere but in the component that shows it. Resolves to null when the session
 * changed meanwhile: the answer belongs to the member who asked, and nobody else is shown it. The list is read again
 * when it settles.
 */
export function useCreateAgentToken() {
  const queryClient = useQueryClient();
  return async (body: NewAgentToken): Promise<components["schemas"]["CreatedAgentToken"] | null> => {
    const here = inSession(queryClient);
    const sentIn = sessionEpoch(queryClient);
    try {
      const created = ensureOk(await api.POST("/api/v1/agent-tokens", { body }));
      return sessionEpoch(queryClient) === sentIn ? created : null;
    } finally {
      here(() => void invalidateEntries(queryClient, { queryKey: agentKeys.tokens, exact: true }));
    }
  };
}

export function useRevokeAgentToken() {
  const queryClient = useQueryClient();
  return async (agentTokenId: string): Promise<void> => {
    const here = inSession(queryClient);
    try {
      const res = await api.DELETE("/api/v1/agent-tokens/{agentTokenId}", { params: { path: { agentTokenId } } });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    } finally {
      here(() => void invalidateEntries(queryClient, { queryKey: agentKeys.tokens, exact: true }));
    }
  };
}

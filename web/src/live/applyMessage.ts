import type { QueryClient } from "@tanstack/react-query";
import type { components } from "../api/gen/schema";
import { applyAgentSettingsChanged, applyAgentTokensChanged } from "../agents/queries";
import { applyDevicesChanged } from "../devices/queries";
import { applyInvitesChanged, applyMembersChanged } from "../members/queries";
import { applyRoomsChanged } from "../rooms/queries";
import { applyHouseholdChanged, applyMeUpdated, handleSessionEnded } from "../session/queries";
import { applyTasksChanged, invalidateNow, invalidateTaskList, invalidateUpcoming } from "../tasks/queries";
import { setServerVersion } from "./version";

export type WSMessage = components["schemas"]["WSMessage"];

/**
 * The one place that maps a live message to the cache and to what depends on it. The switch is exhaustive: a message
 * type added to the contract does not compile until it is handled here.
 *
 * The rule for the cases to come: patch the entry (`setQueryData`) when the message carries the whole resource and the
 * entry is a single thing (`me`, one task); invalidate (`invalidateQueries` with the feature's key factory) when the
 * entry is a filtered or sorted list, so the ordering rules stay on the server. Applying a message twice must change
 * nothing, and while a mutation on an entry is in flight the local value wins.
 *
 * `connection.stop` closes the connection, for the message that says there is no session to keep it for; `reconnect`
 * opens it again at once, when the session turns out to go on (see `handleSessionEnded`).
 */
export function applyMessage(
  queryClient: QueryClient,
  message: WSMessage,
  connection: { stop: () => void; reconnect: () => void },
): void {
  switch (message.type) {
    case "hello":
      return setServerVersion(message.version);
    case "me.updated":
      return applyMeUpdated(queryClient, message.me);
    case "rooms.changed":
      applyRoomsChanged(queryClient);
      // A room renamed or removed shows on its tasks, so Now, Upcoming and All tasks are read again too.
      void invalidateNow(queryClient);
      void invalidateUpcoming(queryClient);
      void invalidateTaskList(queryClient);
      return;
    case "household.changed":
      // The time zone changed. A tasks.changed message follows it, so Now, Upcoming and All tasks read their lists again.
      return applyHouseholdChanged(queryClient);
    case "tasks.changed":
      return applyTasksChanged(queryClient);
    case "members.changed":
      return applyMembersChanged(queryClient);
    case "invites.changed":
      return applyInvitesChanged(queryClient);
    case "agent_settings.changed":
      return applyAgentSettingsChanged(queryClient);
    case "agent_tokens.changed":
      return applyAgentTokensChanged(queryClient);
    case "devices.changed":
      return applyDevicesChanged(queryClient);
    case "session.ended":
      return handleSessionEnded(queryClient, connection);
    default:
      return assertNever(message);
  }
}

function assertNever(message: never): never {
  throw new Error(`unhandled live message: ${JSON.stringify(message)}`);
}

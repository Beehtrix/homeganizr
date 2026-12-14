import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { api } from "../api/client";
import { ensureOk, serverError } from "../api/request";
import { isExpectedRefusal, ServerMessage } from "../api/serverMessage";
import type { components } from "../api/gen/schema";
import { memberKey } from "../lib/queryKeys";
import { reportError } from "../lib/report-error";
import { inSession } from "../session/queries";

export type HouseholdMember = components["schemas"]["HouseholdMember"];
export type ListedMember = components["schemas"]["ListedMember"];
export type Invite = components["schemas"]["Invite"];

export const memberKeys = {
  /** The household's members, the oldest first. Names and colours are what members chose, so no language ("any"). */
  list: memberKey("any", "members"),
  /** The waiting invites, the owner's to see. Names and addresses are what the owner typed: no language ("any"). */
  invites: memberKey("any", "invites"),
};

export const membersQuery = () =>
  queryOptions({
    queryKey: memberKeys.list,
    queryFn: async ({ signal }): Promise<ListedMember[]> => ensureOk(await api.GET("/api/v1/members", { signal })),
    // `members.changed` keeps it current, and a reconnect refetches it. The entry only ever holds what the server returned.
    staleTime: 60_000,
  });

export const useMembers = () => useQuery(membersQuery());

export const invitesQuery = () =>
  queryOptions({
    queryKey: memberKeys.invites,
    queryFn: async ({ signal }): Promise<Invite[]> => ensureOk(await api.GET("/api/v1/invites", { signal })),
    // `invites.changed` keeps it current, and a reconnect refetches it.
    staleTime: 60_000,
  });

/**
 * The waiting invites. Only the household's owner may ask: for anyone else the query is not even made (the server
 * would refuse it), whatever else the screen shows.
 */
export const useInvites = (owner: boolean) => useQuery({ ...invitesQuery(), enabled: owner });

/**
 * The lists are the server's word and are never written by hand: after a live signal, and after every request about
 * them settles (whatever its outcome), the entry is invalidated and read again by a read that starts now. A read on its
 * way is cancelled first: the library reuses a first read that has no data yet, and that read can predate the signal.
 */
function invalidateList(queryClient: QueryClient, queryKey: QueryKey) {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (query && query.state.fetchStatus !== "idle") {
    void query.cancel({ silent: true });
    return queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "all" });
  }
  return queryClient.invalidateQueries({ queryKey, exact: true });
}

/** `members.changed` carries nothing: it says the members are out of date. */
export function applyMembersChanged(queryClient: QueryClient) {
  void invalidateList(queryClient, memberKeys.list);
}

/** `invites.changed` carries nothing: it says the waiting invites are out of date. */
export function applyInvitesChanged(queryClient: QueryClient) {
  void invalidateList(queryClient, memberKeys.invites);
}

/** Why a request about invites or members was refused, in the contract's terms. "failed" is anything else. */
export type InviteRefusal =
  | "invalid_name"
  | "invalid_email"
  | "already_invited"
  | "household_full"
  | "invite_not_found"
  | "too_many_requests"
  | "invite_daily_limit"
  | "invite_mail_paused"
  | "wrong_password"
  | "too_many_attempts"
  | "unavailable"
  | "failed";

const inviteRefusals: readonly string[] = [
  "invalid_name",
  "invalid_email",
  "already_invited",
  "household_full",
  "invite_not_found",
  "too_many_requests",
  "invite_daily_limit",
  "invite_mail_paused",
  "wrong_password",
  "too_many_attempts",
  "unavailable",
];

/** What a refusal was, and the server's own words for it (shown for `unavailable`, which the person cannot fix). */
export function inviteRefusalOf(error: unknown): { reason: InviteRefusal; message: string } {
  if (error instanceof ServerMessage && error.code && inviteRefusals.includes(error.code)) {
    return { reason: error.code as InviteRefusal, message: error.message };
  }
  // Any other 429 is a wait, as before the two limits existed.
  if (error instanceof ServerMessage && error.status === 429) return { reason: "too_many_requests", message: "" };
  return { reason: "failed", message: "" };
}

export type MemberRefusal =
  "member_not_found" | "owner_cannot_be_removed" | "not_household_owner" | "unavailable" | "failed";

export function memberRefusalOf(error: unknown): { reason: MemberRefusal; message: string } {
  const known: readonly string[] = [
    "member_not_found",
    "owner_cannot_be_removed",
    "not_household_owner",
    "unavailable",
  ];
  if (error instanceof ServerMessage && error.code && known.includes(error.code))
    return { reason: error.code as MemberRefusal, message: error.message };
  return { reason: "failed", message: "" };
}

/**
 * The writes use networkMode "always": offline, the request is attempted and fails at once into the screen's note,
 * rather than waiting in the library's paused queue with the controls busy and firing later on its own. When one
 * settles, whatever the outcome, the lists it may have changed are read again; the write is over when the server has
 * answered, not when the lists have been read.
 */
const reconcile = (queryClient: QueryClient) => () => {
  void invalidateList(queryClient, memberKeys.invites);
  void invalidateList(queryClient, memberKeys.list);
};

/**
 * Invites a person. Throws a ServerMessage with the contract's code when the server refuses. Not a `useMutation`: the
 * library keeps a mutation's variables in its cache for a while, and these hold the owner's password, which must live
 * nowhere but in the form that typed it. The lists are read again when it settles, whatever the outcome. As the query
 * client does for a mutation, an unexpected failure (not a 4xx the server made on purpose) is reported once, as the error
 * alone: never the body, which holds the password.
 */
export function useAddInvite() {
  const queryClient = useQueryClient();
  return async (body: components["schemas"]["CreateInviteRequest"]) => {
    const here = inSession(queryClient);
    try {
      return ensureOk(await api.POST("/api/v1/invites", { body }));
    } catch (error) {
      if (!isExpectedRefusal(error)) reportError(error, "invite");
      throw error;
    } finally {
      here(reconcile(queryClient));
    }
  };
}

export function useResendInvite() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (inviteId: string) =>
      ensureOk(await api.POST("/api/v1/invites/{inviteId}/resend", { params: { path: { inviteId } } })),
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

export function useWithdrawInvite() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (inviteId: string) => {
      const res = await api.DELETE("/api/v1/invites/{inviteId}", { params: { path: { inviteId } } });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    },
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

export function useRemoveMember() {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (memberId: string) => {
      const res = await api.DELETE("/api/v1/members/{memberId}", { params: { path: { memberId } } });
      if (res.error !== undefined) throw serverError(res.error, res.response.status);
    },
    onSettled: reconcile(queryClient),
    networkMode: "always",
  });
  return mutation.mutateAsync;
}

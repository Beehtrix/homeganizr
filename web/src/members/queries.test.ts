import { QueryClient } from "@tanstack/react-query";
import { ServerMessage } from "../api/serverMessage";
import { removeMemberQueries } from "../lib/queryKeys";
import { invitesQuery, inviteRefusalOf, memberKeys, memberRefusalOf, membersQuery } from "./queries";

test("the keys state that members and invites belong to the signed-in member and hold no server-made text", () => {
  expect(memberKeys.list).toEqual(["member", "any", "members"]);
  expect(memberKeys.invites).toEqual(["member", "any", "invites"]);
  expect(membersQuery().queryKey).toBe(memberKeys.list);
  expect(invitesQuery().queryKey).toBe(memberKeys.invites);
});

test("signing out drops both lists, so the next person never sees them", () => {
  const client = new QueryClient();
  client.setQueryData(memberKeys.list, [{ id: "a" }]);
  client.setQueryData(memberKeys.invites, [{ id: "b" }]);
  removeMemberQueries(client);
  expect(client.getQueryData(memberKeys.list)).toBeUndefined();
  expect(client.getQueryData(memberKeys.invites)).toBeUndefined();
});

test("a refusal is told by the contract's code, and anything else is a plain failure", () => {
  expect(inviteRefusalOf(new ServerMessage("Words.", 409, "already_invited"))).toEqual({
    reason: "already_invited",
    message: "Words.",
  });
  expect(inviteRefusalOf(new ServerMessage("Wait.", 429, "too_many_requests")).reason).toBe("too_many_requests");
  expect(inviteRefusalOf(new ServerMessage("Day.", 429, "invite_daily_limit")).reason).toBe("invite_daily_limit");
  expect(inviteRefusalOf(new ServerMessage("Hour.", 429, "invite_mail_paused")).reason).toBe("invite_mail_paused");
  expect(inviteRefusalOf(new ServerMessage("Odd.", 429, "teapot")).reason).toBe("too_many_requests");
  expect(inviteRefusalOf(new ServerMessage("Odd.", 418, "teapot")).reason).toBe("failed");
  expect(inviteRefusalOf(new TypeError("offline")).reason).toBe("failed");
  expect(memberRefusalOf(new ServerMessage("Gone.", 404, "member_not_found")).reason).toBe("member_not_found");
  expect(memberRefusalOf(new ServerMessage("No.", 409, "owner_cannot_be_removed")).reason).toBe(
    "owner_cannot_be_removed",
  );
  expect(memberRefusalOf(new Error("x")).reason).toBe("failed");
});

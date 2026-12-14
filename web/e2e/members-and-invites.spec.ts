import {
  createMember,
  expect,
  newBrowserContext,
  note,
  open,
  password,
  test,
  uniqueEmail,
  whoAmI,
  words,
} from "./support";
import {
  addMember,
  join,
  panel,
  readable,
  removeDialog,
  removeKey,
  rowOf,
  rows,
  signInAs,
  waitForInviteMail,
  waitingInvites,
  householdMembers,
  inviteSubject,
} from "./invites";
import { createTask, editor, now, observeLive } from "./tasks";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };
const signInTitle = words("en", "screens.signIn.welcome");

for (const viewport of [phone, computer]) {
  test.describe(`members and invites at ${viewport.width}px`, () => {
    test.use({ viewport });

    test("the owner invites, the person joins, both lists follow live; the owner removes them and their window drops to sign-in", async ({
      page,
      context,
      browser,
    }) => {
      const owner = await createMember(context.request, { name: "Olive" });
      await open(page, "/house", "House");

      // The owner alone: their own row says "You", has no key to remove themselves, and the form is there.
      await expect(rowOf(page, "Olive")).toContainText("You");
      await expect(rowOf(page, "Olive").getByRole("button")).toHaveCount(0);
      await expect(panel(page).getByRole("textbox", { name: "Name", exact: true })).toBeVisible();

      // The task editor's person choice, open in another window, follows joins and removals.
      const editorPage = await context.newPage();
      const editorLive = observeLive(editorPage);
      await editorPage.goto("/tasks/new");
      await expect(editor.title(editorPage)).toBeVisible();
      await expect(editorPage.getByRole("radio", { name: "Olive", exact: true })).toBeAttached();
      await editorLive.connected(); // subscribed: what the owner does next reaches this window as a live message

      // Add a member by name and email: listed as Invited, with the address and the day the link stops working.
      const benEmail = uniqueEmail("ben");
      await addMember(page, "Ben", benEmail);
      await expect(page.getByRole("status").filter({ hasText: "Ben invited." })).toBeAttached();
      const waiting = rowOf(page, "Ben");
      await expect(waiting).toContainText("Invited");
      await expect(waiting).toContainText(benEmail);
      await expect(waiting).toContainText(/Link good until/);
      await expect(panel(page).getByRole("textbox", { name: "Name", exact: true })).toHaveValue("");
      await expect(editorPage.getByRole("radio", { name: "Ben", exact: true })).toHaveCount(0);

      // The mail names the owner by email address, holds no name, and has one link to the join screen.
      const mail = await waitForInviteMail(benEmail);
      expect(mail.link).not.toBeNull();
      expect(mail.link!.pathname).toBe("/join");
      const seen = readable(mail);
      for (const part of [seen.text, seen.html, seen.subject]) {
        expect(part).not.toContain("Olive");
        expect(part).not.toContain("Ben");
      }
      expect(seen.text).toContain(owner.email);
      expect(seen.html).toContain(owner.email);
      expect(seen.subject).toBe(inviteSubject("en"));

      // Another browser opens the link, sets a password and lands on Now.
      const benContext = await newBrowserContext(browser, { viewport });
      const ben = await benContext.newPage();
      const benLive = observeLive(ben);
      await join(ben, mail.link!, "ben has a long password");
      const benMe = await whoAmI(ben);
      expect(benMe.body!.member).toMatchObject({ name: "Ben", email: benEmail, owner: false });
      expect(benMe.body!.household.id).toBe((await whoAmI(page)).body!.household.id);

      // The owner's list updated on its own: Ben is a member now, no longer waiting; the person choice has him too.
      // The members and the waiting invites are read again one after the other. First the member row comes, then the
      // waiting invite goes: wait for both before looking at what the row says.
      await expect(removeKey(page, "Ben")).toBeVisible();
      await expect(waiting).toHaveCount(1);
      await expect(waiting).not.toContainText("Invited");
      await expect(waiting).not.toContainText(benEmail);
      await expect(editorPage.getByRole("radio", { name: "Ben", exact: true })).toBeAttached();
      expect(await waitingInvites(context.request)).toEqual([]);

      // Another person is waiting while Ben looks at House: the owner sees the row, Ben sees neither the name nor the address.
      const doraEmail = uniqueEmail("dora");
      await addMember(page, "Dora", doraEmail);
      await expect(rowOf(page, "Dora")).toContainText(doraEmail);
      expect(await waitingInvites(context.request)).toHaveLength(1);

      // A member who is not the owner sees the list only: no form, no keys, no waiting invites; the server refuses the rest.
      await open(ben, "/house", "House");
      await benLive.connected();
      await expect(rowOf(ben, "Ben")).toContainText("You");
      await expect(rowOf(ben, "Olive")).toBeVisible();
      await expect(panel(ben).getByRole("button")).toHaveCount(0);
      await expect(panel(ben).getByRole("textbox")).toHaveCount(0);
      await expect(panel(ben)).not.toContainText(owner.email);
      await expect(rows(ben)).toHaveCount(2);
      await expect(panel(ben)).not.toContainText("Dora");
      await expect(panel(ben)).not.toContainText(doraEmail);
      await expect(rowOf(ben, "Dora")).toHaveCount(0);
      const own = await householdMembers(ben.request);
      expect(own.map(({ name }) => name)).toEqual(["Olive", "Ben"]);
      const missing = "00000000-0000-4000-8000-000000000000";
      const refused = [
        await ben.request.get("/api/v1/invites"),
        await ben.request.post("/api/v1/invites", { data: { name: "Cy", email: uniqueEmail("cy"), password } }),
        await ben.request.delete(`/api/v1/invites/${missing}`),
        await ben.request.post(`/api/v1/invites/${missing}/resend`),
        await ben.request.delete(`/api/v1/members/${own[0].id}`),
        await ben.request.delete(`/api/v1/members/${own[1].id}`),
      ];
      expect(refused.map((response) => response.status())).toEqual([403, 403, 403, 403, 403, 403]);
      expect((await householdMembers(context.request)).map(({ name }) => name)).toEqual(["Olive", "Ben"]);

      // Ben has a task; the owner removes him. The dialog names him and can be left without harm.
      await createTask(context.request, { title: "Wash the car", assigneeId: own[1].id });
      await removeKey(page, "Ben").click();
      const dialog = removeDialog(page);
      await expect(dialog).toContainText("Remove Ben?");
      await expect(dialog).toContainText("Their tasks stay, with nobody on them. This cannot be undone.");
      await dialog.getByRole("button", { name: "Keep member" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(removeKey(page, "Ben")).toBeFocused();
      expect((await householdMembers(context.request)).length).toBe(2);

      await removeKey(page, "Ben").click();
      await removeDialog(page).getByRole("button", { name: "Remove member", exact: true }).click();
      await expect(removeDialog(page)).toHaveCount(0);
      await expect(page.getByRole("status").filter({ hasText: "Ben removed." })).toBeAttached();
      await expect(rowOf(page, "Ben")).toHaveCount(0);
      await expect(editorPage.getByRole("radio", { name: "Ben", exact: true })).toHaveCount(0);

      // His open window drops to sign-in at once, told by the live sign-out; his old password no longer signs in; his task goes on with nobody.
      await benLive.received("session.ended", 1);
      await expect(ben.getByRole("heading", { level: 1, name: signInTitle })).toBeVisible();
      expect((await whoAmI(ben)).status).toBe(401);
      await signInAs(ben, { email: benEmail, password: "ben has a long password" });
      await expect(note(ben)).toContainText("don't go together");
      await open(page, "/now", "Now");
      await expect(now.row(page, "Wash the car")).toBeVisible();
      await expect(now.row(page, "Wash the car")).not.toContainText("Ben");
      expect((await householdMembers(context.request)).map(({ name }) => name)).toEqual(["Olive"]);

      await benContext.close();
    });
  });
}

test.describe("a second household", () => {
  test.use({ viewport: computer });

  test("sees nothing of the first household's members or invites, and cannot reach them by id", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request, { name: "Olive" });
    const waiting = await (async () => {
      const email = uniqueEmail("pending");
      await open(page, "/house", "House");
      await addMember(page, "Pending Pat", email);
      await expect(rowOf(page, "Pending Pat")).toContainText("Invited");
      return (await waitingInvites(context.request))[0];
    })();
    const [first] = await householdMembers(context.request);

    const otherContext = await newBrowserContext(browser, { viewport: computer });
    const other = await otherContext.newPage();
    await createMember(otherContext.request, { name: "Otto" });
    await open(other, "/house", "House");
    await expect(rowOf(other, "Otto")).toBeVisible();
    await expect(panel(other)).not.toContainText("Olive");
    await expect(panel(other)).not.toContainText("Pending Pat");
    expect(await waitingInvites(otherContext.request)).toEqual([]);
    expect((await householdMembers(otherContext.request)).map(({ name }) => name)).toEqual(["Otto"]);

    // By id, the other household's invite and member are simply not there, and the owner of the other house can do nothing to them.
    expect((await otherContext.request.delete(`/api/v1/invites/${waiting.id}`)).status()).toBe(404);
    expect((await otherContext.request.post(`/api/v1/invites/${waiting.id}/resend`)).status()).toBe(404);
    expect((await otherContext.request.delete(`/api/v1/members/${first.id}`)).status()).toBe(404);
    expect((await waitingInvites(context.request)).length).toBe(1);
    expect((await householdMembers(context.request)).length).toBe(1);
    await otherContext.close();
    expect(password.length).toBeGreaterThan(9);
  });
});

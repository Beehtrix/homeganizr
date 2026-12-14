import { setTimeout as sleep } from "node:timers/promises";
import { createMember, expect, newBrowserContext, open, password, test, uniqueEmail, words } from "./support";
import {
  addEmail,
  addMember,
  createMemberAfterMail,
  addName,
  expectNoNewMail,
  expectUnusable,
  expectUnusableScreen,
  join,
  mailIds,
  openJoin,
  panel,
  panelNote,
  pressJoin,
  removeDialog,
  removeKey,
  resendKey,
  rowOf,
  rows,
  waitForInviteMail,
  waitingInvites,
  withdrawKey,
} from "./invites";
import { observeLive } from "./tasks";

const computer = { width: 1280, height: 800 };

test.describe("invite links and what the owner may do with them", () => {
  test.use({ viewport: computer });

  test("an invite is withdrawn at once, its link is unusable, and its address can be invited again", async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(150_000);
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("dee");
    await addMember(page, "Dee", email);
    await expect(rowOf(page, "Dee")).toContainText("Invited");
    const [original] = await waitingInvites(context.request);
    const mail = await waitForInviteMail(email);

    // Withdrawing asks for no confirmation.
    await withdrawKey(page, "Dee").click();
    await expect(rowOf(page, "Dee")).toHaveCount(0);
    await expect(removeDialog(page)).toHaveCount(0);
    expect(await waitingInvites(context.request)).toEqual([]);

    const visitor = await newBrowserContext(browser, { viewport: computer });
    const withdrawn = await visitor.newPage();
    await expectUnusable(withdrawn, mail.link!);
    // A made-up link, and a link with no token at all, give the same screen.
    const madeUp = new URL(mail.link!.href);
    madeUp.hash = "token=" + "x".repeat(43);
    const other = await visitor.newPage();
    await expectUnusable(other, madeUp);
    const bare = await visitor.newPage();
    await bare.goto("/join");
    await expectUnusableScreen(bare);
    await expect(bare.getByRole("main")).toHaveText(
      (await withdrawn.getByRole("main").innerText()).replace(/\s+/g, " ").trim(),
      { useInnerText: true },
    );

    // Wait for the address's mail cooldown, as in the removed-member flow.
    await sleep(61_000);
    await addMember(page, "Dee", email);
    await expect(rowOf(page, "Dee")).toContainText("Invited");
    const [replacement] = await waitingInvites(context.request);
    expect(replacement.id).not.toBe(original.id);
    const newMail = await waitForInviteMail(email, [mail.id]);
    await expectUnusable(withdrawn, mail.link!);
    await join(await visitor.newPage(), newMail.link!);
    await expect(removeKey(page, "Dee")).toBeVisible();
    await visitor.close();
  });

  test("a link works once: the second try, in another browser, gets the plain screen", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("eli");
    await addMember(page, "Eli", email);
    const mail = await waitForInviteMail(email);

    const first = await newBrowserContext(browser, { viewport: computer });
    await join(await first.newPage(), mail.link!);
    const second = await newBrowserContext(browser, { viewport: computer });
    await expectUnusable(await second.newPage(), mail.link!);
    await first.close();
    await second.close();
  });

  test("the same address twice is 'Already invited'; a bad name or email is refused with a plain note and keeps what was typed", async ({
    page,
    context,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("fay");
    await addMember(page, "Fay", email);
    await expect(rowOf(page, "Fay")).toContainText("Invited");
    // The invite mail is sent in the background: wait for it, and take its id as the baseline for "no further mail".
    const before = [(await waitForInviteMail(email)).id];

    await addMember(page, "Fay again", email.toUpperCase());
    await expect(panelNote(page, words("en", "members.noteAlreadyInvited"))).toBeVisible();
    await expect(addEmail(page)).toHaveValue(email.toUpperCase());
    await expect(addEmail(page)).toBeFocused();
    expect((await waitingInvites(context.request)).length).toBe(1);

    await addName(page).fill("   ");
    await addEmail(page).fill(uniqueEmail("gus"));
    await panel(page).getByRole("button", { name: "Add member", exact: true }).click();
    await expect(panelNote(page, words("en", "members.noteInvalidName"))).toBeVisible();
    await addName(page).fill("x".repeat(81));
    await panel(page).getByRole("button", { name: "Add member", exact: true }).click();
    // Over 80 characters: the name is refused with its own note and marked invalid, nothing is invited, and what was typed stays.
    await expect(panelNote(page, words("en", "members.noteInvalidName"))).toBeVisible();
    await expect(addName(page)).toHaveAttribute("aria-invalid", "true");
    await expect(rows(page)).toHaveCount(2);
    await expect(addName(page)).toHaveValue("x".repeat(81));
    await addName(page).fill("Gus");
    await addEmail(page).fill("not-an-email");
    await panel(page).getByRole("button", { name: "Add member", exact: true }).click();
    await expect(panelNote(page, words("en", "members.noteInvalidEmail"))).toBeVisible();
    await expect(addEmail(page)).toHaveValue("not-an-email");
    expect((await waitingInvites(context.request)).length).toBe(1);
    await expectNoNewMail(email, before);
  });

  test("a household holds five people, members and waiting invites together: the sixth is refused with a plain note", async ({
    page,
    context,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    for (const name of ["Ann", "Bob", "Cat", "Dan"]) await addMember(page, name, uniqueEmail(name.toLowerCase()));
    await expect(rows(page)).toHaveCount(5);
    await addMember(page, "Eve", uniqueEmail("eve"));
    await expect(panelNote(page, words("en", "members.noteFull"))).toBeVisible();
    await expect(rows(page)).toHaveCount(5);
    await expect(addName(page)).toHaveValue("Eve");
    // Withdrawing one makes room, and the held name goes through.
    await withdrawKey(page, "Dan").click();
    await expect(rowOf(page, "Dan")).toHaveCount(0);
    await panel(page).getByRole("button", { name: "Add member", exact: true }).click();
    await expect(rowOf(page, "Eve")).toContainText("Invited");
  });

  test("an address that already has an account looks like any invite to the owner; that address gets the short mail with no link", async ({
    page,
    context,
    browser,
  }) => {
    const owner = await createMember(context.request, { name: "Olive" });
    const otherContext = await newBrowserContext(browser, { viewport: computer });
    const taken = await createMember(otherContext.request, { name: "Taken" });
    await open(page, "/house", "House");

    const before = await mailIds(taken.email);
    await addMember(page, "Newcomer", taken.email);
    await expect(rowOf(page, "Newcomer")).toContainText("Invited");
    await expect(rowOf(page, "Newcomer")).toContainText(taken.email);
    // The row shows the address, which is random and may spell anything: what the owner is told is the row without it.
    const newcomerRow = await rowOf(page, "Newcomer").innerText();
    expect(newcomerRow.replace(taken.email, "")).not.toMatch(/account/i);
    const mail = await waitForInviteMail(taken.email, before);
    expect(mail.link).toBeNull();
    expect(mail.text).toContain(owner.email);
    expect(mail.text).toContain("already has a Homeganizr account");
    for (const part of [mail.text, mail.html, mail.subject]) {
      expect(part).not.toContain("Olive");
      expect(part).not.toContain("Newcomer");
    }
    // No member was made, and nothing changed for the account that exists.
    expect((await otherContext.request.get("/api/v1/members")).ok()).toBe(true);
    const names = ((await (await otherContext.request.get("/api/v1/members")).json()) as { name: string }[]).map(
      ({ name }) => name,
    );
    expect(names).toEqual(["Taken"]);

    // The owner's own address, too, is an address with an account.
    const mine = await mailIds(owner.email);
    await addMember(page, "Myself", owner.email);
    await expect(rowOf(page, "Myself")).toContainText("Invited");
    const own = await waitForInviteMail(owner.email, mine);
    expect(own.link).toBeNull();
    await otherContext.close();
  });

  test("an invite whose address gets an account of its own before the link is used can't be used", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("hal");
    await addMember(page, "Hal", email);
    const mail = await waitForInviteMail(email);

    const elsewhere = await newBrowserContext(browser, { viewport: computer });
    await createMemberAfterMail(elsewhere.request, email, [mail.id], "Hal");
    const visitor = await newBrowserContext(browser, { viewport: computer });
    await expectUnusable(await visitor.newPage(), mail.link!);
    await elsewhere.close();
    await visitor.close();
  });

  test("a link opened in a browser that is signed in changes nothing, says so, and stays usable for someone else", async ({
    page,
    context,
    browser,
  }) => {
    const owner = await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("ida");
    await addMember(page, "Ida", email);
    const mail = await waitForInviteMail(email);

    await page.goto(mail.link!.href);
    await expect(page.getByText(words("en", "screens.join.alreadySignedIn"))).toBeVisible();
    await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
    expect((await (await page.request.get("/api/v1/me")).json()).member.email).toBe(owner.email);
    await page.getByRole("link", { name: words("en", "screens.join.openAccount") }).click();
    await expect(page).toHaveURL(/\/now$/);
    expect((await waitingInvites(context.request)).length).toBe(1);

    const visitor = await newBrowserContext(browser, { viewport: computer });
    await join(await visitor.newPage(), mail.link!);
    await visitor.close();
  });

  test("a short password on the join screen is refused with a note and the link stays usable", async ({
    page,
    context,
    browser,
  }) => {
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("jo");
    await addMember(page, "Jo", email);
    const mail = await waitForInviteMail(email);
    const visitor = await newBrowserContext(browser, { viewport: computer });
    const joining = await visitor.newPage();
    await openJoin(joining, mail.link!);
    await pressJoin(joining, "short");
    await expect(joining.getByRole("alert").filter({ hasText: /\S/ })).toBeVisible();
    await expect(joining).toHaveURL(/\/join$/);
    await pressJoin(joining, password);
    await expect(joining).toHaveURL(/\/now$/);
    await visitor.close();
  });

  test("an invite to an address that was removed earlier works again as a new member; the old password stays dead", async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(150_000);
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("kit");
    await addMember(page, "Kit", email);
    const first = await newBrowserContext(browser, { viewport: computer });
    await join(await first.newPage(), (await waitForInviteMail(email)).link!, "first password here");

    await removeKey(page, "Kit").click();
    await removeDialog(page).getByRole("button", { name: "Remove member", exact: true }).click();
    await expect(rowOf(page, "Kit")).toHaveCount(0);

    // One address is written to once a minute across the deployment: wait it out, as an owner would.
    await sleep(61_000);
    const seen = await mailIds(email);
    await addMember(page, "Kit", email);
    await expect(rowOf(page, "Kit")).toContainText("Invited");
    const again = await waitForInviteMail(email, seen);
    const second = await newBrowserContext(browser, { viewport: computer });
    await join(await second.newPage(), again.link!, "second password here");
    const oldPassword = await second.request.post("/api/v1/session", {
      data: { email, password: "first password here" },
    });
    expect(oldPassword.status()).toBe(401);
    // The members and the waiting invites are read again one after the other. First the member row comes, then the
    // waiting invite goes: wait for both before looking at what the row says.
    await expect(removeKey(page, "Kit")).toBeVisible();
    await expect(rowOf(page, "Kit")).toHaveCount(1);
    await expect(rowOf(page, "Kit")).not.toContainText("Invited");
    await first.close();
    await second.close();
  });

  test("sending again within the minute says to wait and changes nothing; a minute later the new link works, the old one does not, and another window hears of it", async ({
    page,
    context,
    browser,
  }) => {
    test.setTimeout(150_000);
    await createMember(context.request);
    await open(page, "/house", "House");
    const email = uniqueEmail("lou");
    await addMember(page, "Lou", email);
    const first = await waitForInviteMail(email);
    const [{ expires_at: firstEnd }] = await waitingInvites(context.request);
    // A second window of the owner, subscribed before anything is pressed: it must hear of the successful send.
    const peer = await context.newPage();
    const peerLive = observeLive(peer);
    await open(peer, "/house", "House");
    await expect(rowOf(peer, "Lou")).toContainText("Invited");
    await peerLive.connected();

    // Too soon: the press is answered 429 with the time to wait, the screen says so, and nothing was sent or changed.
    const refusal = page.waitForResponse(
      (response) => response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/resend"),
    );
    await resendKey(page, "Lou").click();
    const refused = await refusal;
    expect(refused.status()).toBe(429);
    const retryAfter = Number(refused.headers()["retry-after"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    await expect(panelNote(page, words("en", "members.noteWait"))).toBeVisible();
    expect(await mailIds(email)).toEqual([first.id]);
    expect((await waitingInvites(context.request))[0].expires_at).toBe(firstEnd);

    // Wait through the reported interval, then send again; the mail is told from earlier ones by a fresh baseline.
    await sleep((retryAfter + 1) * 1_000);
    const baseline = await mailIds(email);
    const heard = peerLive.count("invites.changed");
    await resendKey(page, "Lou").click();
    await expect(page.getByRole("status").filter({ hasText: "Invite sent again to Lou." })).toBeAttached();
    await expect(panelNote(page, words("en", "members.noteWait"))).toHaveCount(0);
    const second = await waitForInviteMail(email, baseline);
    expect(second.link!.href).not.toBe(first.link!.href);
    const [{ expires_at: secondEnd }] = await waitingInvites(context.request);
    expect(new Date(secondEnd).getTime()).toBeGreaterThan(new Date(firstEnd).getTime());

    // The other window heard of the renewed invite and shows the same "Link good until" the owner's window shows. (The
    // text carries the day only, so the new moment itself is read from the server above.)
    await peerLive.received("invites.changed", heard + 1);
    const until = await rowOf(page, "Lou")
      .getByText(/Link good until/)
      .innerText();
    await expect(rowOf(peer, "Lou")).toContainText(until);

    const visitor = await newBrowserContext(browser, { viewport: computer });
    await expectUnusable(await visitor.newPage(), first.link!);
    await join(await visitor.newPage(), second.link!);
    await visitor.close();
    // The members and the waiting invites are read again one after the other. First the member row comes, then the
    // waiting invite goes: wait for both before looking at what the row says.
    await expect(removeKey(page, "Lou")).toBeVisible();
    await expect(rowOf(page, "Lou")).toHaveCount(1);
    await expect(rowOf(page, "Lou")).not.toContainText("Invited");
  });
});

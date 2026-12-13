import type { APIRequestContext, Page } from "@playwright/test";
import { createMember, expect, fillSignIn, newBrowserContext, open, signedIn, submitSignIn, test } from "./support";

const phone = { width: 375, height: 812 };
const computer = { width: 1280, height: 800 };

/** The rooms as the screen lists them, top to bottom, read from the handles' names. */
const listed = (page: Page) =>
  page.locator("[data-room-id]").evaluateAll((rows) =>
    rows.map(
      (row) =>
        row
          .querySelector("[data-room-key=handle]")
          ?.getAttribute("aria-label")
          ?.replace(/^Move /, "") ??
        row.querySelector("input")?.value ??
        "",
    ),
  );
const order = (page: Page, names: string[]) => expect.poll(() => listed(page)).toEqual(names);

/** What the server holds, which is what a reload would show: wait for it before reloading, or the reload drops a request on its way. */
const savedOrder = (request: APIRequestContext) =>
  expect.poll(async () =>
    ((await (await request.get("/api/v1/rooms")).json()) as { name: string }[]).map((room) => room.name),
  );

const addField = (page: Page) => page.getByLabel("Add a room");
const addKey = (page: Page) => page.getByRole("button", { name: "Add", exact: true });
const handle = (page: Page, name: string) => page.getByRole("button", { name: `Move ${name}`, exact: true });
const renameKey = (page: Page, name: string) => page.getByRole("button", { name: `Rename ${name}`, exact: true });
const removeKey = (page: Page, name: string) => page.getByRole("button", { name: `Remove ${name}`, exact: true });
/** The note under the add field, and the one under a rename field inside a row. */
const fieldNote = (page: Page) => page.locator("p[class*=fieldNote]:not(li p)");
const rowNote = (page: Page) => page.locator("li[data-room-id] p[class*=fieldNote]");

async function addRoom(page: Page, name: string) {
  await addField(page).fill(name);
  await addKey(page).click();
  await expect(page.getByRole("button", { name: `Move ${name}`, exact: true })).toBeVisible();
}

/** Rooms made through the API, as the screen does, so a test starts from the list it is about. */
async function seed(request: APIRequestContext, names: string[]) {
  for (const name of names) {
    const response = await request.post("/api/v1/rooms", { data: { name } });
    expect(response.status(), await response.text()).toBe(201);
  }
}

for (const viewport of [phone, computer]) {
  test.describe(`rooms on the House screen at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn("starts empty, adds rooms last, renames in place and removes after a question", async ({ page }) => {
      await open(page, "/house", "House");
      await expect(page.getByText("No rooms yet")).toBeVisible();

      await addRoom(page, "Kitchen");
      await addRoom(page, "Garage");
      await addRoom(page, "Living  room");
      await order(page, ["Kitchen", "Garage", "Living room"]);
      await expect(page.getByText("No rooms yet")).toHaveCount(0);
      await expect(addField(page)).toHaveValue("");

      // Rename with the keyboard: the field opens with the name selected, Enter saves, focus returns to the key.
      await renameKey(page, "Garage").click();
      await expect(page.getByLabel("Room name")).toBeFocused();
      await page.keyboard.type("Garage & shed");
      await page.keyboard.press("Enter");
      await order(page, ["Kitchen", "Garage & shed", "Living room"]);
      await expect(renameKey(page, "Garage & shed")).toBeFocused();

      // Cancel and Escape both leave the name as it was.
      await renameKey(page, "Kitchen").click();
      await page.keyboard.type("Nope");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(renameKey(page, "Kitchen")).toBeFocused();
      await renameKey(page, "Kitchen").click();
      await page.keyboard.type("Nope");
      await page.keyboard.press("Escape");
      await expect(renameKey(page, "Kitchen")).toBeFocused();
      await order(page, ["Kitchen", "Garage & shed", "Living room"]);

      // Removing asks first, naming the room; "Keep it" and Escape keep it.
      await removeKey(page, "Living room").click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("Remove Living room?");
      await expect(page.getByRole("button", { name: "Keep it" })).toBeFocused();
      await page.getByRole("button", { name: "Keep it" }).click();
      await expect(dialog).toHaveCount(0);
      await expect(removeKey(page, "Living room")).toBeFocused();
      await removeKey(page, "Living room").click();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await order(page, ["Kitchen", "Garage & shed", "Living room"]);

      const livingRoom = page.locator("[data-room-id]").filter({ has: handle(page, "Living room") });
      const removedRoomId = await livingRoom.getAttribute("data-room-id");
      await removeKey(page, "Living room").click();
      await page.getByRole("button", { name: "Remove room", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await order(page, ["Kitchen", "Garage & shed"]);
      await expect(page.getByRole("status").filter({ hasText: "Living room removed." })).toBeAttached();
      await expect(renameKey(page, "Garage & shed")).toBeFocused();

      await addRoom(page, "Living room");
      await expect(livingRoom).toHaveAttribute("data-room-id", /[0-9a-f-]+/);
      expect(await livingRoom.getAttribute("data-room-id")).not.toBe(removedRoomId);

      // Taking the last one away brings the empty state back.
      for (const name of ["Living room", "Garage & shed", "Kitchen"]) {
        await removeKey(page, name).click();
        await page.getByRole("button", { name: "Remove room", exact: true }).click();
      }
      await expect(page.getByText("No rooms yet")).toBeVisible();
      await expect(addField(page)).toBeFocused();
    });

    signedIn(
      "moves a room from its handle with the arrows, Home and End, says where it went, and keeps the order on reload",
      async ({ page, context }) => {
        await seed(context.request, ["A", "B", "C", "D"]);
        await open(page, "/house", "House");
        await order(page, ["A", "B", "C", "D"]);

        await handle(page, "C").focus();
        await page.keyboard.press("ArrowUp");
        await order(page, ["A", "C", "B", "D"]);
        await expect(handle(page, "C")).toBeFocused();
        await expect(page.getByRole("status").filter({ hasText: "C, position 2 of 4" })).toBeAttached();
        await page.keyboard.press("Home");
        await order(page, ["C", "A", "B", "D"]);
        await expect(page.getByRole("status").filter({ hasText: "C, position 1 of 4" })).toBeAttached();
        await page.keyboard.press("End");
        await order(page, ["A", "B", "D", "C"]);
        await expect(page.getByRole("status").filter({ hasText: "C, position 4 of 4" })).toBeAttached();
        await page.keyboard.press("ArrowDown");
        await order(page, ["A", "B", "D", "C"]);
        await expect(handle(page, "C")).toBeFocused();

        await savedOrder(context.request).toEqual(["A", "B", "D", "C"]);
        await page.reload();
        await expect(handle(page, "A")).toBeVisible();
        await order(page, ["A", "B", "D", "C"]);
      },
    );

    signedIn("moves a room by dragging its handle with the pointer", async ({ page, context }) => {
      await seed(context.request, ["A", "B", "C", "D"]);
      await open(page, "/house", "House");
      await order(page, ["A", "B", "C", "D"]);

      const grip = (await handle(page, "A").boundingBox())!;
      const target = (await handle(page, "C").boundingBox())!;
      const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 10, { steps: 3 });
      await page.mouse.move(x, target.y + target.height / 2 + 10, { steps: 15 });
      // Let the list make room under the pointer (the room it is over slides up) before letting go, as a hand does.
      await expect(page.locator("[data-room-id]").filter({ has: handle(page, "C") })).toHaveCSS("transform", /matrix/);
      await page.mouse.up();
      await order(page, ["B", "C", "A", "D"]);
      await savedOrder(context.request).toEqual(["B", "C", "A", "D"]);

      await page.reload();
      await expect(handle(page, "A")).toBeVisible();
      await order(page, ["B", "C", "A", "D"]);
    });

    signedIn(
      "refuses names that are empty, too long or taken, with a note, and cuts nothing while typing",
      async ({ page, context }) => {
        await seed(context.request, ["Écurie", "Kitchen"]);
        await open(page, "/house", "House");
        await order(page, ["Écurie", "Kitchen"]);

        // A name over 40 characters is not cut while it is typed; the note comes when it is sent.
        const long = "x".repeat(45);
        await addField(page).pressSequentially(long);
        await expect(addField(page)).toHaveValue(long);
        await expect(fieldNote(page)).toHaveCount(0);
        await addKey(page).click();
        await expect(fieldNote(page)).toContainText("at least one visible character, up to 40");
        await expect(addField(page)).toHaveValue(long);
        await expect(addField(page)).toHaveAttribute("aria-invalid", "true");
        // typing again takes the note away
        await addField(page).fill("");
        await expect(fieldNote(page)).toHaveCount(0);

        await addKey(page).click();
        await expect(fieldNote(page)).toContainText("at least one visible character");
        await addField(page).fill("   ");
        await addKey(page).click();
        await expect(fieldNote(page)).toContainText("at least one visible character");

        // Taken, ignoring case and accents, and with spaces folded.
        for (const taken of ["écurie", "ÉCURIE", "kitchen", "Kitchen "]) {
          await addField(page).fill(taken);
          await addKey(page).click();
          await expect(fieldNote(page)).toContainText("There is already a room with that name");
          await expect(addField(page)).toHaveValue(taken);
        }
        await order(page, ["Écurie", "Kitchen"]);

        // The same rules in a rename; a room's own name in another case is allowed.
        await renameKey(page, "Kitchen").click();
        await page.getByLabel("Room name").fill("écurie");
        await page.keyboard.press("Enter");
        await expect(rowNote(page)).toContainText("There is already a room with that name");
        await page.getByLabel("Room name").fill("");
        await page.keyboard.press("Enter");
        await expect(rowNote(page)).toContainText("at least one visible character");
        await page.getByLabel("Room name").fill("kitchen");
        await page.keyboard.press("Enter");
        await order(page, ["Écurie", "kitchen"]);

        // two spaces inside a name are one space: "Living  room" is "Living room", so it is taken.
        await addRoom(page, "Living  room");
        await addField(page).fill("living room");
        await addKey(page).click();
        await expect(fieldNote(page)).toContainText("There is already a room with that name");
      },
    );

    signedIn(
      "tells the same member's other window about every change without a reload",
      async ({ page, context, browser, member, baseURL }) => {
        await seed(context.request, ["Kitchen", "Garage"]);
        await open(page, "/house", "House");
        await order(page, ["Kitchen", "Garage"]);

        const otherContext = await newBrowserContext(browser, { viewport, baseURL });
        try {
          const other = await otherContext.newPage();
          await open(other, "/signin", "Welcome home");
          await fillSignIn(other, member.email, member.password);
          await submitSignIn(other).click();
          await expect(other).toHaveURL(/\/now$/);
          await open(other, "/house", "House");
          await order(other, ["Kitchen", "Garage"]);

          // added, renamed, moved and removed in one window appear in the other
          await addRoom(page, "Cellar");
          await order(other, ["Kitchen", "Garage", "Cellar"]);
          await renameKey(page, "Kitchen").click();
          await page.keyboard.type("Big kitchen");
          await page.keyboard.press("Enter");
          await order(other, ["Big kitchen", "Garage", "Cellar"]);
          await handle(page, "Cellar").focus();
          await page.keyboard.press("Home");
          await order(other, ["Cellar", "Big kitchen", "Garage"]);
          await removeKey(page, "Garage").click();
          await page.getByRole("button", { name: "Remove room", exact: true }).click();
          await order(other, ["Cellar", "Big kitchen"]);

          // a name being typed in a rename form survives the list changing under it
          await renameKey(other, "Big kitchen").click();
          await other.keyboard.type("Kitchen again");
          await addRoom(page, "Attic");
          await order(other, ["Cellar", "Kitchen again", "Attic"]);
          await expect(other.getByLabel("Room name")).toHaveValue("Kitchen again");
          await expect(other.getByLabel("Room name")).toBeFocused();

          // and when the room itself is removed elsewhere the form goes away without a fuss
          await removeKey(page, "Big kitchen").click();
          await page.getByRole("button", { name: "Remove room", exact: true }).click();
          await order(other, ["Cellar", "Attic"]);
          await expect(other.getByLabel("Room name")).toHaveCount(0);
          await expect(rowNote(other)).toHaveCount(0);
        } finally {
          await otherContext.close();
        }
      },
    );
  });
}

test.describe("rooms of two households", () => {
  test.use({ viewport: computer });

  test("a second household never sees, renames, removes or reorders the first one's rooms", async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    await createMember(context.request, { name: "Ann" });
    await seed(context.request, ["Secret room"]);
    const list = await context.request.get("/api/v1/rooms");
    const [room] = (await list.json()) as { id: string; name: string }[];
    await open(page, "/house", "House");
    await order(page, ["Secret room"]);

    const otherContext = await newBrowserContext(browser, { viewport: computer, baseURL });
    try {
      const other = await otherContext.newPage();
      await createMember(otherContext.request, { name: "Ben" });
      await open(other, "/house", "House");
      await expect(other.getByText("No rooms yet")).toBeVisible();
      expect(await (await otherContext.request.get("/api/v1/rooms")).json()).toEqual([]);

      // by id, through the API, the first household's room does not exist for the second
      const renamed = await otherContext.request.patch(`/api/v1/rooms/${room.id}`, { data: { name: "Hacked" } });
      expect(renamed.status()).toBe(404);
      const removed = await otherContext.request.delete(`/api/v1/rooms/${room.id}`);
      expect(removed.status()).toBe(404);
      const mine = await otherContext.request.post("/api/v1/rooms", { data: { name: "Mine" } });
      expect(mine.status()).toBe(201);
      const mineId = ((await mine.json()) as { id: string }).id;
      const reordered = await otherContext.request.put("/api/v1/room-order", { data: { roomIds: [room.id, mineId] } });
      expect(reordered.status()).toBe(409);
      expect(((await reordered.json()) as { code: string }).code).toBe("rooms_changed");

      // the second household's changes never reach the first one's screen, and the first one's room is untouched
      await order(other, ["Mine"]);
      await addRoom(other, "Ben's attic");
      await order(other, ["Mine", "Ben's attic"]);
      await order(page, ["Secret room"]);
      expect(await (await context.request.get("/api/v1/rooms")).json()).toEqual([room]);
    } finally {
      await otherContext.close();
    }
  });

  test("nobody signed in cannot read or change rooms", async ({ request }) => {
    expect((await request.get("/api/v1/rooms")).status()).toBe(401);
    expect((await request.post("/api/v1/rooms", { data: { name: "x" } })).status()).toBe(401);
  });
});

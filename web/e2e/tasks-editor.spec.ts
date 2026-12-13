import { expect } from "./support";
import {
  addDays,
  computer,
  createRoom,
  createTask,
  editor,
  householdToday,
  longDay,
  now,
  openNow,
  phone,
  shortDay,
  signedIn,
  titles,
  writes,
} from "./tasks";

const noteTitle = "A task needs a title with at least one visible character.";
const noteDate = "Pick a day for it, or choose No date.";
const notePast = "The task's date must be today or later.";

for (const viewport of [phone, computer]) {
  signedIn.describe(`the task editor at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "edits a task from its title: title, notes, date, person and room, then empties person and room again",
      async ({ page, context, member }) => {
        const today = await householdToday(context.request);
        const kitchen = await createRoom(context.request, "Kitchen");
        await createRoom(context.request, "Garage");
        await createTask(context.request, {
          title: "Pull weeds",
          notes: "Back garden",
          assigneeId: member.id,
          roomId: kitchen.id,
        });
        await openNow(page);

        await now.title(page, "Pull weeds").click();
        await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
        await expect(page.getByRole("heading", { level: 1, name: "Pull weeds", exact: true })).toBeVisible();
        // what is there is what the task has
        await expect(editor.title(page)).toHaveValue("Pull weeds");
        await expect(editor.notes(page)).toHaveValue("Back garden");
        await expect(editor.date(page)).toHaveValue(today);
        await expect(editor.room(page)).toHaveText(/Kitchen/);
        await expect(page.getByRole("radio", { name: member.name, exact: true })).toBeChecked();

        // title, notes and room first: it stays where it is
        await editor.title(page).fill("Pull the weeds");
        await editor.notes(page).fill("Front and back");
        await editor.room(page).selectOption({ label: "Garage" });
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(titles(page, "Today")).toHaveText(["Pull the weeds"]);
        await expect(now.row(page, "Pull the weeds")).toContainText("Garage");
        await expect(now.row(page, "Pull the weeds")).toContainText(member.name);

        // the date: a deadline ahead moves it to Any time with "By"
        const deadline = addDays(today, 4);
        await now.title(page, "Pull the weeds").click();
        await expect(editor.notes(page)).toHaveValue("Front and back");
        await editor.choose(page, "By a deadline");
        await editor.date(page).fill(deadline);
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.section(page, "Any time").getByRole("link", { name: "Pull the weeds" })).toBeVisible();
        await expect(now.row(page, "Pull the weeds")).toContainText(`By ${shortDay(deadline, today)} · one-off`);
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");

        // empty the person, the room and the notes; no date
        await now.title(page, "Pull the weeds").click();
        await editor.choose(page, "Nobody");
        await editor.room(page).selectOption({ label: "No room" });
        await editor.notes(page).fill("");
        await editor.choose(page, "No date");
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Pull the weeds")).toContainText("Whenever · one-off");
        await expect(now.row(page, "Pull the weeds")).not.toContainText("Garage");
        await expect(now.row(page, "Pull the weeds")).not.toContainText(member.name);

        // what held is what the server has
        await page.reload();
        await now.title(page, "Pull the weeds").click();
        await expect(editor.notes(page)).toHaveValue("");
        await expect(editor.room(page)).toHaveValue("");
        await expect(page.getByRole("radio", { name: "Nobody", exact: true })).toBeChecked();
        await expect(page.getByRole("radio", { name: "No date", exact: true })).toBeChecked();
        await expect(editor.date(page)).toHaveCount(0);

        // a task given a day again comes back on a day; Cancel leaves it as it was
        await editor.choose(page, "On a day");
        await editor.date(page).fill(addDays(today, 2));
        await page.getByRole("link", { name: "Cancel" }).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Pull the weeds")).toContainText("Whenever");
      },
    );

    signedIn(
      "says what is wrong at the field, sends nothing for a title or day that is missing, and takes the server's word for a day in the past",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        await page.goto("/tasks/new");
        await expect(editor.title(page)).toBeVisible();
        const sent = writes(page);

        // an empty title (and one of only spaces): a note at the title, focus on it, nothing sent
        await editor.add(page).click();
        await expect(page.getByText(noteTitle)).toBeVisible();
        await expect(editor.title(page)).toBeFocused();
        await expect(editor.title(page)).toHaveAttribute("aria-invalid", "true");
        await editor.title(page).fill("     ");
        await editor.add(page).click();
        await expect(page.getByText(noteTitle)).toBeVisible();

        // a cleared day, for a day and for a deadline
        await editor.title(page).fill("Mend the fence");
        await editor.date(page).fill("");
        await editor.add(page).click();
        await expect(page.getByText(noteDate)).toBeVisible();
        await expect(editor.date(page)).toBeFocused();
        await editor.choose(page, "By a deadline");
        await editor.date(page).fill("");
        await editor.add(page).click();
        await expect(page.getByText(noteDate)).toBeVisible();
        expect(sent.calls).toEqual([]);

        // the server's note for a day in the past, typed; the form keeps what was typed
        await editor.choose(page, "On a day");
        await editor.date(page).fill(addDays(today, -1));
        await editor.add(page).click();
        await expect(page.getByText(notePast).first()).toBeVisible();
        await expect(editor.date(page)).toBeFocused();
        await expect(editor.title(page)).toHaveValue("Mend the fence");
        expect(sent.calls).toEqual(["POST /api/v1/tasks"]);
        await expect(page).toHaveURL(/\/tasks\/new$/);

        // and the same through the API, for a deadline too
        for (const mode of ["scheduledDay", "deadline"] as const) {
          const response = await context.request.post("/api/v1/tasks", {
            data: { title: "Past", schedule: { kind: "oneOff", when: { mode, date: addDays(today, -1) } } },
          });
          expect(response.status()).toBe(422);
          expect(((await response.json()) as { code: string }).code).toBe("invalid_schedule");
        }

        // fixing the day lets it through
        await editor.date(page).fill(today);
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Mend the fence")).toHaveCount(1);
      },
    );

    signedIn("shows the server's notes for a title or notes that are too long, at their fields", async ({ page }) => {
      await page.goto("/tasks/new");
      await editor.title(page).fill("x".repeat(121));
      await editor.add(page).click();
      await expect(page.getByText("A task's title can't be longer than 120 characters.")).toBeVisible();
      await expect(editor.title(page)).toBeFocused();
      await editor.title(page).fill("x".repeat(120));
      await editor.notes(page).fill("n".repeat(2001));
      await editor.add(page).click();
      await expect(page.getByText("Notes can't be longer than 2000 characters.")).toBeVisible();
      await expect(editor.notes(page)).toBeFocused();
      await editor.notes(page).fill("two\nlines");
      await editor.add(page).click();
      await expect(page).toHaveURL(/\/now$/);
    });

    signedIn("a task that is not there says so, with a way back to Now", async ({ page }) => {
      await page.goto("/tasks/01a24d28-2b2f-7b00-8000-000000000000");
      await expect(page.getByText("This task isn't here any more.")).toBeVisible();
      await page.getByRole("link", { name: "Back to Now" }).click();
      await expect(page).toHaveURL(/\/now$/);
    });

    signedIn(
      "a room removed while the editor is open falls back, visibly, to No room, and saving works",
      async ({ page, context }) => {
        const cellar = await createRoom(context.request, "Cellar");
        await page.goto("/tasks/new");
        await editor.room(page).selectOption({ label: "Cellar" });
        await editor.title(page).fill("Sort the cellar");
        const gone = await context.request.delete(`/api/v1/rooms/${cellar.id}`);
        expect(gone.status()).toBe(204);
        await expect(editor.room(page)).toHaveValue("");
        await expect(page.locator("aside")).toContainText("No room");
        await expect(editor.title(page)).toHaveValue("Sort the cellar");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Sort the cellar")).not.toContainText("Cellar");
      },
    );

    signedIn(
      "returns to the screen it was opened from, on Save and on Cancel; a later day goes to Now",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        // From House: its header has the Add task key at computer size, the bottom bar's Add key serves the phone.
        await page.goto("/house");
        await expect(page.getByRole("heading", { level: 1, name: "House" })).toBeVisible();
        await page.getByRole("link", { name: /^add/i }).first().click();
        await expect(page).toHaveURL(/\/tasks\/new$/);
        await page.getByRole("link", { name: "Cancel" }).click();
        await expect(page).toHaveURL(/\/house$/);

        await page.getByRole("link", { name: /^add/i }).first().click();
        await editor.title(page).fill("Dust the shelves");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/house$/);

        await page.getByRole("link", { name: /^add/i }).first().click();
        await editor.title(page).fill("Order the new rug");
        await editor.date(page).fill(addDays(today, 5));
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(page.getByText(`Saved. It will show on Now on ${longDay(addDays(today, 5))}.`)).toBeVisible();
      },
    );
  });
}

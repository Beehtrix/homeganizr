import { expect } from "./support";
import {
  addDays,
  answerOf,
  answerOfSave,
  clock,
  computer,
  createRoom,
  createTask,
  daysBetween,
  editor,
  foldMs,
  householdToday,
  letDaysPass,
  longDay,
  now,
  openNow,
  phone,
  reload,
  sameYearDay,
  settled,
  shortDay,
  signedIn,
  titles,
  undoMs,
} from "./tasks";

for (const viewport of [phone, computer]) {
  signedIn.describe(`one-off tasks on Now at ${viewport.width}px`, () => {
    signedIn.use({ viewport });

    signedIn(
      "one task of each kind, made in the editor, lands in its section with its line",
      async ({ page, context, member }) => {
        await createRoom(context.request, "Kitchen");
        const today = await householdToday(context.request);
        await openNow(page);
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
        await expect(now.section(page, "Still open")).toHaveCount(0);
        await expect(now.section(page, "Any time")).toHaveCount(0);

        // On a day that is today: the editor opens on today, nobody, no room.
        await page.goto("/tasks/new");
        await expect(editor.date(page)).toHaveValue(today);
        await editor.title(page).fill("Water the plants");
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Water the plants")).toHaveCount(1);

        // With a person and a room, and notes.
        await page.goto("/tasks/new");
        await editor.title(page).fill("Sweep the porch");
        await editor.notes(page).fill("Front steps too");
        await editor.choose(page, member.name);
        await editor.room(page).selectOption({ label: "Kitchen" });
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Sweep the porch")).toHaveCount(1);

        // By a deadline that has not come: Any time, with "By".
        const deadline = addDays(today, 9);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Renew the parking permit");
        await editor.choose(page, "By a deadline");
        await editor.date(page).fill(deadline);
        await editor.choose(page, member.name);
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Renew the parking permit")).toHaveCount(1);

        // No date: Any time, with "Whenever".
        await page.goto("/tasks/new");
        await editor.title(page).fill("Sort the toolbox");
        await editor.choose(page, "No date");
        await expect(editor.date(page)).toHaveCount(0);
        await editor.room(page).selectOption({ label: "Kitchen" });
        await editor.add(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Sort the toolbox")).toHaveCount(1);

        // A deadline today is on Today, like a day that is today.
        await page.goto("/tasks/new");
        await editor.title(page).fill("Return the library book");
        await editor.choose(page, "By a deadline");
        await editor.date(page).fill(today);
        await editor.add(page).click();

        await expect(page).toHaveURL(/\/now$/);
        // oldest first
        await expect(titles(page, "Today")).toHaveText([
          "Water the plants",
          "Sweep the porch",
          "Return the library book",
        ]);
        await expect(now.row(page, "Water the plants")).toContainText("One-off");
        await expect(now.row(page, "Water the plants")).not.toContainText("Kitchen");
        await expect(now.row(page, "Sweep the porch")).toContainText(member.name);
        await expect(now.row(page, "Sweep the porch")).toContainText("Kitchen");
        await expect(now.row(page, "Return the library book")).toContainText("One-off");
        await expect(now.row(page, "Return the library book")).not.toContainText("By ");

        // a deadline first, then no date
        await expect(titles(page, "Any time")).toHaveText(["Renew the parking permit", "Sort the toolbox"]);
        await expect(now.row(page, "Renew the parking permit")).toContainText(
          `By ${shortDay(deadline, today)} · one-off`,
        );
        await expect(now.row(page, "Renew the parking permit")).toContainText(member.name);
        await expect(now.row(page, "Sort the toolbox")).toContainText("Whenever · one-off");
        await expect(now.row(page, "Sort the toolbox")).toContainText("Kitchen");

        // The state holds after a reload.
        await page.reload();
        await expect(titles(page, "Today")).toHaveText([
          "Water the plants",
          "Sweep the porch",
          "Return the library book",
        ]);
        await expect(titles(page, "Any time")).toHaveText(["Renew the parking permit", "Sort the toolbox"]);
        await expect(now.row(page, "Sweep the porch")).toContainText("Kitchen");
        await expect(now.row(page, "Renew the parking permit")).toContainText(
          `By ${shortDay(deadline, today)} · one-off`,
        );
      },
    );

    signedIn(
      "a title or room name of 120 unbroken characters wraps inside its card: no sideways scroll on Now or in the editor",
      async ({ page, context }) => {
        const room = await createRoom(context.request, "R".repeat(40));
        const task = await createTask(context.request, { title: "w".repeat(120), roomId: room.id });
        const sideways = () =>
          page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        await openNow(page);
        await expect(now.row(page, "w".repeat(120))).toBeVisible();
        expect(await sideways()).toBeLessThanOrEqual(0);
        await page.goto(`/tasks/${task.id}`);
        await expect(editor.title(page)).toHaveValue("w".repeat(120));
        expect(await sideways()).toBeLessThanOrEqual(0);
      },
    );

    signedIn(
      "a day in another year is written with its year, next year and last year, and one in this year without",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const year = Number(today.slice(0, 4));
        const nextYear = `${year + 1}-01-02`;
        const lastYear = `${year - 1}-12-20`;
        const near = sameYearDay(today);
        await createTask(context.request, { title: "Next year deadline", when: { mode: "deadline", date: nextYear } });
        const lastYearTask = await createTask(context.request, { title: "Last year task" });
        await letDaysPass(context.request, lastYearTask.id, daysBetween(lastYear, today));
        if (near.passed) {
          const earlier = await createTask(context.request, { title: "This year task" });
          await letDaysPass(context.request, earlier.id, 1);
        } else {
          await createTask(context.request, { title: "This year task", when: { mode: "deadline", date: near.day } });
        }
        await openNow(page);
        const line = (title: string) => now.row(page, title).locator("p");
        await expect(line("Next year deadline")).toHaveText(`By ${shortDay(nextYear, today)} · one-off`);
        await expect(line("Next year deadline")).toContainText(String(year + 1));
        await expect(line("Last year task")).toHaveText(`Since ${shortDay(lastYear, today)} · one-off`);
        await expect(line("Last year task")).toContainText(String(year - 1));
        await expect(line("This year task")).toHaveText(
          `${near.passed ? "Since" : "By"} ${shortDay(near.day, today)} · one-off`,
        );
        await expect(line("This year task")).not.toContainText(String(year));
      },
    );

    signedIn(
      "a task for a later day is saved and shows on Now only with its one plain line",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const later = addDays(today, 3);
        await page.goto("/tasks/new");
        await editor.title(page).fill("Book the dentist");
        await editor.date(page).fill(later);
        const answer = answerOfSave(page, "POST");
        await editor.add(page).click();
        const created = await answer;
        expect(created.status()).toBe(201);
        const { id } = (await created.json()) as { id: string };

        await expect(page).toHaveURL(/\/now$/);
        await expect(
          page.getByRole("status").filter({ hasText: `Saved. It will show on Now on ${longDay(later)}.` }),
        ).toBeVisible();
        // the board is drawn only once the list has arrived: the Today section is the proof
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
        await expect(page.locator("li[data-row-id]")).toHaveCount(0);

        // said once: a reload does not say it again, and on a cold visit the task is still not on Now
        await page.reload();
        await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
        await expect(now.section(page, "Any time")).toHaveCount(0);
        await expect(now.section(page, "Still open")).toHaveCount(0);
        await expect(page.locator("li[data-row-id]")).toHaveCount(0);
        await expect(page.getByText("Saved. It will show on Now")).toHaveCount(0);

        // and it is kept, with its day: its editor finds it
        await page.goto(`/tasks/${id}`);
        await expect(editor.title(page)).toHaveValue("Book the dentist");
        await expect(page.getByRole("radio", { name: "On a day", exact: true })).toBeChecked();
        await expect(editor.date(page)).toHaveValue(later);
      },
    );

    signedIn(
      "completes and undoes, completes and lets it leave, discards and undoes, discards and lets it leave; each state holds after a reload",
      async ({ page, context }) => {
        for (const title of ["Alpha done undone", "Bravo done gone", "Charlie discard undone", "Delta discard gone"])
          await createTask(context.request, { title });
        await clock.install(page);
        await openNow(page);
        await clock.freeze(page);
        await expect(titles(page, "Today")).toHaveText([
          "Alpha done undone",
          "Bravo done gone",
          "Charlie discard undone",
          "Delta discard gone",
        ]);

        // Complete, then Undo: back as it was, and still there after a reload (the Undo itself was answered first).
        await now.check(page, "Alpha done undone").click();
        await expect(now.undoDone(page, "Alpha done undone")).toBeVisible();
        await expect(now.row(page, "Alpha done undone")).toContainText("Done");
        const undoneAlpha = answerOf(page, "undo");
        await now.undoDone(page, "Alpha done undone").click();
        expect((await undoneAlpha).status()).toBe(204);
        await expect(now.discard(page, "Alpha done undone")).toBeVisible();
        await reload(page);
        await expect(titles(page, "Today")).toHaveText([
          "Alpha done undone",
          "Bravo done gone",
          "Charlie discard undone",
          "Delta discard gone",
        ]);

        // Discard, then Undo.
        await now.discard(page, "Charlie discard undone").click();
        await expect(now.undoDiscard(page, "Charlie discard undone")).toBeFocused();
        const undoneCharlie = answerOf(page, "undo");
        await now.undoDiscard(page, "Charlie discard undone").click();
        expect((await undoneCharlie).status()).toBe(204);
        await expect(now.discard(page, "Charlie discard undone")).toBeVisible();
        await reload(page);
        await expect(titles(page, "Today")).toHaveText([
          "Alpha done undone",
          "Bravo done gone",
          "Charlie discard undone",
          "Delta discard gone",
        ]);

        // Complete and discard: the rows wait their 6 seconds, then leave, and neither comes back after a reload.
        await clock.freeze(page);
        const completed = answerOf(page, "complete");
        const discarded = answerOf(page, "discard");
        await now.check(page, "Bravo done gone").click();
        await now.discard(page, "Delta discard gone").click();
        expect((await completed).status()).toBe(200);
        expect((await discarded).status()).toBe(200);
        await expect(now.undoDone(page, "Bravo done gone")).toBeVisible();
        await expect(now.undoDiscard(page, "Delta discard gone")).toBeVisible();
        await clock.advance(page, undoMs - 1);
        await expect(now.undoDone(page, "Bravo done gone")).toBeVisible();
        await expect(now.undoDiscard(page, "Delta discard gone")).toBeVisible();
        await clock.advance(page, 1 + foldMs);
        await expect(now.row(page, "Bravo done gone")).toHaveCount(0);
        await expect(now.row(page, "Delta discard gone")).toHaveCount(0);
        await expect(titles(page, "Today")).toHaveText(["Alpha done undone", "Charlie discard undone"]);
        await reload(page);
        await expect(titles(page, "Today")).toHaveText(["Alpha done undone", "Charlie discard undone"]);

        // Nothing says what was done or discarded once it has left, and nothing counts it.
        const text = (await page.getByRole("main").innerText()).toLowerCase();
        for (const word of ["discarded", "late", "overdue", "missed", "expired", "streak"])
          expect(text, word).not.toContain(word);
      },
    );

    signedIn("reloading within the 6 seconds keeps the action", async ({ page, context }) => {
      await createTask(context.request, { title: "Echo reload" });
      await createTask(context.request, { title: "Foxtrot reload" });
      await clock.install(page);
      await openNow(page);
      await clock.freeze(page);
      const completed = answerOf(page, "complete");
      const discarded = answerOf(page, "discard");
      await now.check(page, "Echo reload").click();
      await now.discard(page, "Foxtrot reload").click();
      await expect(now.undoDone(page, "Echo reload")).toBeVisible();
      await expect(now.undoDiscard(page, "Foxtrot reload")).toBeVisible();
      expect((await completed).status()).toBe(200);
      expect((await discarded).status()).toBe(200);
      // still inside the window (the browser's time stands still) when the page is read again
      await clock.advance(page, undoMs - 100);
      await expect(now.undoDone(page, "Echo reload")).toBeVisible();
      await reload(page);
      await expect(now.section(page, "Today")).toContainText("Nothing planned for today");
      await expect(page.locator("li[data-row-id]")).toHaveCount(0);
    });

    signedIn(
      "a task whose day has passed is under Still open, earliest first, with Since; it can still be renamed and brought to today",
      async ({ page, context }) => {
        const today = await householdToday(context.request);
        const older = await createTask(context.request, { title: "Golf older day" });
        const newer = await createTask(context.request, {
          title: "Hotel passed deadline",
          when: { mode: "deadline", date: addDays(today, 2) },
        });
        await createTask(context.request, { title: "India stays today" });
        await letDaysPass(context.request, newer.id, 5);
        await letDaysPass(context.request, older.id, 9);
        await openNow(page);

        const stillOpen = now.section(page, "Still open");
        await expect(stillOpen).toContainText("From earlier days");
        await expect(titles(page, "Still open")).toHaveText(["Golf older day", "Hotel passed deadline"]);
        await expect(now.row(page, "Golf older day")).toContainText(
          `Since ${shortDay(addDays(today, -9), today)} · one-off`,
        );
        await expect(now.row(page, "Hotel passed deadline")).toContainText(
          `Since ${shortDay(addDays(today, -3), today)} · one-off`,
        );
        await expect(titles(page, "Today")).toHaveText(["India stays today"]);

        // no blame: no count of days, no word for lateness, nothing in red
        const text = (await page.getByRole("main").innerText()).toLowerCase();
        for (const word of ["late", "overdue", "missed", "days ago"]) expect(text, word).not.toContain(word);
        const colours = await stillOpen
          .locator("*")
          .evaluateAll((elements) => elements.map((element) => getComputedStyle(element).color));
        for (const colour of colours) {
          const [red, green, blue] = (colour.match(/\d+/g) ?? ["0", "0", "0"]).map(Number);
          expect(red > 200 && green < 90 && blue < 90, `a red text colour ${colour}`).toBe(false);
        }

        // Done and Undo work from there too
        await now.check(page, "Golf older day").click();
        await now.undoDone(page, "Golf older day").click();
        await expect(titles(page, "Still open")).toHaveText(["Golf older day", "Hotel passed deadline"]);

        // Renaming keeps its old day (the day is not checked again), and it stays under Still open.
        await now.title(page, "Golf older day").click();
        await expect(editor.date(page)).toHaveValue(addDays(today, -9));
        await editor.title(page).fill("Golf older day renamed");
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(now.row(page, "Golf older day renamed")).toContainText(
          `Since ${shortDay(addDays(today, -9), today)}`,
        );
        await expect(titles(page, "Still open")).toHaveText(["Golf older day renamed", "Hotel passed deadline"]);

        // A new day replaces the entry: today's task joins Today, the other stays.
        await now.title(page, "Golf older day renamed").click();
        await editor.date(page).fill(today);
        await editor.save(page).click();
        await expect(page).toHaveURL(/\/now$/);
        await expect(titles(page, "Today")).toHaveText(["Golf older day renamed", "India stays today"]);
        await expect(titles(page, "Still open")).toHaveText(["Hotel passed deadline"]);
      },
    );

    signedIn(
      "by keyboard only: complete, undo, discard, and focus never lands nowhere when a row leaves",
      async ({ page, context }) => {
        for (const title of ["Kilo first", "Lima second", "Mike third"]) await createTask(context.request, { title });
        await clock.install(page);
        await openNow(page);
        await clock.freeze(page);

        // reach the first check, press Space
        await now.check(page, "Kilo first").focus();
        await page.keyboard.press("Space");
        await expect(now.undoDone(page, "Kilo first")).toBeVisible();
        await expect(now.check(page, "Kilo first")).toBeFocused();
        // Tab goes on through the title and the Undo key
        await page.keyboard.press("Tab");
        await expect(now.title(page, "Kilo first")).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(now.undoDone(page, "Kilo first")).toBeFocused();
        const undone = answerOf(page, "undo");
        await page.keyboard.press("Enter");
        expect((await undone).status()).toBe(204);
        await expect(now.discard(page, "Kilo first")).toBeVisible();
        await expect(now.discard(page, "Kilo first")).not.toHaveAttribute("aria-disabled", "true"); // the Undo is answered

        // Discard by keyboard: focus goes to its Undo key, and Undo puts it back on the Discard key
        await now.discard(page, "Lima second").focus();
        await page.keyboard.press("Enter");
        await expect(now.undoDiscard(page, "Lima second")).toBeFocused();
        const undoneLima = answerOf(page, "undo");
        await page.keyboard.press("Enter");
        expect((await undoneLima).status()).toBe(204);
        await expect(now.discard(page, "Lima second")).toBeFocused();

        // A row that leaves while it holds focus hands focus to the next row's check
        await now.discard(page, "Kilo first").focus();
        await page.keyboard.press("Enter");
        await expect(now.undoDiscard(page, "Kilo first")).toBeFocused();
        await clock.advance(page, undoMs + foldMs);
        await expect(now.row(page, "Kilo first")).toHaveCount(0);
        await expect(now.check(page, "Lima second")).toBeFocused();

        // and when the last ones leave, focus goes to the section heading, not to nothing
        await now.check(page, "Mike third").focus();
        await page.keyboard.press("Space");
        await now.check(page, "Lima second").focus();
        await page.keyboard.press("Space");
        await expect(now.undoDone(page, "Lima second")).toBeVisible();
        await clock.advance(page, undoMs + foldMs);
        await expect(now.row(page, "Mike third")).toHaveCount(0);
        await expect(now.row(page, "Lima second")).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeFocused();
      },
    );
  });
}

signedIn.describe("reduced motion", () => {
  signedIn.use({ viewport: phone, reducedMotion: "reduce" });

  signedIn(
    "a done row and a discarded row each wait their 6 seconds for Undo, then go at once, without a fold",
    async ({ page, context }) => {
      for (const title of ["November still", "Oscar discard", "Papa done"])
        await createTask(context.request, { title });
      await clock.install(page);
      await openNow(page);
      await clock.freeze(page);
      // Undo still works
      await now.check(page, "November still").click();
      await expect(now.undoDone(page, "November still")).toBeVisible();
      const undone = answerOf(page, "undo");
      await now.undoDone(page, "November still").click();
      expect((await undone).status()).toBe(204);
      await expect(now.discard(page, "November still")).toBeVisible();
      // both kinds of row, started together
      await now.discard(page, "Oscar discard").click();
      await now.check(page, "Papa done").click();
      await expect(now.undoDiscard(page, "Oscar discard")).toBeVisible();
      await expect(now.undoDone(page, "Papa done")).toBeVisible();
      await clock.advance(page, undoMs - 1);
      await expect(now.undoDiscard(page, "Oscar discard")).toBeVisible();
      await expect(now.undoDone(page, "Papa done")).toBeVisible();
      // one more millisecond: with no fold, both are gone with no more time passing
      await clock.advance(page, 1);
      await expect(now.row(page, "Oscar discard")).toHaveCount(0);
      await expect(now.row(page, "Papa done")).toHaveCount(0);
      await expect(titles(page, "Today")).toHaveText(["November still"]);
      expect(await settled(page)).toBe(200);
    },
  );
});

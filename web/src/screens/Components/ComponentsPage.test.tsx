import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "../../test/server";

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

async function openCards() {
  server = mockSession(sam, {
    "GET /api/v1/health": () => json(200, { status: "ok" }),
    "POST /api/v1/schedule/preview": () => json(200, { sentence: "Every day.", note: null, nextDates: [] }),
  });
  renderApp("/components");
  await screen.findByRole("heading", { name: "Component sheet · direction arcade" });
  const section = document.getElementById("cards");
  if (!section) throw new Error("the option cards section is missing");
  return section;
}

test("the option cards are shown in every state, each state its own specimen", async () => {
  const cards = await openCards();
  const example = (state: string) => within(cards).getByRole("group", { name: `Example, ${state}` });
  const card = (state: string) => within(example(state)).getByRole("radio") as HTMLInputElement;
  const face = (state: string) => card(state).closest("label") as HTMLElement;

  // The forced states are the ones the card is given, and only those.
  expect(face("Rest")).not.toHaveAttribute("data-preview");
  expect(face("Hover")).toHaveAttribute("data-preview", "hover");
  expect(face("Pressed")).toHaveAttribute("data-preview", "pressed");
  expect(face("Focus")).toHaveAttribute("data-preview", "focus");
  expect(face("Selected")).not.toHaveAttribute("data-preview");
  expect(face("Disabled")).not.toHaveAttribute("data-preview");
  // A forced state is not a tab stop; the others are.
  for (const state of ["Hover", "Pressed", "Focus"]) expect(card(state)).toHaveAttribute("tabindex", "-1");
  for (const state of ["Rest", "Selected", "Disabled"]) expect(card(state)).not.toHaveAttribute("tabindex");
  // Only the selected example is checked; only the disabled one is busy.
  expect(["Rest", "Hover", "Pressed", "Selected", "Focus", "Disabled"].filter((state) => card(state).checked)).toEqual([
    "Selected",
  ]);
  expect(card("Disabled")).toHaveAttribute("aria-disabled", "true");
  for (const state of ["Rest", "Hover", "Pressed", "Selected", "Focus"])
    expect(card(state)).not.toHaveAttribute("aria-disabled");
});

test("the interactive option cards change the checked card with the keyboard", async () => {
  const user = userEvent.setup();
  const cards = await openCards();
  const group = within(cards).getByRole("group", { name: "Kind of task" });
  const [first, second] = within(group).getAllByRole("radio") as HTMLInputElement[];
  const checkedBefore = first.checked ? first : second;
  checkedBefore.focus();
  await user.keyboard(first.checked ? "{ArrowRight}" : "{ArrowLeft}");
  expect(checkedBefore.checked).toBe(false);
  expect([first, second].filter((radio) => radio.checked)).toHaveLength(1);
});

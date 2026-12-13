import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { json, mockSession, renderApp, sam } from "./test/server";

let server: ReturnType<typeof mockSession>;
beforeEach(() => {
  // The editor offers the household's members and rooms; a task that is not there answers 404.
  server = mockSession(sam, {
    "GET /api/v1/members": () => json(200, []),
    "GET /api/v1/tasks/abc": () => json(404, { code: "task_not_found", message: "No such task." }),
    "POST /api/v1/schedule/preview": () => json(200, { sentence: "Once.", note: "", nextDates: [] }),
  });
});
afterEach(() => server.restore());

/** Shows the screen once the app knows who is signed in. */
async function renderAt(path: string) {
  renderApp(path);
  await screen.findByRole("navigation", { name: "Main" });
}

test.each([
  ["/now", "Now"],
  ["/upcoming", "Upcoming"],
  ["/tasks", "All tasks"],
  ["/house", "House"],
  ["/tasks/new", "New task"],
  ["/tasks/abc", "Edit task"],
])("%s shows its heading", async (path, heading) => {
  await renderAt(path);
  expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
});

test("the root redirects to Now", async () => {
  await renderAt("/");
  expect(await screen.findByRole("heading", { level: 1, name: "Now" })).toBeInTheDocument();
});

test("the main navigation marks the current screen", async () => {
  await renderAt("/upcoming");
  const nav = screen.getByRole("navigation", { name: "Main" });
  expect(nav.querySelector('[aria-current="page"]')).toHaveTextContent("Upcoming");
});

test("the document title follows the page heading", async () => {
  const user = userEvent.setup();
  await renderAt("/now");
  expect(document.title).toBe("Now · Homeganizr");
  await user.click(screen.getByRole("link", { name: "All tasks" }));
  expect(document.title).toBe("All tasks · Homeganizr");
});

test("focus moves to the page heading when the route changes, not on first load", async () => {
  const user = userEvent.setup();
  await renderAt("/now");
  expect(screen.getByRole("heading", { level: 1 })).not.toHaveFocus();
  await user.click(screen.getByRole("link", { name: "Upcoming" }));
  expect(screen.getByRole("heading", { level: 1, name: "Upcoming" })).toHaveFocus();
});

test("a skip link comes first and moves focus to the main content", async () => {
  const user = userEvent.setup();
  await renderAt("/now");
  await user.tab();
  const skip = screen.getByRole("link", { name: "Skip to content" });
  expect(skip).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(screen.getByRole("main")).toHaveFocus();
});

test("tab order on the phone: logo, House, the page, then the navigation keys", async () => {
  const user = userEvent.setup();
  await renderAt("/tasks/new");
  await screen.findByLabelText("Title");
  const order: string[] = [];
  for (let i = 0; i < 30; i++) {
    await user.tab();
    order.push(document.activeElement?.textContent?.trim() ?? "");
  }
  const at = (text: string) => order.findIndex((t) => t.includes(text));
  expect(at("House")).toBeGreaterThan(-1);
  expect(at("Back")).toBeGreaterThan(at("House"));
  expect(at("Add task")).toBeGreaterThan(at("Back")); // the form, in the order it is seen
  expect(at("Now")).toBeGreaterThan(at("Add task"));
});

test("the shell asks the server only who is signed in", async () => {
  await renderAt("/tasks");
  // All tasks reads its own list, and the members and rooms its filters offer; nothing else.
  await waitFor(() =>
    expect([...server.requests].sort()).toEqual([
      "GET /api/v1/me",
      "GET /api/v1/members",
      "GET /api/v1/rooms",
      "GET /api/v1/tasks",
    ]),
  );
});

test("the editor uses the plain page title with a Back key", async () => {
  await renderAt("/tasks/new");
  expect(screen.getByRole("link", { name: /Back/ })).toHaveAttribute("href", "/now"); // opened from nowhere in particular
});

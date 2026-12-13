import { render } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import {
  backTarget,
  openedFromTasks,
  openedFromUpcoming,
  tasksRoute,
  upcomingRoute,
  useEditorLinkState,
  type EditorState,
} from "./backTarget";

/** What a screen's link to the editor carries, on the screen the router opened for `path`, and which screen that is. */
function linkStateAt(path: string): { route: string; state: EditorState } {
  const seen: { route: string; state: EditorState }[] = [];
  function Probe({ route }: { route: string }) {
    seen.push({ route, state: useEditorLinkState() });
    return null;
  }
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={upcomingRoute} element={<Probe route="upcoming" />} />
        <Route path={tasksRoute} element={<Probe route="tasks" />} />
        <Route path="*" element={<Probe route="other" />} />
      </Routes>
    </MemoryRouter>,
  );
  return seen.at(-1)!;
}

test("Upcoming is said exactly when the router opens Upcoming: any case, a trailing slash, an encoded letter, a search or a hash", () => {
  for (const path of [
    "/upcoming",
    "/upcoming/",
    "/Upcoming",
    "/UPCOMING/",
    "/%75pcoming?view=all",
    "/UP%43OMING/",
    "/upcoming?day=2026-12-12",
    "/upcoming#top",
  ]) {
    const { route, state } = linkStateAt(path);
    expect([path, route, openedFromUpcoming(state)]).toEqual([path, "upcoming", true]);
  }
  for (const path of [
    "/now",
    "/",
    "/upcomingx",
    "/upcoming/more",
    "/tasks/upcoming",
    "/now?upcoming",
    "/upcoming%2F",
    "/%2Fupcoming",
  ]) {
    const { route, state } = linkStateAt(path);
    expect([path, route, openedFromUpcoming(state)]).toEqual([path, "other", false]);
  }
});

test("the address to go back to is kept as it was written, search included", () => {
  expect(linkStateAt("/%75pcoming?view=all").state.from).toBe("/%75pcoming?view=all");
  expect(linkStateAt("/now?x=1").state.from).toBe("/now?x=1");
});

test("a state that does not say Upcoming is not Upcoming", () => {
  for (const state of [null, undefined, {}, { from: "/upcoming" }, { upcoming: "yes" }])
    expect(openedFromUpcoming(state)).toBe(false);
});

test("the editor goes back to where it came from, search included, and to Now otherwise", () => {
  expect(backTarget({ from: "/upcoming/?day=2026-12-12" })).toBe("/upcoming/?day=2026-12-12");
  expect(backTarget({ from: "/tasks/x" })).toBe("/now");
  expect(backTarget({ from: "//elsewhere.example" })).toBe("/now");
  expect(backTarget(null)).toBe("/now");
});

test("All tasks is said exactly when the router opens All tasks: any case, a trailing slash, an encoded letter, a search", () => {
  for (const path of ["/tasks", "/tasks/", "/Tasks", "/TASKS/", "/%74asks?q=mow&sort=az", "/tasks/?q=mow&sort=az"]) {
    const { route, state } = linkStateAt(path);
    expect([path, route, openedFromTasks(state)]).toEqual([path, "tasks", true]);
  }
  for (const path of ["/now", "/tasksx", "/tasks/new", "/upcoming"])
    expect(openedFromTasks(linkStateAt(path).state)).toBe(false);
  for (const state of [null, {}, { from: "/tasks" }, { tasks: "yes" }]) expect(openedFromTasks(state)).toBe(false);
});

test("a way back to All tasks is kept in any spelling the router accepts; an editor address is never one", () => {
  for (const from of ["/tasks/?q=mow&sort=az", "/Tasks?q=mow", "/tasks#top"]) expect(backTarget({ from })).toBe(from);
  for (const from of ["/tasks/new", "/tasks/new/", "/Tasks/NEW?x=1", "/tasks/5a0e5f1e-0000-4000-8000-000000000001/"])
    expect(backTarget({ from })).toBe("/now");
});

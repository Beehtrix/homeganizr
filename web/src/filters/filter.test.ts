import { carriedSearch, filterFrom, matches, noFilter, pathWithFilter, searchOf, withFilter } from "./filter";

const own = "0198a000-0000-7000-8000-000000000001";
const alex = "0198a000-0000-7000-8000-000000000002";
const kitchen = "0198b000-0000-7000-8000-000000000001";
const known = { own, members: [own, alex], rooms: [kitchen] };
const read = (query: string, over: Partial<typeof known> = {}) =>
  filterFrom(new URLSearchParams(query), { ...known, ...over });

describe("reading the address", () => {
  test("nothing is everyone and any room", () => {
    expect(read("")).toEqual(noFilter);
  });

  test("me, none, a member's id and a room's id are read as they are", () => {
    expect(read("who=me")).toEqual({ who: "me", room: "all" });
    expect(read("who=none")).toEqual({ who: "none", room: "all" });
    expect(read(`who=${alex}`)).toEqual({ who: alex, room: "all" });
    expect(read(`room=${kitchen}`)).toEqual({ who: "all", room: kitchen });
    expect(read(`who=none&room=${kitchen}`)).toEqual({ who: "none", room: kitchen });
  });

  test("the signed-in member's own id is Mine", () => {
    expect(read(`who=${own}`)).toEqual({ who: "me", room: "all" });
    expect(read(`who=${own.toUpperCase()}`)).toEqual({ who: "me", room: "all" });
  });

  test("an id that is not in the household is dropped once the list is known", () => {
    expect(read("who=0198a000-0000-7000-8000-0000000000ff")).toEqual(noFilter);
    expect(read("room=0198b000-0000-7000-8000-0000000000ff")).toEqual(noFilter);
  });

  test("while a list is not known (loading, or its read failed) an id is kept", () => {
    const other = "0198a000-0000-7000-8000-0000000000ff";
    expect(read(`who=${other}`, { members: undefined })).toEqual({ who: other, room: "all" });
    expect(read(`room=${kitchen}`, { rooms: undefined })).toEqual({ who: "all", room: kitchen });
  });

  test("anything unreadable is the default, whether or not the lists are known", () => {
    for (const query of [
      "who=",
      "who=everyone",
      "who=all",
      "who=ME",
      "who=1",
      "room=kitchen",
      "room=none",
      "room=me",
    ]) {
      expect(read(query, { members: undefined, rooms: undefined })).toEqual(noFilter);
    }
  });
});

describe("writing the address", () => {
  test("the defaults leave nothing, and the rest of the address is kept", () => {
    expect(withFilter(new URLSearchParams("who=me&q=bins&sort=az"), noFilter).toString()).toBe("q=bins&sort=az");
    expect(withFilter(new URLSearchParams("q=bins"), { who: "me", room: kitchen }).toString()).toBe(
      `q=bins&who=me&room=${kitchen}`,
    );
    expect(withFilter(new URLSearchParams(`who=me&room=${kitchen}`), { who: "none", room: "all" }).toString()).toBe(
      "who=none",
    );
  });

  test("a link to another screen carries only Who and Room, never Find or Sort", () => {
    expect(carriedSearch(new URLSearchParams(`q=bins&sort=az&who=me&room=${kitchen}`))).toBe(`?who=me&room=${kitchen}`);
    expect(carriedSearch(new URLSearchParams("q=bins&sort=az"))).toBe("");
    expect(pathWithFilter("/now", new URLSearchParams("who=none&sort=az"))).toBe("/now?who=none");
    expect(pathWithFilter("/now", new URLSearchParams(""))).toBe("/now");
  });

  test("the query of an address written as text", () => {
    expect(carriedSearch(searchOf("/now?who=me#top"))).toBe("?who=me");
    expect(carriedSearch(searchOf("/house"))).toBe("");
  });
});

describe("matching a row", () => {
  const sam = { id: own };
  const alexRef = { id: alex };
  const room = { id: kitchen };
  test("everyone and any room match everything, a task with nobody or no room included", () => {
    expect(matches(noFilter, {}, own)).toBe(true);
    expect(matches(noFilter, { assignee: alexRef, room }, own)).toBe(true);
  });
  test("Mine is the signed-in member's tasks; a member is theirs; Nobody's is the tasks given to no one", () => {
    expect(matches({ who: "me", room: "all" }, { assignee: sam }, own)).toBe(true);
    expect(matches({ who: "me", room: "all" }, { assignee: alexRef }, own)).toBe(false);
    expect(matches({ who: "me", room: "all" }, {}, own)).toBe(false);
    expect(matches({ who: alex, room: "all" }, { assignee: alexRef }, own)).toBe(true);
    expect(matches({ who: alex, room: "all" }, { assignee: sam }, own)).toBe(false);
    expect(matches({ who: "none", room: "all" }, {}, own)).toBe(true);
    expect(matches({ who: "none", room: "all" }, { assignee: sam }, own)).toBe(false);
  });
  test("a room matches its tasks only, and Who and Room must both match", () => {
    expect(matches({ who: "all", room: kitchen }, { room }, own)).toBe(true);
    expect(matches({ who: "all", room: kitchen }, {}, own)).toBe(false);
    expect(matches({ who: "me", room: kitchen }, { assignee: sam }, own)).toBe(false);
    expect(matches({ who: "me", room: kitchen }, { assignee: sam, room }, own)).toBe(true);
  });
});

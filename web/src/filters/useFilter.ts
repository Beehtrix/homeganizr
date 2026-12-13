import { useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "react-router";
import { useAnnouncer } from "../screens/House/useAnnouncer";
import { useMembers } from "../members/queries";
import { useRooms } from "../rooms/queries";
import { useMe } from "../session/queries";
import { filterFrom, isFiltered, matches, noFilter, withFilter, type Filter, type Filterable } from "./filter";

/**
 * The Who and Room filter of the screen the member is on, read from the address (so that back, reload and a shared link
 * keep it) together with what the household has.
 *
 * - An address that asks for something that cannot be (an unreadable value, the member's own id, a member or room that
 *   does not exist) is rewritten to what it means, replacing its history entry. "Does not exist" is only decided once that
 *   list has been read and is up to date: while it loads or is read again, or if its read failed, the filter stays as asked.
 * - `choose` writes a choice as a new history entry, so that back undoes one choice; a choice the address already holds (a
 *   second press of the same key) adds none.
 */
export function useFilter() {
  const [params, setParams] = useSearchParams();
  const own = useMe().data?.member.id;
  const membersRead = useMembers();
  const roomsRead = useRooms();
  const members = membersRead.data;
  const rooms = roomsRead.data;
  // A list decides that an id is gone only when it comes from a read that has settled successfully and is not waiting to be
  // read again: a cached list that is being read again (after an invalidation, or on mount), or whose refresh is paused
  // (the browser is offline: `fetchStatus` "paused"), or whose last read failed, may be older than the address.
  const membersSettled = membersRead.isSuccess && membersRead.fetchStatus === "idle";
  const roomsSettled = roomsRead.isSuccess && roomsRead.fetchStatus === "idle";
  const memberIds = useMemo(
    () => (membersSettled ? members?.map((member) => member.id) : undefined),
    [members, membersSettled],
  );
  const roomIds = useMemo(() => (roomsSettled ? rooms?.map((room) => room.id) : undefined), [rooms, roomsSettled]);
  const filter = useMemo(
    () => filterFrom(params, { own, members: memberIds, rooms: roomIds }),
    [params, own, memberIds, roomIds],
  );

  // Clean the address of anything the filter does not mean, once.
  const clean = withFilter(params, filter).toString();
  const asked = params.toString();
  useEffect(() => {
    if (clean !== asked) setParams(new URLSearchParams(clean), { replace: true });
  }, [clean, asked, setParams]);

  // The address as of the latest press, not as of the last render: a second press (a fast double click, Enter twice) arrives
  // before the screen has rendered the first one, and must see that the address already holds its choice.
  const latest = useRef(asked);
  useEffect(() => {
    latest.current = asked;
  }, [asked]);
  const push = (build: (current: URLSearchParams) => URLSearchParams) => {
    const next = build(new URLSearchParams(latest.current));
    if (next.toString() === latest.current) return false;
    latest.current = next.toString();
    setParams(next);
    return true;
  };

  const { say, region } = useAnnouncer();

  return {
    filter,
    params,
    own,
    /** The other members, in the order House lists them (the signed-in member is the "Mine" key). Undefined until read. */
    others: useMemo(() => members?.filter((member) => member.id !== own), [members, own]),
    rooms,
    active: isFiltered(filter),
    matches: (row: Filterable) => matches(filter, row, own),
    choose: (next: Partial<Filter>) => {
      push((current) => withFilter(current, { ...filter, ...next }));
    },
    /** Back to everyone and any room: a new history entry, focus on the "Everyone" key, and a polite word for a screen reader. */
    reset: (announcement: string) => {
      if (push((current) => withFilter(current, noFilter))) cleared(say, announcement);
    },
    /** For a screen that writes its own address: the same focus and announcement as `reset`. */
    cleared: (announcement: string) => cleared(say, announcement),
    /** Draw once on the screen. */
    region,
  };
}

function cleared(say: (text: string) => void, announcement: string) {
  // The screen has one filter panel; its "Everyone" key is where focus goes, since the key that was pressed is gone.
  document.querySelector<HTMLInputElement>('form[data-filters] input[name="who"][value="all"]')?.focus();
  say(announcement);
}

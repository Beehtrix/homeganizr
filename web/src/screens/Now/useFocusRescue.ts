import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const controlSelectors = {
  check: "input[type=checkbox]",
  discard: "[data-discard]",
  undo: "[data-undo]",
  title: "a[href]",
};
const controls = Object.keys(controlSelectors) as (keyof typeof controlSelectors)[];

/** What was known about the focused control while it was still in the page. */
type Place = {
  element: Element;
  rowId: string | null;
  part: keyof typeof controlSelectors | undefined;
  /** Its row was in its undo window, done or discarded. */
  pending: string | null;
  /** The open rows after it and before it in its list, nearest first. */
  next: string[];
  previous: string[];
  /** Its section's heading. */
  heading: string | null;
};

const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
const isOpenRow = (el: Element | null): el is HTMLElement =>
  el instanceof HTMLElement && !!el.dataset.rowId && !el.hasAttribute("data-pending");

function siblings(row: HTMLElement, step: "nextElementSibling" | "previousElementSibling"): string[] {
  const ids: string[] = [];
  for (let at = row[step]; at; at = at[step]) if (isOpenRow(at)) ids.push(at.dataset.rowId!);
  return ids;
}

function placeOf(element: Element): Place {
  const row = element.closest<HTMLElement>("[data-row-id]");
  const part = controls.find((control) => element.matches(controlSelectors[control]));
  return {
    element,
    rowId: row?.dataset.rowId ?? null,
    part,
    pending: row?.getAttribute("data-pending") ?? null,
    next: row ? siblings(row, "nextElementSibling") : [],
    previous: row ? siblings(row, "previousElementSibling") : [],
    heading: element.closest("section")?.querySelector("h2")?.id ?? null,
  };
}

/** A heading takes focus when nothing else can: it is made focusable from script only. */
function heading(el: HTMLElement | null) {
  if (el) el.tabIndex = -1;
  return el;
}

/**
 * Restore the control if it moved with the row. Otherwise try the row's Undo while it waits, its Discard after an
 * undone discard, or its check; then the next or previous open row's check, the section heading or the page heading.
 */
function rescue(place: Place): HTMLElement | null {
  if (place.rowId) {
    const row = rowOf(place.rowId);
    if (row) {
      const same = place.part && row.querySelector<HTMLElement>(controlSelectors[place.part]);
      if (same && same.tabIndex >= 0) return same;
      if (row.hasAttribute("data-pending")) return row.querySelector<HTMLElement>("[data-undo]");
      if (place.part === "undo" && place.pending === "discarded")
        return row.querySelector<HTMLElement>("[data-discard]");
      return row.querySelector<HTMLElement>("input[type=checkbox], a");
    }
    for (const id of [...place.next, ...place.previous]) {
      const other = rowOf(id);
      if (isOpenRow(other)) return other.querySelector<HTMLElement>("input[type=checkbox], a");
    }
  }
  const own = place.heading ? document.getElementById(place.heading) : null;
  return heading(own ?? document.querySelector<HTMLElement>("main h1, h1"));
}

/**
 * Focus never falls to the document on Now. Whenever the screen is drawn again and the control that held focus inside
 * `area` has gone (its row left, its section disappeared, a refusal took its key away), focus moves to the next sensible
 * place (see `rescue`). Focus that is elsewhere is never taken: only focus that was lost is put back.
 */
export function useFocusRescue(area: RefObject<HTMLElement | null>, focus = (target: HTMLElement) => target.focus()) {
  const last = useRef<Place | null>(null);
  const remember = useCallback(() => {
    const element = document.activeElement;
    last.current = element && element !== document.body && area.current?.contains(element) ? placeOf(element) : null;
  }, [area]);

  useEffect(() => {
    document.addEventListener("focusin", remember);
    return () => document.removeEventListener("focusin", remember);
  }, [remember]);

  useLayoutEffect(() => {
    const place = last.current;
    const lost = !document.activeElement || document.activeElement === document.body;
    if (place && lost && !place.element.isConnected) {
      const target = rescue(place);
      if (target) focus(target);
    }
    remember();
  });
}

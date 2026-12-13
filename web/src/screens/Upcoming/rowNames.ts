import { useEffect, useRef, useState } from "react";

/** What naming a row needs to know of it: its task, its occurrence when it is one, whether it waits out its undo window. */
export type KeyedRow = { entry: { task_id: string; occurrence_id?: string }; pending?: unknown };

/** The names given on one date: by occurrence, by task (the row that is not waiting out its window), and all of them. */
type DateNames = {
  byOccurrence: ReadonlyMap<string, string>;
  byTask: ReadonlyMap<string, string>;
  all: ReadonlySet<string>;
};
export type RowNames = ReadonlyMap<string, DateNames>;

/**
 * Names the rows of each date, from the names they had when last drawn, so that a row is the same element (and keeps
 * the keyboard's focus) as long as it is the same thing on screen, and no two rows shown at once share a name:
 *
 * 1. an occurrence keeps the name it had: the open row that is completed, waits out its window and is undone is one row;
 *    and the next one of its task, beside it on the same date, keeps its own when that window ends;
 * 2. a row of a task that is not waiting out a window takes the name its task's row had on that date: a projection that
 *    becomes the open occurrence, or turns back into one, is the same row;
 * 3. any other row takes a new name, its task's if free, never one in use on the date or used there when last drawn.
 *
 * Pure: the same rows and names give the same answer, however often it is called.
 */
export function nameRows<R extends KeyedRow>(
  before: RowNames,
  lists: Readonly<Record<string, readonly R[]>>,
): { names: Record<string, string[]>; after: RowNames } {
  const names: Record<string, string[]> = {};
  const after = new Map<string, DateNames>();
  for (const [date, rows] of Object.entries(lists)) {
    const was = before.get(date);
    const used = new Set<string>();
    const out: (string | undefined)[] = rows.map(() => undefined);
    const take = (i: number, name: string | undefined) => {
      if (name === undefined || used.has(name) || out[i] !== undefined) return;
      out[i] = name;
      used.add(name);
    };
    rows.forEach(
      (row, i) => row.entry.occurrence_id !== undefined && take(i, was?.byOccurrence.get(row.entry.occurrence_id)),
    );
    rows.forEach((row, i) => !row.pending && take(i, was?.byTask.get(row.entry.task_id)));
    rows.forEach((row, i) => {
      for (let n = 0; out[i] === undefined; n++) {
        const name = n === 0 ? row.entry.task_id : `${row.entry.task_id}~${n}`;
        if (!was?.all.has(name)) take(i, name);
      }
    });
    const named = out as string[];
    names[date] = named;
    const byOccurrence = new Map<string, string>();
    const byTask = new Map<string, string>();
    rows.forEach((row, i) => {
      if (row.entry.occurrence_id !== undefined) byOccurrence.set(row.entry.occurrence_id, named[i]!);
      if (!row.pending && !byTask.has(row.entry.task_id)) byTask.set(row.entry.task_id, named[i]!);
    });
    after.set(date, { byOccurrence, byTask, all: used });
  }
  return { names, after };
}

/**
 * The names of the rows as drawn now (see `nameRows`), and a lookup of the name an occurrence was last drawn with, for
 * what runs on a press, between two drawings.
 */
export function useRowNames<R extends KeyedRow>(lists: Readonly<Record<string, readonly R[]>>) {
  const [state, setState] = useState(() => ({ lists, ...nameRows<R>(new Map(), lists) }));
  let current = state;
  if (state.lists !== lists) {
    // Worked out from the last drawing, while drawing (React's way to keep what a value was): never twice for the same lists.
    current = { lists, ...nameRows(state.after, lists) };
    setState(current);
  }
  const drawn = useRef<RowNames>(current.after);
  useEffect(() => {
    drawn.current = current.after;
  });
  return {
    names: current.names,
    occurrenceName: (date: string, occurrenceId: string) => drawn.current.get(date)?.byOccurrence.get(occurrenceId),
  };
}

import { nameRows, type KeyedRow, type RowNames } from "./rowNames";

const open = (task: string, occurrence: string): KeyedRow => ({ entry: { task_id: task, occurrence_id: occurrence } });
const projection = (task: string): KeyedRow => ({ entry: { task_id: task } });
const waiting = (task: string, occurrence: string): KeyedRow => ({ ...open(task, occurrence), pending: true });

/** Names each drawing in turn, from the one before, as the screen does. */
function draw(...drawings: Record<string, KeyedRow[]>[]): Record<string, string[]>[] {
  let before: RowNames = new Map();
  return drawings.map((lists) => {
    const { names, after } = nameRows(before, lists);
    before = after;
    return names;
  });
}

test("a projection that becomes the open occurrence, and turns back, keeps its name", () => {
  const [a, b, c] = draw({ d: [projection("T")] }, { d: [open("T", "y")] }, { d: [projection("T")] });
  expect(a!.d).toEqual(b!.d);
  expect(b!.d).toEqual(c!.d);
});

test("an open row keeps its name while it waits out its window and when it is undone", () => {
  const [a, b, c] = draw({ d: [open("T", "x")] }, { d: [waiting("T", "x")] }, { d: [open("T", "x")] });
  expect(new Set([a!.d[0], b!.d[0], c!.d[0]]).size).toBe(1);
});

test("two rows of one task on one date never share a name, and the next one keeps its own when the first window ends", () => {
  const [, beside, bothWaiting, after] = draw(
    { d: [open("T", "x")] },
    { d: [waiting("T", "x"), open("T", "y")] },
    { d: [waiting("T", "x"), waiting("T", "y")] },
    { d: [waiting("T", "y")] },
  );
  expect(new Set(beside!.d).size).toBe(2);
  expect(new Set(bothWaiting!.d).size).toBe(2);
  expect(bothWaiting!.d).toEqual(beside!.d);
  expect(after!.d).toEqual([beside!.d[1]]);
});

test("a row that is new on a date never takes a name another row had there in the last drawing", () => {
  const [first, second] = draw({ d: [open("T", "x")] }, { d: [open("T", "z")] });
  // an occurrence that replaced another (an edit elsewhere) takes its task's row: it is the same task on the same date
  expect(second!.d).toEqual(first!.d);
  const [, , third] = draw(
    { d: [open("T", "x")] },
    { d: [waiting("T", "x"), open("T", "y")] },
    { d: [open("T", "z")] },
  );
  expect(third!.d[0]).not.toBe("T");
});

test("the same rows and names give the same answer, however often asked", () => {
  const lists = { d: [waiting("T", "x"), open("T", "y"), projection("U")] };
  const before = nameRows(new Map(), { d: [open("T", "x"), projection("U")] }).after;
  expect(nameRows(before, lists).names).toEqual(nameRows(before, lists).names);
});

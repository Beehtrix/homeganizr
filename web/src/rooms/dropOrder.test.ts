import { dropOrder } from "./dropOrder";

test("dragging down lands after the target, dragging up lands before it", () => {
  expect(dropOrder(["a", "b", "c"], ["a", "b", "c"], "a", "b")).toEqual(["b", "a", "c"]);
  expect(dropOrder(["a", "b", "c"], ["a", "b", "c"], "c", "b")).toEqual(["a", "c", "b"]);
});

test("a live reorder between lift and drop does not reverse the gesture: the room still goes below what it was dropped on", () => {
  // The member saw Kitchen above Garage and dragged Kitchen down onto Garage; meanwhile somebody put Garage first.
  expect(dropOrder(["kitchen", "garage"], ["garage", "kitchen"], "kitchen", "garage")).toBeNull(); // already below it: nothing to send
  expect(dropOrder(["kitchen", "garage", "attic"], ["garage", "attic", "kitchen"], "kitchen", "garage")).toEqual([
    "garage",
    "kitchen",
    "attic",
  ]);
});

test("a room that is gone, or one that never was, sends nothing", () => {
  expect(dropOrder(["a", "b"], ["a"], "a", "b")).toBeNull();
  expect(dropOrder(["a", "b"], ["b"], "a", "b")).toBeNull();
  expect(dropOrder(["a", "b"], ["a", "b"], "a", "z")).toBeNull();
  expect(dropOrder(["a", "b"], ["a", "b"], "a", "a")).toBeNull();
});

test("a room added while dragging stays where the latest list has it", () => {
  expect(dropOrder(["a", "b"], ["a", "b", "new"], "a", "b")).toEqual(["b", "a", "new"]);
});

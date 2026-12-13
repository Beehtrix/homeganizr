import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Text members type (a task's title, a room's or a person's name) can be one long word: it must wrap or break inside
 * its box, never push the page sideways. The page has no layout under test, so the rules themselves are checked.
 */
const src = join(__dirname, "..");
const rulesOf = (file: string) =>
  [
    ...readFileSync(join(src, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .matchAll(/([^{}]+)\{([^}]*)\}/g),
  ].map(([, selector, body]) => ({
    selectors: selector!.split(",").map((one) => one.trim()),
    body: body!,
  }));
const declares = (file: string, selector: string, declaration: RegExp) =>
  rulesOf(file).some((rule) => rule.selectors.includes(selector) && declaration.test(rule.body));

test.each([
  ["components/TaskCard/TaskCard.module.css", ".title"],
  ["components/Chip/Chip.module.css", ".name"],
  ["components/SegmentedControl/SegmentedControl.module.css", ".key"],
  ["components/Type/Type.module.css", ".mega"],
  ["components/Type/Type.module.css", ".h1"],
])("%s %s breaks a long word inside its box", (file, selector) => {
  expect(declares(file, selector, /overflow-wrap:\s*anywhere/)).toBe(true);
});

test("a chip is never wider than its box, and its name may wrap", () => {
  expect(declares("components/Chip/Chip.module.css", ".chip", /max-width:\s*100%/)).toBe(true);
  expect(declares("components/Chip/Chip.module.css", ".chip", /(^|[^-])height:\s*26px/)).toBe(false); // a fixed height would clip a wrapped name
  expect(declares("components/Chip/Chip.module.css", ".name", /white-space:\s*normal/)).toBe(true);
});

test("a key of the segmented control may wrap, and neither it nor a select is ever wider than its box", () => {
  expect(declares("components/SegmentedControl/SegmentedControl.module.css", ".key", /white-space:\s*normal/)).toBe(
    true,
  );
  expect(declares("components/SegmentedControl/SegmentedControl.module.css", ".key", /white-space:\s*nowrap/)).toBe(
    false,
  );
  expect(declares("components/SegmentedControl/SegmentedControl.module.css", ".opt", /max-width:\s*100%/)).toBe(true);
  expect(declares("components/SegmentedControl/SegmentedControl.module.css", ".opt", /min-width:\s*0/)).toBe(true);
  expect(declares("components/Select/Select.module.css", ".select", /max-width:\s*100%/)).toBe(true);
  expect(declares("components/Select/Select.module.css", ".select", /text-overflow:\s*ellipsis/)).toBe(true);
});

test("the boxes around them can shrink below their content", () => {
  expect(declares("components/TaskCard/TaskCard.module.css", ".title", /max-width:\s*100%/)).toBe(true);
  expect(declares("shell/PageHead.module.css", ".titles", /min-width:\s*0/)).toBe(true);
  expect(declares("screens/Editor/EditorScreen.module.css", ".fact > *", /min-width:\s*0/)).toBe(true);
});

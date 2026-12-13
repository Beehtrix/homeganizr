import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The page has no layout under test, so the rule itself is checked: an empty note's live region is taken out of the
 * grid's flow (an item moved by a negative margin still makes a track and a gap), and nothing else gives it a size.
 */
test("an empty note's live region takes no grid track and no gap", () => {
  const css = readFileSync(join(__dirname, "EditorScreen.module.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]*\.noteSlot[^{}]*)\{([^}]*)\}/g)].map(([, selector, body]) => ({
    selector: selector!.trim(),
    body: body!,
  }));
  const empty = rules.filter((rule) => rule.selector.endsWith(".noteSlot:empty"));
  expect(empty).toHaveLength(1);
  expect(empty[0]!.selector).toBe(".noteSlot:empty");
  expect(empty[0]!.body).toMatch(/position:\s*absolute/);
  expect(rules.map((rule) => rule.body).join("")).not.toMatch(/margin/);
});

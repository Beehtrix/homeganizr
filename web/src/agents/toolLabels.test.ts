import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import en from "../locales/en.json";
import es from "../locales/es.json";
import fr from "../locales/fr.json";
import { i18n } from "../i18n";
import { catalogue } from "../test/agents";
import { toolLabelsFor } from "./toolLabels";

/**
 * The names of every tool of the catalogue, read from the generated catalogue (`backend/internal/toolcatalog/catalog_gen.go`,
 * which `mise run generate` writes from the contract: the tools that need a member). A tool added to the contract appears here by itself, and
 * these tests fail until it has a plain name in all three languages.
 */
const generated = readFileSync(resolve(__dirname, "../../../backend/internal/toolcatalog/catalog_gen.go"), "utf8");
const toolNames = [...generated.matchAll(/\{Name: "([a-z_]+)", Group:/g)].map((match) => match[1]!);

test("the generated tool list is found and is not trivially short", () => {
  expect(toolNames.length).toBeGreaterThanOrEqual(21);
  expect(toolNames).toContain("complete_occurrence");
});

test.each([
  ["en", en],
  ["fr", fr],
  ["es", es],
])("every tool of the catalogue has a plain name in %s", (_language, catalog) => {
  const labels = catalog.agents.tools as Record<string, string>;
  expect(toolNames.filter((name) => !labels[name]?.trim())).toEqual([]);
  expect(Object.keys(labels).filter((name) => !toolNames.includes(name))).toEqual([]); // no name left for a tool that went
});

test.each(["en", "fr", "es"])(
  "the app maps every tool of the catalogue to its label in %s, and never to the technical name",
  (language) => {
    const labels = toolLabelsFor(i18n.getFixedT(language));
    expect(toolNames.filter((name) => !labels[name] || labels[name] === name)).toEqual([]);
  },
);

test("the test fixture the screens use lists exactly the tools of the generated list", () => {
  expect(catalogue.map((tool) => tool.name).sort()).toEqual([...toolNames].sort());
});

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkCatalogues, pluralForms, translatedLanguages } from "../../scripts/i18n-check";

// These run the same checks as `npm run i18n:check`.

describe("the real catalogues", () => {
  const report = checkCatalogues();

  test("English and the code agree: no missing, unused, extra or dynamic key", () => {
    expect(report.structure).toEqual([]);
  });

  // This is the translator's to-do list: it fails until fr.json and es.json have every text of en.json.
  test.each(translatedLanguages)("%s.json has every text of en.json, with the plural forms it needs", (language) => {
    const missing = report.missing[language];
    const first = missing.slice(0, 10).map((m) => `  ${m.key} = ${JSON.stringify(m.english)}`);
    expect(
      missing,
      `${missing.length} missing in ${language}.json (first ten below; "npm run i18n:check" lists them all):\n${first.join("\n")}`,
    ).toEqual([]);
  });
});

describe("plural forms come from the language's own rules", () => {
  test("English has one and other; French and Spanish also have many", () => {
    expect(pluralForms("en")).toEqual(["one", "other"]);
    expect(pluralForms("fr")).toEqual(["one", "many", "other"]);
    expect(pluralForms("es")).toEqual(["one", "many", "other"]);
  });
});

describe("the check finds each kind of problem", () => {
  function project(files: { en: object; fr: object; es: object; code: string }) {
    const dir = mkdtempSync(join(tmpdir(), "i18n-check-"));
    mkdirSync(join(dir, "locales"));
    for (const language of ["en", "fr", "es"] as const)
      writeFileSync(join(dir, "locales", `${language}.json`), JSON.stringify(files[language]));
    writeFileSync(join(dir, "Screen.tsx"), files.code);
    return dir;
  }
  const code = `
    import { Trans, useTranslation } from "react-i18next";
    export function Screen() {
      const { t } = useTranslation();
      return <p title={t("a.title")}>{t("a.items", { count: 2 })}<Trans i18nKey="a.rich" /></p>;
    }`;
  const en = {
    a: { title: "Title", items_one: "{{count}} item", items_other: "{{count}} items", rich: "<b>Bold</b> {{name}}" },
  };
  const complete = {
    a: {
      title: "Titre",
      items_one: "{{count}} élément",
      items_many: "{{count}} d'éléments",
      items_other: "{{count}} éléments",
      rich: "<b>Gras</b> {{name}}",
    },
  };

  test("a complete project is clean", () => {
    const report = checkCatalogues(project({ en, fr: complete, es: complete, code }));
    expect(report.structure).toEqual([]);
    expect(report.missing).toEqual({ fr: [], es: [] });
  });

  test("a key missing, and the plural forms a language needs", () => {
    const report = checkCatalogues(
      project({ en, fr: { a: { title: "Titre", items_one: "x", items_other: "x" } }, es: {}, code }),
    );
    expect(report.missing.fr.map((m) => m.key)).toEqual(["a.items_many", "a.rich"]);
    expect(report.missing.es).toHaveLength(5);
    expect(report.missing.es[0]).toEqual({ key: "a.title", english: "Title" });
  });

  test("an extra key, an unused key, a key missing from English, a form the language does not use", () => {
    const extra = { a: { ...complete.a, items_two: "x" }, b: "x" };
    const report = checkCatalogues(
      project({
        en: { ...en, unused: "Unused" },
        fr: extra,
        es: complete,
        code: code.replace('"a.title"', '"a.nope"'),
      }),
    );
    const text = report.structure.join("\n");
    expect(text).toContain('fr: "b" is not in en.json');
    expect(text).toContain('"a.items_two" is not a plural form fr uses');
    expect(text).toContain('en: "unused" is not used by any code');
    expect(text).toContain('en: "a.title" is not used by any code');
    expect(text).toContain('key "a.nope" is used but is not in en.json');
  });

  test("a dynamic key", () => {
    const report = checkCatalogues(
      project({ en, fr: complete, es: complete, code: code.replace('t("a.title")', "t(`a.${name}`)") }),
    );
    expect(report.structure.join("\n")).toContain("dynamic key");
  });

  test("a dynamic key built in a template literal, by lookup or by concatenation", () => {
    for (const call of ["t(`a.${name}`)", 't("a." + name)', "i18n.t(`a.${name}.x`)", "t(name)"]) {
      const report = checkCatalogues(
        project({ en, fr: complete, es: complete, code: code.replace('t("a.title")', call) }),
      );
      expect(report.structure.join("\n"), call).toContain("dynamic key in " + call);
    }
  });

  test("a translation that loses a variable or a tag", () => {
    const wrong = { a: { ...complete.a, rich: "Gras" } };
    const report = checkCatalogues(project({ en, fr: wrong, es: complete, code }));
    const text = report.structure.join("\n");
    expect(text).toContain('fr: "a.rich" has variables {}, English has {name}');
    expect(text).toContain('fr: "a.rich" has tags <>, English has <b>');
  });

  test("options that do not cover the text's variables, and count without plural forms", () => {
    const en2 = {
      a: { hello: "Hello {{name}}", plain: "Plain", items_one: "{{count}} item", items_other: "{{count}} items" },
    };
    const calls = `
      import { useTranslation } from "react-i18next";
      export function Screen() {
        const { t } = useTranslation();
        return <p>{t("a.hello", { who })}{t("a.plain", { count: 2 })}{t("a.items")}{t("a.items", { ...rest })}</p>;
      }`;
    const fr2 = {
      a: {
        hello: "Bonjour {{name}}",
        plain: "Simple",
        items_one: "{{count}} élément",
        items_many: "{{count}} d'éléments",
        items_other: "{{count}} éléments",
      },
    };
    const text = checkCatalogues(project({ en: en2, fr: fr2, es: fr2, code: calls })).structure.join("\n");
    expect(text).toContain('t("a.hello") does not pass {{name}}');
    expect(text).toContain('t("a.plain") passes count but the key has no plural forms');
    expect(text).toContain('t("a.items") has plural forms but the call does not pass count');
    expect(text.match(/a\.items/g)).toHaveLength(1); // the spread call cannot be known, so it is not judged
  });

  test("a translation identical to the English is a warning, not a failure", () => {
    const copied = { a: { ...complete.a, title: "Title", rich: "<b>Gras</b> {{name}}" } };
    const report = checkCatalogues(project({ en, fr: copied, es: complete, code }));
    expect(report.structure).toEqual([]);
    expect(report.missing.fr).toEqual([]);
    expect(report.identical.fr).toEqual([{ key: "a.title", english: "Title" }]);
    expect(report.identical.es).toEqual([]);
  });
});

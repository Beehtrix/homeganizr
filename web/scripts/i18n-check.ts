// Checks the translation catalogues against each other and against the code.
//
//   npm run i18n:check            lists every problem, per language, in a form a translator can act on
//   npm run i18n:check -- --json  prints, per language, the missing keys with their English text as a JSON skeleton
//
// The same checks run as tests (src/i18n/catalogues.test.ts), so `npm test` and CI fail on them.
//
// What it checks:
//   - every key in en.json exists in fr.json and es.json, including the plural forms that language needs
//     (from Intl.PluralRules: English has one and other; French and Spanish also have many);
//   - fr.json and es.json have no key en.json lacks, and no plural form their language does not use;
//   - every key used in code (t("..."), i18n.t("..."), i18nKey="...") exists in en.json;
//   - every key in en.json is used by some code;
//   - a translation keeps the same {{variables}} and <tags> as the English;
//   - the options a t("...", { ... }) call passes cover the {{variables}} of the text, and pass count exactly when the
//     key has plural forms (a call that passes something other than an object literal is not checked);
//   - keys are literal strings, so this check can be static. A dynamic key is an error: write one literal
//     t("...") per key, in a list if need be.
//
// It also lists, as a warning that never fails the check, translations identical to the English: often a slip
// (copied and not translated), sometimes right (a name, "OK").
//
// Written as plain TypeScript Node can run directly (no enums, no parameter properties).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export const translatedLanguages = ["fr", "es"] as const;
export type TranslatedLanguage = (typeof translatedLanguages)[number];

type Catalogue = Record<string, unknown>;

/** One text: its full dotted key, or for plural keys the base key and the forms present. */
type Entry = { key: string; text: string };

export type Missing = { key: string; english: string };

export type Report = {
  /** Problems that are always wrong, whatever the state of the translations. */
  structure: string[];
  /** Per language: what is not translated yet. */
  missing: Record<TranslatedLanguage, Missing[]>;
  /** Per language: texts identical to the English. A warning only: some words are the same in every language. */
  identical: Record<TranslatedLanguage, Missing[]>;
};

export const pluralSuffix = /_(zero|one|two|few|many|other)$/;

function flatten(node: unknown, prefix: string, out: Entry[]) {
  if (typeof node === "string") {
    out.push({ key: prefix, text: node });
  } else if (node && typeof node === "object") {
    for (const [name, value] of Object.entries(node)) flatten(value, prefix ? `${prefix}.${name}` : name, out);
  }
}

export function entriesOf(catalogue: Catalogue): Entry[] {
  const out: Entry[] = [];
  flatten(catalogue, "", out);
  return out;
}

/** The plural categories a language uses, from the browser's own rules. */
export function pluralForms(language: string): string[] {
  return new Intl.PluralRules(language).resolvedOptions().pluralCategories;
}

type Unit = { base: string; forms: Map<string, string> | null; text: string };

/** Groups plural forms under their base key. A unit is one thing to translate. */
function unitsOf(catalogue: Catalogue): Map<string, Unit> {
  const units = new Map<string, Unit>();
  for (const { key, text } of entriesOf(catalogue)) {
    const match = pluralSuffix.exec(key);
    if (match) {
      const base = key.slice(0, match.index);
      const unit = units.get(base) ?? { base, forms: new Map(), text: "" };
      unit.forms ??= new Map();
      unit.forms.set(match[1], text);
      units.set(base, unit);
    } else {
      units.set(key, { base: key, forms: null, text });
    }
  }
  return units;
}

function placeholders(text: string) {
  const variables = new Set([...text.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map((m) => m[1]));
  variables.delete("count"); // a singular form may say "one" instead of the number
  const tags = new Set([...text.matchAll(/<\/?(\w+)\s*\/?>/g)].map((m) => m[1]));
  return { variables: [...variables].sort().join(", "), tags: [...tags].sort().join(", ") };
}

// ---- Keys used in code --------------------------------------------------------------------------------------

/** `options` are the names a call passes as its second argument, or null when they cannot be known statically. */
export type KeyUse = { key: string; kind: "plain" | "trans"; file: string; line: number; options: string[] | null };
export type DynamicUse = { file: string; line: number; text: string };

function sourceFiles(dir: string, root: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    const rel = relative(root, full);
    if (statSync(full).isDirectory()) return rel === "api/gen" || rel === "locales" ? [] : sourceFiles(full, root);
    if (!/\.(ts|tsx)$/.test(name) || /\.(test|d)\.(ts|tsx)$/.test(name)) return [];
    return [full];
  });
}

function stringValue(node: ts.Node | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function optionNames(node: ts.Expression | undefined): string[] | null {
  if (!node) return [];
  if (!ts.isObjectLiteralExpression(node)) return null;
  const names: string[] = [];
  for (const property of node.properties) {
    if (ts.isShorthandPropertyAssignment(property) || ts.isPropertyAssignment(property)) {
      const name = property.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name)) names.push(name.text);
      else return null;
    } else return null; // a spread or a method: unknown
  }
  return names;
}

export function keysUsedInCode(srcDir: string): { uses: KeyUse[]; dynamic: DynamicUse[] } {
  const uses: KeyUse[] = [];
  const dynamic: DynamicUse[] = [];
  for (const file of sourceFiles(srcDir, srcDir)) {
    const text = readFileSync(file, "utf8");
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const where = (node: ts.Node) => ({
      file: relative(srcDir, file),
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    });
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isT =
          (ts.isIdentifier(callee) && callee.text === "t") ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === "t");
        if (isT && node.arguments.length > 0) {
          const key = stringValue(node.arguments[0]);
          if (key !== null) uses.push({ key, kind: "plain", ...where(node), options: optionNames(node.arguments[1]) });
          else dynamic.push({ ...where(node), text: node.getText(source) });
        }
      }
      if (ts.isJsxAttribute(node) && node.name.getText(source) === "i18nKey") {
        const init = node.initializer;
        const key =
          init && ts.isStringLiteral(init)
            ? init.text
            : init && ts.isJsxExpression(init)
              ? stringValue(init.expression)
              : null;
        if (key !== null) {
          const tag = node.parent.parent.tagName;
          const kind = ts.isIdentifier(tag) && tag.text === "Trans" ? "trans" : "plain";
          uses.push({ key, kind, ...where(node), options: null });
        } else dynamic.push({ ...where(node), text: node.getText(source) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { uses, dynamic };
}

// ---- The check ----------------------------------------------------------------------------------------------

function readCatalogue(localesDir: string, language: string): Catalogue {
  return JSON.parse(readFileSync(join(localesDir, `${language}.json`), "utf8")) as Catalogue;
}

export function checkCatalogues(srcDir = join(import.meta.dirname, "../src")): Report {
  const localesDir = join(srcDir, "locales");
  const english = unitsOf(readCatalogue(localesDir, "en"));
  const structure: string[] = [];
  const missing = { fr: [], es: [] } as Record<TranslatedLanguage, Missing[]>;
  const identical = { fr: [], es: [] } as Record<TranslatedLanguage, Missing[]>;

  // English must carry the plural forms English uses.
  const englishForms = pluralForms("en");
  for (const unit of english.values()) {
    if (!unit.forms) continue;
    for (const form of englishForms) {
      if (!unit.forms.has(form))
        structure.push(
          `en: "${unit.base}" has plural forms but no "${form}" form (English needs: ${englishForms.join(", ")})`,
        );
    }
    for (const form of unit.forms.keys()) {
      if (!englishForms.includes(form))
        structure.push(`en: "${unit.base}_${form}" is not a plural form English uses (${englishForms.join(", ")})`);
    }
  }

  for (const language of translatedLanguages) {
    const units = unitsOf(readCatalogue(localesDir, language));
    const forms = pluralForms(language);
    for (const [base, en] of english) {
      const unit = units.get(base);
      for (const [form, text] of unit?.forms ?? (unit ? [["", unit.text] as const] : [])) {
        const englishText = form ? en.forms?.get(form) : en.text;
        const letters = text.replace(/\{\{[^}]*\}\}|<\/?\w+\s*\/?>/g, "");
        if (englishText === text && /\p{L}/u.test(letters))
          identical[language].push({ key: form ? `${base}_${form}` : base, english: text });
      }
      if (!en.forms) {
        if (!unit || unit.forms || unit.text.trim() === "") {
          if (unit?.forms) structure.push(`${language}: "${base}" must be a single text, not plural forms`);
          else missing[language].push({ key: base, english: en.text });
        } else {
          const a = placeholders(en.text);
          const b = placeholders(unit.text);
          if (a.variables !== b.variables)
            structure.push(`${language}: "${base}" has variables {${b.variables}}, English has {${a.variables}}`);
          if (a.tags !== b.tags) structure.push(`${language}: "${base}" has tags <${b.tags}>, English has <${a.tags}>`);
        }
        continue;
      }
      if (unit && !unit.forms) {
        structure.push(`${language}: "${base}" must have plural forms (${forms.join(", ")}), not a single text`);
        continue;
      }
      // The English text to show for a missing form: the form of the same name, else "other".
      for (const form of forms) {
        const text = unit?.forms?.get(form);
        if (text === undefined || text.trim() === "") {
          missing[language].push({
            key: `${base}_${form}`,
            english: en.forms.get(form) ?? en.forms.get("other") ?? "",
          });
        }
      }
      for (const form of unit?.forms?.keys() ?? []) {
        if (!forms.includes(form))
          structure.push(`${language}: "${base}_${form}" is not a plural form ${language} uses (${forms.join(", ")})`);
      }
    }
    for (const [base, unit] of units) {
      if (!english.has(base))
        structure.push(`${language}: "${base}" is not in en.json (remove it, or add it to English first)`);
      else if (unit.forms && !english.get(base)!.forms)
        structure.push(`${language}: "${base}" has plural forms but English has a single text`);
    }
  }

  // Code and English.
  const { uses, dynamic } = keysUsedInCode(srcDir);
  for (const d of dynamic)
    structure.push(`${d.file}:${d.line}: dynamic key in ${d.text} (write one literal t("...") per key)`);
  const used = new Set<string>();
  for (const use of uses) {
    used.add(use.key);
    const unit = english.get(use.key);
    if (!unit) {
      structure.push(`${use.file}:${use.line}: key "${use.key}" is used but is not in en.json`);
      continue;
    }
    if (!use.options) continue;
    const where = `${use.file}:${use.line}: t("${use.key}")`;
    const texts = unit.forms ? [...unit.forms.values()] : [unit.text];
    const needed = new Set(texts.flatMap((text) => [...text.matchAll(/\{\{\s*([\w.]+)[^}]*\}\}/g)].map((m) => m[1])));
    for (const name of [...needed].sort()) {
      if (name !== "count" && !use.options.includes(name))
        structure.push(
          `${where} does not pass {{${name}}}, which the text uses (passes: ${use.options.join(", ") || "nothing"})`,
        );
    }
    if (unit.forms && !use.options.includes("count"))
      structure.push(`${where} has plural forms but the call does not pass count`);
    if (!unit.forms && use.options.includes("count") && !needed.has("count"))
      structure.push(`${where} passes count but the key has no plural forms`);
  }
  for (const base of english.keys()) {
    if (!used.has(base)) structure.push(`en: "${base}" is not used by any code (remove it, or use it)`);
  }
  return { structure, missing, identical };
}

// ---- Command line -------------------------------------------------------------------------------------------

function skeleton(items: Missing[]) {
  const root: Record<string, unknown> = {};
  for (const { key, english } of items) {
    const path = key.split(".");
    let node = root;
    for (const part of path.slice(0, -1)) node = (node[part] ??= {}) as Record<string, unknown>;
    node[path[path.length - 1]] = english;
  }
  return root;
}

export function formatReport(report: Report): string {
  const lines: string[] = [];
  if (report.structure.length > 0) {
    lines.push(
      `Problems in the catalogues or the code (${report.structure.length}):`,
      ...report.structure.map((p) => `  ${p}`),
      "",
    );
  }
  for (const language of translatedLanguages) {
    const items = report.missing[language];
    lines.push(
      items.length === 0
        ? `${language}.json: complete`
        : `${language}.json: ${items.length} missing (key = English text)`,
    );
    for (const { key, english } of items) lines.push(`  ${key} = ${JSON.stringify(english)}`);
    lines.push("");
  }
  for (const language of translatedLanguages) {
    const items = report.identical[language];
    if (items.length === 0) continue;
    lines.push(`${language}.json: ${items.length} the same as the English (a warning: check each, some are right)`);
    for (const { key, english } of items) lines.push(`  ${key} = ${JSON.stringify(english)}`);
    lines.push("");
  }
  return lines.join("\n");
}

if (process.argv[1] === import.meta.filename) {
  const report = checkCatalogues();
  if (process.argv.includes("--json")) {
    console.log(
      JSON.stringify(Object.fromEntries(translatedLanguages.map((l) => [l, skeleton(report.missing[l])])), null, 2),
    );
  } else {
    console.log(formatReport(report));
  }
  const failed = report.structure.length > 0 || translatedLanguages.some((l) => report.missing[l].length > 0);
  process.exit(failed ? 1 : 0);
}

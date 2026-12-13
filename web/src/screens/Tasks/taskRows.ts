import type { Language } from "../../i18n";

/** Lower case, with the accents taken off: what a title and a search are compared as. */
export const fold = (text: string, language: Language) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase(language);

/** Whether a title contains what was typed, ignoring case and accents. Nothing typed matches everything. */
export const titleMatches = (title: string, search: string, language: Language) => {
  const wanted = fold(search.trim(), language);
  return wanted === "" || fold(title, language).includes(wanted);
};

/** The tasks by title in the language's own order, ignoring case and accents. The sort is stable, so equal titles keep the server's order. */
export function byTitle<T extends { title: string }>(tasks: readonly T[], language: Language): T[] {
  const collator = new Intl.Collator(language, { sensitivity: "base" });
  return [...tasks].sort((a, b) => collator.compare(a.title, b.title));
}

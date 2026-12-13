import i18next from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import type { QueryClient } from "@tanstack/react-query";
import en from "../locales/en.json";
import fr from "../locales/fr.json";
import es from "../locales/es.json";
import { refetchFollowingQueries } from "../lib/queryKeys";
import {
  detectLanguage,
  isLanguage,
  languages,
  sourceLanguage,
  storageKey,
  writeStoredLanguage,
  type Language,
} from "./languages";

export { isLanguage, languages, languageNames, type Language } from "./languages";

function applyDocumentLanguage(language: string) {
  document.documentElement.lang = language;
}

/**
 * Starts i18next with the three bundled catalogues. English is the fallback: a key a catalogue does not have
 * yet shows its English text. Safe to call again (tests do): it only initialises once.
 */
export function initI18n(language: Language = detectLanguage()) {
  if (i18next.isInitialized) return i18next;
  void i18next.use(initReactI18next).init({
    resources: { en: { translation: en }, fr: { translation: fr }, es: { translation: es } },
    lng: language,
    fallbackLng: sourceLanguage,
    supportedLngs: [...languages],
    nonExplicitSupportedLngs: false,
    interpolation: { escapeValue: false }, // React escapes
    react: { transKeepBasicHtmlNodesFor: [] }, // <Trans> renders only the elements the code gives it, never markup from a value
    returnNull: false,
    initAsync: false, // the catalogues are bundled, so the first render already has its text
  });
  applyDocumentLanguage(i18next.language);
  i18next.on("languageChanged", applyDocumentLanguage);
  window.addEventListener("storage", followOtherTabs);
  return i18next;
}

/** Changes the language at once, without a reload, and remembers it on this device. */
export async function setLanguage(language: Language) {
  writeStoredLanguage(language);
  await i18next.changeLanguage(language);
}

/**
 * Another tab chose a language: this tab follows, through the same languageChanged path as the control (page language,
 * title, queries). It does not write storage again (the other tab already did). An unsupported value, a removed key
 * or the language already shown changes nothing.
 */
function followOtherTabs(event: StorageEvent) {
  if (event.key !== storageKey || !isLanguage(event.newValue) || event.newValue === i18next.language) return;
  void i18next.changeLanguage(event.newValue);
}

/**
 * Entries marked "follows" are refetched when the browser language changes. The session also refetches them when
 * the server's member preferences change, since an authenticated request uses the member's saved language.
 */
export function refetchOnLanguageChange(queryClient: QueryClient) {
  const refetch = () => void refetchFollowingQueries(queryClient);
  i18next.on("languageChanged", refetch);
  return () => i18next.off("languageChanged", refetch);
}

/** The current language, as one of the offered ones. */
export function currentLanguage(): Language {
  const language = i18next.language;
  return isLanguage(language) ? language : sourceLanguage;
}

/** For components: the current language, which re-renders them when it changes. */
export function useLanguage(): Language {
  const { i18n } = useTranslation();
  return isLanguage(i18n.language) ? i18n.language : sourceLanguage;
}

export { i18next as i18n };

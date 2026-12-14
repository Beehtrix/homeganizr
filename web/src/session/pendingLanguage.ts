import { isLanguage, type Language } from "../i18n";

/**
 * A language the member chose that the server has not confirmed yet, kept on this device so that leaving the page
 * before the save arrives does not lose it. It belongs to one member: another account never inherits it.
 */
const pendingKey = "homeganizr.pending-language";

/**
 * `after` is the version of the member's record that the session held when the choice was made (absent when none was
 * held): a snapshot is proof that the server stored the choice only if its version is higher.
 */
export type PendingLanguage = { member: string; language: Language; after?: number };

export function readPendingLanguage(): PendingLanguage | null {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(pendingKey) ?? "null");
    if (typeof value === "object" && value !== null && "member" in value && "language" in value) {
      if (typeof value.member === "string" && isLanguage(value.language)) {
        const after = "after" in value && typeof value.after === "number" ? { after: value.after } : {};
        return { member: value.member, language: value.language, ...after };
      }
    }
  } catch {
    // blocked storage or a value that is not ours: nothing is pending
  }
  return null;
}

export function writePendingLanguage(pending: PendingLanguage) {
  try {
    window.localStorage.setItem(pendingKey, JSON.stringify(pending));
  } catch {
    // storage unavailable: the save still goes out, it just is not remembered
  }
}

export function clearPendingLanguage() {
  try {
    window.localStorage.removeItem(pendingKey);
  } catch {
    // nothing to clear
  }
}

import { useEffect, useRef, useState } from "react";
import { ServerMessage } from "../../api/serverMessage";
import { useLanguage } from "../../i18n";
import { useSessionEpoch } from "../../session/queries";
import { useAnnouncer } from "../House/useAnnouncer";

/**
 * What a screen of rows says about what happened to them, and to whom: a plain note, and a polite announcement for the
 * reader. Both belong to the session (nothing said in one is shown or heard in the next), and an announcement goes with
 * the row it was about, and only with it.
 */
export function useRowFeedback<N>() {
  const epoch = useSessionEpoch();
  const { say, add, clear, region } = useAnnouncer(epoch);
  const [noted, setNoted] = useState<{ epoch: number; note: N | null }>({ epoch, note: null });
  const note = noted.epoch === epoch ? noted.note : null;
  const epochNow = useRef(epoch);
  useEffect(() => {
    epochNow.current = epoch;
  });
  const setNote = (next: N | null) => setNoted({ epoch: epochNow.current, note: next });
  // What the reader was last told, and about which row.
  const announced = useRef<string | null>(null);
  useEffect(() => {
    announced.current = null;
  }, [epoch]);
  const announce = (id: string, text: string) => {
    announced.current = id;
    say(text);
  };
  return { region, note, setNote, announce, add, clear, announcedRef: announced };
}

/**
 * The server's own words for a read it refused (they are in our language), or null. After a change of language they are
 * not shown (ours stand in), and the read is made again to get them in the new one.
 */
export function useReadFailure(read: {
  isError: boolean;
  error: unknown;
  errorUpdatedAt: number;
  refetch: () => unknown;
}): string | null {
  const language = useLanguage();
  const [languageChangedAt, setLanguageChangedAt] = useState(0);
  const lastLanguage = useRef(language);
  const failed = read.isError;
  const refetch = read.refetch;
  useEffect(() => {
    if (lastLanguage.current === language) return;
    lastLanguage.current = language;
    setLanguageChangedAt(Date.now());
    if (failed) void refetch();
  }, [language, failed, refetch]);
  return read.isError && read.error instanceof ServerMessage && read.errorUpdatedAt >= languageChangedAt
    ? read.error.message
    : null;
}

import { useEffect } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { onSessionEnded } from "../api/client";
import { currentLanguage, setLanguage, type Language } from "../i18n";
import { clearPendingLanguage, readPendingLanguage } from "./pendingLanguage";
import {
  handleNotSignedIn,
  sessionEpoch,
  sessionMutationKeys,
  useMe,
  useSaveLanguage,
  watchSiblingTabs,
} from "./queries";

/** What the session does on top of its queries (see ./queries.ts): the app-wide effects that follow who is signed in. */

/**
 * Listens for the server saying the session ended, on any request, and returns the person to sign-in. The answer to a
 * request sent in an older session ends nothing: that session is over already, and the one now open is not its.
 * Returns a function that stops listening.
 */
export function watchSessionEnd(queryClient: QueryClient): () => void {
  return onSessionEnded({
    session: () => sessionEpoch(queryClient),
    ended: (sentIn) => {
      if (sentIn === sessionEpoch(queryClient)) handleNotSignedIn(queryClient);
    },
  });
}

/** watchSessionEnd, for the app. Mount once. */
export function useSessionWatcher() {
  const queryClient = useQueryClient();
  useEffect(() => {
    const stopSession = watchSessionEnd(queryClient);
    const stopSiblings = watchSiblingTabs(queryClient);
    return () => {
      stopSession();
      stopSiblings();
    };
  }, [queryClient]);
}

/**
 * The signed-in member's saved language is the app's language, unless a choice of theirs is still pending on this
 * device (they left before the save arrived): that one wins, and is saved again. The cached member already carries it
 * (see the ordering rule at `reconcileMe` in ./queries.ts), and a pending choice the account already has is cleared
 * when the snapshot that says so arrives. Mount once.
 */
export function useSessionLanguage() {
  const queryClient = useQueryClient();
  const { mutate: save } = useSaveLanguage();
  const member = useMe().data?.member;
  const memberId = member?.id;
  const language = member?.language;
  useEffect(() => {
    if (!memberId || !language) return;
    const pending = readPendingLanguage();
    const saving = queryClient.isMutating({ mutationKey: sessionMutationKeys.saveLanguage }) > 0;
    if (pending && pending.member !== memberId) clearPendingLanguage();
    else if (pending && !saving) save(pending.language); // never sent (left before the answer) or sent without an answer
    if (language !== currentLanguage()) void setLanguage(language);
  }, [memberId, language, queryClient, save]);
}

/**
 * Chooses a language. It applies at once and becomes this device's preference; when a member is signed in it is also
 * saved on their account, as described at useSaveLanguage.
 */
export function useChooseLanguage() {
  const member = useMe().data;
  const { mutate: save } = useSaveLanguage();
  return (language: Language) => {
    void setLanguage(language);
    if (member) save(language);
  };
}

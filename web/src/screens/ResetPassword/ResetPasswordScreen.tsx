import { useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { Button, ButtonLink } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { AuthHeading, AuthLayout, authStyles } from "../Auth/AuthLayout";
import { NoteRegion, useNote } from "../Auth/Note";
import { forgetLink, linkFailure, newPasswordProblem, useLinkEntry, useOpenAccount, type LinkMap } from "../Auth/emailLink";
import { maxPasswordLength } from "../Auth/password";
import { RedirectIfMember, SessionStatus } from "../../session/RequireMember";
import { useCookieRequest, useMe, useResetPassword } from "../../session/queries";

export type ResetLinks = LinkMap;
type Phase = "idle" | "working" | "entered";

/**
 * The page the password-reset email opens (`/reset-password#token=...`). Same mechanics as the invite page: the token is
 * read from the fragment, taken off the visible address at once and kept in memory only, in an entry of its own that
 * the browser history points to; it is sent only in the body of the request the person starts by pressing the key.
 */
export function ResetPasswordScreen({ links, setLinks }: { links: ResetLinks; setLinks: Dispatch<SetStateAction<ResetLinks>> }) {
  const { cleaning, entry } = useLinkEntry("resetEntry", setLinks);

  // A session is sent on to Now only when this screen's own action confirmed it ("entered"). One found any other way,
  // however late and even while an action is "working", is told (the signed-in screen or the conflict note), not skipped.
  const [phase, setPhase] = useState<Phase>("idle");
  const me = useMe();

  // Clean the address before mounting anything that may redirect an already signed-in member.
  if (cleaning) return null;
  const token = entry === undefined ? undefined : links.get(entry);
  if (me.data === undefined) return <SessionStatus />;
  if (me.data && phase === "idle" && token) return <ResetSignedIn />;
  const form =
    entry !== undefined && token ? (
      <ResetForm
        key={entry}
        token={token}
        setPhase={setPhase}
        forgetLink={() => forgetLink(setLinks, entry)}
      />
    ) : (
      <ResetUnusable signedIn={Boolean(me.data)} />
    );
  // Only "entered" lets the gate send the person to Now. A link that cannot be used stays on screen for a signed-in
  // browser too, with the way to its account.
  return phase === "entered" ? <RedirectIfMember>{form}</RedirectIfMember> : form;
}

/** The link opened in a browser that is already signed in: nothing is changed, and the link stays usable. */
function ResetSignedIn() {
  const { t } = useTranslation();
  return (
    <AuthLayout variant="compact" headingId="reset-title">
      <AuthHeading id="reset-title" title={t("screens.reset.title")} />
      <p className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>{t("screens.reset.alreadySignedIn")}</p>
      <div className={authStyles.start}>
        <ButtonLink to="/now" variant="primary" size="lg" block>
          {t("screens.reset.openAccount")}
        </ButtonLink>
      </div>
    </AuthLayout>
  );
}

/** The one screen for every link that cannot be used, whatever the reason (or no link at all). */
function ResetUnusable({ signedIn }: { signedIn: boolean }) {
  const { t } = useTranslation();
  return (
    <AuthLayout variant="compact" headingId="reset-unusable">
      <AuthHeading id="reset-unusable" title={t("screens.reset.unusableTitle")} />
      <p className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>{t("screens.reset.unusableIntro")}</p>
      <div className={authStyles.start}>
        <ButtonLink to="/forgot-password" variant="primary" size="lg" block>
          {t("screens.reset.newLink")}
        </ButtonLink>
      </div>
      {signedIn ? (
        <div className={[authStyles.start, authStyles.afterKey].join(" ")}>
          <ButtonLink to="/now" variant="secondary" size="lg" block>
            {t("screens.reset.openAccount")}
          </ButtonLink>
        </div>
      ) : null}
    </AuthLayout>
  );
}

type Note = { field?: "password" } & (
  | { kind: "passwordShort" | "passwordLong" | "unavailable" | "conflict" }
  | { kind: "server"; message: string }
);

function ResetForm({ token, setPhase, forgetLink: forget }: { token: string; setPhase: (phase: Phase) => void; forgetLink: () => void }) {
  const { t } = useTranslation();
  const passwordField = useRef<HTMLInputElement>(null);
  const [showPassword, setShowPassword] = useState(false);
  const { note, noteKey, noteId, show, clear, about } = useNote<Note>();
  const reset = useResetPassword();
  const me = useMe();
  const once = useCookieRequest();
  const openAccount = useOpenAccount(setPhase, clear);
  const passwordId = "reset-password";
  const passwordMark = about("password");
  const conflict = note?.kind === "conflict";

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = passwordField.current;
    if (!field?.value) return;
    const password = field.value;
    const problem = newPasswordProblem(password);
    if (problem) {
      show({ kind: problem, field: "password" });
      field.focus();
      return;
    }
    void once(async () => {
      clear();
      setShowPassword(false);
      setPhase("working");
      try {
        // null: the server cannot use the link. Either way the link is not needed any more: the person is in, or told.
        const done = await reset.submit({ token, password });
        setPhase(done === null ? "idle" : "entered");
        if (done !== undefined) forget();
      } catch (error) {
        setPhase("idle");
        field.value = "";
        const failure = linkFailure(error, "password_too_short");
        show(failure.note, { inLanguage: failure.inLanguage });
        if (failure.focusPassword) field.focus();
      }
    });
  }

  return (
    <AuthLayout variant="compact" headingId="reset-title">
      <AuthHeading id="reset-title" title={t("screens.reset.title")} />
      <form className={authStyles.form} method="post" onSubmit={submit}>
        <NoteRegion noteKey={noteKey} noteId={noteId}>
          {note ? (
            <>
              {note.kind === "passwordShort" ? t("screens.create.passwordShort") : null}
              {note.kind === "passwordLong" ? t("screens.create.passwordLong", { max: maxPasswordLength }) : null}
              {note.kind === "unavailable" ? t("screens.reset.unavailable") : null}
              {note.kind === "server" ? note.message : null}
              {conflict ? t("screens.reset.alreadySignedIn") : null}
              {conflict && me.isError ? <> {t("session.unavailable")}</> : null}
            </>
          ) : null}
        </NoteRegion>
        <TextInput
          ref={passwordField}
          id={passwordId}
          label={t("screens.reset.password")}
          name="password"
          type={showPassword ? "text" : "password"}
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          readOnly={reset.isPending}
          required
          hint={t("screens.create.passwordHint")}
          hintBefore
          {...passwordMark}
          action={
            <Button
              size="sm"
              aria-label={showPassword ? t("screens.signIn.hidePassword") : t("screens.signIn.showPassword")}
              aria-controls={passwordId}
              onClick={() => setShowPassword((shown) => !shown)}
            >
              {showPassword ? t("screens.signIn.hide") : t("screens.signIn.show")}
            </Button>
          }
        />
        <div className={authStyles.start}>
          <Button type="submit" variant="primary" size="lg" block aria-disabled={reset.isPending || undefined}>
            {t("screens.reset.submit")}
          </Button>
        </div>
        {conflict ? (
          <Button variant="quiet" onClick={openAccount} aria-disabled={me.isFetching || undefined}>
            {t("screens.reset.openAccount")}
          </Button>
        ) : null}
      </form>
    </AuthLayout>
  );
}

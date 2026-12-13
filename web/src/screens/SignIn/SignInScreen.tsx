import { useRef, useState, type FormEvent, type MouseEvent } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { Button } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { Heading, Label } from "../../components/Type/Type";
import { useCookieRequest, useHouseholdCreation, useSignIn } from "../../session/queries";
import { AuthLayout, authStyles as styles } from "../Auth/AuthLayout";
import { NoteRegion, useNote } from "../Auth/Note";

/** What the note says, described and not yet worded: it is worded when drawn, in the language then in use. */
type Note = { field: "email" | "password" } & (
  { kind: "incomplete" | "unavailable" } | { kind: "server"; text: string; paused?: boolean }
);

/**
 * The server's words, and for a paused sign-in the way out after them: choosing a new password from an emailed link is
 * not held back by the pause. It is offered for any email, as the pause is answered the same whoever the email is.
 */
function NoteText({ note, onForgot }: { note: Note; onForgot: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  const { t } = useTranslation();
  if (note.kind === "server") {
    if (!note.paused) return note.text;
    return (
      <>
        {note.text}{" "}
        <Trans
          i18nKey="screens.signIn.pausedWayOut"
          components={{ reset: <Link className={styles.link} to="/forgot-password" onClick={onForgot} /> }}
        />
      </>
    );
  }
  return note.kind === "incomplete" ? t("screens.signIn.incomplete") : t("screens.signIn.unavailable");
}

/** The sign-in screen: the stage, then the panel with the form. */
export function SignInScreen() {
  const { t } = useTranslation();
  const form = useRef<HTMLFormElement>(null);
  const [showPassword, setShowPassword] = useState(false);
  const { note, noteKey, noteId, show, clear, about } = useNote<Note>();
  const navigate = useNavigate();
  const signIn = useSignIn();
  const once = useCookieRequest(); // one press, one request; confirmation also uses this slot
  const creationOpen = useHouseholdCreation().data?.open === true;

  // What each field carries when a note is about it (its reason is read with it). Made here: attributes are text to the linter.
  const marks = { email: about("email"), password: about("password") };

  function focusField(name: "email" | "password") {
    (form.current?.elements.namedItem(name) as HTMLInputElement | null)?.focus();
  }

  /** The email typed here goes along in memory (router state), never in the address. */
  function openForgotPassword(event: MouseEvent<HTMLAnchorElement>) {
    // A modified or non-primary click is the browser's own (new tab, new window): the plain link is followed.
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    const typed = form.current?.elements.namedItem("email");
    const email = typed instanceof HTMLInputElement ? typed.value.trim() : "";
    void navigate("/forgot-password", { state: email ? { email } : null });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    if (!email || !password) {
      const field = email ? "password" : "email";
      show({ kind: "incomplete", field });
      focusField(field);
      return;
    }
    clear();
    void once(() => send(email, password));
  }

  async function send(email: string, password: string) {
    try {
      await signIn.mutateAsync({ email, password });
    } catch (error) {
      // The server's own words for a refusal (wrong credentials, too many tries); a plain line for anything else.
      show(
        error instanceof ServerMessage && error.status < 500
          ? { kind: "server", text: error.message, field: "email", paused: error.code === "too_many_attempts" }
          : { kind: "unavailable", field: "email" },
        { inLanguage: error instanceof ServerMessage },
      );
      focusField("email");
    }
  }

  return (
    <AuthLayout variant="sunset">
      <Label as="p" tint="yellow" className={styles.kicker}>
        {t("screens.signIn.player")}
      </Label>
      <Heading look="h1" className={styles.welcome}>
        {t("screens.signIn.welcome")}
      </Heading>
      <p className={styles.intro}>{t("screens.signIn.intro")}</p>

      <form ref={form} className={styles.form} onSubmit={submit} noValidate>
        <NoteRegion noteKey={noteKey} noteId={noteId}>
          {note ? <NoteText note={note} onForgot={openForgotPassword} /> : null}
        </NoteRegion>
        <TextInput
          label={t("screens.signIn.email")}
          type="email"
          name="email"
          autoComplete="username"
          placeholder={t("screens.signIn.emailPlaceholder")}
          autoCapitalize="none"
          spellCheck={false}
          {...marks.email}
        />
        <TextInput
          label={t("screens.signIn.password")}
          type={showPassword ? "text" : "password"}
          name="password"
          autoComplete="current-password"
          {...marks.password}
          action={
            <Button
              size="sm"
              aria-label={showPassword ? t("screens.signIn.hidePassword") : t("screens.signIn.showPassword")}
              onClick={() => setShowPassword((shown) => !shown)}
            >
              {showPassword ? t("screens.signIn.hide") : t("screens.signIn.show")}
            </Button>
          }
        />
        <div className={styles.start}>
          <span className={styles.press} aria-hidden="true">
            {t("screens.signIn.press")}
          </span>
          <Button type="submit" variant="primary" size="lg" block aria-disabled={signIn.isPending || undefined}>
            {t("screens.signIn.title")}
          </Button>
        </div>
      </form>

      <p className={styles.forgot}>
        <Link className={styles.link} to="/forgot-password" onClick={openForgotPassword}>
          {t("screens.signIn.forgot")}
        </Link>
      </p>

      <p className={styles.help}>{t("screens.signIn.help")}</p>
      {creationOpen ? (
        <p className={[styles.help, styles.helpAlt].join(" ")}>
          {t("screens.signIn.startPrompt")}{" "}
          <Link className={styles.link} to="/create">
            {t("screens.signIn.startLink")}
          </Link>
        </p>
      ) : null}
    </AuthLayout>
  );
}

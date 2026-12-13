import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { Button, ButtonLink } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { RedirectIfMember } from "../../session/RequireMember";
import { useRequestPasswordReset } from "../../session/queries";
import { useSingleShot } from "../../lib/useSingleShot";
import { AuthHeading, AuthLayout, authStyles } from "../Auth/AuthLayout";
import { NoteRegion, useNote } from "../Auth/Note";

/** What the sign-in screen leaves in the router state: the email typed there, kept in memory and never in the address. */
export type ForgotPasswordState = { email?: string };

type Note = { field: "email" } & ({ kind: "missing" | "unavailable" } | { kind: "server"; message: string });

/**
 * "Forgot your password?": one email field. The answer is the same whatever the email, so nothing here says whether an
 * account exists: after any accepted request the same "link on its way" screen is shown.
 */
export function ForgotPasswordScreen() {
  const location = useLocation();
  const carried = (location.state as ForgotPasswordState | null)?.email;
  const [email, setEmail] = useState(typeof carried === "string" ? carried : "");
  const [sent, setSent] = useState(false);
  return (
    <RedirectIfMember>
      {sent ? (
        <LinkOnItsWay onAgain={() => setSent(false)} />
      ) : (
        <AskForm email={email} setEmail={setEmail} onSent={() => setSent(true)} />
      )}
    </RedirectIfMember>
  );
}

function LinkOnItsWay({ onAgain }: { onAgain: () => void }) {
  const { t } = useTranslation();
  return (
    <AuthLayout variant="compact" headingId="forgot-sent">
      <AuthHeading id="forgot-sent" title={t("screens.forgot.sentTitle")} />
      <p role="status" className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>
        {t("screens.forgot.sent")}
      </p>
      <div className={authStyles.start}>
        <Button variant="primary" size="lg" block onClick={onAgain}>
          {t("screens.forgot.again")}
        </Button>
      </div>
      <p className={authStyles.help}>
        <Link className={authStyles.link} to="/signin">
          {t("screens.forgot.backToSignIn")}
        </Link>
      </p>
    </AuthLayout>
  );
}

function AskForm({
  email,
  setEmail,
  onSent,
}: {
  email: string;
  setEmail: (email: string) => void;
  onSent: () => void;
}) {
  const { t } = useTranslation();
  const field = useRef<HTMLInputElement>(null);
  const { note, noteKey, noteId, show, clear, about } = useNote<Note>();
  const request = useRequestPasswordReset();
  const once = useSingleShot(); // one press, one request
  const emailMark = about("email"); // made here: attributes are text to the linter

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = (field.current?.value ?? "").trim();
    if (!typed) {
      show({ kind: "missing", field: "email" });
      field.current?.focus();
      return;
    }
    void once(async () => {
      clear();
      setEmail(typed);
      try {
        await request.submit({ email: typed });
        onSent();
      } catch (error) {
        // The server's own words for a refusal (an email that cannot be one, the wait note); a plain line for the rest.
        show(
          error instanceof ServerMessage
            ? { kind: "server", message: error.message, field: "email" }
            : { kind: "unavailable", field: "email" },
          { inLanguage: error instanceof ServerMessage },
        );
        field.current?.focus();
      }
    });
  }

  return (
    <AuthLayout variant="compact" headingId="forgot-title">
      <AuthHeading id="forgot-title" title={t("screens.forgot.title")} />
      <p className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>{t("screens.forgot.intro")}</p>
      <form className={authStyles.form} method="post" onSubmit={submit} noValidate>
        <NoteRegion noteKey={noteKey} noteId={noteId}>
          {note ? (
            <>
              {note.kind === "missing" ? t("screens.forgot.missing") : null}
              {note.kind === "unavailable" ? t("screens.forgot.unavailable") : null}
              {note.kind === "server" ? note.message : null}
            </>
          ) : null}
        </NoteRegion>
        <TextInput
          ref={field}
          label={t("screens.signIn.email")}
          type="email"
          name="email"
          autoComplete="username"
          placeholder={t("screens.signIn.emailPlaceholder")}
          autoCapitalize="none"
          spellCheck={false}
          defaultValue={email}
          {...emailMark}
        />
        <div className={authStyles.start}>
          <Button type="submit" variant="primary" size="lg" block aria-disabled={request.isPending || undefined}>
            {t("screens.forgot.submit")}
          </Button>
        </div>
        <ButtonLink to="/signin" variant="quiet">
          {t("screens.forgot.backToSignIn")}
        </ButtonLink>
      </form>
    </AuthLayout>
  );
}

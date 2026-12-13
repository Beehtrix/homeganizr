import { useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { Navigate } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { Button, ButtonLink } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { AuthHeading, AuthLayout, authStyles } from "../Auth/AuthLayout";
import { NoteRegion, useNote } from "../Auth/Note";
import { useLinkEntry } from "../Auth/emailLink";
import { maxPasswordLength } from "../Auth/password";
import { RedirectIfMember, SessionStatus } from "../../session/RequireMember";
import { useConfirmHousehold, useCookieRequest, useMe } from "../../session/queries";
import { ConfirmationNotice } from "./ConfirmationNotice";

type ConfirmationLinks = Map<string, string | null>;

export function ConfirmHouseholdScreen({
  links,
  setLinks,
}: {
  links: ConfirmationLinks;
  setLinks: Dispatch<SetStateAction<ConfirmationLinks>>;
}) {
  const { cleaning, entry } = useLinkEntry("confirmationEntry", setLinks);

  // Clean the address before mounting the auth gate, which may itself redirect an already signed-in member.
  if (cleaning) return null;
  const token = entry === undefined ? undefined : links.get(entry);
  if (entry !== undefined) {
    return (
      <ConfirmationEntry
        key={entry}
        token={token}
        finishLink={(result) =>
          setLinks((current) => {
            const remaining = new Map(current);
            if (result === "rejected") remaining.set(entry, null);
            else remaining.delete(entry);
            return remaining;
          })
        }
      />
    );
  }
  return <UnusableConfirmation />;
}

function UnusableConfirmation() {
  return (
    <RedirectIfMember>
      <ConfirmationRecovery />
    </RedirectIfMember>
  );
}

function ConfirmationRecovery({ signedIn = false }: { signedIn?: boolean }) {
  const { t } = useTranslation();
  return (
    <ConfirmationNotice
      title={t("screens.confirmation.unusableTitle")}
      intro={signedIn ? undefined : t("screens.confirmation.unusableIntro")}
      openAccount={signedIn}
    />
  );
}

type Phase = "idle" | "working" | "entered";
type FinishLink = (result: "accepted" | "rejected") => void;

function ConfirmationEntry({ token, finishLink }: { token: string | null | undefined; finishLink: FinishLink }) {
  const me = useMe();
  const [phase, setPhase] = useState<Phase>("idle");
  if (phase === "entered") return <Navigate to="/now" replace />;
  if (me.data === undefined) return <SessionStatus />;
  if (token === null) return <ConfirmationRecovery signedIn={Boolean(me.data)} />;
  if (token === undefined) return <UnusableConfirmation />;
  // A late session read can change the idle screen. An underway action gets to finish first.
  if (me.data && phase === "idle") return <ConfirmationSignedIn />;
  return <ConfirmForm token={token} finishLink={finishLink} setPhase={setPhase} />;
}

function ConfirmationSignedIn() {
  const { t } = useTranslation();
  return (
    <AuthLayout variant="compact" headingId="confirm-title">
      <AuthHeading id="confirm-title" title={t("screens.confirmation.title")} />
      <p className={[authStyles.intro, authStyles.confirmationIntro].join(" ")}>
        {t("screens.confirmation.alreadySignedIn")}
      </p>
      <div className={authStyles.start}>
        <ButtonLink to="/now" variant="primary" size="lg" block>
          {t("screens.confirmation.openAccount")}
        </ButtonLink>
      </div>
    </AuthLayout>
  );
}

type Note = { field?: "password" } & (
  { kind: "passwordLong" | "unavailable" | "conflict" } | { kind: "server"; message: string }
);

function ConfirmForm({
  token,
  finishLink,
  setPhase,
}: {
  token: string;
  finishLink: FinishLink;
  setPhase: (phase: Phase) => void;
}) {
  const { t } = useTranslation();
  const passwordField = useRef<HTMLInputElement>(null);
  const [showPassword, setShowPassword] = useState(false);
  const { note, noteKey, noteId, show, clear, about } = useNote<Note>();
  const confirmation = useConfirmHousehold();
  const me = useMe();
  const once = useCookieRequest();
  const passwordId = "confirm-password";
  const passwordMark = about("password");
  const conflict = note?.kind === "conflict";

  function openAccount() {
    void once(async () => {
      setPhase("working");
      const refreshed = await me.refetch();
      if (refreshed.isSuccess && refreshed.data) setPhase("entered");
      else {
        setPhase("idle");
        if (refreshed.isSuccess) clear();
      }
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = passwordField.current;
    if (!field?.value) return;
    const password = field.value;
    if ([...password].length > maxPasswordLength) {
      show({ kind: "passwordLong", field: "password" });
      field.focus();
      return;
    }
    void once(async () => {
      setPhase("working");
      clear();
      setShowPassword(false);
      try {
        const confirmed = await confirmation.submit({ token, password });
        setPhase(confirmed ? "entered" : "idle");
        if (confirmed !== undefined) finishLink(confirmed === null ? "rejected" : "accepted");
      } catch (error) {
        setPhase("idle");
        field.value = "";
        if (error instanceof ServerMessage && error.status === 409) {
          show({ kind: "conflict" });
        } else if (error instanceof ServerMessage) {
          const mismatch = error.code === "confirmation_password_mismatch";
          show(
            { kind: "server", message: error.message, field: mismatch ? "password" : undefined },
            { inLanguage: true },
          );
          if (mismatch) field.focus();
        } else {
          show({ kind: "unavailable" });
        }
      }
    });
  }

  return (
    <AuthLayout variant="compact" headingId="confirm-title">
      <AuthHeading id="confirm-title" title={t("screens.confirmation.title")} />
      <form className={authStyles.form} method="post" onSubmit={submit}>
        <NoteRegion noteKey={noteKey} noteId={noteId}>
          {note ? (
            <>
              {note.kind === "passwordLong" ? t("screens.create.passwordLong", { max: maxPasswordLength }) : null}
              {note.kind === "unavailable" ? t("screens.confirmation.unavailable") : null}
              {note.kind === "server" ? note.message : null}
              {conflict ? t("screens.confirmation.alreadySignedIn") : null}
              {conflict && me.isError ? <> {t("session.unavailable")}</> : null}
            </>
          ) : null}
        </NoteRegion>
        <TextInput
          ref={passwordField}
          id={passwordId}
          label={t("screens.signIn.password")}
          name="password"
          type={showPassword ? "text" : "password"}
          autoComplete="current-password"
          autoCapitalize="none"
          spellCheck={false}
          readOnly={confirmation.isPending}
          required
          hint={t("screens.confirmation.passwordHint")}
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
          <Button type="submit" variant="primary" size="lg" block aria-disabled={confirmation.isPending || undefined}>
            {t("screens.confirmation.submit")}
          </Button>
        </div>
        {conflict ? (
          <Button variant="quiet" onClick={openAccount} aria-disabled={me.isFetching || undefined}>
            {t("screens.confirmation.openAccount")}
          </Button>
        ) : null}
      </form>
    </AuthLayout>
  );
}

import type { Ref } from "react";
import { useTranslation } from "react-i18next";
import { TextInput } from "../../components/TextInput/TextInput";
import { maxPasswordLength } from "../Auth/password";
import { AgentNote } from "./AgentNote";

/** What a note at the password field says: the field was left empty, is too long, or the server refused it (its own words for a wait). */
export type PasswordProblem = { kind: "needed" | "long" | "wrong" } | { kind: "server"; text: string };

/** The longest the API takes, counted in characters as it counts them. */
export const tooLong = (password: string) => [...password].length > maxPasswordLength;

/**
 * "Your password", asked again by the forms that open a new way into the household (a token, an invite). The same field
 * and the same words in both. It is read only while a request is on its way, like the form's other fields; what is typed
 * is held by the form's own state and nowhere else.
 */
export function PasswordAgain({
  ref,
  value,
  onChange,
  busy,
  problem,
  noteId,
}: {
  ref: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  problem: PasswordProblem | null;
  noteId: string;
}) {
  const { t } = useTranslation();
  const text = !problem
    ? null
    : problem.kind === "server"
      ? problem.text
      : problem.kind === "needed"
        ? t("passwordAgain.needed")
        : problem.kind === "long"
          ? t("screens.create.passwordLong", { max: maxPasswordLength })
          : t("passwordAgain.wrong");
  return (
    <div>
      <TextInput
        ref={ref}
        label={t("passwordAgain.label")}
        hint={t("passwordAgain.line")}
        name="password"
        type="password"
        autoComplete="current-password"
        value={value}
        readOnly={busy}
        aria-disabled={busy || undefined}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? noteId : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      <AgentNote id={noteId} text={text} />
    </div>
  );
}

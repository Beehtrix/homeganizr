import { useId, useRef, useState, type FormEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { Label } from "../../components/Type/Type";
import { inviteRefusalOf, useAddInvite, type InviteRefusal } from "../../members/queries";
import { keyboardStillIn } from "./keyboardStillIn";
import rooms from "./RoomsPanel.module.css";
import styles from "./MembersPanel.module.css";

/** What a note under a field says. "unavailable" carries the server's own words. */
type Problem = { reason: Exclude<InviteRefusal, "invite_not_found">; message: string } | null;

/** The plain note under a field. The wrapper is always in the page, so a reader is listening when it fills. */
function Note({ id, problem }: { id: string; problem: Problem }) {
  const { t } = useTranslation();
  return (
    <div role="status" aria-live="polite">
      {problem ? (
        <p id={id} className={rooms.fieldNote}>
          {problem.reason === "invalid_name" ? t("members.noteInvalidName") : null}
          {problem.reason === "invalid_email" ? t("members.noteInvalidEmail") : null}
          {problem.reason === "already_invited" ? t("members.noteAlreadyInvited") : null}
          {problem.reason === "household_full" ? t("members.noteFull") : null}
          {problem.reason === "too_many_requests" ? t("members.noteWait") : null}
          {problem.reason === "unavailable" ? problem.message : null}
          {problem.reason === "failed" ? t("members.noteFailed") : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * "Add a member": a name and an email. What is typed belongs to this form, not to the lists, so a list that changes
 * under it loses nothing. While the invite is on its way the fields are read-only and the key says it is busy (it
 * keeps focus), and a second press sends nothing: the guard is a ref, set when the request goes and cleared when it
 * settles.
 */
export function AddMemberForm({
  say,
  nameField,
  onAdd,
}: {
  say: (text: string) => void;
  nameField: RefObject<HTMLInputElement | null>;
  /** Called when an invite goes out, so that a note about an earlier request does not stay beside the new one. */
  onAdd: () => void;
}) {
  const { t } = useTranslation();
  const addInvite = useAddInvite();
  const emailField = useRef<HTMLInputElement>(null);
  const busy = useRef(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [adding, setAdding] = useState(false);
  const [nameProblem, setNameProblem] = useState<Problem>(null);
  const [emailProblem, setEmailProblem] = useState<Problem>(null);
  const nameNoteId = useId();
  const emailNoteId = useId();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    if (name.trim() === "") {
      setNameProblem({ reason: "invalid_name", message: "" });
      nameField.current?.focus();
      return;
    }
    if (email.trim() === "") {
      setEmailProblem({ reason: "invalid_email", message: "" });
      emailField.current?.focus();
      return;
    }
    busy.current = true;
    setAdding(true);
    onAdd();
    const form = event.currentTarget;
    const invited = name.trim();
    void (async () => {
      let focus = nameField;
      try {
        await addInvite({ name: invited, email: email.trim() });
        setName("");
        setEmail("");
        setNameProblem(null);
        setEmailProblem(null);
        say(t("members.invited", { name: invited }));
      } catch (error) {
        const { reason, message } = inviteRefusalOf(error);
        const problem: Problem = { reason: reason === "invite_not_found" ? "failed" : reason, message };
        if (reason === "invalid_name") {
          setNameProblem(problem);
        } else {
          setEmailProblem(problem);
          focus = emailField;
        }
      } finally {
        busy.current = false;
        setAdding(false);
      }
      if (keyboardStillIn(form)) focus.current?.focus(); // ready for the next one, or to correct this one, whether the key or Enter was pressed
    })();
  }

  return (
    <form className={rooms.add} onSubmit={submit} noValidate>
      <Label as="p" tint="yellow">
        {t("members.addTitle")}
      </Label>
      <div className={styles.fields}>
        <div>
          <TextInput
            ref={nameField}
            label={t("members.nameLabel")}
            name="name"
            value={name}
            autoComplete="off"
            readOnly={adding}
            aria-disabled={adding || undefined}
            aria-invalid={nameProblem ? true : undefined}
            aria-describedby={nameProblem ? nameNoteId : undefined}
            onChange={(event) => {
              if (busy.current) return;
              setName(event.target.value);
              setNameProblem(null);
            }}
          />
          <Note id={nameNoteId} problem={nameProblem} />
        </div>
        <div>
          <TextInput
            ref={emailField}
            label={t("members.emailLabel")}
            name="email"
            type="email"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={email}
            readOnly={adding}
            aria-disabled={adding || undefined}
            aria-invalid={
              emailProblem?.reason === "invalid_email" || emailProblem?.reason === "already_invited" ? true : undefined
            }
            aria-describedby={emailProblem ? emailNoteId : undefined}
            hint={t("members.emailHint")}
            onChange={(event) => {
              if (busy.current) return;
              setEmail(event.target.value);
              setEmailProblem(null);
            }}
          />
          <Note id={emailNoteId} problem={emailProblem} />
        </div>
      </div>
      <div className={styles.addKey}>
        <Button type="submit" variant="primary" aria-disabled={adding || undefined}>
          {t("members.addKey")}
        </Button>
      </div>
    </form>
  );
}

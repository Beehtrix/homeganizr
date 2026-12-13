import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { groupTools, useGroupNames } from "../../agents/groups";
import { agentRefusalOf, useCreateAgentToken, type AgentAccess, type AgentSettings } from "../../agents/queries";
import { useToolLabel } from "../../agents/toolLabels";
import { Button } from "../../components/Button/Button";
import { SegmentedControl } from "../../components/SegmentedControl/SegmentedControl";
import { TextInput } from "../../components/TextInput/TextInput";
import { Toggle } from "../../components/Toggle/Toggle";
import { Label } from "../../components/Type/Type";
import { AgentNote } from "./AgentNote";
import { PasswordAgain, tooLong, type PasswordProblem } from "./PasswordAgain";
import styles from "./AgentsPanel.module.css";
import members from "./MembersPanel.module.css";
import { useDayLabel } from "./useDayLabel";

/** What is shown once, right after a token is created. It lives in this component's state and nowhere else. */
type Created = { secret: string; name: string; expiresAt: string };

/** The address an agent connects to: the agent endpoint of the origin the app itself is served from (in development, Vite proxies /mcp to the backend). */
const mcpAddress = () => `${window.location.origin}/mcp`;

/**
 * "New token", and then, once it exists, the secret shown once. The secret is held in this component's state only:
 * never in the address, in browser storage, in the query cache or in a log. "Done" drops it; so does leaving the screen.
 * What is typed belongs to the form, so lists that change under it lose nothing. So does the member's password, asked
 * again: it is held in this component's state alone, never in a cache, the address or storage, and it is emptied the
 * moment a token is created, so it never sits beside the secret.
 */
export function NewTokenForm({ settings, say }: { settings: AgentSettings | undefined; say: (text: string) => void }) {
  const { t } = useTranslation();
  const toolLabel = useToolLabel();
  const groupNames = useGroupNames();
  const day = useDayLabel();
  const create = useCreateAgentToken();
  const id = useId();
  const nameField = useRef<HTMLInputElement>(null);
  const onceBlock = useRef<HTMLDivElement>(null);
  const secretField = useRef<HTMLInputElement>(null);
  const passwordField = useRef<HTMLInputElement>(null);
  const creating = useRef(false);
  /** False once this form has been left (or replaced by another member's): a create still on its way delivers nothing. */
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  const focusName = useRef(false);

  const [name, setName] = useState("");
  const [access, setAccess] = useState<AgentAccess>("read");
  const [days, setDays] = useState("90");
  /** The tools the member turned off, by name: so a tool that arrives later is chosen, as the others were. */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordProblem, setPasswordProblem] = useState<PasswordProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; field?: "name" } | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);

  const tools = settings?.tools ?? [];
  const off = new Set(settings?.disabled_tools ?? []);
  /** Why a tool cannot be chosen, or null. */
  const lockedBy = (tool: { name: string; changes: boolean }) =>
    off.has(tool.name)
      ? t("agents.form.switchedOff")
      : access === "read" && tool.changes
        ? t("agents.form.needsWrite")
        : null;
  const chosen = tools.filter((tool) => lockedBy(tool) === null && !left.has(tool.name)).map((tool) => tool.name);

  useEffect(() => {
    if (created) onceBlock.current?.focus();
  }, [created]);
  useEffect(() => {
    if (!created && focusName.current) {
      focusName.current = false;
      nameField.current?.focus();
    }
  }, [created]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (creating.current) return;
    if (name.trim() === "") {
      setProblem({ text: t("agents.form.noteNeedsName"), field: "name" });
      nameField.current?.focus();
      return;
    }
    if (settings && chosen.length === 0) {
      setOpen(true);
      setProblem({ text: t("agents.form.noTools") });
      return;
    }
    if (password === "" || tooLong(password)) {
      setPasswordProblem({ kind: password === "" ? "needed" : "long" });
      passwordField.current?.focus();
      return;
    }
    creating.current = true;
    setBusy(true);
    setProblem(null);
    setPasswordProblem(null);
    const typed = name.trim();
    void (async () => {
      try {
        const answer = await create({
          password,
          name: typed,
          access,
          lifetime_days: Number(days) as 30 | 90 | 365,
          // Sent as chosen, so the token holds exactly these; with the limits unread there is nothing to choose from, and the server's default applies.
          ...(settings ? { tools: chosen } : {}),
        });
        if (!answer || !here.current) return; // the session or the screen changed: the secret is dropped, not shown
        setCreated({ secret: answer.secret, name: answer.token.name, expiresAt: answer.token.expires_at });
        setCopyNote(null);
        setPassword("");
        setName("");
        setAccess("read");
        setDays("90");
        setLeft(new Set());
        setOpen(false);
        say(t("agents.form.created", { name: answer.token.name }));
      } catch (error) {
        if (!here.current) return;
        const { reason, message } = agentRefusalOf(error);
        if (reason === "wrong_password" || reason === "too_many_attempts") {
          // Nothing was created, and the member is still signed in. The password goes; what else was typed stays.
          setPassword("");
          setPasswordProblem(
            reason === "wrong_password"
              ? { kind: "wrong" }
              : { kind: "server", text: message || t("agents.form.noteFailed") },
          );
          passwordField.current?.focus();
          return;
        }
        setProblem({
          text: message || t("agents.form.noteFailed"),
          field: reason === "invalid_name" ? "name" : undefined,
        });
      } finally {
        creating.current = false;
        if (here.current) setBusy(false);
      }
    })();
  }

  /** The tools are frozen while the request is on its way: what was sent is what the token gets. */
  function chooseTool(name: string, on: boolean) {
    if (creating.current) return;
    setLeft((was) => {
      const next = new Set(was);
      if (on) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  async function copy() {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.secret);
      setCopyNote(t("agents.once.copied"));
    } catch {
      secretField.current?.select();
      setCopyNote(t("agents.once.copyFailed"));
    }
  }

  function done() {
    setCreated(null); // the secret leaves memory with it
    setCopyNote(null);
    focusName.current = true;
    say(t("agents.once.doneSaid"));
  }

  if (created) {
    return (
      <div className={styles.section}>
        <Label as="h3" tint="yellow">
          {t("agents.form.title")}
        </Label>
        <div ref={onceBlock} tabIndex={-1} className={styles.once} role="group" aria-labelledby={`${id}-once`}>
          <Label as="h4" id={`${id}-once`}>
            {t("agents.once.title")}
          </Label>
          <p className={styles.lead}>{t("agents.once.text")}</p>
          <TextInput
            ref={secretField}
            label={t("agents.once.tokenLabel")}
            value={created.secret}
            readOnly
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className={styles.keyRow}>
            <Button variant="primary" size="sm" onClick={() => void copy()}>
              {t("agents.once.copyKey")}
            </Button>
          </div>
          <div role="status" aria-live="polite">
            {copyNote ? <p className={styles.copyNote}>{copyNote}</p> : null}
          </div>
          <TextInput
            label={t("agents.once.addressLabel")}
            hint={t("agents.once.addressHint")}
            value={mcpAddress()}
            readOnly
            autoCapitalize="none"
            spellCheck={false}
            onFocus={(event) => event.currentTarget.select()}
          />
          <p className={members.sub}>{t("agents.once.goodUntil", { date: day(created.expiresAt) })}</p>
          <div className={styles.keyRow}>
            <Button variant="secondary" onClick={done}>
              {t("agents.once.doneKey")}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <form className={styles.section} onSubmit={submit} noValidate>
      <Label as="h3" tint="yellow">
        {t("agents.form.title")}
      </Label>
      <div className={styles.fields}>
        <TextInput
          ref={nameField}
          label={t("agents.form.nameLabel")}
          hint={t("agents.form.nameHint")}
          name="token-name"
          value={name}
          autoComplete="off"
          readOnly={busy}
          aria-disabled={busy || undefined}
          aria-invalid={problem?.field === "name" ? true : undefined}
          aria-describedby={problem?.field === "name" ? `${id}-note` : undefined}
          onChange={(event) => {
            if (creating.current) return;
            setName(event.target.value);
            if (problem?.field === "name") setProblem(null);
          }}
        />
        <SegmentedControl
          legend={t("agents.form.accessLegend")}
          name="token-access"
          value={access}
          busy={busy}
          onChange={(value) => {
            if (value === "read" || value === "read_write") setAccess(value);
          }}
          options={[
            { value: "read", label: t("agents.tokens.read") },
            { value: "read_write", label: t("agents.tokens.readWrite") },
          ]}
        />
        <SegmentedControl
          legend={t("agents.form.goodForLegend")}
          name="token-days"
          value={days}
          busy={busy}
          onChange={setDays}
          options={[
            { value: "30", label: t("agents.form.days30") },
            { value: "90", label: t("agents.form.days90") },
            { value: "365", label: t("agents.form.year1") },
          ]}
        />
      </div>

      {settings ? (
        <>
          <div className={styles.keyRow}>
            <Button size="sm" aria-expanded={open} aria-controls={`${id}-tools`} onClick={() => setOpen((was) => !was)}>
              {t("agents.form.chooseTools")}
            </Button>
            <span className={members.sub}>{t("agents.form.toolsChosen", { count: chosen.length })}</span>
          </div>
          {open ? (
            <div id={`${id}-tools`} className={styles.groups}>
              {groupTools(tools).map(({ group, tools: inGroup }) => (
                <fieldset key={group} className={styles.group}>
                  <legend>
                    <Label tint="yellow">{groupNames[group]}</Label>
                  </legend>
                  <ul className={styles.tools}>
                    {inGroup.map((tool) => {
                      const reason = lockedBy(tool);
                      return (
                        <li key={tool.name}>
                          <Toggle
                            label={toolLabel(tool.name)}
                            checked={reason === null && !left.has(tool.name)}
                            disabled={reason !== null}
                            aria-disabled={busy || undefined}
                            aria-describedby={reason ? `${id}-${tool.name}` : undefined}
                            onChange={(event) => chooseTool(tool.name, event.target.checked)}
                          />
                          {reason ? (
                            <p id={`${id}-${tool.name}`} className={styles.reason}>
                              {reason}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </fieldset>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      <PasswordAgain
        ref={passwordField}
        value={password}
        busy={busy}
        problem={passwordProblem}
        noteId={`${id}-password-note`}
        onChange={(value) => {
          if (creating.current) return;
          setPassword(value);
          setPasswordProblem(null);
        }}
      />
      <AgentNote id={`${id}-note`} text={problem?.text ?? null} />
      <div className={styles.keyRow}>
        <Button type="submit" variant="primary" aria-disabled={busy || undefined}>
          {t("agents.form.createKey")}
        </Button>
      </div>
    </form>
  );
}

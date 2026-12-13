import { useEffect, useId, useRef, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { groupTools, useGroupNames } from "../../agents/groups";
import { agentRefusalOf, useSaveAgentSettings, type AgentSettings } from "../../agents/queries";
import { useToolLabel } from "../../agents/toolLabels";
import { Button } from "../../components/Button/Button";
import { Toggle } from "../../components/Toggle/Toggle";
import { Label } from "../../components/Type/Type";
import { useFormat } from "../../i18n/format";
import { AgentNote } from "./AgentNote";
import styles from "./AgentsPanel.module.css";
import members from "./MembersPanel.module.css";

/**
 * "Try again" for something that could not be read. The key stays mounted, and says it is busy, while the read is on its
 * way (the caller keeps its error view up meanwhile), so keyboard focus is not lost, and a read that fails again leaves the
 * key where it was. One press, one read: the guard is a ref, set when the press is made and cleared when the read settles.
 */
export function RetryKey({
  retry,
  label,
  onPress,
}: {
  retry: () => Promise<unknown>;
  label: string;
  onPress?: () => void;
}) {
  const busy = useRef(false);
  const [waiting, setWaiting] = useState(false);
  return (
    <Button
      size="sm"
      aria-disabled={waiting || undefined}
      onClick={() => {
        if (busy.current) return;
        busy.current = true;
        setWaiting(true);
        onPress?.();
        void retry().finally(() => {
          busy.current = false;
          setWaiting(false);
        });
      }}
    >
      {label}
    </Button>
  );
}

/**
 * Once a subsection that could not be read has been read, its "Try again" key is gone: if the keyboard was on it, focus
 * goes to the subsection itself instead of falling to the page.
 */
export function useRecoveredFocus(recovered: boolean, section: RefObject<HTMLElement | null>) {
  const wanted = useRef(false);
  useEffect(() => {
    if (!recovered || !wanted.current) return;
    wanted.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) section.current?.focus();
  }, [recovered, section]);
  return () => void (wanted.current = true);
}

/**
 * The household's limits. The owner has the switches; everyone else reads the same facts in plain words, with nothing
 * that looks like a control. Each switch saves at once and is announced; a refused save puts the switch back and says
 * why in the note. A switch whose request is on its way is busy (still focusable, does nothing).
 */
export function AgentLimits({
  settings,
  owner,
  say,
}: {
  settings: UseQueryResult<AgentSettings>;
  owner: boolean;
  say: (text: string) => void;
}) {
  const { t } = useTranslation();
  const format = useFormat();
  const toolLabel = useToolLabel();
  const groupNames = useGroupNames();
  const save = useSaveAgentSettings();
  // One request per control at a time (a second press of the same switch sends nothing). Different switches may be on their
  // way together: each sends only its own change, which the server applies on its own, so they cannot undo each other.
  const saving = useRef(new Set<string>());
  /** What each control was just set to, while its request is on its way: "enabled", or a tool's name. */
  const [wanted, setWanted] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const listId = useId();
  const noteId = useId();
  const data = settings.data;
  const recovered = useRecoveredFocus(data !== undefined, section);

  if (!data) {
    // A read that failed and is being tried again is "pending" once more; the error view stays, with its key, until it lands.
    const failed = settings.isError || settings.errorUpdateCount > 0;
    return (
      <div ref={section} tabIndex={-1} className={styles.section}>
        <Label as="h3" tint="yellow">
          {t("agents.limits.title")}
        </Label>
        {failed ? (
          <>
            <p className={styles.lead}>{t("agents.limits.loadFailed")}</p>
            <div className={styles.keyRow}>
              <RetryKey retry={settings.refetch} label={t("agents.limits.retry")} onPress={recovered} />
            </div>
          </>
        ) : (
          <p className={styles.lead}>{t("agents.limits.loading")}</p>
        )}
      </div>
    );
  }

  const disabled = new Set(data.disabled_tools);
  const enabled = wanted.get("enabled") ?? data.enabled;
  const allowed = (name: string) => wanted.get(name) ?? !disabled.has(name);
  const groups = groupTools(data.tools);
  const busy = (control: string) => wanted.has(control) || undefined;

  function change(control: string, value: boolean, body: Parameters<typeof save>[0], said: string) {
    if (saving.current.has(control)) return;
    saving.current.add(control);
    setWanted((was) => new Map(was).set(control, value));
    setProblem(null);
    void (async () => {
      try {
        await save(body);
        say(said);
      } catch (error) {
        const { message } = agentRefusalOf(error);
        setProblem(message || t("agents.limits.noteFailed"));
      } finally {
        saving.current.delete(control);
        // The answer is laid in the entry; a refusal leaves the server's value, which puts the switch back.
        setWanted((was) => {
          const next = new Map(was);
          next.delete(control);
          return next;
        });
      }
    })();
  }

  function toggleMaster(on: boolean) {
    change("enabled", on, { enabled: on }, on ? t("agents.limits.announceOn") : t("agents.limits.announceOff"));
  }

  function toggleTool(name: string, on: boolean) {
    const tool = toolLabel(name);
    change(
      name,
      on,
      on ? { switch_on: [name] } : { switch_off: [name] },
      on ? t("agents.limits.toolOn", { tool }) : t("agents.limits.toolOff", { tool }),
    );
  }

  const switchedOff = data.tools.filter((tool) => !allowed(tool.name)).map((tool) => toolLabel(tool.name));

  return (
    <div ref={section} tabIndex={-1} className={styles.section}>
      <Label as="h3" tint="yellow">
        {t("agents.limits.title")}
      </Label>

      {owner ? (
        <Toggle
          label={t("agents.limits.masterSwitch")}
          checked={enabled}
          aria-disabled={busy("enabled")}
          aria-describedby={problem ? noteId : undefined}
          onChange={(event) => toggleMaster(event.target.checked)}
        />
      ) : (
        <p className={styles.lead}>{enabled ? t("agents.limits.onLine") : t("agents.limits.offLine")}</p>
      )}
      {owner && !enabled ? <p className={styles.lead}>{t("agents.limits.offLine")}</p> : null}
      {!owner ? (
        <p className={styles.lead}>
          {switchedOff.length === 0
            ? t("agents.limits.allAllowed")
            : t("agents.limits.someOff", { tools: format.list(switchedOff) })}{" "}
          {t("agents.limits.ownerOnly")}
        </p>
      ) : null}

      <div className={styles.keyRow}>
        <Button size="sm" aria-expanded={open} aria-controls={listId} onClick={() => setOpen((was) => !was)}>
          {owner ? t("agents.limits.chooseTools") : t("agents.limits.seeTools")}
        </Button>
      </div>

      {open ? (
        <div id={listId} className={styles.groups}>
          {groups.map(({ group, tools }) =>
            owner ? (
              <fieldset key={group} className={styles.group}>
                <legend>
                  <Label tint="yellow">{groupNames[group]}</Label>
                </legend>
                <ul className={styles.tools}>
                  {tools.map((tool) => (
                    <li key={tool.name} className={enabled ? undefined : styles.notInEffect}>
                      <Toggle
                        label={toolLabel(tool.name)}
                        checked={allowed(tool.name)}
                        aria-disabled={busy(tool.name)}
                        aria-describedby={problem ? noteId : undefined}
                        onChange={(event) => toggleTool(tool.name, event.target.checked)}
                      />
                    </li>
                  ))}
                </ul>
              </fieldset>
            ) : (
              <div key={group} className={styles.group}>
                <Label as="h4" tint="yellow">
                  {groupNames[group]}
                </Label>
                <ul className={styles.tools}>
                  {tools.map((tool) => (
                    <li key={tool.name} className={styles.tool}>
                      <span className={styles.toolName}>{toolLabel(tool.name)}</span>
                      <span className={`${members.tag} ${allowed(tool.name) ? "" : members.dim} ${styles.tag}`}>
                        {!allowed(tool.name) ? t("agents.limits.offTag") : t("agents.limits.allowedTag")}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      ) : null}

      <AgentNote id={noteId} text={problem} />
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { agentRefusalOf, useRevokeAgentToken, type AgentToken } from "../../agents/queries";
import { Button } from "../../components/Button/Button";
import { Dialog } from "../../components/Dialog/Dialog";
import { Label } from "../../components/Type/Type";
import { RetryKey, useRecoveredFocus } from "./AgentLimits";
import { AgentNote } from "./AgentNote";
import styles from "./AgentsPanel.module.css";
import members from "./MembersPanel.module.css";
import rooms from "./RoomsPanel.module.css";
import { useDayLabel } from "./useDayLabel";

/**
 * The member's own tokens: what each is, and a "Revoke" key (with a confirmation that names it) on the ones that still
 * work. A token that ended shows a plain tag and no key. Nothing here counts or compares tokens that ended.
 */
export function AgentTokens({ tokens, say }: { tokens: UseQueryResult<AgentToken[]>; say: (text: string) => void }) {
  const { t } = useTranslation();
  const day = useDayLabel();
  const revoke = useRevokeAgentToken();
  const list = tokens.data;
  // A read that failed and is being tried again is "pending" once more; the error view stays, with its key, until it lands.
  const failed = tokens.isError || tokens.errorUpdateCount > 0;
  const section = useRef<HTMLDivElement>(null);
  const [revoking, setRevoking] = useState<AgentToken | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  /** The token just revoked, and where focus goes once its key has left the page: the next token's key, else the section. */
  const recovered = useRecoveredFocus(list !== undefined, section);
  const rescue = useRef<{ id: string; order: string[] } | null>(null);
  /** Remembers the token whose key the keyboard is on (or whose dialog is open), and the keys around it, in order. */
  const remember = (id: string) => {
    rescue.current = { id, order: (list ?? []).filter((entry) => entry.state === "active").map((entry) => entry.id) };
  };

  // The dialog asks only about a token that still works: one revoked or ended elsewhere leaves nothing to ask.
  const asking =
    revoking !== null && !(list && !list.some((token) => token.id === revoking.id && token.state === "active"))
      ? revoking
      : null;

  // After a revoke the token's key goes once the list has been read again: focus must not fall to the page then.
  useEffect(() => {
    const was = rescue.current;
    if (!was || asking) return;
    const row = section.current?.querySelector(`[data-row="token:${was.id}"]`);
    const active = document.activeElement;
    const onRow = !!row && !!active && row.contains(active);
    if (row?.querySelector("[data-key=revoke]") && (onRow || active === document.body)) return; // not read again yet
    rescue.current = null;
    if (active && active !== document.body && active.isConnected) return; // the keyboard went somewhere that still exists
    const at = was.order.indexOf(was.id);
    const near = [...was.order.slice(at + 1), ...was.order.slice(0, Math.max(at, 0)).reverse()];
    let next: HTMLElement | null | undefined = null;
    for (const id of near) {
      next = section.current?.querySelector<HTMLElement>(`[data-row="token:${id}"] [data-key="revoke"]`);
      if (next) break;
    }
    (next ?? section.current)?.focus();
  });

  function close() {
    if (busy.current) return;
    setRevoking(null);
    setProblem(null);
  }

  function confirm() {
    const token = revoking;
    if (busy.current || !token) return;
    remember(token.id);
    busy.current = true;
    setPending(true);
    setProblem(null);
    void (async () => {
      let gone = true;
      try {
        await revoke(token.id);
      } catch (error) {
        const { reason, message } = agentRefusalOf(error);
        gone = reason === "agent_token_not_found"; // already gone is as good as revoked
        if (!gone) setProblem(message || t("agents.tokens.noteFailed"));
      }
      busy.current = false;
      setPending(false);
      if (!gone) return;
      say(t("agents.tokens.revokedSaid", { name: token.name }));
      setRevoking(null);
    })();
  }

  const dateLine = (token: AgentToken) => {
    if (token.state === "active") return t("agents.tokens.goodUntil", { date: day(token.expires_at) });
    if (token.state === "expired") return t("agents.tokens.ranOut", { date: day(token.expires_at) });
    return t("agents.tokens.stoppedOn", { date: day(token.revoked_at ?? token.expires_at) });
  };

  return (
    <div ref={section} tabIndex={-1} className={styles.section} aria-busy={tokens.isPending || undefined}>
      <Label as="h3" tint="yellow">
        {t("agents.tokens.title")}
      </Label>

      {!list && !failed ? <p className={styles.lead}>{t("agents.tokens.loading")}</p> : null}
      {!list && failed ? (
        <>
          <p className={styles.lead}>{t("agents.tokens.loadFailed")}</p>
          <div className={styles.keyRow}>
            <RetryKey retry={tokens.refetch} label={t("agents.tokens.retry")} onPress={recovered} />
          </div>
        </>
      ) : null}
      {list && list.length === 0 ? <p className={styles.lead}>{t("agents.tokens.empty")}</p> : null}

      {list && list.length > 0 ? (
        <ul className={rooms.rows}>
          {list.map((token) => (
            <li key={token.id} className={rooms.row} data-row={`token:${token.id}`}>
              <span className={`${rooms.main} ${styles.tokenMain}`}>
                <span className={rooms.name}>{token.name}</span>
                {token.state !== "active" ? (
                  <span className={`${members.tag} ${members.dim}`}>
                    {token.state === "revoked" ? t("agents.tokens.revoked") : t("agents.tokens.expired")}
                  </span>
                ) : null}
                <span className={members.sub}>
                  {t("agents.tokens.summary", {
                    access: token.access === "read" ? t("agents.tokens.read") : t("agents.tokens.readWrite"),
                    tools: t("agents.tokens.toolCount", { count: token.tools.length }),
                  })}
                </span>
                <span className={members.sub}>{dateLine(token)}</span>
                <span className={members.sub}>
                  {token.last_used_at
                    ? t("agents.tokens.lastUsed", { date: day(token.last_used_at) })
                    : t("agents.tokens.notUsed")}
                </span>
              </span>
              {token.state === "active" ? (
                <span className={rooms.keys}>
                  <Button
                    variant="discard"
                    size="sm"
                    data-key="revoke"
                    onFocus={() => remember(token.id)}
                    aria-label={t("agents.tokens.revokeName", { name: token.name })}
                    onClick={() => {
                      setProblem(null);
                      setRevoking(token);
                      remember(token.id); // if the token goes while the dialog is open, focus is not left on a key that is gone
                    }}
                  >
                    {t("agents.tokens.revokeKey")}
                  </Button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <Dialog
        open={asking !== null}
        onClose={close}
        barLabel={t("agents.tokens.revokeBar")}
        title={t("agents.tokens.revokeTitle", { name: asking?.name ?? "" })}
        actions={
          <>
            <Button data-autofocus onClick={close} aria-disabled={pending || undefined}>
              {t("agents.tokens.keepKey")}
            </Button>
            <Button variant="discard" onClick={confirm} aria-disabled={pending || undefined}>
              {t("agents.tokens.revokeConfirmKey")}
            </Button>
          </>
        }
      >
        <p>{t("agents.tokens.revokeText")}</p>
        <AgentNote text={problem} />
      </Dialog>
    </div>
  );
}

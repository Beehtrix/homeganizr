import { useEffect, useId, useRef, useState, type FocusEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/Button/Button";
import { Dialog } from "../../components/Dialog/Dialog";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { useFormat } from "../../i18n/format";
import {
  inviteRefusalOf,
  memberKeys,
  memberRefusalOf,
  useInvites,
  useMembers,
  useRemoveMember,
  useResendInvite,
  useWithdrawInvite,
  type ListedMember,
  type Invite,
} from "../../members/queries";
import { useMe } from "../../session/queries";
import { AddMemberForm } from "./AddMemberForm";
import { keyboardStillIn } from "./keyboardStillIn";
import { MemberMark } from "./MemberMark";
import { Panel } from "./Panel";
import { useAnnouncer } from "./useAnnouncer";
import rooms from "./RoomsPanel.module.css";
import styles from "./MembersPanel.module.css";

/** The time, refreshed every minute, so that "the link has run out" appears while the screen is open. */
function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The day an invite's link stops working, as the household's calendar writes it ("2026-12-13"). */
export function dayIn(timeZone: string, at: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  }
}

/** A row a key belongs to, and which key: where the keyboard was, so that a row that goes does not drop focus. */
type RowKey = { row: string; key: string; order: string[] };
type FocusTarget = { row: string; key: string } | "add";

/** What a request about an invite said when it did not work. */
type ListNote =
  { kind: "gone" | "wait" | "dayLimit" | "mailPaused" | "failed" } | { kind: "server"; message: string } | null;

/**
 * "Try again" for a list that could not be read. It stays in the page, focusable, while the new read is on its way
 * (it says it is busy), and a second press sends nothing: the guard is a ref, set when the read starts.
 */
function RetryKey({
  retry,
  fetching,
  onPress,
}: {
  retry: () => Promise<unknown>;
  fetching: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  const busy = useRef(false);
  return (
    <Button
      size="sm"
      aria-disabled={fetching || undefined}
      onClick={() => {
        if (busy.current) return;
        busy.current = true;
        onPress();
        void retry().finally(() => (busy.current = false));
      }}
    >
      {t("members.retry")}
    </Button>
  );
}

/**
 * The Members panel. Everyone sees the members; only the household's owner also sees the waiting invites, the keys
 * to remove a member, send an invite again or withdraw it, and the form that adds a member. For anyone else the
 * invites are not even asked for.
 */
export function MembersPanel() {
  const { t } = useTranslation();
  const format = useFormat();
  const queryClient = useQueryClient();
  const me = useMe().data;
  const owner = me?.member.owner === true;
  const members = useMembers();
  const invites = useInvites(owner);
  const list = members.data;
  const waiting = owner ? (invites.data ?? []) : [];
  const { say, region } = useAnnouncer();
  const headingId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const now = useMinuteClock();
  // A list that failed to read (and has no earlier answer to show) says so, and keeps its key while it is read again.
  const membersFailed = !list && members.errorUpdateCount > 0;
  const invitesFailed = owner && !invites.data && invites.errorUpdateCount > 0;
  /** Which retry key the keyboard pressed last, until that key is gone. */
  const membersRetryFocus = useRef(false);
  const invitesRetryFocus = useRef(false);

  const resend = useResendInvite();
  const withdraw = useWithdrawInvite();
  const removeMember = useRemoveMember();
  /** Set the moment a request goes and cleared when it settles: one press, one request, even before the next render. */
  const busyIds = useRef(new Set<string>());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const setBusyIds = () => setBusy(new Set(busyIds.current));
  const [note, setNote] = useState<ListNote>(null);
  /** Counts the requests about invites (and adds): only the latest one may publish the shared note. */
  const noteTicket = useRef(0);

  const [removing, setRemoving] = useState<ListedMember | null>(null);
  const [removeProblem, setRemoveProblem] = useState<ListNote>(null);
  const removeBusy = useRef(false);
  const [removePending, setRemovePending] = useState(false);

  const focusAfter = useRef<FocusTarget | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const askFocus = (target: FocusTarget) => {
    focusAfter.current = target;
    setFocusNonce((n) => n + 1);
  };
  useEffect(() => {
    const target = focusAfter.current;
    if (!target) return;
    focusAfter.current = null;
    const found =
      target === "add"
        ? null
        : panel.current?.querySelector<HTMLElement>(`[data-row="${target.row}"] [data-key="${target.key}"]`);
    (found ?? nameField.current)?.focus();
  }, [focusNonce]);

  // Where the keyboard was in the list, so that a row removed by someone else does not leave focus on the page.
  const order = [
    ...(list ?? []).map((member) => `member:${member.id}`),
    ...waiting.map((invite) => `invite:${invite.id}`),
  ];
  const orderKey = order.join(",");
  const lastFocus = useRef<RowKey | null>(null);
  function rememberFocus(event: FocusEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-row]")?.dataset.row;
    const key = target.dataset.key;
    lastFocus.current = row && key ? { row, key, order } : null;
  }
  function forgetFocus(event: FocusEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).isConnected) lastFocus.current = null; // a real move away, not a row that went
  }
  useEffect(() => {
    const was = lastFocus.current;
    const present = orderKey.split(",");
    if (!was || present.includes(was.row)) return;
    lastFocus.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return; // focus is somewhere that still exists
    const at = was.order.indexOf(was.row);
    const kind = was.row.split(":")[0];
    const neighbour = [...was.order.slice(at + 1), ...was.order.slice(0, at).reverse()].find(
      (id) => present.includes(id) && id.startsWith(`${kind}:`),
    );
    askFocus(neighbour ? { row: neighbour, key: was.key } : "add");
  }, [orderKey]);

  // After a retry that worked, its key is gone: focus goes to a stable place, not to the page.
  useEffect(() => {
    const owned = (membersRetryFocus.current && !membersFailed) || (invitesRetryFocus.current && !invitesFailed);
    if (!owned) return;
    if (!membersFailed) membersRetryFocus.current = false;
    if (!invitesFailed) invitesRetryFocus.current = false;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    (owner ? nameField.current : panel.current)?.focus();
  }, [membersFailed, invitesFailed, owner]);

  // The member the dialog asks about was removed elsewhere: the dialog has nothing left to ask. Not while its own
  // removal is on its way: that answer closes it, or looks again (see confirmRemove).
  useEffect(() => {
    if (!removing || !list || removeBusy.current || list.some((member) => member.id === removing.id)) return;
    setRemoving(null);
    setRemoveProblem(null);
    askFocus("add");
  }, [list, removing]);

  const others = (list ?? []).filter((member) => member.id !== me?.member.id);

  function noteFor(error: unknown): ListNote {
    const { reason, message } = inviteRefusalOf(error);
    if (reason === "invite_not_found") return { kind: "gone" };
    if (reason === "too_many_requests") return { kind: "wait" };
    if (reason === "invite_daily_limit") return { kind: "dayLimit" };
    if (reason === "invite_mail_paused") return { kind: "mailPaused" };
    if (reason === "unavailable") return { kind: "server", message };
    return { kind: "failed" };
  }

  /** Runs `work` for one control of one invite, unless that control's request is still on its way. */
  function once(id: string, work: (publish: (next: ListNote) => void) => Promise<void>) {
    if (busyIds.current.has(id)) return;
    const ticket = ++noteTicket.current;
    setNote(null); // a note answers the last thing asked; a new request starts clean
    const publish = (next: ListNote) => {
      if (ticket === noteTicket.current) setNote(next); // an answer to an earlier request is no longer about this screen
    };
    busyIds.current.add(id);
    setBusyIds();
    void work(publish).finally(() => {
      busyIds.current.delete(id);
      setBusyIds();
    });
  }

  function sendAgain(invite: Invite) {
    once(`resend:${invite.id}`, async (publish) => {
      try {
        await resend(invite.id);
        publish(null);
        say(t("members.sentAgain", { name: invite.name }));
      } catch (error) {
        publish(noteFor(error));
      }
    });
  }

  function withdrawInvite(invite: Invite, origin: HTMLElement) {
    const scope = origin.closest("[data-row]");
    const ids = waiting.map((w) => w.id);
    const at = ids.indexOf(invite.id);
    const neighbour = ids[at + 1] ?? ids[at - 1];
    once(`withdraw:${invite.id}`, async (publish) => {
      let gone = true;
      try {
        await withdraw(invite.id);
        publish(null);
        say(t("members.withdrawn", { name: invite.name }));
      } catch (error) {
        const next = noteFor(error);
        gone = next?.kind === "gone"; // already gone is as good as withdrawn
        publish(next);
      }
      if (gone && keyboardStillIn(scope)) askFocus(neighbour ? { row: `invite:${neighbour}`, key: "resend" } : "add");
    });
  }

  function askRemove(member: ListedMember) {
    setRemoveProblem(null);
    setRemoving(member);
  }

  /** Keep, or Escape. Not while the removal is on its way: its answer decides whether the dialog closes. */
  function closeRemove() {
    if (removeBusy.current) return;
    setRemoving(null);
    setRemoveProblem(null);
  }

  function confirmRemove() {
    const member = removing;
    if (removeBusy.current || !member) return;
    const ids = others.map((other) => other.id);
    const at = ids.indexOf(member.id);
    const neighbour = ids[at + 1] ?? ids[at - 1];
    removeBusy.current = true;
    setRemovePending(true);
    setRemoveProblem(null);
    void (async () => {
      let gone = true;
      try {
        await removeMember(member.id);
      } catch (error) {
        const { reason, message } = memberRefusalOf(error);
        gone = reason === "member_not_found"; // already gone is as good as removed
        if (!gone) setRemoveProblem(reason === "unavailable" ? { kind: "server", message } : { kind: "failed" });
      }
      removeBusy.current = false;
      setRemovePending(false);
      if (!gone) {
        // Refused, and the member may have gone from the list meanwhile (the list was told while this request was out).
        const current = queryClient.getQueryData<ListedMember[]>(memberKeys.list);
        if (current && !current.some((other) => other.id === member.id)) {
          setRemoving(null);
          setRemoveProblem(null);
          askFocus("add");
        }
        return;
      }
      say(t("members.removed", { name: member.name }));
      setRemoving(null);
      askFocus(neighbour ? { row: `member:${neighbour}`, key: "remove" } : "add");
    })();
  }

  const timeZone = me?.household.time_zone ?? "UTC";
  const expiry = (invite: Invite) => {
    const at = new Date(invite.expires_at);
    return at.getTime() <= now
      ? t("members.linkRunOut")
      : t("members.linkGoodUntil", { date: format.longDay(dayIn(timeZone, at)) });
  };

  return (
    <Panel id={headingId} title={t("members.title")}>
      <div ref={panel} tabIndex={-1} className={styles.panel} onFocus={rememberFocus} onBlur={forgetFocus}>
        <p className={rooms.hint}>{t("members.hint")}</p>

        {members.isPending && !membersFailed ? <p className={rooms.hint}>{t("members.loading")}</p> : null}
        {membersFailed ? (
          <EmptyState
            title={t("members.loadFailed")}
            action={
              <RetryKey
                retry={members.refetch}
                fetching={members.isFetching}
                onPress={() => (membersRetryFocus.current = true)}
              />
            }
          />
        ) : null}
        {invitesFailed ? (
          <EmptyState
            title={t("members.invitesLoadFailed")}
            action={
              <RetryKey
                retry={invites.refetch}
                fetching={invites.isFetching}
                onPress={() => (invitesRetryFocus.current = true)}
              />
            }
          />
        ) : null}

        {list && list.length + waiting.length > 0 ? (
          <ul className={rooms.rows}>
            {list.map((member) => {
              const own = member.id === me?.member.id;
              return (
                <li key={member.id} className={rooms.row} data-row={`member:${member.id}`}>
                  <MemberMark name={member.name} colour={member.colour} />
                  <span className={rooms.main}>
                    <span className={rooms.name}>{member.name}</span>
                    {own ? <span className={`${styles.tag} ${styles.dim}`}>{t("members.you")}</span> : null}
                    {member.owner ? (
                      <span className={`${styles.tag} ${styles.role}`}>{t("members.ownerTag")}</span>
                    ) : null}
                  </span>
                  {owner && !own ? (
                    <span className={rooms.keys}>
                      <Button
                        variant="discard"
                        size="sm"
                        data-key="remove"
                        aria-label={t("members.removeName", { name: member.name })}
                        onClick={() => askRemove(member)}
                      >
                        {t("members.removeKey")}
                      </Button>
                    </span>
                  ) : null}
                </li>
              );
            })}
            {waiting.map((invite) => (
              <li key={invite.id} className={`${rooms.row} ${styles.waiting}`} data-row={`invite:${invite.id}`}>
                <MemberMark name={invite.name} />
                <span className={rooms.main}>
                  <span className={rooms.name}>{invite.name}</span>
                  <span className={styles.tag}>{t("members.invitedTag")}</span>
                  <span className={styles.sub}>{invite.email}</span>
                  <span className={styles.sub}>{expiry(invite)}</span>
                </span>
                <span className={rooms.keys}>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-key="resend"
                    aria-disabled={busy.has(`resend:${invite.id}`) || undefined}
                    aria-label={t("members.resendName", { name: invite.name })}
                    onClick={() => sendAgain(invite)}
                  >
                    {t("members.resendKey")}
                  </Button>
                  <Button
                    variant="discard"
                    size="sm"
                    data-key="withdraw"
                    aria-disabled={busy.has(`withdraw:${invite.id}`) || undefined}
                    aria-label={t("members.withdrawName", { name: invite.name })}
                    onClick={(event) => withdrawInvite(invite, event.currentTarget)}
                  >
                    {t("members.withdrawKey")}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        <div role="status" aria-live="polite">
          {note ? (
            <p className={`${rooms.fieldNote} ${rooms.listNote}`}>
              {note.kind === "gone" ? t("members.noteGone") : null}
              {note.kind === "wait" ? t("members.noteWait") : null}
              {note.kind === "dayLimit" ? t("members.noteDayLimit") : null}
              {note.kind === "mailPaused" ? t("members.noteMailPaused") : null}
              {note.kind === "failed" ? t("members.noteFailed") : null}
              {note.kind === "server" ? note.message : null}
            </p>
          ) : null}
        </div>

        {owner ? (
          <AddMemberForm
            say={say}
            nameField={nameField}
            onAdd={() => {
              noteTicket.current += 1;
              setNote(null);
            }}
          />
        ) : null}
      </div>
      {region}

      <Dialog
        open={removing !== null}
        onClose={closeRemove}
        barLabel={t("members.removeBar")}
        title={t("members.removeTitle", { name: removing?.name ?? "" })}
        actions={
          <>
            <Button data-autofocus onClick={closeRemove} aria-disabled={removePending || undefined}>
              {t("members.keepKey")}
            </Button>
            <Button variant="discard" onClick={confirmRemove} aria-disabled={removePending || undefined}>
              {t("members.removeConfirmKey")}
            </Button>
          </>
        }
      >
        <p>{t("members.removeText", { name: removing?.name ?? "" })}</p>
        <div role="status" aria-live="polite">
          {removeProblem ? (
            <p className={rooms.fieldNote}>
              {removeProblem.kind === "server" ? removeProblem.message : t("members.noteFailed")}
            </p>
          ) : null}
        </div>
      </Dialog>
    </Panel>
  );
}

import { useEffect, useId, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  deviceRefusalOf,
  useDevices,
  useRemoveDevice,
  useSignOutOtherDevices,
  type Device,
} from "../../devices/queries";
import { Button } from "../../components/Button/Button";
import { Dialog } from "../../components/Dialog/Dialog";
import { RetryKey, useRecoveredFocus } from "./AgentLimits";
import { AgentNote } from "./AgentNote";
import styles from "./AgentsPanel.module.css";
import members from "./MembersPanel.module.css";
import rooms from "./RoomsPanel.module.css";
import { Panel } from "./Panel";
import { useAnnouncer } from "./useAnnouncer";
import { useDayLabel } from "./useDayLabel";
import devicesStyles from "./DevicesPanel.module.css";

/**
 * What a device is called, in words: "Firefox on Mac". When only one half is known it is that half ("Firefox", "A browser
 * on Mac"), and when neither is, "A browser". The keys are written out one by one, never built from the enum's word, so
 * that the catalogue check sees each is used.
 */
function deviceName(t: TFunction, device: Pick<Device, "browser" | "system">): string {
  const browsers: Record<string, string> = {
    firefox: t("devices.browser.firefox"),
    chrome: t("devices.browser.chrome"),
    safari: t("devices.browser.safari"),
    edge: t("devices.browser.edge"),
  };
  const systems: Record<string, string> = {
    windows: t("devices.system.windows"),
    mac: t("devices.system.mac"),
    linux: t("devices.system.linux"),
    android: t("devices.system.android"),
    ios: t("devices.system.ios"),
  };
  const browser = browsers[device.browser];
  const system = systems[device.system];
  if (browser && system) return t("devices.name.both", { browser, system });
  if (browser) return t("devices.name.browserOnly", { browser });
  if (system) return t("devices.name.systemOnly", { system });
  return t("devices.name.unknown");
}

/**
 * The Devices panel: where the member is signed in and which devices are remembered for them, the same list. Only their
 * own. Every line but this device's has a "Remove" key, with a confirmation that names the device. Nothing here counts,
 * compares or hints at tries, waits or pauses: the API sends none.
 */
export function DevicesPanel() {
  const { t } = useTranslation();
  const headingId = useId();
  const devices = useDevices();
  const remove = useRemoveDevice();
  const signOutOthers = useSignOutOtherDevices();
  const { say, region } = useAnnouncer();
  const day = useDayLabel("dayMonth");
  const list = devices.data;
  // A read that failed and is being tried again is "pending" once more; the error view stays, with its key, until it lands.
  const failed = devices.isError || devices.errorUpdateCount > 0;
  const section = useRef<HTMLDivElement>(null);
  const [removing, setRemoving] = useState<Device | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  // "Signed out everywhere else." says there is no other device: when one appears (it signed in after), the line goes.
  const others = list ? list.filter((device) => !device.current).length : 0;
  const [seenOthers, setSeenOthers] = useState(others);
  if (others !== seenOthers) {
    setSeenOthers(others);
    if (others > seenOthers) setResult(null);
  }
  const recovered = useRecoveredFocus(list !== undefined, section);
  /** The device whose key the keyboard was on (or whose dialog was open), and the keys around it, in order. */
  const rescue = useRef<{ id: string; order: string[] } | null>(null);
  const remember = (id: string) => {
    rescue.current = { id, order: (list ?? []).filter((device) => !device.current).map((device) => device.id) };
  };

  // The dialog asks only about a device that is still there and is not this one: one removed elsewhere leaves nothing to ask.
  const asking =
    removing !== null && !(list && !list.some((device) => device.id === removing.id && !device.current))
      ? removing
      : null;

  // After a removal the device's key goes once the list has been read again: focus must not fall to the page then.
  useEffect(() => {
    const was = rescue.current;
    if (!was || asking) return;
    const row = section.current?.querySelector(`[data-row="device:${was.id}"]`);
    const active = document.activeElement;
    const onRow = !!row && !!active && row.contains(active);
    if (row?.querySelector("[data-key=remove]") && (onRow || active === document.body)) return; // not read again yet
    rescue.current = null;
    if (active && active !== document.body && active.isConnected) return; // the keyboard went somewhere that still exists
    const at = was.order.indexOf(was.id);
    const near = [...was.order.slice(at + 1), ...was.order.slice(0, Math.max(at, 0)).reverse()];
    let next: HTMLElement | null | undefined = null;
    for (const id of near) {
      next = section.current?.querySelector<HTMLElement>(`[data-row="device:${id}"] [data-key="remove"]`);
      if (next) break;
    }
    (next ?? section.current)?.focus();
  });

  function close() {
    if (busy.current) return;
    setRemoving(null);
    setLeaving(false);
    setProblem(null);
  }

  /** Signs out every other device. The key and the dialog share the one guard with Remove: one press, one request. */
  function confirmLeaving() {
    if (busy.current || !leaving) return;
    busy.current = true;
    setPending(true);
    setProblem(null);
    setNote(null);
    setResult(null);
    void (async () => {
      let ok = true;
      try {
        await signOutOthers();
      } catch (error) {
        ok = false;
        setProblem(deviceRefusalOf(error).message || t("devices.noteFailed"));
      }
      busy.current = false;
      setPending(false);
      if (!ok) return;
      setLeaving(false);
      setResult(t("devices.signedOutOthers"));
      say(t("devices.signedOutOthers"));
    })();
  }

  function confirm() {
    const device = removing;
    if (busy.current || !device) return;
    remember(device.id);
    busy.current = true;
    setPending(true);
    setProblem(null);
    setNote(null);
    setResult(null);
    void (async () => {
      let done = true;
      let isCurrent = false;
      try {
        await remove(device.id);
      } catch (error) {
        const { reason, message } = deviceRefusalOf(error);
        // Already gone is as good as removed. The device the request came from has no such key: the list is read again,
        // and the server's own words say why, under the list.
        done = reason === "device_not_found" || reason === "current_device";
        isCurrent = reason === "current_device";
        if (isCurrent) setNote(message || t("devices.noteFailed"));
        else if (!done) setProblem(message || t("devices.noteFailed"));
      }
      busy.current = false;
      setPending(false);
      if (!done) return;
      if (!isCurrent) say(t("devices.removedSaid", { name: deviceName(t, device) }));
      setRemoving(null);
    })();
  }

  // The day and the month never come apart at the end of a line ("13" alone, then "décembre"): the spaces inside the date
  // do not break, and neither does the one the catalogue puts before it.
  const lastDay = (moment: string) => day(moment).replace(/ /g, "\u00a0");
  const lastUsed = (moment: string) => t("devices.lastUsed", { date: lastDay(moment) });

  return (
    <Panel id={headingId} title={t("devices.title")}>
      <div
        ref={section}
        tabIndex={-1}
        className={`${styles.section} ${styles.first}`}
        aria-busy={devices.isPending || undefined}
      >
        {!list && !failed ? <p className={styles.lead}>{t("devices.loading")}</p> : null}
        {!list && failed ? (
          <>
            <p className={styles.lead}>{t("devices.loadFailed")}</p>
            <div className={styles.keyRow}>
              <RetryKey retry={devices.refetch} label={t("devices.retry")} onPress={recovered} />
            </div>
          </>
        ) : null}

        {list && list.length > 0 ? (
          <ul className={rooms.rows}>
            {list.map((device) => {
              const name = deviceName(t, device);
              return (
                <li key={device.id} className={rooms.row} data-row={`device:${device.id}`}>
                  <span className={`${rooms.main} ${styles.tokenMain}`}>
                    <span className={rooms.name}>{name}</span>
                    {device.current ? (
                      <span className={`${members.tag} ${members.role}`}>{t("devices.thisDevice")}</span>
                    ) : null}
                    <span className={`${members.tag} ${device.signed_in ? "" : members.dim}`}>
                      {device.signed_in ? t("devices.signedIn") : t("devices.notSignedIn")}
                    </span>
                    <span className={members.sub}>{lastUsed(device.last_used_at)}</span>
                  </span>
                  {device.current ? null : (
                    <span className={rooms.keys}>
                      <Button
                        variant="discard"
                        size="sm"
                        data-key="remove"
                        onFocus={() => remember(device.id)}
                        aria-label={t("devices.removeName", { name, date: day(device.last_used_at) })}
                        onClick={() => {
                          setProblem(null);
                          setNote(null);
                          setRemoving(device);
                          remember(device.id); // if the device goes while the dialog is open, focus is not left on a key that is gone
                        }}
                      >
                        {t("devices.removeKey")}
                      </Button>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}

        <div className={devicesStyles.foot}>
          {list ? <p className={devicesStyles.note}>{t("devices.ninety")}</p> : null}
          <div className={`${styles.keyRow} ${devicesStyles.keys}`}>
            <Button
              size="sm"
              data-key="sign-out-others"
              onClick={() => {
                setProblem(null);
                setNote(null);
                setResult(null);
                setLeaving(true);
              }}
            >
              {t("devices.signOutOthersKey")}
            </Button>
          </div>
          <AgentNote text={note} />
          {result ? <p className={`${devicesStyles.note} ${devicesStyles.result}`}>{result}</p> : null}
        </div>
      </div>

      <Dialog
        open={asking !== null}
        onClose={close}
        barLabel={t("devices.removeBar")}
        title={t("devices.removeTitle", { name: asking ? deviceName(t, asking) : "" })}
        actions={
          <>
            <Button data-autofocus onClick={close} aria-disabled={pending || undefined}>
              {t("devices.keepKey")}
            </Button>
            <Button variant="discard" onClick={confirm} aria-disabled={pending || undefined}>
              {t("devices.removeConfirmKey")}
            </Button>
          </>
        }
      >
        {asking ? <p>{t("devices.removeWhen", { date: lastDay(asking.last_used_at) })}</p> : null}
        <p>{t("devices.removeText")}</p>
        <AgentNote text={problem} />
      </Dialog>
      <Dialog
        open={leaving}
        onClose={close}
        barLabel={t("devices.signOutOthersKey")}
        title={t("devices.signOutOthersTitle")}
        actions={
          <>
            <Button data-autofocus onClick={close} aria-disabled={pending || undefined}>
              {t("devices.signOutOthersKeep")}
            </Button>
            <Button variant="discard" onClick={confirmLeaving} aria-disabled={pending || undefined}>
              {t("devices.signOutOthersKey")}
            </Button>
          </>
        }
      >
        <p>{t("devices.signOutOthersText")}</p>
        <AgentNote text={problem} />
      </Dialog>
      {region}
    </Panel>
  );
}

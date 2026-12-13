import { useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Trans, useTranslation } from "react-i18next";
import { ServerMessage } from "../../api/serverMessage";
import { useAgentSettings } from "../../agents/queries";
import { Button } from "../../components/Button/Button";
import { Dialog } from "../../components/Dialog/Dialog";
import { TimeZonePicker, TimeZoneRow } from "../../components/TimeZone/TimeZone";
import { useMe, useSaveTimeZone } from "../../session/queries";
import { canonicalTimeZone, timeZoneChoices, zoneCity } from "../CreateHousehold/timeZones";
import { AgentLimits } from "./AgentLimits";
import { AgentNote } from "./AgentNote";
import { Panel } from "./Panel";
import { useAnnouncer } from "./useAnnouncer";
import agents from "./AgentsPanel.module.css";

const zoneId = "household-zone";
const zonePickerId = "household-zone-picker";

/**
 * The household's time zone: a line for everyone and, for the owner, a "Change" key that opens the create-household
 * screen's picker. Saving asks once; choosing the zone the household already has closes the picker and asks nothing.
 */
function TimeZoneSection({ say }: { say: (text: string) => void }) {
  const { t } = useTranslation();
  const me = useMe().data;
  const owner = me?.member.owner === true;
  const current = canonicalTimeZone(me?.household.time_zone ?? "UTC");
  const save = useSaveTimeZone();
  const key = useRef<HTMLButtonElement>(null);
  const keyWanted = useRef(false);
  const saving = useRef(false);
  const noteId = useId();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState(current);
  const [asking, setAsking] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const zones = useMemo(() => timeZoneChoices(chosen), [chosen]);

  // After the picker or the dialog is gone, the keyboard goes back to the "Change" key (once the screen has been redrawn).
  useEffect(() => {
    if (!keyWanted.current) return;
    keyWanted.current = false;
    key.current?.focus();
  });

  function openPicker() {
    setChosen(current);
    setProblem(null);
    flushSync(() => setOpen(true));
    document.getElementById(zoneId)?.focus();
  }
  function closePicker() {
    keyWanted.current = true;
    setOpen(false);
    setProblem(null);
    setAsking(null);
  }

  function ask() {
    setProblem(null);
    if (canonicalTimeZone(chosen) === current) {
      closePicker();
      return;
    }
    setAsking(chosen);
  }

  function confirm() {
    if (saving.current || asking === null) return;
    const zone = asking;
    saving.current = true;
    setPending(true);
    void (async () => {
      try {
        await save(zone);
        say(t("household.changed", { zone: zoneCity(zone) }));
        closePicker();
      } catch (error) {
        setAsking(null);
        setProblem(
          error instanceof ServerMessage && error.status < 500 && error.message
            ? error.message
            : t("household.noteFailed"),
        );
      } finally {
        saving.current = false;
        setPending(false);
      }
    })();
  }

  return (
    <div className={agents.section + " " + agents.first}>
      <TimeZoneRow
        line={<Trans i18nKey="household.zoneLine" values={{ zone: zoneCity(current) }} components={{ b: <b /> }} />}
      >
        {owner ? (
          <Button
            ref={key}
            size="sm"
            aria-label={t("screens.create.zoneChangeName")}
            aria-expanded={open}
            aria-controls={zonePickerId}
            onClick={() => (open ? closePicker() : openPicker())}
          >
            {t("screens.create.zoneChange")}
          </Button>
        ) : null}
      </TimeZoneRow>
      {owner && open ? (
        // Escape in the picker closes it and puts the keyboard back on "Change" (the dialog has its own Escape).
        <div
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.stopPropagation();
            closePicker();
          }}
        >
          <TimeZonePicker
            id={zoneId}
            pickerId={zonePickerId}
            label={t("screens.create.zoneLabel")}
            value={chosen}
            onChange={setChosen}
            zones={zones}
            aria-describedby={problem ? noteId : undefined}
          >
            <div className={agents.keyRow}>
              <Button variant="primary" size="sm" onClick={ask}>
                {t("household.saveKey")}
              </Button>
              <Button size="sm" onClick={closePicker}>
                {t("household.cancelKey")}
              </Button>
            </div>
          </TimeZonePicker>
        </div>
      ) : null}
      <AgentNote id={noteId} text={problem} />

      <Dialog
        open={owner && asking !== null}
        onClose={() => {
          if (!saving.current) setAsking(null);
        }}
        barLabel={t("household.confirmBar")}
        title={t("household.confirmTitle", { zone: zoneCity(asking ?? current) })}
        actions={
          <>
            <Button
              data-autofocus
              aria-disabled={pending || undefined}
              onClick={() => !saving.current && setAsking(null)}
            >
              {t("household.keepKey", { zone: zoneCity(current) })}
            </Button>
            <Button variant="primary" aria-disabled={pending || undefined} onClick={confirm}>
              {t("household.confirmKey")}
            </Button>
          </>
        }
      >
        <p>{t("household.confirmText", { zone: zoneCity(asking ?? current) })}</p>
      </Dialog>
    </div>
  );
}

/**
 * The Household panel: what belongs to the household as a whole. The time zone, then what agents may do. The owner has
 * the controls; every other member reads the same facts in words, with no control and nothing dimmed.
 */
export function HouseholdPanel() {
  const { t } = useTranslation();
  const headingId = useId();
  const owner = useMe().data?.member.owner === true;
  const settings = useAgentSettings();
  const { say, region } = useAnnouncer();
  return (
    <Panel id={headingId} title={t("household.title")}>
      <TimeZoneSection say={say} />
      <AgentLimits settings={settings} owner={owner} say={say} />
      {region}
    </Panel>
  );
}

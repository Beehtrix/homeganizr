import { useId } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "../../components/Button/Button";
import { useMe, useSessionEpoch, useSignOut } from "../../session/queries";
import { LanguageControl } from "../../shell/LanguageControl";
import { PageHead } from "../../shell/PageHead";
import { AgentsPanel } from "./AgentsPanel";
import { DevicesPanel } from "./DevicesPanel";
import { HouseholdPanel } from "./HouseholdPanel";
import { TimeFormatPanel } from "./TimeFormatPanel";
import { Panel } from "./Panel";
import { MembersPanel } from "./MembersPanel";
import { RoomsPanel } from "./RoomsPanel";
import styles from "./HouseScreen.module.css";

/**
 * House. Its panels come in the owner's order: Rooms, Members, Household, Language, Time format, Agents, Devices. It ends with who is signed in and
 * Sign out, which is how the phone signs out (the rail has the key on the computer).
 */
export function HouseScreen() {
  const { t } = useTranslation();
  const languageId = useId();
  const member = useMe().data?.member;
  const signOut = useSignOut();
  const epoch = useSessionEpoch();
  return (
    <>
      <PageHead eyebrow={t("screens.house.eyebrow")} title={t("screens.house.title")} sub={t("screens.house.sub")} />
      <div className={styles.house}>
        <RoomsPanel />
        <MembersPanel />
        {member ? <HouseholdPanel key={`household:${member.id}:${epoch}`} /> : null}
        <Panel id={languageId} title={t("language.title")}>
          <p className={styles.note}>{t("language.noteMember")}</p>
          <LanguageControl />
        </Panel>
        {member ? <TimeFormatPanel key={member.id} member={member} /> : null}
        {member ? <AgentsPanel key={`${member.id}:${epoch}`} /> : null}
        {member ? <DevicesPanel key={`devices:${member.id}:${epoch}`} /> : null}
      </div>
      {member ? (
        <div className={styles.foot}>
          <span className={styles.signedIn}>
            <Trans i18nKey="screens.house.signedIn" values={{ name: member.name }} components={{ b: <b /> }} />
          </span>
          <Button
            size="sm"
            aria-disabled={signOut.isPending || undefined}
            onClick={() => {
              if (!signOut.isPending) signOut.mutate();
            }}
          >
            {t("shell.signOut")}
          </Button>
        </div>
      ) : null}
    </>
  );
}

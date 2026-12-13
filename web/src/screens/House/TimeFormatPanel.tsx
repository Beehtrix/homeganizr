import { useId } from "react";
import { useTranslation } from "react-i18next";
import { isExpectedRefusal, ServerMessage } from "../../api/serverMessage";
import { SegmentedControl } from "../../components/SegmentedControl/SegmentedControl";
import { useFormat } from "../../i18n/format";
import { useSaveTimeFormat, type Me } from "../../session/queries";
import { Panel } from "./Panel";
import styles from "./HouseScreen.module.css";

export function TimeFormatPanel({ member }: { member: Me["member"] }) {
  const { t } = useTranslation();
  const format = useFormat();
  const id = useId();
  const noteId = useId();
  const save = useSaveTimeFormat(member.id);
  const problem =
    save.error instanceof ServerMessage && isExpectedRefusal(save.error) ? save.error.message : t("timeFormat.failed");

  const options = [
    { value: "h12", label: t("timeFormat.h12"), example: format.time("20:00", "h12") },
    { value: "h24", label: t("timeFormat.h24"), example: format.time("20:00", "h24") },
  ];

  return (
    <Panel id={id} title={t("timeFormat.title")}>
      <p className={styles.note}>{t("timeFormat.note")}</p>
      <SegmentedControl
        hideLegend
        legend={t("timeFormat.title")}
        name="time-format"
        value={member.time_format}
        reselect={member.chosen_time_format === undefined}
        busy={save.isPending}
        describedBy={save.isError ? noteId : undefined}
        onChange={(value) => {
          if (value === "h12" || value === "h24") save.choose(value);
        }}
        options={options}
      />
      <div role="status">
        {save.isError ? (
          <p id={noteId} className={styles.note}>
            {problem}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/gen/schema";
import { Chip } from "../../components/Chip/Chip";
import { useFormat } from "../../i18n/format";
import type { HouseholdMember } from "../../members/queries";
import { Panel } from "../House/Panel";
import styles from "./EditorScreen.module.css";

export type TaskCompletion = components["schemas"]["TaskCompletion"];

export function EditorHistory({ completions, members }: { completions: TaskCompletion[]; members: HouseholdMember[] }) {
  const id = useId();
  const { t } = useTranslation();
  const format = useFormat();
  return (
    <Panel id={id} title={t("screens.editor.historyPanel")}>
      {completions.length === 0 ? (
        <p className={styles.hint}>{t("screens.editor.historyEmpty")}</p>
      ) : (
        <ul className={styles.history} role="list">
          {completions.map(({ date, member_id }, index) => {
            // Rows have no id: a day, a person and which of that pair it is keep a row itself when another is added above it.
            const sameBefore = completions
              .slice(0, index)
              .filter((other) => other.date === date && other.member_id === member_id).length;
            const member = members.find(({ id }) => id === member_id);
            return (
              <li key={`${date}:${member_id ?? "former"}:${sameBefore}`} className={styles.historyRow}>
                <time dateTime={date}>
                  <span aria-hidden="true">{format.shortDayWithYear(date)}</span>
                  <span className="sr-only">{format.longDay(date)}</span>
                </time>
                {member ? (
                  <Chip variant="person" name={member.name} color={member.colour} />
                ) : (
                  <span className={styles.hint}>{t("screens.editor.formerMember")}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

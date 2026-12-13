import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ServerMessage } from "../../api/serverMessage";
import { useSchedulePreview, type MissPolicy, type Schedule } from "../../schedule/queries";
import { useFormat } from "../../i18n/format";
import { Label } from "../Type/Type";
import styles from "./SchedulePlain.module.css";

export type { Schedule };

export type SchedulePlainProps = {
  schedule: Schedule;
  /** The task being edited, so that the dates are the ones saving would give. */
  taskId?: string;
  /** What happens when the day passes, so that the dates take it into account. */
  missPolicy?: MissPolicy;
  timeOfDay?: string;
  /** The household's calendar day. */
  today?: string;
  /** Facts the editor adds under a dashed rule (the person, the room, what happens if the day passes). */
  children?: ReactNode;
};

/** The box and its label, around whatever it says. */
function Frame({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className={styles.plain}>
      <Label as="p" tint="magenta" className={styles.label}>
        {t("schedulePlain.label")}
      </Label>
      {children}
      {extra ? <div className={styles.extra}>{extra}</div> : null}
    </div>
  );
}

/**
 * "In plain words": the sentence, its secondary note and the next dates, for a schedule.
 * `children` are facts the editor adds under a dashed rule (the person and the room). The editor shows it beside the fields; the text comes from the server, in the current language.
 */
export function SchedulePlain({ schedule, taskId, missPolicy, timeOfDay, today, children }: SchedulePlainProps) {
  const preview = useSchedulePreview(schedule, taskId, missPolicy, timeOfDay, today);
  return (
    <SchedulePlainResult preview={preview} today={today}>
      {children}
    </SchedulePlainResult>
  );
}

export function SchedulePlainResult({
  preview: { data, error, isPending },
  today,
  fieldRefusal,
  children,
}: {
  preview: ReturnType<typeof useSchedulePreview>;
  today?: string;
  fieldRefusal?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const format = useFormat();
  // The server's own message when it gave one; otherwise (unreachable, or no answer) our plain sentence.
  const problem = error instanceof ServerMessage ? error.message : t("schedulePlain.unavailable");

  return (
    <Frame extra={children}>
      <div aria-live="polite" aria-atomic="true">
        {isPending ? (
          <p className={styles.dim}>{t("schedulePlain.loading")}</p>
        ) : error ? (
          // The field's own note says it and is announced; the box repeats it, silently, so that it is not empty.
          fieldRefusal ? (
            <p className={styles.dim} aria-hidden="true">
              {problem}
            </p>
          ) : (
            <p className={styles.problem}>{problem}</p>
          )
        ) : data ? (
          <>
            <p className={styles.sentence}>{data.sentence}</p>
            {data.note && <p className={styles.note}>{data.note}</p>}
          </>
        ) : null}
      </div>
      {!error && data && data.nextDates.length > 0 && (
        <div className={styles.preview}>
          <Label as="p">{t("schedulePlain.nextDates")}</Label>
          <ol className={styles.list}>
            {data.nextDates.map((day) => (
              <li key={day} className={styles.item} aria-current={day === today ? "date" : undefined}>
                <span className={styles.weekday} aria-hidden="true">
                  {format.weekdayShort(day)}
                </span>
                <span>
                  <time dateTime={day}>
                    <span aria-hidden="true">{format.shortDayMonthYear(day)}</span>
                    <span className="sr-only">{format.longDay(day)}</span>
                  </time>
                  {day === today ? <span className={styles.today}>{t("schedulePlain.today")}</span> : null}
                </span>
              </li>
            ))}
          </ol>
          {data.kind === "afterCompletion" ? (
            <p className={styles.more}>
              {data.nextDates.length < 3 ? t("schedulePlain.thenEnds") : t("schedulePlain.afterAssumption")}
            </p>
          ) : data.kind === "calendar" && data.nextDates.length < 3 ? (
            <p className={styles.more}>{t("schedulePlain.thenEnds")}</p>
          ) : null}
        </div>
      )}
      {!error && data && data.nextDates.length === 0 && data.kind === "calendar" ? (
        <div className={styles.preview}>
          <Label as="p">{t("schedulePlain.nextDates")}</Label>
          <p className={styles.more}>{t("schedulePlain.noDatesLeft")}</p>
        </div>
      ) : null}
    </Frame>
  );
}

/**
 * The box while nothing can be asked yet: it says what is missing, in the same place as the answer would be, and
 * sends no request.
 */
export function SchedulePlainWaiting({
  sentence,
  dates,
  children,
}: {
  sentence: string;
  dates: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <Frame extra={children}>
      <div aria-live="polite" aria-atomic="true">
        <p className={styles.sentence}>{sentence}</p>
      </div>
      <div className={styles.preview}>
        <Label as="p">{t("schedulePlain.nextDates")}</Label>
        <p className={styles.more}>{dates}</p>
      </div>
    </Frame>
  );
}

/**
 * The box while the rule is incomplete: it stays where it is and says what to fill in, instead of leaving the panel.
 * `echo` marks a hint that repeats a note at a field, which is announced there and so is not announced twice.
 */
export function SchedulePlainHint({ hint, echo, children }: { hint: string; echo?: boolean; children?: ReactNode }) {
  return (
    <Frame extra={children}>
      <p className={styles.dim} aria-hidden={echo ? "true" : undefined}>
        {hint}
      </p>
    </Frame>
  );
}

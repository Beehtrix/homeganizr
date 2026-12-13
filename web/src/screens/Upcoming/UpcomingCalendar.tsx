import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Heading, Label } from "../../components/Type/Type";
import { addDays, dayOfMonth, daysBetween, mondayOf } from "../../lib/days";
import { useFormat } from "../../i18n/format";
import styles from "./UpcomingCalendar.module.css";

export type UpcomingCalendarProps = {
  /** The household's day, and the last day of the window. */
  today: string;
  to: string;
  /** The dates that have something planned. */
  planned: ReadonlySet<string>;
  /** Moves the list, and the keyboard, to that date. */
  onJump: (date: string) => void;
  /** Where today's key goes: Now, with the filter the member is looking through. */
  todayTo?: string;
};

/**
 * The weeks the screen covers, Monday to Sunday, from the week of today to the week of the last day. Computer only (the
 * phone hides it). A day with something planned is a raised key that jumps to its date; today is lit and opens Now; any
 * other day in the window is plain text that says nothing is planned; a day before today or after the window is dim and
 * says nothing at all. The first day of a month carries its month, so the grid reads without a month title.
 */
export function UpcomingCalendar({ today, to, planned, onJump, todayTo = "/now" }: UpcomingCalendarProps) {
  const { t } = useTranslation();
  const format = useFormat();
  const titleId = useId();
  const first = mondayOf(today);
  const weeks = Math.floor(daysBetween(first, to) / 7) + 1;
  const days = Array.from({ length: weeks * 7 }, (_, at) => addDays(first, at));

  function cell(day: string) {
    const number = dayOfMonth(day);
    // The month on the first day of one, so that the grid needs no month title.
    const mark =
      number === 1 ? (
        <span className={styles.month} aria-hidden="true">
          {format.monthShort(day)}
        </span>
      ) : null;
    const full = format.longDay(day);
    if (day < today || day > to) {
      return (
        <span key={day} className={`${styles.day} ${styles.out}`} aria-hidden="true">
          {mark}
          {number}
        </span>
      );
    }
    if (day === today) {
      return (
        <Link key={day} to={todayTo} className={`${styles.day} ${styles.today}`}>
          <span className="sr-only">
            {t("screens.upcoming.calendarToday", { date: format.weekdayDayMonth(day, today) })}
          </span>
          <span aria-hidden="true">
            {mark}
            {number}
          </span>
        </Link>
      );
    }
    if (planned.has(day)) {
      return (
        <button key={day} type="button" className={`${styles.day} ${styles.key}`} onClick={() => onJump(day)}>
          <span className="sr-only">{full}</span>
          <span aria-hidden="true">
            {mark}
            {number}
          </span>
        </button>
      );
    }
    return (
      <span key={day} className={styles.day}>
        <span className="sr-only">{t("screens.upcoming.calendarNothing", { date: full })}</span>
        <span aria-hidden="true">
          {mark}
          {number}
        </span>
      </span>
    );
  }

  return (
    <nav className={styles.cal} aria-labelledby={titleId}>
      <div className={styles.head}>
        {/* A peer of the date headings (level 2, under the page's own), drawn at the size of a card's title. */}
        <Heading look="h3" as="h2" id={titleId}>
          {t("screens.upcoming.calendarTitle")}
        </Heading>
        <Label>
          {t("screens.upcoming.calendarRange", {
            from: format.dayMonthShort(first),
            to: format.dayMonthShort(addDays(first, weeks * 7 - 1)),
          })}
        </Label>
      </div>
      <div className={styles.grid}>
        {[0, 1, 2, 3, 4, 5, 6].map((index) => (
          <Label key={index} className={styles.dow} as="span">
            <span aria-hidden="true">{format.weekdayKey(index)}</span>
          </Label>
        ))}
        {days.map(cell)}
      </div>
      <p className={styles.note}>{t("screens.upcoming.calendarNote")}</p>
    </nav>
  );
}

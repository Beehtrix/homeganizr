import { useTranslation } from "react-i18next";
import { useFormat } from "../i18n/format";
import type { NowEntry } from "./queries";
import { weekdays } from "./taskDraft";

type Schedule = NowEntry["schedule"];
export type AfterCompletion = Extract<Schedule, { kind: "afterCompletion" }>;
export type Calendar = Extract<Schedule, { kind: "calendar" }>;

/**
 * The words a row writes for a task's schedule, shared by Now and Upcoming so that a task reads the same on both.
 * Every function returns one whole message per pattern, never pieces glued together.
 */
export function useScheduleWords() {
  const { t } = useTranslation();
  const format = useFormat();

  /** "Every 2 weeks after it's done", with "Since Sat 28 Nov · " before it when a date is given. */
  function afterCompletion({ every: count, unit }: AfterCompletion, since?: string) {
    if (since) {
      return unit === "days"
        ? t("screens.now.metaSinceEveryDays", { count, date: since })
        : unit === "weeks"
          ? t("screens.now.metaSinceEveryWeeks", { count, date: since })
          : unit === "months"
            ? t("screens.now.metaSinceEveryMonths", { count, date: since })
            : t("screens.now.metaSinceEveryYears", { count, date: since });
    }
    return unit === "days"
      ? t("screens.now.metaEveryDays", { count })
      : unit === "weeks"
        ? t("screens.now.metaEveryWeeks", { count })
        : unit === "months"
          ? t("screens.now.metaEveryMonths", { count })
          : t("screens.now.metaEveryYears", { count });
  }

  /** "every 3 months", "the 2nd, every 6 months": the rule of a calendar task, as a whole message per pattern. */
  function rule({ rule }: Calendar) {
    const count = rule.every;
    if (rule.pattern === "interval") {
      return rule.unit === "days"
        ? t("screens.now.metaCalEveryDays", { count })
        : rule.unit === "weeks"
          ? t("screens.now.metaCalEveryWeeks", { count })
          : rule.unit === "months"
            ? t("screens.now.metaCalEveryMonths", { count })
            : t("screens.now.metaCalEveryYears", { count });
    }
    if (rule.pattern === "weekdays") {
      const names = weekdays
        .filter((day) => rule.weekdays.includes(day))
        .map((day) => format.weekdayAt(weekdays.indexOf(day)));
      return t("screens.now.metaCalWeekdays", { count, weekdays: format.list(names) });
    }
    if (rule.pattern === "dayOfMonth") return t("screens.now.metaCalDay", { count, day: format.dayOrdinal(rule.day) });
    const nth =
      rule.ordinal === "first"
        ? t("calendar.ordinalFirst")
        : rule.ordinal === "second"
          ? t("calendar.ordinalSecond")
          : rule.ordinal === "third"
            ? t("calendar.ordinalThird")
            : rule.ordinal === "fourth"
              ? t("calendar.ordinalFourth")
              : t("calendar.ordinalLast");
    return t("screens.now.metaCalNth", { count, nth, weekday: format.weekdayAt(weekdays.indexOf(rule.weekday)) });
  }

  /** The rule with its first letter capital ("Every 2 weeks"), or after "Since" and a date, as it is. */
  function calendar(schedule: Calendar, since?: string) {
    const words = rule(schedule);
    return since ? t("screens.now.metaSinceCalendar", { date: since, rule: words }) : format.upperFirst(words);
  }

  return { afterCompletion, calendar };
}

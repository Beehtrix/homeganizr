import { useFormat } from "../../i18n/format";
import { useMe } from "../../session/queries";
import { dayIn } from "./MembersPanel";

/**
 * Writes a moment the server sent ("2026-12-13T09:00:00Z") as a day in the member's language, on the household's calendar
 * (the year shows only when it is not this one). The default is the short form with the weekday ("Sat 12 Dec"); `"dayMonth"`
 * is the day and the month in full, without a weekday ("12 December").
 */
export function useDayLabel(style: "short" | "dayMonth" = "short"): (moment: string) => string {
  const format = useFormat();
  const timeZone = useMe().data?.household.time_zone ?? "UTC";
  return (moment) =>
    format[style === "short" ? "shortDay" : "dayMonth"](dayIn(timeZone, new Date(moment)), dayIn(timeZone, new Date()));
}

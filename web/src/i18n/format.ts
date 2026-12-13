import { useMemo } from "react";
import type { components } from "../api/gen/schema";
import { i18n, useLanguage, type Language } from "./index";

/**
 * Dates and numbers, in a language. Components never format by hand: they ask here, so a French date reads
 * as a French date. Backed by the browser's Intl.
 */

/**
 * Dates. Intl supplies the weekday and month names and the numbers; the arrangement of the parts is written here,
 * per language, so it reads exactly as the server writes it ("Saturday 12 December 2026", "dimanche 1er mars 2026",
 * "sábado 12 de diciembre de 2026"). Intl's own arrangement differs (US order in English, "1 mars", a comma after
 * the Spanish weekday). The table is typed on Language, so adding a language without its dates fails to compile.
 */
type DateParts = { weekday: string; day: string; month: string; year: string };

const dateLayouts: Record<
  Language,
  {
    locale: string;
    day: (day: number) => string;
    dayOrdinal: (day: number) => string;
    long: (p: DateParts) => string;
    short: (p: DateParts) => string;
    shortWithYear: (p: DateParts) => string;
    dayMonth: (p: DateParts) => string;
    dayMonthYear: (p: DateParts) => string;
  }
> = {
  // en-US supplies the names: it abbreviates every month to three letters ("Sep"), as the mockups do.
  en: {
    locale: "en-US",
    day: String,
    dayOrdinal: (day) =>
      `${day}${day % 100 >= 11 && day % 100 <= 13 ? "th" : (({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[day % 10] ?? "th")}`,
    long: (p) => `${p.weekday} ${p.day} ${p.month} ${p.year}`,
    short: (p) => `${p.weekday} ${p.day} ${p.month}`,
    shortWithYear: (p) => `${p.weekday} ${p.day} ${p.month} ${p.year}`,
    dayMonth: (p) => `${p.day} ${p.month}`,
    dayMonthYear: (p) => `${p.day} ${p.month} ${p.year}`,
  },
  fr: {
    locale: "fr",
    day: (day) => (day === 1 ? "1er" : String(day)),
    dayOrdinal: (day) => (day === 1 ? "1er" : String(day)),
    long: (p) => `${p.weekday} ${p.day} ${p.month} ${p.year}`,
    short: (p) => `${p.weekday} ${p.day} ${p.month}`,
    shortWithYear: (p) => `${p.weekday} ${p.day} ${p.month} ${p.year}`,
    dayMonth: (p) => `${p.day} ${p.month}`,
    dayMonthYear: (p) => `${p.day} ${p.month} ${p.year}`,
  },
  es: {
    locale: "es",
    day: String,
    dayOrdinal: String,
    long: (p) => `${p.weekday} ${p.day} de ${p.month} de ${p.year}`,
    short: (p) => `${p.weekday} ${p.day} ${p.month}`,
    shortWithYear: (p) => `${p.weekday} ${p.day} ${p.month} ${p.year}`,
    dayMonth: (p) => `${p.day} de ${p.month}`,
    dayMonthYear: (p) => `${p.day} de ${p.month} de ${p.year}`,
  },
};

const namesLong: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long", year: "numeric" };
const namesShort: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", year: "numeric" };
const weekday: Intl.DateTimeFormatOptions = { weekday: "long" };
const monthsLong: Intl.DateTimeFormatOptions = { day: "numeric", month: "long", year: "numeric" };
const monthsShort: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" };

/**
 * Which clock a Date is read on. "local" is a moment on the device, read in the device's time zone. "utc" is a calendar
 * day (see `calendarDay`): its midnight in UTC, read in UTC, so that no time zone shifts it, not even one that skipped
 * that day.
 */
export type Zone = "local" | "utc";

const dateFormats = new Map<string, Intl.DateTimeFormat>();
function dateFormat(language: Language, name: string, options: Intl.DateTimeFormatOptions, zone: Zone = "local") {
  const key = `${language}:${name}:${zone}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(
      dateLayouts[language].locale,
      zone === "utc" ? { ...options, timeZone: "UTC" } : options,
    );
    dateFormats.set(key, format);
  }
  return format;
}

const yearIn = (date: Date, zone: Zone) => (zone === "utc" ? date.getUTCFullYear() : date.getFullYear());

function dateParts(
  language: Language,
  name: string,
  options: Intl.DateTimeFormatOptions,
  date: Date,
  zone: Zone,
): DateParts {
  const found: Record<string, string> = {};
  for (const part of dateFormat(language, name, options, zone).formatToParts(date)) found[part.type] = part.value;
  return {
    weekday: found.weekday ?? "",
    day: dateLayouts[language].day(zone === "utc" ? date.getUTCDate() : date.getDate()),
    month: found.month ?? "",
    year: found.year ?? "",
  };
}

const numberFormats = new Map<Language, Intl.NumberFormat>();

/** "Wednesday 2 December 2026" */
export const formatLongDate = (language: Language, date: Date, zone: Zone = "local") =>
  dateLayouts[language].long(dateParts(language, "long", namesLong, date, zone));
/**
 * "Wed 2 Dec"; with its year ("Fri 1 Jan 2027") when `thisYear` is given and the date is in another year, so that a
 * date is never mistaken for the same day of the current year.
 */
export function formatShortDate(language: Language, date: Date, thisYear?: number, zone: Zone = "local") {
  const parts = dateParts(language, "short", namesShort, date, zone);
  return thisYear !== undefined && yearIn(date, zone) !== thisYear
    ? dateLayouts[language].shortWithYear(parts)
    : dateLayouts[language].short(parts);
}
/** "2 December", with its year ("1 January 2027") when `thisYear` is given and the date is in another year. */
export function formatDayMonth(language: Language, date: Date, thisYear?: number, zone: Zone = "local") {
  const parts = dateParts(language, "dayMonth", monthsLong, date, zone);
  return thisYear !== undefined && yearIn(date, zone) !== thisYear
    ? dateLayouts[language].dayMonthYear(parts)
    : dateLayouts[language].dayMonth(parts);
}
/** "Wednesday 2 December", the weekday before the day and month. */
export const formatWeekdayDayMonth = (language: Language, date: Date, thisYear?: number, zone: Zone = "local") =>
  `${formatWeekday(language, date, zone)} ${formatDayMonth(language, date, thisYear, zone)}`;
/** "2 Dec": a day and a short month, for a small label. */
export const formatDayMonthShort = (language: Language, date: Date, zone: Zone = "local") => {
  const parts = dateParts(language, "dayMonthShort", monthsShort, date, zone);
  return `${parts.day} ${parts.month.replace(/\./g, "")}`;
};
/** "Dec": the month alone, short. */
export const formatMonthShort = (language: Language, date: Date, zone: Zone = "local") =>
  dateParts(language, "dayMonthShort", monthsShort, date, zone).month.replace(/\./g, "");
/** "Wed" (no stop after it), for the tile of a date. */
export const formatWeekdayShort = (language: Language, date: Date, zone: Zone = "local") =>
  dateParts(language, "short", namesShort, date, zone).weekday.replace(/\./g, "");
/** "Wednesday" */
export const formatWeekday = (language: Language, date: Date, zone: Zone = "local") =>
  dateFormat(language, "weekday", weekday, zone).format(date);
/** The seven weekdays, Monday first, as the calendar days of one week (the first of January 2024 was a Monday). */
const weekOf = (index: number) => new Date(Date.UTC(2024, 0, 1 + index));
/** "Wednesday" for the third day of the week (0 is Monday). */
export const formatWeekdayAt = (language: Language, index: number) => formatWeekday(language, weekOf(index), "utc");
/** "Wed", cut to two letters ("We"), for a small key: the seven stay different in each language. */
export function formatWeekdayKey(language: Language, index: number) {
  const short = dateFormat(language, "weekdayShort", { weekday: "short" }, "utc").format(weekOf(index));
  return Array.from(short.replace(/\./g, "")).slice(0, 2).join("");
}
/** "Monday and Thursday": names joined as the language joins a list. */
export const formatList = (language: Language, items: string[]) =>
  new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(items);
/** The first letter in capital, for a phrase written to follow other words ("every 2 weeks" alone is "Every 2 weeks"). */
export function upperFirst(language: Language, text: string) {
  const [first = "", ...rest] = Array.from(text);
  return first.toLocaleUpperCase(language) + rest.join("");
}
/** "the 2nd": a day of the month, as the language says it (English "2nd", French "1er" then plain numbers). */
export const formatDayOrdinal = (language: Language, day: number) => dateLayouts[language].dayOrdinal(day);

/**
 * A calendar day as the server writes it ("2026-12-12"), as its midnight in UTC: the formatters above read it with the
 * zone "utc", so that it is that day wherever the device is. A local midnight would not do: a zone that skipped the day
 * (Samoa skipped 30 December 2011) has none, and the date would move to the next day.
 */
export function calendarDay(day: string): Date {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, date!));
}
/** "1,234.5" */
export function formatNumber(language: Language, value: number) {
  let format = numberFormats.get(language);
  if (!format) {
    format = new Intl.NumberFormat(language);
    numberFormats.set(language, format);
  }
  return format.format(value);
}

export type TimeFormat = components["schemas"]["TimeFormat"];

/** Formats the typed wall-clock time, with the same patterns as the server's schedule sentence. */
export function formatTime(language: Language, time: string, timeFormat: TimeFormat): string {
  if (timeFormat === "h24") return time;
  const hour24 = Number(time.slice(0, 2));
  const hour = hour24 % 12 || 12;
  const minute = time.slice(3);
  const t = i18n.getFixedT(language);
  return hour24 < 12 ? t("time.am", { hour, minute }) : t("time.pm", { hour, minute });
}

const yearOfDay = (day: string) => Number(day.slice(0, 4));

/** The formatters bound to the current language; components using it re-render when the language changes. */
export function useFormat() {
  const language = useLanguage();
  return useMemo(
    () => ({
      longDate: (date: Date) => formatLongDate(language, date),
      shortDate: (date: Date) => formatShortDate(language, date),
      /**
       * The same, for a day as the server writes it ("2026-12-12"): every formatter of a day below reads it as a calendar
       * day, the same wherever the device is.
       */
      longDay: (day: string) => formatLongDate(language, calendarDay(day), "utc"),
      /** With its year when it is not in the year of `today` (the household's day, as the server writes it). */
      shortDay: (day: string, today?: string) =>
        formatShortDate(language, calendarDay(day), today ? yearOfDay(today) : undefined, "utc"),
      shortDayWithYear: (day: string) =>
        dateLayouts[language].shortWithYear(dateParts(language, "short", namesShort, calendarDay(day), "utc")),
      shortDayMonthYear: (day: string) =>
        dateLayouts[language].dayMonthYear(dateParts(language, "short", namesShort, calendarDay(day), "utc")),
      /** "2 December", with its year when it is not in the year of `today`. */
      dayMonth: (day: string, today?: string) =>
        formatDayMonth(language, calendarDay(day), today ? yearOfDay(today) : undefined, "utc"),
      /** "Wednesday 2 December", with its year when it is not in the year of `today`. */
      weekdayDayMonth: (day: string, today?: string) =>
        formatWeekdayDayMonth(language, calendarDay(day), today ? yearOfDay(today) : undefined, "utc"),
      dayMonthShort: (day: string) => formatDayMonthShort(language, calendarDay(day), "utc"),
      monthShort: (day: string) => formatMonthShort(language, calendarDay(day), "utc"),
      weekdayShort: (day: string) => formatWeekdayShort(language, calendarDay(day), "utc"),
      weekdayOfDay: (day: string) => formatWeekday(language, calendarDay(day), "utc"),
      weekday: (date: Date) => formatWeekday(language, date),
      /** A weekday by its place in the week, Monday first (0 to 6). */
      weekdayAt: (index: number) => formatWeekdayAt(language, index),
      weekdayKey: (index: number) => formatWeekdayKey(language, index),
      list: (items: string[]) => formatList(language, items),
      dayOrdinal: (day: number) => formatDayOrdinal(language, day),
      upperFirst: (text: string) => upperFirst(language, text),
      time: (value: string, timeFormat: TimeFormat) => formatTime(language, value, timeFormat),
      number: (value: number) => formatNumber(language, value),
    }),
    [language],
  );
}

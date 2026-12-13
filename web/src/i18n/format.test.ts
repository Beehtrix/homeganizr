import { createInstance } from "i18next";
import {
  formatDayMonth,
  formatDayMonthShort,
  formatMonthShort,
  formatWeekdayDayMonth,
  formatWeekdayShort,
  formatDayOrdinal,
  formatList,
  formatLongDate,
  formatNumber,
  formatShortDate,
  formatTime,
  formatWeekday,
  formatWeekdayAt,
  formatWeekdayKey,
  calendarDay,
  upperFirst,
} from "./format";

const wednesday = new Date(2026, 11, 2);
const first = new Date(2026, 2, 1); // a Sunday, the 1st
const saturday = new Date(2026, 11, 12);

describe("formatters follow the language", () => {
  test("long date equals the server's", () => {
    expect(formatLongDate("en", saturday)).toBe("Saturday 12 December 2026");
    expect(formatLongDate("fr", saturday)).toBe("samedi 12 décembre 2026");
    expect(formatLongDate("fr", first)).toBe("dimanche 1er mars 2026");
    expect(formatLongDate("es", saturday)).toBe("sábado 12 de diciembre de 2026");
  });
  test("long date, the 1st and a mid-month day", () => {
    expect(formatLongDate("en", first)).toBe("Sunday 1 March 2026");
    expect(formatLongDate("en", wednesday)).toBe("Wednesday 2 December 2026");
    expect(formatLongDate("fr", wednesday)).toBe("mercredi 2 décembre 2026");
    expect(formatLongDate("es", first)).toBe("domingo 1 de marzo de 2026");
    expect(formatLongDate("es", wednesday)).toBe("miércoles 2 de diciembre de 2026");
  });
  test("short date is day first, with no comma", () => {
    expect(formatShortDate("en", new Date(2026, 10, 29))).toBe("Sun 29 Nov");
    expect(formatShortDate("en", new Date(2026, 8, 9))).toBe("Wed 9 Sep");
    expect(formatShortDate("en", wednesday)).toBe("Wed 2 Dec");
    expect(formatShortDate("fr", wednesday)).toBe("mer. 2 déc.");
    expect(formatShortDate("fr", first)).toBe("dim. 1er mars");
    expect(formatShortDate("es", wednesday)).toBe("mié 2 dic");
    expect(formatShortDate("es", first)).toBe("dom 1 mar");
  });
  test("short date says its year when it is not in the current year, in every language", () => {
    expect(formatShortDate("en", wednesday, 2026)).toBe("Wed 2 Dec");
    expect(formatShortDate("en", new Date(2027, 0, 1), 2026)).toBe("Fri 1 Jan 2027");
    expect(formatShortDate("en", new Date(2025, 11, 30), 2026)).toBe("Tue 30 Dec 2025");
    expect(formatShortDate("fr", new Date(2027, 0, 1), 2026)).toBe("ven. 1er janv. 2027");
    expect(formatShortDate("es", new Date(2027, 0, 1), 2026)).toBe("vie 1 ene 2027");
  });
  test("weekday", () => {
    expect(formatWeekday("en", wednesday)).toBe("Wednesday");
    expect(formatWeekday("fr", wednesday)).toBe("mercredi");
    expect(formatWeekday("es", wednesday)).toBe("miércoles");
  });
  test("number", () => {
    // French groups with a narrow no-break space and uses a decimal comma
    expect(formatNumber("en", 1234567.5)).toBe("1,234,567.5");
    expect(formatNumber("fr", 1234567.5)).toBe("1 234 567,5");
    expect(formatNumber("es", 1234567.5)).toBe("1.234.567,5");
  });
});

describe("plural keys", () => {
  // The app's catalogues use i18next's plural suffixes; the form chosen follows each language's own rules (Intl.PluralRules).
  const resources = {
    en: { translation: { seconds_one: "{{count}} second", seconds_other: "{{count}} seconds" } },
    fr: {
      translation: {
        seconds_one: "{{count}} seconde",
        seconds_many: "{{count}} de secondes",
        seconds_other: "{{count}} secondes",
      },
    },
  };
  const i18n = createInstance();
  // This instance has its own keys, not the app's, so the app's typed keys do not apply.
  const t = (key: string, options: { count: number }) =>
    (i18n.t as (key: string, options: object) => string)(key, options);
  beforeAll(async () => {
    await i18n.init({ resources, lng: "en", fallbackLng: "en", initAsync: false });
  });

  test("English has one and other", () => {
    expect(t("seconds", { count: 1 })).toBe("1 second");
    expect(t("seconds", { count: 6 })).toBe("6 seconds");
  });
  test("French has one, many and other; zero and 1.5 are singular", async () => {
    await i18n.changeLanguage("fr");
    expect(t("seconds", { count: 0 })).toBe("0 seconde");
    expect(t("seconds", { count: 1.5 })).toBe("1.5 seconde");
    expect(t("seconds", { count: 6 })).toBe("6 secondes");
    expect(t("seconds", { count: 1_000_000 })).toBe("1000000 de secondes");
  });
});

describe("the calendar's words", () => {
  test("the week starts on Monday, in each language", () => {
    expect([0, 2, 6].map((index) => formatWeekdayAt("en", index))).toEqual(["Monday", "Wednesday", "Sunday"]);
    expect([0, 2, 6].map((index) => formatWeekdayAt("fr", index))).toEqual(["lundi", "mercredi", "dimanche"]);
    expect([0, 2, 6].map((index) => formatWeekdayAt("es", index))).toEqual(["lunes", "miércoles", "domingo"]);
  });

  test.each(["en", "fr", "es"] as const)("the seven keys of two letters differ from each other in %s", (language) => {
    const keys = [0, 1, 2, 3, 4, 5, 6].map((index) => formatWeekdayKey(language, index));
    expect(keys.every((key) => Array.from(key).length === 2)).toBe(true);
    expect(new Set(keys).size).toBe(7);
  });

  test("a day of the month, as the language says it", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 31].map((day) => formatDayOrdinal("en", day))).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "31st",
    ]);
    expect([1, 2, 15].map((day) => formatDayOrdinal("fr", day))).toEqual(["1er", "2", "15"]);
    expect([1, 2, 15].map((day) => formatDayOrdinal("es", day))).toEqual(["1", "2", "15"]);
  });

  test("a list is joined as the language joins one", () => {
    expect(formatList("en", ["Monday", "Thursday"])).toBe("Monday and Thursday");
    expect(formatList("en", ["Monday", "Wednesday", "Sunday"])).toBe("Monday, Wednesday, and Sunday");
    expect(formatList("fr", ["lundi", "jeudi"])).toBe("lundi et jeudi");
    expect(formatList("es", ["lunes", "jueves"])).toBe("lunes y jueves");
  });

  test("the first letter in capital", () => {
    expect(upperFirst("en", "every 2 weeks")).toBe("Every 2 weeks");
    expect(upperFirst("fr", "écartée")).toBe("Écartée");
    expect(upperFirst("en", "")).toBe("");
  });
});

test.each([
  ["00:05", "12:05 AM"],
  ["08:00", "8:00 AM"],
  ["12:30", "12:30 PM"],
  ["20:00", "8:00 PM"],
  ["23:59", "11:59 PM"],
])("writes %s in English as %s on a 12-hour clock", (time, expected) => {
  expect(formatTime("en", time, "h12")).toBe(expected);
});

test.each(["en", "fr", "es"] as const)("keeps the exact HH:MM in %s on a 24-hour clock", (language) => {
  expect(formatTime(language, "00:00", "h24")).toBe("00:00");
  expect(formatTime(language, "08:00", "h24")).toBe("08:00");
  expect(formatTime(language, "20:00", "h24")).toBe("20:00");
});

test.each([
  ["fr", "8:00\u00a0AM", "8:00\u00a0PM"],
  ["es", "8:00\u00a0a.\u00a0m.", "8:00\u00a0p.\u00a0m."],
] as const)("writes 12-hour times with non-breaking spaces in %s", (language, morning, evening) => {
  expect(formatTime(language, "08:00", "h12")).toBe(morning);
  expect(formatTime(language, "20:00", "h12")).toBe(evening);
});

describe("the day and month, without a weekday", () => {
  const first = new Date(2027, 0, 1);
  const wed = new Date(2026, 11, 2);
  test("each language writes it its own way, with the year only when it is another year", () => {
    expect(formatDayMonth("en", wed)).toBe("2 December");
    expect(formatDayMonth("fr", first)).toBe("1er janvier");
    expect(formatDayMonth("es", wed)).toBe("2 de diciembre");
    expect(formatDayMonth("en", first, 2026)).toBe("1 January 2027");
    expect(formatDayMonth("es", first, 2026)).toBe("1 de enero de 2027");
    expect(formatDayMonth("en", wed, 2026)).toBe("2 December");
    expect(formatWeekdayDayMonth("en", wed)).toBe("Wednesday 2 December");
    expect(formatWeekdayDayMonth("es", wed)).toBe("miércoles 2 de diciembre");
  });
  test("the short forms carry no stop", () => {
    expect(formatDayMonthShort("fr", wed)).toBe("2 déc");
    expect(formatMonthShort("en", wed)).toBe("Dec");
    expect(formatWeekdayShort("fr", wed)).toBe("mer");
    expect(formatWeekdayShort("en", wed)).toBe("Wed");
  });
});

/** Last in the file: the local formatters keep the zone they were made in, and these tests change the device's. */
describe("a day as the server writes it, on a device far from UTC", () => {
  const zoneBefore = process.env.TZ;
  afterEach(() => {
    process.env.TZ = zoneBefore;
  });

  test("is that calendar day, read in UTC", () => {
    expect(calendarDay("2026-12-12").getTime()).toBe(Date.UTC(2026, 11, 12));
    expect(formatShortDate("en", calendarDay("2026-12-02"), undefined, "utc")).toBe("Wed 2 Dec");
    expect(formatShortDate("fr", calendarDay("2026-03-01"), undefined, "utc")).toMatch(/^dim\.? 1er mars?\.?$/);
  });

  test.each(["Pacific/Apia", "Pacific/Kiritimati", "Pacific/Pago_Pago", "Etc/GMT+12"])(
    "is the same day on a device in %s, even one the zone skipped",
    (zone) => {
      process.env.TZ = zone;
      // Samoa went from 29 to 31 December 2011: there was no local 30 December
      expect(formatLongDate("en", calendarDay("2011-12-30"), "utc")).toBe("Friday 30 December 2011");
      expect(formatWeekdayDayMonth("en", calendarDay("2011-12-30"), 2011, "utc")).toBe("Friday 30 December");
      expect(formatShortDate("en", calendarDay("2012-01-01"), 2011, "utc")).toBe("Sun 1 Jan 2012");
      expect(formatDayMonthShort("en", calendarDay("2026-12-02"), "utc")).toBe("2 Dec");
      expect(formatWeekdayShort("en", calendarDay("2026-12-02"), "utc")).toBe("Wed");
      expect(formatMonthShort("en", calendarDay("2027-01-01"), "utc")).toBe("Jan");
    },
  );
});

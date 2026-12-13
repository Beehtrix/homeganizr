import { browserTimeZone, canonicalTimeZone, reportedTimeZone, timeZoneChoices, zoneCity } from "./timeZones";

test.each([
  ["Europe/Paris", "Paris"],
  ["America/Argentina/Buenos_Aires", "Buenos Aires"],
  ["America/Port-au-Prince", "Port-au-Prince"],
  ["Asia/Ho_Chi_Minh", "Ho Chi Minh"],
  ["UTC", "UTC"],
  ["", ""],
])("the line shows %s as %s", (zone, city) => {
  expect(zoneCity(zone)).toBe(city);
});

test("the picker keeps the full names, and always offers the current zone and UTC", () => {
  const zones = timeZoneChoices("Mars/Olympus_Mons");
  expect(zones).toContain("Mars/Olympus_Mons");
  expect(zones).toContain("UTC");
});

test("the browser's zone is a name, UTC where it does not say", () => {
  expect(browserTimeZone().length).toBeGreaterThan(0);
});

test.each([
  ["Europe/Kiev", "Europe/Kyiv"],
  ["Asia/Calcutta", "Asia/Kolkata"],
  ["Asia/Saigon", "Asia/Ho_Chi_Minh"],
  ["Asia/Rangoon", "Asia/Yangon"],
  ["Asia/Katmandu", "Asia/Kathmandu"],
  ["America/Buenos_Aires", "America/Argentina/Buenos_Aires"],
  ["Europe/Paris", "Europe/Paris"],
])("the legacy name %s is the current name %s", (legacy, current) => {
  expect(canonicalTimeZone(legacy)).toBe(current);
});

test("a browser that reports a legacy name gets the current one, shown by city, while the report is kept", () => {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    timeZone: "Asia/Calcutta",
  } as Intl.ResolvedDateTimeFormatOptions);
  try {
    expect(reportedTimeZone()).toBe("Asia/Calcutta");
    expect(browserTimeZone()).toBe("Asia/Kolkata");
    expect(zoneCity(browserTimeZone())).toBe("Kolkata");
  } finally {
    vi.restoreAllMocks();
  }
});

test("the picker lists each zone once, under its current name", () => {
  const zones = timeZoneChoices("Europe/Kiev");
  expect(zones).not.toContain("Europe/Kiev");
  expect(zones).toContain("Europe/Kyiv");
  expect(zones.filter((zone) => zone === "Europe/Kyiv")).toHaveLength(1);
  expect(new Set(zones).size).toBe(zones.length);
  expect(zones).not.toContain("Asia/Calcutta");
});

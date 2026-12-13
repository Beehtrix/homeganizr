/**
 * Legacy IANA names that browsers still report, and the current name of each. The app shows and saves current names.
 * Only renames and merges that people notice are listed; every key is a name the server's zone database also knows.
 */
const currentNames: Record<string, string> = {
  "Europe/Kiev": "Europe/Kyiv",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Dacca": "Asia/Dhaka",
  "Asia/Thimbu": "Asia/Thimphu",
  "Asia/Ulan_Bator": "Asia/Ulaanbaatar",
  "Asia/Macao": "Asia/Macau",
  "Asia/Istanbul": "Europe/Istanbul",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Africa/Asmera": "Africa/Asmara",
  "America/Godthab": "America/Nuuk",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Mendoza": "America/Argentina/Mendoza",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Montreal": "America/Toronto",
  "Pacific/Truk": "Pacific/Chuuk",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Samoa": "Pacific/Pago_Pago",
  "Europe/Belfast": "Europe/London",
  "US/Eastern": "America/New_York",
  "US/Central": "America/Chicago",
  "US/Mountain": "America/Denver",
  "US/Pacific": "America/Los_Angeles",
  "Etc/UTC": "UTC",
  "Etc/GMT": "UTC",
  "Etc/Universal": "UTC",
  "Etc/Zulu": "UTC",
  GMT: "UTC",
  UCT: "UTC",
  Zulu: "UTC",
};

/** The current IANA name of a zone: a legacy alias becomes its current name, any other name is kept. */
export function canonicalTimeZone(zone: string): string {
  return currentNames[zone] ?? zone;
}

/** The zone exactly as the browser reports it, aliases included, UTC where it does not say. */
export function reportedTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The zone the browser says the person is in, under its current name, or UTC where it does not say. */
export function browserTimeZone(): string {
  return canonicalTimeZone(reportedTimeZone());
}

/** Where `Intl.supportedValuesOf` does not exist, a short list of common zones stands in. */
const fallbackZones = [
  "Africa/Cairo",
  "Africa/Johannesburg",
  "Africa/Lagos",
  "America/Argentina/Buenos_Aires",
  "America/Bogota",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Mexico_City",
  "America/New_York",
  "America/Sao_Paulo",
  "America/Toronto",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Europe/Berlin",
  "Europe/London",
  "Europe/Madrid",
  "Europe/Paris",
  "Pacific/Auckland",
];

/** The zones to choose from, always including `current` and UTC (which some browsers leave out of their list). */
export function timeZoneChoices(current: string): string[] {
  let zones: string[];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {
    zones = fallbackZones;
  }
  return [...new Set([...zones, "UTC", current].map(canonicalTimeZone))].sort((a, b) => a.localeCompare(b));
}

/**
 * The name of a zone as the time zone line shows it, short enough never to wrap: the city, which is the last part of
 * the IANA name, written with spaces ("America/Argentina/Buenos_Aires" is "Buenos Aires"). A name without a slash, like
 * "UTC", is shown as it is. The picker still lists the full names.
 */
export function zoneCity(zone: string): string {
  return (zone.split("/").at(-1) ?? zone).replaceAll("_", " ");
}

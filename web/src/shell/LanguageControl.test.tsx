import { within, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { i18n } from "../i18n";
import { readStoredLanguage } from "../i18n/languages";
import { json, mockSession, renderApp, sam } from "../test/server";

// These tests do not depend on the real French and Spanish catalogues: for their duration the two languages hold
// only the text below (English fills the rest), and the real catalogues are put back afterwards.
const french = {
  shell: { nav: { now: "Maintenant", house: "Maison" } },
  screens: { house: { title: "Maison", sub: "Membres et pièces." } },
};
const spanish = { screens: { house: { title: "Casa" } } };
let saved: { fr: object; es: object };

beforeEach(() => {
  saved = {
    fr: structuredClone(i18n.getResourceBundle("fr", "translation") ?? {}),
    es: structuredClone(i18n.getResourceBundle("es", "translation") ?? {}),
  };
  i18n.removeResourceBundle("fr", "translation");
  i18n.removeResourceBundle("es", "translation");
  i18n.addResourceBundle("fr", "translation", french);
  i18n.addResourceBundle("es", "translation", spanish);
});
afterEach(() => {
  i18n.removeResourceBundle("fr", "translation");
  i18n.removeResourceBundle("es", "translation");
  i18n.addResourceBundle("fr", "translation", saved.fr);
  i18n.addResourceBundle("es", "translation", saved.es);
});

let server: ReturnType<typeof mockSession>;
afterEach(() => server.restore());

/** The screen once the app knows who is signed in (nobody, with null). */
async function renderAt(path: string, signedIn = true) {
  let version = sam.version; // each save is a new state of the account
  server = mockSession(signedIn ? sam : null, {
    "PATCH /api/v1/me": async (request) => {
      const { language } = (await request.json()) as { language: "en" | "fr" | "es" };
      return json(200, { ...sam, version: ++version, member: { ...sam.member, language } });
    },
  });
  renderApp(path);
  await screen.findByRole("radio", { name: "English" });
}

test("House offers the three languages, each named in its own language", async () => {
  await renderAt("/house");
  const group = screen.getByRole("group", { name: "Language" });
  const radios = within(group).getAllByRole("radio");
  expect(radios.map((r) => r.closest("label")?.textContent)).toEqual(["English", "Français", "Español"]);
  expect(group.querySelector('[lang="en"]')).toHaveTextContent("English");
  expect(group.querySelector('[lang="fr"]')).toHaveTextContent("Français");
  expect(group.querySelector('[lang="es"]')).toHaveTextContent("Español");
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
});

test("choosing a language changes the text at once, without leaving the page, and remembers the choice", async () => {
  const user = userEvent.setup();
  await renderAt("/house");
  const nav = screen.getByRole("navigation", { name: "Main" });
  expect(nav).toHaveTextContent("Now");

  await user.click(screen.getByRole("radio", { name: "Français" }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Maison");
  expect(screen.getByRole("navigation", { name: "Main" })).toHaveTextContent("Maintenant");
  expect(document.documentElement).toHaveAttribute("lang", "fr");
  expect(document.title).toBe("Maison · Homeganizr");
  expect(readStoredLanguage()).toBe("fr");
  expect(screen.getByRole("radio", { name: "Français" })).toBeChecked();

  await user.click(screen.getByRole("radio", { name: "Español" }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Casa");
  expect(document.documentElement).toHaveAttribute("lang", "es");
  expect(document.title).toBe("Casa · Homeganizr");
  // a text Spanish does not have yet shows in English
  expect(screen.getByRole("navigation", { name: "Main" })).toHaveTextContent("Now");

  await user.click(screen.getByRole("radio", { name: "English" }));
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("House");
  expect(document.documentElement).toHaveAttribute("lang", "en");
  expect(readStoredLanguage()).toBe("en");
});

test("the keyboard can change the language: arrow keys move the choice", async () => {
  const user = userEvent.setup();
  await renderAt("/house");
  screen.getByRole("radio", { name: "English" }).focus();
  await user.keyboard("{ArrowRight}");
  expect(screen.getByRole("radio", { name: "Français" })).toBeChecked();
  expect(document.documentElement).toHaveAttribute("lang", "fr");
});

/** The create-household screen, where a person who has not signed in can choose a language: its language line opens the keys. */
async function chooseOnCreateScreen(user: ReturnType<typeof userEvent.setup>, name: string) {
  server = mockSession(null);
  renderApp("/create");
  await screen.findByLabelText("Your name");
  await user.click(screen.getByRole("button", { name: "Change language" }));
  await user.click(screen.getByRole("radio", { name }));
}

test("the sign-in screen has no language keys", async () => {
  server = mockSession(null);
  renderApp("/signin");
  await screen.findByLabelText("Email");
  expect(screen.queryByRole("radio")).not.toBeInTheDocument();
});

test("a person who has not signed in can change the language on the create-household screen", async () => {
  const user = userEvent.setup();
  await chooseOnCreateScreen(user, "Français");
  expect(document.documentElement).toHaveAttribute("lang", "fr");
});

test("a signed-in member's choice is saved on their account and becomes this device's preference", async () => {
  const user = userEvent.setup();
  await renderAt("/house");
  await user.click(screen.getByRole("radio", { name: "Français" }));
  await vi.waitFor(() => expect(server.bodies["PATCH /api/v1/me"]).toEqual([{ language: "fr" }]));
  expect(readStoredLanguage()).toBe("fr");
  expect(document.documentElement).toHaveAttribute("lang", "fr");
});

test("before sign-in the choice is only a device preference: nothing is sent to the server", async () => {
  const user = userEvent.setup();
  await chooseOnCreateScreen(user, "Français");
  expect(server.requests.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  expect(readStoredLanguage()).toBe("fr");
});

test("signing in switches the app to the member's saved language", async () => {
  const french = { ...sam, version: 2, member: { ...sam.member, language: "fr" as const } };
  server = mockSession(null, { "POST /api/v1/session": () => json(200, french) });
  const user = userEvent.setup();
  renderApp("/signin");
  await user.type(await screen.findByLabelText("Email"), "sam@example.com");
  await user.type(screen.getByLabelText("Password"), "correct horse");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  await vi.waitFor(() => expect(document.documentElement).toHaveAttribute("lang", "fr"));
  expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("Now"); // the Now screen, in a catalogue that has little French yet
});

test("a choice the server refuses is put back: the language, the device preference and the choice shown", async () => {
  const user = userEvent.setup();
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  server = mockSession(sam, { "PATCH /api/v1/me": () => json(500, { code: "unavailable", message: "Boom." }) });
  renderApp("/house");
  await screen.findByRole("radio", { name: "English" });
  await user.click(screen.getByRole("radio", { name: "Français" }));
  await vi.waitFor(() => expect(server.bodies["PATCH /api/v1/me"]).toEqual([{ language: "fr" }]));
  await vi.waitFor(() => expect(document.documentElement).toHaveAttribute("lang", "en"));
  expect(screen.getByRole("radio", { name: "English" })).toBeChecked();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("House");
  expect(readStoredLanguage()).toBe("en");
  error.mockRestore();
});

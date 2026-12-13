import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { api } from "../api/client";
import en from "../locales/en.json";
import { i18n, refetchOnLanguageChange, setLanguage } from "./index";
import { readStoredLanguage } from "./languages";
import { publicKey } from "../lib/queryKeys";

test("the page language follows the chosen language, and the choice is remembered", async () => {
  expect(document.documentElement.lang).toBe("en");
  await setLanguage("fr");
  expect(document.documentElement.lang).toBe("fr");
  expect(readStoredLanguage()).toBe("fr");
  await setLanguage("es");
  expect(document.documentElement.lang).toBe("es");
  expect(i18n.language).toBe("es");
});

test("a text a catalogue does not have yet shows in English", async () => {
  const french = structuredClone(i18n.getResourceBundle("fr", "translation") ?? {});
  i18n.removeResourceBundle("fr", "translation"); // as if fr.json were empty
  try {
    await setLanguage("fr");
    expect(i18n.t("shell.nav.now")).toBe(en.shell.nav.now);
    expect(i18n.t("sheet.undo.note", { count: 1 })).toBe(en.sheet.undo.note_one.replace("{{count}}", "1"));
  } finally {
    i18n.addResourceBundle("fr", "translation", french, true, true);
  }
});

test("a translated text replaces the English one", async () => {
  const french = structuredClone(i18n.getResourceBundle("fr", "translation") ?? {});
  i18n.addResourceBundle("fr", "translation", { shell: { nav: { now: "Maintenant" } } }, true, true);
  try {
    await setLanguage("fr");
    expect(i18n.t("shell.nav.now")).toBe("Maintenant");
    await setLanguage("en");
    expect(i18n.t("shell.nav.now")).toBe(en.shell.nav.now);
  } finally {
    i18n.removeResourceBundle("fr", "translation");
    i18n.addResourceBundle("fr", "translation", french);
  }
});

describe("the API client", () => {
  function lastRequest() {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json({ status: "ok", version: "test" }));
    return {
      spy,
      async acceptLanguage() {
        await api.GET("/api/v1/health");
        const request = spy.mock.calls.at(-1)![0] as Request;
        return request.headers.get("Accept-Language");
      },
    };
  }
  afterEach(() => vi.restoreAllMocks());

  test("sends the current language as Accept-Language on every request", async () => {
    const { acceptLanguage } = lastRequest();
    expect(await acceptLanguage()).toBe("en");
    await setLanguage("fr");
    expect(await acceptLanguage()).toBe("fr");
    await setLanguage("es");
    expect(await acceptLanguage()).toBe("es");
  });
});

test("queries are refetched when the language changes", async () => {
  const queryClient = new QueryClient();
  const queryFn = vi.fn(async () => "text");
  const unsubscribe = refetchOnLanguageChange(queryClient);
  const observer = queryClient
    .getQueryCache()
    .build(queryClient, { queryKey: publicKey("follows", "server-text"), queryFn });
  await queryClient.fetchQuery({ queryKey: publicKey("follows", "server-text"), queryFn, staleTime: Infinity });
  const calls = queryFn.mock.calls.length;
  // an observer makes the query "active", which is what a mounted screen does
  const watcher = queryClient.getQueryCache().find({ queryKey: publicKey("follows", "server-text") });
  expect(observer).toBe(watcher);
  const unwatch = new (await import("@tanstack/react-query")).QueryObserver(queryClient, {
    queryKey: publicKey("follows", "server-text"),
    queryFn,
    staleTime: Infinity,
  }).subscribe(() => {});
  await setLanguage("fr");
  await vi.waitFor(() => expect(queryFn.mock.calls.length).toBeGreaterThan(calls));
  unwatch();
  unsubscribe();
});

test("<Trans> keeps no basic HTML nodes: markup in an interpolated value stays text", () => {
  expect(i18n.options.react?.transKeepBasicHtmlNodesFor).toEqual([]);
});

describe("a language chosen in another tab", () => {
  const fromOtherTab = (newValue: string | null) =>
    window.dispatchEvent(
      new StorageEvent("storage", { key: "homeganizr.language", newValue, storageArea: window.localStorage }),
    );

  test("is followed: page language, texts and queries, without writing storage again", async () => {
    await setLanguage("en");
    const write = vi.spyOn(Storage.prototype, "setItem");
    const queryClient = new QueryClient();
    const queryFn = vi.fn(async () => "text");
    const stop = refetchOnLanguageChange(queryClient);
    await queryClient.fetchQuery({ queryKey: publicKey("follows", "server-text"), queryFn, staleTime: Infinity });
    const unwatch = new QueryObserver(queryClient, {
      queryKey: publicKey("follows", "server-text"),
      queryFn,
      staleTime: Infinity,
    }).subscribe(() => {});
    expect(queryFn).toHaveBeenCalledTimes(1);
    fromOtherTab("fr");
    await vi.waitFor(() => expect(i18n.language).toBe("fr"));
    expect(document.documentElement.lang).toBe("fr");
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
    expect(write).not.toHaveBeenCalled();
    unwatch();
    stop();
    write.mockRestore();
  });

  test("an unsupported value, a removed key and another key change nothing", async () => {
    await setLanguage("es");
    fromOtherTab("de");
    fromOtherTab(null);
    window.dispatchEvent(new StorageEvent("storage", { key: "something.else", newValue: "fr" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(i18n.language).toBe("es");
    expect(document.documentElement.lang).toBe("es");
  });
});

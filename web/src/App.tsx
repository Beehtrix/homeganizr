import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Route, Routes, useLocation } from "react-router";
import { ConfirmHouseholdScreen } from "./screens/ConfirmHousehold/ConfirmHouseholdScreen";
import { CreateHouseholdScreen } from "./screens/CreateHousehold/CreateHouseholdScreen";
import { SignInScreen } from "./screens/SignIn/SignInScreen";
import { EditorScreen } from "./screens/Editor/EditorScreen";
import { JoinScreen } from "./screens/Join/JoinScreen";
import { ForgotPasswordScreen } from "./screens/ForgotPassword/ForgotPasswordScreen";
import { ResetPasswordScreen } from "./screens/ResetPassword/ResetPasswordScreen";
import { HouseScreen } from "./screens/House/HouseScreen";
import { NowScreen } from "./screens/Now/NowScreen";
import { TasksScreen } from "./screens/Tasks/TasksScreen";
import { UpcomingScreen } from "./screens/Upcoming/UpcomingScreen";
import { upcomingRoute } from "./tasks/backTarget";
import { useLiveConnection } from "./live/useLiveConnection";
import { AppShell } from "./shell/AppShell";
import { RedirectIfMember, RequireMember } from "./session/RequireMember";
import { useMe } from "./session/queries";
import { useSessionLanguage, useSessionWatcher } from "./session/session";

/**
 * The component sheet is a development tool: it exists only under the dev server, loaded on demand,
 * and is left out of the production build and router.
 */
const ComponentsPage = import.meta.env.DEV ? lazy(() => import("./screens/Components/ComponentsPage")) : null;

/**
 * On every route change: the document title follows the page heading and keyboard focus moves to it,
 * so screen reader and keyboard users learn that the screen changed. Not on the first load.
 */
function RouteChange() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  // The heading of a screen behind sign-in appears once the app knows who is signed in; the title follows it.
  const waiting = useMe().isPending;
  const shown = useRef<string | null>(null);
  useEffect(() => {
    const heading = document.querySelector<HTMLElement>("main h1, h1");
    const title = () => {
      const page = document.querySelector<HTMLElement>("main h1, h1")?.textContent;
      const next = page ? t("app.titleWithPage", { page }) : t("app.title");
      if (document.title !== next) document.title = next;
    };
    title();
    // The heading can change without a new route (the editor's heading becomes the task's title once it is read): the
    // title follows it. Focus moves only with the route, below.
    const watch = new MutationObserver(title);
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    const changed = shown.current !== null && shown.current !== pathname;
    shown.current = pathname;
    if (changed && heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: false });
    }
    // the first load (and React's development re-run of this effect) keeps focus where it is
    return () => watch.disconnect();
    // `t` changes with the language, so the title is rewritten when the language changes
  }, [pathname, t, waiting]);
  return null;
}

export function App() {
  useTranslation(); // the routes are drawn again when the language changes
  // Scrubbed confirmation entries can be revisited with Back. Rejected entries hold null instead of a token.
  const [confirmationLinks, setConfirmationLinks] = useState(() => new Map<string, string | null>());
  // The same for invite links: the token is held here, in memory, and never in the address or in storage.
  const [joinLinks, setJoinLinks] = useState(() => new Map<string, string>());
  // And for password-reset links, the same way.
  const [resetLinks, setResetLinks] = useState(() => new Map<string, string>());
  useSessionWatcher();
  useSessionLanguage();
  useLiveConnection();
  return (
    <>
      <RouteChange />
      <Routes>
        <Route path="/" element={<Navigate to="/now" replace />} />
        <Route
          path="/signin"
          element={
            <RedirectIfMember>
              <SignInScreen />
            </RedirectIfMember>
          }
        />
        <Route
          path="/create"
          element={
            <RedirectIfMember>
              <CreateHouseholdScreen />
            </RedirectIfMember>
          }
        />
        <Route
          path="/confirm"
          element={<ConfirmHouseholdScreen links={confirmationLinks} setLinks={setConfirmationLinks} />}
        />
        <Route path="/join" element={<JoinScreen links={joinLinks} setLinks={setJoinLinks} />} />
        <Route path="/forgot-password" element={<ForgotPasswordScreen />} />
        <Route path="/reset-password" element={<ResetPasswordScreen links={resetLinks} setLinks={setResetLinks} />} />
        <Route element={<RequireMember />}>
          {ComponentsPage ? (
            <Route
              path="/components"
              element={
                <Suspense fallback={null}>
                  <ComponentsPage />
                </Suspense>
              }
            />
          ) : null}
          <Route element={<AppShell />}>
            <Route path="/now" element={<NowScreen />} />
            <Route path={upcomingRoute} element={<UpcomingScreen />} />
            <Route path="/tasks" element={<TasksScreen />} />
            <Route path="/tasks/new" element={<EditorScreen />} />
            <Route path="/tasks/:taskId" element={<EditorScreen />} />
            <Route path="/house" element={<HouseScreen />} />
            <Route path="*" element={<Navigate to="/now" replace />} />
          </Route>
        </Route>
      </Routes>
    </>
  );
}

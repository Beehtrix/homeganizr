import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Outlet, useLocation } from "react-router";
import { Button } from "../components/Button/Button";
import { useMe, useSignedOutOnPurpose } from "./queries";
import styles from "./Session.module.css";

/** Shown while the app asks who is signed in, and when it could not find out. */
export function SessionStatus() {
  const { t } = useTranslation();
  const me = useMe();
  if (me.isError) {
    return (
      <main className={styles.status}>
        <p>{t("session.unavailable")}</p>
        <Button variant="primary" onClick={() => void me.refetch()}>
          {t("session.retry")}
        </Button>
      </main>
    );
  }
  return (
    <main className={styles.status}>
      <p role="status">{t("session.checking")}</p>
    </main>
  );
}

/**
 * Wraps the routes only a member may see. Nobody signed in: the sign-in screen, remembering where the person was
 * going so that signing in brings them back.
 */
export function RequireMember() {
  const me = useMe();
  const location = useLocation();
  const signedOut = useSignedOutOnPurpose();
  if (me.data === undefined) return <SessionStatus />;
  if (me.data === null) {
    const from = signedOut ? undefined : `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/signin" replace state={from ? { from } : null} />;
  }
  return <Outlet />;
}

/**
 * The sign-in screen's wrapper: a member who is signed in goes where they were going (see RequireMember), or to Now.
 * Signing in ends here too: the answer fills the session, and this sends the person on.
 */
export function RedirectIfMember({ children }: { children: ReactNode }) {
  const me = useMe();
  const location = useLocation();
  if (me.data === undefined) return <SessionStatus />;
  if (me.data) {
    const from: unknown = (location.state as { from?: unknown } | null)?.from;
    return (
      <Navigate
        to={typeof from === "string" && from.startsWith("/") && !from.startsWith("//") ? from : "/now"}
        replace
      />
    );
  }
  return children;
}

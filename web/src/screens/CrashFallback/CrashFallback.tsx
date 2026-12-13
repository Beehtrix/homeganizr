import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button, ButtonAnchor } from "../../components/Button/Button";
import { Heading } from "../../components/Type/Type";
import styles from "./CrashFallback.module.css";

export function CrashFallback() {
  // The entry point initializes the bundled catalogues before mounting the boundary.
  const { t } = useTranslation();
  const heading = useRef<HTMLHeadingElement>(null);
  const reloading = useRef(false);
  const title = t("crashFallback.title");

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => {
    document.title = t("app.titleWithPage", { page: title });
  }, [t, title]);

  return (
    <main className={styles.screen}>
      <div className={styles.panel}>
        <Heading look="h1" ref={heading} tabIndex={-1}>
          {title}
        </Heading>
        <div className={styles.actions}>
          <Button
            variant="primary"
            onClick={() => {
              if (reloading.current) return;
              reloading.current = true;
              window.location.reload();
            }}
          >
            {t("crashFallback.reload")}
          </Button>
          <ButtonAnchor href="/now">{t("crashFallback.backToNow")}</ButtonAnchor>
        </div>
      </div>
    </main>
  );
}

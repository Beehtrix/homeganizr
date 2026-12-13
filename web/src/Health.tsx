import { useTranslation } from "react-i18next";
import { ServerMessage } from "./api/serverMessage";
import { useHealth } from "./health/queries";
import styles from "./Health.module.css";

/** A quiet footer line that proves the link to the API. */
export function Health() {
  const { t } = useTranslation();
  const { data, error, isPending } = useHealth();

  if (isPending) return <p className={styles.health}>{t("health.checking")}</p>;
  // Only the server's own message goes into the sentence. A browser's error text ("Failed to fetch") is English.
  if (error instanceof ServerMessage)
    return <p className={styles.health}>{t("health.unavailable", { message: error.message })}</p>;
  if (error) return <p className={styles.health}>{t("health.noAnswer")}</p>;
  return <p className={styles.health}>{t("health.ok", { status: data.status, version: data.version })}</p>;
}

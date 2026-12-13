import { useTranslation } from "react-i18next";
import { Icon } from "../../shell/icons";
import styles from "./TimePlate.module.css";

/**
 * The small flat plate that shows a task's time of day: yellow pixel type on a sunk well. One look for every time,
 * whether it has passed or not (the clock never changes it).
 */
export function TimePlate({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  return (
    <span className={styles.plate}>
      <Icon name="time" />
      <span className="sr-only">{t("time.at")} </span>
      <time dateTime={value}>{label}</time>
    </span>
  );
}

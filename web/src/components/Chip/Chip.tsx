import { useTranslation } from "react-i18next";
import styles from "./Chip.module.css";

export type MemberColor = "magenta" | "yellow" | "lime" | "violet" | "sky";

export type ChipProps =
  | { variant: "person"; name: string; color?: MemberColor }
  | { variant: "room"; name: string }
  | { variant: "nobody" }
  | { variant: "noRoom" };

/**
 * Flat information, never a control. A person carries a coloured initial block, a room a cyan outline.
 * Cyan is never a person's colour.
 */
export function Chip(props: ChipProps) {
  const { t } = useTranslation();
  if (props.variant === "person") {
    const color = props.color ?? "magenta";
    return (
      <span className={[styles.chip, styles[color]].join(" ")}>
        <span className={styles.mark} aria-hidden="true">
          {props.name.slice(0, 1).toUpperCase()}
        </span>
        <span className={styles.name}>{props.name}</span>
      </span>
    );
  }
  if (props.variant === "room") {
    return (
      <span className={[styles.chip, styles.room].join(" ")}>
        <span className={styles.name}>{props.name}</span>
      </span>
    );
  }
  return (
    <span className={[styles.chip, styles.none].join(" ")}>
      {props.variant === "nobody" ? t("chip.nobody") : t("chip.noRoom")}
    </span>
  );
}

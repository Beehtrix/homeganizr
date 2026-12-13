import { useTranslation } from "react-i18next";
import { Button } from "../Button/Button";
import { secondClick } from "../../lib/secondClick";
import { Label } from "../Type/Type";
import styles from "./UndoRow.module.css";

export type UndoRowProps = {
  kind: "done" | "discarded";
  onUndo?: () => void;
  /** The key's accessible name, when the visible "Undo" is not enough to tell this row's key from another's. */
  name?: string;
  /** When the next one is, said in words, for a task that repeats ("Next one on Mon 4 Jan."). Nothing more is said when absent. */
  next?: string;
  /** Review page only: freeze the draining bar at this fraction (0 to 1) left. */
  frozenAt?: number;
};

/**
 * The undo state of a task row: what happened, an Undo key and a bar that runs down over 6 seconds.
 * Render it inside a TaskCard (its `undo` slot). The card owns the timeout that removes the row.
 */
export function UndoRow({ kind, onUndo, name, next, frozenAt }: UndoRowProps) {
  const { t } = useTranslation();
  return (
    <div className={[styles.undo, kind === "discarded" && styles.discarded].filter(Boolean).join(" ")}>
      <p className={styles.text}>
        {kind === "done" ? t("undo.done") : t("undo.discarded")}
        <Label>{t("undo.leaves")}</Label>
        {next ? <span className={styles.next}>{next}</span> : null}
      </p>
      <Button
        variant="secondary"
        size="sm"
        className={styles.button}
        onClick={(e) => {
          if (!secondClick(e.nativeEvent)) onUndo?.();
        }}
        aria-label={name}
        data-undo=""
      >
        {t("undo.undo")}
      </Button>
      <span
        className={styles.timer}
        aria-hidden="true"
        style={frozenAt === undefined ? undefined : { animation: "none", transform: `scaleX(${frozenAt})` }}
      />
    </div>
  );
}

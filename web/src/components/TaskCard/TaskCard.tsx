import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Button } from "../Button/Button";
import { Checkbox } from "../Checkbox/Checkbox";
import { TimePlate } from "../TimePlate/TimePlate";
import { secondClick } from "../../lib/secondClick";
import styles from "./TaskCard.module.css";

export type TaskCardStatus = "open" | "done" | "done-pending" | "discarded-pending";

export type TaskCardProps = {
  /** Plain text title; also names the complete and discard controls. */
  title: string;
  /** Where the title links to (the task editor). */
  href?: string;
  /** The wall-clock time and its display text in the member’s format. */
  time?: { value: string; label: string };
  /** One plain line: when, and the schedule in words. */
  meta?: ReactNode;
  /** Chips for the person and the room. */
  chips?: ReactNode;
  status?: TaskCardStatus;
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Shows the Discard key when given. */
  onDiscard?: () => void;
  /** The undo row, shown in the pending states. */
  undo?: ReactNode;
  compact?: boolean;
  /** What the router should remember when the title is followed (where the editor comes back to). */
  linkState?: unknown;
  /** Names the row in the page (`data-row-id`, with `data-pending` saying "done" or "discarded" while it waits), so that a screen can find it to move focus. */
  rowId?: string;
  /** The row folds away: its height, padding and opacity run down. Not used with reduced motion (the row just goes). */
  leaving?: boolean;
  /**
   * A request about it is awaited: the check and Discard are busy (aria-disabled, still focusable) and do nothing when
   * pressed.
   */
  busy?: boolean;
  /**
   * A row that can only be read (a projection of a later date): no check and no Discard, and nothing in their place but
   * the room they take, so that its title lines up with the rows that have them.
   */
  plain?: boolean;
  /** Names the check when "Done: title" is not the right word ("Done early: title"). */
  checkLabel?: string;
};

/**
 * The shell of a task row: complete control, title, plain-language meta, chips and a quiet Discard key.
 * It holds no task logic; callers pass data and handlers. The date is stated in text and nothing changes colour.
 */
export function TaskCard({
  title,
  href,
  time,
  meta,
  chips,
  status = "open",
  checked,
  onCheckedChange,
  onDiscard,
  undo,
  compact,
  linkState,
  rowId,
  leaving,
  busy,
  plain,
  checkLabel,
}: TaskCardProps) {
  const { t } = useTranslation();
  const isDone = status === "done" || status === "done-pending";
  const cls = [
    styles.task,
    isDone && styles.done,
    (status === "done-pending" || status === "discarded-pending") && styles.pending,
    status === "discarded-pending" && styles.discarded,
    compact && styles.compact,
    plain && styles.plain,
    leaving && styles.leaving,
  ]
    .filter(Boolean)
    .join(" ");

  const row = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const el = row.current;
    if (!leaving || !el) return;
    // The height is pinned first so that it can run down to nothing.
    el.style.height = `${el.offsetHeight}px`;
    void el.offsetHeight;
    el.style.height = "0px";
    el.style.paddingTop = el.style.paddingBottom = "0px";
    el.style.borderWidth = "0px";
  }, [leaving]);

  return (
    <li
      className={cls}
      ref={row}
      data-row-id={rowId}
      data-pending={status === "done-pending" ? "done" : status === "discarded-pending" ? "discarded" : undefined}
    >
      <span className={styles.check}>
        {plain ? null : (
          <Checkbox
            label={checkLabel ?? t("taskCard.doneLabel", { title })}
            checked={checked ?? isDone}
            onChange={(e) => {
              if (!busy && !secondClick(e.nativeEvent)) onCheckedChange?.(e.target.checked);
            }}
            readOnly={!onCheckedChange}
            aria-disabled={busy || undefined}
            tabIndex={status.endsWith("pending") ? -1 : undefined}
          />
        )}
      </span>
      <div>
        {time ? (
          <p className={styles.time}>
            <TimePlate value={time.value} label={time.label} />
          </p>
        ) : null}
        {href ? (
          <Link className={styles.title} to={href} state={linkState}>
            {title}
          </Link>
        ) : (
          <span className={styles.title}>{title}</span>
        )}
        {meta ? <p className={styles.meta}>{meta}</p> : null}
        {chips || onDiscard ? (
          <div className={styles.foot}>
            {chips ? <div className={styles.chips}>{chips}</div> : null}
            {onDiscard ? (
              <Button
                variant="discard"
                size="sm"
                className={styles.discard}
                aria-label={t("taskCard.discardLabel", { title })}
                data-discard=""
                aria-disabled={busy || undefined}
                onClick={(e) => {
                  if (!busy && !secondClick(e.nativeEvent)) onDiscard();
                }}
              >
                {t("taskCard.discard")}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {status.endsWith("pending") ? undo : null}
    </li>
  );
}

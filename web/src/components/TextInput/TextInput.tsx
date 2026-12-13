import { useId, type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes } from "react";
import type { PreviewState } from "../preview";
import styles from "./TextInput.module.css";

type Common = {
  /** The visible label. */
  label: string;
  /** Short help shown with the field. */
  hint?: ReactNode;
  hintBefore?: boolean;
  /** The label is read but not drawn, when the field sits in a row of words that already says what it is. */
  hideLabel?: boolean;
  /** A small key beside a single-line input (for example Show/Hide on a password). */
  action?: ReactNode;
  previewState?: PreviewState;
};

export type TextInputProps = Common &
  (
    | ({ multiline?: false; look?: "num" | "date" | "time" | "title"; ref?: Ref<HTMLInputElement> } & Omit<
        InputHTMLAttributes<HTMLInputElement>,
        "className"
      >)
    | ({ multiline: true; look?: undefined } & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className">)
  );

/** A well sunk into the page: you type into it. */
export function TextInput(props: TextInputProps) {
  const autoId = useId();
  const { label, hint, hintBefore, hideLabel, action, previewState, multiline, look, ...rest } = props;
  const id = (rest as { id?: string }).id ?? autoId;
  const hintId = hint ? `${id}-hint` : undefined;
  const cls = [styles.input, multiline && styles.multiline, look && styles[look]].filter(Boolean).join(" ");
  const describedBy =
    [(rest as { "aria-describedby"?: string })["aria-describedby"], hintId].filter(Boolean).join(" ") || undefined;
  const common = { id, className: cls, "aria-describedby": describedBy, "data-preview": previewState };
  const help = hint ? (
    <span className={styles.hint} id={hintId}>
      {hint}
    </span>
  ) : null;

  return (
    <div className={styles.field}>
      <label className={hideLabel ? "sr-only" : styles.label} htmlFor={id}>
        {label}
      </label>
      {hintBefore ? help : null}
      {multiline ? (
        <textarea rows={3} {...(rest as TextareaHTMLAttributes<HTMLTextAreaElement>)} {...common} />
      ) : (
        <div className={action ? styles.withAction : undefined}>
          <input
            type="text"
            {...(rest as InputHTMLAttributes<HTMLInputElement>)}
            {...common}
            tabIndex={previewState ? -1 : (rest as InputHTMLAttributes<HTMLInputElement>).tabIndex}
          />
          {action}
        </div>
      )}
      {hintBefore ? null : help}
    </div>
  );
}

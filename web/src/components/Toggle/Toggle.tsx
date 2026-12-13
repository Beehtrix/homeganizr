import type { InputHTMLAttributes } from "react";
import type { PreviewState } from "../preview";
import styles from "./Toggle.module.css";

export type ToggleProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> & {
  label: string;
  previewState?: PreviewState;
};

/** A raised block riding in a sunk track. On: it slides right and the track lights magenta. */
export function Toggle({ label, previewState, tabIndex, ...rest }: ToggleProps) {
  return (
    <label className={styles.toggle} data-preview={previewState}>
      <input className={styles.input} type="checkbox" role="switch" tabIndex={previewState ? -1 : tabIndex} {...rest} />
      <span className={styles.track}>
        <span className={styles.thumb} />
      </span>
      <span className={styles.label}>{label}</span>
    </label>
  );
}

import type { SelectHTMLAttributes } from "react";
import type { PreviewState } from "../preview";
import styles from "./Select.module.css";

export type SelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, "className"> & {
  /** Fill the width of the container. */
  block?: boolean;
  previewState?: PreviewState;
};

/** You press a select, so it is raised like a key. Give it a label or aria-label. */
export function Select({ block, previewState, tabIndex, children, ...rest }: SelectProps) {
  return (
    <span className={[styles.wrap, block && styles.block].filter(Boolean).join(" ")}>
      <select className={styles.select} data-preview={previewState} tabIndex={previewState ? -1 : tabIndex} {...rest}>
        {children}
      </select>
      <svg className={styles.arrow} viewBox="0 0 14 10" aria-hidden="true">
        <path d="M0 0h4v2h2v2h2V2h2V0h4v2h-2v2h-2v2H8v2H6V6H4V4H2V2H0z" />
      </svg>
    </span>
  );
}

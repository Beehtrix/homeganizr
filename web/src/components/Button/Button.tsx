import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { Link, type LinkProps } from "react-router";
import type { PreviewState } from "../preview";
import styles from "./Button.module.css";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "discard";
export type ButtonSize = "sm" | "md" | "lg";

type Look = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  /** Review page only: force a visual state. */
  previewState?: PreviewState;
};

function classes({ variant = "quiet", size = "md", block, className }: Look & { className?: string }) {
  return [styles.btn, styles[variant], size !== "md" && styles[size], block && styles.block, className]
    .filter(Boolean)
    .join(" ");
}

export type ButtonProps = Look &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className"> & { className?: string; ref?: Ref<HTMLButtonElement> };

/** A raised key. Pressing it moves it flush with the page; releasing pops it back. */
export function Button({ variant, size, block, previewState, className, type = "button", ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={classes({ variant, size, block, className })}
      data-preview={previewState}
      {...rest}
    />
  );
}

export type ButtonLinkProps = Look &
  Omit<LinkProps, "className"> & { className?: string; children: ReactNode; ref?: Ref<HTMLAnchorElement> };

/** A link that looks and presses like a Button. */
export function ButtonLink({ variant, size, block, previewState, className, ...rest }: ButtonLinkProps) {
  return <Link className={classes({ variant, size, block, className })} data-preview={previewState} {...rest} />;
}

type ButtonAnchorProps = Look & AnchorHTMLAttributes<HTMLAnchorElement> & { href: string };

/** A raised key for a browser navigation that can run outside the router. */
export function ButtonAnchor({ variant, size, block, previewState, className, ...rest }: ButtonAnchorProps) {
  return <a className={classes({ variant, size, block, className })} data-preview={previewState} {...rest} />;
}

/** The plus sign used in "Add task" keys. */
export function ButtonPlus() {
  return (
    <span className={styles.plus} aria-hidden="true">
      +
    </span>
  );
}

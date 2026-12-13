import { useEffect, useId, useRef, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Heading } from "../Type/Type";
import styles from "./Dialog.module.css";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export type DialogSurfaceProps = {
  /** Shown in the title bar, for example "Delete task". */
  barLabel: string;
  title: string;
  titleId?: string;
  children?: ReactNode;
  /** The keys. Put the safe choice first. */
  actions?: ReactNode;
  /** Static specimen: no dialog role. */
  specimen?: boolean;
  panelRef?: Ref<HTMLDivElement>;
  panelProps?: HTMLAttributes<HTMLDivElement>;
};

/** The look of the dialog without the behaviour; the /components page shows it inline. */
export function DialogSurface({
  barLabel,
  title,
  titleId,
  children,
  actions,
  specimen,
  panelRef,
  panelProps,
}: DialogSurfaceProps) {
  const { t } = useTranslation();
  const specimenProps = specimen ? { role: "group", "aria-label": t("dialog.specimenLabel", { name: barLabel }) } : {};
  return (
    <div ref={panelRef} className={styles.dialog} {...specimenProps} {...panelProps}>
      <div className={styles.bar}>
        <span>{barLabel}</span>
        <span aria-hidden="true">■ ■</span>
      </div>
      <div className={styles.body}>
        <Heading look="h2" as="h2" id={titleId}>
          {title}
        </Heading>
        {children}
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </div>
  );
}

export type DialogProps = Omit<DialogSurfaceProps, "titleId" | "specimen" | "panelRef" | "panelProps"> & {
  open: boolean;
  /** Called on Escape. The caller closes the dialog. */
  onClose: () => void;
};

/**
 * A modal dialog for actions that cannot be undone. Labelled by its title, moves focus in,
 * keeps Tab inside, closes on Escape and gives focus back to what opened it. The page behind is inert.
 */
export function Dialog({ open, onClose, ...surface }: DialogProps) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    const returnTo = document.activeElement as HTMLElement | null;
    const host = panel.current?.parentElement; // the overlay, a direct child of body
    const inerted: HTMLElement[] = [];
    for (const el of Array.from(document.body.children)) {
      if (el !== host && el instanceof HTMLElement && !el.hasAttribute("inert")) {
        el.setAttribute("inert", "");
        inerted.push(el);
      }
    }
    const scroll = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const first =
      panel.current?.querySelector<HTMLElement>("[data-autofocus]") ??
      panel.current?.querySelector<HTMLElement>(FOCUSABLE) ??
      panel.current;
    first?.focus();

    // On the document, not on the overlay: a click on the dimmed backdrop moves focus to body,
    // and Escape and the Tab trap must keep working from there.
    function onKeyDown(e: KeyboardEvent) {
      const root = panel.current;
      if (!root) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) {
        e.preventDefault();
        return;
      }
      const firstEl = items[0];
      const lastEl = items[items.length - 1];
      const active = document.activeElement;
      if (!active || !root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? lastEl : firstEl).focus();
      } else if (e.shiftKey && (active === firstEl || active === root)) {
        e.preventDefault();
        lastEl.focus();
      } else if (!e.shiftKey && active === lastEl) {
        e.preventDefault();
        firstEl.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      for (const el of inerted) el.removeAttribute("inert");
      document.body.style.overflow = scroll;
      returnTo?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div className={styles.overlay}>
      <DialogSurface
        {...surface}
        titleId={titleId}
        panelRef={panel}
        panelProps={{ role: "dialog", "aria-modal": true, "aria-labelledby": titleId, tabIndex: -1 }}
      />
    </div>,
    document.body,
  );
}

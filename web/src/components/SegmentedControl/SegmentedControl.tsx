import { useEffect, useRef, useState, type ReactNode } from "react";
import { Label } from "../Type/Type";
import type { PreviewState } from "../preview";
import styles from "./SegmentedControl.module.css";

export type SegmentedOption = {
  value: string;
  /** What is drawn on the key. */
  label: ReactNode;
  /** Accessible name when the label is an icon or abbreviation (for example "Mo" for Monday). */
  accessibleName?: string;
  /** A short example below the key’s label. */
  example?: string;
  disabled?: boolean;
  previewState?: PreviewState;
};

type Base = {
  /** Names the group for assistive technology and is shown as a small label unless hideLegend is set. */
  legend: string;
  hideLegend?: boolean;
  name: string;
  options: SegmentedOption[];
  size?: "md" | "sm";
  /** Keys share the width equally. */
  fill?: boolean;
  /** Draw keys as weekday-style square keys. */
  days?: boolean;
  /** Sideways scrolling row on the phone (filter keys). */
  scroll?: boolean;
  /** Busy while a request about it is awaited: the choice cannot change (aria-disabled, still focusable). */
  busy?: boolean;
  /** The id of a note that says something about the group (for example what is missing); the group is described by it. */
  describedBy?: string;
};

export type SegmentedControlProps = Base &
  (
    | { multiple?: false; reselect?: boolean; value: string; onChange: (value: string) => void }
    | { multiple: true; reselect?: never; value: string[]; onChange: (value: string[]) => void }
  );

/**
 * A row of separate keys. The chosen one is latched down and lit; the others stand proud.
 * Single choice is a radio group (arrow keys move the choice), multiple is a group of checkboxes.
 */
export function SegmentedControl(props: SegmentedControlProps) {
  const { legend, hideLegend, name, options, size = "md", fill, days, scroll, busy, describedBy } = props;
  const isOn = (v: string) => (props.multiple ? props.value.includes(v) : props.value === v);

  function toggle(v: string) {
    if (busy) return;
    if (props.multiple) {
      props.onChange(props.value.includes(v) ? props.value.filter((x) => x !== v) : [...props.value, v]);
    } else {
      props.onChange(v);
    }
  }

  const row = (
    <div
      className={[
        styles.seg,
        size === "sm" && styles.sm,
        fill && styles.fill,
        days && styles.days,
        options.some((option) => option.example) && styles.examples,
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {options.map((o) => (
        <label key={o.value} className={styles.opt} data-preview={o.previewState}>
          <input
            type={props.multiple ? "checkbox" : "radio"}
            name={name}
            value={o.value}
            checked={isOn(o.value)}
            disabled={o.disabled}
            aria-disabled={busy || undefined}
            tabIndex={o.previewState ? -1 : undefined}
            onChange={() => toggle(o.value)}
            onClick={
              props.reselect
                ? () => {
                    if (isOn(o.value)) toggle(o.value);
                  }
                : undefined
            }
          />
          <span className={styles.key} aria-hidden={o.accessibleName ? true : undefined}>
            {o.label}
            {o.example ? <span className={styles.example}>{o.example}</span> : null}
          </span>
          {o.accessibleName ? <span className="sr-only">{o.accessibleName}</span> : null}
        </label>
      ))}
    </div>
  );

  return (
    <fieldset className={styles.group} aria-describedby={describedBy}>
      <legend className={hideLegend ? "sr-only" : styles.legend}>
        {hideLegend ? legend : <Label>{legend}</Label>}
      </legend>
      {scroll ? <ScrollRow>{row}</ScrollRow> : row}
    </fieldset>
  );
}

/**
 * A row of keys that stays on one line and scrolls sideways. Where more keys wait past an edge, that edge fades
 * (`data-more`: "start", "end" or "both"), so that it can be seen there is more. Keyboard focus scrolls the row on its own.
 */
function ScrollRow({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState<string | undefined>(undefined);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const start = element.scrollLeft > 1;
      const end = element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
      setMore(start && end ? "both" : start ? "start" : end ? "end" : undefined);
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    if (element.firstElementChild) observer?.observe(element.firstElementChild);
    return () => {
      element.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, []);
  return (
    <div ref={box} className={styles.scroll} data-more={more}>
      {children}
    </div>
  );
}

export type FilterKeysProps = Omit<SegmentedControlProps, "size" | "scroll">;

/** Filter keys: small segmented keys in a row that scrolls sideways on the phone. */
export function FilterKeys(props: FilterKeysProps) {
  return <SegmentedControl {...(props as SegmentedControlProps)} size="sm" scroll />;
}

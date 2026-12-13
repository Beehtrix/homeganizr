import type { ReactNode } from "react";
import { Select, type SelectProps } from "../Select/Select";
import styles from "./TimeZone.module.css";

/** The time zone line ("Your days follow Paris", "Time zone: Paris") and, beside it, its key. Both screens that show a zone use it. */
export function TimeZoneRow({ line, children }: { line: ReactNode; children?: ReactNode }) {
  return (
    <div className={styles.tz}>
      <p className={styles.tzLine}>{line}</p>
      {children}
    </div>
  );
}

export type TimeZonePickerProps = Omit<SelectProps, "children" | "block" | "id" | "value" | "onChange"> & {
  id: string;
  /** The id of the whole picker, which the key that opens it points at. */
  pickerId: string;
  label: string;
  value: string;
  onChange: (zone: string) => void;
  /** The zones to choose from, by their full names. */
  zones: readonly string[];
  /** The name the browser reported when the server does not know the current one, offered so that the person can choose it. */
  alternate?: { value: string; label: string };
  /** Keys under the choice (Save and Cancel), when the picker saves by itself. */
  children?: ReactNode;
};

/** The time zone picker: a label over a select of full zone names. The create-household screen and House share it. */
export function TimeZonePicker({
  id,
  pickerId,
  label,
  value,
  onChange,
  zones,
  alternate,
  children,
  ...select
}: TimeZonePickerProps) {
  return (
    <div id={pickerId} className={styles.picker}>
      <label className={styles.pickerLabel} htmlFor={id}>
        {label}
      </label>
      <Select id={id} block value={value} onChange={(event) => onChange(event.target.value)} {...select}>
        {alternate ? <option value={alternate.value}>{alternate.label}</option> : null}
        {zones.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </Select>
      {children}
    </div>
  );
}

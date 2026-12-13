import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FilterKeys } from "../components/SegmentedControl/SegmentedControl";
import type { Room } from "../rooms/queries";
import type { HouseholdMember } from "../members/queries";
import type { Filter } from "./filter";
import styles from "./FilterPanel.module.css";

export type FilterPanelProps = {
  /** Names the form for assistive technology. */
  label: string;
  filter: Filter;
  /** The members other than the signed-in one, in the order House lists them. Undefined while they have not been read. */
  others: readonly HouseholdMember[] | undefined;
  /** The household's rooms in their order. Undefined while they have not been read. */
  rooms: readonly Room[] | undefined;
  onChange: (next: Partial<Filter>) => void;
  /** A field that sits in the panel before the keys (All tasks' Find). */
  children?: ReactNode;
  /** One column, for a narrow side panel. */
  stacked?: boolean;
};

/** A name that may be long: it stays on one line and is cut with an ellipsis, so that no key is wider than the screen. */
const name = (text: string) => (
  <span className={styles.name} title={text}>
    {text}
  </span>
);

/**
 * The Who and Room keys: a form of two groups of small keys that scroll sideways when they run past the screen. Who is
 * always there (Everyone, Mine, the other members, Nobody's); Room is there only when the household has rooms. Nothing
 * on the keys counts anything: a filter is a way to look, never a score.
 */
export function FilterPanel({ label, filter, others, rooms, onChange, children, stacked }: FilterPanelProps) {
  const { t } = useTranslation();
  return (
    <form
      data-filters=""
      className={[styles.filters, stacked && styles.stacked].filter(Boolean).join(" ")}
      aria-label={label}
      onSubmit={(event) => event.preventDefault()}
    >
      {children}
      <FilterKeys
        legend={t("filters.who")}
        name="who"
        value={filter.who}
        options={[
          { value: "all", label: t("filters.everyone") },
          { value: "me", label: t("filters.mine") },
          ...(others ?? []).map((member) => ({ value: member.id, label: name(member.name) })),
          { value: "none", label: t("filters.nobodys") },
        ]}
        onChange={(who: string) => onChange({ who })}
      />
      {rooms && rooms.length > 0 ? (
        <FilterKeys
          legend={t("filters.room")}
          name="room"
          value={filter.room}
          options={[
            { value: "all", label: t("filters.anyRoom") },
            ...rooms.map((room) => ({ value: room.id, label: name(room.name) })),
          ]}
          onChange={(room: string) => onChange({ room })}
        />
      ) : null}
    </form>
  );
}

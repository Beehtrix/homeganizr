import { useEffect, useRef, useState, type ReactNode } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Button, ButtonLink, ButtonPlus, type ButtonVariant } from "../../components/Button/Button";
import { Checkbox } from "../../components/Checkbox/Checkbox";
import { Chip } from "../../components/Chip/Chip";
import { Dialog, DialogSurface } from "../../components/Dialog/Dialog";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { SchedulePlain, type Schedule } from "../../components/SchedulePlain/SchedulePlain";
import { SectionHeader } from "../../components/SectionHeader/SectionHeader";
import { FilterKeys, SegmentedControl } from "../../components/SegmentedControl/SegmentedControl";
import { OptionCards } from "../../components/OptionCards/OptionCards";
import { NewVersionNote } from "../../components/NewVersionNote/NewVersionNote";
import { Select } from "../../components/Select/Select";
import { TaskCard } from "../../components/TaskCard/TaskCard";
import { TextInput } from "../../components/TextInput/TextInput";
import { Toggle } from "../../components/Toggle/Toggle";
import { Heading, Label, Logo } from "../../components/Type/Type";
import { UndoRow } from "../../components/UndoRow/UndoRow";
import type { PreviewState } from "../../components/preview";
import { Health } from "../../Health";
import { useFormat } from "../../i18n/format";
import { Icon } from "../../shell/icons";
import navStyles from "../../shell/AppShell.module.css";
import styles from "./ComponentsPage.module.css";

/** Specimen people. First names are data, not language: they are shown as they are in every language. */
const people = { julien: "Julien", sam: "Sam", noor: "Noor", vera: "Vera", ines: "Ines" };

/** Specimen dates: a Wednesday and the Sunday before it. */
const wednesday = new Date(2026, 11, 2);
const sunday = new Date(2026, 10, 29);

type Variant = [label: string, state?: PreviewState, disabled?: boolean];

function useStates(): Variant[] {
  const { t } = useTranslation();
  return [
    [t("sheet.states.rest")],
    [t("sheet.states.hover"), "hover"],
    [t("sheet.states.pressed"), "pressed"],
    [t("sheet.states.focus"), "focus"],
    [t("sheet.states.disabled"), undefined, true],
  ];
}

function Spec({ id, title, note, children }: { id: string; title: string; note: string; children: ReactNode }) {
  return (
    <section className={styles.spec} id={id} aria-labelledby={`${id}-h`}>
      <div className={styles.specHead}>
        <Heading look="h2" tint="cyan" id={`${id}-h`}>
          {title}
        </Heading>
        <p className={styles.specNote}>{note}</p>
      </div>
      {children}
    </section>
  );
}

function Sub({ children }: { children: ReactNode }) {
  return (
    <Label as="h3" className={styles.sub}>
      {children}
    </Label>
  );
}

function State({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.state}>
      <div className={styles.demo}>{children}</div>
      <Label>{label}</Label>
    </div>
  );
}

/** A colour role, with the value it resolves to right now. */
function Swatch({ token }: { token: string }) {
  const [value, setValue] = useState("");
  const chip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (chip.current) setValue(getComputedStyle(chip.current).backgroundColor);
  }, []);
  return (
    <div className={styles.swatch}>
      <div ref={chip} className={styles.swatchChip} style={{ background: `var(--${token})` }} />
      <div className={styles.swatchText}>
        <span className={styles.swatchName}>{token}</span>
        <span className={styles.swatchValue}>{value}</span>
      </div>
    </div>
  );
}

function Swatches({ tokens }: { tokens: string[] }) {
  return (
    <div className={styles.swatches}>
      {tokens.map((t) => (
        <Swatch key={t} token={t} />
      ))}
    </div>
  );
}

function ButtonStates({ variant, children }: { variant: ButtonVariant; children: string }) {
  const states = useStates();
  return (
    <div className={`${styles.specimen} ${styles.onPage} ${styles.states}`}>
      {states.map(([label, previewState, disabled]) => (
        <State key={label} label={label}>
          <Button
            variant={variant}
            previewState={previewState}
            disabled={disabled}
            tabIndex={previewState ? -1 : undefined}
          >
            {children}
          </Button>
        </State>
      ))}
    </div>
  );
}

/** A day as the contract writes it, counted from today, so the samples never go stale. */
function dayFromToday(offset: { days?: number; months?: number }) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + (offset.months ?? 0), now.getDate() + (offset.days ?? 0));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** One sample per pattern, and one the server refuses (it ends before it starts). */
type SampleKey =
  "oneOffDay" | "oneOffNoDate" | "afterCompletion" | "interval" | "weekdays" | "dayOfMonth" | "nthWeekday" | "invalid";
function scheduleSamples(): [key: SampleKey, schedule: Schedule][] {
  const from = dayFromToday({});
  return [
    ["oneOffDay", { kind: "oneOff", when: { mode: "scheduledDay", date: dayFromToday({ months: 1 }) } }],
    ["oneOffNoDate", { kind: "oneOff", when: { mode: "noDate" } }],
    ["afterCompletion", { kind: "afterCompletion", every: 1, unit: "months", firstDue: dayFromToday({ days: 7 }) }],
    ["interval", { kind: "calendar", from, rule: { pattern: "interval", every: 2, unit: "weeks" } }],
    ["weekdays", { kind: "calendar", from, rule: { pattern: "weekdays", every: 1, weekdays: ["monday", "thursday"] } }],
    ["dayOfMonth", { kind: "calendar", from, rule: { pattern: "dayOfMonth", every: 1, day: 31 } }],
    [
      "nthWeekday",
      { kind: "calendar", from, rule: { pattern: "nthWeekday", every: 3, ordinal: "first", weekday: "wednesday" } },
    ],
    [
      "invalid",
      {
        kind: "calendar",
        from,
        end: dayFromToday({ days: -1 }),
        rule: { pattern: "interval", every: 1, unit: "weeks" },
      },
    ],
  ];
}

export default function ComponentsPage() {
  const { t } = useTranslation();
  const format = useFormat();
  const states = useStates();
  const toc = [
    ["colour", t("sheet.toc.colour")],
    ["type", t("sheet.toc.type")],
    ["buttons", t("sheet.toc.buttons")],
    ["check", t("sheet.toc.check")],
    ["toggle", t("sheet.toc.toggle")],
    ["seg", t("sheet.toc.seg")],
    ["cards", t("sheet.toc.cards")],
    ["fields", t("sheet.toc.fields")],
    ["chips", t("sheet.toc.chips")],
    ["task", t("sheet.toc.task")],
    ["undo", t("sheet.toc.undo")],
    ["newVersion", t("sheet.toc.newVersion")],
    ["empty", t("sheet.toc.empty")],
    ["section", t("sheet.toc.section")],
    ["nav", t("sheet.toc.nav")],
    ["dialog", t("sheet.toc.dialog")],
    ["schedule", t("sheet.toc.schedule")],
    ["server", t("sheet.toc.server")],
  ] as const;
  // Fixed for the life of the page: the query key is the request, so a new object each render would not matter, but a new day would.
  const [samples] = useState(scheduleSamples);
  const sampleLabels: Record<SampleKey, string> = {
    oneOffDay: t("sheet.schedule.samples.oneOffDay"),
    oneOffNoDate: t("sheet.schedule.samples.oneOffNoDate"),
    afterCompletion: t("sheet.schedule.samples.afterCompletion"),
    interval: t("sheet.schedule.samples.interval"),
    weekdays: t("sheet.schedule.samples.weekdays"),
    dayOfMonth: t("sheet.schedule.samples.dayOfMonth"),
    nthWeekday: t("sheet.schedule.samples.nthWeekday"),
    invalid: t("sheet.schedule.samples.invalid"),
  };
  const [kind, setKind] = useState("one");
  const [who, setWho] = useState("all");
  const [days, setDays] = useState<string[]>(["mo", "th"]);
  const [room, setRoom] = useState("garage");
  const [open, setOpen] = useState(false);

  const segStates = [
    ["rest", t("sheet.states.rest"), undefined, false, false],
    ["hover", t("sheet.states.hover"), "hover", false, false],
    ["pressed", t("sheet.states.pressed"), "pressed", false, false],
    ["selected", t("sheet.states.selected"), undefined, true, false],
    ["focus", t("sheet.states.focus"), "focus", false, false],
    ["disabled", t("sheet.states.disabled"), undefined, false, true],
  ] as const;

  return (
    <div className={styles.doc}>
      <header className={styles.top}>
        <div>
          <Link to="/now" className={styles.logoLink} aria-label={t("sheet.logoLink")}>
            <Logo />
          </Link>
          <Label as="h1" tint="yellow" className={styles.sheetLabel}>
            {t("sheet.title")}
          </Label>
        </div>
        <nav className={styles.links} aria-label={t("sheet.screensNav")}>
          <ButtonLink to="/now" variant="quiet" size="sm">
            {t("sheet.screens.now")}
          </ButtonLink>
          <ButtonLink to="/upcoming" variant="quiet" size="sm">
            {t("sheet.screens.upcoming")}
          </ButtonLink>
          <ButtonLink to="/tasks" variant="quiet" size="sm">
            {t("sheet.screens.tasks")}
          </ButtonLink>
          <ButtonLink to="/tasks/new" variant="quiet" size="sm">
            {t("sheet.screens.editor")}
          </ButtonLink>
          <ButtonLink to="/house" variant="quiet" size="sm">
            {t("sheet.screens.house")}
          </ButtonLink>
          <ButtonLink to="/signin" variant="quiet" size="sm">
            {t("sheet.screens.signIn")}
          </ButtonLink>
        </nav>
      </header>

      <nav className={styles.toc} aria-label={t("sheet.tocLabel")}>
        <Label>{t("sheet.tocLabel")}</Label>
        {toc.map(([id, text]) => (
          <a key={id} href={`#${id}`}>
            {text}
          </a>
        ))}
      </nav>

      <main>
        <Spec id="colour" title={t("sheet.colour.title")} note={t("sheet.colour.note")}>
          <Sub>{t("sheet.colour.surfaces")}</Sub>
          <Swatches
            tokens={["surface-well", "surface-page", "surface-card", "surface-key", "border-line", "border-key"]}
          />
          <Sub>{t("sheet.colour.accents")}</Sub>
          <Swatches
            tokens={[
              "action-face",
              "action-slab",
              "state-lit",
              "state-slab",
              "state-soft",
              "label-accent",
              "label-accent-slab",
            ]}
          />
          <Sub>{t("sheet.colour.members")}</Sub>
          <Swatches tokens={["member-magenta", "member-yellow", "member-lime", "member-violet", "member-sky"]} />
          <Sub>{t("sheet.colour.text")}</Sub>
          <Swatches tokens={["text-strong", "text-dim", "text-faint", "text-off"]} />
        </Spec>

        <Spec id="type" title={t("sheet.type.title")} note={t("sheet.type.note")}>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.mega")}</Label>
            <Heading look="mega" as="p">
              {t("sheet.type.sampleMega")}
            </Heading>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.h1")}</Label>
            <Heading look="h1" as="p">
              {t("sheet.type.sampleH1")}
            </Heading>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.h2")}</Label>
            <Heading look="h2" as="p" tint="cyan">
              {t("sheet.type.sampleH2")}
            </Heading>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.h3")}</Label>
            <Heading look="h3" as="p">
              {t("sheet.type.sampleH3")}
            </Heading>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.taskTitle")}</Label>
            <p style={{ fontSize: "1.0625rem", fontWeight: 700 }}>{t("sheet.type.sampleTaskTitle")}</p>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.body")}</Label>
            <p>{t("sheet.type.sampleBody")}</p>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.small")}</Label>
            <p style={{ fontSize: "var(--fs-small)", color: "var(--text-dim)" }}>{t("sheet.type.sampleSmall")}</p>
          </div>
          <div className={styles.typeRow}>
            <Label>{t("sheet.type.label")}</Label>
            <Label as="p">{t("sheet.type.sampleLabel", { date: format.longDate(wednesday) })}</Label>
          </div>
        </Spec>

        <Spec id="buttons" title={t("sheet.buttons.title")} note={t("sheet.buttons.note")}>
          <Sub>{t("sheet.buttons.primary")}</Sub>
          <ButtonStates variant="primary">{t("sheet.buttons.save")}</ButtonStates>
          <Sub>{t("sheet.buttons.secondary")}</Sub>
          <ButtonStates variant="secondary">{t("sheet.buttons.edit")}</ButtonStates>
          <Sub>{t("sheet.buttons.quiet")}</Sub>
          <ButtonStates variant="quiet">{t("sheet.buttons.cancel")}</ButtonStates>
          <Sub>{t("sheet.buttons.discard")}</Sub>
          <ButtonStates variant="discard">{t("sheet.buttons.discardKey")}</ButtonStates>
          <Sub>{t("sheet.buttons.sizes")}</Sub>
          <div className={`${styles.specimen} ${styles.onPage} ${styles.row}`}>
            <Button variant="primary" size="lg">
              <ButtonPlus /> {t("sheet.buttons.addTask")}
            </Button>
            <Button variant="secondary">{t("sheet.buttons.default")}</Button>
            <Button variant="quiet" size="sm">
              {t("sheet.buttons.small")}
            </Button>
          </div>
        </Spec>

        <Spec id="check" title={t("sheet.check.title")} note={t("sheet.check.note")}>
          <div className={`${styles.specimen} ${styles.states}`}>
            <State label={t("sheet.states.rest")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.rest") })} />
            </State>
            <State label={t("sheet.states.hover")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.hover") })} previewState="hover" />
            </State>
            <State label={t("sheet.states.pressed")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.pressed") })} previewState="pressed" />
            </State>
            <State label={t("sheet.states.done")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.done") })} defaultChecked />
            </State>
            <State label={t("sheet.states.focus")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.focus") })} previewState="focus" />
            </State>
            <State label={t("sheet.states.disabled")}>
              <Checkbox label={t("sheet.check.example", { state: t("sheet.states.disabled") })} disabled />
            </State>
          </div>
        </Spec>

        <Spec id="toggle" title={t("sheet.toggle.title")} note={t("sheet.toggle.note")}>
          <div className={`${styles.specimen} ${styles.states} ${styles.statesWide}`}>
            <State label={t("sheet.states.off")}>
              <Toggle label={t("sheet.toggle.label")} />
            </State>
            <State label={t("sheet.states.on")}>
              <Toggle label={t("sheet.toggle.label")} defaultChecked />
            </State>
            <State label={t("sheet.states.pressed")}>
              <Toggle label={t("sheet.toggle.label")} previewState="pressed" />
            </State>
            <State label={t("sheet.states.focus")}>
              <Toggle label={t("sheet.toggle.label")} previewState="focus" />
            </State>
            <State label={t("sheet.states.disabled")}>
              <Toggle label={t("sheet.toggle.label")} disabled />
            </State>
          </div>
        </Spec>

        <Spec id="seg" title={t("sheet.seg.title")} note={t("sheet.seg.note")}>
          <div className={styles.specimen}>
            <div className={`${styles.cols} ${styles.cols2}`}>
              <SegmentedControl
                legend={t("sheet.seg.default")}
                name="demo-who"
                value={who}
                onChange={setWho}
                options={[
                  { value: "all", label: t("sheet.seg.everyone") },
                  { value: "mine", label: t("sheet.seg.mine") },
                  { value: "sam", label: people.sam },
                ]}
              />
              <SegmentedControl
                legend={t("sheet.seg.weekdays")}
                name="demo-days"
                multiple
                days
                value={days}
                onChange={setDays}
                options={[
                  { value: "mo", label: t("sheet.seg.days.mo"), accessibleName: t("sheet.seg.days.monday") },
                  { value: "tu", label: t("sheet.seg.days.tu"), accessibleName: t("sheet.seg.days.tuesday") },
                  { value: "we", label: t("sheet.seg.days.we"), accessibleName: t("sheet.seg.days.wednesday") },
                  { value: "th", label: t("sheet.seg.days.th"), accessibleName: t("sheet.seg.days.thursday") },
                  { value: "fr", label: t("sheet.seg.days.fr"), accessibleName: t("sheet.seg.days.friday") },
                ]}
              />
              <FilterKeys
                legend={t("sheet.seg.filterKeys")}
                name="demo-room"
                value={room}
                onChange={setRoom}
                options={[
                  { value: "any", label: t("sheet.seg.anyRoom") },
                  { value: "garage", label: t("sheet.seg.garage") },
                  { value: "attic", label: t("sheet.seg.attic") },
                ]}
              />
            </div>
          </div>
          <div className={`${styles.specimen} ${styles.states}`}>
            {segStates.map(([id, label, previewState, selected, disabled]) => (
              <State key={id} label={label}>
                <SegmentedControl
                  legend={t("sheet.seg.stateExample", { state: label })}
                  hideLegend
                  name={`demo-state-${id}`}
                  value={selected ? "garage" : ""}
                  onChange={() => {}}
                  options={[{ value: "garage", label: t("sheet.seg.garage"), previewState, disabled }]}
                />
              </State>
            ))}
          </div>
        </Spec>

        <Spec id="cards" title={t("sheet.cards.title")} note={t("sheet.cards.note")}>
          <div className={styles.specimen}>
            <OptionCards
              legend={t("sheet.cards.legend")}
              name="demo-kind"
              value={kind}
              onChange={setKind}
              options={[
                { value: "one", title: t("sheet.cards.oneTitle"), text: t("sheet.cards.oneText") },
                { value: "two", title: t("sheet.cards.twoTitle"), text: t("sheet.cards.twoText") },
              ]}
            />
          </div>
          <div className={`${styles.specimen} ${styles.states} ${styles.statesWide}`}>
            {segStates.map(([id, label, previewState, selected, disabled]) => (
              <State key={id} label={label}>
                <OptionCards
                  legend={t("sheet.cards.stateExample", { state: label })}
                  name={`demo-card-${id}`}
                  value={selected ? "one" : ""}
                  busy={disabled}
                  onChange={() => {}}
                  options={[
                    { value: "one", title: t("sheet.cards.oneTitle"), text: t("sheet.cards.oneText"), previewState },
                  ]}
                />
              </State>
            ))}
          </div>
        </Spec>

        <Spec id="fields" title={t("sheet.fields.title")} note={t("sheet.fields.note")}>
          <div className={styles.specimen}>
            <div className={`${styles.cols} ${styles.cols2}`}>
              <TextInput label={t("sheet.fields.titleLabel")} defaultValue={t("sheet.fields.titleValue")} />
              <TextInput label={t("sheet.fields.titleEmpty")} placeholder={t("sheet.fields.titlePlaceholder")} />
              <TextInput
                label={t("sheet.fields.focus")}
                defaultValue={t("sheet.fields.focusValue")}
                previewState="focus"
              />
              <TextInput label={t("sheet.fields.disabled")} defaultValue={t("sheet.fields.disabledValue")} disabled />
              <TextInput
                label={t("sheet.fields.notes")}
                multiline
                defaultValue={t("sheet.fields.notesValue")}
                hint={t("sheet.fields.notesHint")}
              />
              <TextInput label={t("sheet.fields.interval")} look="num" type="number" defaultValue="3" />
            </div>
          </div>
          <div className={`${styles.specimen} ${styles.states}`}>
            {states.map(([label, previewState, disabled]) => (
              <State key={label} label={label}>
                <Select
                  aria-label={t("sheet.fields.room", { state: label })}
                  previewState={previewState}
                  disabled={disabled}
                >
                  <option>{t("sheet.fields.garage")}</option>
                  <option>{t("sheet.fields.kitchen")}</option>
                  <option>{t("sheet.fields.attic")}</option>
                  <option>{t("sheet.fields.garden")}</option>
                </Select>
              </State>
            ))}
          </div>
        </Spec>

        <Spec id="chips" title={t("sheet.chips.title")} note={t("sheet.chips.note")}>
          <div className={`${styles.specimen} ${styles.row}`}>
            <Chip variant="person" name={people.julien} color="magenta" />
            <Chip variant="person" name={people.sam} color="yellow" />
            <Chip variant="person" name={people.noor} color="lime" />
            <Chip variant="person" name={people.vera} color="violet" />
            <Chip variant="person" name={people.ines} color="sky" />
            <Chip variant="room" name={t("sheet.chips.kitchen")} />
            <Chip variant="room" name={t("sheet.chips.garage")} />
            <Chip variant="room" name={t("sheet.chips.attic")} />
            <Chip variant="nobody" />
            <Chip variant="noRoom" />
          </div>
        </Spec>

        <Spec id="task" title={t("sheet.task.title")} note={t("sheet.task.note")}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <ul className={styles.tasks}>
              <TaskCard
                title={t("sheet.task.curb")}
                href="/tasks/new"
                meta={t("sheet.task.curbMeta")}
                chips={
                  <>
                    <Chip variant="person" name={people.julien} />
                    <Chip variant="room" name={t("sheet.task.garage")} />
                  </>
                }
                onDiscard={() => {}}
              />
              <TaskCard
                title={t("sheet.task.gutters")}
                href="/tasks/new"
                meta={t("sheet.task.guttersMeta", { date: format.shortDate(sunday) })}
                chips={<Chip variant="room" name={t("sheet.task.garden")} />}
                onDiscard={() => {}}
              />
              <TaskCard
                title={t("sheet.task.smoke")}
                href="/tasks/new"
                meta={t("sheet.task.smokeMeta")}
                onDiscard={() => {}}
              />
              <TaskCard
                title={t("sheet.task.fridge")}
                href="/tasks/new"
                meta={t("sheet.task.fridgeMeta")}
                status="done"
                chips={<Chip variant="room" name={t("sheet.task.kitchen")} />}
              />
            </ul>
          </div>
        </Spec>

        <Spec id="undo" title={t("sheet.undo.title")} note={t("sheet.undo.note", { count: 6 })}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <ul className={styles.tasks}>
              <TaskCard
                title={t("sheet.undo.plant")}
                href="/tasks/new"
                meta={t("sheet.undo.plantMeta", { name: people.julien })}
                status="done-pending"
                chips={<Chip variant="person" name={people.sam} color="yellow" />}
                undo={<UndoRow kind="done" frozenAt={0.6} />}
              />
              <TaskCard
                title={t("sheet.undo.gutters")}
                href="/tasks/new"
                meta={t("sheet.undo.guttersMeta", { date: format.shortDate(sunday) })}
                status="discarded-pending"
                chips={<Chip variant="room" name={t("sheet.undo.garden")} />}
                undo={<UndoRow kind="discarded" frozenAt={0.35} />}
              />
            </ul>
            <Label as="p" className={styles.sub}>
              {t("sheet.undo.caption")}
            </Label>
          </div>
        </Spec>

        <Spec id="newVersion" title={t("sheet.newVersion.title")} note={t("sheet.newVersion.note")}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <NewVersionNote onRefresh={() => {}} />
          </div>
        </Spec>

        <Spec id="empty" title={t("sheet.empty.title")} note={t("sheet.empty.note")}>
          <div className={`${styles.cols} ${styles.cols2}`}>
            <EmptyState iconPath="M8 1l7 6h-2v8H9v-4H7v4H3V7H1z" title={t("sheet.empty.nothingTitle")}>
              {t("sheet.empty.nothingText")}
            </EmptyState>
            <EmptyState
              iconPath="M1 2h2v2H1zM5 2h10v2H5zM1 7h2v2H1zM5 7h10v2H5zM1 12h2v2H1zM5 12h10v2H5z"
              title={t("sheet.empty.noMatchTitle")}
              action={
                <Button variant="quiet" size="sm">
                  {t("sheet.empty.showAll")}
                </Button>
              }
            >
              {t("sheet.empty.noMatchText")}
            </EmptyState>
          </div>
        </Spec>

        <Spec id="section" title={t("sheet.section.title")} note={t("sheet.section.note")}>
          <div className={`${styles.specimen} ${styles.onPage} ${styles.maxw}`}>
            <SectionHeader title={t("sheet.section.today")} note={format.weekday(wednesday)} />
            <SectionHeader title={t("sheet.section.stillOpen")} note={t("sheet.section.fromEarlier")} />
          </div>
        </Spec>

        <Spec id="nav" title={t("sheet.nav.title")} note={t("sheet.nav.note")}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <nav className={styles.navSpecimen} aria-label={t("sheet.nav.example")}>
              <a href="#nav" className={navStyles.item} aria-current="page">
                <Icon name="now" />
                {t("shell.nav.now")}
              </a>
              <a href="#nav" className={navStyles.item}>
                <Icon name="upcoming" />
                {t("shell.nav.upcoming")}
              </a>
              <a href="#nav" className={navStyles.item}>
                <Icon name="tasks" />
                {t("shell.nav.tasks")}
              </a>
              <a href="#nav" className={`${navStyles.item} ${navStyles.addItem}`}>
                <Icon name="add" />
                {t("shell.nav.add")}
              </a>
            </nav>
            <div className={styles.row} style={{ marginTop: 18 }}>
              <Label>{t("sheet.nav.topBar")}</Label>
              <ButtonLink to="#nav" variant="quiet" size="sm" className={navStyles.railHouse}>
                <Icon name="house" />
                {t("shell.nav.house")}
              </ButtonLink>
              <ButtonLink to="#nav" variant="quiet" size="sm" className={navStyles.railHouse} aria-current="page">
                <Icon name="house" />
                {t("shell.nav.house")}
              </ButtonLink>
              <Label>{t("sheet.nav.restCurrent")}</Label>
            </div>
          </div>
        </Spec>

        <Spec id="dialog" title={t("sheet.dialog.title")} note={t("sheet.dialog.note")}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <DialogSurface
              specimen
              barLabel={t("sheet.dialog.bar")}
              title={t("sheet.dialog.heading")}
              actions={
                <>
                  <Button variant="quiet" tabIndex={-1}>
                    {t("sheet.dialog.keep")}
                  </Button>
                  <Button variant="discard" tabIndex={-1}>
                    {t("sheet.dialog.delete")}
                  </Button>
                </>
              }
            >
              <p>
                <Trans
                  i18nKey="sheet.dialog.body"
                  components={{ strong: <b style={{ color: "var(--text-strong)" }} /> }}
                />
              </p>
            </DialogSurface>
            <p style={{ marginTop: 22 }}>
              <Button variant="secondary" onClick={() => setOpen(true)}>
                {t("sheet.dialog.openReal")}
              </Button>
            </p>
          </div>
          <Dialog
            open={open}
            onClose={() => setOpen(false)}
            barLabel={t("sheet.dialog.bar")}
            title={t("sheet.dialog.heading")}
            actions={
              <>
                <Button variant="quiet" onClick={() => setOpen(false)}>
                  {t("sheet.dialog.keep")}
                </Button>
                <Button variant="discard" onClick={() => setOpen(false)}>
                  {t("sheet.dialog.delete")}
                </Button>
              </>
            }
          >
            <p>{t("sheet.dialog.demo")}</p>
          </Dialog>
        </Spec>

        <Spec id="schedule" title={t("sheet.schedule.title")} note={t("sheet.schedule.note")}>
          <div className={`${styles.specimen} ${styles.onPage} ${styles.samples}`}>
            {samples.map(([key, schedule]) => (
              <div key={key} className={styles.sample}>
                <Sub>{sampleLabels[key]}</Sub>
                <SchedulePlain schedule={schedule} />
              </div>
            ))}
          </div>
        </Spec>

        <Spec id="server" title={t("sheet.server.title")} note={t("sheet.server.note")}>
          <div className={`${styles.specimen} ${styles.onPage}`}>
            <Health />
          </div>
        </Spec>
      </main>
    </div>
  );
}

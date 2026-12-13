import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "../../components/Button/Button";
import { TextInput } from "../../components/TextInput/TextInput";
import { refusalOf, useRenameRoom, type Room } from "../../rooms/queries";
import { badLength, cleanName } from "../../rooms/roomName";
import { Icon } from "../../shell/icons";
import { RoomNote, type NameProblem } from "./RoomNote";
import styles from "./RoomsPanel.module.css";

export type Move = -1 | 1 | "first" | "last";

type Props = {
  room: Room;
  onMove: (move: Move) => void;
  onRemove: (room: Room) => void;
  /** Told when a new name was saved. */
  onRenamed?: () => void;
  say: (text: string) => void;
  /** The element that explains the handle to a screen reader. */
  helpId: string;
};

const reduceMotion = () =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * One room of the list. Renaming is in place and its state is this row's own: a live message that replaces the list
 * redraws the row with the same key, so an open form keeps what was typed. While a new name is being saved, the form
 * cannot be typed in, saved again or closed (its field and keys show they are busy), so what the answer does always
 * belongs to the text on screen.
 */
export function RoomRow({ room, onMove, onRemove, onRenamed, say, helpId }: Props) {
  const { t } = useTranslation();
  const { setNodeRef, setActivatorNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id: room.id,
  });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(room.name);
  const [problem, setProblem] = useState<NameProblem | null>(null);
  const [saving, setSaving] = useState(false);
  /** Set the moment a save is sent and cleared when it settles: a second press arrives before the next render. */
  const busy = useRef(false);
  const noteId = useId();
  const form = useRef<HTMLFormElement>(null);
  const renameKey = useRef<HTMLButtonElement>(null);
  const backToKey = useRef(false);
  const rename = useRenameRoom(room.id);

  const field = () => form.current?.querySelector("input") ?? null;

  // The form takes focus with its text selected, as the mockup does.
  useEffect(() => {
    if (!editing) return;
    const el = form.current?.querySelector("input");
    el?.focus();
    el?.select();
  }, [editing]);

  // Back to the Rename key once the form has gone and the key is drawn again.
  useEffect(() => {
    if (!editing && backToKey.current) {
      backToKey.current = false;
      renameKey.current?.focus();
    }
  }, [editing]);

  function open() {
    setDraft(room.name);
    setProblem(null);
    setEditing(true);
  }
  function close() {
    if (busy.current) return;
    backToKey.current = true;
    setEditing(false);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    if (badLength(draft)) {
      setProblem("invalid_name");
      field()?.focus();
      return;
    }
    const name = cleanName(draft);
    if (name === room.name) return close();
    busy.current = true;
    setSaving(true);
    void (async () => {
      let after: "close" | NameProblem;
      try {
        await rename(name);
        onRenamed?.();
        say(t("rooms.renamed", { name }));
        after = "close";
      } catch (error) {
        const reason = refusalOf(error);
        // someone removed it: the list refreshes by itself
        after =
          reason === "room_not_found"
            ? "close"
            : reason === "invalid_name" || reason === "room_name_taken"
              ? reason
              : "failed";
      }
      busy.current = false;
      setSaving(false);
      if (after === "close") return close();
      setProblem(after);
      field()?.focus();
    })();
  }

  function onFormKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  }

  function onHandleKey(event: KeyboardEvent) {
    const move: Move | null =
      event.key === "ArrowUp"
        ? -1
        : event.key === "ArrowDown"
          ? 1
          : event.key === "Home"
            ? "first"
            : event.key === "End"
              ? "last"
              : null;
    if (move === null) return;
    event.preventDefault();
    onMove(move);
  }

  const style = {
    transform: CSS.Transform.toString(transform && { ...transform, x: 0 }),
    transition: reduceMotion() ? undefined : transition,
  };

  if (editing) {
    return (
      <li ref={setNodeRef} style={style} className={`${styles.row} ${styles.edit}`} data-room-id={room.id}>
        <form ref={form} className={styles.form} onSubmit={submit} onKeyDown={onFormKey} noValidate>
          <div>
            <TextInput
              label={t("rooms.nameLabel")}
              value={draft}
              autoComplete="off"
              readOnly={saving}
              aria-disabled={saving || undefined}
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? noteId : undefined}
              onChange={(event) => {
                if (busy.current) return;
                setDraft(event.target.value);
                setProblem(null);
              }}
            />
            <RoomNote id={noteId} problem={problem} />
          </div>
          <span className={styles.keys}>
            <Button type="submit" variant="primary" size="sm" aria-disabled={saving || undefined}>
              {t("rooms.saveKey")}
            </Button>
            <Button size="sm" onClick={close} aria-disabled={saving || undefined}>
              {t("rooms.cancelKey")}
            </Button>
          </span>
        </form>
      </li>
    );
  }

  return (
    <li
      ref={setNodeRef}
      style={style}
      className={`${styles.row} ${isDragging ? styles.dragging : ""}`}
      data-room-id={room.id}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        className={styles.handle}
        aria-label={t("rooms.handleName", { name: room.name })}
        aria-describedby={helpId}
        data-room-key="handle"
        {...listeners}
        onKeyDown={onHandleKey}
      >
        <Icon name="grip" />
      </button>
      <span className={styles.main}>
        <span className={styles.name}>{room.name}</span>
      </span>
      <span className={styles.keys}>
        <Button
          ref={renameKey}
          size="sm"
          onClick={open}
          aria-label={t("rooms.renameName", { name: room.name })}
          data-room-key="rename"
        >
          {t("rooms.renameKey")}
        </Button>
        <Button
          variant="discard"
          size="sm"
          onClick={() => onRemove(room)}
          aria-label={t("rooms.removeName", { name: room.name })}
          data-room-key="remove"
        >
          {t("rooms.removeKey")}
        </Button>
      </span>
    </li>
  );
}

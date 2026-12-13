import { useEffect, useId, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { ServerMessage } from "../../api/serverMessage";
import { Button } from "../../components/Button/Button";
import { Dialog } from "../../components/Dialog/Dialog";
import { Toggle } from "../../components/Toggle/Toggle";
import { refusalOf, useTaskLife } from "../../tasks/queries";
import { Panel } from "../House/Panel";
import { EditorNote } from "./EditorNote";
import styles from "./EditorScreen.module.css";

export type LifePanelProps = {
  taskId: string;
  /** The saved task's title, for the dialog: not what is being typed. */
  title: string;
  /** What the server says: whether it is paused now, and whether it repeats (the switch is for a repeating task only). */
  paused: boolean;
  repeats: boolean;
  /** Where the editor returns to after a delete. */
  from: string;
  /**
   * Said before the delete is sent (true), and again if it was refused (false). The screen then keeps this panel on show
   * while the member's own delete is on its way, however a live read of the task answers meanwhile (404, once it is gone).
   */
  onDeleting: (active: boolean) => void;
};

/**
 * "Pause or delete": the Paused switch (a repeating task only) and the delete key with its confirmation. Both act at once
 * and are their own requests, never part of saving, so what is typed in the form is neither sent nor lost. One press, one
 * request: a ref is set when a request starts and cleared when it is answered.
 */
export function LifePanel({ taskId, title, paused, repeats, from, onDeleting }: LifePanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const life = useTaskLife(taskId);
  const headingId = useId();
  const noteId = useId();
  const hintId = useId();
  // What the switch was just set to, while its request is on its way; null otherwise (then the saved task decides).
  const [wanted, setWanted] = useState<boolean | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const switching = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteNote, setDeleteNote] = useState<string | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const deleteBusy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  async function setPaused(next: boolean) {
    if (switching.current) return;
    switching.current = true;
    setWanted(next);
    setNote(null);
    try {
      await (next ? life.pause() : life.resume());
    } catch (error) {
      // The server's own words for what it refused (a task that has ended, the household's limit); ours for anything else.
      if (mounted.current)
        setNote(
          error instanceof ServerMessage && refusalOf(error) !== "failed"
            ? error.message
            : t("screens.editor.noteFailed"),
        );
    } finally {
      switching.current = false;
      if (mounted.current) setWanted(null);
    }
  }

  async function confirmDelete() {
    if (deleteBusy.current) return;
    deleteBusy.current = true;
    setDeletePending(true);
    setDeleteNote(null);
    onDeleting(true);
    let gone = true;
    try {
      await life.remove();
    } catch (error) {
      gone = refusalOf(error) === "task_not_found"; // already gone is as good as deleted
    }
    deleteBusy.current = false;
    if (!mounted.current) return;
    setDeletePending(false);
    if (!gone) {
      onDeleting(false);
      return setDeleteNote(t("screens.editor.noteFailed"));
    }
    void navigate(from, { state: null });
  }

  function closeDelete() {
    if (deleteBusy.current) return;
    setDeleting(false);
    setDeleteNote(null);
  }

  const on = wanted ?? paused;
  return (
    <Panel id={headingId} title={t("screens.editor.lifePanel")}>
      <div className={styles.life}>
        {repeats ? (
          <div className={styles.lifeRow}>
            <Toggle
              label={t("screens.editor.pausedSwitch")}
              checked={on}
              aria-describedby={[hintId, note ? noteId : null].filter(Boolean).join(" ")}
              aria-disabled={wanted !== null || undefined}
              onChange={(event) => void setPaused(event.target.checked)}
            />
            <p id={hintId} className={styles.policyHint}>
              {t("screens.editor.pausedHint")}
            </p>
            <EditorNote id={noteId} text={note} />
          </div>
        ) : null}
        <div className={[styles.lifeRow, repeats && styles.lifeSub].filter(Boolean).join(" ")}>
          <p className={styles.policyHint}>{t("screens.editor.deleteHint")}</p>
          <Button variant="discard" className={styles.lifeDelete} onClick={() => setDeleting(true)}>
            {t("screens.editor.deleteKey")}
          </Button>
        </div>
      </div>
      <Dialog
        open={deleting}
        onClose={closeDelete}
        barLabel={t("screens.editor.deleteBar")}
        title={t("screens.editor.deleteTitle")}
        actions={
          <>
            <Button data-autofocus onClick={closeDelete} aria-disabled={deletePending || undefined}>
              {t("screens.editor.keepKey")}
            </Button>
            <Button variant="discard" onClick={() => void confirmDelete()} aria-disabled={deletePending || undefined}>
              {t("screens.editor.deleteConfirmKey")}
            </Button>
          </>
        }
      >
        <p>
          {repeats && !paused ? (
            <Trans
              i18nKey="screens.editor.deleteText"
              values={{ name: title }}
              components={{ b: <b className={styles.strong} /> }}
            />
          ) : (
            <Trans
              i18nKey="screens.editor.deleteTextOneOff"
              values={{ name: title }}
              components={{ b: <b className={styles.strong} /> }}
            />
          )}
        </p>
        <div role="status" aria-live="polite">
          {deleteNote ? <p className={styles.note}>{deleteNote}</p> : null}
        </div>
      </Dialog>
    </Panel>
  );
}

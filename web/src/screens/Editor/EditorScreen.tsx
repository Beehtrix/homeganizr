import { useState } from "react";
import { useLocation, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { pathWithFilter, searchOf } from "../../filters/filter";
import { ServerMessage } from "../../api/serverMessage";
import { Button, ButtonLink } from "../../components/Button/Button";
import { EmptyState } from "../../components/EmptyState/EmptyState";
import { useSingleShot } from "../../lib/useSingleShot";
import { useMembers } from "../../members/queries";
import { useRooms } from "../../rooms/queries";
import { useMe } from "../../session/queries";
import { PageHead } from "../../shell/PageHead";
import { backTarget, openedFromTasks, openedFromUpcoming } from "../../tasks/backTarget";
import { useNow, useTask } from "../../tasks/queries";
import { draftOf, newDraft } from "../../tasks/taskDraft";
import { EditorForm } from "./EditorForm";
import styles from "./EditorScreen.module.css";

/** The shape of a task's id (a UUID, as the server makes them). */
const taskIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The task editor, for a one-off task: `/tasks/new` and `/tasks/:taskId`. The form is drawn once everything it offers is
 * known (the household's day, its members and rooms, and the task when editing), and starts from that. What is typed
 * after that is the form's own: no later read replaces it.
 */
export function EditorScreen() {
  const { t } = useTranslation();
  const { taskId } = useParams();
  // An address that cannot name a task (not an id at all) is a task that is not here: nothing is asked.
  const malformed = taskId !== undefined && !taskIdPattern.test(taskId);
  const { state } = useLocation();
  const from = backTarget(state);
  const upcoming = openedFromUpcoming(state);
  const me = useMe().data;
  const now = useNow({ householdTimeZone: me?.household.time_zone });
  const members = useMembers();
  const rooms = useRooms();
  const task = useTask(malformed ? undefined : taskId);

  // This member's own delete, on its way: the read it brings on may say the task is gone before the delete has answered,
  // and the editor must still return to where it was opened from, not say the task is not here.
  const [deleting, setDeleting] = useState(false);
  const gone = malformed || (!deleting && task.error instanceof ServerMessage && task.error.status === 404);
  const failed = !gone && (now.isError || members.isError || rooms.isError || task.isError);
  const ready = now.data && members.data && rooms.data && (taskId === undefined || task.data);
  // One press, one round of reads: a second press while they are on their way asks nothing more.
  const once = useSingleShot();
  const retry = () =>
    void once(async () => {
      await Promise.all([
        now.isError ? now.refetch() : null,
        members.isError ? members.refetch() : null,
        rooms.isError ? rooms.refetch() : null,
        task.isError ? task.refetch() : null,
      ]);
    });

  return (
    <>
      <div className={styles.back}>
        <ButtonLink to={from} variant="quiet" size="sm">
          <span aria-hidden="true">◄</span> {t("screens.editor.back")}
        </ButtonLink>
      </div>
      <PageHead
        eyebrow={taskId ? t("screens.editor.editTask") : t("screens.editor.newTitle")}
        title={taskId ? (task.data?.title ?? t("screens.editor.editTask")) : t("screens.editor.newTitle")}
        showAdd={false}
        look="h1"
      />
      {gone ? (
        <EmptyState
          page
          title={t("screens.editor.gone")}
          action={
            <ButtonLink to={pathWithFilter("/now", searchOf(from))} variant="primary" size="sm">
              {t("screens.editor.goneAction")}
            </ButtonLink>
          }
        />
      ) : failed && !ready ? (
        <EmptyState
          title={t("screens.editor.loadFailed")}
          action={
            <Button size="sm" onClick={retry}>
              {t("screens.editor.retry")}
            </Button>
          }
        />
      ) : ready ? (
        <EditorForm
          key={taskId ?? "new"}
          taskId={taskId}
          initial={task.data ? draftOf(task.data, now.data.today) : newDraft(now.data.today)}
          members={members.data}
          rooms={rooms.data}
          today={now.data.today}
          from={from}
          onDeleting={setDeleting}
          returnsHere={upcoming || openedFromTasks(state)}
          completions={task.data?.done_before}
          current={
            task.data
              ? { title: task.data.title, paused: task.data.paused, repeats: task.data.schedule.kind !== "oneOff" }
              : undefined
          }
        />
      ) : (
        <p className={styles.hint}>{t("screens.editor.loading")}</p>
      )}
    </>
  );
}

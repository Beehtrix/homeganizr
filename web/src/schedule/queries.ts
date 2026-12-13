import { hashKey, keepPreviousData, queryOptions, skipToken, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import { ensureOk } from "../api/request";
import type { components } from "../api/gen/schema";
import { useLanguage } from "../i18n";
import type { TimeFormat } from "../i18n/format";
import type { Language } from "../i18n/languages";
import { invalidateEntries, memberKey } from "../lib/queryKeys";
import { useConfirmedMember } from "../session/queries";

export type Schedule = components["schemas"]["Schedule"];
export type MissPolicy = components["schemas"]["MissPolicy"];

const PREVIEW = "schedule-preview";
const debounceMs = 300;

export const scheduleKeys = {
  preview: (
    language: Language,
    schedule: Schedule | null,
    taskId?: string,
    missPolicy?: MissPolicy,
    timeOfDay?: string,
    timeFormat?: TimeFormat,
    today?: string,
  ) => memberKey(language, PREVIEW, schedule, { taskId, missPolicy, timeOfDay, timeFormat, today }),
};

/**
 * The server's restatement and dates for the schedule and policy the member would save. Keep the kind with the
 * answer so the dates retain their own assumptions when shown while a different schedule is being previewed.
 */
export const schedulePreviewQuery = (
  language: Language,
  schedule: Schedule | null,
  taskId?: string,
  missPolicy?: MissPolicy,
  timeOfDay?: string,
  timeFormat?: TimeFormat,
  today?: string,
) =>
  queryOptions({
    queryKey: scheduleKeys.preview(language, schedule, taskId, missPolicy, timeOfDay, timeFormat, today),
    retry: false,
    queryFn: schedule
      ? async ({ signal }) => ({
          ...ensureOk(
            await api.POST("/api/v1/schedule/preview", {
              body: schedule,
              signal,
              params: { query: { taskId, missPolicy, timeOfDay } },
            }),
          ),
          kind: schedule.kind,
        })
      : skipToken,
  });

export function useSchedulePreview(
  schedule: Schedule | null,
  taskId?: string,
  missPolicy?: MissPolicy,
  timeOfDay?: string,
  today?: string,
) {
  const language = useLanguage();
  const member = useConfirmedMember();
  const timeFormat = member?.time_format;
  const draft = hashKey([schedule, taskId, missPolicy, timeOfDay]);
  const valid = schedule !== null;
  const [settled, setSettled] = useState({ draft, valid });

  // Only a change from one valid schedule to another is waited out (the member is typing). The first preview, once
  // there is enough to ask about, and the end of an incomplete rule, do not wait.
  if (settled.draft !== draft && (!settled.valid || !valid)) setSettled({ draft, valid });
  useEffect(() => {
    if (settled.draft === draft || !settled.valid || !valid) return;
    const timer = window.setTimeout(() => setSettled({ draft, valid }), debounceMs);
    return () => window.clearTimeout(timer);
  }, [draft, valid, settled]);

  // Switch away from the old query as soon as the draft changes. Its answer can no longer replace the last
  // settled preview during the debounce, and focus and live invalidation cannot start another read of it.
  // Wait for the saved language before asking: authenticated responses follow the account's preferences.
  const ready = (draft === settled.draft || !settled.valid) && (!member || member.language === language);
  const result = useQuery({
    ...schedulePreviewQuery(
      language,
      ready ? schedule : null,
      taskId,
      ready ? missPolicy : undefined,
      ready ? timeOfDay : undefined,
      timeFormat,
      today,
    ),
    placeholderData: (previous, query) =>
      schedule &&
      (!member || member.language === language) &&
      query?.queryKey[1] === language &&
      query.queryKey[4].timeFormat === timeFormat &&
      query.queryKey[4].taskId === taskId
        ? keepPreviousData(previous)
        : undefined,
  });

  // A refusal stays until the next answer arrives, as the previous dates do: the failed query has no data to keep,
  // so it is kept here with what it answered (the task and the kind of schedule, counting from the last done day or
  // not). It outranks older placeholder dates, and goes with a real answer, a rule too incomplete to ask about, or a
  // different kind of draft.
  const shape = schedule ? hashKey([taskId, schedule.kind, "lastDone" in schedule]) : null;
  const [refusal, setRefusal] = useState<{ error: unknown; shape: string | null } | null>(null);
  if (result.error && refusal?.error !== result.error) setRefusal({ error: result.error, shape });
  else if (!result.error && refusal && (refusal.shape !== shape || (result.data && !result.isPlaceholderData)))
    setRefusal(null);
  return refusal && refusal.shape === shape && !result.error && (result.isPending || result.isPlaceholderData)
    ? ({
        ...result,
        data: undefined,
        error: refusal.error,
        isError: true,
        isPlaceholderData: false,
        status: "error",
        isPending: false,
      } as unknown as typeof result)
    : result;
}

/**
 * A task's open occurrence decides the dates its preview gives. A preview of a new task depends on no task.
 */
export const invalidateSchedulePreviewsOfTasks = (queryClient: QueryClient) =>
  invalidateEntries(queryClient, {
    predicate: ({ queryKey }) =>
      queryKey[0] === "member" &&
      queryKey[2] === PREVIEW &&
      queryKey[3] !== null &&
      typeof queryKey[4] === "object" &&
      queryKey[4] !== null &&
      "taskId" in queryKey[4] &&
      typeof queryKey[4].taskId === "string",
  });

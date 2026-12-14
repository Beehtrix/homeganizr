// Job 3 of outside-pr-rules, last step (it runs always). The check is red unless one clean path is proven.
// Environment: RESULT (render's output), POST (render's output), RENDER_OUTCOME, POST_OUTCOME, CLOSE_OUTCOME (outcomes of the three steps),
// OUTCOME (render's output; used for the printed sentence, and by the dry-run rule below).
// EVENT_NAME, INPUT_DRY_RUN, INPUT_ASK_MODEL: read from the GitHub context of the run by the workflow, never from a step output.
// UNCHECKED_ERROR (render's output, written for a manual dry run only; used by the dry-run rule below).
import { pathToFileURL } from "node:url";

// Starts from red. Green needs: render succeeded and said green, and the post step did what render asked.
export function isGreen(env) {
  if (env.RENDER_OUTCOME !== "success" || env.RESULT !== "green") return false;
  // A run that closed a pull request is never green, whatever else is true.
  if ((env.CLOSE_OUTCOME ?? "skipped") !== "skipped") return false;
  if (env.POST === "true") return env.POST_OUTCOME === "success";
  if (env.POST === "false") return env.POST_OUTCOME === "skipped";
  return false;
}

// A manual dry run reports on the tool, not on the pull request. Both facts come from the GitHub context of the run: the event name
// and the two inputs are passed to this step by the workflow with `github.event_name` and `inputs.*`. They are not read from the
// facts artifact, from the model output, from a file or from a step output. Strict: the event name must be the exact string, and
// each input must be exactly "true". Anything else is "not a manual dry run". On a pull_request_target event the inputs are empty
// and the event name alone blocks this path.
export function isManualDryRun(env) {
  return env.EVENT_NAME === "workflow_dispatch" && (env.INPUT_DRY_RUN === "true" || env.INPUT_ASK_MODEL === "true");
}

// The outcomes of render for which the check ran to the end. check_failed is not in the list: the check did not run to the end.
// For not_checked and pull_request, UNCHECKED_ERROR must also be exactly "false": every unchecked part is by design.
export const DRY_RUN_OUTCOMES = ["pull_request", "not_checked", "nothing_to_change", "over_limit"];

// Only reached when isManualDryRun holds. Starts from red. A dry run never posts and never closes: the post step and the close step
// must have been skipped. (CLOSE_OUTCOME is set by the workflow; a missing value is the same as "skipped" for the old tests of this table.)
export function isDryRunGreen(env) {
  if (env.RENDER_OUTCOME !== "success" || env.POST_OUTCOME !== "skipped" || env.POST !== "false") return false;
  if ((env.CLOSE_OUTCOME ?? "skipped") !== "skipped") return false;
  return DRY_RUN_OUTCOMES.includes(env.OUTCOME) && env.UNCHECKED_ERROR === "false";
}

// The exit decision. The dry-run rule can only add a green for a manual dry run: it never turns a green of isGreen into red.
export const exitsGreen = (env) => isGreen(env) || (isManualDryRun(env) && isDryRunGreen(env));

// The verdict for the pull request, in the last line of a green dry run. Fixed sentences.
export const DRY_RUN_VERDICTS = {
  pull_request: "a rule is broken",
  not_checked: "a part was not checked, by design",
  nothing_to_change: "nothing to change",
  over_limit: "the author has more open pull requests than the limit, and a live run would close this pull request",
};

// One fixed sentence for each outcome that render.mjs names. The value is used for this sentence only: it has no effect on isGreen
// or on the exit code. A missing or unknown value gets the generic sentence.
export const RED_SENTENCES = {
  pull_request: "outside-pr-rules: red because of the pull request. The check ran to the end. A rule is broken. The workflow did not fail.",
  not_checked: "outside-pr-rules: red because a part was not checked. No checked rule is broken. The check never reports that the rules are met when a part is not checked.",
  nothing_to_change: "outside-pr-rules: red. The check found nothing to change, but a step did not end as expected.",
  over_limit: "outside-pr-rules: red because the author has more open pull requests than the limit. The reason is only the limit. This is not a verdict on the change. The job is red on purpose, also when the pull request is closed.",
  check_failed: "outside-pr-rules: red because the check could not run to the end. This is a failure of the check, not a verdict on the pull request.",
};
export const GENERIC_RED_SENTENCE = "outside-pr-rules: red (a rule is broken, a part was not checked, or the check could not run to the end)";
export const redSentence = (outcome) => (Object.hasOwn(RED_SENTENCES, outcome) ? RED_SENTENCES[outcome] : GENERIC_RED_SENTENCE);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The exit code comes from this one call and nothing else. The branches below only choose the sentence.
  const green = exitsGreen(process.env);
  process.exitCode = green ? 0 : 1;
  if (green && isManualDryRun(process.env) && isDryRunGreen(process.env)) {
    console.log(`outside-pr-rules: dry run finished. Verdict for the pull request: ${DRY_RUN_VERDICTS[process.env.OUTCOME]}. The job is green because a dry run reports on the check, not on the pull request.`);
  } else if (green) {
    console.log("outside-pr-rules: green");
  } else {
    console.error(redSentence(process.env.OUTCOME));
  }
}

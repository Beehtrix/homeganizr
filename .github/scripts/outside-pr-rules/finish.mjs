// Job 3 of outside-pr-rules, last step (it runs always). The check is red unless one clean path is proven.
// Environment: RESULT (render's output), POST (render's output), RENDER_OUTCOME, POST_OUTCOME (outcomes of the two steps),
// OUTCOME (render's output; used for the printed sentence only).
import { pathToFileURL } from "node:url";

// Starts from red. Green needs: render succeeded and said green, and the post step did what render asked.
export function isGreen(env) {
  if (env.RENDER_OUTCOME !== "success" || env.RESULT !== "green") return false;
  if (env.POST === "true") return env.POST_OUTCOME === "success";
  if (env.POST === "false") return env.POST_OUTCOME === "skipped";
  return false;
}

// One fixed sentence for each outcome that render.mjs names. The value is used for this sentence only: it has no effect on isGreen
// or on the exit code. A missing or unknown value gets the generic sentence.
export const RED_SENTENCES = {
  pull_request: "outside-pr-rules: red because of the pull request. The check ran to the end. A rule is broken. The workflow did not fail.",
  not_checked: "outside-pr-rules: red because a part was not checked. The check ran to the end and no rule is broken. The check never reports that the rules are met when a part is not checked.",
  nothing_to_change: "outside-pr-rules: red. The check found nothing to change, but a step did not end as expected.",
  check_failed: "outside-pr-rules: red because the check could not run to the end. This is a failure of the check, not a verdict on the pull request.",
};
export const GENERIC_RED_SENTENCE = "outside-pr-rules: red (a rule is broken, a part was not checked, or the check could not run to the end)";
export const redSentence = (outcome) => (Object.hasOwn(RED_SENTENCES, outcome) ? RED_SENTENCES[outcome] : GENERIC_RED_SENTENCE);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (isGreen(process.env)) {
    console.log("outside-pr-rules: green");
  } else {
    console.error(redSentence(process.env.OUTCOME));
    process.exitCode = 1;
  }
}

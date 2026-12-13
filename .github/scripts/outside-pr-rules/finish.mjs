// Job 3 of outside-pr-rules, last step (it runs always). The check is red unless one clean path is proven.
// Environment: RESULT (render's output), POST (render's output), RENDER_OUTCOME, POST_OUTCOME (outcomes of the two steps).
import { pathToFileURL } from "node:url";

// Starts from red. Green needs: render succeeded and said green, and the post step did what render asked.
export function isGreen(env) {
  if (env.RENDER_OUTCOME !== "success" || env.RESULT !== "green") return false;
  if (env.POST === "true") return env.POST_OUTCOME === "success";
  if (env.POST === "false") return env.POST_OUTCOME === "skipped";
  return false;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (isGreen(process.env)) {
    console.log("outside-pr-rules: green");
  } else {
    console.error("outside-pr-rules: red (a rule is broken, a part was not checked, or the check could not run to the end)");
    process.exitCode = 1;
  }
}

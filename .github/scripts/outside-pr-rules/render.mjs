// Job 3 of outside-pr-rules, step 1. Reads the facts of job 1 and the raw model output of job 2 (hostile input), validates both,
// and writes the comment from the fixed template. It starts from red: result=green is set on one path only.
// Environment: FACTS_DIR, MODEL_DIR, GATHER_RESULT, MODEL_RESULT, EVENT_NAME, PR_NUMBER, HEAD_SHA, INPUT_DRY_RUN,
// INPUT_ASK_MODEL, GITHUB_REPOSITORY, OUT_DIR, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { COULD_NOT_REASONS, parseStrictJson, renderComment, renderCouldNotCheck, verdictFromModelOutput } from "./comment.mjs";
import { isManualDryRun, DRY_RUN_OUTCOMES } from "./finish.mjs";
import { MAX_LIVE_PULL_REQUESTS, isRepo, isSha, parsePullNumber, resolveRunMode, validateFacts } from "./rules.mjs";

const readOrNull = (dir, name) => {
  try {
    return dir ? fs.readFileSync(path.join(dir, name), "utf8") : null;
  } catch {
    return null;
  }
};

// The four outcomes. finish.mjs prints a sentence for each. The value decides the exit code of a manual dry run only (finish.mjs).
export const OUTCOMES = ["pull_request", "not_checked", "nothing_to_change", "over_limit", "check_failed"];

// The heading at the top of the job summary (not of the comment). It is built from fixed sentences, chosen by the run mode,
// the validated pull request number and the outcome. It holds no text of the pull request and no text of the model.
export function renderHeading({ mode, number, outcome, reason, post, close, unchecked, dryGreen }) {
  const lines = ["## About this run", ""];
  const pr = Number.isInteger(number) ? ` for pull request \`#${number}\`` : "";
  if (mode?.dryRun) lines.push(`This was a manual dry run${pr}. Nothing was posted.`);
  else if (mode && mode.event === "workflow_dispatch") lines.push(`This was a manual run${pr} that is not a dry run. ${action(post, close)}`);
  else if (mode) lines.push(`This run was started by an event of a pull request${pr}. ${action(post, close)}`);
  // A manual dry run whose check ran to the end is green, whatever the verdict for the pull request is (finish.mjs decides).
  const dryNote = "The job is green because this is a dry run and the check ran to the end. A dry run reports on the check, not on the pull request.";
  if (dryGreen && outcome === "pull_request") {
    lines.push("", `Verdict for the pull request: a rule is broken.${unchecked ? " A part of the pull request was also not checked, by design. The comment below says which part." : ""} ${dryNote}`);
  } else if (dryGreen && outcome === "not_checked") {
    lines.push("", `Verdict for the pull request: no checked rule is broken, but a part of the pull request was not checked, by design. The comment below says which part. ${dryNote}`);
  } else if (dryGreen && outcome === "nothing_to_change") {
    lines.push("", `Verdict for the pull request: nothing to change. This is not a review, and not a statement that every rule is met. ${dryNote}`);
  } else if (dryGreen && outcome === "over_limit") {
    lines.push("", `Verdict for the pull request: the author has more than ${MAX_LIVE_PULL_REQUESTS} older open pull requests, so a live run would close this pull request. Nothing was closed and nothing was posted. The reason is only the limit, not a verdict on the change. ${dryNote}`);
  } else if (outcome === "over_limit") {
    lines.push("", `The author has more than ${MAX_LIVE_PULL_REQUESTS} older open pull requests. The reason is only the limit, not a verdict on the change. The job is red on purpose, also when the pull request is closed.${close ? "" : " This run does not close the pull request."}`);
  } else if (outcome === "pull_request") {
    lines.push("", `The check ran to the end. The pull request breaks a rule. The job is red because of the pull request. The workflow did not fail.${unchecked ? " A part of the pull request was also not checked. The comment below says which part." : ""}`);
  } else if (outcome === "not_checked") {
    lines.push("", "No checked rule is broken, but a part of the pull request was not checked. The comment below says which part. The job is red because the check never reports that the rules are met when a part is not checked.");
  } else if (outcome === "nothing_to_change") {
    lines.push("", "The check ran to the end and found nothing to change. This is not a review, and not a statement that every rule is met.");
  } else {
    lines.push("", `The check could not run to the end. This is a failure of the check, not a verdict on the pull request.${reason ? ` ${reason}` : ""}`);
  }
  if (mode?.dryRun) lines.push("", "The comment that a live run would post follows below.");
  return lines.join("\n");
}

const action = (post, close) =>
  close
    ? "The comment below is posted, and then the pull request is closed, by the next step. That step reads the pull request again first, and closes only when it still agrees."
    : post
      ? "The comment below is posted by the next step."
      : "This run posts nothing.";

// Returns { body, result: "green" | "red", post: boolean, outcome, heading }. Never throws: an unknown state is red.
export function evaluate(env) {
  const out = evaluateRun(env);
  // Is every unchecked part by design? Unknown is "no": a not_checked outcome with no named part is not proven to be by design.
  const uncheckedError = out.outcome === "nothing_to_change" ? false : out.outcome === "check_failed" || (out.uncheckedError ?? 1) > 0 || (out.outcome === "not_checked" && !(out.unchecked > 0));
  const dryGreen = isManualDryRun(env) && DRY_RUN_OUTCOMES.includes(out.outcome) && !uncheckedError;
  // The heading uses only the validated number and the run mode. Each one that cannot be read is left out.
  let number;
  let mode;
  try {
    number = parsePullNumber(env.PR_NUMBER);
  } catch {}
  try {
    mode = { ...resolveRunMode(env.EVENT_NAME, env.INPUT_DRY_RUN, env.INPUT_ASK_MODEL), event: env.EVENT_NAME };
  } catch {}
  return { body: out.body, result: out.result, post: out.post, close: out.close === true, outcome: out.outcome, uncheckedError, dryRun: isManualDryRun(env), heading: renderHeading({ ...out, mode, number, dryGreen }) };
}

function evaluateRun(env) {
  const red = (body, post, reason) => ({ body, result: "red", post, outcome: "check_failed", reason });
  let repo;
  let number;
  let mode;
  try {
    repo = env.GITHUB_REPOSITORY;
    if (!isRepo(repo)) throw new Error("repository");
    number = parsePullNumber(env.PR_NUMBER);
    mode = resolveRunMode(env.EVENT_NAME, env.INPUT_DRY_RUN, env.INPUT_ASK_MODEL);
  } catch {
    return red("This check could not read its own settings. It is red.", false, "The settings of this run could not be read.");
  }
  const headSha = isSha(env.HEAD_SHA) ? env.HEAD_SHA : "";
  // Without usable facts the pull request is not known to be a fork pull request: on a manual run nothing is posted.
  const couldNot = (code) => ({
    ...renderCouldNotCheck(repo, headSha, code),
    post: env.EVENT_NAME === "pull_request_target" && !mode.dryRun,
    outcome: "check_failed",
    reason: COULD_NOT_REASONS[code] ?? COULD_NOT_REASONS.unknown,
  });
  try {
    let facts = null;
    const factsText = readOrNull(env.FACTS_DIR, "facts.json");
    if (factsText !== null) {
      try {
        facts = validateFacts(parseStrictJson(factsText));
      } catch {
        return couldNot("facts");
      }
    }
    if (facts?.stop) return red("This is not an open pull request from a fork to the main branch. Nothing is checked.", false, "This is not an open pull request from a fork to the main branch.");
    if (env.GATHER_RESULT !== "success") return couldNot("gather");
    if (facts === null) return couldNot("facts");
    // Facts and settings must agree: the facts come from another job.
    if (facts.number !== number || facts.repo !== repo || facts.dryRun !== mode.dryRun || facts.askModelAnyway !== mode.askAnyway) return couldNot("facts");
    // A pull request event names its head commit: facts of another commit (an older attempt of this run) are not trusted.
    // The job ends red and posts nothing: a comment from an older run must not replace the comment of a newer one.
    if (env.EVENT_NAME === "pull_request_target" && facts.headSha !== headSha) return red("The facts are about another commit than this run. Nothing is posted.", false, "The facts are about another commit than this run.");

    // The one case that closes. The decision is in the facts (the gather job), and the model has no part in it. A run that closes
    // asked no model: a model result or an artifact of one in such a run is not expected, so nothing is closed and the run is red.
    // A dry run never closes and never posts: it shows the comment, and the model answer, if any, is ignored.
    if (facts.waiting?.closes) {
      if (!mode.dryRun && (facts.modelAsked || env.MODEL_RESULT !== "skipped" || readOrNull(env.MODEL_DIR, "model-output.json") !== null)) {
        return red("This check reached a state that it did not expect. It closes nothing and posts nothing. A person on the team will look.", false, "A model result was found in a run that closes. Nothing was closed.");
      }
      const comment = renderComment(facts, { state: "not_asked" }, repo);
      return { ...comment, post: false, close: !mode.dryRun, outcome: "over_limit" };
    }

    let model = { state: "not_asked" };
    if (facts.modelAsked) {
      const text = readOrNull(env.MODEL_DIR, "model-output.json");
      const verdict = env.MODEL_RESULT === "success" && text !== null ? verdictFromModelOutput(text) : { ok: false };
      model = verdict.ok ? { state: "ok", verdict: verdict.verdict } : { state: "failed" };
    }
    const comment = renderComment(facts, model, repo);
    return { ...comment, post: !mode.dryRun, outcome: comment.result === "green" ? "nothing_to_change" : comment.broken > 0 ? "pull_request" : "not_checked" };
  } catch {
    return couldNot("unknown");
  }
}

function main() {
  const out = evaluate(process.env);
  const outDir = process.env.OUT_DIR;
  if (!outDir) throw new Error("OUT_DIR is not set");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "comment.md"), out.body);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out.heading}\n\n${out.body}\n`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${out.result}\npost=${out.post}\noutcome=${out.outcome}\n${out.dryRun ? `unchecked_error=${out.uncheckedError}\n` : ""}${out.close ? "close=true\n" : ""}`);
  console.log(`result=${out.result} post=${out.post} outcome=${out.outcome}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

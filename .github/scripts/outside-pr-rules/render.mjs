// Job 3 of outside-pr-rules, step 1. Reads the facts of job 1 and the raw model output of job 2 (hostile input), validates both,
// and writes the comment from the fixed template. It starts from red: result=green is set on one path only.
// Environment: FACTS_DIR, MODEL_DIR, GATHER_RESULT, MODEL_RESULT, EVENT_NAME, PR_NUMBER, HEAD_SHA, INPUT_DRY_RUN,
// INPUT_ASK_MODEL, GITHUB_REPOSITORY, OUT_DIR, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseStrictJson, renderComment, renderCouldNotCheck, verdictFromModelOutput } from "./comment.mjs";
import { isRepo, isSha, parsePullNumber, resolveRunMode, validateFacts } from "./rules.mjs";

const readOrNull = (dir, name) => {
  try {
    return dir ? fs.readFileSync(path.join(dir, name), "utf8") : null;
  } catch {
    return null;
  }
};

// Returns { body, result: "green" | "red", post: boolean }. Never throws: an unknown state is red.
export function evaluate(env) {
  const red = (body, post) => ({ body, result: "red", post });
  let repo;
  let number;
  let mode;
  try {
    repo = env.GITHUB_REPOSITORY;
    if (!isRepo(repo)) throw new Error("repository");
    number = parsePullNumber(env.PR_NUMBER);
    mode = resolveRunMode(env.EVENT_NAME, env.INPUT_DRY_RUN, env.INPUT_ASK_MODEL);
  } catch {
    return red("This check could not read its own settings. It is red.", false);
  }
  const headSha = isSha(env.HEAD_SHA) ? env.HEAD_SHA : "";
  // Without usable facts the pull request is not known to be a fork pull request: on a manual run nothing is posted.
  const couldNot = (code) => ({ ...renderCouldNotCheck(repo, headSha, code), post: env.EVENT_NAME === "pull_request_target" && !mode.dryRun });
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
    if (facts?.stop) return red("This is not an open pull request from a fork to the main branch. Nothing is checked.", false);
    if (env.GATHER_RESULT !== "success") return couldNot("gather");
    if (facts === null) return couldNot("facts");
    // Facts and settings must agree: the facts come from another job.
    if (facts.number !== number || facts.repo !== repo || facts.dryRun !== mode.dryRun || facts.askModelAnyway !== mode.askAnyway) return couldNot("facts");
    // A pull request event names its head commit: facts of another commit (an older attempt of this run) are not trusted.
    // The job ends red and posts nothing: a comment from an older run must not replace the comment of a newer one.
    if (env.EVENT_NAME === "pull_request_target" && facts.headSha !== headSha) return red("The facts are about another commit than this run. Nothing is posted.", false);

    let model = { state: "not_asked" };
    if (facts.modelAsked) {
      const text = readOrNull(env.MODEL_DIR, "model-output.json");
      const verdict = env.MODEL_RESULT === "success" && text !== null ? verdictFromModelOutput(text) : { ok: false };
      model = verdict.ok ? { state: "ok", verdict: verdict.verdict } : { state: "failed" };
    }
    return { ...renderComment(facts, model, repo), post: !mode.dryRun };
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
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out.body}\n`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${out.result}\npost=${out.post}\n`);
  console.log(`result=${out.result} post=${out.post}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

// Job 1 of outside-pr-rules. Reads one pull request through the GitHub API only (it never checks out, builds or runs the
// pull request), runs the deterministic checks, and writes facts.json (and prompt.txt when the model is to be asked).
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, EVENT_NAME, PR_NUMBER, INPUT_DRY_RUN, INPUT_ASK_MODEL, OUT_DIR,
// GITHUB_OUTPUT (optional), GITHUB_STEP_SUMMARY (optional).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { analyze } from "./analyze.mjs";
import { makeApi, openPullsOfAuthor, readsAsOutsider } from "./github.mjs";
import {
  BASE_BRANCH,
  MAX_CHANGED_FILES,
  MAX_COMMITS_READ,
  MAX_LISTED_FILES,
  WORKFLOW_FILE,
  checkRate,
  checkSize,
  isSkippedByName,
  validateFacts,
  isSha,
  countRealRuns,
  isFork,
  isLogin,
  isOutsideAuthor,
  isRepo,
  parseFixesLine,
  parsePullNumber,
  resolveRunMode,
  waitingRule,
} from "./rules.mjs";

const BLOB_READS_AT_ONCE = 10;

// The blob id of `path` in the base repository at the base commit of the pull request, or null when it cannot be read or the
// answer has an unexpected shape. Only the base repository is read, never the fork.
// A path with an empty segment, a `.` segment or a `..` segment is refused: a URL parser would resolve it to another endpoint.
// The object media type makes the answer the same for a file over 1 MB (the plain answer fails for it): one call, only the
// `sha` is used.
const isPlainPath = (p) => typeof p === "string" && p !== "" && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
async function baseBlobSha(api, base, baseSha, path) {
  if (!isSha(baseSha) || !isPlainPath(path)) return null;
  try {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const answer = await api.get(`${base}/contents/${encoded}?ref=${baseSha}`, { accept: "application/vnd.github.object+json" });
    if (!answer || Array.isArray(answer) || answer.type !== "file" || !isSha(answer.sha)) return null;
    return answer.sha;
  } catch {
    return null;
  }
}

// Returns copies of the files. `previous_sha` is set only here, never taken from the API answer: the blob id of the old path
// of each renamed file that has no patch, so that classifyFile can tell a rename of the same content from a rename that also
// changed the content (for example into a binary file). A read costs one API call, so a read is made only when it can change
// the result: none when the pull request is over the size limit (it is red as too large whatever the reads say), none for a file
// that is skipped by name, and at most MAX_CHANGED_FILES in all. A file that is not read stays `not_read`.
// changedFiles: the count that the API gives for the pull request.
export async function withPreviousBlobs(api, base, baseSha, files, changedFiles = files.length) {
  const out = files.map((f) => ({ ...f, previous_sha: null }));
  if (checkSize(out, changedFiles).tooLarge) return out;
  const need = out
    .filter((f) => f && f.status === "renamed" && f.changes === 0 && !(typeof f.patch === "string" && f.patch.length > 0) && typeof f.previous_filename === "string" && !isSkippedByName(f))
    .slice(0, MAX_CHANGED_FILES);
  for (let i = 0; i < need.length; i += BLOB_READS_AT_ONCE) {
    await Promise.all(need.slice(i, i + BLOB_READS_AT_ONCE).map(async (f) => (f.previous_sha = await baseBlobSha(api, base, baseSha, f.previous_filename))));
  }
  return out;
}

export async function readPullRequest(api, repo, number, mode) {
  const base = `/repos/${repo}`;
  const pr = await api.get(`${base}/pulls/${number}`);
  if (!pr) throw new Error("the pull request does not exist");
  // The fork check is made here too, from the API answer, not only in the workflow condition.
  // Only a pull request that is open, from a fork, and aimed at the base branch is checked. A copy of this workflow on an older
  // branch must never run with the secret, so the base branch is checked here too, from the API answer.
  if (pr.state !== "open") return { pr, stop: "not_open" };
  if (pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || !isFork(pr, repo)) return { pr, stop: "not_fork" };
  if (pr.base?.ref !== BASE_BRANCH) return { pr, stop: "wrong_base" };
  const author = pr.user?.login;
  if (!isLogin(author)) throw new Error("author login has an unexpected shape");

  const headSha = pr.head.sha;

  // The two run counts come first. An account that is over the hourly limit, or a repository that is, stops here: nothing else is
  // read, so editing a description again and again uses fewer of the API calls of the repository. It does not make the allowance safe:
  // a limited run still makes about 5 calls, so many edits in one hour can still use it up (the result is then red, never green).
  const since = encodeURIComponent(`>=${new Date(Date.now() - 3600 * 1000).toISOString().replace(/\.\d+Z$/, "Z")}`);
  const runsPath = `${base}/actions/workflows/${WORKFLOW_FILE}/runs?created=${since}&per_page=100`;
  const [authorRuns, repoRuns] = await Promise.all([
    api.get(`${runsPath}&actor=${encodeURIComponent(author)}`),
    api.get(runsPath),
  ]);
  const runs = { author: countRealRuns(authorRuns), repo: countRealRuns(repoRuns) };
  if (checkRate(runs.author, runs.repo).over) return { pr, stop: null, limited: { author, headSha, runs } };

  const listed = pr.changed_files <= MAX_LISTED_FILES ? await api.paginate(`${base}/pulls/${number}/files`, { maxPages: 3 }) : [];
  // "Passed" is only for what was read: a list that is shorter than the API says it should be is an error ("could not check").
  if (pr.changed_files <= MAX_LISTED_FILES && listed.length < pr.changed_files) throw new Error("the list of changed files is not complete");
  const files = await withPreviousBlobs(api, base, pr.base?.sha, listed.slice(0, MAX_LISTED_FILES), pr.changed_files);
  const commits = await api.paginate(`${base}/pulls/${number}/commits`, { maxPages: 1 }).then((c) => c.slice(0, MAX_COMMITS_READ));

  const parsed = parseFixesLine(pr.body);
  let issue = null;
  if (parsed.ok) {
    const raw = await api.get(`${base}/issues/${parsed.number}`, { redirectIsNotFound: true });
    // An answer for another repository (the issue was transferred) is not an issue of this repository.
    const sameRepo = typeof raw?.repository_url === "string" && raw.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`);
    if (raw && sameRepo) issue = { state: raw.state, isPullRequest: raw.pull_request !== undefined, title: raw.title, body: raw.body };
  }

  const openPulls = await openPullsOfAuthor(api, repo, author);
  // The second guard of "outside the team": the collaborator permission. One more call, so it is made only when it can change the
  // result: the pull request waits (it is not one of the two oldest) and the association already says outside.
  const permissionOutside = isOutsideAuthor(pr.author_association) && waitingRule(openPulls, number).waits ? await readsAsOutsider(api, repo, author) : false;

  // One fixed line for the log: why a run did or did not close. Only fixed words and three yes or no values, nothing from the pull request.
  const waitsNow = waitingRule(openPulls, number).waits;
  if (waitsNow) {
    const yn = (v) => (v ? "yes" : "no");
    const associationOutside = isOutsideAuthor(pr.author_association);
    console.log(`over the limit check: association outside: ${yn(associationOutside)}; permission outside: ${yn(permissionOutside)}; would close: ${yn(associationOutside && permissionOutside)}`);
  }

  // The head must not have moved while we read: else the pieces would come from two different commits.
  const again = await api.get(`${base}/pulls/${number}`);
  if (again?.head?.sha !== headSha) throw new Error("the head commit changed while the pull request was read");

  return {
    pr,
    stop: null,
    input: {
      repo,
      mode,
      pr,
      files,
      commits,
      issue,
      openPulls,
      permissionOutside,
      runs,
    },
  };
}

// The facts of a run that stopped after the two run counts: who, which commit, and the counts. Nothing else was read.
export function limitedFacts(repo, number, mode, { author, headSha, runs }) {
  return validateFacts({
    version: 1, number, repo, headSha, author, dryRun: mode.dryRun, askModelAnyway: mode.askAnyway, modelAsked: false,
    limited: true, rate: { authorRuns: runs.author, repoRuns: runs.repo, over: true },
  });
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!isRepo(repo)) throw new Error("GITHUB_REPOSITORY has an unexpected shape");
  const number = parsePullNumber(process.env.PR_NUMBER);
  const mode = resolveRunMode(process.env.EVENT_NAME, process.env.INPUT_DRY_RUN, process.env.INPUT_ASK_MODEL);
  const outDir = process.env.OUT_DIR;
  if (!outDir) throw new Error("OUT_DIR is not set");
  fs.mkdirSync(outDir, { recursive: true });

  const api = makeApi(process.env.GITHUB_TOKEN);
  const read = await readPullRequest(api, repo, number, mode);
  let facts;
  let prompt = null;
  if (read.stop) {
    facts = { version: 1, stop: read.stop, number };
  } else if (read.limited) {
    facts = limitedFacts(repo, number, mode, read.limited);
  } else {
    ({ facts, prompt } = analyze(read.input, crypto.randomBytes(16).toString("hex")));
  }
  fs.writeFileSync(path.join(outDir, "facts.json"), JSON.stringify(facts));
  if (prompt) fs.writeFileSync(path.join(outDir, "prompt.txt"), prompt);

  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `call_model=${prompt ? "true" : "false"}\n`);
  if (facts.stop) {
    console.error(`This is not a check for this pull request: ${facts.stop}.`);
    process.exitCode = 1;
    return;
  }
  console.log(`facts written; model asked: ${facts.modelAsked}; dry run: ${facts.dryRun}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`could not check: ${err.message}`);
    process.exitCode = 1;
  });
}

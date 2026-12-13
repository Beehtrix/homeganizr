// Job 1 of outside-pr-rules. Reads one pull request through the GitHub API only (it never checks out, builds or runs the
// pull request), runs the deterministic checks, and writes facts.json (and prompt.txt when the model is to be asked).
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, EVENT_NAME, PR_NUMBER, INPUT_DRY_RUN, INPUT_ASK_MODEL, OUT_DIR,
// GITHUB_OUTPUT (optional), GITHUB_STEP_SUMMARY (optional).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { analyze } from "./analyze.mjs";
import { makeApi } from "./github.mjs";
import {
  BASE_BRANCH,
  MAX_COMMITS_READ,
  MAX_LISTED_FILES,
  WORKFLOW_FILE,
  isSha,
  countRealRuns,
  isFork,
  isLogin,
  isRepo,
  parseFixesLine,
  parsePullNumber,
  resolveRunMode,
} from "./rules.mjs";

const MAX_OPEN_PULLS_READ = 1000;
const BLOB_READS_AT_ONCE = 10;

// The blob id of `path` in the base repository at the base commit of the pull request, or null when it cannot be read or the
// answer has an unexpected shape. Only the base repository is read, never the fork.
async function baseBlobSha(api, base, baseSha, path) {
  if (!isSha(baseSha) || typeof path !== "string" || path === "") return null;
  try {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const answer = await api.get(`${base}/contents/${encoded}?ref=${baseSha}`);
    if (!answer || Array.isArray(answer) || answer.type !== "file" || !isSha(answer.sha)) return null;
    return answer.sha;
  } catch {
    return null;
  }
}

// Returns copies of the files. `previous_sha` is set only here, never taken from the API answer: the blob id of the old path
// of each renamed file that has no patch, so that classifyFile can tell a rename of the same content from a rename that also
// changed the content (for example into a binary file). At most MAX_LISTED_FILES files exist, so at most that many reads.
export async function withPreviousBlobs(api, base, baseSha, files) {
  const out = files.map((f) => ({ ...f, previous_sha: null }));
  const need = out.filter((f) => f && f.status === "renamed" && f.changes === 0 && !(typeof f.patch === "string" && f.patch.length > 0) && typeof f.previous_filename === "string");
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
  const listed = pr.changed_files <= MAX_LISTED_FILES ? await api.paginate(`${base}/pulls/${number}/files`, { maxPages: 3 }) : [];
  // "Passed" is only for what was read: a list that is shorter than the API says it should be is an error ("could not check").
  if (pr.changed_files <= MAX_LISTED_FILES && listed.length < pr.changed_files) throw new Error("the list of changed files is not complete");
  const files = await withPreviousBlobs(api, base, pr.base?.sha, listed.slice(0, MAX_LISTED_FILES));
  const commits = await api.paginate(`${base}/pulls/${number}/commits`, { maxPages: 1 }).then((c) => c.slice(0, MAX_COMMITS_READ));

  const parsed = parseFixesLine(pr.body);
  let issue = null;
  if (parsed.ok) {
    const raw = await api.get(`${base}/issues/${parsed.number}`, { redirectIsNotFound: true });
    // An answer for another repository (the issue was transferred) is not an issue of this repository.
    const sameRepo = typeof raw?.repository_url === "string" && raw.repository_url.toLowerCase().endsWith(`/repos/${repo.toLowerCase()}`);
    if (raw && sameRepo) issue = { state: raw.state, isPullRequest: raw.pull_request !== undefined, title: raw.title, body: raw.body };
  }

  const allOpen = await api.paginate(`${base}/pulls?state=open`, { maxPages: MAX_OPEN_PULLS_READ / 100 });
  if (allOpen.length >= MAX_OPEN_PULLS_READ) throw new Error("too many open pull requests to count the oldest ones of the author");
  const openPulls = allOpen.filter((p) => String(p.user?.login).toLowerCase() === author.toLowerCase());

  const since = encodeURIComponent(`>=${new Date(Date.now() - 3600 * 1000).toISOString().replace(/\.\d+Z$/, "Z")}`);
  const runsPath = `${base}/actions/workflows/${WORKFLOW_FILE}/runs?created=${since}&per_page=100`;
  const [authorRuns, repoRuns] = await Promise.all([
    api.get(`${runsPath}&actor=${encodeURIComponent(author)}`),
    api.get(runsPath),
  ]);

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
      runs: { author: countRealRuns(authorRuns), repo: countRealRuns(repoRuns) },
    },
  };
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

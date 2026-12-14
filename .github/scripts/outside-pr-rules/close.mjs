// Job 3 of outside-pr-rules, the close step. It runs only when render decided that this run closes the pull request (a live run,
// facts from the gather job say the author is outside the team and has two older open pull requests).
// The facts are some seconds old and a wrong close is worse than a missed close. So this step reads the pull request again with its
// own token, and closes only when every condition below still holds. If one is false or cannot be read, it posts nothing, closes
// nothing and fails, and the check ends red. The text of the pull request has no part in the decision: only API data does.
// The author is outside only when the association and the collaborator permission (read or none) both say so.
// Then it posts the comment (it replaces the comment of the check in place, or creates it), and only then closes the pull request.
// If the comment fails, nothing is closed.
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, FACTS_DIR, OUT_DIR.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openPullsOfAuthor, makeApi, readsAsOutsider } from "./github.mjs";
import { post } from "./post.mjs";
import { BASE_BRANCH, isFork, isOutsideAuthor, isRepo, parsePullNumber, validateFacts, waitingRule } from "./rules.mjs";
import { parseStrictJson } from "./comment.mjs";

// Returns { ok: true } or { ok: false, why } with a fixed word for the log. Never throws: an error while reading is "no".
export async function recheck(api, repo, facts) {
  try {
    const number = facts.number;
    if (!facts.waiting?.closes) return { ok: false, why: "the facts do not ask for a close" };
    if (facts.dryRun) return { ok: false, why: "a dry run never closes" };
    const pr = await api.get(`/repos/${repo}/pulls/${number}`);
    if (!pr) return { ok: false, why: "the pull request cannot be read" };
    if (pr.number !== number) return { ok: false, why: "another pull request" };
    if (pr.state !== "open") return { ok: false, why: "the pull request is not open" };
    if (pr.head?.sha !== facts.headSha) return { ok: false, why: "the head commit changed" };
    if (pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() || !isFork(pr, repo)) {
      return { ok: false, why: "the pull request does not come from a fork" };
    }
    if (pr.base?.ref !== BASE_BRANCH) return { ok: false, why: "the base branch is not main" };
    const author = pr.user?.login;
    if (typeof author !== "string" || author.toLowerCase() !== facts.author.toLowerCase()) return { ok: false, why: "the author is another account" };
    if (!isOutsideAuthor(pr.author_association)) return { ok: false, why: "the author is not known to be outside the team" };
    // The second guard: the collaborator permission must say outside too. An error of the call is "not known to be outside".
    if (!(await readsAsOutsider(api, repo, author))) return { ok: false, why: "the author is not known to be outside the team" };
    const openPulls = await openPullsOfAuthor(api, repo, author);
    const rule = waitingRule(openPulls, number, true);
    if (!rule.closes) return { ok: false, why: "the pull request is no longer over the limit" };
    // The comment names the two live pull requests of the facts. If they are not the same now, the comment would be wrong.
    if ([...rule.keep].sort((a, b) => a - b).join() !== [...facts.waiting.keep].sort((a, b) => a - b).join()) return { ok: false, why: "the two live pull requests changed" };
    return { ok: true };
  } catch {
    return { ok: false, why: "a read failed" };
  }
}

// Posts the comment, then closes. Returns the fixed word of what happened. Throws when the comment or the close fails.
export async function closeOverLimit(api, repo, facts, body) {
  const check = await recheck(api, repo, facts);
  if (!check.ok) throw new Error(`not closed: ${check.why}`);
  // The comment comes first on purpose. A close with no explanation is worse for the contributor than a comment that says
  // "closed" on a pull request that is still open. If the close fails, the next run of the pull request repairs that comment.
  await post(api, repo, facts.number, body);
  await api.patch(`/repos/${repo}/pulls/${facts.number}`, { state: "closed" });
  return "closed";
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!isRepo(repo)) throw new Error("GITHUB_REPOSITORY has an unexpected shape");
  const number = parsePullNumber(process.env.PR_NUMBER);
  const facts = validateFacts(parseStrictJson(fs.readFileSync(path.join(process.env.FACTS_DIR, "facts.json"), "utf8")));
  if (facts.number !== number || facts.repo !== repo) throw new Error("the facts are about another pull request");
  const body = fs.readFileSync(path.join(process.env.OUT_DIR, "comment.md"), "utf8");
  console.log(await closeOverLimit(makeApi(process.env.GITHUB_TOKEN), repo, facts, body));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`${String(err.message).slice(0, 120)}`);
    process.exitCode = 1;
  });
}

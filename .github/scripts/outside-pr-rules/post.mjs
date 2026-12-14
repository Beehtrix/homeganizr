// Job 3 of outside-pr-rules, step 2. Creates or updates the one comment of the check on the pull request.
// The comment is found by its author (github-actions[bot]) and its hidden marker together, so a contributor cannot spoof it.
// Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, OUT_DIR.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeApi } from "./github.mjs";
import { BOT_LOGIN, COMMENT_MAX_CHARS, MARKER_PREFIX, MARKER_RE, isRepo, parsePullNumber } from "./rules.mjs";

export const isOurComment = (c) =>
  c?.user?.login === BOT_LOGIN && c?.user?.type === "Bot" && typeof c.body === "string" && c.body.startsWith(MARKER_PREFIX);

export function checkBody(body) {
  if (typeof body !== "string" || body.length > COMMENT_MAX_CHARS) throw new Error("the comment has the wrong size");
  if (!MARKER_RE.test(body.split("\n", 1)[0])) throw new Error("the comment has no valid marker on its first line");
}

export async function post(api, repo, number, body) {
  checkBody(body);
  const comments = await api.paginate(`/repos/${repo}/issues/${number}/comments`, { maxPages: 10 });
  const mine = comments.filter(isOurComment);
  if (mine.length > 0) {
    await api.patch(`/repos/${repo}/issues/comments/${mine[0].id}`, { body });
    return "updated";
  }
  await api.post(`/repos/${repo}/issues/${number}/comments`, { body });
  return "created";
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!isRepo(repo)) throw new Error("GITHUB_REPOSITORY has an unexpected shape");
  const number = parsePullNumber(process.env.PR_NUMBER);
  const body = fs.readFileSync(path.join(process.env.OUT_DIR, "comment.md"), "utf8");
  console.log(`comment ${await post(makeApi(process.env.GITHUB_TOKEN), repo, number, body)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`could not post: ${err.message}`);
    process.exitCode = 1;
  });
}

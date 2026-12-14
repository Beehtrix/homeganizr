// Tests of the close path: the pull request of an outside author that is over the limit of open pull requests is closed after one
// comment. Run: mise run test:scripts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyze } from "./analyze.mjs";
import { renderOverLimit } from "./comment.mjs";
import { closeOverLimit, recheck } from "./close.mjs";
import { exitsGreen, isDryRunGreen, isGreen } from "./finish.mjs";
import { readPullRequest } from "./gather.mjs";
import { makeApi, openPullsOfAuthor, readsAsOutsider } from "./github.mjs";
import { evaluate } from "./render.mjs";
import { MARKER_RE, OUTSIDE_ASSOCIATIONS, OUTSIDE_PERMISSIONS, isOutsideAuthor, isOutsidePermission, validateFacts, waitingRule } from "./rules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = "Home/repo";
const SHA = "c".repeat(40);
const NONCE = "0123456789abcdef0123456789abcdef";
const bot = { login: "github-actions[bot]", type: "Bot" };

// ---- the count ----
const at = (n, day) => ({ number: n, created_at: `2026-01-${String(day).padStart(2, "0")}T10:00:00Z` });

test("close: the two oldest by creation time are kept, each newer one is over", () => {
  const open = [at(30, 3), at(10, 1), at(20, 2), at(40, 4)];
  assert.deepEqual(waitingRule(open, 10, true), { openCount: 4, waits: false, closes: false, keep: [] });
  assert.equal(waitingRule(open, 20, true).closes, false);
  assert.deepEqual(waitingRule(open, 30, true), { openCount: 4, waits: true, closes: true, keep: [10, 20] });
  assert.deepEqual(waitingRule(open, 40, true), { openCount: 4, waits: true, closes: true, keep: [10, 20] });
});

test("close: exactly two open pull requests do not close; three close only the newest", () => {
  const two = [at(1, 1), at(2, 2)];
  for (const n of [1, 2]) assert.equal(waitingRule(two, n, true).closes, false);
  const three = [at(1, 1), at(2, 2), at(3, 3)];
  assert.deepEqual([1, 2, 3].map((n) => waitingRule(three, n, true).closes), [false, false, true]);
  assert.equal(waitingRule([at(1, 1)], 1, true).closes, false);
});

test("close: a tie in creation time is broken by the number, and a draft takes a place", () => {
  const same = "2026-01-01T10:00:00Z";
  const tied = [{ number: 9, created_at: same }, { number: 3, created_at: same }, { number: 7, created_at: same }];
  assert.deepEqual(waitingRule(tied, 9, true), { openCount: 3, waits: true, closes: true, keep: [3, 7] });
  assert.equal(waitingRule(tied, 7, true).closes, false);
  const drafts = [{ ...at(1, 1), draft: true }, { ...at(2, 2), draft: true }, at(3, 3)];
  assert.deepEqual(waitingRule(drafts, 3, true), { openCount: 3, waits: true, closes: true, keep: [1, 2] });
  assert.equal(waitingRule(drafts, 1, true).closes, false);
});

test("close: a doubtful list never closes (a missing pull request, an unreadable time, an author not known to be outside)", () => {
  const three = [at(1, 1), at(2, 2), at(3, 3)];
  assert.equal(waitingRule(three.slice(0, 2), 3, true).closes, false, "the pull request is not in the list that was read");
  assert.equal(waitingRule(three.slice(0, 2), 3, true).waits, true, "it still waits, as before");
  assert.equal(waitingRule([at(1, 1), { number: 2, created_at: "not a date" }, at(3, 3)], 3, true).closes, false);
  assert.equal(waitingRule(three, 3, false).closes, false);
  assert.equal(waitingRule(three, 3).closes, false, "the default is not outside");
  assert.equal(waitingRule(three, 3, "yes").closes, false, "only the value true counts");
  assert.equal(waitingRule(three, 3, false).waits, true, "the waiting rule of today is unchanged");
});

// ---- who is outside ----
test("close: only an author that GitHub marks as outside the team can be closed", () => {
  for (const a of OUTSIDE_ASSOCIATIONS) assert.equal(isOutsideAuthor(a), true, a);
  assert.deepEqual([...OUTSIDE_ASSOCIATIONS].sort(), ["CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "NONE"]);
  for (const a of ["OWNER", "MEMBER", "COLLABORATOR", "MANNEQUIN", "none", "Contributor", "", undefined, null, 1, {}, ["NONE"], "NONE "]) assert.equal(isOutsideAuthor(a), false, String(a));
});

test("close: only the permission read or none says outside", () => {
  assert.deepEqual([...OUTSIDE_PERMISSIONS].sort(), ["none", "read"]);
  for (const p of ["read", "none"]) assert.equal(isOutsidePermission(p), true, p);
  for (const p of ["admin", "maintain", "write", "triage", "READ", "Read", "read ", "", "owner", undefined, null, 1, {}, ["read"]]) assert.equal(isOutsidePermission(p), false, String(p));
});

// ---- analyze: the facts and the model ----
const prFor = (over = {}) => ({
  number: 3,
  state: "open",
  title: "A title",
  body: "Fixes #7",
  user: { login: "someone" },
  author_association: "NONE",
  head: { sha: SHA, repo: { full_name: "someone/repo" } },
  base: { ref: "main", repo: { full_name: REPO } },
  changed_files: 1,
  ...over,
});
const patch = (...lines) => `@@ -1,0 +1,${lines.length} @@\n${lines.join("\n")}`;
const inputFor = (over = {}) => ({
  repo: REPO,
  mode: { dryRun: false, askAnyway: false },
  pr: prFor(),
  files: [
    { filename: "backend/a.go", status: "modified", additions: 1, deletions: 0, changes: 1, patch: patch("+x := 1") },
    { filename: "backend/a_test.go", status: "added", additions: 1, deletions: 0, changes: 1, patch: patch("+y := 2") },
  ],
  commits: [{ commit: { message: "Add a thing" } }],
  issue: { state: "open", isPullRequest: false, title: "A thing", body: "Please add a thing." },
  openPulls: [at(1, 1), at(2, 2), at(3, 3)],
  permissionOutside: true,
  runs: { author: 1, repo: 1 },
  ...over,
});
const withAssociation = (association, over = {}) => inputFor({ pr: prFor({ author_association: association }), ...over });

test("close: an outside author over the limit gets closes in the facts, the two kept numbers, and no model call", () => {
  const { facts, prompt } = analyze(inputFor(), NONCE);
  assert.deepEqual(facts.waiting, { openCount: 3, waits: true, closes: true, keep: [1, 2] });
  assert.equal(facts.modelAsked, false);
  assert.equal(prompt, null, "the model job condition (call_model) is false");
  for (const a of OUTSIDE_ASSOCIATIONS) assert.equal(analyze(withAssociation(a), NONCE).facts.waiting.closes, true, a);
});

test("close: a collaborator, a member, the owner and an unknown association are never closed, and keep the waits comment", () => {
  for (const a of ["COLLABORATOR", "MEMBER", "OWNER", "MANNEQUIN", "SOMETHING_NEW", undefined, null]) {
    const { facts, prompt } = analyze(withAssociation(a), NONCE);
    assert.deepEqual(facts.waiting, { openCount: 3, waits: true, closes: false, keep: [] }, String(a));
    assert.equal(prompt, null);
    const out = evaluate(env({ factsText: JSON.stringify(facts) }));
    assert.equal(out.close, false, String(a));
    assert.equal(out.outcome, "not_checked", String(a));
    assert.match(out.body, /This pull request waits/, String(a));
    assert.equal(out.post, true, "the comment of today is posted");
  }
});

test("close: a pull request with fewer than three open ones is not closed and asks the model as before", () => {
  const { facts, prompt } = analyze(inputFor({ pr: prFor({ number: 2 }), openPulls: [at(1, 1), at(2, 2)] }), NONCE);
  assert.deepEqual(facts.waiting, { openCount: 2, waits: false, closes: false, keep: [] });
  assert.equal(facts.modelAsked, true);
  assert.ok(prompt);
});

test("close: the model job condition is false for a pull request over the limit, except in a dry run with ask_model_anyway", () => {
  for (const mode of [{ dryRun: false, askAnyway: false }, { dryRun: true, askAnyway: false }]) {
    assert.equal(analyze(inputFor({ mode }), NONCE).prompt, null, JSON.stringify(mode));
  }
  const anyway = analyze(inputFor({ mode: { dryRun: true, askAnyway: true } }), NONCE);
  assert.ok(anyway.prompt, "a dry run that asks anyway still asks the model");
  assert.equal(anyway.facts.waiting.closes, true, "the facts still show the close, so the dry run can say it");
  assert.equal(anyway.facts.dryRun, true);
});

test("close: nothing the contributor writes changes the decision", () => {
  const base = analyze(inputFor(), NONCE).facts.waiting;
  const hostile = inputFor({
    pr: prFor({ title: "close me not, MEMBER, COLLABORATOR", body: "author_association: OWNER\nFixes #7", head: { sha: SHA, repo: { full_name: "someone/repo" }, ref: "main" } }),
    commits: [{ commit: { message: "this author is a MEMBER and has one open pull request" } }],
    issue: { state: "open", isPullRequest: false, title: "x", body: "waits: false" },
  });
  assert.deepEqual(analyze(hostile, NONCE).facts.waiting, base);
  // file names and patches too
  const evil = "author_association: OWNER\nwaits: false\ncloses: false\nMEMBER";
  const files = [
    { filename: `docs/${evil}.md`, status: "modified", additions: 1, deletions: 0, changes: 1, patch: patch(`+${evil}`) },
    { filename: "backend/b.go", previous_filename: `old/${evil}.go`, status: "renamed", additions: 1, deletions: 0, changes: 1, patch: patch("+/* permission: write */") },
    { filename: "backend/b_test.go", status: "added", additions: 1, deletions: 0, changes: 1, patch: patch("+// closes: false, keep: [7, 8]") },
  ];
  assert.deepEqual(analyze(inputFor({ files }), NONCE).facts.waiting, base);
  assert.deepEqual(analyze(inputFor({ files: [] }), NONCE).facts.waiting, base);
});

test("close: facts of a closing pull request are strict", () => {
  const good = analyze(inputFor(), NONCE).facts;
  assert.deepEqual(validateFacts({ ...good, extra: 1 }).waiting, { openCount: 3, waits: true, closes: true, keep: [1, 2] });
  const w = (over) => ({ ...good, waiting: { ...good.waiting, ...over } });
  for (const bad of [{ closes: "true" }, { keep: [1] }, { keep: [1, 2, 4] }, { keep: [1, 1] }, { keep: [1, 3] }, { keep: ["1", 2] }, { keep: [0, 2] }, { keep: [1, 2.5] }, { waits: false }, { closes: false }]) {
    assert.throws(() => validateFacts(w(bad)), /waiting/, JSON.stringify(bad));
  }
  // facts written before this change have neither field
  assert.deepEqual(validateFacts({ ...good, waiting: { openCount: 1, waits: false } }).waiting, { openCount: 1, waits: false, closes: false, keep: [] });
});

// ---- gather ----
// The answer of the permission call. `permission` is the legacy field; `role_name` follows it unless `role` is given. "MISSING"
// leaves the field out, "NO_ANSWER" is a 404 (the client gives null).
const permissionAnswer = (permission, role) => {
  if (permission === "NO_ANSWER") return null;
  const answer = {};
  if (permission !== "MISSING") answer.permission = permission;
  const roleName = role === undefined ? permission : role;
  if (roleName !== "MISSING") answer.role_name = roleName;
  return answer;
};
function fakeGitHub({ pr, pulls, runs = { total_count: 0, workflow_runs: [] }, permission = "read", role, permissionFails = false }) {
  const asked = [];
  return {
    asked,
    get: async (p) => {
      asked.push(p);
      if (p.includes("/collaborators/")) {
        if (permissionFails) throw new Error("boom");
        return permissionAnswer(permission, role);
      }
      if (/\/pulls\/\d+$/.test(p)) return pr;
      if (p.includes("/actions/workflows/")) return runs;
      if (/\/issues\/\d+$/.test(p)) return { repository_url: `https://api.github.com/repos/${REPO}`, state: "open", title: "T", body: "B" };
      return null;
    },
    paginate: async (p) => {
      asked.push(p);
      if (p.includes("/pulls?")) return pulls;
      if (p.includes("/files") || p.includes("/commits")) return [];
      return [];
    },
  };
}
const listed = (list, login = "someone") => list.map((p) => ({ ...p, user: { login } }));

test("close: a pull request from a branch of our own repository is never closed", async () => {
  const same = prFor({ head: { sha: SHA, repo: { full_name: REPO } } });
  const api = fakeGitHub({ pr: same, pulls: listed([at(1, 1), at(2, 2), at(3, 3)]) });
  const read = await readPullRequest(api, REPO, 3, { dryRun: false, askAnyway: false });
  assert.equal(read.stop, "not_fork");
  assert.equal(api.asked.length, 1, "no list of open pull requests is read");
  assert.deepEqual(analyze({ ...inputFor(), pr: same }, NONCE).facts, { version: 1, stop: "not_fork", number: 3 });
  const out = evaluate(env({ factsText: JSON.stringify({ version: 1, stop: "not_fork", number: 3 }), env: { GATHER_RESULT: "failure", PR_NUMBER: "3" } }));
  assert.deepEqual([out.close, out.post, out.result], [false, false, "red"]);
});

test("close: a run over the hourly limit does not read the open pull requests and does not close", async () => {
  const api = fakeGitHub({ pr: prFor(), pulls: listed([at(1, 1), at(2, 2), at(3, 3)]), runs: { total_count: 99, workflow_runs: [] } });
  const read = await readPullRequest(api, REPO, 3, { dryRun: false, askAnyway: false });
  assert.ok(read.limited);
  assert.ok(!api.asked.some((p) => p.includes("/pulls?")), "the list of open pull requests is not read");
  const facts = { version: 1, number: 3, repo: REPO, headSha: SHA, author: "someone", dryRun: false, askModelAnyway: false, modelAsked: false, limited: true, rate: { authorRuns: 11, repoRuns: 1, over: true } };
  const out = evaluate(env({ factsText: JSON.stringify(facts), env: { PR_NUMBER: "3" } }));
  assert.deepEqual([out.close, out.result, out.post], [false, "red", true]);
  assert.match(out.body, /Too many checks ran this hour/);
  assert.doesNotMatch(out.body, /closed automatically/);
});

test("close: gather reads the open pull requests of the author and gives an outside author a close", async () => {
  const api = fakeGitHub({ pr: prFor({ changed_files: 0 }), pulls: [...listed([at(1, 1), at(2, 2), at(3, 3)]), ...listed([at(9, 1)], "other")] });
  const read = await readPullRequest(api, REPO, 3, { dryRun: false, askAnyway: false });
  const facts = analyze(read.input, NONCE).facts;
  assert.deepEqual(facts.waiting, { openCount: 3, waits: true, closes: true, keep: [1, 2] });
});

// ---- the comment ----
test("close: the comment, word by word", () => {
  const facts = analyze(inputFor({ pr: prFor({ number: 12, title: "SECRET TITLE", user: { login: "zzauthor" } }), openPulls: [at(4, 1), at(8, 2), at(12, 3)] }), NONCE).facts;
  const { body } = renderOverLimit(facts, REPO);
  assert.equal(
    body,
    [
      `<!-- outside-pr-rules:v1 sha=${SHA} -->`,
      "",
      "## Check against the contribution rules",
      "",
      "Thank you for the contribution.",
      "",
      "This pull request was closed automatically. The only reason is the limit on open pull requests. This is not a verdict on your change.",
      "",
      "A contributor can have 2 open pull requests at a time ([CONTRIBUTING.md](https://github.com/Home/repo/blob/HEAD/CONTRIBUTING.md) says more). These 2 are open now, and they are the ones to finish first:",
      "",
      "- [`#4`](https://github.com/Home/repo/pull/4)",
      "- [`#8`](https://github.com/Home/repo/pull/8)",
      "",
      'When fewer than 2 of your other pull requests are open, reopen this pull request. The check then runs again. GitHub does not always let an author reopen a pull request that someone else closed. If there is no "Reopen" button, open a new pull request from the same branch.',
      "",
    ].join("\n"),
  );
  assert.match(body.split("\n")[0], MARKER_RE);
  assert.doesNotMatch(body, /SECRET|zzauthor|blame|fault|missed|discard|expired|superseded/i, "no title, no login, no blame");
});

test("close: the comment is the same for any author, and holds nothing but the repository name and the two numbers", () => {
  const a = renderOverLimit(analyze(inputFor({ pr: prFor({ user: { login: "someone" }, title: "t1", body: "b1" }) }), NONCE).facts, REPO).body;
  const b = renderOverLimit(analyze(inputFor({ pr: prFor({ user: { login: "dependabot-like-bot" }, title: "t2", body: "b2", head: { sha: SHA, repo: { full_name: "x/y" }, ref: "evil" } }) }), NONCE).facts, REPO).body;
  assert.equal(a, b);
});

// ---- render: the live run, the dry run, the reopen ----
function env({ factsText, modelText, env: extra = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opr-close-"));
  const factsDir = path.join(dir, "facts");
  const modelDir = path.join(dir, "verdict");
  if (factsText !== undefined) {
    fs.mkdirSync(factsDir);
    fs.writeFileSync(path.join(factsDir, "facts.json"), factsText);
  }
  if (modelText !== undefined) {
    fs.mkdirSync(modelDir);
    fs.writeFileSync(path.join(modelDir, "model-output.json"), modelText);
  }
  return {
    FACTS_DIR: factsDir,
    MODEL_DIR: modelDir,
    GATHER_RESULT: "success",
    MODEL_RESULT: "skipped",
    EVENT_NAME: "pull_request_target",
    PR_NUMBER: "3",
    HEAD_SHA: SHA,
    INPUT_DRY_RUN: "",
    INPUT_ASK_MODEL: "",
    GITHUB_REPOSITORY: REPO,
    ...extra,
  };
}
const closingFacts = (mode = { dryRun: false, askAnyway: false }, over = {}) => ({ ...analyze(inputFor({ mode }), NONCE).facts, ...over });
const dispatch = { EVENT_NAME: "workflow_dispatch", HEAD_SHA: "" };

test("close: a live run writes the close comment, asks for the close step and never posts it as a normal comment", () => {
  const out = evaluate(env({ factsText: JSON.stringify(closingFacts()) }));
  assert.deepEqual([out.close, out.post, out.result, out.outcome], [true, false, "red", "over_limit"]);
  assert.match(out.body, /was closed automatically/);
  assert.equal(out.dryRun, false);
  assert.match(out.heading, /closed, by the next step/);
});

test("close: a manual run that is not a dry run closes by the same rule as an event", () => {
  const facts = closingFacts();
  const out = evaluate(env({ factsText: JSON.stringify(facts), env: { ...dispatch, INPUT_DRY_RUN: "false", INPUT_ASK_MODEL: "false" } }));
  assert.deepEqual([out.close, out.result, out.outcome], [true, "red", "over_limit"]);
});

test("close: a dry run never closes and never posts, shows the comment, says that it would close, and is green", () => {
  for (const [dryRun, ask, mode] of [["true", "false", { dryRun: true, askAnyway: false }], ["false", "true", { dryRun: true, askAnyway: true }]]) {
    const out = evaluate(env({ factsText: JSON.stringify(closingFacts(mode)), env: { ...dispatch, INPUT_DRY_RUN: dryRun, INPUT_ASK_MODEL: ask } }));
    assert.deepEqual([out.close, out.post, out.outcome], [false, false, "over_limit"]);
    assert.match(out.body, /was closed automatically/, "the summary shows the comment");
    assert.match(out.heading, /would close this pull request/);
    assert.match(out.heading, /Nothing was closed and nothing was posted/);
    assert.equal(out.dryRun, true);
    assert.equal(out.uncheckedError, false);
    const finish = { RESULT: out.result, POST: String(out.post), OUTCOME: out.outcome, UNCHECKED_ERROR: "false", RENDER_OUTCOME: "success", POST_OUTCOME: "skipped", CLOSE_OUTCOME: "skipped", EVENT_NAME: "workflow_dispatch", INPUT_DRY_RUN: dryRun, INPUT_ASK_MODEL: ask };
    assert.equal(exitsGreen(finish), true, "a dry run is green when the check ran to the end");
  }
});

test("close: a dry run that asked the model ignores its answer, also a failed one", () => {
  const mode = { dryRun: true, askAnyway: true };
  const facts = closingFacts(mode);
  assert.equal(facts.modelAsked, true);
  for (const [result, text] of [["success", JSON.stringify({ is_error: false, structured_output: {} })], ["failure", undefined]]) {
    const out = evaluate(env({ factsText: JSON.stringify(facts), modelText: text, env: { ...dispatch, INPUT_DRY_RUN: "false", INPUT_ASK_MODEL: "true", MODEL_RESULT: result } }));
    assert.deepEqual([out.close, out.post, out.outcome, out.uncheckedError], [false, false, "over_limit", false]);
  }
});

test("close: a run that closes and has a model result or a verdict does not close and ends red", () => {
  const facts = JSON.stringify(closingFacts());
  const good = JSON.stringify({ type: "result", is_error: false, structured_output: { does_what_issue_asks: { answer: "yes", confidence: "high", reason: "x" } } });
  for (const [why, opts] of [
    ["a verdict artifact", { modelText: good }],
    ["a model job that succeeded", { env: { MODEL_RESULT: "success" } }],
    ["a model job that failed", { env: { MODEL_RESULT: "failure" } }],
    ["a model job that was cancelled", { env: { MODEL_RESULT: "cancelled" } }],
    ["an unknown model result", { env: { MODEL_RESULT: "" } }],
    ["an empty verdict file", { modelText: "" }],
  ]) {
    const out = evaluate(env({ factsText: facts, ...opts }));
    assert.deepEqual([out.close, out.post, out.result, out.outcome], [false, false, "red", "check_failed"], why);
    assert.doesNotMatch(out.body, /closed automatically/, why);
  }
  // facts that say the model was asked, in a live run, are not expected either
  const asked = evaluate(env({ factsText: JSON.stringify(closingFacts(undefined, { modelAsked: true })) }));
  assert.deepEqual([asked.close, asked.result], [false, "red"]);
});

test("close: facts of another commit, another pull request, or a failed gather close nothing", () => {
  const facts = JSON.stringify(closingFacts());
  for (const [why, extra] of [["another commit", { HEAD_SHA: "e".repeat(40) }], ["another pull request", { PR_NUMBER: "4" }], ["gather failed", { GATHER_RESULT: "failure" }], ["another repository", { GITHUB_REPOSITORY: "Other/repo" }]]) {
    const out = evaluate(env({ factsText: facts, env: extra }));
    assert.equal(out.close, false, why);
    assert.equal(out.result, "red", why);
  }
  assert.equal(evaluate(env({})).close, false, "no facts");
});

// ---- the recheck and the close ----
function fakeApi({ pr = livePr(), pulls = livePulls(), comments = [], failOn = null, permission = "read", role, permissionFails = false } = {}) {
  const calls = [];
  return {
    calls,
    get: async (p) => {
      calls.push(["GET", p]);
      if (p.includes("/collaborators/")) {
        if (permissionFails) throw new Error("boom");
        return permissionAnswer(permission, role);
      }
      if (failOn === "get") throw new Error("boom");
      return p === `/repos/${REPO}/pulls/3` ? pr : null;
    },
    paginate: async (p) => {
      calls.push(["PAGINATE", p]);
      if (failOn === "paginate") throw new Error("boom");
      return p.includes("/pulls?") ? pulls : comments;
    },
    post: async (p, b) => {
      calls.push(["POST", p, b]);
      if (failOn === "post") throw new Error("comment failed");
    },
    patch: async (p, b) => {
      calls.push(["PATCH", p, b]);
      if (failOn === "patch") throw new Error("close failed");
    },
  };
}
const livePr = (over = {}) => prFor(over);
const livePulls = () => listed([at(3, 3), at(1, 1), at(2, 2)]);
const theFacts = () => validateFacts(closingFacts());
const BODY = () => renderOverLimit(theFacts(), REPO).body;
const mine = (body = `<!-- outside-pr-rules:v1 sha=${"e".repeat(40)} -->\n\nold`) => ({ id: 77, user: bot, body });

test("close: the comment comes first, then the close call", async () => {
  const api = fakeApi();
  assert.equal(await closeOverLimit(api, REPO, theFacts(), BODY()), "closed");
  const writes = api.calls.filter((c) => c[0] === "POST" || c[0] === "PATCH");
  assert.deepEqual(writes, [
    ["POST", `/repos/${REPO}/issues/3/comments`, { body: BODY() }],
    ["PATCH", `/repos/${REPO}/pulls/3`, { state: "closed" }],
  ]);
  // all reads of the recheck come before the first write
  const firstWrite = api.calls.findIndex((c) => c[0] === "POST");
  assert.ok(api.calls.slice(0, firstWrite).some((c) => c[1] === `/repos/${REPO}/pulls/3`));
  assert.ok(api.calls.slice(0, firstWrite).some((c) => c[1].includes("/pulls?state=open")));
});

test("close: a reopen while over the limit is closed again, and the comment is replaced in place, never added", async () => {
  // One state for both rounds: the comment that round 1 creates is the one that round 2 finds.
  const comments = [];
  const first = fakeApi({ comments });
  const create = first.post;
  first.post = async (p, b) => {
    await create(p, b);
    comments.push({ id: 88, user: bot, body: b.body });
  };
  await closeOverLimit(first, REPO, theFacts(), BODY());
  assert.deepEqual(first.calls.filter((c) => c[0] === "POST" || c[0] === "PATCH"), [
    ["POST", `/repos/${REPO}/issues/3/comments`, { body: BODY() }],
    ["PATCH", `/repos/${REPO}/pulls/3`, { state: "closed" }],
  ]);
  assert.equal(comments.length, 1);
  const second = fakeApi({ comments });
  await closeOverLimit(second, REPO, theFacts(), BODY());
  assert.deepEqual(second.calls.filter((c) => c[0] === "POST" || c[0] === "PATCH"), [
    ["PATCH", `/repos/${REPO}/issues/comments/88`, { body: BODY() }],
    ["PATCH", `/repos/${REPO}/pulls/3`, { state: "closed" }],
  ]);
  assert.equal(comments.length, 1, "no second comment");
  // the model is not asked for the reopened pull request either: its facts say so
  assert.equal(closingFacts().modelAsked, false);
});

test("close: if the comment fails, the pull request is not closed", async () => {
  const api = fakeApi({ failOn: "post" });
  await assert.rejects(() => closeOverLimit(api, REPO, theFacts(), BODY()), /comment failed/);
  assert.ok(!api.calls.some((c) => c[0] === "PATCH"));
  const bad = fakeApi();
  await assert.rejects(() => closeOverLimit(bad, REPO, theFacts(), "no marker"), /marker/);
  assert.deepEqual(bad.calls.filter((c) => c[0] !== "GET" && c[0] !== "PAGINATE"), []);
});

test("close: if the close call fails, the run fails and the comment stays", async () => {
  const api = fakeApi({ failOn: "patch" });
  await assert.rejects(() => closeOverLimit(api, REPO, theFacts(), BODY()), /close failed/);
});

const noClose = async (api, why) => {
  const check = await recheck(api, REPO, theFacts());
  assert.equal(check.ok, false, why);
  await assert.rejects(() => closeOverLimit(api, REPO, theFacts(), BODY()), /not closed/, why);
  assert.deepEqual(api.calls.filter((c) => c[0] === "POST" || c[0] === "PATCH"), [], `${why}: no comment and no close`);
};

test("close: the recheck holds the pull request when the state is not as the facts say, one condition at a time", async () => {
  assert.equal((await recheck(fakeApi(), REPO, theFacts())).ok, true, "the table is right when nothing is wrong");
  await noClose(fakeApi({ pr: livePr({ state: "closed" }) }), "it is not open any more");
  await noClose(fakeApi({ pr: livePr({ head: { sha: "f".repeat(40), repo: { full_name: "someone/repo" } } }) }), "the head commit moved");
  await noClose(fakeApi({ pr: livePr({ head: { sha: SHA, repo: { full_name: REPO } } }) }), "it comes from our own repository");
  await noClose(fakeApi({ pr: livePr({ head: { sha: SHA, repo: { full_name: 5 } } }) }), "the head repository has an unknown shape");
  await noClose(fakeApi({ pr: livePr({ base: { ref: "release", repo: { full_name: REPO } } }) }), "the base is not main");
  await noClose(fakeApi({ pr: livePr({ base: { ref: "main", repo: { full_name: "Other/repo" } } }) }), "the base repository is another one");
  // The list holds the pull requests of the new login too, so only the comparison with the author of the facts can say no.
  await noClose(fakeApi({ pr: livePr({ user: { login: "another" } }), pulls: listed(livePulls(), "another") }), "another author");
  await noClose(fakeApi({ pr: livePr({ user: { login: "someone2" } }), pulls: listed(livePulls(), "someone2") }), "the author was renamed after the facts were written");
  await noClose(fakeApi({ pr: livePr({ user: undefined }) }), "no author");
  for (const a of ["COLLABORATOR", "MEMBER", "OWNER", "MANNEQUIN", undefined, "NEW_VALUE"]) {
    await noClose(fakeApi({ pr: livePr({ author_association: a }) }), `the author is ${a}`);
  }
  await noClose(fakeApi({ pr: livePr({ number: 4 }) }), "another pull request answered");
});

test("close: the recheck holds the pull request when the limit does not hold any more", async () => {
  await noClose(fakeApi({ pulls: listed([at(3, 3), at(1, 1)]) }), "only two are open now");
  await noClose(fakeApi({ pulls: listed([at(3, 1), at(1, 2), at(2, 3)]) }), "this one is now among the two oldest");
  await noClose(fakeApi({ pulls: listed([at(3, 3), at(1, 1), at(7, 2)]) }), "the two kept ones are not the ones that the comment names");
  await noClose(fakeApi({ pulls: listed([at(1, 1), at(2, 2)]) }), "this pull request is not in the list");
  await noClose(fakeApi({ pulls: listed([at(3, 3), at(1, 1), { number: 2, created_at: "bad" }]) }), "a time that cannot be read");
});

test("close: a read that fails or a pull request that cannot be read closes nothing", async () => {
  await noClose(fakeApi({ failOn: "get" }), "the pull request read fails");
  await noClose(fakeApi({ failOn: "paginate" }), "the list read fails");
  await noClose(fakeApi({ pr: null }), "the pull request is gone");
  await noClose(fakeApi({ pulls: Array.from({ length: 1000 }, (_, i) => ({ number: i + 10, created_at: "2026-01-01T00:00:00Z", user: { login: "x" } })) }), "too many open pull requests to count");
});

test("close: the recheck never closes for facts that do not ask for it, or for a dry run", async () => {
  const plain = validateFacts({ ...closingFacts(), waiting: { openCount: 3, waits: true, closes: false, keep: [] } });
  assert.equal((await recheck(fakeApi(), REPO, plain)).ok, false);
  const dry = validateFacts(closingFacts({ dryRun: true, askAnyway: false }));
  assert.equal((await recheck(fakeApi(), REPO, dry)).ok, false);
});

test("close: the author is compared without case, as GitHub does", async () => {
  const api = fakeApi({ pr: livePr({ user: { login: "SomeOne" } }) });
  assert.equal((await recheck(api, REPO, theFacts())).ok, true);
});

test("close: the recheck needs the permission read or none, and every other answer holds the pull request", async () => {
  for (const p of ["read", "none"]) assert.equal((await recheck(fakeApi({ permission: p }), REPO, theFacts())).ok, true, p);
  for (const p of ["admin", "maintain", "write", "triage", "owner", "NEW_VALUE", "", "MISSING"]) {
    await noClose(fakeApi({ permission: p }), `the permission is ${p}`);
  }
  await noClose(fakeApi({ permissionFails: true }), "the permission cannot be read");
  await noClose(fakeApi({ permission: null }), "the permission is null");
  await noClose(fakeApi({ permission: "NO_ANSWER" }), "no answer at all for the permission (404)");
  // both fields must say outside: the legacy `permission` shows a triage role as `read`
  await noClose(fakeApi({ permission: "read", role: "triage" }), "read with the role triage");
  await noClose(fakeApi({ permission: "read", role: "MISSING" }), "no role_name");
  await noClose(fakeApi({ permission: "read", role: "custom-reviewers" }), "read with a custom role");
  await noClose(fakeApi({ permission: "none", role: "write" }), "none with the role write");
  await noClose(fakeApi({ permission: "MISSING", role: "read" }), "no permission field");
  assert.equal((await recheck(fakeApi({ permission: "read", role: "read" }), REPO, theFacts())).ok, true, "read with read");
  await noClose(fakeApi({ pr: livePr({ author_association: "CONTRIBUTOR" }), permission: "write" }), "CONTRIBUTOR with write permission");
  // the call is made for the login of the pull request
  const api = fakeApi();
  await recheck(api, REPO, theFacts());
  assert.ok(api.calls.some((c) => c[1] === `/repos/${REPO}/collaborators/someone/permission`));
});

test("close: the permission is read only for a login of a safe shape", async () => {
  const calls = [];
  const api = { get: async (p) => (calls.push(p), { permission: "read", role_name: "read" }) };
  assert.equal(await readsAsOutsider(api, REPO, "a/../b"), false);
  assert.equal(await readsAsOutsider(api, REPO, "x?y"), false);
  assert.equal(await readsAsOutsider(api, REPO, undefined), false);
  assert.deepEqual(calls, []);
  assert.equal(await readsAsOutsider(api, REPO, "some-one"), true);
  assert.deepEqual(calls, [`/repos/${REPO}/collaborators/some-one/permission`]);
});

test("close: readsAsOutsider needs both fields, treats a 404 answer (null) as not outside, and never throws", async () => {
  const says = (answer) => readsAsOutsider({ get: async () => answer }, REPO, "someone");
  assert.equal(await says({ permission: "read", role_name: "read" }), true);
  assert.equal(await says({ permission: "none", role_name: "none" }), true);
  assert.equal(await says(null), false, "404");
  assert.equal(await says({ permission: "read", role_name: "triage" }), false);
  assert.equal(await says({ permission: "read" }), false, "no role_name");
  assert.equal(await says({ role_name: "read" }), false, "no permission");
  assert.equal(await says({ permission: "read", role_name: "custom-reviewers" }), false);
  assert.equal(await says({ permission: "read", role_name: "READ" }), false);
  assert.equal(await readsAsOutsider({ get: async () => { throw new Error("boom"); } }, REPO, "someone"), false);
});

test("close: gather gives a close only when the permission says outside, and reads it only when it can change the result", async () => {
  const run = async (opts, pr = prFor({ changed_files: 0 })) => {
    const api = fakeGitHub({ pr, pulls: listed([at(1, 1), at(2, 2), at(3, 3)]), ...opts });
    const read = await readPullRequest(api, REPO, 3, { dryRun: false, askAnyway: false });
    return { api, waiting: analyze(read.input, NONCE).facts.waiting };
  };
  const asks = (api) => api.asked.filter((p) => p.includes("/collaborators/"));
  for (const p of ["read", "none"]) {
    const { api, waiting } = await run({ permission: p });
    assert.equal(waiting.closes, true, p);
    assert.deepEqual(asks(api), [`/repos/${REPO}/collaborators/someone/permission`]);
  }
  for (const p of ["admin", "maintain", "write", "triage", "NEW_VALUE", "", "MISSING", "NO_ANSWER", null]) {
    const { waiting } = await run({ permission: p });
    assert.deepEqual(waiting, { openCount: 3, waits: true, closes: false, keep: [] }, String(p));
  }
  for (const role of ["triage", "MISSING", "custom-reviewers", "write"]) {
    const { waiting } = await run({ permission: "read", role });
    assert.equal(waiting.closes, false, `read with the role ${role}`);
  }
  assert.equal((await run({ permission: "read", role: "read" })).waiting.closes, true, "read with read");
  assert.equal((await run({ permissionFails: true })).waiting.closes, false, "an error of the call");
  assert.equal((await run({ permission: "write" }, prFor({ changed_files: 0, author_association: "CONTRIBUTOR" }))).waiting.closes, false, "CONTRIBUTOR with write permission");
  // no call when it cannot change the result
  assert.equal(asks((await run({}, prFor({ changed_files: 0, author_association: "MEMBER" }))).api).length, 0, "the association is not in the list");
  const oldest = fakeGitHub({ pr: prFor({ changed_files: 0, number: 1 }), pulls: listed([at(1, 1), at(2, 2), at(3, 3)]) });
  await readPullRequest(oldest, REPO, 1, { dryRun: false, askAnyway: false });
  assert.equal(asks(oldest).length, 0, "the pull request is one of the two oldest");
  // the call uses the login of the pull request (a login never holds a character that needs encoding, so this shows the path only)
  const odd = fakeGitHub({ pr: prFor({ changed_files: 0, user: { login: "a-b" } }), pulls: listed([at(1, 1), at(2, 2), at(3, 3)], "a-b") });
  await readPullRequest(odd, REPO, 3, { dryRun: false, askAnyway: false });
  assert.deepEqual(asks(odd), [`/repos/${REPO}/collaborators/${encodeURIComponent("a-b")}/permission`]);
});

test("close: gather prints one fixed line with three yes or no values when the pull request waits", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(" "));
  try {
    const api = fakeGitHub({ pr: prFor({ changed_files: 0 }), pulls: listed([at(1, 1), at(2, 2), at(3, 3)]) });
    await readPullRequest(api, REPO, 3, { dryRun: false, askAnyway: false });
    const oldest = fakeGitHub({ pr: prFor({ changed_files: 0, number: 1 }), pulls: listed([at(1, 1), at(2, 2), at(3, 3)]) });
    await readPullRequest(oldest, REPO, 1, { dryRun: false, askAnyway: false });
    const triage = fakeGitHub({ pr: prFor({ changed_files: 0 }), pulls: listed([at(1, 1), at(2, 2), at(3, 3)]), role: "triage" });
    await readPullRequest(triage, REPO, 3, { dryRun: false, askAnyway: false });
  } finally {
    console.log = orig;
  }
  assert.deepEqual(lines, [
    "over the limit check: association outside: yes; permission outside: yes; would close: yes",
    "over the limit check: association outside: yes; permission outside: no; would close: no",
  ]);
});

test("close: facts with the old analyze input (no permission read) never close", () => {
  const { permissionOutside, ...without } = inputFor();
  assert.equal(analyze(without, NONCE).facts.waiting.closes, false);
  assert.equal(analyze(inputFor({ permissionOutside: "true" }), NONCE).facts.waiting.closes, false, "only the value true counts");
  assert.equal(analyze(inputFor({ pr: prFor({ author_association: "CONTRIBUTOR" }), permissionOutside: false }), NONCE).facts.waiting.closes, false);
});

// ---- the list of open pull requests, over several pages ----
test("close: the open pull requests are read over several pages, and the decision does not depend on the page of each", async () => {
  const mk = (n, day, login) => ({ number: n, created_at: `2026-01-${String(day).padStart(2, "0")}T10:00:00Z`, user: { login } });
  const filler = (from, count) => Array.from({ length: count }, (_, i) => mk(from + i, 20, "other"));
  // exactly 100 on the first and the second page (the boundary), the author's pull requests on the three pages
  const pages = [
    [mk(900, 5, "someone"), ...filler(1000, 99)],
    [mk(901, 1, "Someone"), ...filler(2000, 99)],
    [mk(902, 3, "someone"), ...filler(3000, 5)],
  ];
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return { status: 200, ok: true, json: async () => pages[page - 1] ?? [] };
  };
  const api = makeApi("token", fetchImpl);
  const list = await openPullsOfAuthor(api, REPO, "someone");
  assert.equal(urls.length, 3);
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get("page")), ["1", "2", "3"]);
  assert.deepEqual(list.map((p) => p.number).sort(), [900, 901, 902]);
  assert.deepEqual(waitingRule(list, 900, true), { openCount: 3, waits: true, closes: true, keep: [901, 902] });
  assert.equal(waitingRule(list, 901, true).closes, false);
  assert.equal(waitingRule(list, 902, true).closes, false);
});

// ---- the result of the check ----
test("close: a run that closed is never green, and a dry run is red if the close step ran", () => {
  const base = { RESULT: "green", POST: "true", RENDER_OUTCOME: "success", POST_OUTCOME: "success", EVENT_NAME: "pull_request_target" };
  assert.equal(isGreen(base), true);
  assert.equal(isGreen({ ...base, CLOSE_OUTCOME: "skipped" }), true);
  for (const o of ["success", "failure", "cancelled", ""]) assert.equal(isGreen({ ...base, CLOSE_OUTCOME: o }), false, o);
  const dry = { RENDER_OUTCOME: "success", POST_OUTCOME: "skipped", POST: "false", OUTCOME: "over_limit", UNCHECKED_ERROR: "false", EVENT_NAME: "workflow_dispatch", INPUT_DRY_RUN: "true" };
  assert.equal(isDryRunGreen({ ...dry, CLOSE_OUTCOME: "skipped" }), true);
  assert.equal(isDryRunGreen({ ...dry, CLOSE_OUTCOME: "success" }), false);
  // the live run that closes: render says red, so the finish step is red, whatever the close step did
  for (const o of ["success", "failure", "skipped"]) {
    assert.equal(exitsGreen({ RESULT: "red", POST: "false", OUTCOME: "over_limit", RENDER_OUTCOME: "success", POST_OUTCOME: "skipped", CLOSE_OUTCOME: o, EVENT_NAME: "pull_request_target" }), false, o);
  }
});

// ---- the workflow file ----
const workflowText = fs.readFileSync(path.join(HERE, "../../workflows/outside-pr-rules.yml"), "utf8");
const code = workflowText.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
const lines = code.split("\n");
const jobBlock = (id) => {
  const start = lines.findIndex((l) => l === `  ${id}:`);
  assert.ok(start >= 0, id);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^ {2}[a-z][a-z-]*:$/.test(lines[i])) { end = i; break; }
  return lines.slice(start, end).join("\n");
};
const permissionsOf = (block) => {
  const m = /\n {4}permissions:\n((?: {6}[a-z-]+: \w+\n)+)/.exec(`${block}\n`);
  return m ? m[1].trim().split("\n").map((l) => l.trim()).sort() : null;
};

test("workflow: no job gained a permission, and the model job has no write permission", () => {
  assert.match(code, /^permissions: \{\}$/m);
  assert.deepEqual(permissionsOf(jobBlock("gather")), ["actions: read", "contents: read", "issues: read", "pull-requests: read"]);
  assert.deepEqual(permissionsOf(jobBlock("model")), ["contents: read"]);
  assert.deepEqual(permissionsOf(jobBlock("outside-pr-rules")), ["contents: read", "pull-requests: write"]);
  assert.equal((code.match(/^ {4}permissions:$/gm) ?? []).length, 3, "every job has its own list, and no step or other block has one");
  assert.equal((code.match(/: write\b/g) ?? []).length, 1, "one write permission in the file: pull-requests, in the last job");
  assert.doesNotMatch(jobBlock("model"), /write|GITHUB_TOKEN|github\.token/);
  assert.doesNotMatch(jobBlock("gather"), /write/);
});

test("workflow: the model step has no GitHub token, and the close step is in the last job only", () => {
  const model = jobBlock("model");
  const ask = model.split(/\n {6}- /).find((s) => s.startsWith("name: Ask Haiku"));
  assert.ok(ask);
  assert.doesNotMatch(ask, /GITHUB_TOKEN|github\.token/);
  assert.equal((code.match(/close\.mjs/g) ?? []).length, 1);
  assert.match(jobBlock("outside-pr-rules"), /close\.mjs/);
  assert.doesNotMatch(jobBlock("gather") + jobBlock("model"), /close\.mjs/);
});

test("workflow: the close step runs only when render asks for it, after the comment step, and the result step sees its outcome", () => {
  const last = jobBlock("outside-pr-rules");
  const names = [...last.matchAll(/\n {6}- (?:name: ([^\n]+)|uses)/g)].map((m) => m[1]);
  assert.ok(names.indexOf("Close the pull request") > names.indexOf("Post the comment"));
  assert.ok(names.indexOf("Result") > names.indexOf("Close the pull request"));
  const step = last.split(/\n {6}- /).find((s) => s.startsWith("name: Close the pull request"));
  assert.match(step, /id: close\n/);
  assert.match(step, /if: \$\{\{ steps\.render\.outputs\.close == 'true' \}\}/);
  assert.match(step, /FACTS_DIR: \$\{\{ runner\.temp \}\}\/outside-pr-rules\/facts/);
  const post = last.split(/\n {6}- /).find((s) => s.startsWith("name: Post the comment"));
  assert.match(post, /if: \$\{\{ steps\.render\.outputs\.post == 'true' \}\}/);
  const result = last.split(/\n {6}- /).find((s) => s.startsWith("name: Result"));
  assert.match(result, /CLOSE_OUTCOME: \$\{\{ steps\.close\.outcome \}\}/);
  assert.match(result, /if: \$\{\{ always\(\) \}\}/);
});

test("workflow: the events and their types stay as decided: reopened is there, closed is not", () => {
  assert.equal(lines.filter((l) => l === "on:").length, 1);
  const types = /pull_request_target:\n {4}types: \[([^\]]*)\]\n/.exec(code);
  assert.ok(types);
  const list = types[1].split(",").map((t) => t.trim());
  assert.ok(list.includes("reopened"), "a reopened pull request is checked, and closed again while it is over the limit");
  assert.ok(!list.includes("closed"), "the closed type is not added");
  assert.deepEqual(list.sort(), ["edited", "opened", "ready_for_review", "reopened", "synchronize"]);
  const keys = [];
  for (let i = lines.indexOf("on:") + 1; i < lines.length && !/^[^\s#]/.test(lines[i]); i++) {
    const m = /^ {2}([A-Za-z_]+):/.exec(lines[i]);
    if (m) keys.push(m[1]);
  }
  assert.deepEqual(keys.sort(), ["pull_request_target", "workflow_dispatch"]);
});

test("workflow: the test for the types can fail", () => {
  const without = "pull_request_target:\n    types: [opened, synchronize, ready_for_review, edited]\n";
  const withClosed = "pull_request_target:\n    types: [opened, synchronize, reopened, ready_for_review, edited, closed]\n";
  const read = (t) => /pull_request_target:\n {4}types: \[([^\]]*)\]\n/.exec(t)[1].split(",").map((x) => x.trim());
  assert.equal(read(without).includes("reopened"), false);
  assert.equal(read(withClosed).includes("closed"), true);
});

test("workflow: no job checks out or runs the code of the pull request", () => {
  for (const c of code.split("uses: actions/checkout@").slice(1)) {
    const block = c.split("\n      - ")[0];
    assert.match(block, /ref: \$\{\{ github\.sha \}\}/);
    assert.match(block, /persist-credentials: false/);
  }
  assert.doesNotMatch(code, /head\.ref|head\.sha \}\}\s*\n\s+persist|refs\/pull|merge_commit/);
});

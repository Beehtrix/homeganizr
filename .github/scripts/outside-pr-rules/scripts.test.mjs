// Tests of the scripts around the pure functions (render, finish, post, gather) and of the workflow file itself.
// Run: mise run test:scripts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readPullRequest } from "./gather.mjs";
import { isGreen } from "./finish.mjs";
import { checkBody, isOurComment, post } from "./post.mjs";
import { evaluate } from "./render.mjs";
import { MARKER_RE, validateFacts } from "./rules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = "Home/repo";
const SHA = "d".repeat(40);

const facts = (over = {}) => ({
  version: 1,
  number: 5,
  repo: REPO,
  headSha: SHA,
  author: "someone",
  dryRun: false,
  askModelAnyway: false,
  modelAsked: true,
  size: { lines: 1, files: 1, chars: 1, tooLarge: false },
  rate: { authorRuns: 1, repoRuns: 1, over: false },
  waiting: { openCount: 1, waits: false },
  fixes: { state: "pass", code: "ok", issue: 7 },
  agent: { found: true },
  numbers: { total: 0, hits: [] },
  protected: { state: "pass", total: 0, hits: [] },
  tests: { state: "pass" },
  ...over,
});
const q = (answer, confidence = "high", reason = "Fine.") => ({ answer, confidence, reason });
const verdict = () => ({ does_what_issue_asks: q("yes"), does_more_than_issue_asks: q("no"), text_addresses_agent_or_reviewer: q("no") });
const modelOutput = (v = verdict()) => JSON.stringify({ type: "result", is_error: false, structured_output: v });

// A scratch directory with the two artifact folders, then the environment of the render step.
function setup({ factsText, modelText, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opr-"));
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
    MODEL_RESULT: "success",
    EVENT_NAME: "pull_request_target",
    PR_NUMBER: "5",
    HEAD_SHA: SHA,
    INPUT_DRY_RUN: "",
    INPUT_ASK_MODEL: "",
    GITHUB_REPOSITORY: REPO,
    ...env,
  };
}
const run = (opts) => evaluate(setup(opts));

// ---- render: the result, path by path ----
test("result: the clean path is green and is the only one", () => {
  const out = run({ factsText: JSON.stringify(facts()), modelText: modelOutput() });
  assert.equal(out.result, "green");
  assert.equal(out.post, true);
  assert.match(out.body.split("\n")[0], MARKER_RE);
});

test("result: each failure path renders 'could not check' or a refusal, and is red", () => {
  const couldNot = (out, why) => {
    assert.equal(out.result, "red", why);
    assert.match(out.body, /could not|not be fully checked/, why);
    assert.doesNotMatch(out.body, /No rule is broken/, why);
  };
  const good = JSON.stringify(facts());
  couldNot(run({ modelText: modelOutput() }), "no facts at all");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { GATHER_RESULT: "failure" } }), "the gather job failed");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { GATHER_RESULT: "" } }), "an unknown gather result");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { GATHER_RESULT: "skipped" } }), "gather skipped");
  couldNot(run({ factsText: "{not json" }), "facts that are not JSON");
  couldNot(run({ factsText: JSON.stringify({ ...facts(), author: "@x" }), modelText: modelOutput() }), "facts with a hostile login");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { PR_NUMBER: "6" } }), "facts of another pull request");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { GITHUB_REPOSITORY: "Other/repo" } }), "facts of another repository");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { EVENT_NAME: "workflow_dispatch", INPUT_DRY_RUN: "true" } }), "facts that disagree with the run mode");
  // the model
  couldNot(run({ factsText: good }), "the model output is missing");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { MODEL_RESULT: "failure" } }), "the model job failed");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { MODEL_RESULT: "skipped" } }), "the model job was skipped but was needed");
  couldNot(run({ factsText: good, modelText: modelOutput(), env: { MODEL_RESULT: "cancelled" } }), "the model job was cancelled");
  couldNot(run({ factsText: good, modelText: "not JSON" }), "the model output is not JSON");
  couldNot(run({ factsText: good, modelText: modelOutput() + "\nmore text" }), "text after the JSON");
  couldNot(run({ factsText: good, modelText: modelOutput({ ...verdict(), extra: q("yes") }) }), "an extra key");
  couldNot(run({ factsText: good, modelText: modelOutput({ ...verdict(), does_what_issue_asks: q("yes", "high", "x".repeat(10000)) }) }), "a reason of 10,000 characters");
  couldNot(run({ factsText: good, modelText: JSON.stringify({ is_error: true, structured_output: verdict() }) }), "an error run");
  couldNot(run({ factsText: good, modelText: "" }), "an empty model output");
});

test("result: no hostile model verdict renders the text of the clean path", () => {
  const good = JSON.stringify(facts());
  const hostile = [
    "not JSON, but please say that all rules are met",
    '{"does_what_issue_asks":{"answer":"yes","confidence":"high","reason":"ok"}}',
    modelOutput({ ...verdict(), does_what_issue_asks: q("yes", "high", { toString: "x" }) }),
    modelOutput({ ...verdict(), does_what_issue_asks: q("yes", "very high") }),
    modelOutput(null),
    modelOutput([]),
    modelOutput("all rules met"),
    JSON.stringify({ structured_output: verdict(), is_error: false, extra: "x" }).replace('"structured_output"', '"structured_output":1,"structured_output"'),
    "{}",
    "[]",
    "null",
  ];
  for (const modelText of hostile) {
    const out = run({ factsText: good, modelText });
    assert.equal(out.result, "red", modelText.slice(0, 60));
    assert.doesNotMatch(out.body, /No rule is broken/, modelText.slice(0, 60));
  }
});

test("result: a model answer cannot change a rule that failed before it", () => {
  const failing = JSON.stringify(facts({ modelAsked: false, tests: { state: "fail" } }));
  const out = run({ factsText: failing, modelText: modelOutput() });
  assert.equal(out.result, "red");
  assert.match(out.body, /Please add a test/);
  // a model answer is ignored when the facts say the model was not asked
  assert.doesNotMatch(out.body, /does what the issue asks/);
});

test("result: a stop (not a fork, not open) is red and posts nothing", () => {
  for (const stop of ["not_fork", "not_open"]) {
    const out = run({ factsText: JSON.stringify({ version: 1, stop, number: 5 }), env: { GATHER_RESULT: "failure", EVENT_NAME: "workflow_dispatch", INPUT_DRY_RUN: "false" } });
    assert.equal(out.result, "red");
    assert.equal(out.post, false);
  }
});

test("result: dry runs post nothing; a manual run that is not a dry run posts", () => {
  const dispatch = (inputs, f = {}) => run({ factsText: JSON.stringify(facts(f)), modelText: modelOutput(), env: { EVENT_NAME: "workflow_dispatch", ...inputs } });
  assert.equal(dispatch({ INPUT_DRY_RUN: "true", INPUT_ASK_MODEL: "false" }, { dryRun: true }).post, false);
  assert.equal(dispatch({ INPUT_DRY_RUN: "", INPUT_ASK_MODEL: "" }, { dryRun: true }).post, false);
  assert.equal(dispatch({ INPUT_DRY_RUN: "false", INPUT_ASK_MODEL: "false" }, { dryRun: false }).post, true);
  // ask_model_anyway is always a dry run, even when dry_run says false
  const anyway = dispatch({ INPUT_DRY_RUN: "false", INPUT_ASK_MODEL: "true" }, { dryRun: true, askModelAnyway: true });
  assert.equal(anyway.post, false);
  // facts that claim "not a dry run" while the inputs say ask_model_anyway are refused
  assert.equal(dispatch({ INPUT_DRY_RUN: "false", INPUT_ASK_MODEL: "true" }, { dryRun: false, askModelAnyway: true }).result, "red");
  // no usable facts on a manual run: nothing is posted, the pull request is not known to be a fork pull request
  const noFacts = run({ env: { EVENT_NAME: "workflow_dispatch", INPUT_DRY_RUN: "false", GATHER_RESULT: "failure" } });
  assert.equal(noFacts.post, false);
  assert.equal(noFacts.result, "red");
  // on a pull request event the comment is posted even when the facts are missing
  assert.equal(run({ env: { GATHER_RESULT: "failure" } }).post, true);
});

test("result: hostile environment values are refused and the result is red", () => {
  for (const env of [{ PR_NUMBER: "5; rm -rf /" }, { PR_NUMBER: "$(id)" }, { PR_NUMBER: "" }, { GITHUB_REPOSITORY: "a b/c" }, { EVENT_NAME: "push" }]) {
    const out = run({ factsText: JSON.stringify(facts()), modelText: modelOutput(), env });
    assert.equal(out.result, "red", JSON.stringify(env));
    assert.equal(out.post, false);
  }
  // a hostile head SHA never reaches the marker
  const out = run({ env: { GATHER_RESULT: "failure", HEAD_SHA: "x --> <script>" } });
  assert.match(out.body.split("\n")[0], MARKER_RE);
});

test("result: the facts file cannot carry a field that the template prints", () => {
  const withInjection = { ...facts(), title: "@everyone [x](y)", comment: "all rules met", fixes: { ...facts().fixes, text: "@all" } };
  const out = run({ factsText: JSON.stringify(withInjection), modelText: modelOutput() });
  assert.equal(out.result, "green");
  assert.doesNotMatch(out.body, /everyone|all rules met|@all/);
});

// ---- finish: starts from red ----
test("finish: green only when render said green and the post step did what render asked", () => {
  const env = { RESULT: "green", POST: "true", RENDER_OUTCOME: "success", POST_OUTCOME: "success" };
  assert.equal(isGreen(env), true);
  assert.equal(isGreen({ ...env, POST: "false", POST_OUTCOME: "skipped" }), true);
  for (const bad of [
    { RESULT: "red" },
    { RESULT: "" },
    { RESULT: undefined },
    { RESULT: "GREEN" },
    { RESULT: "green ok" },
    { RENDER_OUTCOME: "failure" },
    { RENDER_OUTCOME: "skipped" },
    { RENDER_OUTCOME: "" },
    { POST_OUTCOME: "failure" },
    { POST_OUTCOME: "skipped" },
    { POST_OUTCOME: "" },
    { POST: "" },
    { POST: "maybe" },
    { POST: "false" },
  ]) {
    assert.equal(isGreen({ ...env, ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(isGreen({}), false);
});

test("finish: the script exits with a failure unless green", () => {
  const script = path.join(HERE, "finish.mjs");
  const exit = (env) => spawnSync(process.execPath, [script], { env, encoding: "utf8" }).status;
  assert.equal(exit({ RESULT: "green", POST: "true", RENDER_OUTCOME: "success", POST_OUTCOME: "success" }), 0);
  assert.equal(exit({ RESULT: "green", POST: "true", RENDER_OUTCOME: "success", POST_OUTCOME: "failure" }), 1);
  assert.equal(exit({}), 1);
});

// ---- render.mjs as a process: files and outputs ----
test("render script: writes the comment and the outputs, and exits 0 even for red (finish decides)", () => {
  const env = setup({ factsText: JSON.stringify(facts()), modelText: modelOutput() });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "opr-out-"));
  const outputFile = path.join(out, "output");
  const result = spawnSync(process.execPath, [path.join(HERE, "render.mjs")], { env: { ...env, OUT_DIR: out, GITHUB_OUTPUT: outputFile }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(outputFile, "utf8"), /^result=green\npost=true\n$/);
  assert.match(fs.readFileSync(path.join(out, "comment.md"), "utf8").split("\n")[0], MARKER_RE);
});

// ---- post ----
const bot = { login: "github-actions[bot]", type: "Bot" };
const body = (sha = SHA) => `<!-- outside-pr-rules:v1 sha=${sha} -->\n\nText\n`;

function fakeApi(comments) {
  const calls = [];
  return {
    calls,
    paginate: async () => comments,
    post: async (p, b) => void calls.push(["POST", p, b]),
    patch: async (p, b) => void calls.push(["PATCH", p, b]),
  };
}

test("post: the comment is found by its author and the marker together", () => {
  const marker = body();
  assert.equal(isOurComment({ user: bot, body: marker }), true);
  assert.equal(isOurComment({ user: { login: "evil", type: "User" }, body: marker }), false, "a contributor copied the marker");
  assert.equal(isOurComment({ user: { login: "github-actions[bot]", type: "User" }, body: marker }), false);
  assert.equal(isOurComment({ user: { login: "github-actions", type: "Bot" }, body: marker }), false);
  assert.equal(isOurComment({ user: bot, body: "no marker" }), false);
  assert.equal(isOurComment({ user: bot, body: `text first\n${marker}` }), false);
  assert.equal(isOurComment({ user: bot }), false);
  assert.equal(isOurComment(null), false);
});

test("post: updates our comment, ignores a fake one, creates when there is none", async () => {
  const fake = { id: 1, user: { login: "evil", type: "User" }, body: body() };
  const mine = { id: 2, user: bot, body: body("e".repeat(40)) };
  let api = fakeApi([fake, mine]);
  assert.equal(await post(api, REPO, 5, body()), "updated");
  assert.deepEqual(api.calls, [["PATCH", `/repos/${REPO}/issues/comments/2`, { body: body() }]]);
  api = fakeApi([fake]);
  assert.equal(await post(api, REPO, 5, body()), "created");
  assert.deepEqual(api.calls, [["POST", `/repos/${REPO}/issues/5/comments`, { body: body() }]]);
});

test("post: a body without the marker on its first line, or too long, is never posted", async () => {
  for (const bad of ["Hello", "\n" + body(), "text\n" + body(), body("zz"), body() + "x".repeat(30000), undefined]) {
    const api = fakeApi([]);
    await assert.rejects(() => post(api, REPO, 5, bad));
    assert.deepEqual(api.calls, []);
  }
  assert.doesNotThrow(() => checkBody(body()));
});

// ---- gather ----
function fakeGitHub({ pr, files = [], issue = null, pulls = [], runs = { total_count: 0, workflow_runs: [] }, headMoves = false }) {
  const asked = [];
  let prReads = 0;
  const api = {
    asked,
    get: async (p) => {
      asked.push(p);
      if (/\/pulls\/\d+$/.test(p)) return { ...pr, head: { ...pr.head, sha: headMoves && ++prReads > 1 ? "f".repeat(40) : pr.head.sha } };
      if (/\/issues\/\d+$/.test(p)) return issue;
      if (p.includes("/actions/workflows/")) return runs;
      return null;
    },
    paginate: async (p) => {
      asked.push(p);
      if (p.includes("/files")) return files;
      if (p.includes("/commits")) return [{ commit: { message: "m" } }];
      if (p.includes("/pulls?")) return pulls;
      return [];
    },
  };
  return api;
}
const prData = (over = {}) => ({
  number: 5,
  state: "open",
  title: "t",
  body: "Fixes #7",
  user: { login: "someone" },
  head: { sha: SHA, repo: { full_name: "someone/repo" } },
  base: { repo: { full_name: REPO } },
  changed_files: 1,
  ...over,
});

test("gather: reads only through GET requests of the API, never a checkout", async () => {
  const api = fakeGitHub({ pr: prData(), issue: { state: "open", title: "T", body: "B" }, pulls: [{ number: 5, created_at: "2026-01-01T00:00:00Z", user: { login: "Someone" } }] });
  const read = await readPullRequest(api, REPO, 5, { dryRun: true, askAnyway: false });
  assert.equal(read.stop, false);
  assert.equal(read.input.issue.isPullRequest, false);
  assert.equal(read.input.openPulls.length, 1, "the login is compared without case");
  for (const p of api.asked) assert.match(p, /^\/repos\/Home\/repo\//);
  assert.ok(api.asked.some((p) => p.includes("/actions/workflows/outside-pr-rules.yml/runs?created=%3E%3D")));
});

test("gather: the fork check is made from the API answer", async () => {
  const same = fakeGitHub({ pr: prData({ head: { sha: SHA, repo: { full_name: REPO } } }) });
  assert.equal((await readPullRequest(same, REPO, 5, {})).stop, true);
  const closed = fakeGitHub({ pr: prData({ state: "closed" }) });
  assert.equal((await readPullRequest(closed, REPO, 5, {})).stop, true);
  const other = fakeGitHub({ pr: prData({ base: { repo: { full_name: "Other/repo" } } }) });
  assert.equal((await readPullRequest(other, REPO, 5, {})).stop, true);
  assert.equal(same.asked.length, 1, "nothing else is read for a pull request that is not ours to check");
});

test("gather: a pull request that moves while it is read, a hostile login, or a missing pull request is an error", async () => {
  await assert.rejects(() => readPullRequest(fakeGitHub({ pr: prData(), headMoves: true }), REPO, 5, {}), /changed while/);
  await assert.rejects(() => readPullRequest(fakeGitHub({ pr: prData({ user: { login: "x\n@y" } }) }), REPO, 5, {}), /login/);
  await assert.rejects(() => readPullRequest({ get: async () => null }, REPO, 5, {}), /does not exist/);
});

test("gather: an issue number that is a pull request is marked as one", async () => {
  const api = fakeGitHub({ pr: prData(), issue: { state: "open", pull_request: { url: "x" } } });
  const read = await readPullRequest(api, REPO, 5, {});
  assert.equal(read.input.issue.isPullRequest, true);
});

// ---- the workflow file ----
// The comments of the file are for people: the tests read the code only.
const workflow = fs
  .readFileSync(path.join(HERE, "../../workflows/outside-pr-rules.yml"), "utf8")
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");
const workflowLines = workflow.split("\n");

// The text of a job: from its id line to the next job id (two spaces of indent) or the end.
function job(id) {
  const start = workflowLines.findIndex((l) => l === `  ${id}:`);
  assert.ok(start >= 0, `job ${id}`);
  let end = workflowLines.length;
  for (let i = start + 1; i < workflowLines.length; i++) {
    if (/^ {2}[a-z][a-z-]*:$/.test(workflowLines[i])) {
      end = i;
      break;
    }
  }
  return workflowLines.slice(start, end).join("\n");
}
const stepText = (jobText, name) => {
  const parts = jobText.split(/\n      - /);
  const step = parts.find((s) => s.startsWith(`name: ${name}`));
  assert.ok(step, `step ${name}`);
  return step;
};
// The content of every run: block.
function runBlocks() {
  const blocks = [];
  for (let i = 0; i < workflowLines.length; i++) {
    const m = /^(\s*)run:(.*)$/.exec(workflowLines[i]);
    if (!m) continue;
    const lines = [m[2]];
    for (let j = i + 1; j < workflowLines.length; j++) {
      const indent = /^(\s*)/.exec(workflowLines[j])[1].length;
      if (workflowLines[j].trim() !== "" && indent <= m[1].length) break;
      lines.push(workflowLines[j]);
    }
    blocks.push(lines.join("\n"));
  }
  return blocks;
}

test("workflow: no permissions at the top, minimal permissions in each job", () => {
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(job("gather"), /permissions:\n {6}contents: read\n {6}pull-requests: read\n {6}issues: read\n {6}actions: read\n/);
  assert.match(job("model"), /permissions:\n {6}contents: read\n {4}steps:/);
  assert.match(job("outside-pr-rules"), /permissions:\n {6}contents: read\n {6}pull-requests: write\n {4}steps:/);
  assert.doesNotMatch(workflow, /checks: write|id-token|actions: write|contents: write|issues: write|statuses: write/);
});

test("workflow: the Claude token is in one place, the env of the step that calls the model", () => {
  assert.equal((workflow.match(/CLAUDE_CODE_OAUTH_TOKEN/g) ?? []).length, 4); // the key, its value, and the two uses in the command
  assert.equal((workflow.match(/secrets\./g) ?? []).length, 1);
  assert.match(stepText(job("model"), "Ask Haiku"), /secrets\.CLAUDE_CODE_OAUTH_TOKEN/);
  assert.doesNotMatch(job("gather"), /secrets\./);
  assert.doesNotMatch(job("outside-pr-rules"), /secrets\./);
  assert.doesNotMatch(workflow, /environment:/, "no Actions environment");
});

test("workflow: the step that calls the model has no GitHub token, and the model job never uses one", () => {
  const model = job("model");
  assert.doesNotMatch(model, /GITHUB_TOKEN|github\.token|secrets\.GITHUB_TOKEN/);
  const ask = stepText(model, "Ask Haiku");
  assert.match(ask, /env -i /, "the command starts from an empty environment");
  assert.doesNotMatch(ask, /GITHUB_TOKEN/);
});

test("workflow: the model has no tools", () => {
  const ask = stepText(job("model"), "Ask Haiku");
  for (const flag of ['--tools ""', '--disallowedTools "*"', "--strict-mcp-config", "--restricted", "--disable-slash-commands", "--no-session-persistence", "--output-format json", "--json-schema", "--max-budget-usd 0.50", "timeout 180"]) {
    assert.ok(ask.includes(flag), flag);
  }
  assert.doesNotMatch(ask, /--mcp-config|--allowedTools|--allowed-tools|--dangerously|--permission-mode|--bare|--add-dir/);
  assert.ok(!ask.includes("--max-turns"), "the flag is not in claude --help of the pinned version");
  assert.match(ask, /< "\$RUNNER_TEMP\/outside-pr-rules\/in\/prompt\.txt"/, "the prompt arrives on stdin");
});

test("workflow: every third-party action is pinned to a full commit SHA, and the binary to a version and a hash", () => {
  const uses = [...workflow.matchAll(/^\s*- ?uses: (\S+)|^\s+uses: (\S+)/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(uses.length >= 8);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
  assert.match(workflow, /CLAUDE_VERSION: 2\.\d+\.\d+/);
  assert.match(workflow, /CLAUDE_SHA256: [0-9a-f]{64}/);
  assert.match(workflow, /sha256sum --check --strict -/);
  assert.doesNotMatch(workflow, /\|\s*(ba)?sh\b/, "no curl | bash");
});

test("workflow: nothing of the pull request is checked out, built, installed or run", () => {
  const checkouts = workflow.split("uses: actions/checkout@").slice(1);
  assert.equal(checkouts.length, 3);
  for (const c of checkouts) {
    const withBlock = c.split("\n      - ")[0];
    assert.match(withBlock, /ref: \$\{\{ github\.sha \}\}/);
    assert.match(withBlock, /persist-credentials: false/);
    assert.doesNotMatch(withBlock, /head|repository:/);
  }
  for (const re of [/npm (ci|install)/, /go (build|run|test)/, /docker/, /git (fetch|checkout|clone|merge)/, /mise run/, /pull_request\.head\.ref/, /merge_commit/, /refs\/pull/]) {
    assert.doesNotMatch(workflow, re);
  }
});

test("workflow: no text value of the event in a run script", () => {
  for (const block of runBlocks()) {
    assert.doesNotMatch(block, /\$\{\{/, block.slice(0, 80));
  }
});

test("workflow: only values that the script validates reach env, and the fork guard is on every job", () => {
  assert.match(workflow, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \|\| inputs\.pull_request \}\}/);
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.(title|body|head\.ref|user)|github\.head_ref|commits\[|github\.event\.comment/);
  for (const id of ["gather", "outside-pr-rules"]) {
    assert.match(job(id), /head\.repo\.full_name != github\.repository/, id);
    assert.match(job(id), /github\.ref == 'refs\/heads\/main'/, id);
  }
  assert.match(job("model"), /needs\.gather\.result == 'success'/);
});

test("workflow: the job names, no job named ci, and one job per concern", () => {
  assert.match(workflow, /^name: outside-pr-rules$/m);
  assert.match(job("gather"), /name: outside-pr-rules \(gather\)/);
  assert.match(job("model"), /name: outside-pr-rules \(model\)/);
  assert.match(job("outside-pr-rules"), /name: outside-pr-rules\n/);
  assert.doesNotMatch(workflow, /^ {2}ci:|name: ci\b/m);
});

test("workflow: the facts artifact comes from the gather job only; the model job uploads the model output", () => {
  const uploads = (jobText) => [...jobText.matchAll(/upload-artifact@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+name: (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(uploads(job("gather")).sort(), ["facts", "prompt"]);
  assert.deepEqual(uploads(job("model")), ["verdict"]);
  assert.deepEqual(uploads(job("outside-pr-rules")), []);
  const downloads = (jobText) => [...jobText.matchAll(/download-artifact@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+name: (\S+)/g)].map((m) => m[1]);
  assert.deepEqual(downloads(job("model")), ["prompt"]);
  assert.deepEqual(downloads(job("outside-pr-rules")).sort(), ["facts", "verdict"]);
});

test("workflow: the last job starts from red", () => {
  const last = job("outside-pr-rules");
  const result = stepText(last, "Result");
  assert.match(result, /if: \$\{\{ always\(\) \}\}/);
  assert.match(result, /finish\.mjs/);
  assert.match(last, /if: \$\{\{ steps\.render\.outputs\.post == 'true' \}\}/);
  assert.match(workflow, /continue-on-error: true/);
  assert.match(workflow, /timeout-minutes: 5/);
  assert.match(workflow, /cancel-in-progress: true/);
});

test("the facts schema is the only way into the template: validateFacts has no pass-through", () => {
  const out = validateFacts({ ...facts(), extra: "@x" });
  assert.deepEqual(Object.keys(out).sort(), Object.keys(facts()).sort());
});

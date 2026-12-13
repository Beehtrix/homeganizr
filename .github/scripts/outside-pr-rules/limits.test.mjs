// Tests of the limits and of the protected paths of the rules: hostile long input, and the rule that every file skipped by
// name is a protected path. Run: mise run test:scripts
// The numbers after # in these fixtures are invented.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { analyze as realAnalyze, buildPrompt } from "./analyze.mjs";
import {
  LOCK_FILE_NAMES,
  MAX_SCAN_LINE_CHARS,
  MAX_SCAN_TOTAL_CHARS,
  checkProtected,
  classifyFile as realClassifyFile,
  findNumbers as realFindNumbers,
  isGeneratedFile,
  isLockFile,
  protectedGroup,
  validateFacts,
  colourRanges,
} from "./rules.mjs";
import { withCounts, withCountsAll } from "./testlib.mjs";

// The fixtures give a patch; the counts of the files API are filled in from it unless the fixture sets them.
const classifyFile = (f) => realClassifyFile(withCounts(f));
const findNumbers = (files) => realFindNumbers(withCountsAll(files));
const analyze = (input, nonce) => realAnalyze({ ...input, files: withCountsAll(input.files) }, nonce);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const patchOf = (line) => `@@ -1,1 +1,2 @@\n ctx\n+${line}`;

// ---- hostile long input: no call may run long ----
// limits.hostile.mjs calls each exported check on 40, 400 and 40,000 repeated characters of digits, hex, spaces, commas and
// brackets (and the starts of declarations and quoted colours), each with a tail that does not match. A call over 250 ms fails.
test("limits: each exported check on hostile long input is fast", () => {
  const run = spawnSync(process.execPath, [path.join(HERE, "limits.hostile.mjs")], { encoding: "utf8", timeout: 90000 });
  assert.equal(run.error, undefined, `the hostile run did not end in 90 s: a pattern is not linear (${run.error?.code})`);
  assert.equal(run.status, 0, run.stderr);
});

test("limits: a line over the limit is an ordinary line, and so is every line after the total limit", () => {
  const hex = "a { color: #123456; }";
  const css = (line) => findNumbers([{ filename: "web/a.css", status: "added", changes: 1, patch: patchOf(line) }]).total;
  assert.equal(css(hex), 0, "a colour in a short line is skipped");
  // the same colour in a line that is too long is not exempt: it counts as an ordinary line, and an ordinary line has `#1234`... as a number
  const long = `${hex} ${"x".repeat(MAX_SCAN_LINE_CHARS)} #12345`;
  assert.equal(css(long), 1, "a long line keeps the strict check");
  assert.equal(css(`a { color: #123456; } ${"x".repeat(MAX_SCAN_LINE_CHARS - 40)} #12345`), 1, "a short line still sees its number");
  assert.deepEqual(colourRanges("a.css", "a { color: #123456; }", null, 5), []);
  assert.deepEqual(colourRanges("a.css", "a { color: #123456; }"), [[11, 18]]);
  // the total: after the budget is used, a line is not scanned by the colour rule
  const lines = Array.from({ length: Math.ceil(MAX_SCAN_TOTAL_CHARS / 17) + 50 }, () => `a{color:#123456;}`);
  const r = findNumbers([{ filename: "web/a.css", status: "added", changes: 1, patch: `@@ -1 +1 @@\n${lines.map((l) => `+${l}`).join("\n")}` }]);
  assert.equal(r.total > 0, true, "the lines after the total limit count as ordinary lines");
  assert.equal(r.total < lines.length, true, "the lines inside the limit are still scanned");
});

test("limits: the nonce is removed from text until the text does not change", () => {
  const nonce = "0123456789abcdeffedcba9876543210"; // the two halves differ
  const half = nonce.length / 2;
  const evil = `${nonce.slice(0, half)}${nonce}${nonce.slice(half)}`; // removing the nonce once leaves a new nonce
  const prompt = buildPrompt({ pr: { title: "t", body: evil }, commits: [], issue: null, files: [] }, nonce);
  const inside = prompt.split(`<data nonce=${nonce} name=pull_request_description>\n`)[1].split(`\n</data nonce=${nonce}>`)[0];
  assert.equal(inside.includes(nonce), false);
  const opens = prompt.match(new RegExp(`<data nonce=${nonce} name=`, "g")) ?? [];
  assert.equal(opens.length, 5);
});

// ---- protected paths ----
test("protected: a generated file is always protected; with a change of the contract it is an open item, never a pass", () => {
  for (const p of ["backend/x_gen.go", "backend/internal/api/gen/api.gen.go", "web/src/api/gen/zod.gen.ts", "web/src/api/gen/client.ts", "gen/a.json", "docs/gen/notes.md"]) {
    assert.equal(protectedGroup(p), "generated", p);
    const alone = checkProtected([{ filename: p }], "Fix the date shown on the task screen");
    assert.equal(alone.state, "fail", `${p}: the contract did not change`);
    const withContract = checkProtected([{ filename: "api/openapi.yaml" }, { filename: p }], "Fix the date shown on the task screen");
    assert.notEqual(withContract.state, "pass", `${p}: the contract changed too`);
    assert.equal(withContract.state, "open", p);
    assert.deepEqual(withContract.hits.map((h) => h.group), ["generated_contract"], p);
  }
  assert.equal(protectedGroup("web/src/generic/a.ts"), null);
  assert.equal(checkProtected([{ filename: "web/src/generic/a.ts" }, { filename: "api/openapi.yaml" }], "").state, "pass");
  // another protected file next to the contract change still fails
  assert.equal(checkProtected([{ filename: "api/openapi.yaml" }, { filename: "web/src/api/gen/zod.gen.ts" }, { filename: ".github/workflows/ci.yml" }], "").state, "fail");
});

test("protected: every file that the number check skips by name is a protected path", () => {
  const skipped = [];
  for (const name of LOCK_FILE_NAMES) skipped.push(name, `web/${name}`, `a/b/${name}`);
  skipped.push("backend/x_gen.go", "x_gen.go", "backend/internal/api/gen/api.gen.go", "web/src/api/gen/zod.gen.ts", "gen/a.txt", "a/gen/b/c.json");
  for (const p of skipped) {
    assert.equal(isLockFile(p) || isGeneratedFile(p), true, `${p} is a skipped name`);
    assert.equal(classifyFile({ filename: p, status: "modified", patch: "@@ -1 +1 @@\n+x" }) === "lock" || classifyFile({ filename: p, status: "modified", patch: "@@ -1 +1 @@\n+x" }) === "generated", true, p);
    assert.notEqual(protectedGroup(p), null, `${p} is skipped by name and must be protected`);
  }
  for (const name of ["yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "npm-shrinkwrap.json"]) assert.ok(LOCK_FILE_NAMES.includes(name), name);
});

test("protected: .gitattributes and .gitmodules", () => {
  assert.equal(protectedGroup(".gitattributes"), "tooling");
  assert.equal(protectedGroup(".gitmodules"), "tooling");
  assert.equal(protectedGroup("web/.gitattributes"), "tooling");
  assert.equal(protectedGroup("docs/gitattributes.md"), null);
});

test("facts: the counts of the files read are required", () => {
  const base = { total: 0, unread: 0, read: 1, lock: 0, generated: 0, nothing: 0, hits: [] };
  const raw = {
    version: 1, number: 5, repo: "Home/repo", headSha: "a".repeat(40), author: "someone", dryRun: false, askModelAnyway: false, modelAsked: false,
    size: { lines: 1, files: 1, chars: 1, tooLarge: false, unread: false }, rate: { authorRuns: 1, repoRuns: 1, over: false }, waiting: { openCount: 1, waits: false },
    fixes: { state: "pass", code: "ok", issue: 7 }, agent: { found: true }, numbers: base, protected: { state: "pass", total: 0, hits: [] }, tests: { state: "pass" },
  };
  assert.doesNotThrow(() => validateFacts(raw));
  for (const k of ["read", "lock", "generated", "nothing"]) assert.throws(() => validateFacts({ ...raw, numbers: { ...base, [k]: undefined } }), /numbers/, k);
  assert.throws(() => validateFacts({ ...raw, numbers: { ...base, read: -1 } }), /numbers/);
});

test("analyze: the facts of a pull request carry the files read", () => {
  const input = {
    repo: "Home/repo", mode: { dryRun: false, askAnyway: false },
    pr: { number: 5, state: "open", title: "t", body: "No agent was used.\n\nFixes #7", user: { login: "someone" }, head: { sha: "a".repeat(40), repo: { full_name: "someone/repo" } }, base: { ref: "main" }, changed_files: 1 },
    files: [{ filename: "backend/a_test.go", status: "added", changes: 1, patch: "@@ -0,0 +1 @@\n+x" }], commits: [], issue: { state: "open", isPullRequest: false, title: "t", body: "b" },
    openPulls: [{ number: 5, created_at: "2026-01-01T00:00:00Z" }], runs: { author: 0, repo: 0 },
  };
  assert.equal(analyze(input, "0123456789abcdef0123456789abcdef").facts.numbers.read, 1);
});

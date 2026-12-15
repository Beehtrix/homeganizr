// The deterministic checks of the outside-pr-rules workflow, as pure functions (no network, no file access).
// Everything that comes from a pull request (title, description, commit messages, file names, diff, branch, login, the
// linked issue) is hostile text here: the functions read it, they never run it, and nothing in it is printed unescaped
// (see comment.mjs).

// ---- Limits. Each one lives in one named constant. ----
export const MAX_CHANGED_LINES = 800;
export const MAX_CHANGED_FILES = 30;
export const MAX_DIFF_CHARS = 40000;
export const MAX_RUNS_PER_AUTHOR_PER_HOUR = 10;
export const MAX_RUNS_PER_REPO_PER_HOUR = 30;
export const MAX_LIVE_PULL_REQUESTS = 2;
// The files API lists at most 3,000 files; the check lists at most this many and calls a larger change too large.
export const MAX_LISTED_FILES = 300;
export const MAX_COMMITS_READ = 100;
export const ISSUE_BODY_CHARS = 4000;
export const PR_BODY_CHARS = 6000;
export const PR_TITLE_CHARS = 300;
export const COMMIT_MESSAGE_CHARS = 300;
export const MAX_HITS_STORED = 50;
// Text from outside is scanned under hard limits, whatever the patterns do. A line longer than MAX_SCAN_LINE_CHARS is not
// scanned by the colour rule (it counts as an ordinary line, so it keeps the strict check). The colour rule scans at most
// MAX_SCAN_TOTAL_CHARS characters in one call; after that every line counts as an ordinary line.
export const MAX_SCAN_LINE_CHARS = 1000;
export const MAX_SCAN_TOTAL_CHARS = 200000;
export const MAX_ITEMS_SHOWN = 10;
export const REASON_MAX_CHARS = 240;
export const PATH_MAX_CHARS = 100;
export const MODEL_OUTPUT_MAX_BYTES = 65536;
export const COMMENT_MAX_CHARS = 20000;

// The only base branch that is checked. The workflow file of the base branch is the one that runs with the secret.
export const BASE_BRANCH = "main";
export const WORKFLOW_FILE = "outside-pr-rules.yml";
export const MARKER_PREFIX = "<!-- outside-pr-rules:v1 sha=";
export const MARKER_RE = /^<!-- outside-pr-rules:v1 sha=[0-9a-f]{40} -->$/;
export const BOT_LOGIN = "github-actions[bot]";

const PR_NUMBER_RE = /^[0-9]{1,7}$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

export function parsePullNumber(text) {
  if (typeof text !== "string" || !PR_NUMBER_RE.test(text)) throw new Error("the pull request number is not 1 to 7 digits");
  const n = Number(text);
  if (n < 1) throw new Error("the pull request number is not positive");
  return n;
}
export const isLogin = (s) => typeof s === "string" && LOGIN_RE.test(s);
export const isRepo = (s) => typeof s === "string" && REPO_RE.test(s);
export const isSha = (s) => typeof s === "string" && SHA_RE.test(s);

// The pull request comes from a fork (or from a repository that was deleted: the head repository is then null).
export function isFork(pr, repo) {
  const head = pr?.head?.repo;
  if (head === null || head === undefined) return true;
  if (typeof head.full_name !== "string") return false; // unknown shape: not proven to be a fork
  return head.full_name.toLowerCase() !== String(repo).toLowerCase();
}

// Manual runs: the default is a dry run; ask_model_anyway forces a dry run. A pull request event is never a dry run.
export function resolveRunMode(eventName, inputDryRun, inputAskModel) {
  if (eventName === "pull_request_target") return { dryRun: false, askAnyway: false };
  if (eventName === "workflow_dispatch") {
    const askAnyway = inputAskModel === "true";
    return { dryRun: askAnyway || inputDryRun !== "false", askAnyway };
  }
  throw new Error("unknown event");
}

// ---- Files ----
// The lock files are skipped by exact name, in any directory. A file such as `notes.lock` is read like any other file.
export const LOCK_FILE_NAMES = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "go.sum", "mise.lock", "skills-lock.json", "Cargo.lock"];
export const isLockFile = (p) => LOCK_FILE_NAMES.includes(p.slice(p.lastIndexOf("/") + 1));
// Generated files, as AGENTS.md says: `*_gen.go` and any file under a directory named `gen`.
export const isGeneratedFile = (p) => /_gen\.go$/.test(p) || /(^|\/)gen\//.test(p);
// A renamed file counts under its old path and under its new path, as .github/scripts/docs-only.sh does for the ci gate.
export const pathsOf = (f) => [f?.filename, f?.previous_filename].filter((x) => typeof x === "string");
// Lock files and generated files do not count for the size and are not read for numbers. A file is skipped by name only when
// each of its paths, old and new, is a lock file or a generated file: a file that is renamed into a `gen/` folder, or renamed
// to a lock file name, is read like any other file.
export const isSkippedByName = (f) => pathsOf(f).length > 0 && pathsOf(f).every((p) => isLockFile(p) || isGeneratedFile(p));
export const isCountedChange = (f) => !isSkippedByName(f);

// The blob of an empty file. GitHub gives a new empty file and a new binary file the same numbers (no lines, no patch); the
// blob id tells them apart.
export const EMPTY_BLOB_SHA = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
// Every changed file ends in exactly one of these:
//   read      the diff is there and the lines are read
//   lock      skipped by name: a lock file
//   generated skipped by name: a generated file
//   nothing   there is nothing to read: the file is removed, renamed with proven same content, or a new empty file
//   not_read  everything else: a binary file, a diff GitHub left out, a mode change, a shape this code does not know
// The decision never depends on the `additions` count alone. The default is not_read.
// A renamed file without a patch is `nothing` only when the content is proven the same: f.previous_sha is the blob id that
// gather.mjs read for the old path at the base commit of the pull request, and it must equal f.sha, the blob id of the new
// file. A rename that also changed the file into a binary file has a new blob id and is not_read.
// The `+` lines and the `-` lines of a patch must equal `additions` and `deletions`. If GitHub cut a patch short, they differ,
// and the lines after the cut were not read.
export function patchMatchesCounts(f) {
  if (!Number.isInteger(f.additions) || !Number.isInteger(f.deletions)) return false;
  let plus = 0;
  let minus = 0;
  for (const line of f.patch.split("\n")) {
    if (line.startsWith("@@")) continue;
    if (line.startsWith("+")) plus += 1;
    else if (line.startsWith("-")) minus += 1;
  }
  return plus === f.additions && minus === f.deletions;
}
export function classifyFile(f) {
  if (!f || typeof f !== "object" || typeof f.filename !== "string") return "not_read";
  if (isSkippedByName(f)) return isLockFile(f.filename) ? "lock" : "generated";
  if (f.status === "removed") return "nothing";
  if (typeof f.patch === "string" && f.patch.length > 0) return patchMatchesCounts(f) ? "read" : "not_read";
  if (f.status === "renamed" && f.changes === 0 && isSha(f.sha) && isSha(f.previous_sha) && f.previous_sha === f.sha) return "nothing";
  if (f.status === "added" && f.changes === 0 && f.sha === EMPTY_BLOB_SHA) return "nothing";
  return "not_read";
}

// ---- Check 1: the Fixes line ----
const CLOSING_REF_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+(?:[\w.-]+\/[\w.-]+#\d+|#\d+|https?:\/\/github\.com\/\S+\/(?:issues|pull)\/\d+)/gi;

// Reads the description. Returns { ok: true, number } or { ok: false, code }.
// The last non-empty line must be `Fixes #<digits>` (trailing white space is allowed), and it must be the only closing reference.
export function parseFixesLine(body) {
  const text = typeof body === "string" ? body.slice(0, 20000) : "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd());
  let last = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] !== "") {
      last = lines[i];
      break;
    }
  }
  const refs = text.match(CLOSING_REF_RE) ?? [];
  const m = /^Fixes #(\d{1,7})$/i.exec(last);
  if (m) {
    if (refs.length > 1) return { ok: false, code: "multiple" };
    const number = Number(m[1]);
    if (number < 1) return { ok: false, code: "missing" };
    return { ok: true, number };
  }
  if (/^Fixes [\w.-]+\/[\w.-]+#\d+$/i.test(last)) return { ok: false, code: "other_repo" };
  if (refs.length > 1) return { ok: false, code: "multiple" };
  if (refs.length === 1) return { ok: false, code: "not_last" };
  return { ok: false, code: "missing" };
}

// issue: null when the number does not exist here, or { state, isPullRequest } from the issues API.
export function checkFixes(parsed, issue) {
  if (!parsed.ok) return { state: "fail", code: parsed.code, issue: null };
  if (!issue) return { state: "fail", code: "no_issue", issue: parsed.number };
  if (issue.isPullRequest) return { state: "fail", code: "pull_request", issue: parsed.number };
  if (issue.state !== "open") return { state: "fail", code: "closed", issue: parsed.number };
  return { state: "pass", code: "ok", issue: parsed.number };
}

// ---- Check 2: the agent statement (never red) ----
const AGENT = "(?:agents?|ai|llms?|claude|codex|copilot|chatgpt|gpt|cursor|gemini)";
const AGENT_PATTERNS = [
  new RegExp(`\\b(?:no|not|without|never)\\b[^.\\n]{0,60}\\b${AGENT}\\b`, "i"),
  new RegExp(`\\b${AGENT}\\b[^.\\n]{0,60}\\b(?:wrote|written|helped|generated|assisted|used|made|authored|drafted)\\b`, "i"),
  new RegExp(`\\b(?:used|using|uses|utili[sz]ed|employed)\\b[^.\\n]{0,40}\\b${AGENT}\\b`, "i"),
  new RegExp(`\\b(?:written|generated|assisted|authored|created|made|helped|drafted)\\b[^.\\n]{0,40}\\b(?:by|with|using)\\b[^.\\n]{0,30}\\b${AGENT}\\b`, "i"),
];
export function checkAgentStatement(body) {
  const text = typeof body === "string" ? body.slice(0, 20000) : "";
  return { found: AGENT_PATTERNS.some((re) => re.test(text)) };
}

// ---- Check 3: issue and pull request numbers in added lines ----
// The forms that GitHub links in text: `#123`, `GH-123`, `owner/repo#123`, `repo#123`, and the URL of an issue, a pull request or a
// discussion. One definition holds for every form (the generated tests state it again, in code, from this text):
//  - A number ends where the next character is not an ASCII letter and not a digit. `\b` is not used, because it treats `_` as a
//    word character. A number that an ASCII letter follows directly is not a reference (`#12ab`). Every other character after the
//    number, `_` and `*` among them, ends it, and the reference counts. This is `(?![\da-z])` with the `i` flag.
//  - `#<digits>` counts after each character, with one exception: a complete HTML entity, `&#<digits>;`.
//  - `GH-<digits>` counts when the character before `GH` is not an ASCII letter and not a digit (`_GH-12` counts, `HIGH-12` does not).
//  - A name joined to a number by `#` is already counted by the `hash` rule, whatever stands before the name. The `repo` pattern only
//    gives it its own kind. Its name starts at the start of a run of name characters (`\w`, `.`, `-`), so each run is read once.
// Every pattern reads forward or looks one character back, with no nested quantifier: linear in the line.
const NUMBER_PATTERNS = [
  // A name joined to a number by `#`, with or without an owner (`repo#12`, `owner/repo#12`). Tried before `hash` for the kind only.
  ["repo", /(?<![\w.-])[\w.-]*\w#\d+(?![\da-z])/i],
  // Not after `&`; after `&` it is counted unless it is a complete decimal HTML entity, which ends in `;` (`&#64;`).
  // `&#64` without the `;` is shown as text and counts.
  ["hash", /(?<!&)#\d+(?![\da-z])|&#\d+(?![\da-z;])/i],
  ["gh", /(?<![\da-z])GH-\d+(?![\da-z])/i],
  ["url", /\/(?:issues|pull|discussions)\/\d+(?![\da-z])/i],
];
export const NUMBER_KINDS = NUMBER_PATTERNS.map(([kind]) => kind);
// A hex colour is `#` and exactly 3, 4, 6 or 8 hex digits, so `#000` is a colour and `#12` is not. It is skipped only where a
// colour can stand: the value of a style declaration (`--bg: #000;`, `outline: 1px solid #222;`) in a style file, or a quoted
// value of a property or an attribute (`color: "#000"`, `fill="#fff"`). A comment or a sentence keeps the strict check.
// Every pattern here reads forward and has no nested quantifier and no two adjacent quantifiers over the same characters, so
// each runs in time linear in the line. The colour rule also runs under the limits above.
// A hex colour is skipped by its shape: 3, 4, 6 or 8 hex digits, and then a character that cannot continue a word.
const HEX = "#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![\\w-])";
const HEX_G = new RegExp(HEX, "gi");
const STYLE_FILE_RE = /\.(css|scss)$/i;
const QUOTED_COLOUR_FILE_RE = /\.(css|scss|svg|ts|tsx|html)$/i;
// The value of a declaration: every colour in it, not only the first (`linear-gradient(#111, #222)`). A match starts at the
// start of the line or after `{` or `;`, and the value stops at `;`, `{`, `}`, `/` or `*`, so no two matches share text.
const DECLARATION_RE = /(?:^|[{;])\s*[$@]?[\w-]+\s*:([^;{}/*]*)/g;
// A colour on a line that only continues a declaration: colours, numbers, functions and separators, no word (`#222 50%, #333);`).
const CONTINUED_HEX_RE = new RegExp(`${HEX}(?=\\s*(?:\\d+%|[,);]))`, "gi");
// The line is read token by token, one sticky pattern per token kind, each token once: linear.
const CONTINUATION_TOKENS = [/#[0-9a-f]+(?![0-9a-f])/iy, /[a-z-]+\([^()]*\)/iy, /[\d.]+(?![\d.])(?:%|px)?/iy, /[),;]/y, /\s+/y];
export function isContinuationLine(text) {
  let i = 0;
  let tokens = 0;
  while (i < text.length) {
    let advanced = false;
    for (const re of CONTINUATION_TOKENS) {
      re.lastIndex = i;
      const m = re.exec(text);
      if (m) {
        if (re !== CONTINUATION_TOKENS[4]) tokens += 1;
        i += m[0].length;
        advanced = true;
        break;
      }
    }
    if (!advanced) return false;
  }
  return tokens > 0;
}
// Quoted: the value of a colour property or attribute (`color: "#000"`, `fill="#fff"`, `"background-color": "#000"`).
// The key is read forward from the start of a word and tested in code, so there is no pattern that scans back over a key.
// A key names a colour when it ends in a colour word (`borderColor`, `bg`, `box-shadow`); `outlineIssue` does not.
const COLOUR_KEY_RE = /(?:colou?r|fill|stroke|background|bg|border|shadow|outline|accent|caret|tint|gradient)$/i;
const QUOTED_VALUE_RE = new RegExp(`(?<![\\w-])([\\w-]+)(["']?\\s*[:=]\\s*["'])(${HEX})(?=["'])`, "gi");
// A string in a list of strings (`["#111", "#222"]`) and a Tailwind arbitrary value (`bg-[#111]`).
const LISTED_HEX_RE = new RegExp(`(?<=[\\[,]\\s*["'])${HEX}(?=["']\\s*[,\\]])`, "gi");
const ARBITRARY_HEX_RE = new RegExp(`(?<=[\\w:-]-\\[)${HEX}(?=\\])`, "gi");
// The colour rules never change the line. They give the index ranges, on the original line, of the hex colours that they accept
// in a colour context: a list of [start, end) pairs. A candidate reference counts unless it is exempt, and only a `#<digits>`
// candidate whose `#` starts one of these ranges can be exempt (see isExempt). Because no text is removed, no two pieces of text
// can join into a new one (`&#abc#12;`).
// budget: { left } the characters the colour rule may still scan in this call; null means no total limit. Over a limit the list is empty.
export function colourRanges(filename, text, budget = null, maxLine = MAX_SCAN_LINE_CHARS) {
  if (text.length > maxLine) return [];
  if (budget) {
    if (budget.left < text.length) return [];
    budget.left -= text.length;
  }
  const ranges = [];
  const add = (start, length) => ranges.push([start, start + length]);
  if (STYLE_FILE_RE.test(filename)) {
    // A value with a quote or a url( holds text, not only colours: it keeps the strict check (`content: "see #123"`).
    for (const m of text.matchAll(DECLARATION_RE)) {
      const value = m[1];
      if (/["'`]|url\(/i.test(value)) continue;
      const start = m.index + m[0].length - value.length;
      for (const h of value.matchAll(HEX_G)) add(start + h.index, h[0].length);
    }
    if (isContinuationLine(text)) for (const h of text.matchAll(CONTINUED_HEX_RE)) add(h.index, h[0].length);
  }
  if (QUOTED_COLOUR_FILE_RE.test(filename)) {
    for (const m of text.matchAll(QUOTED_VALUE_RE)) {
      if (COLOUR_KEY_RE.test(m[1])) {
        const skip = m[1].length + m[2].length;
        add(m.index + skip, m[0].length - skip);
      }
    }
    for (const h of text.matchAll(LISTED_HEX_RE)) add(h.index, h[0].length);
    for (const h of text.matchAll(ARBITRARY_HEX_RE)) add(h.index, h[0].length);
  }
  return ranges;
}

// Every match of the four patterns on the line as it is: { kind, index, text }, where text.slice is the same as
// line.slice(index, index + text.length). The line is never changed before this scan.
const NUMBER_SCANNERS = NUMBER_PATTERNS.map(([kind, re]) => [kind, new RegExp(re.source, "gi")]);
export function numberCandidates(line) {
  const out = [];
  for (const [kind, re] of NUMBER_SCANNERS) {
    for (const m of line.matchAll(re)) out.push({ kind, index: m.index, text: m[0] });
  }
  return out;
}
// Only a `#<digits>` candidate (the kind `hash`, not the `&#<digits>` alternative) can be exempt, and only when its `#` is the
// start of a colour that the colour rules accept. The name forms (`name#12`), `GH-` and the URL forms have no colour exemption.
const isExempt = (c, starts) => c.kind === "hash" && c.text[0] === "#" && starts.has(c.index);
// The kind of the first candidate that counts, in the order of NUMBER_PATTERNS, or null.
export function firstCountedKind(filename, line, budget = null) {
  const cands = numberCandidates(line);
  if (cands.length === 0) return null;
  const starts = new Set(colourRanges(filename, line, budget).map((r) => r[0]));
  for (const kind of NUMBER_KINDS) {
    if (cands.some((c) => c.kind === kind && !isExempt(c, starts))) return kind;
  }
  return null;
}

// files: [{ filename, status, patch, changes, sha }]. Returns { hits, total, unread, read, lock, generated, nothing }.
// Each file is counted in exactly one of: read, lock, generated, nothing, unread (see classifyFile). Nobody read the lines of
// the `unread` files, so the number check cannot pass while one exists.
export function findNumbers(files) {
  const hits = [];
  let total = 0;
  const count = { read: 0, lock: 0, generated: 0, nothing: 0, not_read: 0 };
  const budget = { left: MAX_SCAN_TOTAL_CHARS };
  for (const f of files) {
    const kind = classifyFile(f);
    count[kind] += 1;
    if (kind !== "read") continue;
    let line = 0;
    for (const raw of f.patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        line = Number(hunk[1]);
        continue;
      }
      if (raw.startsWith("+")) {
        const kind = firstCountedKind(f.filename, raw.slice(1), budget);
        if (kind !== null) {
          total += 1;
          if (hits.length < MAX_HITS_STORED) hits.push({ path: f.filename, line, kind });
        }
        line += 1;
      } else if (raw.startsWith("-") || raw.startsWith("\\")) {
        // a removed line or "\ No newline": the new file's line counter does not move
      } else {
        line += 1;
      }
    }
  }
  return { hits, total, unread: count.not_read, read: count.read, lock: count.lock, generated: count.generated, nothing: count.nothing };
}

// ---- Check 4: protected paths ----
// Files that steer the tools and the agents of the team. .mcp.json, .tool-versions, .gitmodules, mise/config.toml and
// mise-tasks/ are protected at the root only. AGENTS.md, CLAUDE.md, GEMINI.md and the .agents/, .claude/ and .codex/ directories are
// protected in any directory (a nested instruction file steers the agents that work in that directory), and so are the mise
// configuration files, .gitattributes (it can fold a file in the review screen), .npmrc, the lock files and the generated files.
const MISE_FILE_RE = /^\.?mise(\.[\w-]+)*\.toml$/;
const AGENT_FILE_NAMES = ["agents.md", "claude.md", "gemini.md"];
// A generated file is always protected. When the contract changed in the same pull request, checkProtected makes it an open
// item for a person (group "generated_contract"), because nothing here can tell a regenerated file from a hand edit.
export function protectedGroup(path) {
  const p = path.toLowerCase();
  const base = p.slice(p.lastIndexOf("/") + 1);
  if (p.startsWith(".github/")) return "workflow";
  if (/(^|\/)\.(agents|claude|codex)\//.test(p) || AGENT_FILE_NAMES.includes(base) || p === ".mcp.json") return "agent";
  if (p.startsWith(".githooks/") || p.includes("/scripts/") || p.startsWith("scripts/") || p.endsWith(".sh")) return "script";
  if (p.startsWith("mise-tasks/") || p.startsWith(".mise-tasks/")) return "script";
  // Every file that the number check skips by name is protected (a test checks this).
  if (["package.json", "go.mod", ".npmrc"].includes(base) || LOCK_FILE_NAMES.some((n) => n.toLowerCase() === base)) return "deps";
  if (MISE_FILE_RE.test(base) || /(^|\/)\.mise\//.test(p) || /(^|\/)\.config\/mise\//.test(p)) return "tooling";
  if (p === ".tool-versions" || p === "mise/config.toml" || p === ".gitmodules" || base === ".gitattributes") return "tooling";
  if (p === "compose.yaml" || p.startsWith("ops/") || /^dockerfile/.test(base)) return "tooling";
  if (isGeneratedFile(p)) return "generated";
  return null;
}
const GROUP_KEYWORDS = {
  workflow: /\b(workflows?|ci|actions?)\b/i,
  agent: /\b(agents?|claude|codex|gemini|mcp|instructions?)\b/i,
  deps: /\b(dependenc\w*|bump|upgrade|lockfile|lock file)\b/i,
  script: /\bscripts?\b/i,
  tooling: /\b(mise|tooling|docker|compose|tool versions?)\b/i,
  generated: /\b(generate\w*|openapi)\b/i,
  generated_contract: /^/, // always an open item: a person makes sure that the files match the contract
};
// files: [{ filename, previous_filename }]; issueText: title and body of the linked issue (hostile text, only matched).
// A keyword match never turns the item green: it turns a failure into an open item for a person.
export function checkProtected(files, issueText) {
  const names = files.flatMap((f) => [f.filename, f.previous_filename].filter((x) => typeof x === "string"));
  const openapiChanged = names.includes("api/openapi.yaml");
  const text = typeof issueText === "string" ? issueText.slice(0, 20000) : "";
  const hits = [];
  const seen = new Set();
  for (const path of names) {
    if (seen.has(path)) continue;
    seen.add(path);
    let group = protectedGroup(path);
    if (group === "generated" && openapiChanged) group = "generated_contract";
    if (group) hits.push({ path, group, issueMatch: GROUP_KEYWORDS[group].test(text) });
  }
  const state = hits.length === 0 ? "pass" : hits.every((h) => h.issueMatch) ? "open" : "fail";
  return { state, hits: hits.slice(0, MAX_HITS_STORED), total: hits.length };
}

// ---- Check 5: a test file ----
export const isTestPath = (p) => /_test\.go$/.test(p) || /\.test\.tsx?$/.test(p) || /\.spec\.ts$/.test(p) || p.startsWith("web/e2e/");
export const isDocPath = (p) => p.startsWith("docs/") || p.endsWith(".md");
// Only documents changed when each path of each file, old and new name, is a document path (a code file renamed into docs/ is
// not a document). A test file counts when a file that is not removed has a test name now: a test file that is only removed
// or renamed to a name that is not a test name is not "a test file changed".
export function checkTests(files) {
  const current = files.filter((f) => f.status !== "removed").map((f) => f.filename);
  if (files.length > 0 && files.every((f) => pathsOf(f).every(isDocPath))) return { state: "exempt" };
  return { state: current.some(isTestPath) ? "pass" : "fail" };
}

// ---- Check 6: the waiting rule ----
// openPulls: the open pull requests of the author, [{ number, created_at }]. The two oldest are live (drafts count). A tie in
// creation time is broken by the number.
// outside: the author is positively known to be outside the team (see isOutsideAuthor).
// closes: the one case that closes a pull request. It needs all of these: the pull request waits, the author is outside, the pull
// request is in the list that was read, and every creation time could be read. keep: the two live pull requests (empty when it
// does not close). The decision comes from the API data only, never from text that the contributor writes.
export function waitingRule(openPulls, number, outside = false) {
  const list = openPulls.map((p) => ({ number: p.number, at: Date.parse(p.created_at) }));
  const listed = list.some((p) => p.number === number);
  if (!listed) list.push({ number, at: Number.POSITIVE_INFINITY });
  const readable = list.every((p) => p.at === Number.POSITIVE_INFINITY || Number.isFinite(p.at));
  list.sort((a, b) => (a.at === b.at ? a.number - b.number : a.at - b.at));
  const live = list.slice(0, MAX_LIVE_PULL_REQUESTS).map((p) => p.number);
  const waits = !live.includes(number);
  const closes = waits && outside === true && listed && readable;
  return { openCount: list.length, waits, closes, keep: closes ? live : [] };
}

// The author associations that GitHub sets for someone who is not on the team. Any other value, an unknown or a missing one
// included, is "not known to be outside": such a pull request is never closed.
export const OUTSIDE_ASSOCIATIONS = ["NONE", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "CONTRIBUTOR"];
export const isOutsideAuthor = (association) => typeof association === "string" && OUTSIDE_ASSOCIATIONS.includes(association);
// The second guard. GitHub can show a team member with private membership as CONTRIBUTOR, so the association alone is not enough.
// It is used on two fields of the collaborator answer, `permission` and `role_name`: each must be `read` or `none`. Every other
// value, an unknown or a missing one included, is "not known to be outside". The legacy `permission` shows a triage role as `read`;
// `role_name` shows it as `triage`. So an author with the triage role or more on the repository is never closed, and neither is an
// author that GitHub reports as owner, member or collaborator. One gap remains: an organization member whose membership is private
// and whose only access is the base role `read` of the organization can look like an outsider (both fields say `read`).
export const OUTSIDE_PERMISSIONS = ["read", "none"];
export const isOutsidePermission = (permission) => typeof permission === "string" && OUTSIDE_PERMISSIONS.includes(permission);

// ---- Size and hourly limits ----
export function checkSize(files, changedFiles) {
  const counted = files.filter(isCountedChange);
  let lines = 0;
  let chars = 0;
  for (const f of counted) {
    lines += (f.additions ?? 0) + (f.deletions ?? 0);
    if (typeof f.patch === "string") chars += f.patch.length;
  }
  const listedAll = changedFiles <= MAX_LISTED_FILES;
  const count = listedAll ? counted.length : changedFiles;
  const tooLarge = !listedAll || lines > MAX_CHANGED_LINES || count > MAX_CHANGED_FILES || chars > MAX_DIFF_CHARS;
  // unread: the list of files is not complete, so no check of the files can say anything about them.
  return { lines, files: count, chars, tooLarge, unread: !listedAll };
}
export function checkRate(authorRuns, repoRuns) {
  return { authorRuns, repoRuns, over: authorRuns > MAX_RUNS_PER_AUTHOR_PER_HOUR || repoRuns > MAX_RUNS_PER_REPO_PER_HOUR };
}
// Runs of the workflow in the last hour that are not skipped (a pull request of the team skips every job).
export function countRealRuns(listing) {
  // A wrong answer (null on a 404, no list) must not read as "no runs": that would switch off both limits.
  if (!Array.isArray(listing?.workflow_runs)) throw new Error("The list of workflow runs has an unexpected shape: could not check");
  const runs = listing.workflow_runs;
  const total = Number.isInteger(listing?.total_count) ? listing.total_count : runs.length;
  if (total > runs.length) return total; // more than one page: the exact number is not needed, it is over every limit
  return runs.filter((r) => !(r.status === "completed" && r.conclusion === "skipped")).length;
}

// ---- Facts: what the last job trusts. Only fixed-shape values; paths are shown after escaping. ----
const STOPS = ["not_fork", "not_open", "wrong_base"];
const FIX_CODES = ["ok", "missing", "not_last", "multiple", "other_repo", "no_issue", "closed", "pull_request"];
const GROUPS = ["workflow", "agent", "deps", "script", "tooling", "generated", "generated_contract"];
const KINDS = NUMBER_KINDS;
const isInt = (n, max = 1e9) => Number.isInteger(n) && n >= 0 && n <= max;
const isHits = (list, kinds) =>
  Array.isArray(list) && list.length <= MAX_HITS_STORED && list.every((h) => typeof h?.path === "string" && h.path.length <= 1000 && kinds(h));

// Returns the facts, rebuilt field by field, or throws. Nothing else from the input survives.
export function validateFacts(raw) {
  const f = raw;
  if (!f || typeof f !== "object" || Array.isArray(f) || f.version !== 1) throw new Error("facts: wrong shape");
  if (!isInt(f.number, 9999999) || f.number < 1) throw new Error("facts: number");
  if (f.stop !== undefined) {
    if (!STOPS.includes(f.stop)) throw new Error("facts: stop");
    return { version: 1, stop: f.stop, number: f.number };
  }
  if (!isRepo(f.repo) || !isSha(f.headSha) || !isLogin(f.author)) throw new Error("facts: identity");
  for (const k of ["dryRun", "askModelAnyway", "modelAsked"]) if (typeof f[k] !== "boolean") throw new Error(`facts: ${k}`);
  if (f.limited !== undefined) {
    // The run counts were over a limit, so nothing else was read: only the identity and the counts.
    const r = f.rate;
    if (f.limited !== true || f.modelAsked !== false) throw new Error("facts: limited");
    if (!r || !isInt(r.authorRuns) || !isInt(r.repoRuns) || r.over !== true) throw new Error("facts: rate");
    return { version: 1, number: f.number, repo: f.repo, headSha: f.headSha, author: f.author, dryRun: f.dryRun, askModelAnyway: f.askModelAnyway, modelAsked: false, limited: true, rate: { authorRuns: r.authorRuns, repoRuns: r.repoRuns, over: true } };
  }
  const s = f.size, r = f.rate, w = f.waiting, x = f.fixes, a = f.agent, n = f.numbers, p = f.protected, t = f.tests;
  if (!s || !isInt(s.lines) || !isInt(s.files) || !isInt(s.chars) || typeof s.tooLarge !== "boolean" || typeof s.unread !== "boolean") throw new Error("facts: size");
  if (!r || !isInt(r.authorRuns) || !isInt(r.repoRuns) || typeof r.over !== "boolean") throw new Error("facts: rate");
  if (!w || !isInt(w.openCount) || typeof w.waits !== "boolean") throw new Error("facts: waiting");
  // closes and keep: the close decision of the gather job. A closing pull request waits, and names the two live ones.
  const closes = w.closes === undefined ? false : w.closes;
  const keep = w.keep === undefined ? [] : w.keep;
  if (typeof closes !== "boolean" || !Array.isArray(keep) || !keep.every((n) => isInt(n, 9999999) && n >= 1)) throw new Error("facts: waiting");
  if (closes && !(w.waits && keep.length === MAX_LIVE_PULL_REQUESTS && new Set(keep).size === keep.length && !keep.includes(f.number))) throw new Error("facts: waiting");
  if (!closes && keep.length > 0) throw new Error("facts: waiting");
  if (!x || !["pass", "fail"].includes(x.state) || !FIX_CODES.includes(x.code) || !(x.issue === null || isInt(x.issue, 9999999)))
    throw new Error("facts: fixes");
  if (!a || typeof a.found !== "boolean") throw new Error("facts: agent");
  if (!n || !isInt(n.total) || !isInt(n.unread) || !isInt(n.read) || !isInt(n.lock) || !isInt(n.generated) || !isInt(n.nothing) || !isHits(n.hits, (h) => isInt(h.line) && KINDS.includes(h.kind))) throw new Error("facts: numbers");
  if (!p || !["pass", "open", "fail", "unchecked"].includes(p.state) || !isInt(p.total) || !isHits(p.hits, (h) => GROUPS.includes(h.group) && typeof h.issueMatch === "boolean"))
    throw new Error("facts: protected");
  if (!t || !["pass", "fail", "exempt", "unchecked"].includes(t.state)) throw new Error("facts: tests");
  return {
    version: 1,
    number: f.number,
    repo: f.repo,
    headSha: f.headSha,
    author: f.author,
    dryRun: f.dryRun,
    askModelAnyway: f.askModelAnyway,
    modelAsked: f.modelAsked,
    size: { lines: s.lines, files: s.files, chars: s.chars, tooLarge: s.tooLarge, unread: s.unread },
    rate: { authorRuns: r.authorRuns, repoRuns: r.repoRuns, over: r.over },
    waiting: { openCount: w.openCount, waits: w.waits, closes, keep: [...keep] },
    fixes: { state: x.state, code: x.code, issue: x.issue },
    agent: { found: a.found },
    numbers: { total: n.total, unread: n.unread, read: n.read, lock: n.lock, generated: n.generated, nothing: n.nothing, hits: n.hits.map((h) => ({ path: h.path, line: h.line, kind: h.kind })) },
    protected: { state: p.state, total: p.total, hits: p.hits.map((h) => ({ path: h.path, group: h.group, issueMatch: h.issueMatch })) },
    tests: { state: t.state },
  };
}

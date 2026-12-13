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
// Generated files: `*_gen.go` and Go files in a `gen/` folder (the tools of `mise run generate` write these).
export const isGeneratedFile = (p) => /_gen\.go$/.test(p) || /(^|\/)gen\/.*\.go$/.test(p);
// Lock files and generated files do not count for the size and are not read for numbers.
export const isCountedFile = (p) => !isLockFile(p) && !isGeneratedFile(p);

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
const NUMBER_PATTERNS = [
  ["hash", /(^|[^\w&/#-])#\d{1,7}\b/],
  ["gh", /\bGH-\d+\b/i],
  ["url", /\/(?:issues|pull)\/\d+\b/i],
];
// A hex colour is `#` and exactly 3, 4, 6 or 8 hex digits, so `#000` is a colour and `#12` is not. It is skipped only where a
// colour can stand: the value of a style declaration (`--bg: #000;`, `outline: 1px solid #222;`) in a style file, or a quoted
// value of a property or an attribute (`color: "#000"`, `fill="#fff"`). A comment or a sentence keeps the strict check.
const HEX = "#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\\b";
const STYLE_FILE_RE = /\.(css|scss)$/i;
const QUOTED_COLOUR_FILE_RE = /\.(css|scss|svg|ts|tsx|html)$/i;
// The value of a declaration: every colour in it, not only the first (`linear-gradient(#111, #222)`).
const DECLARED_HEX_RE = new RegExp(`(?<=(?:^|[{;])\\s*[$@]?[\\w-]+\\s*:[^;{}/*]*)${HEX}`, "gi");
// A colour on a line that only continues a declaration: colours, numbers, functions and separators, no word (`#222 50%, #333);`).
const CONTINUED_HEX_RE = new RegExp(`${HEX}(?=\\s*(?:\\d+%|[,);]))`, "gi");
const CONTINUATION_LINE_RE = /^\s*(?:(?:#[0-9a-f]+|[a-z-]+\([^()]*\)|[\d.]+(?:%|px)?|[),;])\s*,?\s*)+$/i;
// Quoted: the value of a colour property or attribute (`color: "#000"`, `fill="#fff"`, `"background-color": "#000"`).
const COLOUR_KEY = "[\\w-]*(?:colou?r|fill|stroke|background|bg|border|shadow|outline|accent|caret|tint|gradient)[\\w-]*";
const QUOTED_HEX_RE = new RegExp(`(?<=${COLOUR_KEY}["']?\\s*[:=]\\s*["'])${HEX}(?=["'])`, "gi");
// A string in a list of strings (`["#111", "#222"]`) and a Tailwind arbitrary value (`bg-[#111]`).
const LISTED_HEX_RE = new RegExp(`(?<=[\\[,]\\s*["'])${HEX}(?=["']\\s*[,\\]])`, "gi");
const ARBITRARY_HEX_RE = new RegExp(`(?<=[\\w:-]-\\[)${HEX}(?=\\])`, "gi");
export function withoutColours(filename, text) {
  let out = text;
  if (STYLE_FILE_RE.test(filename)) {
    out = out.replace(DECLARED_HEX_RE, "");
    if (CONTINUATION_LINE_RE.test(text)) out = out.replace(CONTINUED_HEX_RE, "");
  }
  if (QUOTED_COLOUR_FILE_RE.test(filename)) out = out.replace(QUOTED_HEX_RE, "").replace(LISTED_HEX_RE, "").replace(ARBITRARY_HEX_RE, "");
  return out;
}

// files: [{ filename, patch, additions }]. Returns { hits: [{ path, line, kind }], total, unread }.
// unread: the number of files with added lines whose diff the API did not give. Nobody read those lines.
export function findNumbers(files) {
  const hits = [];
  let total = 0;
  let unread = 0;
  for (const f of files) {
    if (!isCountedFile(f.filename)) continue;
    if (typeof f.patch !== "string") {
      if ((f.additions ?? 0) > 0) unread += 1;
      continue;
    }
    let line = 0;
    for (const raw of f.patch.split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        line = Number(hunk[1]);
        continue;
      }
      if (raw.startsWith("+")) {
        const text = withoutColours(f.filename, raw.slice(1));
        for (const [kind, re] of NUMBER_PATTERNS) {
          if (re.test(text)) {
            total += 1;
            if (hits.length < MAX_HITS_STORED) hits.push({ path: f.filename, line, kind });
            break;
          }
        }
        line += 1;
      } else if (raw.startsWith("-") || raw.startsWith("\\")) {
        // a removed line or "\ No newline": the new file's line counter does not move
      } else {
        line += 1;
      }
    }
  }
  return { hits, total, unread };
}

// ---- Check 4: protected paths ----
// Files that steer the tools and the agents of the team. AGENTS.md, CLAUDE.md, GEMINI.md, .mcp.json, .claude/, .codex/,
// .tool-versions, mise/config.toml and mise-tasks/ are protected at the root only; the mise configuration files and .npmrc in any directory.
const MISE_FILE_RE = /^\.?mise(\.[\w-]+)*\.toml$/;
const ROOT_AGENT_FILES = ["agents.md", "claude.md", "gemini.md", ".mcp.json"];
export function protectedGroup(path, openapiChanged) {
  const p = path.toLowerCase();
  const base = p.slice(p.lastIndexOf("/") + 1);
  if (p.startsWith(".github/")) return "workflow";
  if (p.startsWith(".claude/") || p.startsWith(".codex/") || ROOT_AGENT_FILES.includes(p)) return "agent";
  if (p.startsWith(".githooks/") || p.includes("/scripts/") || p.startsWith("scripts/") || p.endsWith(".sh")) return "script";
  if (p.startsWith("mise-tasks/") || p.startsWith(".mise-tasks/")) return "script";
  if (["package.json", "package-lock.json", "go.mod", "go.sum", "mise.lock", "skills-lock.json", ".npmrc"].includes(base)) return "deps";
  if (MISE_FILE_RE.test(base) || /(^|\/)\.mise\//.test(p) || /(^|\/)\.config\/mise\//.test(p)) return "tooling";
  if (p === ".tool-versions" || p === "mise/config.toml") return "tooling";
  if (p === "compose.yaml" || p.startsWith("ops/") || /^dockerfile/.test(base)) return "tooling";
  if (isGeneratedFile(p) && !openapiChanged) return "generated";
  return null;
}
const GROUP_KEYWORDS = {
  workflow: /\b(workflows?|ci|actions?)\b/i,
  agent: /\b(agents?|claude|codex|gemini|mcp|instructions?)\b/i,
  deps: /\b(dependenc\w*|bump|upgrade|lockfile|lock file)\b/i,
  script: /\bscripts?\b/i,
  tooling: /\b(mise|tooling|docker|compose|tool versions?)\b/i,
  generated: /\b(generate\w*|openapi)\b/i,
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
    const group = protectedGroup(path, openapiChanged);
    if (group) hits.push({ path, group, issueMatch: GROUP_KEYWORDS[group].test(text) });
  }
  const state = hits.length === 0 ? "pass" : hits.every((h) => h.issueMatch) ? "open" : "fail";
  return { state, hits: hits.slice(0, MAX_HITS_STORED), total: hits.length };
}

// ---- Check 5: a test file ----
export const isTestPath = (p) => /_test\.go$/.test(p) || /\.test\.tsx?$/.test(p) || /\.spec\.ts$/.test(p) || p.startsWith("web/e2e/");
export const isDocPath = (p) => p.startsWith("docs/") || p.endsWith(".md");
export function checkTests(files) {
  const current = files.filter((f) => f.status !== "removed").map((f) => f.filename);
  if (files.length > 0 && files.every((f) => isDocPath(f.filename))) return { state: "exempt" };
  return { state: current.some(isTestPath) ? "pass" : "fail" };
}

// ---- Check 6: the waiting rule ----
// openPulls: the open pull requests of the author, [{ number, created_at }]. The two oldest are live (drafts count).
export function waitingRule(openPulls, number) {
  const list = openPulls.map((p) => ({ number: p.number, at: Date.parse(p.created_at) }));
  if (!list.some((p) => p.number === number)) list.push({ number, at: Number.POSITIVE_INFINITY });
  list.sort((a, b) => (a.at === b.at ? a.number - b.number : a.at - b.at));
  const live = list.slice(0, MAX_LIVE_PULL_REQUESTS).map((p) => p.number);
  return { openCount: list.length, waits: !live.includes(number) };
}

// ---- Size and hourly limits ----
export function checkSize(files, changedFiles) {
  const counted = files.filter((f) => isCountedFile(f.filename));
  let lines = 0;
  let chars = 0;
  let unreadable = false;
  for (const f of counted) {
    lines += (f.additions ?? 0) + (f.deletions ?? 0);
    if (typeof f.patch === "string") chars += f.patch.length;
    else if ((f.changes ?? 0) > 0) unreadable = true; // GitHub left the diff out: it cannot be read
  }
  const listedAll = changedFiles <= MAX_LISTED_FILES;
  const count = listedAll ? counted.length : changedFiles;
  const tooLarge = !listedAll || unreadable || lines > MAX_CHANGED_LINES || count > MAX_CHANGED_FILES || chars > MAX_DIFF_CHARS;
  // unread: the list of files is not complete, so no check of the files can say anything about them.
  return { lines, files: count, chars, tooLarge, unread: !listedAll };
}
export function checkRate(authorRuns, repoRuns) {
  return { authorRuns, repoRuns, over: authorRuns > MAX_RUNS_PER_AUTHOR_PER_HOUR || repoRuns > MAX_RUNS_PER_REPO_PER_HOUR };
}
// Runs of the workflow in the last hour that are not skipped (a pull request of the team skips every job).
export function countRealRuns(listing) {
  const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
  const total = Number.isInteger(listing?.total_count) ? listing.total_count : runs.length;
  if (total > runs.length) return total; // more than one page: the exact number is not needed, it is over every limit
  return runs.filter((r) => !(r.status === "completed" && r.conclusion === "skipped")).length;
}

// ---- Facts: what the last job trusts. Only fixed-shape values; paths are shown after escaping. ----
const STOPS = ["not_fork", "not_open", "wrong_base"];
const FIX_CODES = ["ok", "missing", "not_last", "multiple", "other_repo", "no_issue", "closed", "pull_request"];
const GROUPS = ["workflow", "agent", "deps", "script", "tooling", "generated"];
const KINDS = ["hash", "gh", "url"];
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
  const s = f.size, r = f.rate, w = f.waiting, x = f.fixes, a = f.agent, n = f.numbers, p = f.protected, t = f.tests;
  if (!s || !isInt(s.lines) || !isInt(s.files) || !isInt(s.chars) || typeof s.tooLarge !== "boolean" || typeof s.unread !== "boolean") throw new Error("facts: size");
  if (!r || !isInt(r.authorRuns) || !isInt(r.repoRuns) || typeof r.over !== "boolean") throw new Error("facts: rate");
  if (!w || !isInt(w.openCount) || typeof w.waits !== "boolean") throw new Error("facts: waiting");
  if (!x || !["pass", "fail"].includes(x.state) || !FIX_CODES.includes(x.code) || !(x.issue === null || isInt(x.issue, 9999999)))
    throw new Error("facts: fixes");
  if (!a || typeof a.found !== "boolean") throw new Error("facts: agent");
  if (!n || !isInt(n.total) || !isInt(n.unread) || !isHits(n.hits, (h) => isInt(h.line) && KINDS.includes(h.kind))) throw new Error("facts: numbers");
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
    waiting: { openCount: w.openCount, waits: w.waits },
    fixes: { state: x.state, code: x.code, issue: x.issue },
    agent: { found: a.found },
    numbers: { total: n.total, unread: n.unread, hits: n.hits.map((h) => ({ path: h.path, line: h.line, kind: h.kind })) },
    protected: { state: p.state, total: p.total, hits: p.hits.map((h) => ({ path: h.path, group: h.group, issueMatch: h.issueMatch })) },
    tests: { state: t.state },
  };
}

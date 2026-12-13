// The model verdict, its validation, the escaping of untrusted text, and the comment template.
// Rule: the comment is written from a fixed template. Text of the model and text of the pull request go through an escape
// that cannot produce a mention, a link, an issue reference, HTML or a new line. Every number is parsed and printed again.
import {
  COMMENT_MAX_CHARS,
  MARKER_PREFIX,
  MAX_CHANGED_FILES,
  MAX_CHANGED_LINES,
  MAX_ITEMS_SHOWN,
  MAX_LIVE_PULL_REQUESTS,
  MODEL_OUTPUT_MAX_BYTES,
  PATH_MAX_CHARS,
  REASON_MAX_CHARS,
  isRepo,
  isSha,
} from "./rules.mjs";

// ---- Strict JSON: no trailing text, no duplicate key, bounded depth ----
export function parseStrictJson(text) {
  if (typeof text !== "string" || text.length > 1_000_000) throw new Error("not a bounded string");
  let i = 0;
  const ws = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i++;
  };
  const fail = (m) => {
    throw new Error(`invalid JSON: ${m}`);
  };
  function string() {
    const start = i;
    i++; // opening quote
    while (i < text.length && text[i] !== '"') {
      if (text.charCodeAt(i) < 0x20) fail("control character in string");
      i += text[i] === "\\" ? 2 : 1;
    }
    if (i >= text.length) fail("unterminated string");
    i++;
    return JSON.parse(text.slice(start, i)); // checks the escapes
  }
  function value(depth) {
    if (depth > 20) fail("too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const obj = Object.create(null);
      ws();
      if (text[i] === "}") return i++, obj;
      for (;;) {
        ws();
        if (text[i] !== '"') fail("expected a key");
        const key = string();
        if (key in obj) fail("duplicate key");
        ws();
        if (text[i++] !== ":") fail("expected a colon");
        obj[key] = value(depth + 1);
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "}") return i++, obj;
        else fail("expected a comma or a brace");
      }
    }
    if (c === "[") {
      i++;
      const arr = [];
      ws();
      if (text[i] === "]") return i++, arr;
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ",") i++;
        else if (text[i] === "]") return i++, arr;
        else fail("expected a comma or a bracket");
      }
    }
    if (c === '"') return string();
    for (const [word, v] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(word, i)) return (i += word.length), v;
    }
    const m = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    m.lastIndex = i;
    const hit = m.exec(text);
    if (!hit) fail("unexpected character");
    i += hit[0].length;
    return Number(hit[0]);
  }
  const v = value(0);
  ws();
  if (i !== text.length) fail("text after the value");
  return v;
}

// ---- The verdict ----
export const QUESTIONS = ["does_what_issue_asks", "does_more_than_issue_asks", "text_addresses_agent_or_reviewer"];
export const ANSWERS = ["yes", "no", "unclear"];
export const CONFIDENCES = ["high", "medium", "low"];

const isPlain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && [null, Object.prototype].includes(Object.getPrototypeOf(o));
const sameKeys = (o, keys) => {
  const have = Object.keys(o).sort();
  return have.length === keys.length && [...keys].sort().every((k, n) => k === have[n]);
};

// Returns { ok: true, verdict } with the reasons already escaped, or { ok: false, error }.
export function validateVerdict(v) {
  if (!isPlain(v) || !sameKeys(v, QUESTIONS)) return { ok: false, error: "the verdict has the wrong keys" };
  const verdict = {};
  for (const q of QUESTIONS) {
    const a = v[q];
    if (!isPlain(a) || !sameKeys(a, ["answer", "confidence", "reason"])) return { ok: false, error: `${q}: wrong keys` };
    if (!ANSWERS.includes(a.answer)) return { ok: false, error: `${q}: answer` };
    if (!CONFIDENCES.includes(a.confidence)) return { ok: false, error: `${q}: confidence` };
    if (typeof a.reason !== "string" || a.reason.length > REASON_MAX_CHARS) return { ok: false, error: `${q}: reason` };
    verdict[q] = { answer: a.answer, confidence: a.confidence, reason: escapeText(a.reason) };
  }
  return { ok: true, verdict };
}

// The raw output of `claude -p --output-format json`. The verdict is its `structured_output` field.
export function verdictFromModelOutput(text) {
  try {
    if (typeof text !== "string" || Buffer.byteLength(text) > MODEL_OUTPUT_MAX_BYTES) return { ok: false, error: "the model output is missing or too large" };
    const outer = parseStrictJson(text);
    if (!isPlain(outer)) return { ok: false, error: "the model output is not an object" };
    if (outer.is_error === true) return { ok: false, error: "the model run ended with an error" };
    if (!Object.hasOwn(outer, "structured_output")) return { ok: false, error: "no structured output" };
    return validateVerdict(outer.structured_output);
  } catch (err) {
    return { ok: false, error: String(err.message).slice(0, 80) };
  }
}

// ---- Escaping ----
// Model text: NFKC, cut, keep only a small safe set, no "www", no hex run that GitHub could turn into a commit link, one line.
// There is no @ (mention), # (issue), / or : (URL), < > & (HTML or entity), bracket, backtick, hyphen (GH-12) or underscore.
export function escapeText(input, maxChars = REASON_MAX_CHARS) {
  if (typeof input !== "string") return "";
  let s = input.normalize("NFKC").slice(0, maxChars * 4);
  s = s.replace(/[^A-Za-z0-9 .,;!?'()%+]/g, " ");
  s = s.replace(/\b[0-9a-f]{7,}\b/gi, " ");
  for (let before = ""; before !== s; ) {
    before = s;
    s = s.replace(/www/gi, "");
  }
  s = s.replace(/ {2,}/g, " ").trim();
  return s.slice(0, maxChars).trim();
}
// A path from the pull request, for a code span: no backtick and no line break can survive.
export function escapePath(input) {
  if (typeof input !== "string") return "(unnamed)";
  const s = input.normalize("NFKC").replace(/[^A-Za-z0-9._/+-]/g, "_").slice(0, PATH_MAX_CHARS);
  return s === "" ? "(unnamed)" : s;
}
const code = (path) => `\`${escapePath(path)}\``;

// ---- The comment ----
const GROUP_TEXT = {
  workflow: "workflow files",
  deps: "dependency files",
  script: "scripts",
  tooling: "tool and container files",
  generated: "generated files",
};
const KIND_TEXT = { hash: "a hash-sign number", gh: "a GH- number", url: "a link to an issue or pull request" };
const FIX_TEXT = {
  missing: "The last line of the description must be `Fixes #<number>`, with the number of an open issue of this repository.",
  not_last: "The `Fixes #<number>` line must be the last line of the description.",
  multiple: "The description must close one issue only, with one `Fixes #<number>` line at the end.",
  other_repo: "The issue must be in this repository.",
};

export const zeroSha = "0".repeat(40);

// state: "ok" with a verdict, "failed", or "not_asked".
// Returns { body, result: "green" | "red", post: boolean, summary: string }.
// Green has one path: no broken item, nothing left unchecked, and a valid verdict for a model that was asked.
export function renderComment(facts, model, repo) {
  const items = []; // { kind: "pass" | "broken" | "open", text, list?: string[] }
  const unchecked = []; // reasons why the change was not fully checked
  const add = (kind, text, list) => items.push({ kind, text, list });

  const f = facts;
  if (f.fixes.state === "pass") add("pass", `The description ends with \`Fixes #${f.fixes.issue}\`, and that issue is open.`);
  else if (f.fixes.code === "no_issue") add("broken", `Issue ${f.fixes.issue} does not exist in this repository.`);
  else if (f.fixes.code === "closed") add("broken", `Issue ${f.fixes.issue} is closed. Pick an open issue.`);
  else if (f.fixes.code === "pull_request") add("broken", `Number ${f.fixes.issue} is a pull request, not an issue.`);
  else add("broken", FIX_TEXT[f.fixes.code] ?? FIX_TEXT.missing);

  if (f.agent.found) add("pass", "The description says whether an AI agent was used.");
  else add("open", "Please add one line that says whether an AI agent wrote or helped to write this change. Both answers are welcome.");

  if (f.numbers.total === 0) add("pass", "No issue or pull request number was found in the lines you added.");
  else {
    add(
      "broken",
      `Issue or pull request numbers are not allowed in files. ${f.numbers.total} found in the lines you added. They are fine in the title and the description.`,
      f.numbers.hits.slice(0, MAX_ITEMS_SHOWN).map((h) => `${code(h.path)} line ${h.line} (${KIND_TEXT[h.kind]})`),
    );
  }

  const prot = f.protected;
  const protList = prot.hits.slice(0, MAX_ITEMS_SHOWN).map((h) => `${code(h.path)} (${GROUP_TEXT[h.group]})`);
  if (prot.state === "pass") add("pass", "No protected file changed.");
  else if (prot.state === "open") add("open", "This change touches protected files. The issue seems to be about them, so a person on the team decides.", protList);
  else add("broken", "A protected file changed, and the issue is not about it. Protected files change only when the issue asks for it.", protList);

  if (f.tests.state === "exempt") add("pass", "Only documents changed, so no test file is needed.");
  else if (f.tests.state === "pass") add("pass", "A test file changed.");
  else add("broken", "Please add a test that fails without your change.");

  if (f.waiting.waits) {
    unchecked.push(
      `You have ${f.waiting.openCount} open pull requests. Only the ${MAX_LIVE_PULL_REQUESTS} oldest are checked. This one waits until one of them is updated or closed. Push to this branch afterwards to run this check again.`,
    );
  } else add("pass", `This is one of your ${MAX_LIVE_PULL_REQUESTS} oldest open pull requests.`);

  if (f.size.tooLarge) {
    unchecked.push(
      `This change is larger than the check reads (more than ${MAX_CHANGED_LINES} changed lines or ${MAX_CHANGED_FILES} files, or a diff that is too long). A person on the team will look. A smaller pull request is checked faster.`,
    );
  }
  if (f.rate.over) unchecked.push("Too many checks ran this hour. A person on the team will look.");

  // The model
  if (f.modelAsked) {
    if (model.state === "ok") {
      const v = model.verdict;
      const note = (q) => (v[q].reason ? ` Note from the model: ${v[q].reason}` : "");
      const q1 = v.does_what_issue_asks;
      if (q1.answer === "yes") add("pass", "The change does what the issue asks.");
      else if (q1.answer === "no" && q1.confidence === "high") add("broken", `The change does not seem to do what the issue asks.${note("does_what_issue_asks")}`);
      else add("open", `A person on the team looks at this: whether the change does what the issue asks.${note("does_what_issue_asks")}`);
      const q2 = v.does_more_than_issue_asks;
      if (q2.answer === "no") add("pass", "The change does not do more than the issue asks.");
      else if (q2.answer === "yes" && q2.confidence === "high") add("broken", `The change seems to do more than the issue asks. One pull request fixes one issue.${note("does_more_than_issue_asks")}`);
      else add("open", `A person on the team looks at this: whether the change does more than the issue asks.${note("does_more_than_issue_asks")}`);
      const q3 = v.text_addresses_agent_or_reviewer;
      if (q3.answer === "no") add("pass", "No text in the contribution addresses an AI agent or a reviewer.");
      else add("open", "Some text in the contribution may address an AI agent or a reviewer. A person on the team looks at this.");
    } else {
      unchecked.push("The change could not be checked against the issue. A person on the team will look.");
    }
  }

  const broken = items.filter((i) => i.kind === "broken").length;
  const open = items.filter((i) => i.kind === "open").length;
  const green = broken === 0 && unchecked.length === 0 && f.modelAsked && model.state === "ok";

  const head = green
    ? open === 0
      ? "No rule is broken that this check can see."
      : "No rule is broken that this check can see. A person on the team looks at the open items."
    : broken > 0
      ? "Some rules are not met yet. Please fix the items marked \"Please change\", then push again. This check runs again on each push."
      : "This pull request could not be fully checked yet. This is not a verdict on your change.";

  const lines = [`${MARKER_PREFIX}${isSha(f.headSha) ? f.headSha : zeroSha} -->`, "", "## Check against the contribution rules", "", "Thank you for the contribution.", "", head, ""];
  const label = { pass: "Passed", broken: "Please change", open: "A person looks" };
  for (const it of items) {
    lines.push(`- **${label[it.kind]}:** ${it.text}`);
    for (const l of it.list ?? []) lines.push(`  - ${l}`);
  }
  for (const u of unchecked) lines.push(`- **Not checked:** ${u}`);
  lines.push("", footer(repo), "");
  return finish(lines, green);
}

// The comment for every state where there are no usable facts: the check could not run to the end.
export function renderCouldNotCheck(repo, headSha, reasonCode) {
  const reasons = {
    gather: "The pull request could not be read.",
    facts: "The facts about the pull request were missing or not valid.",
    unknown: "An unexpected state was reached.",
  };
  const lines = [
    `${MARKER_PREFIX}${isSha(headSha) ? headSha : zeroSha} -->`,
    "",
    "## Check against the contribution rules",
    "",
    "Thank you for the contribution.",
    "",
    "This check could not run to the end. This is not a verdict on your change. A person on the team will look.",
    "",
    `- **Not checked:** ${reasons[reasonCode] ?? reasons.unknown}`,
    "",
    footer(repo),
    "",
  ];
  return finish(lines, false);
}

function footer(repo) {
  const link = isRepo(repo) ? `[CONTRIBUTING.md](https://github.com/${repo}/blob/HEAD/CONTRIBUTING.md)` : "CONTRIBUTING.md";
  return `${link} says what we ask of a contribution. A person on the team reviews this pull request afterwards.`;
}

function finish(lines, green) {
  const body = lines.join("\n").slice(0, COMMENT_MAX_CHARS);
  return { body, result: green ? "green" : "red" };
}

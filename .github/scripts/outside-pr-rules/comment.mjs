// The model verdict, its validation, the escaping of untrusted text, and the comment template.
// Rule: the comment is written from a fixed template. Each value that comes from outside the template (text of the model, a
// path, a number, a count, a line number) is printed through one of three functions that make it inert: escapeText (model text:
// no mention, link, issue reference, HTML, hex run or new line), code (a path in a code span) and lit (a number in a code span).
// So outside a code span the comment holds no digit except the fixed numbers of the template (the limits), and no run of 7 or
// more hex characters, which GitHub would link as a commit. The marker is an HTML comment, which is not shown.
// What this does not cover: the model's reasons may hold digits (up to 6 in a row; escapeText removes longer hex runs), and the
// footer link is built from the repository name of the workflow run, which is not text from the pull request.
import {
  COMMENT_MAX_CHARS,
  MARKER_PREFIX,
  MAX_CHANGED_FILES,
  MAX_CHANGED_LINES,
  MAX_LISTED_FILES,
  MAX_ITEMS_SHOWN,
  MAX_LIVE_PULL_REQUESTS,
  MODEL_OUTPUT_MAX_BYTES,
  PATH_MAX_CHARS,
  REASON_MAX_CHARS,
  LOCK_FILE_NAMES,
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
// Model text: NFKC, a small safe set of characters, no "www", no hex run that GitHub could turn into a commit link, one line.
// There is no @ (mention), # (issue), / or : (URL), < > & (HTML or entity), bracket, backtick, hyphen (GH-12) or underscore.
// What GitHub links in plain text: a URL (needs ":" or a leading "www"), an e-mail address (needs "@"), a mention (needs "@"),
// an issue reference (needs "#" or "-"), a commit hash (7 to 40 hex digits, any case). The first four cannot be built from the
// safe set. The last one can, and each step can build a new one: cutting a word leaves a hex prefix, and removing "www" joins
// the text on both sides of it. So the two removals come last, after the final cut, and repeat until the text stops changing.
const HEX_RUN = /\b[0-9a-f]{7,}\b/gi;
export function escapeText(input, maxChars = REASON_MAX_CHARS) {
  if (typeof input !== "string") return "";
  let s = input.normalize("NFKC").slice(0, maxChars * 4);
  s = s.replace(/[^A-Za-z0-9 .,;!?'()%+]/g, " ");
  for (let before = null; before !== s; ) {
    before = s;
    s = s.replace(/ {2,}/g, " ").trim().slice(0, maxChars);
    s = s.replace(/www/gi, "").replace(HEX_RUN, " ");
    s = s.replace(/ {2,}/g, " ").trim();
  }
  return s;
}
// A path from the pull request, for a code span: no backtick and no line break can survive.
export function escapePath(input) {
  if (typeof input !== "string") return "(unnamed)";
  const s = input.normalize("NFKC").replace(/[^A-Za-z0-9._/+-]/g, "_").slice(0, PATH_MAX_CHARS);
  return s === "" ? "(unnamed)" : s;
}
const code = (path) => `\`${escapePath(path)}\``;
// A number from outside the template (an issue number, a count, a line number), as a code span: GitHub links no text in a code
// span, and a bare number of 7 digits could become a link to a commit.
const lit = (value) => `\`${String(value).replace(/[^0-9A-Za-z.# -]/g, "_").slice(0, 20)}\``;

// ---- The comment ----
const GROUP_TEXT = {
  workflow: "workflow files",
  agent: "files that steer the agents of the team",
  deps: "dependency files",
  script: "scripts",
  tooling: "tool and container files",
  generated: "generated files",
  generated_contract: "generated files that changed with the contract",
};
const KIND_TEXT = {
  hash: "a hash-sign number",
  repo: "a number after a repository name",
  gh: "a GH- number",
  url: "a link to an issue, a pull request or a discussion",
};
const FIX_TEXT = {
  missing: "The last line of the description must be `Fixes #<number>`, with the number of an open issue of this repository.",
  not_last: "The `Fixes #<number>` line must be the last line of the description.",
  multiple: "The description must close one issue only, with one `Fixes #<number>` line at the end.",
  other_repo: "The issue must be in this repository.",
};

const HOURLY_TEXT = "Too many checks ran this hour. Please wait one hour before your next push or edit. A person on the team will look.";
export const zeroSha = "0".repeat(40);

// state: "ok" with a verdict, "failed", or "not_asked".
// Returns { body, result: "green" | "red", broken, unchecked, uncheckedError } (the counts of items). uncheckedError is the
// number of unchecked parts that are NOT by design: a file that the check cannot read, or a model step that gave no valid answer.
// The by-design parts are the hourly limit, a pull request that waits, and a pull request over a size limit.
// Green has one path: no script check failed, nothing is left unchecked, and the model answer is valid and not confidently
// against the change. A doubtful model answer is an open item for a person. Green never says that every rule is met.
// A line labelled "Passed" says what the script did, in its own terms: the action and the scope, and nothing more. It never
// says that the pull request meets a rule. (A test keeps the list of the allowed texts.)
export function renderComment(facts, model, repo) {
  const f = facts;
  // The hourly limit was hit: nothing else was read, so this comment says only that.
  if (f.limited) {
    const lines = [
      marker(f.headSha),
      "",
      "## Check against the contribution rules",
      "",
      "Thank you for the contribution.",
      "",
      "This pull request could not be fully checked yet. This is not a verdict on your change.",
      "",
      `- **Not checked:** ${HOURLY_TEXT}`,
      "",
      footer(repo),
      "",
    ];
    return finish(lines, false, 0, 1);
  }

  // The one case that closes the pull request: its own fixed comment, built from the repository name and two numbers only.
  if (f.waiting.closes) return renderOverLimit(f, repo);

  // A pull request that waits gets a short comment: the waiting item, and the link to CONTRIBUTING.md. No preview of the rest.
  if (f.waiting.waits) {
    const lines = [
      marker(f.headSha),
      "",
      "## Check against the contribution rules",
      "",
      "Thank you for the contribution.",
      "",
      "This pull request waits. It is not checked yet, and this is not a verdict on your change.",
      "",
      `- **Not checked:** You have ${lit(f.waiting.openCount)} open pull requests. Only the ${MAX_LIVE_PULL_REQUESTS} oldest are checked. This one waits until one of them is updated or closed. Edit the description or push to this branch afterwards to run this check again.`,
      "",
      footer(repo),
      "",
    ];
    return finish(lines, false, 0, 1);
  }

  const items = []; // { kind: "pass" | "broken" | "open" | "model", text, list?: string[] }
  const unchecked = []; // reasons why the change was not fully checked
  let uncheckedError = 0; // how many of them are not by design (see above)
  const add = (kind, text, list) => items.push({ kind, text, list });

  const issue = lit(`#${f.fixes.issue}`);
  if (f.fixes.state === "pass") add("pass", `The script read the last line of the description as ${lit(`Fixes #${f.fixes.issue}`)} and found that issue open in this repository.`);
  else if (f.fixes.code === "no_issue") add("broken", `Issue ${issue} does not exist in this repository.`);
  else if (f.fixes.code === "closed") add("broken", `Issue ${issue} is closed. Pick an open issue.`);
  else if (f.fixes.code === "pull_request") add("broken", `${issue} is a pull request, not an issue.`);
  else add("broken", FIX_TEXT[f.fixes.code] ?? FIX_TEXT.missing);

  if (f.agent.found) add("pass", "The script found words about an AI agent in the description. It did not check what they say.");
  else add("open", "The description does not say whether an AI agent wrote or helped to write this change. Please add one line. Both answers are welcome.");

  if (f.size.unread) {
    // The files were not read: no file check says pass or fail about them.
    unchecked.push(
      `This pull request is too large for the automated check (more than ${MAX_LISTED_FILES} files). Its files were not read, so the tests, protected files and numbers in files were not checked. A person on the team will look. A smaller pull request is checked faster.`,
    );
  } else {
    if (f.numbers.total > 0) {
      add(
        "broken",
        `Issue or pull request numbers are not allowed in files. ${lit(f.numbers.total)} found in the lines you added. They are fine in the title and the description.`,
        f.numbers.hits.slice(0, MAX_ITEMS_SHOWN).map((h) => `${code(h.path)} line ${lit(h.line)} (${KIND_TEXT[h.kind]})`),
      );
    } else if (f.numbers.unread === 0) {
      // "Passed" is only for lines that were read. The text says how many files were read and which kinds were skipped.
      const n = f.numbers;
      const parts = [
        `The script looked for a hash-sign number, a GH- number, a name and a number joined by a hash sign (with or without an owner before the name), and a link to an issue, a pull request or a discussion, in the added lines of the ${lit(n.read)} ${n.read === 1 ? "file" : "files"} that it read, and found none.`,
        "It did not count a complete HTML entity (an ampersand, a hash sign, digits and a semicolon), a number that a letter follows directly (a hash sign, digits, and then a letter), or a hex colour (such as a color in a style value, a list of colors, or a value after a color name).",
      ];
      const skipped = [];
      if (n.lock > 0) skipped.push(`${lit(n.lock)} lock ${n.lock === 1 ? "file" : "files"} (${LOCK_FILE_NAMES.join(", ")})`);
      if (n.generated > 0) skipped.push(`${lit(n.generated)} generated ${n.generated === 1 ? "file" : "files"} (files that end in _gen.go, and files in a gen folder)`);
      if (skipped.length > 0) parts.push(`It skipped by name: ${skipped.join(" and ")}.`);
      if (n.nothing > 0) parts.push(`It had nothing to read in ${lit(n.nothing)} ${n.nothing === 1 ? "file" : "files"} (removed, renamed with the same content, or empty).`);
      add("pass", parts.join(" "));
    }
    if (f.numbers.unread > 0) {
      unchecked.push(
        `This pull request has ${lit(f.numbers.unread)} ${f.numbers.unread === 1 ? "file" : "files"} that the automated check cannot read, for example an image. The numbers in ${f.numbers.unread === 1 ? "its" : "their"} lines were not checked. A person on the team looks at ${f.numbers.unread === 1 ? "it" : "them"}.`,
      );
      uncheckedError += 1;
    }

    const prot = f.protected;
    if (prot.state === "pass") add("pass", "The script found no changed path (new or old name) on the list of protected paths.");
    else {
      // Generated files that changed with the contract are always for a person: the script cannot tell a regenerated file from a hand edit.
      const contract = prot.hits.filter((h) => h.group === "generated_contract");
      const others = prot.hits.filter((h) => h.group !== "generated_contract");
      const list = (hits) => hits.slice(0, MAX_ITEMS_SHOWN).map((h) => `${code(h.path)} (${GROUP_TEXT[h.group]})`);
      if (others.length > 0) {
        if (others.every((h) => h.issueMatch)) add("open", "This pull request changes protected files. The linked issue seems to be about them, and a person on the team decides whether the issue asks for it.", list(others));
        else add("broken", "A protected file changed, and the issue is not about it. Protected files change only when the issue asks for it.", list(others));
      }
      if (contract.length > 0) add("open", "Generated files changed together with the contract (api/openapi.yaml). A person on the team makes sure that they match what the generator writes.", list(contract));
    }

    if (f.tests.state === "exempt") add("pass", "The script found that every changed path is under docs/ or ends in .md.");
    else if (f.tests.state === "pass") add("pass", "The script found a changed path with the name of a test file.");
    else add("broken", "Add a test that fails without your change.");
  }
  add("pass", `The script counted this pull request among the ${MAX_LIVE_PULL_REQUESTS} oldest open pull requests of its author.`);

  if (f.size.tooLarge && !f.size.unread) {
    unchecked.push(
      `This pull request is too large for the automated check (more than ${MAX_CHANGED_LINES} changed lines or ${MAX_CHANGED_FILES} files, or a diff that is too long). A person on the team will look. A smaller pull request is checked faster.`,
    );
  }
  if (f.rate.over) unchecked.push(HOURLY_TEXT);

  // The model. Its answer is an automated reading, never a verdict, and never printed as "Passed": under an attack the writer
  // of the text could steer it. It can add a "Please change" (a confident "against"), an open item, or a neutral line.
  if (f.modelAsked) {
    if (model.state === "ok") {
      const v = model.verdict;
      const note = (q) => (v[q].reason ? ` Note from the model: ${v[q].reason}` : "");
      const q1 = v.does_what_issue_asks;
      if (q1.answer === "yes") add("model", `It flagged nothing about whether the change does what the issue asks. A person on the team still reads the change.`);
      else if (q1.answer === "no" && q1.confidence === "high") add("broken", `The automated reading says the change does not seem to do what the issue asks.${note("does_what_issue_asks")}`);
      else add("open", `Whether the change does what the issue asks is not clear to the automated reading.${note("does_what_issue_asks")}`);
      const q2 = v.does_more_than_issue_asks;
      if (q2.answer === "no") add("model", `It flagged nothing about whether the change does more than the issue asks. A person on the team still reads the change.`);
      else if (q2.answer === "yes" && q2.confidence === "high") add("broken", `The automated reading says the change seems to do more than the issue asks. One pull request fixes one issue.${note("does_more_than_issue_asks")}`);
      else add("open", `Whether the change does more than the issue asks is not clear to the automated reading.${note("does_more_than_issue_asks")}`);
      // The third question: the comment never says that no text addresses an agent. A "no" is only "flagged nothing".
      const q3 = v.text_addresses_agent_or_reviewer;
      if (q3.answer === "no") add("model", "It flagged nothing in the text. A person on the team still reads the text.");
      else add("open", "It flagged some text that may address an AI agent or a reviewer.");
    } else {
      unchecked.push("The change could not be checked against the issue. A person on the team will look.");
      uncheckedError += 1;
    }
  }

  const broken = items.filter((i) => i.kind === "broken").length;
  const open = items.filter((i) => i.kind === "open").length;
  const green = broken === 0 && unchecked.length === 0 && f.modelAsked && model.state === "ok";

  const head = green
    ? open === 0
      ? "The automated checks found nothing to change. This is not a review: a person on the team still reads this pull request."
      : "The automated checks found nothing to change, and some items are still open. A person on the team looks at the open items. This is not a review, and not a statement that every rule is met."
    : broken > 0
      ? "Some rules are not met yet. Please fix the items marked \"Please change\", then edit the description or push again. This check runs again when you do."
      : "This pull request could not be fully checked yet. This is not a verdict on your change.";

  const lines = [marker(f.headSha), "", "## Check against the contribution rules", "", "Thank you for the contribution.", "", head, ""];
  const label = { pass: "Passed", broken: "Please change", open: "A person looks", model: "Automated reading, not a verdict" };
  for (const it of items) {
    lines.push(`- **${label[it.kind]}:** ${it.text}`);
    for (const l of it.list ?? []) lines.push(`  - ${l}`);
  }
  for (const u of unchecked) lines.push(`- **Not checked:** ${u}`);
  lines.push("", footer(repo), "");
  return finish(lines, green, broken, unchecked.length, uncheckedError);
}

// The comment of a pull request that is closed because its author has more than the allowed number of open pull requests.
// Fixed words, no blame. The only values in it are the repository name of the run and the numbers of the two live pull requests
// (validated integers, shown in code spans and used in link addresses). No title, branch name or login of a pull request is used.
export function renderOverLimit(f, repo) {
  const pull = (n) => `- [${lit(`#${n}`)}](${isRepo(repo) ? `https://github.com/${repo}/pull/${Number(n)}` : ""})`;
  const lines = [
    marker(f.headSha),
    "",
    "## Check against the contribution rules",
    "",
    "Thank you for the contribution.",
    "",
    "This pull request was closed automatically. The only reason is the limit on open pull requests. This is not a verdict on your change.",
    "",
    `A contributor can have ${MAX_LIVE_PULL_REQUESTS} open pull requests at a time (${contributingLink(repo)} says more). These ${MAX_LIVE_PULL_REQUESTS} are open now, and they are the ones to finish first:`,
    "",
    ...f.waiting.keep.map(pull),
    "",
    `When fewer than ${MAX_LIVE_PULL_REQUESTS} of your other pull requests are open, reopen this pull request. The check then runs again. GitHub does not always let an author reopen a pull request that someone else closed. If there is no "Reopen" button, open a new pull request from the same branch.`,
    "",
  ];
  const body = lines.join("\n").slice(0, COMMENT_MAX_CHARS);
  return { body, result: "red", broken: 0, unchecked: 0, uncheckedError: 0, closes: true };
}

const marker = (sha) => `${MARKER_PREFIX}${isSha(sha) ? sha : zeroSha} -->`;

// The comment for every state where there are no usable facts: the check could not run to the end.
export const COULD_NOT_REASONS = {
  gather: "The pull request could not be read.",
  facts: "The facts about the pull request were missing or not valid.",
  unknown: "An unexpected state was reached.",
};
export function renderCouldNotCheck(repo, headSha, reasonCode) {
  const reasons = COULD_NOT_REASONS;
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

const contributingLink = (repo) => (isRepo(repo) ? `[CONTRIBUTING.md](https://github.com/${repo}/blob/HEAD/CONTRIBUTING.md)` : "CONTRIBUTING.md");

function footer(repo) {
  const link = contributingLink(repo);
  return `${link} says what we ask of a contribution. A person on the team reviews this pull request afterwards.`;
}

// broken: the number of "Please change" items. unchecked: the number of parts that were not checked. uncheckedError: how many of
// those are not by design. Render.mjs reads the three.
function finish(lines, green, broken = 0, unchecked = 0, uncheckedError = 0) {
  const body = lines.join("\n").slice(0, COMMENT_MAX_CHARS);
  return { body, result: green ? "green" : "red", broken, unchecked, uncheckedError };
}

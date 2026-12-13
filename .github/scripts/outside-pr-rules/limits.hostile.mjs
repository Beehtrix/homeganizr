// Runs every exported check of rules.mjs, comment.mjs and analyze.mjs on hostile long input, and exits 1 on the first call that
// takes too long. limits.test.mjs runs it as a child process with a timeout, because a pattern that runs for hours cannot be
// interrupted inside the process that runs it.
import { buildPrompt } from "./analyze.mjs";
import { escapeText, parseStrictJson, verdictFromModelOutput } from "./comment.mjs";
import {
  MAX_SCAN_LINE_CHARS,
  checkAgentStatement,
  checkProtected,
  checkSize,
  checkTests,
  classifyFile,
  findNumbers,
  isContinuationLine,
  parseFixesLine,
  protectedGroup,
  colourRanges,
  numberCandidates,
} from "./rules.mjs";

const MAX_MS = 250;
const SIZES = [40, 400, 40000];
// Characters and pieces that the patterns treat as tokens: digits, hex, spaces, commas, brackets, and the starts of the
// declarations and the quoted colours.
const PIECES = ["1", "a", "f", " ", ",", "(", ")", "[", "]", "#", "1.", "1px(", "#fff ", "#fff,", ";", "{", ":", ":#", "color:", 'color:"', "\"#fff\", ", "a:b;", "fix ", "Fixes #1 ", "no ", "written by ", "-", "_", ".", "mise.", "/", "a-", "a.", "ab#"];
const TAILS = ["x", "!", "\n"];
const repeat = (piece, n) => piece.repeat(Math.ceil(n / piece.length)).slice(0, n);
function* hostile() {
  for (const n of SIZES) for (const piece of PIECES) for (const tail of TAILS) yield { label: `${JSON.stringify(piece)} x ${n} + ${JSON.stringify(tail)}`, text: repeat(piece, n) + tail };
}
import { withCounts } from "./testlib.mjs";
const patchOf = (line) => `@@ -1,1 +1,2 @@\n ctx\n+${line}`;

function timed(label, run) {
  const start = process.hrtime.bigint();
  run();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (ms >= MAX_MS) throw new Error(`${label} took ${ms.toFixed(0)} ms`);
}

function main() {
  const FILES = ["web/a.css", "web/a.scss", "web/a.ts", "web/a.tsx", "web/a.svg", "web/a.html", "docs/a.md"];
  const NONCE = "0123456789abcdef0123456789abcdef";
  for (const { label, text } of hostile()) {
    for (const filename of FILES) timed(`findNumbers ${filename} ${label}`, () => findNumbers([withCounts({ filename, status: "added", changes: 1, patch: patchOf(text) })]));
    timed(`findNumbers many lines ${label}`, () => findNumbers([withCounts({ filename: "web/a.css", status: "added", changes: 1, patch: `@@ -1 +1 @@\n${text.match(/.{1,40}/gs)?.map((l) => `+${l.replace(/\n/g, " ")}`).join("\n")}` })]));
    timed(`isContinuationLine ${label}`, () => isContinuationLine(text));
    // the patterns without the line limit: they are linear on their own, the limit is a second guard
    for (const filename of ["a.css", "a.ts"]) timed(`colourRanges without a limit ${filename} ${label}`, () => colourRanges(filename, text, null, Infinity));
    timed(`numberCandidates ${label}`, () => numberCandidates(text));
    timed(`parseFixesLine ${label}`, () => parseFixesLine(text));
    timed(`parseFixesLine last line ${label}`, () => parseFixesLine(`Intro\n\n${text.replace(/\n/g, " ")}`));
    timed(`checkAgentStatement ${label}`, () => checkAgentStatement(text));
    timed(`checkProtected ${label}`, () => checkProtected([{ filename: text.replace(/\n/g, "_").slice(0, 1000) }], text));
    timed(`protectedGroup ${label}`, () => protectedGroup(text.replace(/\n/g, "_")));
    timed(`classifyFile ${label}`, () => classifyFile(withCounts({ filename: text, status: "added", patch: text })));
    timed(`checkSize ${label}`, () => checkSize([{ filename: text, status: "added", patch: text, changes: 1 }], 1));
    timed(`checkTests ${label}`, () => checkTests([{ filename: text.replace(/\n/g, "_"), status: "added" }]));
    timed(`escapeText ${label}`, () => escapeText(text));
    timed(`parseStrictJson ${label}`, () => {
      try {
        parseStrictJson(text);
      } catch {
        // a hostile text is refused: that is the right answer
      }
    });
    timed(`verdictFromModelOutput ${label}`, () => verdictFromModelOutput(text));
    timed(`buildPrompt ${label}`, () =>
      buildPrompt({ pr: { title: text, body: text }, commits: [{ commit: { message: text } }], issue: { title: text, body: text }, files: [{ filename: "a.css", patch: text }] }, NONCE),
    );
  }
}

try {
  main();
  console.log("ok");
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}

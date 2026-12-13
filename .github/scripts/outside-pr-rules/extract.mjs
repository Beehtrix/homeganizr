// Job 2 of outside-pr-rules, the step after the model call. It has no Claude token in its environment.
// The raw output of `claude -p --output-format json` holds more than the answer (it can hold account data), and an artifact of a
// public repository can be downloaded by anyone who is signed in to GitHub. So only the `structured_output` part leaves this job.
// The raw file is hostile JSON here: it is parsed by the strict parser, never evaluated, and nothing of it is printed except
// numbers read by key (cost and usage), so that a person can see that the model step works.
// A missing part is a failure. The last job validates the part again, with the same parser and the verdict schema.
// Environment: RAW_FILE (the raw output), OUT_FILE (where the part is written).
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseStrictJson } from "./comment.mjs";
import { MODEL_OUTPUT_MAX_BYTES } from "./rules.mjs";

const isPlain = (o) => o !== null && typeof o === "object" && !Array.isArray(o) && [null, Object.prototype].includes(Object.getPrototypeOf(o));
const TOP_NUMBERS = ["total_cost_usd", "duration_ms", "duration_api_ms", "num_turns"];
const USAGE_NUMBERS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

// Returns { ok: true, text, stats } or { ok: false, error }. The error is a fixed phrase, never a piece of the input.
export function extractStructuredOutput(raw) {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > MODEL_OUTPUT_MAX_BYTES) return { ok: false, error: "the model output is missing or too large" };
  let outer;
  try {
    outer = parseStrictJson(raw);
  } catch {
    return { ok: false, error: "the model output is not strict JSON" };
  }
  if (!isPlain(outer)) return { ok: false, error: "the model output is not an object" };
  if (outer.is_error === true) return { ok: false, error: "the model run ended with an error" };
  if (!Object.hasOwn(outer, "structured_output")) return { ok: false, error: "the model output has no structured_output" };
  const part = outer.structured_output;
  if (!isPlain(part)) return { ok: false, error: "structured_output is not an object" };
  const stats = [];
  const number = (label, v) => {
    if (typeof v === "number" && Number.isFinite(v)) stats.push(`${label}: ${v}`);
  };
  for (const k of TOP_NUMBERS) number(k, outer[k]);
  if (isPlain(outer.usage)) for (const k of USAGE_NUMBERS) number(`usage.${k}`, outer.usage[k]);
  return { ok: true, text: JSON.stringify({ structured_output: part }), stats };
}

function main() {
  const { RAW_FILE: rawFile, OUT_FILE: outFile } = process.env;
  if (!rawFile || !outFile) throw new Error("RAW_FILE or OUT_FILE is not set");
  // The size is checked before the file is read.
  let raw = null;
  try {
    if (fs.statSync(rawFile).size <= MODEL_OUTPUT_MAX_BYTES) raw = fs.readFileSync(rawFile, "utf8");
  } catch {
    raw = null;
  }
  const out = extractStructuredOutput(raw);
  if (!out.ok) {
    console.error(`could not use the model output: ${out.error}`);
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, out.text);
  console.log("structured_output: present");
  for (const line of out.stats) console.log(line);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

// Writes the end-to-end summary in Markdown, from the JSON report that `playwright merge-reports --reporter=json` made.
// Usage: node e2e-summary.mjs <results.json>   (standard output goes to the job summary)
// A spec that failed and then passed on its retry makes the run green; it is named here so that it is not forgotten.
import fs from "node:fs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.log("### End-to-end specs\n\nNo merged report was written: the specs did not run to the end.");
  process.exit(0);
}

const flaky = [];
let specs = 0;
// The top level suites are the spec files (their title is the file name, already in spec.file); the nested ones are describe blocks.
const walk = (suite, titles, isFile) => {
  const here = !isFile && suite.title ? [...titles, suite.title] : titles;
  for (const spec of suite.specs ?? []) {
    specs += 1;
    for (const test of spec.tests ?? []) {
      if (test.status === "flaky") flaky.push(`${spec.file}: ${[...here, spec.title].join(" > ")}${test.projectName ? ` (${test.projectName})` : ""}`);
    }
  }
  for (const child of suite.suites ?? []) walk(child, here, false);
};
for (const suite of JSON.parse(fs.readFileSync(file, "utf8")).suites ?? []) walk(suite, [], true);

console.log("### End-to-end specs\n");
console.log(`${specs} specs in the merged report.\n`);
if (flaky.length === 0) {
  console.log("No spec needed a retry.");
} else {
  console.log(`${flaky.length} spec(s) failed and passed on retry (flaky); their traces are in the e2e-shard artifacts and in the merged report:\n`);
  for (const line of flaky) console.log(`- \`${line}\``);
}

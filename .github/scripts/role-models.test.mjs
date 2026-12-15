// The model of each Claude agent file must be the Claude model of its role's normal case in the table "Models" of docs/workflow.md.
// That table is the one place where models are chosen. The ci workflow runs this file in the job that also runs for a change to documents
// and agent files only, so a change to the table or to one agent file cannot skip it.
// Run: mise run test:scripts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// The rows of the table under the heading "### Models" that name a role in backticks. The two coordinating rows ("Long-lived
// orchestrator", "Thread for one ticket") have no agent file and are left out. Returns Map(role -> Claude model of the normal case).
export function tableModels(workflowText) {
  const lines = workflowText.split("\n");
  const start = lines.findIndex((l) => /^###\s+Models\s*$/.test(l));
  if (start < 0) throw new Error('docs/workflow.md has no heading "### Models"');
  const section = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l)) break;
    section.push(l);
  }
  const rows = section.filter((l) => l.trim().startsWith("|")).map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
  const header = rows.findIndex((cells) => cells[0] === "Role");
  if (header < 0) throw new Error('the table "Models" has no header row that starts with "Role"');
  const claude = rows[header].findIndex((c) => /^Claude\b/.test(c));
  if (claude < 0) throw new Error('the table "Models" has no column that starts with "Claude"');
  const models = new Map();
  for (const cells of rows.slice(header + 1)) {
    const m = /^`([a-z][a-z-]*)`$/.exec(cells[0] ?? "");
    if (!m) continue;
    if (models.has(m[1])) throw new Error(`the table "Models" has two rows for ${m[1]}`);
    models.set(m[1], (cells[claude] ?? "").split("/")[0].trim().toLowerCase());
  }
  return models;
}

// agents: Map(file name without ".md" -> text of the file). Returns the list of problems; an empty list means that the two agree.
export function checkRoleModels(workflowText, agents) {
  const table = tableModels(workflowText);
  const problems = [];
  for (const [role, text] of agents) {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    const field = (key) => new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(front?.[1] ?? "")?.[1];
    if (field("name") !== role) problems.push(`.claude/agents/${role}.md: the name field is "${field("name")}", not "${role}"`);
    if (!table.has(role)) {
      problems.push(`.claude/agents/${role}.md has no row in the table "Models"`);
      continue;
    }
    const model = field("model");
    if (model !== table.get(role)) problems.push(`.claude/agents/${role}.md: model is "${model}", the table "Models" gives "${table.get(role)}" for the normal case`);
  }
  for (const role of table.keys()) {
    if (!agents.has(role)) problems.push(`the table "Models" has a row for ${role}, and there is no .claude/agents/${role}.md`);
  }
  return problems;
}

const agentFiles = (dir) => new Map(fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => [f.slice(0, -3), fs.readFileSync(path.join(dir, f), "utf8")]));
const agent = (name, model) => `---\nname: ${name}\ndescription: x\nmodel: ${model}\nskills:\n  - ${name}\n---\n\nbody\n`;
const TABLE = `## Agents

### Models

| Role | Case | Claude: normal / high-risk | Codex effort |
|---|---|---|---|
| Long-lived orchestrator | all | Fable | high |
| Thread for one ticket | ordinary / cross-area | Sonnet / Fable | medium / high |
| \`backend-dev\` | ordinary / identity rules | Sonnet / Opus | medium / high |
| \`security-reviewer\` | every required review | Opus | high |
| \`docs-checker\` | links / claims | Haiku / Sonnet | low / medium |

### Next heading

| \`other\` | x | Opus | x |
`;

test("role models: the real agent files agree with the table in docs/workflow.md", () => {
  const workflow = fs.readFileSync(path.join(REPO, "docs", "workflow.md"), "utf8");
  const agents = agentFiles(path.join(REPO, ".claude", "agents"));
  assert.ok(agents.size >= 12, "the agent files were not found");
  assert.deepEqual(checkRoleModels(workflow, agents), []);
});

test("role models: agreement passes, and only the normal case counts", () => {
  const agents = new Map([["backend-dev", agent("backend-dev", "sonnet")], ["security-reviewer", agent("security-reviewer", "opus")], ["docs-checker", agent("docs-checker", "haiku")]]);
  assert.deepEqual(checkRoleModels(TABLE, agents), []);
});

test("role models: a wrong model fails", () => {
  const agents = new Map([["backend-dev", agent("backend-dev", "opus")], ["security-reviewer", agent("security-reviewer", "opus")], ["docs-checker", agent("docs-checker", "haiku")]]);
  const problems = checkRoleModels(TABLE, agents);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /backend-dev\.md: model is "opus", the table "Models" gives "sonnet"/);
});

test("role models: a role file with no row, and a row with no role file, fail", () => {
  const agents = new Map([["backend-dev", agent("backend-dev", "sonnet")], ["security-reviewer", agent("security-reviewer", "opus")], ["docs-checker", agent("docs-checker", "haiku")], ["qa", agent("qa", "sonnet")]]);
  assert.deepEqual(checkRoleModels(TABLE, agents), ['.claude/agents/qa.md has no row in the table "Models"']);
  agents.delete("qa");
  agents.delete("docs-checker");
  assert.deepEqual(checkRoleModels(TABLE, agents), ['the table "Models" has a row for docs-checker, and there is no .claude/agents/docs-checker.md']);
});

test("role models: a missing model field, or a name that is not the file name, fails", () => {
  const noModel = agent("backend-dev", "sonnet").replace("model: sonnet\n", "");
  const base = [["security-reviewer", agent("security-reviewer", "opus")], ["docs-checker", agent("docs-checker", "haiku")]];
  assert.match(checkRoleModels(TABLE, new Map([...base, ["backend-dev", noModel]]))[0], /model is "undefined"/);
  assert.match(checkRoleModels(TABLE, new Map([...base, ["backend-dev", agent("backend-dev", "sonnet").replace("name: backend-dev", "name: backend")]]))[0], /name field is "backend"/);
});

test("role models: only the table under the heading Models is read, and a broken table is an error", () => {
  assert.deepEqual([...tableModels(TABLE).keys()], ["backend-dev", "security-reviewer", "docs-checker"]);
  assert.throws(() => tableModels("## Agents\n"), /no heading/);
  assert.throws(() => tableModels("### Models\n\n| Role | Case |\n|---|---|\n"), /no column that starts with "Claude"/);
  assert.throws(() => tableModels("### Models\n\nno table\n"), /no header row/);
});

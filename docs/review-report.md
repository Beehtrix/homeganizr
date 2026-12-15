# Review report template

Status: This format is in use for pull request reviews.

Each reviewer and QA writes the individual report to the file specified in the brief. Return only the file path and verdict. The `review-summarizer` reads those reports, writes the consolidated report for the round and submits it as one GitHub review; see [[#Posting the review]].

Rules:

- Keep every heading, in this order. Write "None." under a heading that has nothing; never drop it.
- One finding per row. A finding without a location and a concrete scenario is not a finding; leave it out or put it under "Questions".
- Report only what you verified by reading or running the code. Say how.
- Severity is one of three words, used exactly:
  - **must fix** — wrong behaviour, data exposure, data loss, or a broken rule from `AGENTS.md`. Blocks handover unless resolved or the owner approves a follow-up under [[workflow#Reviews and QA]].
  - **should fix** — a real weakness that does not break anything today.
  - **note** — an observation or a small improvement. Never blocks.
- Any "must fix" means "changes required" in the review report. Keep the verdict and severity as recorded. If the owner later approves a follow-up, name the filed issue by title in the handover.

## Template

```markdown
## <role> review of "<pull request title>"

**Verdict:** approve | approve with fixes | changes required
**Commit reviewed:** <short sha>
**Reviewed:** <files or areas covered>
**Not reviewed:** <what you left out, and why>

### How I checked

- `<command or action>` — <result>

### Findings

| # | Severity | Where | What is wrong | Scenario that shows it | Suggested fix |
|---|---|---|---|---|---|
| 1 | must fix | `path/file.go:42` | … | … | … |

### Checked and found sound

- <the risky things you looked at specifically and found correct>

### Could not check

- <what you were unable to verify, and what would be needed>

### Questions

- <the decision, the options and a recommendation if the evidence supports one>

### Documentation

- <statements in `docs/`, `README.md` or `AGENTS.md` that this change makes wrong or incomplete>
```

## Consolidated report

Written by the `review-summarizer` from the individual report files, once per review round. It is the full record of the round, kept as a file beside the individual reports.

```markdown
## Review of "<pull request title>"

**Verdict:** approve | approve with fixes | changes required
**Commit reviewed:** <short sha>
**Reviewers:** <roles that reviewed, each with its own verdict>
**Not covered by any reviewer:** <areas, or "None.">

### Must fix

| # | Found by | Where | What is wrong | Scenario that shows it | Suggested fix |
|---|---|---|---|---|---|

### Should fix

| # | Found by | Where | What is wrong | Scenario that shows it | Suggested fix |
|---|---|---|---|---|---|

### Notes

| # | Found by | Where | Observation |
|---|---|---|---|

### Checked and found sound

- <merged from all reviewers>

### Could not check

- <merged from all reviewers>

### Questions for the owner

- <each decision and its options, including both positions when reviewers disagree>
- <leave this whole section out of a comment posted on an outside contributor's pull request; those questions go back to the orchestrator instead, see [[workflow#Outside contributions]]>

### Documentation

- <merged>
```

Rules for the consolidated report:

- The same defect found by several reviewers appears once, with every finder credited.
- Severity disagreements resolve to the higher severity, and the row says so.
- Nothing is dropped. A finding the summarizer believes is wrong stays, marked "disputed" with the reason.
- A report file that is missing, empty or off-template is named at the top of the consolidated report.
- The verdict is the strictest individual verdict.

## Additions per role

| Role | Extra requirement |
|---|---|
| `design-reviewer` | Each finding's "Scenario" names the screen, width and state, and the "Where" column links both screenshots (built and mockup). Severity words map as: breaks the design → must fix; noticeable → should fix; minor → note. |
| `qa` | Each finding's "Scenario" is numbered steps to reproduce, with expected and actual result. Add a "Flows tried" list under "How I checked". |
| `security-reviewer` | Each "must fix" includes the request or steps that exploit it, and its impact. |
| `database-reviewer` | "How I checked" includes the result of running the migrations up, down to zero with `migrate down-all` and `migrate check-empty`, and up again. |

## Posting the review

The round is posted as **one GitHub review**, with the findings where a reader looks for them: on the changed lines, in the pull request's "Files changed" tab (owner's decision, 2026-12-12). It replaces the single long comment used before.

```mermaid
flowchart LR
    Reports[Individual report files] --> Full[consolidated.md: the full record]
    Full --> Inline[Each finding on a changed line: a comment on that line]
    Full --> Body[Review summary: verdict and everything without a line]
    Inline --> One[One review, submitted once]
    Body --> One
```

- **A comment on the line.** Every must-fix and should-fix whose location is a line the pull request changes is a review comment on that line (a range when the finding spans several). A note goes in the review summary, grouped with the other notes and with its file and line in text, so that open threads on a pull request are things to act on (owner's decision, 2026-12-15). It gives the severity first, then what is wrong, the scenario that shows it, the suggested fix and which roles found it. One finding, one comment.
- **The review summary.** It carries the verdict, the commit reviewed, the reviewers with their own verdicts, the number of findings of each severity, and what no reviewer covered. It also carries in full every finding that has no changed line to sit on: a missing test or file, something wrong in code the pull request does not touch, a broken repository rule in a commit message or the description. "Checked and found sound", "Could not check" and "Documentation" go here, kept short. Do not repeat in the summary what a line comment already says.
- **Changes requested or comment.** On a pull request from an outside contributor, a round with anything the contributor must change is submitted as "Request changes"; a round with nothing to change is submitted as a comment. On the team's own pull requests the review is always submitted as a comment, with the verdict in its first line: GitHub does not let an account request changes on a pull request it opened, and agents work under the owner's account. A review is never submitted as an approval; the owner's merge is the approval.
- **Later rounds.** Each round is a new review on the latest commit. It resolves the threads of findings that are now fixed and names, in its summary, any earlier finding that is still open. After the last round, whoever posts the last fix resolves the threads it closes, with the commit that fixed each; a pull request is not handed over or merged with a fixed finding still showing as open.
- **One reviewer.** When a round has a single reviewer, no summarizer runs: the integrator submits that reviewer's report as the round's review, in the same form.
- **What the summary to the orchestrator carries.** The verdict, the commit read, each must-fix with the scenario that shows it, what could not be checked, and any point on which reviewers disagree. A short summary never drops a gap.
- **Outside contributors.** The review is for the contributor only; see [[workflow#Outside contributions]] for what is left out.
- A number in a pull request's title, description, branch name or commit messages is not a finding. A number in a file is: the codebase carries none (see `AGENTS.md`).

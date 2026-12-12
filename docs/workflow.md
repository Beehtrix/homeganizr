# Homeganizr — how work is organised

Status: Work uses one issue and one pull request per slice or foundation item. The `v0.1.0` milestone and [project board](https://github.com/orgs/Homeganizr/projects/1) are in use.

Everything is tracked with GitHub's own tools, in `Homeganizr/homeganizr`.

## Features are vertical slices

A feature is done when a person can see it and try it in the app.

- Each feature is one issue, labelled `slice`, written from the member's point of view, with a "How to try it" section.
- A slice delivers, together: the contract change, the backend, the MCP tools that come with the contract, the screen, and its tests.
- Work that has no screen of its own (tooling, generators) is labelled `foundation` and kept as small as possible. It is justified by the slice that needs it.

## Issues, milestones, versions

| Tool | Use |
|---|---|
| Issues | One per slice or foundation item. Bugs and follow-ups found in review become issues, not comments that get lost. |
| Milestones | One per version. `v0.1.0` is the first usable version: every screen in [[product#Screens in v1]] working. |
| Project board | GitHub's **Todo**, **In Progress** and **Done** statuses are in use. The planned board adds Ready and In review, and renames Todo to Backlog. |
| Releases | A version is a git tag `vX.Y.Z` with a GitHub release and generated notes. Versions follow semantic versioning. |

## Delivery standards

Every slice follows the [[development#Development workflow|contract workflow]], the [[observability#Logging|logging standard]] and the [[translations|translation rules]]. Use [[live-updates]] when a change needs to reach another open screen.

## Pull requests

- Nothing lands on `main` except through a pull request.
- **A slice is delivered as one pull request** (owner's decision, 2026-12-07). Its commits are in the order the work builds on itself, so the pull request can be read commit by commit:
  1. the contract (`api/openapi.yaml`) and everything generated from it;
  2. the database migration and queries;
  3. the backend: repository, service, handler;
  4. the screen;
  5. end-to-end tests;
  6. the docs.
- Fixes that answer a review are added as new commits, not folded into earlier ones, so a reviewer can see what changed since the last round.
- Foundation items and bug fixes stay small: one issue, one pull request. Several unrelated ones are separate pull requests, not one.
- Follow the issue-reference rule in `AGENTS.md`. The final line of the pull request description closes its issue when the pull request merges. Check that the board item moves to Done after merge.
- Every pull request explains how to try the change. Include a screenshot or recording for a UI change.
- Before handover, `ci` and the browser tests must pass on runs associated with the latest pull request head. GitHub Actions checks the proposed merge with `main`. Use the label described under [[#Repository settings]] to request the browser run. Lead with any check that cannot be made green.
- The owner merges after trying the change.

## Agents

The orchestrator hands each piece of work to a role. Role definitions are in `.claude/agents/`; the rules common to all are in `AGENTS.md`. How to orchestrate (briefs, model choice, running a slice and a review) is the `orchestrator` skill in `.claude/skills/orchestrator/`.

| Role | Does | Model |
|---|---|---|
| `backend-dev` | Go code for a slice, with tests | Sonnet |
| `backend-reviewer` | Reviews Go changes: correctness, layering, context use, tests | Opus |
| `frontend-dev` | React code for a slice, from the arcade mockups, with tests | Sonnet |
| `frontend-reviewer` | Reviews React changes: data flow, accessibility, tokens, tests | Codex `gpt-6.2-sol`, medium effort |
| `database-reviewer` | Reviews migrations and SQL: safety, indexes, tenancy rules | Opus |
| `security-reviewer` | Reviews a change for auth, tenancy isolation, input handling, secrets | Opus |
| `review-summarizer` | Reads the reviewers' report files, merges them into one consolidated report, posts a single comment, and gives the orchestrator a short summary | Sonnet |
| `qa` | Tries the slice as a member would, writes end-to-end tests and records the final walkthrough when asked | Sonnet |
| `design-reviewer` | Screenshots the built screen in a browser and compares it with the mockup | Sonnet |
| `translator` | Fills in missing French and Spanish text after each change, looking at the screen each text appears on | Sonnet |
| `integrator` | Git and GitHub mechanics: commits, pull requests and their descriptions, pre-push checks, issue and board upkeep | Sonnet |
| `docs-checker` | Compares code with the docs and reports mismatches to the orchestrator | Haiku |

The model table gives the default dispatch. A thread can use an owner-approved override. The Claude role file's model field applies to Claude launches. For Codex launches, the brief names the role file, `AGENTS.md` and [[review-report]] when the role reviews.

The orchestrator coordinates roles and owns product decisions and documentation. The implementation roles handle code and configuration. The integrator handles git and GitHub. The orchestrator updates affected docs in the same pull request.

## Reviews and QA

Choose reviewers by the change:

| Change | Reviewer |
|---|---|
| `backend/` or `api/` | Backend |
| `web/` | Frontend, plus design when the screen changes |
| Migrations or SQL | Database |
| Authentication, tenancy, tokens, MCP, WebSocket or request input | Security |

The author fixes findings. A reviewer writes to the file supplied in the brief using [[review-report]]. The `review-summarizer` reads the files and posts one consolidated comment per round, then returns a summary for the orchestrator's decisions. Keep the individual reports outside the repository.

```mermaid
flowchart TD
    PR[Pull request ready for review] --> Review[Reviewers write reports by area]
    Review --> Summary[Post one consolidated comment for this round]
    Summary -- fix now --> Fix[Author fixes and adds regression tests]
    Summary -- sizable should-fix --> Issue[Integrator files a follow-up]
    Summary -- no findings --> Gate{Decide the next step}
    Fix --> Gate
    Issue --> Gate
    Gate -- substantial fixes and a round is available --> Review
    Gate -- must-fix still open after round three --> Decision[Owner decides what to do with the must-fix]
    Decision -- fix --> Fix
    Decision -- approves follow-up --> Issue
    Gate -- ready for verification --> Translate[Translate changed member-facing text]
    Translate --> Verify[Final QA for a slice and green checks]
    Verify --> Owner[Owner tries it and merges]
```

- Allow at most three review rounds per pull request. Add each round's fixes as new commits. Recheck substantial fixes while another round is available.
- A sizable should-fix that cannot be handled in the slice becomes a labelled issue on the board. Refer to it by title in the consolidated comment. A must-fix blocks handover. If it remains open after round three, the owner decides whether to fix it or approve a follow-up issue. Carry out that decision before handover.
- Run translation after any change to member-facing text, before QA. For a first translation of a new kind of text, have a separate fluent reviewer read it.
- QA can exercise flows during development and review. Run the final walkthrough after the last fix, at phone and computer sizes. Request the walkthrough recording once, in that final brief. Keep the recording outside the repository and show it to the owner.

## Repository settings

The repository is public, under the MIT licence.

| Setting | State |
|---|---|
| `main` | The "Protect main" ruleset requires a pull request and blocks force pushes and branch deletion. GitHub requires zero approvals. **The `ci` check must be green before a pull request can merge** (owner's decision, 2026-12-11), and nobody can bypass the ruleset, the owner included: if GitHub Actions is down, merging waits. The branch does not have to be up to date with `main`. The browser tests are not a required check; they stay a rule the team follows before handover. A check named exactly `ci` must therefore report on every pull request, whatever files it changes. |
| Secret scanning and push protection | On. GitHub blocks a push that contains a recognised secret. |
| Browser tests | The `e2e` workflow runs the Playwright specs on every push to `main`. On a pull request they run only on request: add the label `run-e2e`; the workflow removes the label and runs the tests once. Add it again to run them again; a second request cancels a run still in progress. (Owner's rule, 2026-12-05.) A push to `main` that changes only `docs/`, `AGENTS.md`, `README.md`, `CLAUDE.md` or `.claude/` does not start them. Runs on `main` never cancel each other, so each remaining merged commit gets a result. The specs run in six shards, after a first job that removes the label once. The last job, named `e2e`, is the one to read: it is green only when every shard passed, and it merges the shards' reports into the `e2e-report` artifact (HTML and JSON, kept 7 days, also for a green run). In CI a failed spec is retried once. A spec that passed only on its retry is named in the summary of the `e2e` job, and its trace is in that shard's `e2e-shard-N` artifact. |
| Dependabot alerts | On. Automatic security updates are off. |
| CI | The `ci` workflow runs as parallel jobs: `secrets` (the secret scan), `checks` (the [[development#Local tooling\|Go vulnerability check]], the generated-code check and the build), `go-lint`, `go-test` and `web` (lint, type check and unit tests). The last job, named `ci`, is the gate and the required check: it always runs and is red unless every other job succeeded. Only that job may carry the name `ci`, and the workflow has no path or branch filter; see [[#The ci gate]]. On a pull request that changes only `docs/`, `.claude/`, or the root `AGENTS.md`, `README.md` or `CLAUDE.md`, the four heavy jobs are skipped; the secret scan still runs and `ci` still reports. Any other path, and every push to `main`, runs everything. The workflow runs once per pull request update and on every push to `main`. On a pull request a newer push cancels the previous run; runs on `main` never cancel each other, so every merged commit gets a full result (owner's decision, 2026-12-11). The `go-test` job starts a PostgreSQL service, runs the migrations up, down and up again, and runs the database tests against it. The Go test results appear in the job summary, and the JUnit report is kept as an artifact. In CI (`CI=true`) a database test that cannot reach PostgreSQL fails; locally, without Docker, it is skipped. Both workflows restore a cache of Go's build output, modules and lint results. Only the `ci` workflow on `main` writes it, one entry per kind of job, at most once a week or after a tool or dependency change, so a pull request cannot plant a cache that another run restores. The Go tests run with `GOFLAGS=-count=1`, so a restored cache never stands in for running a test. |

### The ci gate

```mermaid
flowchart LR
    changes[changes: only documents?] --> checks
    changes --> golint[go-lint]
    changes --> gotest[go-test]
    changes --> web
    secrets --> gate
    changes --> gate
    checks --> gate
    golint --> gate
    gotest --> gate
    web --> gate
    gate{{ci: the required check}}
```

The gate passes only when `changes` and `secrets` succeeded and each of `checks`, `go-lint`, `go-test` and `web` succeeded. A failed or cancelled job makes it red. A skipped job is accepted in one case: `changes` succeeded and found documents only. GitHub treats a skipped required check as passed, so the gate itself must never be skipped, renamed, or put behind a filter: a pull request whose `ci` check does not report cannot merge, and neither can the pull request that would repair it.

The list of what counts as documents is in `.github/scripts/docs-only.sh`. It names the document paths; every other path counts as code, as does a change it cannot read. A moved or renamed file counts under both its old and its new path, so moving code into `docs/` is a code change. To see its answer for a branch, run `git diff --no-renames --name-only origin/main...HEAD | sh .github/scripts/docs-only.sh`.

A pull request runs its own copy of the workflow and of that script. The control for a change under `.github/` is the owner's review before merging, as for any other code.
